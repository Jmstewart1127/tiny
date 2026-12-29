import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const ROOT = path.resolve(import.meta.dirname, "..");
export const HOME = process.env.TINY_HOME ?? path.join(os.homedir(), ".tiny");

export class Stop extends Error {}

export const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");

export function write(file, text) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
}

export function readJson(file, fallback) {
	const text = read(file);
	if (!text && fallback !== undefined) return fallback;
	try {
		return JSON.parse(text);
	} catch (error) {
		throw new Stop(`${file} is not valid JSON: ${error.message}`);
	}
}

export const tail = (text, max = 3000) => (text.length > max ? `...${text.slice(-max)}` : text);

export function git(cwd, ...args) {
	try {
		return execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			maxBuffer: 1 << 28,
			stdio: ["ignore", "pipe", "pipe"],
		}).trimEnd();
	} catch (error) {
		throw new Stop(`git ${args[0]} failed: ${tail(String(error.stderr || error.stdout || error.message).trim())}`);
	}
}

export function tryGit(cwd, ...args) {
	try {
		return git(cwd, ...args);
	} catch {
		return undefined;
	}
}

const live = new Set();
export function killTree(child, signal = "SIGTERM") {
	try {
		process.kill(-child.pid, signal);
	} catch {}
}
export function track(child) {
	live.add(child);
	child.once("close", () => live.delete(child));
}
for (const signal of ["SIGINT", "SIGTERM"]) {
	process.on(signal, () => {
		for (const child of live) killTree(child);
		process.exit(130);
	});
}

/** Run a shell command. Resolves with its exit code and combined output, and never rejects. */
export function shell(command, cwd, timeoutMs = 10 * 60_000) {
	return new Promise((resolve) => {
		const child = spawn("/bin/sh", ["-c", command], {
			cwd,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, CI: "1" },
		});
		track(child);
		let output = "";
		const add = (chunk) => (output = (output + chunk).slice(-200_000));
		child.stdout.on("data", add);
		child.stderr.on("data", add);
		const timer = setTimeout(() => {
			add(`\nTimed out after ${timeoutMs / 1000}s`);
			killTree(child, "SIGKILL");
		}, timeoutMs);
		child.on("error", (error) => add(error.message));
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code: code ?? 124, output: output.trim() });
		});
	});
}
