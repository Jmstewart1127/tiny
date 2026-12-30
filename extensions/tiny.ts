/**
 * Tiny for pi.
 *   /tiny <goal>          start the loop in the background
 *   /tiny --chain <goal>  options work too
 *   /tiny setup           the setup wizard. /tiny-setup and /skill:tiny-setup open it too
 *   /tiny status [id]     any other tiny command also works
 * It also says once per session when the context reaches its target, and which command to run.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { wizard } from "../src/wizard.mjs";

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

function tiny(cwd: string, args: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile("node", [BIN, ...args], { cwd, maxBuffer: 1 << 26 }, (error, stdout, stderr) => {
			if (error) reject(new Error((stdout + stderr).trim() || error.message));
			else resolve(stdout.trim());
		});
	});
}

async function setup(ctx: ExtensionContext) {
	const status = (text?: string) => ctx.ui.setStatus("tiny", text && `Tiny: ${text}`);
	try {
		const saved = await wizard(
			{ select: (title: string, options: string[]) => ctx.ui.select(title, options), input: (title: string, hint: string) => ctx.ui.input(title, hint), status },
			(...args: string[]) => tiny(ctx.cwd, args),
		);
		if (!saved) return ctx.ui.notify("Tiny setup closed. Nothing was changed.", "info");
		ctx.ui.notify(saved, "info");
		const test = "Ask each model for a reply now";
		if ((await ctx.ui.select("Saved. Check that it works? This can take a few minutes while models load.", [test, "Not now"])) !== test) return;
		status("checking each model");
		ctx.ui.notify(await tiny(ctx.cwd, ["doctor"]), "info");
	} catch (error) {
		ctx.ui.notify((error as Error).message, "error");
	} finally {
		status();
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
				if (ctx.hasUI) return setup(ctx);
				pi.sendUserMessage("/skill:tiny-setup", { expandPromptTemplates: true });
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

	pi.registerCommand("tiny-setup", {
		description: "Choose Tiny's models and settings",
		handler: async (_input, ctx) => {
			if (ctx.hasUI) await setup(ctx);
		},
	});
	// The skill is for agents without dialogs of their own. Here the wizard replaces it.
	pi.on("input", async (event, ctx) => {
		if (!ctx.hasUI || event.source === "extension" || !/^\/skill:tiny-setup\s*$/.test(event.text)) return;
		await setup(ctx);
		return { action: "handled" };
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
