/**
 * Tiny for pi.
 *   /tiny <goal>          start the loop in the background
 *   /tiny --chain <goal>  options work too
 *   /tiny setup           walk through the settings with the setup-tiny skill
 *   /tiny status [id]     any other tiny command also works
 * It also says once per session when the context reaches its target, and which command to run.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "tiny.mjs");
const BIN_FOLDER = path.join(path.dirname(BIN), "path");
const COMMANDS = ["status", "stop", "resume", "proposals", "approve", "archive", "doctor", "models", "setup"];

function contextSettings(): { target?: number | null; action?: string } {
	try {
		const file = process.env.TINY_CONFIG ?? path.join(os.homedir(), ".config", "tiny", "config.json");
		return JSON.parse(fs.readFileSync(file, "utf8")).context ?? {};
	} catch {
		return {};
	}
}

export default function (pi: ExtensionAPI) {
	// Installing a pi package does not link its commands, and the skills need `tiny` in the shell.
	const folders = (process.env.PATH ?? "").split(path.delimiter);
	if (!folders.includes(BIN_FOLDER)) process.env.PATH = [BIN_FOLDER, ...folders].join(path.delimiter);

	pi.registerCommand("tiny", {
		description: "Run the Tiny loop on a goal, or: status, stop, resume, proposals, approve, archive, doctor, models, setup",
		handler: async (input, ctx) => {
			const words = input.trim().split(/\s+/).filter(Boolean);
			if (words.join(" ") === "setup") {
				pi.sendUserMessage("/skill:setup-tiny", { expandPromptTemplates: true });
				return;
			}
			const known = words.length === 0 || COMMANDS.includes(words[0]);
			const args = words.length === 0 ? ["status"] : known ? words : words[0].startsWith("--") ? ["run", "--detach", ...words] : ["run", "--detach", "--", input.trim()];
			if (args[0] === "resume") args.push("--detach");
			await new Promise<void>((resolve) => {
				execFile("node", [BIN, ...args], { cwd: ctx.cwd }, (error, stdout, stderr) => {
					ctx.ui.notify((stdout + stderr).trim() || error?.message || "Done", error ? "error" : "info");
					resolve();
				});
			});
		},
	});

	let warned = false;
	pi.on("session_start", () => {
		warned = false;
	});
	pi.on("turn_end", (_event, ctx) => {
		const usage = ctx.getContextUsage();
		if (warned || usage?.tokens == null || !usage.contextWindow) return;
		const { target, action } = contextSettings();
		if (usage.tokens < Math.min(target ?? Infinity, usage.contextWindow * (target ? 0.85 : 0.6))) return;
		warned = true;
		const advice = action === "compact" ? "Run /compact to shrink it." : "Run /handoff to continue in a fresh session.";
		ctx.ui.notify(`Context is at ${Math.round(usage.tokens / 1000)}k tokens. ${advice}`, "warning");
	});
}
