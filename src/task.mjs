/** One task at a time in the user's own checkout, for the implement skill. The background loop has its own version in a worktree. */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { detectTest, loadConfig } from "./config.mjs";
import { changedInPause, changedSince, commitFiles, diffSince, dirty, endPause, gather, head, keepCopy, pause } from "./files.mjs";
import { commitMessage, ignoreTiny, Run } from "./run.mjs";
import { FRAMEWORKS, tickTask, unreadableTest } from "./spec.mjs";
import { wasWeak } from "./weak-tests.mjs";
import { git, read, readJson, shell, Stop, tail, tryGit, write } from "./util.mjs";

const LOCAL = ".tiny/tasks";
const OWN = "own-words";
const STATUS = /\n*^Status: done[ \t]*$/m;
const isSpec = (file) => file.startsWith("openspec/");

/** Where Tiny works: the top of the repository, or the current folder outside one. */
export function place() {
	const repo = tryGit(process.cwd(), "rev-parse", "--show-toplevel");
	const dir = repo ?? process.cwd();
	gather(dir, process.cwd());
	const at = (name) => path.join(dir, ".tiny", name);
	return { dir, repo, config: loadConfig(dir), current: at("current-task.json"), shelf: at("started-tasks.json"), base: at("change-base.json"), blocked: at("blocked.md"), noChange: at("no-change.md") };
}

/** Every list of tasks here: .tiny/tasks, and each OpenSpec change. */
function lists(dir) {
	const at = (name, framework, change) => {
		const run = { state: { change } };
		const tasks = framework.tasks(run, dir).map((t) => ({ ...t, done: t.done || (!change && STATUS.test(t.text)) }));
		return { name, change, tasks, spec: () => framework.context(run, dir) };
	};
	const changes = path.join(dir, "openspec", "changes");
	const names = fs.existsSync(changes) ? fs.readdirSync(changes).filter((n) => n !== "archive" && fs.existsSync(path.join(changes, n, "tasks.md"))) : [];
	return [at(LOCAL, FRAMEWORKS.tiny), ...names.map((n) => at(n, FRAMEWORKS.openspec, n))].filter((l) => l.tasks.length);
}

/** The spec a task is held to, each file with a hash that ignores which tasks are done. */
function specFiles(dir, { change }) {
	const root = change ? path.join(dir, "openspec", "changes", change) : path.join(dir, ".tiny");
	if (!fs.existsSync(root)) return {};
	const files = fs.readdirSync(root, { recursive: true }).filter((f) => f.endsWith(".md") && (change || f === "spec.md" || f.startsWith("tasks/")));
	return Object.fromEntries(files.map((f) => [f, crypto.createHash("sha1").update(read(path.join(root, f)).replace(/^(\s*[-*] )\[[^\]]*\]/gm, "$1[ ]").replace(STATUS, "").trimEnd()).digest("hex")]));
}
const differing = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((f) => a[f] !== b[f]);

const fileOf = (dir, list, task) => path.join(dir, list.change ? path.join("openspec", "changes", list.change, "tasks.md") : path.join(LOCAL, task.id));
function mark(dir, list, task, done) {
	if (list.change) tickTask(dir, list.change, task, done);
	else if (done) fs.appendFileSync(fileOf(dir, list, task), "\n\nStatus: done\n");
	else write(fileOf(dir, list, task), `${read(fileOf(dir, list, task)).replace(STATUS, "").trimEnd()}\n`);
	task.done = done;
}

/** A box the model ticked itself proves nothing. Clear those that were open when its task started, and return their names. */
function clearTicks(dir, list, started) {
	if (started.list !== list.name || !started.ticked) return [];
	const wrong = list.tasks.filter((t) => t.done && !started.ticked.includes(t.id));
	for (const task of wrong) mark(dir, list, task, false);
	return wrong.map((t) => t.id);
}

/** Take these files as they are now for the user's own, so the task does not commit them. */
function leaveOut(dir, started, files) {
	const now = dirty(dir) ?? {};
	for (const f of files) {
		if (now[f] === undefined) delete started.files[f];
		else started.files[f] = now[f];
	}
}

/** Record what the project looks like before a task. Kept when the same task starts again, so earlier work on it still counts. */
function begin({ dir, current, shelf, base, repo, noChange }, list, id, name, extra = {}) {
	const key = JSON.stringify([list, id, name]);
	const before = readJson(current, {});
	if (before.key === key) return before;
	if (repo) ignoreTiny(repo);
	const others = readJson(shelf, {});
	if (before.key) others[before.key] = { ...before, left: dirty(dir) };
	const { left, ...kept } = others[key] ?? {};
	delete others[key];
	write(shelf, JSON.stringify(others));
	if (kept.key) {
		// Another task ran in between. What changed meanwhile is not this task's, unless it had touched the file before.
		if (left && kept.files) leaveOut(dir, kept, changedSince(dir, { files: left }).filter((f) => left[f] === kept.files[f]));
		Object.assign(kept, { head: head(dir), ticked: extra.ticked });
		write(current, JSON.stringify(kept));
		return kept;
	}
	for (const file of [path.join(dir, ".tiny", "commit.md"), noChange]) fs.rmSync(file, { force: true });
	// Where the whole change began, for the review. Fixing what a review found is still the same change.
	const from = readJson(base, {});
	if (!extra.checks && (from.list !== list || from.complete)) {
		write(base, JSON.stringify({ list, sha: repo && head(dir) }));
		if (!repo) keepCopy(dir);
	}
	const started = { key, list, id, files: dirty(dir), head: head(dir), ...extra };
	write(current, JSON.stringify(started));
	return started;
}

/** A task in the user's own words. It has no list, so only the full suite can prove it, and `checks` if there are any. */
export function ownTask(text, { checks, title } = {}) {
	const at = place();
	const saved = readJson(at.current, {});
	// "own-words" alone goes on with the one that was started, after a handoff.
	const goal = text === OWN ? saved.text : text;
	if (!goal) return { status: "finished", message: "That task is done." };
	const started = begin(at, OWN, "1", goal, { text: goal, checks, title });
	const suite = at.config.test || detectTest(at.dir);
	return { status: "task", list: OWN, id: "1", title: started.title ?? goal.split("\n")[0].slice(0, 70), left: 1, total: 1, brief: `### Your task\n\n${goal}${suite ? `\n\nFull test suite: \`${suite}\`` : ""}` };
}

/** The next unfinished task, as { status: "task", list, id, title, left, total, brief }, or what stands in the way. */
export function nextTask(name) {
	if (name === OWN) return ownTask(OWN);
	const at = place();
	const { dir, config } = at;
	const all = lists(dir);
	if (name && !all.some((l) => l.name === name)) throw new Stop(`There are no tasks called "${name}".${all.length ? ` Found: ${all.map((l) => l.name).join(", ")}` : ""}`);
	if (!all.length) throw new Stop("There are no tasks here yet. Write a spec first, with the tiny-spec skill.");
	const running = readJson(at.current, {});
	for (const list of all) clearTicks(dir, list, running);
	const open = all.filter((l) => (name ? l.name === name : true) && l.tasks.some((t) => !t.done));
	if (!open.length) return { status: "finished", message: `Every task in ${name ?? all.map((l) => l.name).join(", ")} is done.` };
	if (open.length > 1) return { status: "choose", lists: open.map((l) => l.name), message: `Several lists have unfinished tasks. Choose one: ${open.map((l) => `tiny task ${l.name}`).join(", ")}` };

	const [list] = open;
	const left = list.tasks.filter((t) => !t.done);
	const [task] = left;
	const wrong = unreadableTest(task);
	if (wrong) throw new Stop(wrong);
	begin(at, list.name, task.id, task.title, { spec: specFiles(dir, list), test: task.test, ticked: list.tasks.filter((t) => t.done).map((t) => t.id) });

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
	return { status: "task", list: list.name, id: task.id, title: task.title, left: left.length, total: list.tasks.length, brief, short: start.join("\n\n") };
}

/** Prove a task with its own test and the full suite, tick it off, and commit what it changed. */
export async function finishTask(id, name) {
	const at = place();
	const { dir, repo, config, current, base, blocked, noChange } = at;
	const started = readJson(current, {});
	const own = (name ?? started.list) === OWN;
	const list = own ? { name: OWN, tasks: started.text ? [{ id: "1", title: started.title ?? started.text.split("\n")[0].slice(0, 70) }] : [] } : lists(dir).find((l) => l.name === (name ?? started.list));
	const task = list?.tasks.find((t) => t.id === id);
	if (!task) throw new Stop(`There is no task "${id}"${list ? ` in ${list.name}` : ""}. Run: tiny task`);
	const mine = started.list === list.name && started.id === id;
	const result = (message) => {
		const left = list.tasks.filter((t) => !t.done && t !== task);
		if (!left.length && !started.checks) write(base, JSON.stringify({ ...readJson(base, {}), complete: true }));
		return { status: "done", list: list.name, id, left: left.length, total: list.tasks.length, message: `${message}${left.length ? ` ${left.length} left. Next: ${left[0].title}` : own ? "" : ` That was the last task in ${list.name}.`}` };
	};
	if (task.done && !mine) return result(`Task ${id} was already done.`);

	const question = read(blocked).trim();
	if (question) {
		fs.rmSync(blocked);
		return { status: "blocked", id, message: `Task ${id} needs your answer:\n${tail(question, 1500)}` };
	}
	const failed = (message) => ({ status: "failed", id, message });
	const cleared = clearTicks(dir, list, started).filter((other) => other !== id);

	// Look before the checks run, since they may write files too.
	const changed = (mine && changedSince(dir, started)) || undefined;
	const moved = mine && repo && head(dir) !== started.head;
	const reason = read(noChange).trim();
	const idle = changed && !changed.some((f) => !isSpec(f)) && !moved;
	if (idle && own && !started.checks) {
		// The user may have asked a question, which needs no change.
		fs.rmSync(current, { force: true });
		return result("No files were changed, so there was nothing to check or commit.");
	}
	if (idle && !reason) return failed("No files were changed. If the project already does what this task asks, write one sentence that says why to .tiny/no-change.md, and stop.");

	// The test as it was when the task started: the model may not choose what it is held to.
	const test = mine && started.test ? started.test : task.test;
	const repro = path.join(dir, ".tiny", "repro");
	const kept = path.join(dir, ".tiny", "repro-kept");
	if (started.checks && fs.existsSync(kept)) fs.cpSync(kept, repro, { recursive: true });
	const suite = config.test || detectTest(dir);
	const checks = [...new Set([test, ...(started.checks ?? []), suite].filter(Boolean))];
	for (const command of checks) {
		const { code, output } = await shell(command, dir);
		if (code === 0) continue;
		if (changed) {
			started.made = [...new Set([...(started.made ?? []), ...changedSince(dir, started).filter((f) => !changed.includes(f))])];
			write(current, JSON.stringify(started));
		}
		const swapped = command === test && task.test !== test ? `\nThe task's test was changed during the task, to: ${task.test ?? "nothing"}. Tiny still runs the original. If the original is wrong, say why in .tiny/blocked.md and stop.` : "";
		return failed(`Command failed with exit code ${code}: ${command}\n${tail(output)}${swapped}`);
	}

	const spec = specFiles(dir, list);
	const edited = mine && started.spec ? differing(spec, started.spec) : [];
	const file = own ? undefined : fileOf(dir, list, task);
	const unticked = file && read(file);
	if (!own && !task.done) mark(dir, list, task, true);
	let committed;
	let inner = [];
	const byTests = changed ? changedSince(dir, started).filter((f) => !isSpec(f) && (!changed.includes(f) || started.made?.includes(f))) : [];
	if (repo && changed) {
		// The spec goes along: tasks.md now says this task is done.
		const specPaths = list.change ? Object.keys(dirty(dir)).filter((f) => f.startsWith(`openspec/changes/${list.change}/`)) : [];
		try {
			({ commit: committed, inner } = commitFiles(dir, [...new Set([...changed.filter((f) => !isSpec(f) && !byTests.includes(f)), ...specPaths])], commitMessage(dir, task.title)));
		} catch (error) {
			// Most often a commit hook, which the model can fix, also by changing .tiny/commit.md.
			if (file) write(file, unticked);
			return failed(`The checks pass, but the commit failed. The message comes from .tiny/commit.md. ${error.message}`);
		}
	}
	for (const f of [current, noChange, path.join(dir, ".tiny", "commit.md")]) fs.rmSync(f, { force: true });
	endPause(dir);

	const its = own ? "The task" : `Task ${id}`;
	const proof = !checks.length ? "is marked done, but nothing proves it: it has no test command and no test suite was found."
		: wasWeak(dir, test) ? "is done, and its checks pass. Its own test also passed before the work, so look at this one yourself."
		: test || started.checks || own ? "is done, and its checks pass."
			: "is done as far as the full suite can tell. It has no test of its own.";
	return result([
		`${its} ${proof}`,
		idle && `It needed no change: ${tail(reason, 300)}`,
		committed && `Committed ${committed}.`,
		moved && ownCommits(dir, started, committed?.split(" ")[0]),
		byTests.length && `Not committed, since the test run wrote them: ${byTests.slice(0, 5).join(", ")}.`,
		inner.length && `Not committed, since they have a repository of their own: ${inner.join(", ")}.`,
		cleared.length && `Tiny cleared the boxes of ${cleared.join(", ")}, which the model had ticked without a check.`,
		edited.length && `Check this: the spec changed during the task, in ${edited.join(", ")}.`,
	].filter(Boolean).join(" "));
}

/** The model is told not to commit. When it did, say so, and whether the user's own work went along. */
function ownCommits(dir, started, ours = "") {
	const from = tryGit(dir, "merge-base", started.head, "HEAD");
	const log = from ? git(dir, "log", "--format=%h %s", `${from}..HEAD`).split("\n").filter((l) => l && !(ours && l.startsWith(ours))) : [];
	if (!log.length) return "";
	const files = git(dir, "diff", "--name-only", from, "HEAD").split("\n");
	const yours = Object.keys(started.files ?? {}).filter((f) => files.includes(f));
	return `Check this: Tiny did not make these commits: ${log.slice(0, 3).join("; ")}.${yours.length ? ` They include your own changes to ${yours.join(", ")}.` : ""}`;
}

/** What changed since the first task of the current change, committed or not. */
export function changeDiff() {
	const { dir, base } = place();
	return diffSince(dir, readJson(base, {}).sha) || "Nothing has changed.";
}

const recordOf = (at, kind) => (kind === "tdd" ? path.join(at.dir, ".tiny", "current-tdd.json") : at.current);
const listOf = (at, started) => lists(at.dir).find((l) => l.name === started.list);

/** Nobody works on the task from now until `resumeTask`. */
export function pauseTask() {
	const at = place();
	pause(at.dir);
	const list = listOf(at, readJson(at.current, {}));
	write(path.join(at.dir, ".tiny", "paused-spec.json"), JSON.stringify(list ? specFiles(at.dir, list) : {}));
}

/** What the user changed during the pause. With `keep`, the task commits those files too, and otherwise it leaves them out. */
export function resumeTask(kind, keep) {
	const at = place();
	const file = recordOf(at, kind);
	const started = readJson(file, {});
	const files = changedInPause(at.dir, started).filter((f) => !isSpec(f));
	if (files.length && keep === undefined) return { files };
	if (files.length && !keep) leaveOut(at.dir, started, files);
	// The user may correct the spec, unlike the model.
	const pausedSpec = path.join(at.dir, ".tiny", "paused-spec.json");
	const list = listOf(at, started);
	if (list && started.spec && fs.existsSync(pausedSpec)) {
		const now = specFiles(at.dir, list);
		for (const f of differing(readJson(pausedSpec, {}), now)) started.spec[f] = now[f];
		if (differing(readJson(pausedSpec, {}), now).length) started.test = list.tasks.find((t) => t.id === started.id)?.test;
	}
	if (started.files) write(file, JSON.stringify(started));
	fs.rmSync(pausedSpec, { force: true });
	endPause(at.dir);
	return { files: [] };
}
