// /tiny <goal> in a real pi, with a scripted model and a scripted user.
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { parseTiny } from "../src/args.mjs";
import { choices } from "../src/ask.mjs";
import { hasPi, openspecChange, ROOT, rpc, world } from "./helpers.mjs";

const SETUP = ["setup", "--planner", "stub/stub@65536@high", "--workhorse", "stub/stub@65536@low", "--target", "60%", "--approval", "manual"];
const hasOpenspec = (() => {
	try {
		return !!execFileSync("which", ["openspec"]);
	} catch {
		return false;
	}
})();
const bigWindow = (w) => {
	const file = path.join(w.env.PI_CODING_AGENT_DIR, "models.json");
	fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("16384", "65536"));
};
/** Replies to a dialog by its title. Each rule is used once, except the last one that fits. */
const user = (...rules) => (event) => {
	if (event.title === "Edit handoff prompt") return event.prefill;
	const i = rules.findIndex(([title]) => title.test(event.title));
	assert.ok(i >= 0, `unexpected dialog: ${event.title}\n${event.options?.join("\n")}`);
	const [title, want] = rules[i];
	if (rules.findLastIndex(([other]) => String(other) === String(title)) !== i) rules.splice(i, 1);
	return want instanceof RegExp ? event.options.find((o) => want.test(o)) : typeof want === "function" ? want(event) : want;
};
const start = (w, text = "export const x = 1;\n") => {
	fs.writeFileSync(path.join(w.repo, "package.json"), '{"type":"module","scripts":{"test":"node --test"}}');
	fs.writeFileSync(path.join(w.repo, "index.mjs"), text);
};

test("what follows /tiny: goals, commands, options and quotes", () => {
	const kinds = (texts) => texts.map((t) => parseTiny(t).kind);
	assert.deepEqual(new Set(kinds(["stop sending duplicate emails", "status page for the admin area", "resume parsing for the CV importer", "run the migrations nightly", "don't crash on Bob's file", "archive old orders weekly"])), new Set(["flow"]));
	assert.equal(parseTiny("don't crash on Bob's file").goal, "don't crash on Bob's file");
	assert.deepEqual(parseTiny('resume 261230043824-add-a --answer "use UTC dates everywhere"').args, ["resume", "261230043824-add-a", "--answer", "use UTC dates everywhere"]);
	assert.deepEqual(parseTiny('setup --project --test "npm run test:unit"').args, ["setup", "--project", "--test", "npm run test:unit"]);
	assert.deepEqual(kinds(["", "status", "debrief", 'council "which cache?"', "--change add-x", "--zap x", "--background"]), ["resume", "command", "background", "background", "flow", "error", "error"]);
	assert.deepEqual(parseTiny("--background --chain it's big").args, ["run", "--chain", "--", "it's big"]);
	assert.match(parseTiny("--chain big").message, /\/tiny --background --chain big/);
});

test("pi: /tiny takes a goal through every step in the open session, and asks before code and before a push", { skip: !hasPi, timeout: 120_000 }, async (t) => {
	const w = await world(t);
	bigWindow(w);
	await w.tiny(...SETUP);
	start(w);
	const git = (...args) => execFileSync("git", args, { cwd: w.repo, encoding: "utf8" }).trim();
	git("add", "-A");
	git("commit", "-qm", "first");
	const origin = path.join(w.repo, "..", "origin.git");
	execFileSync("git", ["init", "-q", "--bare", origin]);
	git("remote", "add", "origin", origin);
	await w.tiny("setup", "--pr-command", "echo https://example.test/pr/9");
	fs.writeFileSync(path.join(w.repo, "mine.txt"), "the user's own");
	const pi = rpc(t, w, user(
		[/The plan is ready/, /Ask for a change/], [/The plan is ready/, /Read or edit/], [/The plan is ready/, /Write the spec/],
		[/What should change/, "keep it tiny"],
		[/plan\.md$/, (e) => `${e.prefill}\nEDITED-BY-USER`],
		[/The spec is ready/, /Start building/],
		[/You are on main/, /Create the branch/],
		[/Ready to ship/, /^Push/],
	));
	pi.send("/tiny add slugify");
	await pi.until(/^Done: add slugify/);
	const said = pi.said.join("\n");
	assert.match(said, /plan step is not done yet\. Try 1 of 2/, "the first plan lacks its headings");
	assert.match(said, /Now on the branch tiny\/add-slugify/);
	assert.match(said, /Handing off to a fresh session/, "the flow survives a new session");
	assert.match(said, /The review found 1 problem\. Tiny ran each check, and it fails:\n- Crashes on undefined/);
	assert.match(said, /Imaginary bug \(index\.mjs\), not proven/);
	assert.match(said, /Check this: files changed during the review.*index\.mjs/);
	assert.match(said, /Done: add slugify\nhttps:\/\/example\.test\/pr\/9/);
	assert.ok(w.stub.calls.some((c) => c.prompt.includes("# Spec") || c.prompt.includes("keep it tiny")));
	assert.match(fs.readFileSync(path.join(w.repo, ".tiny", "plan.md"), "utf8"), /WISH: keep it tiny[\s\S]*EDITED-BY-USER/);
	assert.deepEqual(git("log", "--format=%s", "main..HEAD").split("\n"), ["Fix Crashes on undefined", "Add slugify"]);
	assert.match(git("show", "HEAD:index.mjs"), /\?\? ""/);
	assert.equal(git("status", "--porcelain"), "?? mine.txt");
	assert.equal(git("ls-remote", "--heads", "origin").split("\n").length, 1);
	assert.equal(git("branch", "--show-current"), "tiny/add-slugify");
	assert.equal(fs.existsSync(path.join(w.repo, ".tiny", "flow.json")), false);
	assert.equal(fs.existsSync(path.join(w.repo, ".tiny", "runs")), false, "nothing ran in the background");
	const stages = [...new Set(pi.footer.map((f) => /^Tiny: (\w+)/.exec(f)?.[1]))];
	assert.deepEqual(stages, ["plan", "spec", "implement", "review", "fix", "ship"]);
	const effort = (heading) => [...new Set(w.stub.calls.filter((c) => c.tools && c.prompt.includes(`\n# ${heading}\n`)).map((c) => c.effort))];
	assert.deepEqual([effort("Plan"), effort("Implement"), effort("Review"), effort("Ship")], [["high"], ["low"], ["high"], ["low"]]);
});

test("pi: /tiny works without git, pauses, and goes on in a new pi", { skip: !hasPi, timeout: 120_000 }, async (t) => {
	const w = await world(t, { git: false });
	bigWindow(w);
	await w.tiny(...SETUP);
	start(w);
	const first = rpc(t, w, user([/The plan is ready/, /Pause/]));
	first.send("/tiny");
	await first.until(/Nothing is under way/);
	first.send("/tiny add slugify");
	await first.until(/^Paused\. \/tiny goes on/);

	const second = rpc(t, w, user([/unfinished work, at plan/, /Go on with it/], [/The plan is ready/, /Write the spec/], [/The spec is ready/, /Start building/]));
	second.send("/tiny status");
	await second.until(/In this project: add slugify\nStage: plan/);
	second.send("/tiny something else");
	await second.until(/^Done: add slugify/);
	const said = second.said.join("\n");
	assert.match(said, /not a git repository, so Tiny makes no commits/);
	assert.match(said, /Task 01-slugify\.md is done, and its checks pass\. That was the last task/);
	assert.match(said, /The changes are in your files/);
	assert.match(fs.readFileSync(path.join(w.repo, "index.mjs"), "utf8"), /\?\? ""/, "the reviewed bug is fixed");
	assert.equal(fs.existsSync(path.join(w.repo, ".git")), false);
	const diff = await w.tiny("diff");
	assert.match(diff, /-export const x = 1;[\s\S]*\+export const slugify[\s\S]*index\.test\.mjs/, "a review can see the change without git");
	assert.ok(!diff.includes(".tiny/"));
});

test("pi: a question is asked in the session, and an existing change needs no plan", { skip: !hasPi, timeout: 90_000 }, async (t) => {
	const w = await world(t, { stub: { asks: true } });
	bigWindow(w);
	await w.tiny(...SETUP, "--ship", "branch");
	const { git, tasks } = openspecChange(w);
	const pi = rpc(t, w, user([/You are on main/, /Stay on main/], [/Which alphabet/, "ASCII only"]));
	pi.send("/tiny --change nothing-here");
	await pi.until(/no change called "nothing-here"/);
	pi.send("/tiny --change slugs");
	await pi.until(/^Done: /);
	assert.match(tasks(), /\[x\] 1\.1[\s\S]*\[x\] 2\.1/);
	assert.match(git("show", "HEAD~1:titles.mjs").toString(), /The answer to your question: ASCII only/);
	assert.match(fs.readFileSync(path.join(w.repo, ".tiny", "decisions.md"), "utf8"), /task 2\.1.*answered by the user: ASCII only/);
	assert.match(pi.said.join("\n"), /Nothing was pushed: there is no origin remote/);
	assert.ok(pi.footer.some((f) => /^Tiny: implement 2\/2/.test(f)), pi.footer.join("\n"));
});

test("pi: a background run reports in the session, also without git", { skip: !hasPi, timeout: 120_000 }, async (t) => {
	const w = await world(t, { git: false });
	bigWindow(w);
	await w.tiny(...SETUP);
	start(w);
	const pi = rpc(t, w);
	pi.send("/tiny --background add slugify");
	await pi.until(/^Background run finished: .*\nApplied to /, 100_000);
	assert.match(fs.readFileSync(path.join(w.repo, "index.mjs"), "utf8"), /\?\? ""/);
	assert.ok(pi.footer.some((f) => /in the background: (plan|spec|implement|review|ship)/.test(f)), [...new Set(pi.footer)].join("\n"));
	assert.equal(fs.existsSync(path.join(w.repo, ".git")), false);
});

test("the extension sees Tiny's own window, and the request survives a handoff", async () => {
	const text = fs.readFileSync(path.join(ROOT, "extensions", "tiny.ts"), "utf8");
	assert.ok(!text.includes('from "../src/util.mjs"'), "it would end pi on Ctrl+C");
	assert.ok(!/^import/m.test(fs.readFileSync(path.join(ROOT, "src", "args.mjs"), "utf8")));
});

test("pi: tiny-handoff opens a new session itself, with a prompt the user can edit", { skip: !hasPi, timeout: 60_000 }, async (t) => {
	const w = await world(t);
	bigWindow(w);
	await w.tiny(...SETUP);
	let cancel = true;
	const pi = rpc(t, w, (e) => (cancel ? undefined : `${e.prefill}\nEDITED-BY-USER`));
	const handoffs = path.join(w.env.PI_CODING_AGENT_DIR, "handoffs");
	pi.send("SOME-EARLIER-WORK");
	while (!w.stub.calls.length) await new Promise((r) => setTimeout(r, 50));
	await new Promise((r) => setTimeout(r, 500));
	pi.send("/skill:tiny-handoff now do it for teams");
	await pi.until(/Cancelled\. The work stays in this session/);
	assert.equal(fs.existsSync(handoffs), false);
	cancel = false;
	pi.send("/skill:tiny-handoff now do it for teams");
	await pi.until(/Handoff saved to/);
	const kickoff = () => w.stub.calls.find((c) => c.tools && c.prompt.includes("EDITED-BY-USER"));
	for (let i = 0; !kickoff() && i < 200; i++) await new Promise((r) => setTimeout(r, 50));
	assert.match(kickoff().prompt, /^## Context\nFORWARDED-FACT[\s\S]*## Task[\s\S]*EDITED-BY-USER[\s\S]*Previous session: .+\nHandoff file: /);
	const asked = w.stub.calls.find((c) => c.prompt.startsWith("## Conversation History"));
	assert.match(asked.prompt, /SOME-EARLIER-WORK[\s\S]*## User's Goal for New Thread\n\nnow do it for teams$/);
	assert.match(fs.readFileSync(path.join(handoffs, fs.readdirSync(handoffs)[0]), "utf8"), /^# Handoff[\s\S]*- Goal: now do it for teams[\s\S]*EDITED-BY-USER/);
	assert.equal(fs.existsSync(path.join(w.repo, ".tiny", "handoff.md")), false);
});

test("pi: a step falls back when the server does not have its model, before it starts and while it works", { skip: !hasPi, timeout: 90_000 }, async (t) => {
	for (const listed of [["stub"], ["stub", "gone"]]) {
		const w = await world(t, { stub: { gone: ["gone", "gone-too"], listed } });
		const file = path.join(w.env.PI_CODING_AGENT_DIR, "models.json");
		const config = JSON.parse(fs.readFileSync(file, "utf8"));
		const [stub] = config.providers.stub.models;
		stub.contextWindow = 65536;
		config.providers.stub.models.push({ ...stub, id: "gone", name: "gone" }, { ...stub, id: "gone-too", name: "gone-too" });
		fs.writeFileSync(file, JSON.stringify(config));
		await w.tiny("setup", "--planner", "stub/stub", "--workhorse", "stub/gone@65536", "--workhorse", "stub/stub@65536@low", "--target", "60%");
		const { tasks } = openspecChange(w);
		const pi = rpc(t, w);
		pi.send("/skill:tiny-implement");
		await pi.until(/last task in slugs/);
		assert.match(tasks(), /\[x\] 1\.1[\s\S]*\[x\] 2\.1/);
		const said = pi.said.join("\n");
		const tried = w.stub.calls.filter((c) => c.failed).length;
		if (listed.includes("gone")) {
			assert.match(said, /stub\/gone failed: [\s\S]*not found/);
			assert.equal(tried, 1, "it is not asked again, also not in the next session");
		} else {
			assert.match(said, /does not list stub\/gone/);
			assert.equal(tried, 0);
		}
		assert.doesNotMatch(said, /is not done yet/, "a model's error is not a failed task");

		await w.tiny("setup", "--workhorse", "stub/gone-too@65536");
		pi.send("/skill:tiny-implement add a thing");
		await pi.until(/No other model of your workhorse is available/);
		assert.equal(w.stub.calls.filter((c) => c.model === "gone-too").length, 1);
	}
});

/** Adds models to the stub server's provider. */
const addModels = (w, ...ids) => {
	const file = path.join(w.env.PI_CODING_AGENT_DIR, "models.json");
	const config = JSON.parse(fs.readFileSync(file, "utf8"));
	const [stub] = config.providers.stub.models;
	stub.contextWindow = 65536;
	config.providers.stub.models.push(...ids.map((id) => ({ ...stub, id, name: id })));
	fs.writeFileSync(file, JSON.stringify(config));
};

test("pi: a model that failed is tried before one that its server does not list", { skip: !hasPi, timeout: 90_000 }, async (t) => {
	const gone = ["flaky", "spare"];
	const w = await world(t, { stub: { gone, listed: ["stub", "flaky"] } });
	addModels(w, "flaky", "spare");
	await w.tiny("setup", "--planner", "stub/stub", "--workhorse", "stub/flaky@65536", "--target", "60%");
	openspecChange(w);
	const pi = rpc(t, w);
	pi.send("/skill:tiny-implement");
	await pi.until(/No other model of your workhorse is available/);
	// Only flaky has failed. The spare has not been tried yet.
	await w.tiny("setup", "--workhorse", "stub/flaky@65536", "--workhorse", "stub/spare@65536");
	gone.splice(0, 1);
	const before = w.stub.calls.length;
	pi.send("/skill:tiny-implement");
	await pi.until(/last task in slugs/);
	assert.deepEqual([...new Set(w.stub.calls.slice(before).map((c) => c.model))], ["flaky"]);
});

test("pi: a handoff without a step stays on the model it came from", { skip: !hasPi, timeout: 60_000 }, async (t) => {
	const w = await world(t, { stub: { listed: ["stub", "chosen"] } });
	addModels(w, "chosen");
	await w.tiny(...SETUP);
	const settings = path.join(w.env.PI_CODING_AGENT_DIR, "settings.json");
	const pi = rpc(t, w, (e) => e.prefill);
	pi.command({ type: "set_model", provider: "stub", modelId: "chosen" });
	pi.send("SOME-EARLIER-WORK");
	while (!w.stub.calls.length) await new Promise((r) => setTimeout(r, 50));
	await new Promise((r) => setTimeout(r, 500));
	fs.writeFileSync(settings, JSON.stringify({ defaultProvider: "stub", defaultModel: "stub" }));
	pi.send("/skill:tiny-handoff now do it for teams");
	const kickoff = () => w.stub.calls.find((c) => c.tools && c.prompt.includes("Previous session: "));
	for (let i = 0; !kickoff() && i < 400; i++) await new Promise((r) => setTimeout(r, 50));
	assert.deepEqual(w.stub.calls.map((c) => c.model), ["chosen", "chosen", "chosen"], "the work, the handoff and the new session");
});

test("a list of choices also takes typed text", { skip: !hasPi }, async () => {
	const pi = path.dirname(fs.realpathSync(execFileSync("which", ["pi"], { encoding: "utf8" }).trim()));
	const tui = await import(pathToFileURL(createRequire(path.join(pi, "x.js")).resolve("@earendil-works/pi-tui")).href);
	const open = (...keys) => {
		const got = [];
		const theme = { fg: (_color, text) => text, bold: (text) => text };
		const list = choices(tui, { title: "Ready?", options: ["Good", "Pause"], hint: "Type what to change" }, { requestRender() {}, terminal: { rows: 40, columns: 80 } }, theme, (x) => got.push(x));
		list.focused = true;
		for (const key of keys) list.handleInput(key);
		return { got, screen: list.render(60) };
	};
	const [UP, DOWN, ENTER, ESC] = ["\x1b[A", "\x1b[B", "\r", "\x1b"];
	assert.deepEqual(open(ENTER).got, [{ choice: "Good" }]);
	assert.deepEqual(open(DOWN, DOWN, UP, ENTER).got, [{ choice: "Pause" }]);
	assert.deepEqual(open(..."just keep it", ENTER).got, [{ text: "just keep it" }], "typing needs no choice first, also with j and k");
	assert.deepEqual(open(DOWN, DOWN, ENTER, " ", ENTER).got, [], "nothing typed is no answer");
	assert.deepEqual(open("x", ESC).got, [], "Esc clears the text first");
	assert.deepEqual(open("x", ESC, ESC).got, [undefined]);
	const { screen } = open(..."a long wish that does not fit on one line of this small screen at all");
	assert.ok(screen.every((line) => tui.visibleWidth(line) <= 60), screen.join("\n"));
	assert.match(screen.join("\n"), /→ Type what to change[\s\S]*a long wish/);
});

test("pi: the user can answer what the reviewer asks", { skip: !hasPi, timeout: 90_000 }, async (t) => {
	const w = await world(t, { git: false, stub: { critic: [{ problems: [], question: "Which alphabet?" }] } });
	bigWindow(w);
	await w.tiny(...SETUP);
	start(w);
	const pi = rpc(t, w, user([/^The plan is ready/, /^Have an agent review it$/], [/^The reviewer asks: Which alphabet\?/, /^Answer the question$/], [/^Which alphabet\?$/, "ASCII only"], [/^The plan is ready/, /Pause/]));
	pi.send("/tiny add slugify");
	await pi.until(/^Paused\. \/tiny goes on/);
	assert.ok(w.stub.calls.some((c) => c.prompt.includes("A reviewer asked: Which alphabet?\nThe user answered: ASCII only")));
});

const PROBLEM = (title) => ({ problems: [{ title, file: ".tiny/plan.md", why: "the goal says so", fix: "add it" }], question: "" });

test("pi: by default /tiny goes on until it is done, and a reviewer checks the plan and the spec", { skip: !hasPi, timeout: 120_000 }, async (t) => {
	// The first plan has a problem, then none. The spec keeps having one.
	const w = await world(t, { stub: { critic: [PROBLEM("No unicode"), undefined, PROBLEM("No tabs"), PROBLEM("Still no tabs")] } });
	bigWindow(w);
	await assert.rejects(w.tiny("setup", "--approval", "maybe"), /"approval" must be/);
	await w.tiny(...SETUP.slice(0, -2), "--pr-command", "echo https://example.test/pr/9");
	start(w);
	const git = (...args) => execFileSync("git", args, { cwd: w.repo, encoding: "utf8" }).trim();
	git("add", "-A");
	git("commit", "-qm", "first");
	const origin = path.join(w.repo, "..", "origin.git");
	execFileSync("git", ["init", "-q", "--bare", origin]);
	git("remote", "add", "origin", origin);
	const pi = rpc(t, w);
	pi.send("/tiny add slugify");
	await pi.until(/^Done: add slugify/, 100_000);
	const said = pi.said.join("\n");
	assert.doesNotMatch(said, /DIALOG/);
	assert.match(said, /Handing off to a fresh session/);
	assert.equal(said.match(/A reviewer reads the plan now/g).length, 2);
	assert.equal(said.match(/A reviewer reads the spec now/g).length, 2);
	assert.match(said, /Done: add slugify\nhttps:\/\/example\.test\/pr\/9/);
	assert.match(said, /The last fixes to the spec were not reviewed again, after 2 reviews/);
	const fixes = w.stub.calls.filter((c) => c.tools && !c.toolResults && c.prompt.startsWith("A reviewer found problems in the spec")).map((c) => c.prompt);
	assert.deepEqual(fixes.map((p) => /No tabs|Still no tabs/.exec(p)[0]), ["No tabs", "Still no tabs"], "also what the last review found");
	assert.doesNotMatch(said, /not fixed:[\s\S]*no tabs/, "it was fixed, so it is not listed as open");
	assert.match(fs.readFileSync(path.join(w.repo, ".tiny", "plan.md"), "utf8"), /FIXED: - No unicode/);
	assert.ok(pi.footer.some((f) => /^Tiny: plan review/.test(f)), [...new Set(pi.footer)].join("\n"));
	const first = w.stub.calls.find((c) => c.prompt.includes("\n# Critique\n"));
	assert.match(first.prompt, /The goal: add slugify\n\nReview the plan, `\.tiny\/plan\.md`/);
	assert.equal(first.effort, "high");
	assert.equal(git("log", "--format=%s", "main"), "first", "main is left alone");
	assert.match(git("ls-remote", "--heads", "origin"), /^\S+\s+refs\/heads\/tiny\/add-slugify$/);
	assert.match(git("show", "HEAD:index.mjs"), /\?\? ""/);
});

test("pi: /tiny still asks what only the user can answer", { skip: !hasPi, timeout: 90_000 }, async (t) => {
	const w = await world(t, { git: false, stub: { critic: [{ problems: [], question: "Which alphabet?" }] } });
	bigWindow(w);
	await w.tiny(...SETUP.slice(0, -2));
	start(w);
	const pi = rpc(t, w, user([/^The reviewer asks: Which alphabet\?/, /Pause/]));
	pi.send("/tiny add slugify");
	await pi.until(/^Paused\. \/tiny goes on/);
});

test("pi: at a manual stop the user can have an agent review it, and decides what to do with the result", { skip: !hasPi, timeout: 120_000 }, async (t) => {
	const w = await world(t, { git: false, stub: { critic: [PROBLEM("No unicode"), { problems: [], question: "Which alphabet?" }] } });
	bigWindow(w);
	await w.tiny(...SETUP);
	start(w);
	const pi = rpc(t, w, user(
		[/^The plan is ready/, /^Have an agent review it$/], [/^The reviewer found 1 problem/, /Fix what the reviewer found/],
		[/^The plan is ready/, /^Have an agent review it$/], [/^The reviewer asks: Which alphabet\?/, /Pause/],
	));
	pi.send("/tiny add slugify");
	await pi.until(/^Paused\. \/tiny goes on/);
	assert.match(fs.readFileSync(path.join(w.repo, ".tiny", "plan.md"), "utf8"), /FIXED: - No unicode/);
	// Turned on later: going on asks the reviewer first, and then needs nobody.
	await w.tiny("setup", "--approval", "agent");
	const second = rpc(t, w, user());
	second.send("/tiny");
	await second.until(/^Done: add slugify/);
	assert.doesNotMatch(second.said.join("\n"), /DIALOG .*is ready/);
});

test("pi: /tiny goes to the end with an OpenSpec change too, and reviews it", { skip: !hasPi || !hasOpenspec, timeout: 120_000 }, async (t) => {
	const w = await world(t, { stub: { critic: [undefined, PROBLEM("No tabs")] } });
	bigWindow(w);
	await w.tiny(...SETUP.slice(0, -2), "--spec", "openspec", "--ship", "branch");
	start(w);
	fs.mkdirSync(path.join(w.repo, "openspec", "changes"), { recursive: true });
	fs.writeFileSync(path.join(w.repo, "openspec", "config.yaml"), "schema: spec-driven\n");
	const git = (...args) => execFileSync("git", args, { cwd: w.repo, encoding: "utf8" }).trim();
	git("add", "-A");
	git("commit", "-qm", "first");
	const pi = rpc(t, w);
	pi.send("/tiny add slugify");
	await pi.until(/^Done: add slugify/, 100_000);
	const said = pi.said.join("\n");
	assert.doesNotMatch(said, /DIALOG/);
	assert.equal(said.match(/A reviewer reads the spec now/g).length, 2);
	const reviews = w.stub.calls.filter((c) => c.prompt.includes("\n# Critique\n"));
	assert.ok(reviews.some((c) => /all of `openspec\/changes\/[\w-]+\/`/.test(c.prompt)));
	assert.ok(w.stub.calls.some((c) => /^A reviewer found problems in the spec, in `openspec\/changes\//.test(c.prompt)));
	assert.match(said, /The commits are on the branch tiny\/add-slugify\. Nothing was pushed/);
});

for (const [vacuous, format] of [[true, "tiny"], [true, "openspec"], ["stubborn", "tiny"]]) {
	test(`pi: a ${format} spec whose test passes before the work goes back once${vacuous === "stubborn" ? ", and then the user is told" : ""}`, { skip: !hasPi || (format === "openspec" && !hasOpenspec), timeout: 120_000 }, async (t) => {
		const w = await world(t, { stub: { vacuous } });
		bigWindow(w);
		await w.tiny(...SETUP.slice(0, -2), "--spec", format, "--ship", "branch");
		start(w);
		if (format === "openspec") {
			fs.mkdirSync(path.join(w.repo, "openspec", "changes"), { recursive: true });
			fs.writeFileSync(path.join(w.repo, "openspec", "config.yaml"), "schema: spec-driven\n");
		}
		execFileSync("git", ["add", "-A"], { cwd: w.repo });
		execFileSync("git", ["commit", "-qm", "first"], { cwd: w.repo });
		const pi = rpc(t, w);
		pi.send("/tiny add slugify");
		await pi.until(/^Done: add slugify/, 100_000);
		const said = pi.said.join("\n");
		assert.doesNotMatch(said, /DIALOG/);
		const sent = w.stub.calls.filter((c) => c.tools && !c.toolResults && c.prompt.includes("These tests pass already"));
		assert.equal(sent.length, 1);
		assert.match(sent[0].prompt, /: `test -f index\.mjs`\n/);
		assert.doesNotMatch(sent[0].prompt, /titles\.test/, "a test that fails now is fine");
		(vacuous === "stubborn" ? assert.match : assert.doesNotMatch)(said, /also passed before the work, so look at this one yourself/);
	});
}

test("pi: a pause does not lose what the reviewer found", { skip: !hasPi, timeout: 90_000 }, async (t) => {
	const w = await world(t, { git: false });
	bigWindow(w);
	await w.tiny(...SETUP.slice(0, -2));
	start(w);
	const headings = ["Goal", "Current code", "Approach", "Rejected", "Risks", "Out of scope"].map((h) => `## ${h}\nx`).join("\n");
	fs.mkdirSync(path.join(w.repo, ".tiny"), { recursive: true });
	fs.writeFileSync(path.join(w.repo, ".tiny", "plan.md"), headings);
	// As pi leaves it when it is closed during the last fix.
	fs.writeFileSync(path.join(w.repo, ".tiny", "flow.json"), JSON.stringify({ goal: "add slugify", stage: "plan", round: 1, critiques: 2, minor: [], unfixed: ["- No unicode: the goal says so"] }));
	const pi = rpc(t, w);
	pi.send("/tiny");
	await pi.until(/^Done: add slugify/);
	assert.match(fs.readFileSync(path.join(w.repo, ".tiny", "plan.md"), "utf8"), /FIXED: - No unicode/);
	assert.match(pi.said.join("\n"), /The last fixes to the plan were not reviewed again/);
});
