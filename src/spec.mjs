import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { commit } from "./run.mjs";
import { git, read, Stop, tail, tryGit, write } from "./util.mjs";

export function missingHeadings(text, headings, file) {
	if (!text.trim()) return `${file} was not written.`;
	const missing = headings.filter((h) => !new RegExp(`^## ${h}\\s*$`, "mi").test(text));
	if (missing.length) return `${file} is missing these headings: ${missing.map((h) => `"## ${h}"`).join(", ")}`;
}

export function parseTask(text) {
	const title = /^#\s*(?:Task:\s*)?(.+)$/m.exec(text)?.[1].trim();
	// Also as a list item, in bold, or with a remark after the command.
	const line = /^[ \t>*_-]*Test[*_]*:[*_]*[ \t]*(.+)$/m.exec(text)?.[1].trim();
	const test = line && (/`([^`]+)`/.exec(line)?.[1] ?? line.replace(/`/g, "")).trim();
	const files = [...(/^\**Files:\**\s*\n((?:\s*[-*] .+\n?)+)/m.exec(text)?.[1] ?? "").matchAll(/[-*] `?([^`\s]+)/g)].map((m) => m[1]);
	return { title, test, files };
}

const TRIVIAL = /^(true|\/bin\/true|:|exit 0|echo\b.*|printf\b.*|node -e 0|sh -c true)$/;
/** True for a command that passes whatever the project does, such as `npm test || true`. */
export function provesNothing(test) {
	const last = test.replace(/'[^']*'|"[^"]*"/g, "Q").split(/;|\n/).map((s) => s.trim()).filter(Boolean).at(-1) ?? "";
	return last.split("||").some((part) => part.split("&&").every((c) => TRIVIAL.test(c.trim())));
}

/** A task whose Test: is there but cannot be read would pass without it. */
export function unreadableTest({ id, text, test }) {
	if (test ? provesNothing(test) : /\bTest[*_]*:/.test(text)) {
		return test ? `The test of task ${id} always passes, so it proves nothing: ${test}. Correct it first.` : `Task ${id} has a test that Tiny cannot read. Write it on the task as Test: \`command\`, with the backticks.`;
	}
}

/** What is wrong with a spec in Tiny's own format. */
export function tinySpecError(dir) {
	const folder = path.join(dir, ".tiny", "tasks");
	const error = missingHeadings(read(path.join(dir, ".tiny", "spec.md")), ["Behavior", "Interfaces", "Edge cases"], ".tiny/spec.md");
	if (error) return error;
	const names = fs.existsSync(folder) ? fs.readdirSync(folder).filter((f) => f.endsWith(".md")) : [];
	if (!names.length) return "No task files in .tiny/tasks/.";
	if (names.length > 8) return `${names.length} tasks is too many. Merge or cut to 8 at most.`;
	return names.map((f) => taskError(read(path.join(folder, f)), `.tiny/tasks/${f}`)).filter(Boolean).join("\n");
}

export function taskError(text, name) {
	const { title, test, files } = parseTask(text);
	if (!title) return `${name} needs a first line like "# Task: short title".`;
	if (!files.length) return `${name} needs a "Files:" line followed by a "- path" list.`;
	if (!test) return `${name} needs a "Test:" line with one shell command.`;
	if (provesNothing(test)) return `${name}: "${test}" always passes, so it proves nothing.`;
}

function cleanTree(dir) {
	git(dir, "reset", "-q", "--hard");
	git(dir, "clean", "-fdq");
}

/*
 * A spec framework provides:
 *   write(run, dir)            produce the spec and tasks, and check them
 *   tasks(run, dir)            [{ id, title, group, text, test, done }] in order
 *   context(run, dir)          the spec text given to the implementer and reviewer
 *   beforeCommit(run, dir, t)  record task `t` as done, as part of its commit
 *   adopt(run, dir)            accept edits the user made while the run was paused
 */

const tiny = {
	async write(run, dir) {
		const suite = run.suite(dir);
		await run.phase({
			skill: "spec", role: run.config.phases.spec, cwd: dir,
			brief: (role) => [
				run.block(role, "Goal", run.state.goal, 0.1),
				run.block(role, "Plan (.tiny/plan.md)", read(path.join(dir, ".tiny", "plan.md"))),
				`Full test suite: ${suite ? `\`${suite}\`` : "none found"}`,
			].join("\n\n"),
			gate: () => tinySpecError(dir),
		});
		// Planning may leave stray edits behind. Implementation starts from a clean tree.
		cleanTree(dir);
	},
	tasks(run, dir) {
		const folder = path.join(dir, ".tiny", "tasks");
		const names = fs.existsSync(folder) ? fs.readdirSync(folder).filter((f) => f.endsWith(".md")).sort() : [];
		return names.map((id) => {
			const text = read(path.join(folder, id));
			const { title = id.replace(/^\d+-|\.md$/g, "").replaceAll("-", " "), test } = parseTask(text);
			return { id, title, group: title, text, test, done: (run.state.tasksDone ?? []).includes(id) };
		});
	},
	context: (_run, dir) => read(path.join(dir, ".tiny", "spec.md")),
	beforeCommit(run, _dir, task) {
		run.save({ tasksDone: [...new Set([...(run.state.tasksDone ?? []), task.id])] });
	},
	adopt(_run, dir) {
		const error = tinySpecError(dir);
		if (error) throw new Stop(`The edited spec has problems:\n${error}`);
	},
};

/** Run the openspec CLI and return its JSON. It prints JSON on failure too. */
export function openspec(dir, ...args) {
	const { error, stdout, stderr } = spawnSync("openspec", [...args, "--json"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 26 });
	if (error) throw new Stop(error.code === "ENOENT" ? "The openspec CLI is not installed. See https://github.com/Fission-AI/OpenSpec" : error.message);
	try {
		return JSON.parse(stdout);
	} catch {
		throw new Stop(`openspec ${args[0]} failed: ${tail((stderr || stdout).trim(), 1000)}`);
	}
}

export const changeDir = (dir, change) => path.join(dir, "openspec", "changes", change);

function validate(dir, change) {
	const { items = [], status = [] } = openspec(dir, "validate", change, "--strict");
	const item = items.find((i) => i.id === change);
	if (item?.valid) return;
	return (item?.issues ?? status).map((i) => `${i.path ? `${i.path}: ` : ""}${i.message}`).join("\n") || `openspec could not validate ${change}.`;
}

/** Text of every file an OpenSpec path names. It may be a glob such as specs/**\/*.md. */
function readPath(root, pattern) {
	if (!pattern.includes("*")) return read(path.join(root, pattern));
	const base = path.join(root, pattern.slice(0, pattern.indexOf("*")));
	if (!fs.existsSync(base)) return "";
	return fs.readdirSync(base, { recursive: true }).filter((f) => f.endsWith(".md")).sort()
		.map((f) => `<!-- ${path.relative(root, path.join(base, f))} -->\n${read(path.join(base, f)).trim()}`).join("\n\n");
}

/** Checkbox tasks from tasks.md. A task may continue on the indented lines below it. */
export function parseChecklist(text) {
	const tasks = [];
	let group = "Tasks";
	let current;
	for (const [line, raw] of text.split(/\r?\n/).entries()) {
		const heading = /^##\s+(.+?)\s*$/.exec(raw);
		const box = /^\s*[-*]\s+\[([^\]]*)\]\s+(.+)$/.exec(raw);
		if (heading) {
			group = heading[1];
			current = undefined;
		} else if (box) {
			current = { line, group, done: box[1].trim().toLowerCase() === "x", text: box[2].trim() };
			tasks.push(current);
		} else if (current && /^\s+\S/.test(raw)) current.text += `\n${raw.trim()}`;
		else current = undefined;
	}
	const seen = {};
	return tasks.map((t) => {
		const test = [...t.text.matchAll(/\bTest[*_]*:[*_]*\s*`([^`]+)`/g)].at(-1)?.[1].trim();
		const plain = t.text.replace(/\s*[*_]*\bTest[*_]*:[*_]*\s*`[^`]+`\.?/g, "").replace(/\s+/g, " ").trim();
		// Some lists start their numbers again under each heading.
		const number = /^[\d.]+/.exec(plain)?.[0] ?? `line ${t.line + 1}`;
		const nth = (seen[number] = (seen[number] ?? 0) + 1);
		return { ...t, id: nth > 1 ? `${number}#${nth}` : number, title: plain.split("\n")[0].slice(0, 100), plain, test };
	});
}

export function checklistError(text) {
	const tasks = parseChecklist(text);
	if (!tasks.length) return 'tasks.md has no tasks. Write each as "- [ ] 1.1 Description. Test: `command`".';
	return tasks.filter((t) => !t.done).map((t) => {
		if (!t.test) return `Task ${t.id} needs a test command at its end: Test: \`command\``;
		if (provesNothing(t.test)) return `Task ${t.id}: "${t.test}" always passes, so it proves nothing.`;
	}).filter(Boolean).join("\n");
}

const tasksFile = (dir, change) => path.join(changeDir(dir, change), "tasks.md");

export function tickTask(dir, change, task, done = true) {
	const file = tasksFile(dir, change);
	const lines = read(file).split("\n");
	lines[task.line] = lines[task.line].replace(/\[[^\]]*\]/, done ? "[x]" : "[ ]");
	write(file, lines.join("\n"));
}

export function newChangeName(dir, goal) {
	const slug = goal.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+/, "").slice(0, 40).replace(/-+$/, "") || "change";
	const root = path.join(dir, "openspec", "changes");
	const archived = fs.existsSync(path.join(root, "archive")) ? fs.readdirSync(path.join(root, "archive")) : [];
	const taken = (name) => fs.existsSync(path.join(root, name)) || archived.some((a) => a.endsWith(`-${name}`));
	let name = slug;
	for (let n = 2; taken(name); n++) name = `${slug}-${n}`;
	return name;
}

const finished = (artifact) => ["done", "skipped"].includes(artifact?.status);

export function artifactError(dir, change, id) {
	const { artifacts, artifactPaths } = openspec(dir, "status", "--change", change);
	const has = (name) => finished(artifacts.find((a) => a.id === name));
	if (!has(id)) return `OpenSpec does not see the ${id} artifact at ${path.relative(dir, changeDir(dir, change))}/${artifactPaths?.[id]?.outputPath ?? id}.`;
	// A change without specs never validates, so wait until they exist.
	const invalid = has("specs") && validate(dir, change);
	if (invalid) return invalid;
	if (id === "tasks") return checklistError(read(tasksFile(dir, change)));
}

/** The artifact to write next, with its instructions and its check. Nothing when all of them exist. */
export function nextArtifact(run, dir) {
	const { change } = run.state;
	const root = changeDir(dir, change);
	const { artifacts } = openspec(dir, "status", "--change", change);
	const next = artifacts.find((a) => a.status === "ready");
	if (!next) {
		const stuck = artifacts.filter((a) => !finished(a));
		if (stuck.length) throw new Stop(`OpenSpec will not continue. Unfinished: ${stuck.map((a) => a.id).join(", ")}`);
		return;
	}
	const info = openspec(dir, "instructions", next.id, "--change", change);
	const suite = run.suite(dir);
	return {
		id: next.id,
		brief: (role) => [
			`Write the **${next.id}** artifact to \`${path.relative(dir, root)}/${info.outputPath}\`.`,
			run.block(role, "Goal", run.state.goal, 0.05),
			next.id === "proposal" || next.id === "design" ? run.block(role, "Plan", read(path.join(dir, ".tiny", "plan.md")), 0.12) : "",
			info.context && run.block(role, "Project context", String(info.context), 0.05),
			info.rules?.length ? run.block(role, "Project rules", info.rules.map((r) => `- ${r}`).join("\n"), 0.05) : "",
			run.block(role, "OpenSpec instructions", info.instruction ?? "", 0.1),
			run.block(role, "Template", info.template ?? "", 0.05),
			...(info.dependencies ?? []).map((d) => run.block(role, `Already written: ${d.path}`, readPath(root, d.path), 0.1)),
			next.id === "tasks" && suite ? `Full test suite: \`${suite}\`` : "",
		].filter(Boolean).join("\n\n"),
		gate: () => artifactError(dir, change, next.id),
	};
}

/** What is wrong with a change whose artifacts all exist. */
export const changeError = (dir, change) => validate(dir, change) ?? checklistError(read(tasksFile(dir, change)));

const openspecFramework = {
	async write(run, dir) {
		if (!fs.existsSync(path.join(dir, "openspec"))) {
			throw new Stop('"spec" is set to "openspec", but the last commit has no openspec/ folder. Run `openspec init`, commit it, and start again.');
		}
		if (run.state.options.change) this.importChange(run, dir);
		else await this.propose(run, dir);
		const { change } = run.state;
		const invalid = validate(dir, change);
		if (invalid) throw new Stop(`openspec validate fails for ${change}:\n${invalid}`);
		if (checklistError(read(tasksFile(dir, change)))) await this.addTests(run, dir);
		this.commitSpec(dir, change, `Spec: ${change}`);
		if (!this.tasks(run, dir).some((t) => !t.done)) throw new Stop(`Every task in ${change} is already done.`);
	},

	/** Use a change the user wrote. It may not be committed yet, so copy it from their checkout. */
	importChange(run, dir) {
		const { change } = run.state.options;
		const from = changeDir(run.repo, change);
		if (!/^[\w.-]+$/.test(change) || change === "archive" || !fs.existsSync(from)) throw new Stop(`There is no change called "${change}" in openspec/changes/.`);
		if (!run.state.change) {
			fs.rmSync(changeDir(dir, change), { recursive: true, force: true });
			fs.cpSync(from, changeDir(dir, change), { recursive: true });
			run.save({ change });
		}
	},

	/** Write one artifact per session, in the order and format the project's OpenSpec schema gives. */
	async propose(run, dir) {
		if (!run.state.change) {
			const change = newChangeName(dir, run.state.goal);
			openspec(dir, "new", "change", change);
			run.save({ change });
		}
		for (;;) {
			const next = nextArtifact(run, dir);
			if (!next) return;
			await run.phase({ skill: "spec/openspec", role: run.config.phases.spec, cwd: dir, brief: next.brief, gate: next.gate });
		}
	},

	/** Give each open task a test command, and change nothing else in the user's file. */
	async addTests(run, dir) {
		const { change } = run.state;
		const file = tasksFile(dir, change);
		const original = read(file);
		const shape = (text) => JSON.stringify(parseChecklist(text).map((t) => [t.group, t.done, t.plain.replace(/\.$/, "")]));
		await run.phase({
			skill: "spec/tests", role: run.config.phases.spec, cwd: dir,
			brief: (role) => [
				`File to edit: \`${path.relative(dir, file)}\``,
				run.block(role, "Its content now", original, 0.2),
				run.block(role, "The change", this.context(run, dir), 0.2),
				run.suite(dir) && `Full test suite: \`${run.suite(dir)}\``,
			].filter(Boolean).join("\n\n"),
			gate: () => {
				if (shape(read(file)) !== shape(original)) {
					write(file, original);
					return "You changed task text, order or checkboxes. The file has been restored. Only add Test: `command` to the end of tasks.";
				}
				return checklistError(read(file));
			},
		});
	},

	commitSpec(dir, change, message) {
		git(dir, "add", "-A", "--", changeDir(dir, change));
		if (tryGit(dir, "diff", "--cached", "--quiet") === undefined) git(dir, "commit", "-q", "-m", message);
		cleanTree(dir);
	},

	tasks: (run, dir) => parseChecklist(read(tasksFile(dir, run.state.change))).map((t) => ({ ...t, text: `# Task ${t.title}\n\nPart of: ${t.group}\n\n${t.text}` })),

	context(run, dir) {
		const root = changeDir(dir, run.state.change);
		return [readPath(root, "specs/**/*.md"), read(path.join(root, "design.md"))].filter(Boolean).join("\n\n");
	},

	beforeCommit(run, dir, task, from = "HEAD") {
		const { change } = run.state;
		// The implementer must not change the spec it is held to, not even in a commit of its own.
		git(dir, "checkout", "-q", from, "--", changeDir(dir, change));
		if (!task) return;
		tickTask(dir, change, task);
	},

	adopt(run, dir) {
		const { change } = run.state;
		if (!change || !fs.existsSync(changeDir(dir, change))) return;
		const error = changeError(dir, change);
		if (error) throw new Stop(`The edited change has problems:\n${error}`);
		this.commitSpec(dir, change, `Spec: edit ${change}`);
	},
};

export const FRAMEWORKS = { tiny, openspec: openspecFramework };
