import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { startStub } from "./stub-server.mjs";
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
	t.after(() => {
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
	const env = { ...process.env, TINY_CONFIG: path.join(root, "config.json"), PI_CODING_AGENT_DIR: path.join(root, "pi"), PI_OFFLINE: "1" };
	const tiny = (...args) => new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [BIN, ...args], { cwd: repo, env });
		let out = "";
		child.stdout.on("data", (c) => (out += c));
		child.stderr.on("data", (c) => (out += c));
		child.on("close", (code) => (code ? reject(new Error(out.trim())) : resolve(out.trim())));
	});
	const read = (file) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined);
	return { repo, env, tiny, saved: () => read(env.TINY_CONFIG), project: () => read(path.join(repo, ".tiny", "config.json")) };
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
	const ui = dialogs([/^stub\/stub/, /^high/, /^dead\//, /^32768/, /^branch/, /Planner:/, /^stub\/stub/, /^high/, /fallback/, /^dead/, /^Another/, "nonsense", "20,000", /^Done/, /^Context target/, /tokens/, "9000", /^Save/]);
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
	t.after(() => pi.kill());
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
