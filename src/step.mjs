/** The checks behind the steps that the pi extension runs in the open session. Each returns plain data. */
import fs from "node:fs";
import path from "node:path";
import { detectTest } from "./config.mjs";
import { changedSince, dirty } from "./files.mjs";
import { fixText, parseFindings, proves } from "./findings.mjs";
import { gitCli, installed, openPullRequest } from "./forge.mjs";
import { planError, prError } from "./loop.mjs";
import { tinySpecError } from "./spec.mjs";
import { ownTask, pauseTask, place, resumeTask } from "./task.mjs";
import { weakTests } from "./weak-tests.mjs";
import { git, read, readJson, shell, Stop, tail, tryGit, write } from "./util.mjs";

const suiteOf = ({ config, dir }) => config.test || detectTest(dir);
const gate = (error, message, more) => (error ? { status: "failed", message: error } : { status: "done", message, ...more });

/** What belongs to one change. A new goal starts without it. */
const OF_A_CHANGE = ["plan.md", "spec.md", "tasks", "decisions.md", "commit.md", "blocked.md", "no-change.md", "review.json", "review-checked.json", "review-start.json", "repro", "repro-kept", "critique.json", "critique-start.json", "pr.md", "current-task.json", "started-tasks.json", "current-spec.json", "change-base.json", "paused.json", "paused-spec.json", "weak-tests.json"];

/** Move the files of the last change out of the way. Nothing is deleted. */
function fresh({ dir }) {
	const present = OF_A_CHANGE.filter((f) => fs.existsSync(path.join(dir, ".tiny", f)));
	if (!present.length) return {};
	const to = path.join(".tiny", "old", new Date().toISOString().replace(/\D/g, "").slice(0, 14));
	fs.mkdirSync(path.join(dir, to), { recursive: true });
	for (const f of present) fs.renameSync(path.join(dir, ".tiny", f), path.join(dir, to, f));
	return { moved: to };
}

/** Where commits and a pull request would go. */
function where({ dir, repo, config }) {
	if (!repo) return { git: false };
	const branch = tryGit(dir, "symbolic-ref", "--short", "HEAD");
	const main = tryGit(dir, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")?.replace(/^origin\//, "");
	const onMain = !branch || branch === main || (!main && ["main", "master"].includes(branch));
	const out = { git: true, commits: !!tryGit(dir, "rev-parse", "-q", "--verify", "HEAD"), branch, onMain };
	const why = !tryGit(dir, "remote", "get-url", "origin") ? "there is no origin remote" : config.ship === "branch" ? `"ship" is set to "branch"` : onMain ? "the work is on the main branch" : "";
	if (why) return { ...out, local: why };
	const cli = gitCli(config, dir);
	return installed(cli) ? { ...out, cli: cli.name, suite: suiteOf({ config, dir }) } : { ...out, local: `${cli.name} is not installed` };
}

async function review(at) {
	const { dir } = at;
	const { error, findings } = parseFindings(dir);
	if (error) return { status: "failed", message: error };
	const stray = changedSince(dir, readJson(path.join(dir, ".tiny", "review-start.json"), {})) ?? [];
	const kept = path.join(dir, ".tiny", "repro-kept");
	fs.rmSync(kept, { recursive: true, force: true });
	// Kept, so that a fix cannot pass by editing the script that proves the problem.
	if (fs.existsSync(path.join(dir, ".tiny", "repro"))) fs.cpSync(path.join(dir, ".tiny", "repro"), kept, { recursive: true });
	for (const f of findings.filter((x) => x.severity === "blocker")) {
		const { proven, output } = await proves(dir, f.check);
		f.output = tail(output, 800);
		if (!proven) Object.assign(f, { severity: "minor", unproven: true });
	}
	const pick = (severity) => findings.filter((f) => f.severity === severity);
	const blockers = pick("blocker");
	const minor = pick("minor");
	write(path.join(dir, ".tiny", "review-checked.json"), JSON.stringify({ blockers, minor }, null, 2));
	const line = (f) => `- ${f.title}${f.file ? ` (${f.file})` : ""}${f.unproven ? ", not proven: its check passes" : ""}${f.why ? `: ${f.why}` : ""}`;
	const message = [
		blockers.length ? `The review found ${blockers.length} problem${blockers.length > 1 ? "s" : ""}. Tiny ran each check, and it fails:\n${blockers.map(line).join("\n")}` : "The review found no proven problem.",
		minor.length && `Also noted:\n${minor.map(line).join("\n")}`,
		stray.length && `Check this: files changed during the review, which should only read: ${stray.join(", ")}`,
	].filter(Boolean).join("\n\n");
	return { status: "done", message, blockers: blockers.length, minor: minor.map(line) };
}

/** What a reviewer said about a plan or spec. Its problems are opinions, so nothing here can prove them. */
function critique({ dir }) {
	const name = ".tiny/critique.json";
	const text = read(path.join(dir, name));
	const failed = (message) => ({ status: "failed", message });
	if (!text) return failed(`${name} was not written.`);
	let data;
	try {
		data = JSON.parse(text);
	} catch (error) {
		return failed(`${name} is not valid JSON: ${error.message}`);
	}
	if (!Array.isArray(data?.problems)) return failed(`${name} needs a "problems" array.`);
	for (const [i, p] of data.problems.entries()) {
		const missing = ["title", "why", "fix"].find((key) => typeof p?.[key] !== "string" || !p[key].trim());
		if (missing) return failed(`problems[${i}] needs a "${missing}".`);
	}
	const problems = data.problems.map((p) => `- ${p.title}${p.file ? ` (${p.file})` : ""}: ${p.why}\n  Fix: ${p.fix}`);
	const question = typeof data.question === "string" ? data.question.trim() : "";
	const stray = changedSince(dir, readJson(path.join(dir, ".tiny", "critique-start.json"), {})) ?? [];
	const message = [
		problems.length ? `The reviewer found ${problems.length} problem${problems.length > 1 ? "s" : ""}:\n${problems.join("\n")}` : "The reviewer found no problem.",
		question && `It asks: ${question}`,
		stray.length && `Check this: files changed during the review, which should only read: ${stray.join(", ")}`,
	].filter(Boolean).join("\n\n");
	return { status: "done", message, problems, question, stray };
}

function fix({ dir }) {
	const { blockers = [] } = readJson(path.join(dir, ".tiny", "review-checked.json"), {});
	if (!blockers.length) throw new Stop("There are no proven review findings to fix. Run the tiny-review skill first.");
	return ownTask(fixText(blockers), { checks: blockers.map((f) => f.check), title: `Fix ${blockers.length === 1 ? blockers[0].title : "review findings"}`.slice(0, 72) });
}

/** Push the current branch and open a draft pull request. The user has just agreed to it. */
function publish(at) {
	const { dir, config } = at;
	const to = where(at);
	if (!to.cli) throw new Stop(`Nothing was pushed: ${to.git ? to.local : "this is not a git repository"}.`);
	const [title, ...body] = read(path.join(dir, ".tiny", "pr.md")).trim().split("\n");
	const bodyFile = path.join(dir, ".tiny", "pr-body.md");
	write(bodyFile, `${body.join("\n").trim()}\n`);
	git(dir, "push", "-q", "-u", "origin", to.branch);
	const main = tryGit(dir, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")?.replace(/^origin\//, "");
	try {
		return { message: openPullRequest(gitCli(config, dir), dir, { title, bodyFile, branch: to.branch, base: main }) };
	} catch (error) {
		return { message: `Branch ${to.branch} was pushed, but the pull request was not opened: ${tail(String(error.stderr || error.message).trim(), 500)}` };
	}
}

const file = (at, name) => path.join(at.dir, ".tiny", name);
export const STEPS = {
	fresh, where, review, critique, fix, publish,
	plan: (at) => gate(planError(read(file(at, "plan.md"))), "The plan is written: .tiny/plan.md", { file: file(at, "plan.md") }),
	spec: (at) => gate(tinySpecError(at.dir), "The spec is written: .tiny/spec.md and .tiny/tasks/"),
	ship: (at) => gate(prError(read(file(at, "pr.md"))), "The pull request text is written: .tiny/pr.md", { file: file(at, "pr.md") }),
	"review-start"(at) {
		for (const f of ["review.json", "repro"]) fs.rmSync(file(at, f), { recursive: true, force: true });
		write(file(at, "review-start.json"), JSON.stringify({ files: dirty(at.dir) }));
		return {};
	},
	"critique-start"(at) {
		fs.rmSync(file(at, "critique.json"), { force: true });
		write(file(at, "critique-start.json"), JSON.stringify({ files: dirty(at.dir) }));
		return {};
	},
	/** Can the tests of a finished spec fail? With the name of a change, for OpenSpec. */
	"weak-tests": weakTests,
	/** Does the suite pass before any work? No task can be finished until it does. */
	async baseline(at) {
		const suite = suiteOf(at);
		if (!suite) return { suite: "", ok: true };
		const { code, output } = await shell(suite, at.dir);
		return { suite, ok: code === 0, output: tail(output, 1500) };
	},
	branch(at, name) {
		git(at.dir, "check-ref-format", "--branch", name);
		git(at.dir, "switch", "-q", "-c", name);
		return { branch: name };
	},
	pause: () => (pauseTask(), {}),
	/** kind, then "keep" or "leave". Without that, only lists the files. */
	resume: (_at, kind, choice) => resumeTask(kind, choice && choice === "keep"),
};

export function step(name, ...args) {
	if (!STEPS[name]) throw new Stop(`Unknown step "${name}".`);
	return STEPS[name](place(), ...args);
}
