/**
 * Tiny for pi.
 *   /tiny <goal>          start the loop in the background
 *   /tiny --chain <goal>  options work too
 *   /tiny setup           the setup wizard. /tiny-setup and /skill:tiny-setup open it too
 *   /tiny status [id]     any other tiny command also works
 *   /skill:tiny-plan      a step on its own, in this session. It switches the session to that step's model
 *   /skill:tiny-implement  the next unfinished task. Once its checks pass, the one after it starts in a new session
 *   /skill:tiny-spec      with "openspec", one artifact at a time, each checked before the next
 *   /tiny-next [change]   start the next task in a new session
 * A Tiny step whose context reaches its target continues in a new session, through /handoff if pi-handoff-md
 * is installed. In other sessions it only says so, once.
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
/** Skills that do one phase's work in the open session. The others only call the tiny command. */
const PHASE_OF: Record<string, string> = { plan: "plan", spec: "spec", implement: "implement", review: "review", debrief: "review", ship: "ship", retro: "retro" };
const COMMANDS = ["status", "stop", "resume", "proposals", "approve", "archive", "doctor", "models", "setup", "task", "spec"];

/** True when the context has reached the target from the settings, or 60% of the window. */
function overTarget(ctx: ExtensionContext) {
	const usage = ctx.getContextUsage();
	if (usage?.tokens == null || !usage.contextWindow) return false;
	const { target } = contextSettings();
	return usage.tokens >= Math.min(target ?? Infinity, usage.contextWindow * (target ? 0.85 : 0.6));
}

const MAX_TRIES = 2;
const MAX_REFRESHES = 4;
const HANDOFF = path.join(".tiny", "handoff.md");
interface Task {
	list: string;
	id: string;
	title: string;
	left: number;
	brief: string;
}

interface SpecStep {
	status: "tiny" | "missing" | "artifact" | "failed" | "finished";
	message: string;
	change?: string;
	id?: string;
	brief?: string;
}

/** What a session is working on. Only an implement step has a task. */
interface Work {
	skill: string;
	refreshes: number;
	task?: Task;
	/** The OpenSpec change being written, in a spec step. */
	change?: string;
}
/** What the next session should start with. */
interface Pending {
	skill: string;
	list?: string;
	refreshes: number;
	previous: string;
	carry?: string;
}
// A new session loads this file again, so what must outlive a session is kept on the process.
const shared: { pending?: Pending } = ((globalThis as any)[Symbol.for("tiny")] ??= {});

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

	// What this session is doing for Tiny. A new session gets a new instance of all this.
	let work: Work | undefined;
	let tries = 0;
	let full = false;
	let writing = false;
	let warned = false;

	/** A skill runs on the session's model, so switch to the one set for its role. It stays switched, so that answers to the skill's questions reach the same model. False when the user would rather not go on. */
	async function useRole(skill: string, ctx: ExtensionContext): Promise<boolean> {
		try {
			const { role, models, down } = JSON.parse(await tiny(ctx.cwd, ["models", "--phase", PHASE_OF[skill]]));
			const use = async ({ model, effort }: { model: string; effort?: string }) => {
				const slash = model.indexOf("/");
				const found = ctx.modelRegistry.find(model.slice(0, slash), model.slice(slash + 1));
				if (!found || !(await pi.setModel(found))) return false;
				if (effort) pi.setThinkingLevel(effort as Parameters<typeof pi.setThinkingLevel>[0]);
				ctx.ui.notify(`tiny-${skill} uses the ${role}: ${model}${effort ? `, ${effort} effort` : ""}. The session stays on it. Change it with /model.`, "info");
				return true;
			};
			for (const model of models) if (await use(model)) return true;
			// Going on would quietly use another model, perhaps a hosted one, so ask first.
			const now = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "the current model";
			if (ctx.hasUI) {
				const why = down.length ? `The server of your ${role} does not answer: ${down.map((m: { model: string }) => m.model).join(", ")}` : `pi cannot use your ${role}. Check it with /tiny setup.`;
				const options = ["Stop here", `Use ${now} for tiny-${skill}`, ...down.map((m: { model: string }) => `Try ${m.model} anyway`)];
				const choice = options.indexOf((await ctx.ui.select(why, options)) ?? "");
				if (choice < 1) {
					ctx.ui.notify(`tiny-${skill} was not started.`, "info");
					return false;
				}
				if (choice > 1 && !(await use(down[choice - 2]))) ctx.ui.notify(`pi cannot use that model, so tiny-${skill} stays on ${now}.`, "warning");
				return true;
			}
			ctx.ui.notify(`No ${role} model is available, so tiny-${skill} stays on ${now}.`, "warning");
		} catch (error) {
			ctx.ui.notify(`tiny-${skill} stays on the current model. ${(error as Error).message}`, "warning");
		}
		return true;
	}

	async function findTask(name: string | undefined, ctx: ExtensionContext): Promise<Task | "own words" | undefined> {
		try {
			let next = JSON.parse(await tiny(ctx.cwd, ["task", "--json", ...(name ? ["--", name] : [])]));
			if (next.status === "choose" && ctx.hasUI) {
				const list = await ctx.ui.select("Which one should be implemented?", next.lists);
				if (!list) return undefined;
				next = JSON.parse(await tiny(ctx.cwd, ["task", "--json", "--", list]));
			}
			if (next.status === "task") return next;
			ctx.ui.notify(next.message, "info");
		} catch (error) {
			if (name) return "own words";
			ctx.ui.notify((error as Error).message, "warning");
		}
		return undefined;
	}

	pi.on("input", async (event, ctx) => {
		if (event.source !== "extension") {
			tries = 0;
			shared.pending = undefined;
		}
		const pending = shared.pending;
		// /handoff from pi-handoff-md opened this session. Its message becomes the skill's input.
		if (pending && !pending.carry && event.text.includes(`Previous session: ${pending.previous}`)) {
			pending.carry = event.text;
			pi.sendUserMessage(`/skill:tiny-${pending.skill} ${pending.list ?? ""}`.trim(), { expandPromptTemplates: true });
			return { action: "handled" };
		}
		const skill = /^\/skill:tiny-([a-z]+)(?:\s|$)/.exec(event.text)?.[1] ?? "";
		if (!PHASE_OF[skill]) return;
		if (!ctx.isIdle()) return ctx.ui.notify(`tiny-${skill} joins the work in progress, so it stays on the current model.`, "warning");
		shared.pending = undefined;
		if (!(await useRole(skill, ctx))) return { action: "handled" };
		work = { skill, refreshes: pending?.refreshes ?? 0 };
		const carry = pending?.carry ? `\n\n### Handoff from the previous session\n\n${pending.carry}` : "";
		const words = event.text.trim().split(/\s+/).slice(1);
		// Anything but the name of a change is a task in the user's own words, done once.
		if (skill === "implement" && words.length < 2 && !(pending && !pending.list)) {
			const next = await findTask(words[0], ctx);
			if (!next) {
				work = undefined;
				return { action: "handled" };
			}
			if (next !== "own words") {
				work.task = next;
				ctx.ui.notify(`Task ${next.id} of ${next.list}: ${next.title}. ${next.left - 1} more after it.`, "info");
				return { action: "transform", text: `/skill:tiny-implement ${next.brief}${carry}` };
			}
		}
		if (skill === "spec") {
			const next = await startSpec(words.join(" "), ctx);
			if (!next) {
				work = undefined;
				return { action: "handled" };
			}
			if (next.status !== "tiny") {
				work.change = next.change;
				ctx.ui.notify(`Writing the OpenSpec change ${next.change}${next.id ? `: ${next.id}` : ""}.`, "info");
				return { action: "transform", text: `${specPrompt(next)}${carry}` };
			}
		}
		if (carry) return { action: "transform", text: `${event.text}${carry}` };
	});

	const specPrompt = (next: SpecStep) => (next.status === "artifact" ? next.brief! : `Fix the OpenSpec change, then stop. Do not write code.\n\n${next.message}`);

	/** What the spec step should write, in the format from the settings. Nothing when there is nothing to do. */
	async function startSpec(goal: string, ctx: ExtensionContext): Promise<SpecStep | undefined> {
		const ask = async (...options: string[]) => JSON.parse(await tiny(ctx.cwd, ["spec", "--json", ...options, "--", goal])) as SpecStep;
		try {
			let next = await ask();
			if (next.status === "missing" && ctx.hasUI) {
				const options = ["Create it here (openspec init)", "Use Tiny's own format this time", "Stop here"];
				const choice = await ctx.ui.select('Your specs are set to "openspec", but this project has no openspec/ folder.', options);
				if (choice === options[1]) return { ...next, status: "tiny" };
				if (choice !== options[0]) return undefined;
				next = await ask("--init");
			}
			if (["artifact", "failed", "tiny"].includes(next.status)) return next;
			ctx.ui.notify(next.message, next.status === "finished" ? "info" : "warning");
		} catch (error) {
			ctx.ui.notify((error as Error).message, "error");
		}
		return undefined;
	}

	/** Check what the model wrote. Then ask for the next artifact, or for a fix. */
	async function checkSpec(change: string, ctx: ExtensionContext) {
		const next: SpecStep = JSON.parse(await tiny(ctx.cwd, ["spec", "--check", "--json"]));
		if (!ctx.isIdle()) return;
		if (next.status === "finished") {
			work = undefined;
			return ctx.ui.notify(`${next.message} Next: /skill:tiny-implement ${change}`, "info");
		}
		if (next.status === "failed") {
			if (tries >= MAX_TRIES) return ctx.ui.notify(`Tiny stopped here. Tell the model what to do, or fix it yourself and run /skill:tiny-spec ${change}.\n${next.message}`, "warning");
			tries++;
			ctx.ui.notify(`The spec is not right yet. Try ${tries} of ${MAX_TRIES} to fix it.`, "info");
		} else tries = 0;
		if (overTarget(ctx)) return refresh(ctx, next.status === "failed" ? next.message : "");
		if (next.id) ctx.ui.notify(`Writing the OpenSpec change ${change}: ${next.id}.`, "info");
		pi.sendUserMessage(specPrompt(next));
	}

	/** Continue in a session with an empty context. `goal` is what the next session is for. */
	function handOff(goal: string, next: Omit<Pending, "previous">, needsNotes: boolean, ctx: ExtensionContext) {
		shared.pending = { ...next, previous: ctx.sessionManager.getSessionFile() ?? "(ephemeral)" };
		// The user's own /handoff, from pi-handoff-md, which only works in the terminal interface.
		if (ctx.mode === "tui" && pi.getCommands().some((c) => c.name === "handoff" && c.source === "extension")) {
			return pi.sendUserMessage(`/handoff ${goal}`, { expandPromptTemplates: true });
		}
		if (!needsNotes) return pi.sendUserMessage("/tiny-next --handoff", { expandPromptTemplates: true });
		writing = true;
		fs.rmSync(path.join(ctx.cwd, HANDOFF), { force: true });
		pi.sendUserMessage("/skill:tiny-handoff", { expandPromptTemplates: true });
	}

	function refresh(ctx: ExtensionContext, problem = "") {
		full = false;
		if (!work) return;
		if (work.refreshes >= MAX_REFRESHES) return ctx.ui.notify(`This step has filled its context ${MAX_REFRESHES + 1} times, so Tiny stopped here. It is probably too big for one step.`, "warning");
		const { skill, task, change, refreshes } = work;
		const what = task ? `Finish task ${task.id} of ${task.list}: ${task.title}.` : change ? `Continue writing the OpenSpec change ${change}.` : `Continue the tiny-${skill} step where it left off.`;
		handOff(`${what}${problem && ` Its check fails: ${problem.slice(0, 500)}`}`.replace(/\s+/g, " "), { skill, list: task?.list ?? change, refreshes: refreshes + 1 }, true, ctx);
	}

	pi.on("agent_settled", async (event, ctx) => {
		if (writing) {
			writing = false;
			const file = path.join(ctx.cwd, HANDOFF);
			if (event.aborted || !shared.pending || !fs.existsSync(file)) return ctx.ui.notify("No handoff was written, so the work stays in this session.", "warning");
			shared.pending.carry = fs.readFileSync(file, "utf8");
			return pi.sendUserMessage("/tiny-next --handoff", { expandPromptTemplates: true });
		}
		if (full) return refresh(ctx);
		if (work?.change) {
			const { change } = work;
			if (event.aborted) return ctx.ui.notify(`Paused. Say what to change, or run /skill:tiny-spec ${change} to go on.`, "info");
			try {
				return await checkSpec(change, ctx);
			} catch (error) {
				try {
					ctx.ui.notify(`Could not check the spec. ${(error as Error).message}`, "error");
				} catch {}
				return;
			}
		}
		if (!work?.task) return;
		const { id, list } = work.task;
		if (event.aborted) return ctx.ui.notify(`Paused on task ${id}. Say what to change, or run /skill:tiny-implement to start it again.`, "info");
		try {
			ctx.ui.setStatus("tiny", `Tiny: checking task ${id}`);
			const result = JSON.parse(await tiny(ctx.cwd, ["task", "--json", `--done=${id}`, "--", list]));
			ctx.ui.setStatus("tiny", undefined);
			// The user wrote something during the checks. This runs again when that is answered.
			if (!ctx.isIdle()) return;
			if (result.status === "failed" && tries < MAX_TRIES) {
				tries++;
				if (overTarget(ctx)) return refresh(ctx, result.message);
				ctx.ui.notify(`Task ${id} is not done yet. Try ${tries} of ${MAX_TRIES} to fix it.`, "info");
				return pi.sendUserMessage(`The task is not done. Find the cause and fix it, then stop.\n\n${result.message}`);
			}
			if (result.status !== "done") return ctx.ui.notify(result.status === "failed" ? `Task ${id} still fails, so Tiny stopped here. Tell the model what to do, or fix it yourself and run /skill:tiny-implement.\n${result.message}` : result.message, "warning");
			work = undefined;
			ctx.ui.notify(`${result.message}${result.left ? "" : " Next: /skill:tiny-review"}`, "info");
			if (result.left) handOff(`Task ${id} is done. ${/Next: .*/.exec(result.message)?.[0] ?? ""} (in ${list}). Carry over only what that task needs.`, { skill: "implement", list, refreshes: 0 }, false, ctx);
		} catch (error) {
			// The user may have changed session during the checks, which ends this one's context.
			try {
				ctx.ui.setStatus("tiny", undefined);
				ctx.ui.notify(`Could not check task ${id}. ${(error as Error).message}`, "error");
			} catch {}
		}
	});

	// Only a command may open a session.
	pi.registerCommand("tiny-next", {
		description: "Implement the next unfinished task in a new session",
		handler: async (input, ctx) => {
			const name = input.trim();
			if (name !== "--handoff") shared.pending = undefined;
			const { skill, list } = shared.pending ?? { skill: "implement", list: name };
			await ctx.newSession({
				parentSession: ctx.sessionManager.getSessionFile(),
				withSession: async (fresh) => {
					await fresh.sendUserMessage(`/skill:tiny-${skill} ${list ?? ""}`.trim(), { expandPromptTemplates: true });
				},
			});
		},
	});

	pi.on("session_start", () => {
		warned = false;
	});
	pi.on("turn_end", (event, ctx) => {
		if (writing || full || !overTarget(ctx)) return;
		const tokens = `${Math.round((ctx.getContextUsage()?.tokens ?? 0) / 1000)}k tokens`;
		if (work && contextSettings().action !== "compact") {
			// Without tool results the model has finished, so there is nothing to interrupt.
			if (!event.toolResults.length) return;
			full = true;
			ctx.ui.notify(`Context is at ${tokens}. Handing off to a fresh session.`, "info");
			ctx.abort();
			return;
		}
		if (warned) return;
		warned = true;
		const advice = contextSettings().action === "compact" ? "Run /compact to shrink it." : "Run /handoff to continue in a fresh session.";
		ctx.ui.notify(`Context is at ${tokens}. ${advice}`, "warning");
	});
}
