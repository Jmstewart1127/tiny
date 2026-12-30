import fs from "node:fs";
import path from "node:path";
import { applyToProject, commit } from "./run.mjs";
import { git, read, shell, Stop, tail, write } from "./util.mjs";

const ANGLES = [
	"Make the smallest change that fully solves it.",
	"Design the cleanest interface for the code that calls it, then build to that.",
	"Start from failure: bad input, partial failure and repeated calls. Build so those are handled.",
	"Reuse what this codebase already has. Add as little new structure as possible.",
];

/** One answer settles nothing: there is no second view to judge it against. */
const QUORUM = 2;

const shuffle = (list) => {
	const out = [...list];
	for (let i = out.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1));
		[out[i], out[j]] = [out[j], out[i]];
	}
	return out;
};

export function parseJudge(text, labels) {
	let data;
	try {
		data = JSON.parse(text);
	} catch (error) {
		return { error: text ? `.tiny/judge.json is not valid JSON: ${error.message}` : ".tiny/judge.json was not written." };
	}
	if (!labels.includes(data?.base)) return { error: `"base" must be one of: ${labels.join(", ")}` };
	for (const label of labels) {
		if (!Array.isArray(data.scores?.[label])) return { error: `"scores" needs a list for candidate ${label}.` };
	}
	const grafts = data.grafts ?? [];
	if (!Array.isArray(grafts) || grafts.some((g) => !g || typeof g.what !== "string" || !labels.includes(g.from) || g.from === data.base)) {
		return { error: `Each graft needs "what", and "from" naming a candidate other than the base.` };
	}
	return { verdict: { ...data, grafts: grafts.slice(0, 3) } };
}

/**
 * Candidates run one after another, each in its own worktree.
 * Returns { text } for a document, or { sha } for code.
 */
export async function council(run, { task, doc, from = "HEAD", dirty = false, docRules = "", docGate }) {
	const { config } = run;
	const desk = await run.worktree("council-desk", { from, dirty });
	const base = git(desk, "rev-parse", "HEAD");
	const taskText = [`## Task\n\n${task}`, docRules].filter(Boolean).join("\n\n");
	const dirs = [desk];

	const rubricFile = path.join(desk, ".tiny", "rubric.md");
	await run.phase({
		skill: "council/frame", role: config.judge, cwd: desk, brief: () => taskText,
		gate: () => {
			const n = (read(rubricFile).match(/^- /gm) ?? []).length;
			return n >= 3 && n <= 6 ? undefined : `.tiny/rubric.md needs 3 to 6 lines starting with "- ". It has ${n}.`;
		},
	});
	const rubric = read(rubricFile);

	const candidates = [];
	let seat = 0;
	const sit = async (role) => {
		const i = seat++;
		const dir = await run.worktree(`council-${i + 1}`, { from: base });
		dirs.push(dir);
		const file = path.join(dir, ".tiny", "candidate.md");
		const suite = doc ? "" : run.suite(dir);
		try {
			await run.phase({
				skill: "council/candidate", role, cwd: dir, escalate: false,
				brief: () => `${taskText}\n\n## Your angle\n\n${ANGLES[i % ANGLES.length]}\n\n## Output\n\n${doc ? "A document, in `.tiny/candidate.md`." : `Code changes.${suite ? ` Test command: \`${suite}\`` : ""}`}`,
				gate: async () => {
					if (doc) return read(file).trim() ? docGate?.(read(file)) : ".tiny/candidate.md was not written.";
					if (!git(dir, "status", "--porcelain") && git(dir, "rev-parse", "HEAD") === base) return "No code was changed.";
					return suiteError(suite, dir);
				},
			});
			if (!doc) commit(dir, `Council candidate: ${task.split("\n")[0].slice(0, 60)}`);
			candidates.push({
				role, dir,
				content: doc ? read(file) : git(dir, "diff", base, "HEAD"),
				rationale: read(path.join(dir, ".tiny", "rationale.md")),
			});
		} catch (error) {
			if (!(error instanceof Stop)) throw error;
			run.log("candidate dropped out", { message: `${role}: ${error.message}` });
		}
	};
	for (const role of config.panels.council) await sit(role);
	// Fill empty seats, first with a role that just worked. A new session and another angle make it a separate answer.
	const spares = [...new Set([...candidates.map((c) => c.role), ...(config.roles.oracle ? ["oracle"] : []), config.judge])];
	while (candidates.length < QUORUM && spares.length) {
		const role = spares.shift();
		run.log("council seat filled", { message: `${role} takes an extra seat, since a council needs ${QUORUM} answers.` });
		await sit(role);
	}
	if (candidates.length < QUORUM) {
		const kept = candidates.map((c) => {
			const file = path.join(run.dir, "council", `unjudged-${c.role}.${doc ? "md" : "diff"}`);
			write(file, c.content);
			return file;
		});
		throw new Stop(`The council settled nothing: it needs ${QUORUM} finished answers and got ${candidates.length}.${kept.length ? ` The one answer is in ${kept[0]}` : ""}`);
	}

	// Random labels, so the judge cannot favor an order or a model.
	const labelled = shuffle(candidates).map((c, i) => ({ ...c, label: String.fromCharCode(65 + i) }));
	let winner = labelled[0];
	let verdict = { base: winner.label, why: "", grafts: [] };
	for (const c of labelled) write(path.join(desk, ".tiny", "council", `${c.label}.${doc ? "md" : "diff"}`), c.content);
	const judgeFile = path.join(desk, ".tiny", "judge.json");
	const labels = labelled.map((c) => c.label);
	await run.phase({
		skill: "council/judge", role: config.judge, cwd: desk,
		brief: (role) => [
			taskText,
			`## Criteria\n\n${rubric}`,
			doc ? "" : "Every candidate below passed the test suite, or the project has none.",
			...labelled.map((c) => `${run.block(role, `Candidate ${c.label} (full text: .tiny/council/${c.label}.${doc ? "md" : "diff"})`, c.content, 0.4 / labelled.length)}\n\n${run.block(role, `Rationale ${c.label}`, c.rationale, 0.02)}`),
		].filter(Boolean).join("\n\n"),
		gate: () => {
			const { error, verdict: v } = parseJudge(read(judgeFile), labels);
			if (v) verdict = v;
			return error;
		},
	});
	winner = labelled.find((c) => c.label === verdict.base);

	if (verdict.grafts.length) {
		const file = path.join(winner.dir, ".tiny", "candidate.md");
		const suite = doc ? "" : run.suite(winner.dir);
		try {
			await run.phase({
				skill: "council/graft", role: config.judge, cwd: winner.dir,
				brief: (role) => [
					taskText,
					`The base is already in the current directory${doc ? ", as `.tiny/candidate.md`" : ""}.`,
					`## Ideas to add\n\n${verdict.grafts.map((g) => `- From ${g.from}: ${g.what}`).join("\n")}`,
					...[...new Set(verdict.grafts.map((g) => g.from))].map((l) => run.block(role, `Candidate ${l}`, labelled.find((c) => c.label === l).content, 0.15)),
					suite && `Test command: \`${suite}\``,
				].filter(Boolean).join("\n\n"),
				gate: () => (doc ? docGate?.(read(file)) : suiteError(suite, winner.dir)),
			});
			if (!doc) commit(winner.dir, "Graft ideas from other council candidates");
			else winner.content = read(file);
		} catch (error) {
			if (!(error instanceof Stop)) throw error;
			if (!doc) {
				git(winner.dir, "reset", "-q", "--hard");
				git(winner.dir, "clean", "-fdq");
			}
			verdict.grafts = [];
			run.log("graft failed", { message: `Using the base without grafts. ${error.message}` });
		}
	}

	const summary = {
		base: winner.role,
		why: verdict.why,
		grafts: verdict.grafts.map((g) => g.what),
		scores: Object.fromEntries(labelled.map((c) => [`${c.label} ${c.role}`, verdict.scores?.[c.label]])),
		rubric,
	};
	write(path.join(run.dir, "council.json"), JSON.stringify(summary, null, 2));
	for (const c of labelled) write(path.join(run.dir, "council", `${c.label}-${c.role}.${doc ? "md" : "diff"}`), c.content);
	run.log("council winner", { message: `${winner.role}: ${verdict.why ?? ""}` });
	const result = doc ? { text: winner.content, summary } : { sha: git(winner.dir, "rev-parse", "HEAD"), summary };
	for (const dir of dirs) run.dropWorktree(dir);
	return result;
}

async function suiteError(suite, dir) {
	if (!suite) return;
	const { code, output } = await shell(suite, dir);
	if (code !== 0) return `Tests failed: ${suite}\n${tail(output)}`;
}

export async function councilCommand(run) {
	const { goal, options } = run.state;
	run.save({ phase: "council" });
	const { text, sha, summary } = await council(run, { task: goal, doc: options.doc, dirty: true });
	let where;
	if (text !== undefined) {
		where = path.join(run.dir, "result.md");
		write(where, text);
	} else {
		if (run.state.copy) where = applyToProject(run, "main", sha);
		else {
			where = `branch tiny/${run.id}`;
			git(run.repo, "branch", `tiny/${run.id}`, sha);
		}
	}
	run.save({ status: "done", result: where });
	console.log(`\nWinner: ${summary.base}. ${summary.why ?? ""}\nGrafts: ${summary.grafts.join("; ") || "none"}\nResult: ${where}\nAll candidates: ${path.join(run.dir, "council")}`);
}
