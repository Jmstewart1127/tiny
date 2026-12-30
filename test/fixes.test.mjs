// Mistakes that a review of Tiny proved. One case each, so that none comes back.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { isManaged } from "../src/skill-retro.mjs";
import { provesNothing } from "../src/spec.mjs";
import { world } from "./helpers.mjs";

async function project(t, tasks, options) {
	const w = await world(t, options);
	const put = (name, text) => {
		fs.mkdirSync(path.dirname(path.join(w.repo, name)), { recursive: true });
		fs.writeFileSync(path.join(w.repo, name), text);
	};
	const git = (...args) => execFileSync("git", args, { cwd: w.repo, encoding: "utf8" }).trim();
	const at = (dir, ...args) => execFileSync(process.execPath, [path.join(import.meta.dirname, "..", "bin", "tiny.mjs"), ...args], { cwd: path.join(w.repo, dir), env: w.env, encoding: "utf8" });
	put("package.json", '{"type":"module"}');
	put("index.mjs", "export const x = 1;\n");
	put("notes.md", "a\n");
	if (tasks) put("openspec/changes/c/tasks.md", tasks);
	if (options?.git !== false) {
		git("add", "-A");
		git("commit", "-qm", "first");
	}
	const text = (name) => fs.readFileSync(path.join(w.repo, name), "utf8");
	const step = async (...args) => JSON.parse(await w.tiny("step", ...args));
	return { ...w, put, git, at, text, step, last: () => git("show", "--no-renames", "--name-only", "--format=", "HEAD").split("\n").sort() };
}
const THREE = "## 1. A\n\n- [ ] 1.1 Add a. Test: `test -f a.mjs`\n- [ ] 1.2 Add b. Test: `test -f b.mjs`\n- [ ] 1.3 Add c. Test: `test -f c.mjs`\n";

test("tasks: boxes the model ticked are cleared, and a weaker test does not count", async (t) => {
	const w = await project(t, THREE);
	await w.tiny("task");
	w.put("a.mjs", "");
	w.put("openspec/changes/c/tasks.md", w.text("openspec/changes/c/tasks.md").replaceAll("[ ]", "[x]"));
	assert.match(await w.tiny("task", "--done", "1.1"), /cleared the boxes of 1\.2, 1\.3[\s\S]*2 left/);
	await w.tiny("task");
	w.put("d.mjs", "");
	w.put("openspec/changes/c/tasks.md", w.text("openspec/changes/c/tasks.md").replace("test -f b.mjs", "true"));
	await assert.rejects(w.tiny("task", "--done", "1.2"), /test -f b\.mjs[\s\S]*Tiny still runs the original/);
});

test("tasks: ids that repeat, CRLF, and tests that cannot be read or prove nothing", async (t) => {
	const w = await project(t, "## Backend\r\n\r\n- [ ] 1. Add a. Test: `test -f a.mjs`\r\n\r\n## Frontend\r\n\r\n- [ ] 1. Add b. Test: `test -f b.mjs`\r\n");
	await w.tiny("task");
	w.put("a.mjs", "");
	await w.tiny("task", "--done", "1.");
	assert.match(await w.tiny("task"), /Add b[\s\S]*--done "1\.#2"/);
	w.put("b.mjs", "");
	assert.match(await w.tiny("task", "--done", "1.#2"), /last task/);
	assert.match(w.text("openspec/changes/c/tasks.md"), /\[x\] 1\. Add a[\s\S]*\[x\] 1\. Add b/);
	w.put("openspec/changes/c/tasks.md", "- [ ] 1.1 Add z. Test: node z.mjs\n");
	await assert.rejects(w.tiny("task", "c"), /has a test that Tiny cannot read/);
	for (const command of ["true;", "/bin/true", "npm test || true", "npm test; true", "node -e 0", "sh -c true"]) assert.ok(provesNothing(command), command);
	for (const command of ["npm test", "node --test a.test.mjs", "test -f a.mjs", "cd app && npm test"]) assert.ok(!provesNothing(command), command);
});

test("tasks: no change needs a reason, and renames, deletions and reports of the test run are handled", async (t) => {
	const w = await project(t, "- [ ] 1.1 Export x. Test: `test -f index.mjs`\n");
	await w.tiny("task");
	await assert.rejects(w.tiny("task", "--done", "1.1"), /no-change\.md/);
	w.put(".tiny/no-change.md", "index.mjs already exports x.");
	assert.match(await w.tiny("task", "--done", "1.1"), /index\.mjs already exports x/);
	await w.tiny("task", "--own", "Rename notes");
	w.git("mv", "notes.md", "docs.md");
	assert.match(await w.tiny("task", "own-words", "--done", "1"), /Committed/);
	assert.deepEqual(w.last(), ["docs.md", "notes.md"]);
	assert.equal(w.git("status", "--porcelain"), "");
	await w.tiny("task", "--own", "Drop the docs");
	w.git("rm", "-q", "docs.md");
	assert.match(await w.tiny("task", "own-words", "--done", "1"), /Committed/);
	w.put(".tiny/config.json", JSON.stringify({ test: "echo done > junit.xml" }));
	await w.tiny("task", "--own", "Add a");
	w.put("a.mjs", "");
	assert.match(await w.tiny("task", "own-words", "--done", "1"), /Not committed, since the test run wrote them: junit\.xml/);
	assert.deepEqual(w.last(), ["a.mjs"]);
});

test("tasks: a refused commit message goes back to the model, and its own commits are reported", async (t) => {
	const w = await project(t);
	w.put(".git/hooks/commit-msg", '#!/bin/sh\ngrep -q "^feat: " "$1" || { echo "must start with feat:"; exit 1; }\n');
	fs.chmodSync(path.join(w.repo, ".git/hooks/commit-msg"), 0o755);
	await w.tiny("task", "--own", "Add a");
	w.put("a.mjs", "");
	w.put(".tiny/commit.md", "Add the a module");
	await assert.rejects(w.tiny("task", "own-words", "--done", "1"), /commit\.md[\s\S]*must start with feat:/);
	w.put(".tiny/commit.md", "feat: add the a module");
	assert.match(await w.tiny("task", "own-words", "--done", "1"), /Committed \w+ feat: add the a module/);
	await w.tiny("task", "--own", "Add b");
	w.put("b.mjs", "");
	w.git("add", "b.mjs");
	w.git("commit", "-qm", "feat: mine");
	assert.match(await w.tiny("task", "own-words", "--done", "1"), /did not make these commits: \w+ feat: mine/);
});

test("pause: what the user changes meanwhile stays out of the task, unless they say it belongs", async (t) => {
	const w = await project(t);
	for (const choice of ["leave", "keep"]) {
		await w.tiny("task", "--own", `Add ${choice}`);
		w.put(`${choice}.mjs`, "");
		await w.step("pause");
		w.put("notes.md", `${choice}\n`);
		assert.deepEqual((await w.step("resume", "task")).files, ["notes.md"]);
		await w.step("resume", "task", choice);
		await w.tiny("task", "own-words", "--done", "1");
		assert.deepEqual(w.last(), choice === "keep" ? ["keep.mjs", "notes.md"] : ["leave.mjs"]);
	}
});

test("diff: only the current change, and a task that was put aside keeps its files", async (t) => {
	const w = await project(t);
	for (const name of ["one", "two"]) {
		fs.rmSync(path.join(w.repo, ".tiny", "tasks"), { recursive: true, force: true });
		w.put(`.tiny/tasks/01-${name}.md`, `# Task: Add ${name}\n\nFiles:\n- ${name}.mjs\n\nTest: \`test -f ${name}.mjs\``);
		await w.tiny("task");
		w.put(`${name}.mjs`, `// ${name}\n`);
		if (name === "two") {
			await w.tiny("task", "--own", "Fix the notes");
			w.put("notes.md", "fixed\n");
			await w.tiny("task", "own-words", "--done", "1");
			assert.deepEqual(w.last(), ["notes.md"]);
			await w.tiny("task", ".tiny/tasks");
		}
		await w.tiny("task", ".tiny/tasks", "--done", `01-${name}.md`);
		assert.deepEqual(w.last(), [`${name}.mjs`]);
	}
	const diff = await w.tiny("diff");
	assert.ok(diff.includes("two.mjs") && !diff.includes("one.mjs"), diff);
});

test("without git: tasks, the review's diff and tdd all work, and nothing creates a repository", async (t) => {
	const w = await project(t, undefined, { git: false });
	w.put(".tiny/tasks/01-a.md", "# Task: Add a\n\nFiles:\n- a.mjs\n\nTest: `test -f a.mjs`");
	await w.tiny("task");
	await assert.rejects(w.tiny("task", "--done", "01-a.md"), /exit code 1|No files were changed/);
	w.put("a.mjs", "export const a = 1;\n");
	const done = await w.tiny("task", "--done", "01-a.md");
	assert.ok(/checks pass/.test(done) && !/ommitted/.test(done), done);
	assert.match(await w.tiny("diff"), /\+export const a = 1;/);
	await w.tiny("tdd", "x must be two");
	w.put("x.test.mjs", 'import { x } from "./index.mjs"; if (x !== 2) throw new Error("x is " + x);');
	w.put(".tiny/tdd.json", JSON.stringify({ test: "node x.test.mjs", files: ["x.test.mjs"], expect: "x is 1" }));
	await w.tiny("tdd", "--check");
	w.put("index.mjs", "export const x = 2;\n");
	assert.match(await w.tiny("tdd", "--check"), /The bug is fixed/);
	await w.tiny("setup", "--planner", "stub/stub", "--workhorse", "stub/stub");
	await assert.rejects(w.tiny("run", "--chain", "x"), /--chain makes a pull request per part/);
	assert.equal(fs.existsSync(path.join(w.repo, ".git")), false);
});

test("a subfolder: Tiny's files are found there, and a tdd command runs where it was written", async (t) => {
	const w = await project(t);
	w.put("app/index.mjs", "export const x = 1;\n");
	w.git("add", "-A");
	w.git("commit", "-qm", "app");
	w.at("app", "tdd", "x must be two");
	w.put("app/x.test.mjs", 'import { x } from "./index.mjs"; if (x !== 2) throw new Error("x is " + x);');
	w.put("app/.tiny/tdd.json", JSON.stringify({ test: "node x.test.mjs", files: ["x.test.mjs"], expect: "x is 1" }));
	assert.match(w.at("app", "tdd", "--check"), /fails/);
	w.put("app/index.mjs", "export const x = 2;\n");
	assert.match(w.at("app", "tdd", "--check"), /The bug is fixed/);
	assert.deepEqual(w.last(), ["app/index.mjs", "app/x.test.mjs"]);
});

test("tdd: folders, vague reasons and changed repro scripts are refused", async (t) => {
	const w = await project(t);
	await w.tiny("tdd", "x must be two");
	w.put(".tiny/repro/check.mjs", 'import { x } from "../../index.mjs"; if (x !== 2) throw new Error("x is " + x);');
	const claim = (more) => w.put(".tiny/tdd.json", JSON.stringify({ test: "node .tiny/repro/check.mjs", files: [], expect: "x is 1", impractical: "no test suite here", ...more }));
	claim({ files: ["."] });
	await assert.rejects(w.tiny("tdd", "--check"), /not folders/);
	claim({ expect: "Error" });
	await assert.rejects(w.tiny("tdd", "--check"), /does not show the bug/);
	claim();
	await w.tiny("tdd", "--check");
	w.put(".tiny/repro/check.mjs", "");
	await assert.rejects(w.tiny("tdd", "--check"), /Restore \.tiny\/repro\/check\.mjs/);
});

test("settings: a model chosen for one project does not inherit another model's window or effort", async (t) => {
	const w = await project(t);
	await w.tiny("setup", "--planner", "stub/stub@131072@high", "--workhorse", "stub/stub@131072@high");
	assert.match(await w.tiny("setup", "--project", "--planner", "dead/big-90B"), /planner: dead\/big-90B via pi, 65536 token window, .*default effort/);
});

test("skills in a package folder of pi's are not edited in place, wherever that folder is", async (t) => {
	const w = await project(t);
	const file = path.join(w.env.PI_CODING_AGENT_DIR, "git", "example.test", "p", "SKILL.md");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "x");
	const before = process.env.PI_CODING_AGENT_DIR;
	t.after(() => (before === undefined ? delete process.env.PI_CODING_AGENT_DIR : (process.env.PI_CODING_AGENT_DIR = before)));
	process.env.PI_CODING_AGENT_DIR = w.env.PI_CODING_AGENT_DIR;
	assert.equal(isManaged(file), true);
	assert.equal(isManaged(path.join(w.repo, "index.mjs")), false);
});
