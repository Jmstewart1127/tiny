import fs from "node:fs";
import path from "node:path";
import { git, read, shell, Stop, tail } from "./util.mjs";

const FILE = ".tiny/review.json";

/** The task that fixes proven findings. */
export const fixText = (blockers) => `# Task: Fix these review findings\n\nEach has a command that fails now and must exit 0 when fixed. Fix the code, not the check. Add a regression test for each.\n\n${blockers.map((f) => `## ${f.title}\nFile: ${f.file ?? "unknown"}\nWhy: ${f.why ?? ""}\nTest: \`${f.check}\`\nOutput now:\n${f.output}`).join("\n\n")}`;

export function parseFindings(dir) {
	const text = read(path.join(dir, FILE));
	if (!text) return { error: `${FILE} was not written.` };
	let data;
	try {
		data = JSON.parse(text);
	} catch (error) {
		return { error: `${FILE} is not valid JSON: ${error.message}` };
	}
	if (!Array.isArray(data?.findings)) return { error: `${FILE} needs a "findings" array.` };
	for (const [i, f] of data.findings.entries()) {
		if (!f || typeof f.title !== "string" || !f.title) return { error: `findings[${i}] needs a "title".` };
		if (!["blocker", "minor"].includes(f.severity)) return { error: `findings[${i}].severity must be "blocker" or "minor".` };
		if (f.severity === "blocker" && (typeof f.check !== "string" || !f.check.trim())) {
			return { error: `findings[${i}] is a blocker, so it needs a "check" command that proves it.` };
		}
	}
	return { findings: data.findings };
}

/** A check proves a finding when it really ran and exited non-zero. */
export async function proves(dir, check) {
	for (const [file] of check.matchAll(/\.tiny\/repro\/[^\s'"`;|&)]+/g)) {
		if (!fs.existsSync(path.join(dir, file))) return { proven: false, output: `${file} does not exist` };
	}
	const { code, output } = await shell(check, dir, 5 * 60_000);
	return { proven: ![0, 124, 126, 127, 137].includes(code), output };
}

/** Run each reviewer over the change in `dir`, then keep the blockers whose check fails when re-run here. */
export async function reviewChange(run, { dir, skill, roles, brief, dropUnproven = false }) {
	const all = [];
	const failures = [];
	for (const role of roles) {
		fs.rmSync(path.join(dir, FILE), { force: true });
		let found = [];
		let extra = [];
		try {
			await run.phase({
				skill, role, cwd: dir, brief,
				// A panel is there for different views. The oracle would replace them all with one.
				escalate: roles.length === 1,
				gate: () => {
					const { error, findings } = parseFindings(dir);
					found = findings;
					return error;
				},
			});
		} catch (error) {
			// One broken seat must not sink a panel.
			if (!(error instanceof Stop) || roles.length === 1) throw error;
			failures.push(error);
			run.log("reviewer dropped out", { message: `${role}: ${error.message}` });
			continue;
		} finally {
			extra = git(dir, "ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean);
			// Reviewers must not change the code. This worktree is Tiny's own, and all work in it is committed.
			git(dir, "reset", "-q", "--hard");
			git(dir, "clean", "-fdq");
		}
		for (const finding of found) {
			if (finding.severity === "blocker") {
				// A script outside .tiny/repro is gone by now, and its absence proves nothing.
				const lost = extra.find((f) => finding.check.includes(f));
				const { proven, output } = lost ? { proven: false, output: `${lost} was not in .tiny/repro/` } : await proves(dir, finding.check);
				finding.output = tail(output, 800);
				if (!proven) {
					run.log("finding not proven", { message: `${finding.title} (${finding.check})`, by: role });
					if (dropUnproven) continue;
					finding.severity = "minor";
					finding.unproven = true;
				}
			} else if (dropUnproven) continue;
			const twin = all.find((f) => (finding.check && f.check === finding.check) || (f.title === finding.title && f.file === finding.file));
			if (twin) twin.by.push(role);
			else all.push({ ...finding, by: [role] });
		}
		git(dir, "reset", "-q", "--hard");
		git(dir, "clean", "-fdq");
	}
	if (failures.length === roles.length) throw failures[0];
	for (const f of all) run.log("finding", { message: `${f.severity}: ${f.title}`, file: f.file, by: f.by });
	return all;
}

export async function debrief(run) {
	const { goal, options } = run.state;
	const base = options.base;
	const dir = await run.worktree("debrief", { dirty: true });
	// Without its dependencies every check would fail, and so seem to prove something.
	const suite = run.suite(dir);
	const before = suite ? await shell(suite, dir) : { code: 0 };
	if (before.code !== 0) throw new Stop(`The test suite fails in a fresh copy of your changes, so checks would prove nothing.\nCommand: ${suite}\n${tail(before.output)}\n\nFix it, or if it only lacks dependencies, set "setup" (for example "npm ci").`);
	const diff = git(dir, "diff", base, "HEAD");
	if (!diff) throw new Stop(`There are no changes compared with ${base.slice(0, 10)}. Use --base <ref> to choose another starting point.`);
	run.save({ phase: "debrief" });
	const log = git(dir, "log", "--format=%s%n%b", `${base}..HEAD`);
	const findings = await reviewChange(run, {
		dir,
		skill: "debrief",
		roles: run.config.panels.debrief,
		dropUnproven: true,
		brief: (role) => [
			`Full diff: \`git diff ${base} HEAD\``,
			goal && run.block(role, "Intent, from the user", goal, 0.05),
			run.block(role, "Commit messages", log, 0.05),
			run.block(role, "Diff", diff, 0.3),
		].filter(Boolean).join("\n\n"),
	});
	run.collect(dir);
	run.dropWorktree(dir);
	run.save({ status: "done", findings, result: findings.length ? `${findings.length} proven finding(s)` : "No proven findings" });
	console.log(`\n${run.state.result}`);
	for (const f of findings) {
		console.log(`\n- ${f.title} (${f.file ?? "no file"}), found by ${f.by.join(", ")}\n  ${f.why ?? ""}\n  Check: ${f.check}\n  Output: ${tail(f.output, 300).replaceAll("\n", "\n  ")}`);
	}
	if (findings.length) console.log(`\nRepro scripts: ${path.join(run.dir, "files", "repro")}`);
}

