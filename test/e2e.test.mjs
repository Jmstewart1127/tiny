// Drives the real pi and opencode binaries against a scripted model server.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { OPENSPEC, startStub } from "./stub-server.mjs";

const BIN = path.resolve(import.meta.dirname, "..", "bin", "tiny.mjs");
const installed = (bin) => {
	try {
		execFileSync("which", [bin]);
		return true;
	} catch {
		return false;
	}
};

async function world(harness, config = {}, stubOptions = {}) {
	const stub = await startStub(stubOptions);
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tiny-e2e-")));
	const put = (name, text) => {
		const file = path.join(root, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
		return file;
	};
	const env = {
		...process.env,
		NODE_TEST_CONTEXT: undefined, // or a nested node --test passes without running
		PATH: `${root}/bin:${process.env.PATH}`,
		TINY_HOME: `${root}/tiny-home`,
		TINY_CONFIG: put("config.json", JSON.stringify({ harness, gitCli: "gh", context: { target: "60%" }, roles: { planner: { model: "stub/stub" }, workhorse: { model: "stub/stub" } }, ...config })),
		PI_CODING_AGENT_DIR: `${root}/pi`,
		PI_OFFLINE: "1",
		OPENSPEC_TELEMETRY: "0",
		XDG_CONFIG_HOME: `${root}/xdg/config`, XDG_DATA_HOME: `${root}/xdg/data`, XDG_STATE_HOME: `${root}/xdg/state`, XDG_CACHE_HOME: `${root}/xdg/cache`,
		OPENCODE_DISABLE_AUTOUPDATE: "1",
		OPENCODE_CONFIG_CONTENT: JSON.stringify({
			provider: { stub: { npm: "@ai-sdk/openai-compatible", options: { baseURL: stub.url, apiKey: "x" }, models: Object.fromEntries(["stub", "wise"].map((id) => [id, { name: id, tool_call: true, reasoning: true, limit: { context: 65536, output: 4096 } }])) } },
		}),
	};
	put("pi/models.json", JSON.stringify({ providers: { stub: { baseUrl: stub.url, api: "openai-completions", apiKey: "x", models: ["stub", "wise"].map((id) => ({ id, name: id, reasoning: true, contextWindow: 65536, maxTokens: 4096 })) }, dead: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "x", models: [{ id: "gone", name: "gone", contextWindow: 65536, maxTokens: 4096 }] } } }));
	put("pi/settings.json", JSON.stringify({ compaction: { keepRecentTokens: 1 } }));
	fs.chmodSync(put("bin/gh", `#!/bin/sh\n[ "$1" = --version ] && exit\nprintf '%s\\n' "$@" >> "${root}/gh-args"\n[ "$2" = view ] && echo "{\\"state\\":\\"$(cat "${root}/pr-state")\\"}" && exit\necho x >> "${root}/prs"\necho https://example.test/pr/$(grep -c x "${root}/prs")\n`), 0o755);
	fs.chmodSync(put("bin/glab", `#!/bin/sh\n[ "$1" = --version ] && exit\nprintf '%s\\n' "$@" >> "${root}/glab-args"\n[ "$2" = view ] && echo '{"state":"merged"}' && exit\necho "Creating draft merge request"\necho https://gitlab.test/a/b/-/merge_requests/7\n`), 0o755);
	const repo = path.join(root, "repo");
	put("repo/index.mjs", "export const x = 1;\n");
	put("repo/package.json", JSON.stringify({ type: "module", scripts: { test: "node --test" } }));
	const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.test");
	git("config", "user.name", "t");
	git("add", "-A");
	git("commit", "-qm", "first");
	execFileSync("git", ["init", "-q", "--bare", `${root}/origin.git`]);
	git("remote", "add", "origin", `${root}/origin.git`);
	git("push", "-q", "origin", "main");
	const tiny = (...args) => new Promise((resolve) => {
		const child = spawn(process.execPath, [BIN, ...args], { cwd: repo, env });
		let out = "";
		child.stdout.on("data", (c) => (out += c));
		child.stderr.on("data", (c) => (out += c));
		child.on("close", (code) => resolve({ code, out }));
	});
	const runDir = () => path.join(repo, ".tiny", "runs", fs.readdirSync(path.join(repo, ".tiny", "runs")).at(-1));
	return { stub, root, repo, env, git, tiny, runDir, put, close: () => { stub.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}

for (const harness of ["pi", "opencode"]) {
	const options = { skip: !installed(harness) && `${harness} is not installed`, timeout: 300_000 };

	test(`${harness}: full loop recovers from a bad plan, a full context, a false finding and a real bug`, options, async (t) => {
		const w = await world(harness);
		t.after(w.close);
		const { code, out } = await w.tiny("run", "add slugify");
		assert.equal(code, 0, out);
		assert.match(out, /check failed.*missing these headings/);
		assert.match(out, /handoff: at 50\d\d\d tokens, target 39321\n/);
		assert.ok(w.stub.calls.some((c) => c.prompt.includes("FORWARDED-FACT") && c.prompt.includes("# Implement")), "the handoff reaches the next session");
		assert.ok(!w.stub.calls.some((c) => /^# Conversation|continuing our conversation/.test(c.prompt.trimStart())), "the harness does not compact before Tiny acts");
		assert.ok(w.stub.calls.some((c) => c.prompt.trimStart().startsWith("# Review") && c.prompt.includes('"severity": "blocker"')), "prompts arrive unmangled");
		assert.match(out, /finding not proven: Imaginary bug/);
		assert.match(out, /https:\/\/example\.test\/pr\/1/);
		assert.match(fs.readFileSync(`${w.root}/gh-args`, "utf8"), /--draft/);

		const branch = w.git("branch", "--list", "tiny/*", "--format=%(refname:short)");
		assert.equal(w.git("ls-remote", "--heads", "origin", branch).split("\n").length, 1);
		const code2 = w.git("show", `${branch}:index.mjs`);
		assert.match(code2, /\?\? ""/, "the proven bug was fixed");
		assert.doesNotMatch(code2, /stray/, "reviewer edits are thrown away");
		assert.doesNotMatch(w.git("ls-tree", "-r", "--name-only", branch), /\.tiny/);
		assert.equal(w.git("status", "--porcelain"), "", "the user's checkout is untouched");

		const notes = path.join(w.repo, ".tiny", "notes.md");
		assert.equal(fs.existsSync(notes), false, "retro changes nothing before approval");
		const id = path.basename(w.runDir());
		const approved = await w.tiny("approve", id, "1");
		assert.equal(approved.code, 0, approved.out);
		assert.match(fs.readFileSync(notes, "utf8"), /Plans need every heading/);
	});

	test(`${harness}: council on code grafts and leaves a branch`, options, async (t) => {
		const w = await world(harness);
		t.after(w.close);
		const { code, out } = await w.tiny("council", "add slugify");
		assert.equal(code, 0, out);
		const branch = w.git("branch", "--list", "tiny/*", "--format=%(refname:short)");
		assert.match(w.git("show", `${branch}:index.mjs`), /grafted/);
	});

	test(`${harness}: debrief covers uncommitted work and drops unproven findings`, options, async (t) => {
		const w = await world(harness);
		t.after(w.close);
		w.put("repo/index.mjs", "export const slugify = (s) => s.toLowerCase();\n");
		const { code, out } = await w.tiny("debrief");
		assert.equal(code, 0, out);
		assert.match(out, /1 proven finding/);
		assert.match(w.git("status", "--porcelain"), /M index\.mjs/, "uncommitted work is still there");
	});
}

test("run --council --debrief completes", { skip: !installed("pi"), timeout: 300_000 }, async (t) => {
	const w = await world("pi");
	t.after(w.close);
	const { code, out } = await w.tiny("run", "--council", "--debrief", "add slugify");
	assert.equal(code, 0, out);
	assert.match(out, /council winner/);
	assert.match(fs.readFileSync(path.join(w.runDir(), "files", "plan.md"), "utf8"), /grafted/);
});

test("an unreachable model stops the run, and resume finishes it", { skip: !installed("pi"), timeout: 300_000 }, async (t) => {
	const w = await world("pi");
	t.after(w.close);
	const models = path.join(w.root, "pi", "models.json");
	const good = fs.readFileSync(models, "utf8");
	fs.writeFileSync(models, good.replaceAll(/127\.0\.0\.1:\d+/g, "127.0.0.1:9"));
	const first = await w.tiny("run", "add slugify");
	assert.equal(first.code, 1);
	assert.match(first.out, /did not respond/);
	fs.writeFileSync(models, good);
	const second = await w.tiny("resume");
	assert.equal(second.code, 0, second.out);
});

const needs = { skip: !(installed("pi") && installed("openspec")) && "pi or openspec is not installed", timeout: 300_000 };

async function openspecWorld(stubOptions) {
	const w = await world("pi", { spec: "openspec" }, stubOptions);
	const commit = () => { w.git("add", "-A"); w.git("commit", "-qm", "openspec"); w.git("push", "-q", "origin", "main"); };
	w.put("repo/openspec/config.yaml", "schema: spec-driven\nrules:\n  design:\n    - PROJECT-RULE\n");
	w.put("repo/openspec/specs/.gitkeep", "");
	commit();
	return { ...w, commit, branches: () => w.git("branch", "--list", "tiny/*", "--format=%(refname:short)").split("\n").sort() };
}

test("openspec: proposes a valid change, commits it, and ticks tasks itself", needs, async (t) => {
	const w = await openspecWorld();
	t.after(w.close);
	const { code, out } = await w.tiny("run", "Add slugify");
	assert.equal(code, 0, out);
	assert.match(out, /check failed.*(SHALL|[Ss]cenario)/, "openspec's own error goes back to the model");
	assert.ok(w.stub.calls.some((c) => c.prompt.includes("PROJECT-RULE")), "the project's openspec rules reach the model");
	const [branch] = w.branches();
	const tasks = w.git("show", `${branch}:openspec/changes/add-slugify/tasks.md`);
	assert.equal(tasks.match(/- \[x\]/g).length, 2);
	assert.doesNotMatch(tasks, /TAMPERED/);
	assert.match(fs.readFileSync(path.join(w.runDir(), "pr-body.md"), "utf8"), /tiny archive add-slugify/);
	assert.ok(w.stub.calls.filter((c) => c.prompt.trimStart().startsWith("# Review")).every((c) => !/^\+.*Add titles in/m.test(c.prompt)), "spec files are left out of the reviewed diff");
});

test("openspec: an uncommitted change is built as chained PRs, and a council settles a question", needs, async (t) => {
	const w = await openspecWorld({ asks: true });
	t.after(w.close);
	for (const id of ["proposal", "design"]) w.put(`repo/openspec/changes/mine/${id}.md`, OPENSPEC[id]);
	w.put("repo/openspec/changes/mine/.openspec.yaml", "schema: spec-driven\n");
	w.put("repo/openspec/changes/mine/specs/slugs/spec.md", OPENSPEC.specs);
	w.put("repo/openspec/changes/mine/tasks.md", OPENSPEC.tasks.replace(/ Test: `[^`]+`/g, ""));
	const { code, out } = await w.tiny("run", "--change", "mine", "--chain");
	assert.equal(code, 0, out);
	assert.match(out, /You changed task text/, "rewording the user's tasks is refused");
	const [one, two] = w.branches();
	assert.equal(two, `${one}-2`);
	const bases = fs.readFileSync(`${w.root}/gh-args`, "utf8").split("\n").filter((_, i, all) => all[i - 1] === "--base");
	assert.deepEqual(bases, ["main", one]);
	assert.doesNotMatch(w.git("ls-tree", "-r", "--name-only", one), /titles/);
	assert.match(w.git("ls-tree", "-r", "--name-only", two), /titles\.mjs/);
	const body = fs.readFileSync(path.join(w.runDir(), "pr-body.md"), "utf8");
	assert.match(body, /Part 2 of 2\. Based on https:\/\/example\.test\/pr\/1/);
	assert.match(body, /COUNCIL-DECISION/);
	assert.match(w.git("status", "--porcelain"), /openspec\/changes/, "the user's own copy is untouched");
});

test("a question stops a normal run until the user answers it", needs, async (t) => {
	const w = await openspecWorld({ asks: true });
	t.after(w.close);
	const first = await w.tiny("run", "Add slugify");
	assert.equal(first.code, 1);
	assert.match(first.out, /Which alphabet\?/);
	const second = await w.tiny("resume", "--answer", "USER-ANSWER");
	assert.equal(second.code, 0, second.out);
	assert.match(fs.readFileSync(path.join(w.runDir(), "pr-body.md"), "utf8"), /answered by the user: USER-ANSWER/);
});

test("pause after plan and spec, edit, and resume", needs, async (t) => {
	const w = await openspecWorld();
	t.after(w.close);
	const first = await w.tiny("run", "--pause-after", "spec", "Add slugify");
	assert.equal(first.code, 0, first.out);
	const file = path.join(/Read or edit: (.+)/.exec(first.out)[1], "design.md");
	fs.appendFileSync(file, "\nUSER-EDIT\n");
	const second = await w.tiny("resume");
	assert.equal(second.code, 0, second.out);
	assert.match(w.git("show", `${w.branches()[0]}:openspec/changes/add-slugify/design.md`), /USER-EDIT/);

	const plan = await w.tiny("run", "--pause-after", "plan", "Add more");
	assert.equal(plan.code, 0, plan.out);
	fs.appendFileSync(/Read or edit: (.+)/.exec(plan.out)[1], "\nPLAN-EDIT\n");
	const done = await w.tiny("resume");
	assert.equal(done.code, 0, done.out);
	assert.ok(w.stub.calls.some((c) => c.prompt.includes("# Write one OpenSpec") && c.prompt.includes("PLAN-EDIT")));
});

test("archive: refuses unmerged work, then merges specs and reports lost scenarios", needs, async (t) => {
	const w = await openspecWorld();
	t.after(w.close);
	assert.equal((await w.tiny("run", "Add slugify")).code, 0);
	w.git("merge", "-q", w.branches()[0]);
	w.put("pr-state", "OPEN");
	const early = await w.tiny("archive", "add-slugify");
	assert.equal(early.code, 1);
	assert.match(early.out, /is open/);
	w.put("pr-state", "MERGED");
	const { code, out } = await w.tiny("archive", "add-slugify");
	assert.equal(code, 0, out);
	assert.match(out, /1 scenario\(s\) added, 0 gone/);
	assert.match(fs.readFileSync(path.join(w.repo, "openspec/specs/slugs/spec.md"), "utf8"), /SHALL lowercase/);
	w.commit();

	// A MODIFIED block replaces the whole requirement, so a scenario it leaves out disappears.
	w.put("repo/openspec/changes/narrow/.openspec.yaml", "schema: spec-driven\n");
	w.put("repo/openspec/changes/narrow/proposal.md", OPENSPEC.proposal);
	w.put("repo/openspec/changes/narrow/specs/slugs/spec.md", "## MODIFIED Requirements\n\n### Requirement: Slugify\nThe system SHALL lowercase titles.\n\n#### Scenario: Other\n- **WHEN** given B\n- **THEN** returns b\n");
	w.put("repo/openspec/changes/narrow/tasks.md", "## 1. A\n\n- [x] 1.1 Done\n");
	w.commit();
	w.put("repo/openspec/changes/narrow/tasks.md", "## 1. A\n\n- [ ] 1.1 Open\n");
	w.commit();
	assert.match((await w.tiny("archive", "narrow")).out, /1 open task/);
	w.put("repo/openspec/changes/narrow/tasks.md", "## 1. A\n\n- [x] 1.1 Done\n");
	w.commit();
	const lossy = await w.tiny("archive", "narrow");
	assert.equal(lossy.code, 1);
	assert.match(lossy.out, /did not archive narrow[\s\S]*"Basic"/);

	w.put("repo/openspec/changes/narrow/specs/slugs/spec.md", "## REMOVED Requirements\n\n### Requirement: Slugify\n**Reason**: gone\n**Migration**: none\n\n## ADDED Requirements\n\n### Requirement: Other\nThe system SHALL work.\n\n#### Scenario: New\n- **WHEN** a\n- **THEN** b\n");
	w.commit();
	const removed = await w.tiny("archive", "narrow");
	assert.equal(removed.code, 2, removed.out);
	assert.match(removed.out, /CHECK[\s\S]*slugs > Slugify > Basic/);
});

for (const harness of ["pi", "opencode"]) {
	test(`${harness}: compacts instead of handing off when asked to`, { skip: !installed(harness) && `${harness} is not installed`, timeout: 300_000 }, async (t) => {
		const w = await world(harness, { context: { action: "compact", target: 45_000 } });
		t.after(w.close);
		const { code, out } = await w.tiny("run", "add slugify");
		assert.equal(code, 0, out);
		assert.match(out, /compacted: at 50\d\d\d tokens, target 45000/);
		assert.doesNotMatch(out, /handoff/);
		assert.ok(w.stub.calls.some((c) => c.prompt.trimStart().startsWith("Your conversation was compacted") && c.prompt.includes("# Task: Add slugify")), "the instructions are given again");
	});
}

test("the oracle takes over a step that keeps failing, and only that step", { skip: !installed("pi"), timeout: 300_000 }, async (t) => {
	const w = await world("pi", { roles: { planner: "stub/stub", workhorse: "stub/stub", oracle: "stub/wise" } }, { weak: true });
	t.after(w.close);
	const { code, out } = await w.tiny("run", "add slugify");
	assert.equal(code, 0, out);
	assert.match(out, /escalated: implement goes to the oracle after 3 failed attempts/);
	const byOracle = w.stub.calls.filter((c) => c.model === "wise").map((c) => c.prompt.trimStart().split("\n")[0]);
	assert.deepEqual([...new Set(byOracle)], ["# Implement", "# Handoff"]);
});

test("a role falls back to its next model, and remembers which one was down", { skip: !installed("pi"), timeout: 300_000 }, async (t) => {
	const w = await world("pi", { roles: { planner: ["dead/gone", { model: "stub/stub", window: 40_000 }], workhorse: "stub/stub" } });
	t.after(w.close);
	const { code, out } = await w.tiny("run", "add slugify");
	assert.equal(code, 0, out);
	assert.equal(out.match(/model unavailable: dead\/gone/g).length, 1, "the dead model is not tried before every step");
});

test("council: two answers are needed to settle anything", { skip: !installed("pi"), timeout: 120_000 }, async (t) => {
	const roles = { planner: "stub/stub", workhorse: "dead/gone" };
	const w = await world("pi", { roles });
	t.after(w.close);
	const { code, out } = await w.tiny("council", "--doc", "which cache?");
	assert.equal(code, 0, out);
	assert.match(out, /candidate dropped out[\s\S]*council seat filled: planner takes an extra seat[\s\S]*council winner/);
	const angles = w.stub.calls.filter((c) => c.prompt.trimStart().startsWith("# Council candidate") && !c.toolResults).map((c) => /## Your angle\s+(.+)/.exec(c.prompt)[1]);
	assert.equal(new Set(angles).size, 2, "the extra seat has its own angle");
	assert.ok(w.stub.calls.some((c) => c.prompt.trimStart().startsWith("# Judge the council")));

	const alone = await world("pi", { roles }, { lone: true });
	t.after(alone.close);
	const stopped = await alone.tiny("council", "--doc", "which cache?");
	assert.equal(stopped.code, 1, stopped.out);
	assert.match(stopped.out, /settled nothing: it needs 2 finished answers and got 1\. The one answer is in \S+unjudged-planner\.md/);
	assert.ok(!alone.stub.calls.some((c) => c.prompt.trimStart().startsWith("# Judge the council")));
});

test("setup writes fallbacks, the oracle and the context target, and rejects bad values", async (t) => {
	const w = await world("pi");
	t.after(w.close);
	const file = path.join(w.root, "config.json");
	const saved = () => JSON.parse(fs.readFileSync(file, "utf8"));
	const { code, out } = await w.tiny("setup", "--planner", "a/1", "--planner", "b/2", "--planner-window", "32000", "--oracle", "c/3", "--target", "50000", "--when-full", "compact");
	assert.equal(code, 0, out);
	assert.deepEqual(saved().roles.planner, [{ model: "a/1", window: 32000 }, { model: "b/2", window: 32000 }]);
	assert.match(out, /then b\/2 via pi, 32000 token window, compact at 27200/, "a shared target is cut to fit a smaller window");
	assert.match(out, /oracle: c\/3 via pi, 65536 token window, compact at 50000/);
	const bad = await w.tiny("setup", "--target", "12");
	assert.equal(bad.code, 1);
	assert.equal(saved().context.target, 50000, "a rejected value does not break the config");
	assert.equal((await w.tiny("setup", "--planner", "just-a-name")).code, 1);

	assert.equal((await w.tiny("setup", "--planner", "a/1:Q4@16000", "--planner", "b/2", "--oracle", "none", "--target", "default", "--ship", "branch")).code, 0);
	assert.deepEqual(saved().roles.planner, [{ model: "a/1:Q4", window: 16000 }, { model: "b/2", window: 32000 }], "a kept model keeps its window");
	assert.equal(saved().roles.oracle, undefined);
	assert.equal(saved().context.target, null);
	const before = fs.readFileSync(file, "utf8");
	assert.match((await w.tiny("setup")).out, /ship: branch/);
	assert.equal(fs.readFileSync(file, "utf8"), before, "showing the settings does not write them");
});

test("models says which servers are up and the window they really run with", async (t) => {
	const w = await world("pi");
	t.after(w.close);
	const { code, out } = await w.tiny("models");
	assert.equal(code, 0, out);
	assert.match(out, /stub \(127\.0\.0\.1:\d+\): up\n {2}stub\/stub {2}\(running with a 24576 token window\)/);
	assert.match(out, /dead\/|dead \(127\.0\.0\.1:9\): down/);
});

test("GitLab: opens a draft merge request, and archive checks it by id", needs, async (t) => {
	const w = await world("pi", { gitCli: "glab", spec: "openspec" });
	t.after(w.close);
	w.put("repo/openspec/config.yaml", "schema: spec-driven\n");
	w.git("add", "-A");
	w.git("commit", "-qm", "openspec");
	const { code, out } = await w.tiny("run", "Add slugify");
	assert.equal(code, 0, out);
	assert.match(out, /shipped: https:\/\/gitlab\.test\/a\/b\/-\/merge_requests\/7\n/);
	w.git("merge", "-q", w.git("branch", "--list", "tiny/*", "--format=%(refname:short)"));
	const archived = await w.tiny("archive", "add-slugify");
	assert.equal(archived.code, 0, archived.out);
	const args = fs.readFileSync(`${w.root}/glab-args`, "utf8");
	assert.match(args, /--draft\n[\s\S]*--target-branch\nmain\n--yes/);
	assert.match(args, /view\n7\n/);
});

test("a custom command opens the pull request, and an unknown host stops the run at the start", needs, async (t) => {
	const w = await world("pi", { gitCli: { create: 'printf "%s|%s|%s" "$TINY_TITLE" "$TINY_BRANCH" "$TINY_BASE" > "$TINY_BODY_FILE.seen"; echo see https://bitbucket.test/pr/3' } });
	t.after(w.close);
	const { code, out } = await w.tiny("run", "add slugify");
	assert.equal(code, 0, out);
	assert.match(out, /shipped: https:\/\/bitbucket\.test\/pr\/3\n/);
	assert.match(fs.readFileSync(path.join(w.runDir(), "pr-body.md.seen"), "utf8"), /^Add slugify\|tiny\/.+\|main$/);

	assert.equal((await w.tiny("setup", "--git-cli", "auto")).code, 0);
	const calls = w.stub.calls.length;
	const lost = await w.tiny("run", "add more");
	assert.equal(lost.code, 1);
	assert.match(lost.out, /--git-cli/);
	assert.equal(w.stub.calls.length, calls, "no model was called");
	assert.match((await w.tiny("setup", "--git-cli", "bitbucket")).out, /its name alone is not enough[\s\S]*Nothing was changed/);
});

for (const harness of ["pi", "opencode"]) {
	test(`${harness}: each role's effort reaches the model server`, { skip: !installed(harness) && `${harness} is not installed`, timeout: 300_000 }, async (t) => {
		const w = await world(harness, { roles: { planner: { model: "stub/stub", effort: "high" }, workhorse: { model: "stub/stub", effort: "low" } } });
		t.after(w.close);
		const { code, out } = await w.tiny("run", "add slugify");
		assert.equal(code, 0, out);
		const effort = (heading) => [...new Set(w.stub.calls.filter((c) => c.tools && c.prompt.trimStart().startsWith(`# ${heading}\n`)).map((c) => c.effort))];
		assert.deepEqual([effort("Plan"), effort("Implement"), effort("Handoff"), effort("Review")], [["high"], ["low"], ["low"], ["high"]]);
	});
}

test("setup reads window and effort from a model, and changes effort alone", async (t) => {
	const w = await world("pi");
	t.after(w.close);
	const roles = () => JSON.parse(fs.readFileSync(path.join(w.root, "config.json"), "utf8")).roles;
	assert.equal((await w.tiny("setup", "--planner", "a/1:Q4@16000@high", "--planner", "b/2@low", "--workhorse", "c/x@y")).code, 0);
	assert.deepEqual(roles().planner, [{ model: "a/1:Q4", window: 16000, effort: "high" }, { model: "b/2", effort: "low" }]);
	assert.equal(roles().workhorse.model, "c/x@y", "an @ that is part of a name stays there");
	assert.equal((await w.tiny("setup", "--planner-effort", "medium")).code, 0);
	assert.deepEqual(roles().planner.map((m) => [m.window, m.effort]), [[16000, "medium"], [undefined, "medium"]]);
	assert.match((await w.tiny("setup", "--planner-effort", "huge")).out, /effort must be one of/);
});

test("the pi package makes the tiny command available to skills", { skip: !installed("pi"), timeout: 60_000 }, async (t) => {
	const w = await world("pi");
	t.after(w.close);
	const root = path.resolve(import.meta.dirname, "..");
	await new Promise((resolve) => spawn("pi", ["--no-extensions", "-e", root, "--model", "stub/stub", "-p", "WHERE-IS-TINY"], { cwd: w.repo, env: w.env, stdio: "ignore" }).on("close", resolve));
	assert.equal(fs.readFileSync(path.join(w.repo, "where.txt"), "utf8").trim(), path.join(root, "bin", "path", "tiny"));
	assert.match(fs.readFileSync(path.join(w.repo, "help.txt"), "utf8"), /tiny setup/);
});
