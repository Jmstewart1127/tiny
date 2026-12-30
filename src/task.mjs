/** One task at a time in the user's own checkout, for the implement skill. The loop has its own version in a worktree. */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { detectTest, loadConfig } from "./config.mjs";
import { commitMessage, ignoreTiny, Run } from "./run.mjs";
import { FRAMEWORKS, tickTask } from "./spec.mjs";
import { git, read, readJson, shell, Stop, tail, tryGit, write } from "./util.mjs";

const LOCAL = ".tiny/tasks";
const OWN = "own-words";
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const isDone = (text) => /^Status: done\s*$/m.test(text);

export function place() {
	const repo = tryGit(process.cwd(), "rev-parse", "--show-toplevel");
	const dir = repo ?? process.cwd();
	return { dir, repo, config: loadConfig(repo), current: path.join(dir, ".tiny", "current-task.json"), base: path.join(dir, ".tiny", "change-base.json"), blocked: path.join(dir, ".tiny", "blocked.md") };
}

/** Every list of tasks here: .tiny/tasks, and each OpenSpec change. */
function lists(dir) {
	const at = (name, framework, change) => {
		const run = { state: { change } };
		const tasks = framework.tasks(run, dir).map((t) => ({ ...t, done: t.done || (!change && isDone(t.text)) }));
		return { name, change, tasks, spec: () => framework.context(run, dir) };
	};
	const changes = path.join(dir, "openspec", "changes");
	const names = fs.existsSync(changes) ? fs.readdirSync(changes).filter((n) => n !== "archive" && fs.existsSync(path.join(changes, n, "tasks.md"))) : [];
	return [at(LOCAL, FRAMEWORKS.tiny), ...names.map((n) => at(n, FRAMEWORKS.openspec, n))].filter((l) => l.tasks.length);
}

/** Every file that differs from the last commit, with a hash of its content. Nothing outside a repository. */
export function dirty(dir) {
	const out = tryGit(dir, "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--", ".", ":(exclude).tiny");
	if (out === undefined) return undefined;
	return Object.fromEntries(out.split("\0").filter(Boolean).map((line) => {
		const file = line.slice(3);
		const full = path.join(dir, file);
		const stat = fs.lstatSync(full, { throwIfNoEntry: false });
		const content = !stat ? "deleted" : stat.isFile() ? fs.readFileSync(full) : stat.isSymbolicLink() ? fs.readlinkSync(full) : "folder";
		return [file, crypto.createHash("sha1").update(content).digest("hex")];
	}));
}

export const head = (dir) => tryGit(dir, "rev-parse", "-q", "--verify", "HEAD") ?? EMPTY_TREE;

/** Files that changed since the task started. What the user had already changed, and the task did not touch, is left out. */
export function changedSince(dir, started) {
	const now = dirty(dir);
	if (!now || !started.files) return undefined;
	return [...new Set([...Object.keys(now), ...Object.keys(started.files)])].filter((f) => now[f] !== started.files[f]);
}
const isSpec = (file) => file.startsWith("openspec/");

/** The files of a change, each with a hash that ignores which tasks are ticked. */
function specFiles(dir, change) {
	const root = path.join(dir, "openspec", "changes", change ?? "");
	if (!change || !fs.existsSync(root)) return {};
	return Object.fromEntries(fs.readdirSync(root, { recursive: true }).filter((f) => f.endsWith(".md")).map((f) => [f, crypto.createHash("sha1").update(read(path.join(root, f)).replace(/^(\s*[-*] )\[[^\]]*\]/gm, "$1[ ]")).digest("hex")]));
}

/** Commit only these files, whatever else is changed or staged. Returns the new commit as "abc1234 Subject". */
export function commitFiles(dir, files, message) {
	const present = files.filter((f) => dirty(dir)[f]);
	if (!present.length) return undefined;
	git(dir, "add", "-A", "--", ...present.map(literal));
	try {
		git(dir, "commit", "-q", "-m", message, "--", ...present.map(literal));
	} catch (error) {
		tryGit(dir, "reset", "-q", "--", ...present.map(literal));
		throw error;
	}
	return git(dir, "log", "-1", "--format=%h %s");
}
const literal = (file) => `:(literal)${file}`;

/** Record what the project looks like before a task. Kept when the same task starts again, so earlier work on it still counts. */
function begin({ dir, current, base, repo }, list, id, extra = {}) {
	const before = readJson(current, {});
	if (before.list === list && before.id === id && before.text === extra.text) return;
	if (repo) ignoreTiny(repo);
	fs.rmSync(path.join(dir, ".tiny", "commit.md"), { force: true });
	// Where the whole change began, for the review.
	if (repo && readJson(base, {}).list !== list) write(base, JSON.stringify({ list, sha: head(dir) }));
	write(current, JSON.stringify({ list, id, files: dirty(dir), head: head(dir), ...extra }));
}

/** A task in the user's own words. It has no list, so only the full suite can prove it. */
export function ownTask(text) {
	const at = place();
	// "own-words" alone goes on with the one that was started, after a handoff.
	const goal = text === OWN ? readJson(at.current, {}).text : text;
	if (!goal) return { status: "finished", message: "That task is done." };
	begin(at, OWN, "1", { text: goal });
	const suite = at.config.test || detectTest(at.dir);
	return { status: "task", list: OWN, id: "1", title: goal.split("\n")[0].slice(0, 70), left: 1, brief: `### Your task\n\n${goal}${suite ? `\n\nFull test suite: \`${suite}\`` : ""}` };
}

/** The next unfinished task, as { status: "task", list, id, title, left, brief }, or what stands in the way. */
export function nextTask(name) {
	if (name === OWN) return ownTask(OWN);
	const at = place();
	const { dir, config } = at;
	const all = lists(dir);
	if (name && !all.some((l) => l.name === name)) throw new Stop(`There are no tasks called "${name}".${all.length ? ` Found: ${all.map((l) => l.name).join(", ")}` : ""}`);
	if (!all.length) throw new Stop("There are no tasks here yet. Write a spec first, with the tiny-spec skill.");
	const open = all.filter((l) => (name ? l.name === name : true) && l.tasks.some((t) => !t.done));
	if (!open.length) return { status: "finished", message: `Every task in ${name ?? all.map((l) => l.name).join(", ")} is done.` };
	if (open.length > 1) return { status: "choose", lists: open.map((l) => l.name), message: `Several lists have unfinished tasks. Choose one: ${open.map((l) => `tiny task ${l.name}`).join(", ")}` };

	const [list] = open;
	const left = list.tasks.filter((t) => !t.done);
	const [task] = left;
	begin(at, list.name, task.id, { spec: specFiles(dir, list.change) });

	const role = config.roles[config.phases.implement]?.[0] ?? { target: 20_000 };
	const block = (...args) => Run.prototype.block(role, ...args);
	const suite = config.test || detectTest(dir);
	const done = list.tasks.filter((t) => t.done);
	const decisions = read(path.join(dir, ".tiny", "decisions.md"));
	const start = [`Task ${list.tasks.indexOf(task) + 1} of ${list.tasks.length} in ${list.name}.`, block("Your task", task.text, 0.2)];
	const brief = [
		...start,
		block("Spec, for reference", list.spec(), 0.15),
		done.length && `Already done. Do not undo it:\n${done.map((t) => `- ${t.title}`).join("\n")}`,
		decisions.trim() && block("Decisions made in earlier tasks", decisions, 0.05),
		suite && `Full test suite: \`${suite}\``,
	].filter(Boolean).join("\n\n");
	return { status: "task", list: list.name, id: task.id, title: task.title, left: left.length, brief, short: start.join("\n\n") };
}

/** Prove a task with its own test and the full suite, tick it off, and commit what it changed. */
export async function finishTask(id, name) {
	const at = place();
	const { dir, repo, config, current, blocked } = at;
	const started = readJson(current, {});
	const own = (name ?? started.list) === OWN;
	const list = own ? { name: OWN, tasks: started.text ? [{ id: "1", title: started.text.split("\n")[0].slice(0, 70) }] : [] } : lists(dir).find((l) => l.name === (name ?? started.list));
	const task = list?.tasks.find((t) => t.id === id);
	if (!task) throw new Stop(`There is no task "${id}"${list ? ` in ${list.name}` : ""}. Run: tiny task`);
	const mine = started.list === list.name && started.id === id;
	const result = (message) => {
		const left = list.tasks.filter((t) => !t.done && t !== task);
		return { status: "done", list: list.name, id, left: left.length, message: `${message}${left.length ? ` ${left.length} left. Next: ${left[0].title}` : own ? "" : ` That was the last task in ${list.name}.`}` };
	};
	// A box the model ticked itself proves nothing, so a task that was started is always checked.
	if (task.done && !mine) return result(`Task ${id} was already done.`);

	const question = read(blocked).trim();
	if (question) {
		fs.rmSync(blocked);
		return { status: "blocked", id, message: `Task ${id} needs your answer:\n${tail(question, 1500)}` };
	}
	const failed = (message) => ({ status: "failed", id, message });
	const untouched = () => mine && repo && head(dir) === started.head && !changedSince(dir, started)?.some((f) => !isSpec(f));
	if (untouched()) {
		if (!own) return failed("No files were changed.");
		// The user may have asked a question, which needs no change.
		fs.rmSync(current, { force: true });
		return result("No files were changed, so there was nothing to check or commit.");
	}
	const checks = [...new Set([task.test, config.test || detectTest(dir)].filter(Boolean))];
	for (const command of checks) {
		const { code, output } = await shell(command, dir);
		if (code !== 0) return failed(`Command failed with exit code ${code}: ${command}\n${tail(output)}`);
	}

	// The model may not change the spec it is held to. The user may, so this is reported and not undone.
	const spec = specFiles(dir, list.change);
	const edited = mine && started.spec ? [...new Set([...Object.keys(spec), ...Object.keys(started.spec)])].filter((f) => spec[f] !== started.spec[f]) : [];
	const file = own ? undefined : path.join(dir, list.change ? path.join("openspec", "changes", list.change, "tasks.md") : path.join(LOCAL, id));
	const unticked = file && read(file);
	if (!own && !task.done) {
		if (list.change) tickTask(dir, list.change, task);
		else fs.appendFileSync(file, "\n\nStatus: done\n");
	}
	let committed;
	if (repo && mine && started.files) {
		const message = started.message ?? commitMessage(dir, task.title);
		// The spec goes along: tasks.md now says this task is done.
		const changed = changedSince(dir, started) ?? [];
		const specPaths = list.change ? Object.keys(dirty(dir)).filter((f) => f.startsWith(`openspec/changes/${list.change}/`)) : [];
		try {
			committed = commitFiles(dir, [...new Set([...changed.filter((f) => !isSpec(f)), ...specPaths])], message);
		} catch (error) {
			// Most often a commit hook, which the model can fix. Keep the message for the next try.
			if (file) write(file, unticked);
			write(current, JSON.stringify({ ...started, message }));
			return failed(`The checks pass, but the commit failed. ${error.message}`);
		}
	}
	fs.rmSync(current, { force: true });
	const proof = checks.length ? "is done, and its checks pass." : "is marked done, but nothing proves it: it has no test command and no test suite was found.";
	return result(`${own ? "The task" : `Task ${id}`} ${proof}${committed ? ` Committed ${committed}.` : ""}${edited.length ? ` Check this: the spec changed during the task, in ${edited.join(", ")}.` : ""}`);
}

/** What changed since the first task of the current change, committed or not. */
export function changeDiff() {
	const { dir, repo, base } = place();
	if (!repo) throw new Stop("This is not a git repository, so there is no diff.");
	const { sha } = readJson(base, {});
	const from = sha && (sha === EMPTY_TREE || tryGit(dir, "cat-file", "-e", `${sha}^{commit}`) !== undefined) ? sha : head(dir);
	const only = ["--", ".", ":(exclude).tiny"];
	const untracked = tryGit(dir, "ls-files", "--others", "--exclude-standard", ...only);
	return `${git(dir, "diff", from, ...only)}${untracked ? `\n\nNew files, not committed:\n${untracked}` : ""}`.trim() || "Nothing has changed.";
}
