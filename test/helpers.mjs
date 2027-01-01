import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OPENSPEC, startStub } from "./stub-server.mjs";

export const ROOT = path.resolve(import.meta.dirname, "..");
export const BIN = path.join(ROOT, "bin", "tiny.mjs");
export const hasPi = (() => {
	try {
		return !!execFileSync("which", ["pi"]);
	} catch {
		return false;
	}
})();

/** A repository, a model server, and a tiny command that uses its own settings. */
export async function world(t, { git = true, stub: options } = {}) {
	const stub = await startStub(options);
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
	if (git) {
		execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
		for (const [key, value] of [["user.name", "t"], ["user.email", "t@example.test"]]) execFileSync("git", ["config", key, value], { cwd: repo });
	}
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

/** pi in RPC mode, with everything it tells the user. `answer` gives the reply to a dialog, or undefined for Esc. */
export function rpc(t, w, answer = (e) => e.options?.find((o) => /this project only/.test(o)) ?? e.options?.[0] ?? e.prefill) {
	const pi = spawn("pi", ["--mode", "rpc", "--no-extensions", "-e", ROOT, "--model", "stub/stub"], { cwd: w.repo, env: w.env });
	w.children.push(pi);
	const said = [];
	const footer = [];
	let rest = "";
	let check = () => {};
	pi.stdout.on("data", (chunk) => {
		const lines = (rest + chunk).split("\n");
		rest = lines.pop();
		for (const line of lines.filter(Boolean)) {
			const event = JSON.parse(line);
			if (event.type !== "extension_ui_request") continue;
			if (event.method === "notify") said.push(event.message);
			if (event.method === "setStatus" && event.statusText) footer.push(event.statusText);
			if (!["select", "input", "editor"].includes(event.method)) continue;
			const value = answer(event);
			said.push(`DIALOG ${event.title} -> ${value}`);
			pi.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: event.id, ...(value === undefined ? { cancelled: true } : { value }) })}\n`);
		}
		check();
	});
	return {
		said, footer,
		send: (message) => pi.stdin.write(`${JSON.stringify({ type: "prompt", message })}\n`),
		command: (message) => pi.stdin.write(`${JSON.stringify(message)}\n`),
		until: (pattern, ms = 60_000) => new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`never said ${pattern}:\n${said.join("\n")}`)), ms);
			check = () => said.some((m) => pattern.test(m)) && (clearTimeout(timer), resolve());
			check();
		}),
	};
}

export function openspecChange(w) {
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

