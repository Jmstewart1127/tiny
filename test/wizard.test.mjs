import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { OPENSPEC, startStub } from "./stub-server.mjs";
import { chain, isManaged, ownSkill, readProposals, transcript, usedSkills } from "../src/skill-retro.mjs";
import { records, trouble } from "../src/telemetry.mjs";
import { wizard } from "../src/wizard.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const BIN = path.join(ROOT, "bin", "tiny.mjs");
const hasPi = (() => {
	try {
		return !!execFileSync("which", ["pi"]);
	} catch {
		return false;
	}
})();

/** A repository, a model server, and a tiny command that uses its own settings. */
async function world(t) {
	const stub = await startStub();
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tiny-wizard-")));
	const children = [];
	t.after(async () => {
		// pi saves things on its way out.
		await Promise.all(children.map((c) => new Promise((resolve) => (c.exitCode ?? c.signalCode) === null ? c.once("exit", resolve).kill() : resolve())));
		stub.close();
		fs.rmSync(root, { recursive: true, force: true });
	});
	const repo = path.join(root, "repo");
	fs.mkdirSync(path.join(root, "pi"));
	fs.mkdirSync(repo);
	execFileSync("git", ["init", "-q"], { cwd: repo });
	const provider = (baseUrl, models) => ({ baseUrl, api: "openai-completions", apiKey: "x", models: models.map((m) => ({ name: m.id, maxTokens: 4096, ...m })) });
	fs.writeFileSync(path.join(root, "pi", "models.json"), JSON.stringify({
		providers: {
			dead: provider("http://127.0.0.1:9/v1", [{ id: "big-90B", contextWindow: 65536 }]),
			stub: provider(stub.url, [{ id: "stub", contextWindow: 16384, reasoning: true }]),
		},
	}));
	const env = { ...process.env, NODE_TEST_CONTEXT: undefined, TINY_CONFIG: path.join(root, "config.json"), PI_CODING_AGENT_DIR: path.join(root, "pi"), PI_OFFLINE: "1", TINY_HOME: path.join(root, "home") };
	const tiny = (...args) => new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [BIN, ...args], { cwd: repo, env });
		let out = "";
		child.stdout.on("data", (c) => (out += c));
		child.stderr.on("data", (c) => (out += c));
		child.on("close", (code) => (code ? reject(new Error(out.trim())) : resolve(out.trim())));
	});
	const read = (file) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined);
	return { stub, children, repo, env, tiny, saved: () => read(env.TINY_CONFIG), project: () => read(path.join(repo, ".tiny", "config.json")) };
}

/** Answers each dialog in turn: a pattern picks the option it matches, a string types, undefined is Esc. */
function dialogs(answers) {
	const seen = [];
	const next = (title, options) => {
		assert.ok(answers.length, `unexpected dialog: ${title}\n${options?.join("\n")}`);
		seen.push({ title, options });
		return answers.shift();
	};
	return {
		seen,
		left: answers,
		status() {},
		async select(title, options) {
			const want = next(title, options);
			if (want === undefined) return undefined;
			const hit = options.find((o) => want.test(o));
			assert.ok(hit, `${want} is not in "${title}":\n${options.join("\n")}`);
			return hit;
		},
		async input(title) {
			return next(title);
		},
	};
}

test("wizard: first setup asks three things, then shows a summary that can be changed", async (t) => {
	const w = await world(t);
	const ui = dialogs([/^stub\/stub/, /^high/, /^dead\//, /^32768/, /^branch/, /Planner:/, /^stub\/stub/, /^high/, /fallback/, /^dead/, /^Another/, "nonsense", "20,000", /^Done/, /^Context target: 85%/, /percentage/, "95", "70%", /Context target: 70%/, /tokens/, "9000", /^Save/]);
	const out = await wizard(ui, w.tiny);
	assert.deepEqual(ui.left, []);
	assert.match(ui.seen[0].title, /^Step 1 of 3\. Planner/);
	assert.match(ui.seen[0].options[0], /^stub\/stub {2}\(up, 16K window\)$/, "a server that is up comes before a bigger model that is down, and pi's limit caps its window");
	assert.ok(!ui.seen.some((d) => /window for stub/.test(d.title)), "a reported window is not asked about");
	assert.ok(!ui.seen.some((d) => /should dead/.test(d.title)), "effort is not asked for a model that ignores it");
	assert.match(ui.seen.find((d) => /whole number/.test(d.title)).title, /at least 8000/);
	assert.deepEqual(w.saved(), {
		context: { target: 9000 },
		ship: "branch",
		roles: { planner: [{ model: "stub/stub", window: 16384, effort: "high" }, { model: "dead/big-90B", window: 20000 }], workhorse: { model: "dead/big-90B", window: 32768 } },
	});
	assert.match(out, /Saved/);
});

test("wizard: a second visit starts at the summary, saves only changes, and Esc changes nothing", async (t) => {
	const w = await world(t);
	await w.tiny("setup", "--planner", "stub/stub@16384@low", "--workhorse", "stub/stub@16384", "--oracle", "x/y", "--ship", "draft-pr", "--pr-command", "echo it's $TINY_TITLE");
	const before = w.saved();
	const escape = dialogs([/^Planner/, undefined, /^Shipping/, /^branch/, undefined]);
	assert.equal(await wizard(escape, w.tiny), undefined);
	assert.match(escape.seen[0].options[0], /^Close, nothing to save/);
	assert.match(escape.seen.at(-1).options[0], /^Save/);
	assert.ok(!escape.seen.at(-1).options.some((o) => /^Git CLI/.test(o)), "no git CLI line when nothing is pushed");
	assert.deepEqual(w.saved(), before);

	const ui = dialogs([/^Oracle/, /^No oracle/, /^Applies to: all/, /^Specs/, /^openspec/, /^Save/]);
	await wizard(ui, w.tiny);
	assert.deepEqual(w.saved(), before, "the shared settings stay as they were");
	assert.equal(w.project().spec, "openspec");
	assert.deepEqual(Object.keys(w.project()).sort(), ["roles", "spec"]);
});

test("wizard: a git command of your own is saved exactly, and a refused save returns to the summary", async (t) => {
	const w = await world(t);
	await w.tiny("setup", "--planner", "stub/stub@16384", "--workhorse", "stub/stub@16384");
	const command = `bb pr create --title "$TINY_TITLE" --note 'it is @here'`;
	await wizard(dialogs([/^Git CLI/, /^Another/, command, /^Save/]), w.tiny);
	assert.deepEqual(w.saved().gitCli, { create: command });

	let refuse = true;
	const flaky = (...args) => (args[0] === "setup" && !args.includes("--json") && refuse ? ((refuse = false), Promise.reject(new Error("disk full"))) : w.tiny(...args));
	const ui = dialogs([/^Shipping/, /^branch/, /^Save/, /^Save/]);
	await wizard(ui, flaky);
	assert.match(ui.seen.at(-1).title, /disk full/);
	assert.equal(w.saved().ship, "branch");
});

test("pi: /tiny setup, /tiny-setup and /skill:tiny-setup all open the wizard", { skip: !hasPi, timeout: 60_000 }, async (t) => {
	const w = await world(t);
	const pi = spawn("pi", ["--mode", "rpc", "--no-extensions", "-e", ROOT, "--model", "stub/stub", "--no-session"], { cwd: w.repo, env: w.env });
	w.children.push(pi);
	const waiting = [];
	const events = [];
	let rest = "";
	pi.stdout.on("data", (chunk) => {
		const lines = (rest + chunk).split("\n");
		rest = lines.pop();
		for (const line of lines.filter(Boolean)) {
			const event = JSON.parse(line);
			if (event.type !== "extension_ui_request" || !["select", "input", "notify"].includes(event.method)) continue;
			if (waiting.length) waiting.shift()(event);
			else events.push(event);
		}
	});
	const next = () => (events.length ? Promise.resolve(events.shift()) : new Promise((resolve) => waiting.push(resolve)));
	const send = (message) => pi.stdin.write(`${JSON.stringify(message)}\n`);
	for (const message of ["/tiny setup", "/tiny-setup", "/skill:tiny-setup"]) {
		send({ type: "prompt", message });
		const dialog = await next();
		assert.equal(dialog.method, "select", JSON.stringify(dialog));
		assert.match(dialog.title, /^Step 1 of 3/, message);
		send({ type: "extension_ui_response", id: dialog.id, cancelled: true });
		assert.match((await next()).message, /Nothing was changed/);
	}
	assert.equal(w.saved(), undefined);
});

test("pi: a step skill switches the session to the model and effort of its role", { skip: !hasPi, timeout: 60_000 }, async (t) => {
	const w = await world(t);
	const file = path.join(w.env.PI_CODING_AGENT_DIR, "models.json");
	const config = JSON.parse(fs.readFileSync(file, "utf8"));
	config.providers.stub.models.push({ ...config.providers.stub.models[0], id: "wise", name: "wise" });
	fs.writeFileSync(file, JSON.stringify(config));
	await w.tiny("setup", "--planner", "dead/big-90B@65536", "--planner", "stub/wise@16384@high", "--workhorse", "stub/stub@16384@low");
	const ask = async (text) => {
		const from = w.stub.calls.length;
		await new Promise((resolve) => spawn("pi", ["--no-extensions", "-e", ROOT, "--model", "stub/stub", "--thinking", "medium", "--no-session", "-p", text], { cwd: w.repo, env: w.env, stdio: "ignore" }).on("close", resolve));
		const { model, effort } = w.stub.calls.slice(from).find((c) => c.tools) ?? {};
		return [model, effort];
	};
	assert.deepEqual(await ask("/skill:tiny-plan add a thing"), ["wise", "high"], "the planner's fallback, since its first model is down");
	assert.deepEqual(await ask("/skill:tiny-debrief"), ["wise", "high"]);
	assert.deepEqual(await ask("/skill:tiny-implement add a thing"), ["stub", "low"]);
	assert.deepEqual(await ask("hello"), ["stub", "medium"], "other prompts keep the session's model");
	await w.tiny("setup", "--planner", "dead/big-90B@65536");
	assert.deepEqual(await ask("/skill:tiny-plan add a thing"), ["stub", "medium"], "nothing available: stay on the current model");
});

/** pi in RPC mode, with everything it tells the user. */
function rpc(t, w) {
	const pi = spawn("pi", ["--mode", "rpc", "--no-extensions", "-e", ROOT, "--model", "stub/stub"], { cwd: w.repo, env: w.env });
	w.children.push(pi);
	const said = [];
	let rest = "";
	let check = () => {};
	pi.stdout.on("data", (chunk) => {
		const lines = (rest + chunk).split("\n");
		rest = lines.pop();
		for (const line of lines.filter(Boolean)) {
			const event = JSON.parse(line);
			if (event.type !== "extension_ui_request") continue;
			if (event.method === "notify") said.push(event.message);
			if (event.method === "select") pi.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: event.id, value: event.options.find((o) => /this project only/.test(o)) ?? event.options[0] })}\n`);
		}
		check();
	});
	return {
		said,
		send: (message) => pi.stdin.write(`${JSON.stringify({ type: "prompt", message })}\n`),
		until: (pattern) => new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`never said ${pattern}:\n${said.join("\n")}`)), 40_000);
			check = () => said.some((m) => pattern.test(m)) && (clearTimeout(timer), resolve());
			check();
		}),
	};
}

function openspecChange(w) {
	const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd: w.repo });
	const put = (name, text) => {
		fs.mkdirSync(path.dirname(path.join(w.repo, name)), { recursive: true });
		fs.writeFileSync(path.join(w.repo, name), text);
	};
	put("package.json", '{"type":"module"}');
	put("index.mjs", "export const x = 1;\n");
	put("openspec/changes/slugs/tasks.md", OPENSPEC.tasks);
	put("openspec/changes/slugs/design.md", "DESIGN-NOTE");
	git("add", "-A");
	git("commit", "-qm", "first");
	return { git, put, tasks: () => fs.readFileSync(path.join(w.repo, "openspec/changes/slugs/tasks.md"), "utf8") };
}

test("task: gives one task, and ticks it only after a change and passing checks", async (t) => {
	const w = await world(t);
	const { put, tasks, git } = openspecChange(w);
	assert.match(await w.tiny("task"), /Task 1 of 2 in slugs[\s\S]*Add slugify[\s\S]*DESIGN-NOTE[\s\S]*--done "1\.1"/);
	await assert.rejects(w.tiny("task", "--done", "1.1"), /No files were changed/);
	put("index.test.mjs", 'import "./index.mjs"; throw new Error("nope");');
	put("openspec/changes/slugs/tasks.md", tasks().replace("- [ ] 1.1", "- [x] 1.1"));
	await assert.rejects(w.tiny("task", "--done", "1.1"), /exit code 1: node --test index\.test\.mjs/, "a box the model ticked itself is still checked");
	put("index.test.mjs", 'import "./index.mjs";');
	put(".tiny/commit.md", "Turn titles into slugs\n\nLinks broke on spaces.");
	put(".git/hooks/pre-commit", "#!/bin/sh\necho LINT-ERROR; exit 1");
	fs.chmodSync(path.join(w.repo, ".git/hooks/pre-commit"), 0o755);
	put("openspec/changes/slugs/tasks.md", tasks().replace("- [x] 1.1", "- [ ] 1.1"));
	await assert.rejects(w.tiny("task", "--done", "1.1"), /commit failed[\s\S]*LINT-ERROR/);
	assert.match(tasks(), /- \[ \] 1\.1/, "not ticked until it is committed");
	fs.rmSync(path.join(w.repo, ".git/hooks/pre-commit"));
	assert.match(await w.tiny("task", "--done", "1.1"), /Committed \w+ Turn titles into slugs\. 1 left\. Next: 2\.1 Add titles/);
	assert.match(git("log", "-1", "--format=%b").toString(), /Links broke on spaces/);
	assert.match(await w.tiny("task"), /Task 2 of 2[\s\S]*Already done[\s\S]*- 1\.1/);
	put(".tiny/blocked.md", "Which alphabet?");
	await assert.rejects(w.tiny("task", "--done", "2.1"), /needs your answer:\nWhich alphabet/);

	put(".tiny/tasks/01-a.md", "# Task: A\n\nFiles:\n- a.mjs\n\nTest: `test -f a.mjs`");
	await assert.rejects(w.tiny("task"), /Choose one: tiny task \.tiny\/tasks, tiny task slugs/);
	await w.tiny("task", ".tiny/tasks");
	put("a.mjs", "");
	assert.match(await w.tiny("task", ".tiny/tasks", "--done", "01-a.md"), /last task/);
	assert.equal(git("show", "--name-only", "--format=%s", "HEAD").toString().trim(), "A\n\na.mjs");

	await w.tiny("task", "--own", "Add a thing");
	assert.match(await w.tiny("task", "own-words", "--done", "1"), /nothing to check or commit/);
	await w.tiny("task", "--own", "Add a thing");
	put("b.mjs", "");
	assert.match(await w.tiny("task", "own-words", "--done", "1"), /Committed \w+ Add a thing\./);
	assert.match(await w.tiny("task", ".tiny/tasks"), /Every task in \.tiny\/tasks is done/);
});

test("pi: tiny-implement goes through the tasks, commits each, and hands off only when the context fills up", { skip: !hasPi, timeout: 90_000 }, async (t) => {
	const w = await world(t);
	const file = path.join(w.env.PI_CODING_AGENT_DIR, "models.json");
	fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("16384", "65536"));
	await w.tiny("setup", "--planner", "stub/stub@65536", "--workhorse", "stub/stub@65536@low", "--target", "60%");
	const { tasks, put, git } = openspecChange(w);
	put("mine.txt", "not part of any task");
	const pi = rpc(t, w);
	await w.tiny("setup", "--workhorse", "dead/big-90B@65536");
	await w.tiny("setup", "--telemetry", "on");
	pi.send("/skill:tiny-implement");
	await pi.until(/was not started/);
	assert.equal(w.stub.calls.length, 0, "a workhorse that is down does not quietly become another model");
	await w.tiny("setup", "--workhorse", "stub/stub@65536@low");
	pi.send("/skill:tiny-implement");
	await pi.until(/last task in slugs/);
	assert.match(tasks(), /\[x\] 1\.1[\s\S]*\[x\] 2\.1/);

	// The stub reports a full context in the first implement session.
	const starts = w.stub.calls.filter((c) => c.tools && !c.toolResults && /# Implement|^Next task/.test(c.prompt));
	assert.equal(starts.length, 3, pi.said.join("\n"));
	assert.match(pi.said.join("\n"), /Context is at 50k tokens\. Handing off/);
	assert.ok(!starts[0].prompt.includes("FORWARDED-FACT"));
	assert.ok(starts[1].prompt.includes("FORWARDED-FACT") && starts[1].prompt.includes("Task 1 of 2"), "the same task goes on, with the handoff");
	assert.match(starts[2].prompt, /^Next task[\s\S]*Task 2 of 2/, "the next task stays in the session while there is room");
	assert.ok(!starts[2].prompt.includes("DESIGN-NOTE"), "what the session has already is not sent again");
	assert.deepEqual([...new Set(starts.map((c) => c.effort))], ["low"], "new sessions use the workhorse too");
	const log = git("log", "--format=%x00%s", "--name-only").toString().split("\0").slice(1).map((c) => c.split("\n").filter(Boolean));
	assert.deepEqual(log.map(([subject, ...files]) => [subject, files]), [
		["Add titles in titles.mjs.TAMPERED", ["openspec/changes/slugs/tasks.md", "titles.mjs", "titles.test.mjs"]],
		["Add slugify in index.mjs", ["index.mjs", "index.test.mjs", "openspec/changes/slugs/tasks.md"]],
		["first", log[2].slice(1)],
	]);
	assert.equal(git("status", "--porcelain").toString().trim(), "?? mine.txt", "the user's own file is left alone");
	assert.match(pi.said.join("\n"), /Task 1\.1 is done.*the spec changed during the task, in tasks\.md\./, "the stub tampers with the spec");
	assert.doesNotMatch(pi.said.join("\n"), /Task 2\.1 is done.*the spec changed/);
	assert.match(await w.tiny("diff"), /slugify[\s\S]*titles/);

	// Retro follows the handoffs back, and the record says what went wrong on the way.
	pi.send("/skill:tiny-retro implement");
	await pi.until(/Looking at how tiny-implement went, over 2 sessions/);
	process.env.TINY_HOME = w.env.TINY_HOME;
	t.after(() => delete process.env.TINY_HOME);
	const kept = records(w.repo);
	assert.equal(kept.length, 1, "one for each session that has ended");
	assert.deepEqual(kept.flatMap((r) => r.events.map((e) => e.kind)), ["started", "context full"]);
	assert.equal(kept[0].events[0].model, "stub/stub");
	assert.ok(kept.every((r) => (fs.statSync(r.file).mode & 0o077) === 0), "only the user can read them");
	assert.match(trouble(kept).text, /tiny-implement: started 1 times, context full 1\n- .*\(task 1\.1\) on stub\/stub: 50k tokens/);
	assert.deepEqual(trouble(kept, "plan").skills, []);
	const later = rpc(t, w);
	later.send("/skill:tiny-retro history");
	await later.until(/Looking at how tiny-implement went, over 1 session\./);
});

const hasOpenspec = (() => {
	try {
		return !!execFileSync("which", ["openspec"]);
	} catch {
		return false;
	}
})();

test("pi: tiny-spec writes and checks an OpenSpec change when that is the setting", { skip: !(hasPi && hasOpenspec), timeout: 90_000 }, async (t) => {
	const w = await world(t);
	w.env.OPENSPEC_TELEMETRY = "0";
	await w.tiny("setup", "--planner", "stub/stub@65536@high", "--workhorse", "stub/stub@65536", "--spec", "openspec");
	const pi = rpc(t, w);
	pi.send("/skill:tiny-spec");
	await pi.until(/There is no plan here yet/);
	assert.equal(w.stub.calls.length, 0);

	fs.mkdirSync(path.join(w.repo, ".tiny"), { recursive: true });
	fs.writeFileSync(path.join(w.repo, ".tiny", "plan.md"), "## Goal\nAdd slugify\n\n## Approach\nPLAN-DETAIL");
	pi.send("/skill:tiny-spec");
	await pi.until(/add-slugify is written and valid.*tiny-implement add-slugify/);
	const change = path.join(w.repo, "openspec", "changes", "add-slugify");
	assert.deepEqual(["proposal.md", "design.md", "tasks.md", "specs/slugs/spec.md"].filter((f) => !fs.existsSync(path.join(change, f))), []);
	assert.equal(fs.existsSync(path.join(w.repo, ".tiny", "tasks")), false);
	const said = pi.said.join("\n");
	assert.deepEqual([...said.matchAll(/add-slugify: (\w+)\./g)].map((m) => m[1]).sort(), ["design", "proposal", "specs", "tasks"]);
	assert.match(said, /not right yet\. Try 1 of 2/, "the stub's first specs are invalid");
	assert.ok(w.stub.calls.some((c) => c.prompt.includes("PLAN-DETAIL")));
	assert.deepEqual([...new Set(w.stub.calls.filter((c) => c.tools).map((c) => c.effort))], ["high"]);

	assert.match(await w.tiny("spec"), /is written and valid/, "the same plan does not make a second change");
	assert.deepEqual(fs.readdirSync(path.join(w.repo, "openspec", "changes")).sort(), ["add-slugify", "archive"]);
	assert.match(await w.tiny("spec", "Add titles"), /Write the \*\*proposal\*\* artifact to `openspec\/changes\/add-titles\/proposal\.md`[\s\S]*tiny spec --check/);
	await assert.rejects(w.tiny("spec", "--check"), /does not see the proposal/);

	// A new session, for example after a handoff, fixes a bad file before it writes the next one.
	const titles = path.join(w.repo, "openspec", "changes", "add-titles");
	fs.writeFileSync(path.join(titles, "proposal.md"), OPENSPEC.proposal);
	const first = /\*\*(\w+)\*\* artifact/.exec(await w.tiny("spec", "--check"))[1];
	assert.equal(first, "specs");
	fs.mkdirSync(path.join(titles, "specs", "slugs"), { recursive: true });
	fs.writeFileSync(path.join(titles, "specs", "slugs", "spec.md"), "## ADDED Requirements\n\n### Requirement: Titles\nIt titles.");
	await assert.rejects(w.tiny("spec", "add-titles"), /specs artifact is not right yet/);
	await w.tiny("setup", "--spec", "tiny");
	assert.match(await w.tiny("spec"), /Tiny's own format/);
});

test("retro: finds the last skill used, and trusts only exact quotes", (t) => {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tiny-retro-")));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const put = (name, text) => {
		fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
		fs.writeFileSync(path.join(dir, name), text);
		return path.join(dir, name);
	};
	const plan = put("skills/tiny-plan/SKILL.md", "Plan it.\nPlan it well.");
	const other = put("skills/deploy/SKILL.md", "Deploy.");
	const retro = put("skills/tiny-retro/SKILL.md", "Retro.");
	const user = (text) => ({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
	const run = (name, file) => user(`<skill name="${name}" location="${file}">\nReferences\n\nSECRET-BODY\n</skill>\n\nmake a thing`);
	const read = (file) => ({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: file } }] } });
	const entries = [read("skills/deploy/SKILL.md"), run("tiny-plan", plan), user("No, that is the  wrong\nfolder"), run("tiny-retro", retro)];
	assert.deepEqual(usedSkills([entries], dir).map((u) => u.name), ["tiny-plan", "deploy"], "the last used first, without retro itself, and with one the model loaded itself");
	assert.deepEqual(usedSkills([entries], dir, "plan"), [{ name: "tiny-plan", file: plan }]);
	assert.deepEqual(usedSkills([entries], dir, "nothing"), []);
	const happened = transcript(entries);
	assert.ok(!happened.includes("SECRET-BODY"), "the skill's own text is not evidence of how it went");

	const problems = (...proposals) => readProposals(put("retro.json", JSON.stringify({ proposals })), (name) => ({ "tiny-plan": plan })[name], happened).data.proposals.map((p) => p.problem);
	const good = { target: "skill:tiny-plan", find: "well", text: "better", evidence: ["that is the wrong folder"] };
	const [ok, twice, invented, short] = [...problems(good, { ...good, find: "Plan it" }, { ...good, evidence: ["the user was unhappy"] }), ...problems({ ...good, evidence: ["No"] })];
	assert.equal(ok, undefined);
	assert.match(twice, /occurs 2 times/);
	assert.match(invented, /not an exact quote/);
	assert.match(short, /at least 12/);
	assert.match(readProposals(path.join(dir, "none.json"), "", "").error, /was not written/);
	assert.match(problems({ ...good, target: "skill:elsewhere" })[0], /not a skill that can be changed/);
	assert.equal(isManaged(plan), false);
	const packaged = put("node_modules/x/SKILL.md", "Text");
	put("node_modules/x/more.md", "More");
	assert.equal(isManaged(packaged), true);
	assert.equal(ownSkill(packaged, path.join(dir, "agent")), path.join(dir, "agent", "skills", "x", "SKILL.md"));
	assert.ok(fs.existsSync(path.join(dir, "agent", "skills", "x", "more.md")), "the whole folder is copied");

	const one = put("s/1.jsonl", '{"type":"session"}\n');
	const two = put("s/2.jsonl", `${JSON.stringify({ type: "session", parentSession: one })}\n`);
	assert.deepEqual(chain(two), [one, two]);
	assert.deepEqual(chain(undefined), []);
});

test("pi: tiny-retro improves the skill just used, and the next use has the approved edit", { skip: !hasPi, timeout: 90_000 }, async (t) => {
	const w = await world(t);
	await w.tiny("setup", "--planner", "stub/stub@65536", "--workhorse", "stub/stub@65536");
	const packaged = path.join(ROOT, "skills", "tiny-plan", "SKILL.md");
	const before = fs.readFileSync(packaged, "utf8");
	const first = rpc(t, w);
	first.send("/skill:tiny-retro");
	await first.until(/No skill was used/);
	first.send("/skill:tiny-plan add slugify");
	while (!fs.existsSync(path.join(w.repo, ".tiny", "plan.md"))) await new Promise((r) => setTimeout(r, 100));
	await new Promise((r) => setTimeout(r, 1000));
	first.send("/skill:tiny-retro");
	await first.until(/Applied 1 of 1/);
	assert.match(first.said.join("\n"), /Looking at how tiny-plan went, over 1 session\.[\s\S]*Try 1 of 2[\s\S]*1 proposal/, "an invented quote is sent back");
	assert.equal(fs.readFileSync(packaged, "utf8"), before);
	assert.match(fs.readFileSync(path.join(w.repo, ".tiny", "skills", "plan.md"), "utf8"), /^# Plan[\s\S]*EDITED-BY-RETRO/);

	// A new session: the edit is in use, and retro still finds the skill in the session before.
	const second = rpc(t, w);
	const from = w.stub.calls.length;
	second.send("/skill:tiny-retro");
	await second.until(/Looking at how tiny-plan went/);
	while (w.stub.calls.length === from) await new Promise((r) => setTimeout(r, 100));
	assert.match(w.stub.calls[from].prompt, /### Session 1 of 1, before this one[\s\S]*I will add slugify/);
	const third = rpc(t, w);
	third.send("/skill:tiny-plan add slugify");
	while (!w.stub.calls.some((c) => /^<skill name="tiny-plan"[\s\S]*EDITED-BY-RETRO[\s\S]*add slugify$/.test(c.prompt))) await new Promise((r) => setTimeout(r, 100));
});

test("tdd: the test must fail for the stated reason, then stay the same while the fix passes it", async (t) => {
	const w = await world(t);
	const { put, git } = openspecChange(w);
	put("mine.txt", "the user's own");
	await assert.rejects(w.tiny("tdd"), /Say what the bug is/);
	assert.match(await w.tiny("tdd", "x should be 2"), /The bug\n\nx should be 2[\s\S]*Stage 1/);
	const proof = (more) => put(".tiny/tdd.json", JSON.stringify({ test: "node x.test.mjs", files: ["x.test.mjs"], expect: "x is wrong", ...more }));
	const check = () => w.tiny("tdd", "--check");
	await assert.rejects(check(), /tdd\.json was not written/);
	put("x.test.mjs", 'import "./index.mjs";');
	proof();
	await assert.rejects(check(), /must fail while the bug exists/);
	put("x.test.mjs", 'import { x } from "./index.mjs"; if (x !== 2) throw new Error("x is wrong");');
	put("index.mjs", "export const x = 3;\n");
	await assert.rejects(check(), /only adds a test\. Undo your changes to index\.mjs/);
	put("index.mjs", "export const x = 1;\n");
	proof({ files: [] });
	await assert.rejects(check(), /Undo your changes to x\.test\.mjs, or add the file to "files"/);
	proof({ expect: "something else" });
	await assert.rejects(check(), /may fail for another reason/);
	proof();
	assert.match(await check(), /fails because of the bug: x is wrong[\s\S]*Stage 2[\s\S]*Do not change x\.test\.mjs/);
	assert.match(await w.tiny("tdd"), /Stage 2/, "goes on where it was");
	await assert.rejects(check(), /code was not changed/);
	const red = fs.readFileSync(path.join(w.repo, "x.test.mjs"), "utf8");
	put("x.test.mjs", "");
	put("index.mjs", "export const x = 2;\n");
	await assert.rejects(check(), /test may not change[\s\S]*x\.test\.mjs/);
	put("x.test.mjs", red);
	assert.match(await check(), /The bug is fixed\.\nBefore the fix, `node x\.test\.mjs` failed with: x is wrong\nAfter it, the command passes[\s\S]*Committed \w+ x should be 2/);
	assert.equal(git("show", "--name-only", "--format=", "HEAD").toString().trim(), "index.mjs\nx.test.mjs");
	assert.equal(git("status", "--porcelain").toString().trim(), "?? mine.txt");

	await w.tiny("tdd", "another bug");
	put(".tiny/tdd.json", JSON.stringify({ impractical: "It only happens on the production printer" }));
	assert.match(await check(), /There is no failing test\. It only happens/);
	put("index.mjs", "export const x = 4;\n");
	assert.match(await check(), /No test showed the bug before the fix[\s\S]*Check the fix yourself/);
});

test("pi: tiny-tdd takes a careless model through both stages", { skip: !hasPi, timeout: 90_000 }, async (t) => {
	const w = await world(t);
	await w.tiny("setup", "--planner", "stub/stub@65536", "--workhorse", "stub/stub@65536@low");
	const { git } = openspecChange(w);
	const pi = rpc(t, w);
	pi.send("/skill:tiny-tdd");
	await pi.until(/Say what the bug is/);
	pi.send("/skill:tiny-tdd x should be 2");
	await pi.until(/The bug is fixed/);
	const said = pi.said.join("\n");
	assert.match(said, /Try 1 of 2[\s\S]*Try 2 of 2[\s\S]*fails because of the bug: 1 == 2[\s\S]*Try 1 of 2[\s\S]*The bug is fixed/);
	assert.match(git("log", "-1", "--format=%s", "--name-only").toString(), /Make x two\n\nindex\.mjs\nx\.test\.mjs/);
	assert.deepEqual([...new Set(w.stub.calls.map((c) => c.effort))], ["low"], "the workhorse does it");
});
