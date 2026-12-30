/** One task at a time in the user's own checkout, for the implement skill. The loop has its own version in a worktree. */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { detectTest, loadConfig } from "./config.mjs";
import { Run } from "./run.mjs";
import { FRAMEWORKS, tickTask } from "./spec.mjs";
import { read, readJson, shell, Stop, tail, tryGit, write } from "./util.mjs";

const LOCAL = ".tiny/tasks";
const isDone = (text) => /^Status: done\s*$/m.test(text);

function place() {
	const repo = tryGit(process.cwd(), "rev-parse", "--show-toplevel");
	const dir = repo ?? process.cwd();
	return { dir, config: loadConfig(repo), current: path.join(dir, ".tiny", "current-task.json"), blocked: path.join(dir, ".tiny", "blocked.md") };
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

/** Changes when a file in the project does, apart from specs and Tiny's own files. */
function fingerprint(dir) {
	const only = ["--", ".", ":(exclude).tiny", ":(exclude)openspec"];
	const diff = tryGit(dir, "diff", "HEAD", ...only);
	const untracked = tryGit(dir, "ls-files", "-z", "--others", "--exclude-standard", ...only);
	if (untracked === undefined) return undefined;
	const hash = crypto.createHash("sha1").update(`${tryGit(dir, "rev-parse", "HEAD")}\n${diff}`);
	for (const file of untracked.split("\0").filter(Boolean)) {
		const { size, mtimeMs } = fs.lstatSync(path.join(dir, file), { throwIfNoEntry: false }) ?? {};
		hash.update(`${file} ${size} ${mtimeMs}\n`);
	}
	return hash.digest("hex");
}

/** The next unfinished task, as { status: "task", list, id, title, left, brief }, or what stands in the way. */
export function nextTask(name) {
	const { dir, config, current } = place();
	const all = lists(dir);
	if (name && !all.some((l) => l.name === name)) throw new Stop(`There are no tasks called "${name}".${all.length ? ` Found: ${all.map((l) => l.name).join(", ")}` : ""}`);
	if (!all.length) throw new Stop("There are no tasks here yet. Write a spec first, with the tiny-spec skill.");
	const open = all.filter((l) => (name ? l.name === name : true) && l.tasks.some((t) => !t.done));
	if (!open.length) return { status: "finished", message: `Every task in ${name ?? all.map((l) => l.name).join(", ")} is done.` };
	if (open.length > 1) return { status: "choose", lists: open.map((l) => l.name), message: `Several lists have unfinished tasks. Choose one: ${open.map((l) => `tiny task ${l.name}`).join(", ")}` };

	const [list] = open;
	const left = list.tasks.filter((t) => !t.done);
	const [task] = left;
	// Kept when the same task starts again, so that work from an earlier try still counts.
	const before = readJson(current, {});
	if (before.list !== list.name || before.id !== task.id) write(current, JSON.stringify({ list: list.name, id: task.id, tree: fingerprint(dir) }));

	const role = config.roles[config.phases.implement]?.[0] ?? { target: 20_000 };
	const block = (...args) => Run.prototype.block(role, ...args);
	const suite = config.test || detectTest(dir);
	const done = list.tasks.filter((t) => t.done);
	const decisions = read(path.join(dir, ".tiny", "decisions.md"));
	const brief = [
		`Task ${list.tasks.indexOf(task) + 1} of ${list.tasks.length} in ${list.name}.`,
		block("Your task", task.text, 0.2),
		block("Spec, for reference", list.spec(), 0.15),
		done.length && `Already done, and possibly not committed yet. Do not undo it:\n${done.map((t) => `- ${t.title}`).join("\n")}`,
		decisions.trim() && block("Decisions made in earlier tasks", decisions, 0.05),
		suite && `Full test suite: \`${suite}\``,
	].filter(Boolean).join("\n\n");
	return { status: "task", list: list.name, id: task.id, title: task.title, left: left.length, brief };
}

/** Prove a task with its own test and the full suite, then tick it off. */
export async function finishTask(id, name) {
	const { dir, config, current, blocked } = place();
	const started = readJson(current, {});
	const list = lists(dir).find((l) => l.name === (name ?? started.list));
	const task = list?.tasks.find((t) => t.id === id);
	if (!task) throw new Stop(`There is no task "${id}"${list ? ` in ${list.name}` : ""}. Run: tiny task`);
	const mine = started.list === list.name && started.id === id;
	const result = (message) => {
		const left = list.tasks.filter((t) => !t.done && t !== task);
		return { status: "done", list: list.name, id, left: left.length, message: `${message} ${left.length ? `${left.length} left. Next: ${left[0].title}` : `That was the last task in ${list.name}.`}` };
	};
	// A box the model ticked itself proves nothing, so a task that was started is always checked.
	if (task.done && !mine) return result(`Task ${id} was already done.`);

	const question = read(blocked).trim();
	if (question) {
		fs.rmSync(blocked);
		return { status: "blocked", id, message: `Task ${id} needs your answer:\n${tail(question, 1500)}` };
	}
	const failed = (message) => ({ status: "failed", id, message });
	if (mine && started.tree && fingerprint(dir) === started.tree) return failed("No files were changed.");
	const checks = [...new Set([task.test, config.test || detectTest(dir)].filter(Boolean))];
	for (const command of checks) {
		const { code, output } = await shell(command, dir);
		if (code !== 0) return failed(`Command failed with exit code ${code}: ${command}\n${tail(output)}`);
	}
	if (!task.done) {
		if (list.change) tickTask(dir, list.change, task);
		else fs.appendFileSync(path.join(dir, LOCAL, id), "\n\nStatus: done\n");
	}
	fs.rmSync(current, { force: true });
	return result(checks.length ? `Task ${id} is done, and its checks pass.` : `Task ${id} is marked done, but nothing proves it: it has no test command and no test suite was found.`);
}
