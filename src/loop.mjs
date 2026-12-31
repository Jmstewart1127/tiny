import fs from "node:fs";
import path from "node:path";
import { council } from "./council.mjs";
import { fixText, reviewChange } from "./findings.mjs";
import { gitCli, installed, openPullRequest } from "./forge.mjs";
import { retro, showProposals } from "./retro.mjs";
import { applyToProject, commit, commitMessage, skillText } from "./run.mjs";
import { FRAMEWORKS, missingHeadings } from "./spec.mjs";
import { git, read, readJson, shell, Stop, tail, tryGit, write } from "./util.mjs";

const PLAN_HEADINGS = ["Goal", "Current code", "Approach", "Rejected", "Risks", "Out of scope"];
export const planError = (text) => missingHeadings(text, PLAN_HEADINGS, "The plan");
export function prError(text) {
	const [title] = text.trim().split("\n");
	if (!title) return ".tiny/pr.md was not written.";
	if (/^(#|```)/.test(title) || title.length > 90) return "The first line of .tiny/pr.md must be a plain title under 70 characters.";
	return missingHeadings(text, ["What", "Testing"], ".tiny/pr.md");
}
const framework = (run) => FRAMEWORKS[run.state.spec];
const specOf = (run, dir) => framework(run).context(run, dir);
/** The change under review, without the spec files themselves. */
const diffOf = (run, dir) => git(dir, "diff", run.state.groupBase, "HEAD", "--", ".", ":(exclude)openspec/changes");

const partOf = ({ groups, group = 0 }) => groups?.length > 1
	? `This is part ${group + 1} of ${groups.length}: ${groups[group]}.${groups.length > group + 1 ? ` Not built yet, so do not report it as missing: ${groups.slice(group + 1).join("; ")}.` : ""}`
	: "";

const PHASES = {
	async setup(run, dir) {
		// Find out now, and not after hours of work, that no pull request can be opened.
		if (run.config.ship === "draft-pr" && tryGit(dir, "remote", "get-url", "origin")) {
			const cli = gitCli(run.config, dir);
			if (!installed(cli)) throw new Stop(`${cli.name} is not installed, and Tiny needs it to open pull requests here. Install it, choose another with "tiny setup --project --git-cli", or use --ship branch.`);
		}
		const suite = run.suite(dir);
		if (!suite) {
			run.log("no test suite found", { message: 'Only each task\'s own test will run. Set "test" in .tiny/config.json to change that.' });
			return;
		}
		const { code, output } = await shell(suite, dir);
		if (code !== 0) {
			throw new Stop(`The test suite already fails before any change, so Tiny could not tell its own mistakes apart.\nCommand: ${suite}\n${tail(output)}\n\nFix it, or set "setup" (for example "npm ci") or "test" in .tiny/config.json, then resume.`);
		}
	},

	async plan(run, dir) {
		const file = path.join(dir, ".tiny", "plan.md");
		if (run.state.options.council) {
			const { text } = await council(run, {
				task: run.state.goal, doc: true, from: run.state.base, docGate: planError,
				docRules: `## Rules for the document\n\nIt is a plan. Follow these instructions, but write to \`.tiny/candidate.md\` and not \`.tiny/plan.md\`.\n\n${skillText(run.repo, "plan")}`,
			});
			write(file, text);
			return;
		}
		await run.phase({
			skill: "plan", role: run.config.phases.plan, cwd: dir,
			brief: (role) => run.block(role, "Goal", run.state.goal),
			gate: () => planError(read(file)),
		});
	},

	async spec(run, dir) {
		await framework(run).write(run, dir);
	},

	async implement(run, dir) {
		const { groups, group = 0, options } = run.state;
		const mine = () => framework(run).tasks(run, dir).filter((t) => !options.chain || t.group === groups[group]);
		const total = mine().length;
		// Read the list again each time, since finishing a task changes it.
		for (let task; (task = mine().find((t) => !t.done)); ) {
			run.log("task", { message: `${mine().filter((t) => t.done).length + 1}/${total} ${task.title}` });
			const before = await shell(task.test, dir);
			if (before.code === 0) run.log("test passed before the work", { message: `${task.title}: ${task.test}` });
			await implement(run, dir, { title: task.title, text: task.text, checks: [task.test], task });
		}
	},

	async review(run, dir) {
		const { config, state } = run;
		const panel = state.options.debrief;
		for (let round = state.round ?? 1; round <= config.reviewRounds; round++) {
			const diff = diffOf(run, dir);
			const findings = await reviewChange(run, {
				dir,
				skill: panel ? "debrief" : "review",
				roles: panel ? config.panels.debrief : [config.phases.review],
				brief: (role) => [
					`Full diff: \`git diff ${state.groupBase} HEAD\``,
					partOf(state),
					run.block(role, "Goal", state.goal, 0.05),
					run.block(role, "Spec", specOf(run, dir), 0.15),
					run.block(role, "Diff", diff, 0.3),
				].filter(Boolean).join("\n\n"),
			});
			const label = `${state.group ? `${state.group + 1}-` : ""}${round}`;
			write(path.join(run.dir, `review-${label}.json`), JSON.stringify(findings, null, 2));
			const blockers = findings.filter((f) => f.severity === "blocker");
			run.save({ minor: [...(state.minor ?? []), ...findings.filter((f) => f.severity === "minor")] });
			if (blockers.length) {
				const repro = path.join(dir, ".tiny", "repro");
				const saved = path.join(run.dir, `repro-${label}`);
				if (fs.existsSync(repro)) fs.cpSync(repro, saved, { recursive: true });
				await implement(run, dir, {
					title: `Fix review findings (round ${round})`,
					text: fixText(blockers),
					checks: blockers.map((f) => f.check),
					// Put the reviewer's scripts back first, so editing them cannot make a check pass.
					restore: () => fs.existsSync(saved) && fs.cpSync(saved, repro, { recursive: true }),
				});
			}
			run.save({ round: round + 1 });
			if (!blockers.length) return;
		}
		run.log("review rounds used up", { message: "The last fixes passed their checks but were not reviewed again." });
	},

	async ship(run, dir) {
		const { state, config } = run;
		const suite = run.suite(dir);
		const commands = suite ? [suite] : [...new Set(framework(run).tasks(run, dir).filter((t) => t.done && t.test).map((t) => t.test))];
		for (const command of commands) {
			const { code, output } = await shell(command, dir);
			if (code !== 0) throw new Stop(`Not shipping: "${command}" fails.\n${tail(output)}`);
		}
		const file = path.join(dir, ".tiny", "pr.md");
		fs.rmSync(file, { force: true });
		await run.phase({
			skill: "ship", role: config.phases.ship, cwd: dir,
			brief: (role) => [
				run.block(role, "Goal", state.goal, 0.05),
				partOf(state),
				run.block(role, "Commits", git(dir, "log", "--reverse", "--format=%s", `${state.groupBase}..HEAD`), 0.05),
				run.block(role, "Tests run, all passing", commands.join("\n"), 0.05),
				run.block(role, "Unresolved review findings", (state.minor ?? []).map((f) => `- ${f.title}${f.unproven ? " (not proven)" : ""}: ${f.why ?? ""}`).join("\n") || "none", 0.05),
				run.block(role, "Diff", diffOf(run, dir), 0.3),
			].filter(Boolean).join("\n\n"),
			gate: () => prError(read(file)),
		});
		git(dir, "reset", "-q", "--hard");
		git(dir, "clean", "-fdq");
		const decisions = path.join(dir, ".tiny", "decisions.md");
		const result = publish(run, dir, `${read(file).trim()}\n${footer(run, read(decisions).trim())}`);
		fs.rmSync(decisions, { force: true });
		const prs = [...(state.prs ?? []), result];
		run.save({ prs, result: prs.join("\n") });
		run.log("shipped", { message: result });
	},

	async retro(run, dir) {
		await retro(run, dir);
	},
};

class Blocked extends Stop {}

/** Facts for the pull request that should not depend on the model remembering them. */
function footer(run, decisions) {
	const { groups, group = 0, change, prs } = run.state;
	const lines = [];
	if (groups?.length > 1) {
		lines.push("", "## Chain", `Part ${group + 1} of ${groups.length}.${group ? ` Based on ${prs?.at(-1) ?? "the previous part"}. Merge that one first.` : ""}`);
	}
	if (decisions) lines.push("", "## Decisions the spec did not cover", decisions);
	if (change && !(groups?.length > group + 1)) lines.push("", `OpenSpec change: \`${change}\`. After merging, run \`tiny archive ${change}\`.`);
	return lines.join("\n");
}

/** In a chain nobody is there to answer, so a council settles the first question a task raises. */
async function implement(run, dir, job) {
	const { answer } = run.state;
	if (answer) {
		fs.appendFileSync(path.join(dir, ".tiny", "decisions.md"), `- ${job.title}, answered by the user: ${answer.replace(/\s*\n\s*/g, " ")}\n`);
		job = { ...job, text: `${job.text}\n\n## Decision already made\n\n${answer}` };
	}
	try {
		await attempt(run, dir, job);
	} catch (error) {
		if (!(error instanceof Blocked) || !run.state.options.chain) throw error;
		const question = error.message.replace(/\nTo answer: .*$/, "");
		run.log("question", { message: question });
		const { text } = await council(run, {
			doc: true, from: git(dir, "rev-parse", "HEAD"),
			task: `An implementer is blocked. Decide, so that they can continue. Answer in under 200 words, and start with the decision in one sentence.\n\n${question}\n\n${job.text}\n\n## Spec\n\n${specOf(run, dir).slice(0, 8000)}`,
		}).catch((stop) => {
			// Without a settled answer, the question goes to the user.
			if (!(stop instanceof Stop)) throw stop;
			throw new Stop(`${stop.message}\n${error.message}`);
		});
		fs.appendFileSync(path.join(dir, ".tiny", "decisions.md"), `- ${job.title}, settled by a council: ${text.trim().replace(/\s*\n\s*/g, " ")}\n`);
		await attempt(run, dir, { ...job, text: `${job.text}\n\n## Decision already made\n\n${text}` });
	}
	// Kept until the task passes, so a second resume still has it.
	if (answer) run.save({ answer: undefined });
}

async function attempt(run, dir, { title, text, checks, restore, task }) {
	const suite = run.suite(dir);
	const start = git(dir, "rev-parse", "HEAD");
	const blocked = path.join(dir, ".tiny", "blocked.md");
	const noChange = path.join(dir, ".tiny", "no-change.md");
	const message = path.join(dir, ".tiny", "commit.md");
	for (const file of [blocked, noChange, message]) fs.rmSync(file, { force: true });
	await run.phase({
		skill: "implement", role: run.config.phases.implement, cwd: dir,
		brief: (role) => [
			run.block(role, "Your task", text, 0.2),
			run.block(role, "Spec, for reference", specOf(run, dir), 0.15),
			suite && `Full test suite: \`${suite}\``,
		].filter(Boolean).join("\n\n"),
		gate: async () => {
			if (read(blocked).trim()) throw new Blocked(`The model says this task is blocked: ${title}\n${tail(read(blocked), 1500).trim()}\nTo answer: tiny resume ${run.id} --answer "..."`);
			if (!git(dir, "status", "--porcelain") && git(dir, "rev-parse", "HEAD") === start) {
				const reason = read(noChange).trim();
				if (!reason) return "No files were changed. If the project already does what this task asks, write one sentence that says why to .tiny/no-change.md, and stop.";
				run.log("no change needed", { message: `${title}: ${reason}` });
			}
			restore?.();
			if (run.state.spec === "openspec") framework(run).beforeCommit(run, dir, undefined, start);
			for (const command of new Set([...checks, suite].filter(Boolean))) {
				const { code, output } = await shell(command, dir);
				if (code !== 0) return `Command failed with exit code ${code}: ${command}\n${tail(output)}`;
			}
			try {
				if (task && run.state.spec === "openspec") framework(run).beforeCommit(run, dir, task, start);
				commit(dir, commitMessage(dir, title));
				fs.rmSync(message, { force: true });
				if (task && run.state.spec === "tiny") framework(run).beforeCommit(run, dir, task);
			} catch (error) {
				// Most often a commit hook, which the model can fix.
				return error.message;
			}
		},
	});
}

/** Push the run's own branch and open a draft PR. Never touches another branch and never merges. */
function publish(run, dir, text) {
	const { branch, prBase } = run.state;
	const local = (why) => `Branch ${branch} is ready locally (${why}).`;
	if (run.state.copy) return applyToProject(run, run.state.groupBase, "HEAD", dir);
	if (run.config.ship === "branch") return local('"ship" is set to "branch"');
	if (!tryGit(dir, "remote", "get-url", "origin")) return local("there is no origin remote");
	git(dir, "push", "-q", "-u", "origin", branch);
	const [title, ...body] = text.split("\n");
	const bodyFile = path.join(run.dir, "pr-body.md");
	write(bodyFile, `${body.join("\n").trim()}\n`);
	const onRemote = prBase && tryGit(dir, "ls-remote", "--exit-code", "--heads", "origin", prBase);
	try {
		return openPullRequest(gitCli(run.config, dir), dir, { title, bodyFile, branch, base: onRemote ? prBase : undefined });
	} catch (error) {
		return `Branch ${branch} was pushed, but the pull request was not opened: ${tail(String(error.stderr || error.message).trim(), 500)}`;
	}
}

const BEFORE = ["setup", "plan", "spec"];
const PER_GROUP = ["implement", "review", "ship"];

export async function loop(run) {
	const { options } = run.state;
	const first = `tiny/${run.id}`;
	if (!run.state.base) {
		run.save({
			base: git(run.source, "rev-parse", "HEAD"),
			prBase: tryGit(run.source, "symbolic-ref", "--short", "HEAD"),
			branch: first,
			spec: options.change ? "openspec" : run.config.spec,
		});
		if (git(run.source, "status", "--porcelain")) {
			run.log("uncommitted changes ignored", { message: `This run starts from your last commit${options.change ? `, plus the change ${options.change}` : ""}.` });
		}
	}
	const dir = await run.worktree("work", { branch: first, from: run.state.base });
	run.save({ dir });

	const step = async (phase) => {
		run.save({ phase });
		try {
			await PHASES[phase](run, dir);
		} catch (error) {
			// The work is already shipped, so a failed retro is not a failed run.
			if (phase !== "retro" || !(error instanceof Stop)) throw error;
			run.log("retro skipped", { error: error.message });
		} finally {
			run.collect(dir);
		}
	};

	if (run.state.paused) {
		if (run.state.paused === "spec") framework(run).adopt(run, dir);
		run.save({ paused: undefined });
	}
	for (const phase of BEFORE.slice(BEFORE.includes(run.state.phase) ? BEFORE.indexOf(run.state.phase) : BEFORE.length)) {
		if (phase === "plan" && options.change) continue;
		await step(phase);
		if (options.pauseAfter === phase) {
			const where = phase === "plan" ? path.join(dir, ".tiny", "plan.md") : run.state.change ? path.join(dir, "openspec", "changes", run.state.change) : path.join(dir, ".tiny");
			run.save({ status: "paused", paused: phase, phase: phase === "plan" ? "spec" : "implement", result: `Read or edit: ${where}` });
			console.log(`\nPaused after ${phase}. Read or edit: ${where}\nThen: tiny resume ${run.id}`);
			return;
		}
	}

	if (!run.state.groups) {
		const pending = framework(run).tasks(run, dir).filter((t) => !t.done);
		run.save({ groups: options.chain ? [...new Set(pending.map((t) => t.group))] : ["all"], group: 0, groupBase: run.state.base, result: undefined });
	}
	while (run.state.group < run.state.groups.length) {
		const { group, phase } = run.state;
		const branch = group ? `${first}-${group + 1}` : first;
		if (git(dir, "branch", "--show-current") !== branch) git(dir, "switch", "-q", "-c", branch);
		if (run.state.groups.length > 1) run.log("chain", { message: `part ${group + 1} of ${run.state.groups.length}: ${run.state.groups[group]}` });
		for (const next of PER_GROUP.slice(Math.max(0, PER_GROUP.indexOf(phase)))) await step(next);
		run.save({ group: group + 1, phase: "implement", round: 1, minor: [], prBase: branch, branch: `${first}-${group + 2}`, groupBase: git(dir, "rev-parse", "HEAD") });
	}
	await step("retro");
	run.save({ status: "done" });
	run.dropWorktree(dir);
	console.log(`\nDone.\n${run.state.result}\n`);
	showProposals(run);
}
