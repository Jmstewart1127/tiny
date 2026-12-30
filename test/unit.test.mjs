import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseJudge } from "../src/council.mjs";
import { gitCli } from "../src/forge.mjs";
import { proves } from "../src/findings.mjs";
import { checklistError, parseChecklist, parseTask, taskError } from "../src/spec.mjs";
import { applyProposal, checkRetro } from "../src/retro.mjs";

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "tiny-unit-"));

test("task files: tolerant of markdown variants, strict about proof", () => {
	const task = (line) => `# Task: X\n\n**Files:**\n- \`a.ts\`\n- b.ts (new)\n\n${line}\n`;
	assert.deepEqual(parseTask(task("**Test:** `npm test -- a`")), { title: "X", test: "npm test -- a", files: ["a.ts", "b.ts"] });
	assert.equal(taskError(task("Test: npm test"), "t"), undefined);
	assert.match(taskError(task("Test: `true`"), "t"), /always passes/);
	assert.match(taskError(task(""), "t"), /Test:/);
});

test("a check proves a finding only when it really ran and failed", async () => {
	const dir = temp();
	assert.equal((await proves(dir, "exit 1")).proven, true);
	assert.equal((await proves(dir, "exit 0")).proven, false);
	assert.equal((await proves(dir, "no-such-command-here")).proven, false);
	assert.equal((await proves(dir, "node .tiny/repro/missing.mjs")).proven, false);
});

test("judge output must name real candidates", () => {
	const good = { scores: { A: [1], B: [2] }, base: "B", grafts: [{ from: "A", what: "x" }] };
	assert.equal(parseJudge(JSON.stringify(good), ["A", "B"]).verdict.base, "B");
	assert.ok(parseJudge(JSON.stringify({ ...good, base: "C" }), ["A", "B"]).error);
	assert.ok(parseJudge(JSON.stringify({ ...good, grafts: [{ from: "B", what: "x" }] }), ["A", "B"]).error);
});

test("retro: evidence must exist, targets stay inside Tiny, and find must match once", () => {
	const repo = temp();
	const events = [{ id: "E1" }];
	const p = { target: "notes", find: "", text: "- x", evidence: ["E1"] };
	const check = (...proposals) => checkRetro(repo, JSON.stringify({ proposals }), events);
	assert.equal(check(p), undefined);
	assert.match(check({ ...p, evidence: ["E9"] }), /evidence/);
	assert.match(check({ ...p, target: "skill:tiny" }), /not a valid target/);
	assert.match(check({ ...p, target: "skill:spec/tests", find: "no such text" }), /exactly once/);
	assert.match(check({ ...p, target: "skill:../../x" }), /not a valid target/);
	assert.match(check({ ...p, target: "skill:plan", find: "no such text" }), /exactly once/);
	assert.match(applyProposal(repo, { ...p, target: "skill:plan", find: "Decide how to build the goal.", text: "$& Decide." }).text, /\$& Decide\./);
	assert.match(check({ ...p, text: "x".repeat(7000) }), /exceed/);
});

test("OpenSpec checklists: groups, wrapped lines, states and missing tests", () => {
	const text = "## 1. A\n\n- [x] 1.1 Done\n- [ ] 1.2 Do this\n  and that. Test: `npm test`\n\n## 2. B\n- [ ] 2.1 No test";
	const [a, b, c] = parseChecklist(text);
	assert.deepEqual([a.done, b.done, b.test, b.group, b.id, c.group], [true, false, "npm test", "1. A", "1.2", "2. B"]);
	assert.equal(b.plain, "1.2 Do this and that.");
	assert.equal(checklistError(text), "Task 2.1 needs a test command at its end: Test: `command`");
	assert.match(checklistError("# Tasks"), /no tasks/);
});

test("the git CLI follows the origin remote", () => {
	const repo = temp();
	const git = (...args) => execFileSync("git", args, { cwd: repo });
	git("init", "-q");
	git("remote", "add", "origin", "x");
	const pick = (url) => {
		git("remote", "set-url", "origin", url);
		return gitCli({ gitCli: "auto" }, repo).name;
	};
	assert.equal(pick("git@github.com:a/gitlab-tools.git"), "gh");
	assert.equal(pick("https://user:pw@gitlab.example.com/github/b.git"), "glab");
	assert.equal(pick("ssh://git@gitlab.com:22/a/b.git"), "glab");
	assert.throws(() => pick("git@bitbucket.org:a/b.git"), /bitbucket\.org/);
	assert.throws(() => pick("/srv/github/b.git"), /cannot tell/);
});
