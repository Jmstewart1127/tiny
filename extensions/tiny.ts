/**
 * Tiny for pi.
 *   /tiny <goal>          plan, spec, implement, review and ship, in this session, until it is done. With approval set to "manual" it asks at each stage
 *   /tiny                 go on with it, after a pause or in a new session
 *   /tiny --change <name>  the same, for an OpenSpec change that is already written
 *   /tiny --background <goal>  the same without questions, in a separate copy. --chain, --council and --debrief work there
 *   /tiny setup           the setup wizard. /tiny-setup and /skill:tiny-setup open it too
 *   /tiny status          where the work stands, and background runs. Most other tiny commands work too
 *   /skill:tiny-<step>    one step on its own. Tiny switches to the model of its role, and checks the result
 *   /tiny-next [change]   start the next task in a new session
 *   /tiny-handoff [goal]  continue in a new session. Opens /handoff if pi-handoff-md is installed, or does the same itself
 * A Tiny step whose context reaches its target continues in a new session the same way. In other sessions it only says so, once.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseTiny } from "../src/args.mjs";
import { choices } from "../src/ask.mjs";
import { chain, edit, fit, isManaged, ownSkill, projectCopy, projectRoot, readProposals, readSession, sessionsIn, transcript, usedSkills, withoutFrontmatter } from "../src/skill-retro.mjs";
import { records, save, trouble } from "../src/telemetry.mjs";
import { targetTokens } from "../src/target.mjs";
import { wizard } from "../src/wizard.mjs";

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "tiny.mjs");
const BIN_FOLDER = path.join(path.dirname(BIN), "path");
/** Skills that do one phase's work in the open session. The others only call the tiny command. */
const PHASE_OF: Record<string, string> = { plan: "plan", spec: "spec", implement: "implement", tdd: "implement", review: "review", critique: "review", debrief: "review", ship: "ship", retro: "retro" };
const MAX_TRIES = 2;
const MAX_REFRESHES = 4;
const FAILED_MS = 10 * 60_000;
const MAX_REVIEWS = 2;
const TASKS = ".tiny/tasks";
/** The name under which the implement skill fixes what a review found. */
const FINDINGS = "review-findings";
interface Task {
	list: string;
	id: string;
	title: string;
	left: number;
	total: number;
	brief: string;
	/** The task alone, for a session that has the skill and the spec already. */
	short?: string;
}

interface SpecStep {
	status: "tiny" | "missing" | "artifact" | "failed" | "finished";
	message: string;
	change?: string;
	id?: string;
	brief?: string;
}

/** One of the models of a role. */
interface Choice {
	model: string;
	effort?: string;
	target?: number;
}

/** What a session is working on. Only an implement step has a task. */
interface Work {
	skill: string;
	refreshes: number;
	task?: Task;
	/** What the user asked for, so that a handoff does not lose it. */
	request?: string;
	/** When the step's file was last written before the step, so an old one is not taken for its result. */
	stamp?: number;
	/** The OpenSpec change being written, in a spec step. */
	change?: string;
	/** The skills a retro may change, and all that it may quote. */
	retro?: { files: Record<string, string>; happened: string };
}
/** What the next session should start with. */
interface Pending {
	skill: string;
	list?: string;
	request?: string;
	refreshes: number;
	previous: string;
	carry?: string;
}
// A new session loads this file again, so what must outlive a session is kept on the process.
interface Shared {
	pending?: Pending;
	/** True while /tiny drives this pi. The work itself is in .tiny/flow.json. */
	flow?: boolean;
	/** Models that answered with an error, and when. They are tried last for a while. */
	failed?: Record<string, number>;
	/** What the last session ran on. A new session starts on pi's default model. */
	last?: { session: string; choice: Choice };
	/** Background runs to report on. */
	runs?: { cwd: string; id: string; since: number; oldPid?: number }[];
}
const shared: Shared = ((globalThis as any)[Symbol.for("tiny")] ??= {});

/** The work that /tiny <goal> started, up to its current stage. */
interface Flow {
	goal: string;
	stage: "plan" | "spec" | "implement" | "review" | "fix" | "ship";
	/** An OpenSpec change, and the name its tasks go by. */
	change?: string;
	list?: string;
	round: number;
	/** How often a reviewer has read the current plan or spec. */
	critiques?: number;
	/** What the plan or spec is being changed for. Kept until that is done, so that a pause does not lose it. */
	unfixed?: string | string[];
	/** Review findings that were noted but not fixed. */
	minor: string[];
}
const flowFile = (cwd: string) => path.join(projectRoot(cwd), ".tiny", "flow.json");
function readFlow(cwd: string): Flow | undefined {
	const flow = readSettings(flowFile(cwd));
	return flow.goal ? flow : undefined;
}
function saveFlow(cwd: string, flow: Flow) {
	fs.mkdirSync(path.dirname(flowFile(cwd)), { recursive: true });
	fs.writeFileSync(flowFile(cwd), JSON.stringify(flow, null, 2));
}

/** A file in .tiny/. A model in a subfolder may have put it there instead of at the top of the project. */
function tinyFile(cwd: string, name: string) {
	const [top, here] = [projectRoot(cwd), cwd].map((dir) => path.join(dir, ".tiny", name));
	return fs.existsSync(top) || !fs.existsSync(here) ? top : here;
}
const readText = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
const written = (file: string) => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;

function readSettings(file: string) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return {};
	}
}

function settings(cwd: string): { target?: number | string | null; action?: string; telemetry?: boolean; approval?: string } {
	const user = readSettings(process.env.TINY_CONFIG ?? path.join(os.homedir(), ".config", "tiny", "config.json"));
	const project = readSettings(path.join(projectRoot(cwd), ".tiny", "config.json"));
	return { ...user.context, ...project.context, telemetry: project.telemetry ?? user.telemetry, approval: project.approval ?? user.approval };
}

function tiny(cwd: string, args: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile("node", [BIN, ...args], { cwd, maxBuffer: 1 << 26 }, (error, stdout, stderr) => {
			if (error) reject(new Error((stdout + stderr).trim() || error.message));
			else resolve(stdout.trim());
		});
	});
}

const step = async (ctx: ExtensionContext, ...args: string[]) => JSON.parse(await tiny(ctx.cwd, ["step", ...args]));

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
		description: "Build a goal in this session, step by step. Without a goal, go on. Also: --background, setup, status",
		handler: async (input, ctx) => {
			const asked = parseTiny(input);
			try {
				if (asked.kind === "error") return ctx.ui.notify(asked.message!, "warning");
				if (asked.kind === "background") return await startRun(asked.args!, ctx);
				if (asked.kind === "command") return await command(asked.args!, ctx);
				if (!ctx.isIdle()) return ctx.ui.notify("The model is still working. Press Esc first.", "warning");
				if (asked.kind === "tdd") return send(`/skill:tiny-tdd ${asked.bug}`);
				if (asked.kind === "flow") return await startFlow(asked.goal!, asked.change, ctx);
				if (readFlow(ctx.cwd)) return await resumeFlow(ctx);
				ctx.ui.notify(`Nothing is under way. Start with: /tiny <what to build>\n${await tiny(ctx.cwd, ["status"])}`, "info");
			} catch (error) {
				ctx.ui.notify((error as Error).message, "error");
			}
		},
	});

	async function command(args: string[], ctx: ExtensionContext) {
		const flow = readFlow(ctx.cwd);
		if (args[0] === "setup" && args.length === 1) {
			if (ctx.hasUI) return setup(ctx);
			return send("/skill:tiny-setup");
		}
		if (args[0] === "resume") {
			if (args.length === 1 && flow) return ctx.isIdle() ? resumeFlow(ctx) : ctx.ui.notify("The model is still working. Press Esc first.", "warning");
			return startRun(args, ctx);
		}
		const out = await tiny(ctx.cwd, args);
		const here = args[0] === "status" && args.length === 1 && flow ? `In this project: ${flow.goal.split("\n")[0].slice(0, 100)}\nStage: ${flow.stage}. /tiny goes on with it.\n\nBackground runs:\n` : "";
		ctx.ui.notify(`${here}${out || "Done"}`, "info");
	}

	const send = (text: string) => pi.sendUserMessage(text, { expandPromptTemplates: true });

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

	pi.registerCommand("tiny-handoff", {
		description: "Continue in a new session, with a handoff you can edit. Add what the new session should do",
		handler: async (input, ctx) => {
			const [, write, goal] = /^\s*(--(?:write|auto)(?=\s|$))?\s*([\s\S]*?)\s*$/.exec(input)!;
			if (!ctx.hasUI) return ctx.ui.notify("A handoff opens a new session for you to go on in, so it needs an open pi session.", "warning");
			if (!write) return askedToHandOff(goal, ctx);
			await writeHandoff(goal || "Continue the work from the previous session where it left off.", ctx, write === "--auto");
		},
	});
	pi.on("input", async (event, ctx) => {
		const [skill, goal] = /^\/skill:tiny-handoff(?:\s+([\s\S]*))?$/.exec(event.text) ?? [];
		if (!ctx.hasUI || !skill) return;
		askedToHandOff((goal ?? "").trim(), ctx);
		return { action: "handled" };
	});

	// What this session is doing for Tiny. A new session gets a new instance of all this.
	let work: Work | undefined;
	let tries = 0;
	let full = false;
	let warned = false;
	/** Nobody works on the task: what changes now is the user's. */
	let paused = false;
	/** The user pressed Esc while a check ran. */
	let escaped = false;
	/** The model that a step switched to, and how full Tiny's settings let it get. pi may think its window is bigger. */
	let limit: { model: string; target?: number } | undefined;

	const flowOf = (ctx: ExtensionContext) => (shared.flow ? readFlow(ctx.cwd) : undefined);

	/** True when the context has reached the target from the settings. */
	function overTarget(ctx: ExtensionContext) {
		const usage = ctx.getContextUsage();
		if (usage?.tokens == null || !usage.contextWindow) return false;
		const own = limit && ctx.model && limit.model === `${ctx.model.provider}/${ctx.model.id}` ? limit.target : undefined;
		return usage.tokens >= Math.min(targetTokens(settings(ctx.cwd).target, usage.contextWindow), own ?? Infinity);
	}

	/** One line at the bottom that says where the work stands. */
	function footer(ctx: ExtensionContext, doing = "") {
		const at = flowOf(ctx)?.stage ?? work?.skill;
		const { left = 0, total = 0 } = work?.task ?? {};
		const text = [at && `${at}${work?.skill === "critique" && at !== "critique" ? " review" : ""}${total > 1 ? ` ${total - left + 1}/${total}` : ""}`, doing].filter(Boolean).join(", ");
		ctx.ui.setStatus("tiny", text ? `Tiny: ${text}` : undefined);
	}

	const events: { at: string; skill: string; kind: string; task?: string; model?: string; detail?: string }[] = [];
	function note(kind: string, ctx: ExtensionContext, detail?: string) {
		if (!work) return;
		events.push({ at: new Date().toISOString(), skill: `tiny-${work.skill}`, kind, task: work.task?.id, model: ctx.model && `${ctx.model.provider}/${ctx.model.id}`, ...(detail && { detail: detail.replace(/\s+/g, " ").slice(0, 600) }) });
	}
	// A handoff, /new and leaving pi all end the session, so this is the one place to save it.
	pi.on("session_shutdown", (_event, ctx) => {
		clearInterval(timer);
		const session = ctx.sessionManager.getSessionFile();
		const model = ctx.model && `${ctx.model.provider}/${ctx.model.id}`;
		shared.last = session && model ? { session, choice: { model, effort: pi.getThinkingLevel(), target: limit?.model === model ? limit.target : undefined } } : undefined;
		try {
			if (settings(ctx.cwd).telemetry) save(ctx.cwd, ctx.sessionManager.getSessionFile(), events);
		} catch (error) {
			ctx.ui.notify(`Tiny could not save its telemetry. ${(error as Error).message}`, "warning");
		}
	});

	/** A skill runs on the session's model, so switch to the one set for its role. It stays switched, so that answers to the skill's questions reach the same model. False when the user would rather not go on. */
	const hasFailed = ({ model }: Choice) => Date.now() - (shared.failed?.[model] ?? 0) < FAILED_MS;

	/** Switch the session to a model. False if pi cannot use it. */
	async function useModel(choice: Choice, skill: string, role: string, ctx: ExtensionContext) {
		const { model, effort } = choice;
		const switched = await switchTo(choice, ctx);
		if (switched === "switched") ctx.ui.notify(`tiny-${skill} uses the ${role}: ${model}${effort ? `, ${effort} effort` : ""}. The session stays on it. Change it with /model.`, "info");
		return !!switched;
	}

	async function switchTo({ model, effort, target }: Choice, ctx: ExtensionContext): Promise<"same" | "switched" | undefined> {
		const slash = model.indexOf("/");
		const found = ctx.modelRegistry.find(model.slice(0, slash), model.slice(slash + 1));
		const same = ctx.model && `${ctx.model.provider}/${ctx.model.id}` === model && (!effort || pi.getThinkingLevel() === effort);
		if (!found || (!same && !(await pi.setModel(found)))) return undefined;
		limit = { model, target };
		if (same) return "same";
		if (effort) pi.setThinkingLevel(effort as Parameters<typeof pi.setThinkingLevel>[0]);
		return "switched";
	}

	async function useRole(skill: string, ctx: ExtensionContext): Promise<boolean> {
		try {
			const { role, models, down, unlisted } = JSON.parse(await tiny(ctx.cwd, ["models", "--phase", PHASE_OF[skill]]));
			const use = (choice: Choice) => useModel(choice, skill, role, ctx);
			// A model that failed a moment ago is a better bet than one its server does not even list.
			const last = (m: Choice) => (unlisted.includes(m.model) ? 2 : 0) + (hasFailed(m) ? 1 : 0);
			for (const choice of models.toSorted((a: Choice, b: Choice) => last(a) - last(b))) {
				if (!(await use(choice))) continue;
				const missing = unlisted.filter((m: string) => m !== choice.model);
				if (missing.length) ctx.ui.notify(`Its server does not list ${missing.join(" or ")}, so it was not tried first.`, "info");
				return true;
			}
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

	/** The model stopped with an error, so its work says nothing. Go on with the next model of the role, if there is one. */
	async function modelFailed(error: string, ctx: ExtensionContext) {
		const { skill } = work!;
		const now = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "The model";
		note("model failed", ctx, error);
		(shared.failed ??= {})[now] = Date.now();
		ctx.ui.notify(`${now} failed: ${error.slice(0, 500)}`, "warning");
		const { role, models } = JSON.parse(await tiny(ctx.cwd, ["models", "--phase", PHASE_OF[skill]]));
		if (!ctx.isIdle()) return;
		for (const choice of models.filter((m: Choice) => m.model !== now && !hasFailed(m))) {
			if (!(await useModel(choice, skill, role, ctx))) continue;
			if (overTarget(ctx)) return refresh(ctx);
			return pi.sendUserMessage("The last model stopped with an error. Go on with the work above from where it stopped, under the same rules.");
		}
		await hold(ctx);
		const goOn = halt(ctx, "stopped");
		ctx.ui.notify(`No other model of your ${role} is available, so Tiny stopped here. Nothing is lost. Start the model or choose another with /tiny setup, then run ${goOn ?? `/skill:tiny-${skill}`}.`, "warning");
	}

	async function findTask(name: string, ctx: ExtensionContext): Promise<Task | "finished" | undefined> {
		if (name === FINDINGS) return step(ctx, "fix");
		try {
			let next = JSON.parse(await tiny(ctx.cwd, ["task", "--json", ...(name ? ["--", name] : [])]));
			if (next.status === "choose" && ctx.hasUI) {
				const list = await ctx.ui.select("Which one should be implemented?", next.lists);
				if (!list) return undefined;
				next = JSON.parse(await tiny(ctx.cwd, ["task", "--json", "--", list]));
			}
			if (next.status === "task") return next;
			if (next.status === "finished" && flowOf(ctx)?.stage === "implement") return "finished";
			ctx.ui.notify(next.message, "info");
		} catch (error) {
			if (name === flowOf(ctx)?.list) throw error;
			// Anything but the name of a change is a task in the user's own words, done once.
			if (name) return JSON.parse(await tiny(ctx.cwd, ["task", "--json", "--own", "--", name]));
			ctx.ui.notify((error as Error).message, "warning");
		}
		return undefined;
	}

	/** An edited copy of a skill in this project replaces the packaged one, as it does in the loop. */
	function ownCopy(text: string, ctx: ExtensionContext) {
		const [, name, rest] = /^\/skill:(tiny-[a-z]+)\s*([\s\S]*)$/.exec(text) ?? [];
		const file = name && projectCopy(projectRoot(ctx.cwd), name);
		if (!file || !fs.existsSync(file)) return text;
		return `<skill name="${name}" location="${file}">\nReferences are relative to ${path.dirname(file)}.\n\n${withoutFrontmatter(fs.readFileSync(file, "utf8")).trim()}\n</skill>${rest && `\n\n${rest}`}`;
	}

	pi.on("input", async (event, ctx) => {
		// What the user adds during a step is often a correction, which is what retro looks for.
		if (work && event.source !== "extension" && !event.text.startsWith("/")) {
			note("corrected", ctx, event.text);
			await endPause(ctx);
		}
		let result: Awaited<ReturnType<typeof startSkill>>;
		try {
			result = await startSkill(event, ctx);
		} catch (error) {
			work = undefined;
			ctx.ui.notify((error as Error).message, "error");
			return { action: "handled" };
		}
		if (result?.action === "handled") return result;
		if (work && PHASE_OF[/^\/skill:tiny-([a-z]+)/.exec(event.text)?.[1] ?? ""] && ctx.isIdle()) note("started", ctx);
		const before = result?.text ?? event.text;
		const root = projectRoot(ctx.cwd);
		const isStep = PHASE_OF[/^\/skill:tiny-([a-z]+)/.exec(event.text)?.[1] ?? ""];
		const text = `${ownCopy(before, ctx)}${isStep && root !== ctx.cwd ? `\n\nThe project root is ${root}, not the current folder. Every \`.tiny/\` and \`openspec/\` path is there, and commands run from there.` : ""}`;
		return text === event.text ? undefined : { action: "transform", text };
	});

	async function startSkill(event: { text: string; source: string }, ctx: ExtensionContext): Promise<{ action: "handled"; text?: undefined } | { action: "transform"; text: string } | undefined> {
		if (event.source !== "extension") {
			tries = 0;
			shared.pending = undefined;
			// A step the user starts is on its own. /tiny goes on with the rest.
			if (/^\/skill:tiny-/.test(event.text)) shared.flow = false;
		}
		const pending = shared.pending;
		// A handoff opened this session. Its message becomes the skill's input.
		if (pending && !pending.carry && event.text.includes(`Previous session: ${pending.previous}`)) {
			pending.carry = event.text;
			send(`/skill:tiny-${pending.skill} ${pending.list ?? pending.request ?? ""}`.trim());
			return { action: "handled" };
		}
		// A handoff without a step has no role to choose a model by, so it stays on the model it came from.
		const { last } = shared;
		if (!pending && last && event.source === "extension" && event.text.includes(`Previous session: ${last.session}\n`)) {
			if (!(await switchTo(last.choice, ctx))) ctx.ui.notify(`pi cannot use ${last.choice.model}, which the previous session ran on.`, "warning");
			return;
		}
		const skill = /^\/skill:tiny-([a-z]+)(?:\s|$)/.exec(event.text)?.[1] ?? "";
		if (!PHASE_OF[skill]) return;
		if (!ctx.isIdle()) {
			ctx.ui.notify(`tiny-${skill} joins the work in progress, so it stays on the current model.`, "warning");
			return;
		}
		shared.pending = undefined;
		if (!(await useRole(skill, ctx))) return { action: "handled" };
		const request = event.text.trim().replace(/^\S+\s*/, "");
		// The last step's model may have a bigger window than this one's. These steps read all they need from files.
		if (!pending && !["plan", "retro"].includes(skill) && overTarget(ctx) && settings(ctx.cwd).action !== "compact") {
			ctx.ui.notify(`This session is too full for tiny-${skill}, so it starts in a new one.`, "info");
			shared.pending = { skill, request, refreshes: 0, previous: ctx.sessionManager.getSessionFile() ?? "(ephemeral)" };
			send("/tiny-next --handoff");
			return { action: "handled" };
		}
		work = { skill, request, refreshes: pending?.refreshes ?? 0 };
		// Only a handoff goes on with a step. Without one, the step starts here, in a new session.
		if (!pending?.carry) await clearOld(skill, ctx);
		const carry = pending?.carry ? `\n\n### Handoff from the previous session\n\n${pending.carry}` : "";
		const words = event.text.trim().split(/\s+/).slice(1);
		if (skill === "implement") {
			const next = await findTask(request, ctx);
			if (!next || next === "finished") {
				work = undefined;
				if (next) await reviewNext(flowOf(ctx)!, ctx);
				return { action: "handled" };
			}
			work.task = next;
			await endPause(ctx, true);
			footer(ctx);
			if (next.list !== "own-words") ctx.ui.notify(`Task ${next.id} of ${next.list}: ${next.title}. ${next.left - 1} more after it.`, "info");
			return { action: "transform", text: `/skill:tiny-implement ${next.brief}${carry}` };
		}
		if (skill === "tdd") {
			try {
				const next = JSON.parse(await tiny(ctx.cwd, ["tdd", "--json", "--", request]));
				await endPause(ctx, true);
				footer(ctx);
				return { action: "transform", text: `/skill:tiny-tdd ${next.brief}${carry}` };
			} catch (error) {
				work = undefined;
				ctx.ui.notify((error as Error).message, "warning");
				return { action: "handled" };
			}
		}
		if (skill === "retro") {
			const found = retroBrief(words, ctx);
			if (!found) {
				work = undefined;
				ctx.ui.notify(words[0] === "history" ? "There is no trouble on record for this project. Turn Telemetry on in /tiny setup to keep sessions from now on." : "No skill was used in this session or the ones before it.", "warning");
				return { action: "handled" };
			}
			work.retro = found;
			fs.rmSync(tinyFile(ctx.cwd, "retro.json"), { force: true });
			ctx.ui.notify(`Looking at how ${Object.keys(found.files).join(", ")} went, over ${found.count} session${found.count > 1 ? "s" : ""}.`, "info");
			return { action: "transform", text: `${event.text.trim()}\n\n${found.brief}` };
		}
		if (skill === "spec") {
			const next = await startSpec(words.join(" "), ctx);
			if (!next) {
				work = undefined;
				return { action: "handled" };
			}
			if (next.status !== "tiny") {
				work.change = next.change;
				const flow = flowOf(ctx);
				if (flow) saveFlow(ctx.cwd, { ...flow, change: next.change, list: next.change });
				ctx.ui.notify(`Writing the OpenSpec change ${next.change}${next.id ? `: ${next.id}` : ""}.`, "info");
				return { action: "transform", text: `${specPrompt(next)}${carry}` };
			}
		}
		footer(ctx);
		if (carry) return { action: "transform", text: `${event.text}${carry}` };
	}

	/** What retro looks at: the skills of this session and those that handed off to it, or of the sessions on record. */
	function retroBrief(words: string[], ctx: ExtensionContext) {
		const manager = ctx.sessionManager;
		const history = words[0] === "history";
		const wanted = words[history ? 1 : 0];
		const here = manager.getBranch() as any[];
		let files: string[];
		let sessions: any[][];
		let report = "";
		if (history) {
			const past = trouble(records(ctx.cwd), wanted);
			files = past.sessions.slice(0, 5);
			sessions = files.map(readSession);
			report = past.text;
		} else {
			files = chain(manager.getHeader()?.parentSession);
			sessions = [...files.map(readSession), here];
			// Nothing here yet: the user may have left pi and come back.
			if (!usedSkills(sessions, ctx.cwd).length) {
				files = chain(sessionsIn(manager.getSessionDir(), manager.getSessionFile())[0]);
				sessions = files.map(readSession);
			}
		}
		// A word that names no used skill is a remark for the model, such as "it was too slow".
		const named = wanted ? usedSkills(sessions, ctx.cwd, wanted) : [];
		const skills = (named.length ? named : usedSkills(sessions, ctx.cwd)).slice(0, 3);
		if (!skills.length) return undefined;

		// The model has this session in its context already, unless it was compacted.
		const absent = sessions.filter((s) => s !== here || here.some((e) => e.type === "compaction"));
		const room = Math.min(80_000, Math.round((ctx.model?.contextWindow ?? 65_536) * 0.9));
		const brief = [
			...skills.map((s) => `### Skill to improve: ${s.name}\n\n${s.file}\n\n<input>\n${fs.readFileSync(s.file, "utf8").trim()}\n</input>`),
			report && `### What Tiny recorded, over many sessions\n\n<input>\n${fit(report, room / 4)}\n</input>`,
			...absent.map((s, i) => `### Session ${i + 1} of ${absent.length}${history ? ", from the record" : ", before this one"}\n\n<input>\n${fit(transcript(s, 800), room / absent.length)}\n</input>`),
			sessions.includes(here) && usedSkills([here], ctx.cwd).length ? "The latest part is in this conversation." : "",
		].filter(Boolean).join("\n\n");
		return {
			files: Object.fromEntries(skills.map((s) => [s.name, s.file])),
			happened: [report, ...sessions.map((s) => transcript(s))].join("\n"),
			count: sessions.filter((s) => usedSkills([s], ctx.cwd).length).length,
			brief,
		};
	}

	/** Check what retro wrote, then let the user decide on each proposal. */
	async function finishRetro({ files, happened }: NonNullable<Work["retro"]>, ctx: ExtensionContext) {
		// Also any other skill pi knows, since one that should have been used may need a better description.
		const fileOf = (name: string) => files[name] ?? pi.getCommands().find((c) => c.source === "skill" && c.name === `skill:${name}`)?.sourceInfo.path;
		const { data, error } = readProposals(tinyFile(ctx.cwd, "retro.json"), fileOf, happened);
		const problems = error ?? data.proposals.flatMap((p: any, i: number) => (p.problem ? [`proposals[${i}]: ${p.problem}`] : [])).join("\n");
		if (problems && tries < MAX_TRIES) {
			tries++;
			ctx.ui.notify(`The proposals are not right yet. Try ${tries} of ${MAX_TRIES} to fix them.`, "info");
			return pi.sendUserMessage(`Fix .tiny/retro.json, then stop.\n\n${problems}`);
		}
		work = undefined;
		if (error) return ctx.ui.notify(`Retro gave no usable proposals. ${error}`, "warning");
		const good = data.proposals.filter((p: any) => !p.problem);
		const dropped = data.proposals.length - good.length;
		const listed = (title: string, items: unknown) => (Array.isArray(items) && items.length ? `\n${title}:\n${items.map((i) => `- ${typeof i === "string" ? i : JSON.stringify(i)}`).join("\n")}` : "");
		ctx.ui.notify(`${data.summary ?? ""}\n${good.length ? `${good.length} proposal${good.length > 1 ? "s" : ""}.` : "Nothing to improve."}${dropped ? ` ${dropped} dropped, since they did not hold up.` : ""}${listed("Considered and rejected", data.rejected)}${listed("Better automated", data.backlog)}`.trim(), "info");
		if (!ctx.hasUI || !good.length) return;

		const applied: string[] = [];
		for (const [i, p] of good.entries()) {
			const copy = projectCopy(projectRoot(ctx.cwd), p.name);
			const agentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
			const everywhere = `Apply to ${p.file}`;
			const here = "Apply in this project only";
			const own = `Apply to a copy of the skill in ${path.join(agentDir, "skills")}, which pi will use instead`;
			// An update would undo an edit inside an installed package.
			const options = [...(isManaged(p.file) ? (copy ? [] : [own]) : [everywhere]), ...(copy && copy !== p.file ? [here] : []), "Skip"];
			const change = `${p.find ? `${p.find.replace(/^/gm, "- ")}\n` : ""}${p.text.replace(/^/gm, "+ ")}`;
			const choice = await ctx.ui.select(`${p.name}, proposal ${i + 1} of ${good.length}: ${p.why ?? ""}\n\n${change}\n\nSeen: "${[p.evidence].flat()[0]}"`, options);
			if (choice === undefined) break;
			if (choice === "Skip") continue;
			const to = choice === here ? copy! : choice === own ? ownSkill(p.file, agentDir) : p.file;
			const exists = fs.existsSync(to);
			const text = fs.readFileSync(exists ? to : p.file, "utf8");
			if (p.find && text.split(p.find).length !== 2) {
				ctx.ui.notify(`Proposal ${i + 1} no longer fits ${to}, so it was skipped.`, "warning");
				continue;
			}
			fs.mkdirSync(path.dirname(to), { recursive: true });
			fs.writeFileSync(to, choice === here && !exists ? withoutFrontmatter(edit(text, p)) : edit(text, p));
			applied.push(to);
		}
		ctx.ui.notify(applied.length ? `Applied ${applied.length} of ${good.length} to ${[...new Set(applied)].join(", ")}` : "No proposal was applied.", "info");
	}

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
			const flow = flowOf(ctx);
			if (next.status === "finished" && flow?.stage === "spec") {
				await decide({ ...flow, change: next.change, list: next.change }, ctx);
				return undefined;
			}
			ctx.ui.notify(next.message, next.status === "finished" ? "info" : "warning");
		} catch (error) {
			ctx.ui.notify((error as Error).message, "error");
		}
		return undefined;
	}

	/** Check what the model wrote. Then ask for the next artifact, or for a fix. */
	async function checkSpec(change: string, ctx: ExtensionContext) {
		let next: SpecStep = JSON.parse(await tiny(ctx.cwd, ["spec", "--check", "--json"]));
		if (next.status === "finished") {
			const weak = await weakTests(ctx, change);
			if (weak) next = { ...next, status: "failed", message: weak };
			if (weak && escaped && ctx.isIdle()) return pauseHere(ctx, weak);
		}
		if (!ctx.isIdle()) return;
		if (next.status === "finished") {
			note("done", ctx);
			work = undefined;
			tries = 0;
			const flow = flowOf(ctx);
			if (flow?.stage === "spec") return decide({ ...flow, change, list: change }, ctx);
			return ctx.ui.notify(`${next.message} Next: /skill:tiny-implement ${change}`, "info");
		}
		if (next.status === "failed") {
			note(tries < MAX_TRIES ? "check failed" : "gave up", ctx, next.message);
			if (tries >= MAX_TRIES) return ctx.ui.notify(`Tiny stopped here. Tell the model what to do, or fix it yourself and run /skill:tiny-spec ${change}.\n${next.message}`, "warning");
			tries++;
			ctx.ui.notify(`The spec is not right yet. Try ${tries} of ${MAX_TRIES} to fix it.`, "info");
		} else tries = 0;
		if (overTarget(ctx)) return refresh(ctx, next.status === "failed" ? next.message : "");
		if (next.id) ctx.ui.notify(`Writing the OpenSpec change ${change}: ${next.id}.`, "info");
		pi.sendUserMessage(specPrompt(next));
	}

	/** What to correct in a finished spec whose tests pass before any work. Not worth stopping for, so only while there are tries left. */
	async function weakTests(ctx: ExtensionContext, ...change: string[]): Promise<string | undefined> {
		if (tries >= MAX_TRIES || !ctx.isIdle()) return undefined;
		return (await checking(ctx, "checking that the tests can fail", () => step(ctx, "weak-tests", ...change))).message;
	}

	/** Check that the test fails, then that the fix passes it. */
	async function checkTdd(ctx: ExtensionContext) {
		const result = await checking(ctx, "running the test", () => tiny(ctx.cwd, ["tdd", "--check", "--json"]).then(JSON.parse));
		// Read the outcome even when the user has moved on: the runner has saved it already.
		if (result.status === "failed") note(tries < MAX_TRIES ? "check failed" : "gave up", ctx, result.message);
		else if (result.status !== "green") note(result.status, ctx, result.status === "done" ? undefined : result.message);
		if (result.status === "done") {
			work = undefined;
			footer(ctx);
			return ctx.ui.notify(result.message, "info");
		}
		if (result.status === "blocked") return question(result.message, "the bug fix", ctx);
		if (result.status === "failed" && tries >= MAX_TRIES) {
			await hold(ctx);
			halt(ctx, "stopped");
			return ctx.ui.notify(`Tiny stopped here. Tell the model what to do, or run /skill:tiny-tdd to go on.\n${result.message}`, "warning");
		}
		if (result.status === "green") ctx.ui.notify(result.message, "info");
		if (!ctx.isIdle()) return;
		if (escaped) return pauseHere(ctx, result.status === "failed" ? result.message : "");
		if (result.status === "failed") {
			tries++;
			ctx.ui.notify(`This stage is not done yet. Try ${tries} of ${MAX_TRIES} to fix it.`, "info");
		} else tries = 0;
		if (overTarget(ctx)) return refresh(ctx, result.status === "failed" ? result.message : "");
		pi.sendUserMessage(result.status === "green" ? result.brief : `This stage is not done. Fix it, then stop.\n\n${result.message}`);
	}

	/** The user's own /handoff, from pi-handoff-md, which only works in the terminal interface. */
	const hasHandoff = (ctx: ExtensionContext) => ctx.mode === "tui" && pi.getCommands().some((c) => c.name === "handoff" && c.source === "extension");

	/** Continue in a session with an empty context. `goal` is what the next session is for. */
	function handOff(goal: string, next: Omit<Pending, "previous">, ctx: ExtensionContext) {
		shared.pending = { ...next, previous: ctx.sessionManager.getSessionFile() ?? "(ephemeral)" };
		// Without anyone to edit the prompt, the work goes straight on.
		const how = flowOf(ctx) && byAgent(ctx) ? "/tiny-handoff --auto" : hasHandoff(ctx) ? "/handoff" : "/tiny-handoff --write";
		send(`${how} ${goal}`);
	}

	/** Hand off the step in progress, so that the new session goes on with it. */
	function passOn(ctx: ExtensionContext, refreshes: number, problem = "") {
		const { skill, task, change, request } = work!;
		const what = task ? `Finish task ${task.id} of ${task.list}: ${task.title}.` : change ? `Continue writing the OpenSpec change ${change}.` : `Continue the tiny-${skill} step where it left off.${request ? ` It is about: ${request}` : ""}`;
		handOff(`${what}${problem && ` Its check fails: ${problem.slice(0, 500)}`}`.replace(/\s+/g, " "), { skill, list: task?.list ?? change, request, refreshes }, ctx);
	}

	function refresh(ctx: ExtensionContext, problem = "") {
		full = false;
		if (!work) return;
		if (work.refreshes >= MAX_REFRESHES) return ctx.ui.notify(`This step has filled its context ${MAX_REFRESHES + 1} times, so Tiny stopped here. It is probably too big for one step.`, "warning");
		passOn(ctx, work.refreshes + 1, problem);
	}

	/** The user asked for a handoff. Without a goal, a step in progress goes on as that step. */
	function askedToHandOff(goal: string, ctx: ExtensionContext) {
		if (!ctx.isIdle()) return ctx.ui.notify("The model is still working. Press Esc first.", "warning");
		if (!goal && work && !work.retro) return passOn(ctx, work.refreshes);
		shared.pending = undefined;
		shared.flow = false;
		send(`${hasHandoff(ctx) ? "/handoff" : "/tiny-handoff --write"} ${goal}`.trim());
	}

	/** What /handoff from pi-handoff-md does, for a pi without it. */
	async function writeHandoff(goal: string, ctx: ExtensionCommandContext, auto = false) {
		const stay = (why: string, type: "info" | "error" = "info") => {
			shared.pending = undefined;
			if (work) halt(ctx, "paused");
			ctx.ui.notify(`${why} The work stays in this session.`, type);
		};
		if (!ctx.model) return stay("No model is selected.", "error");
		// Loaded here, since only pi can provide it.
		const { BorderedLoader, buildSessionContext, convertToLlm, serializeConversation } = await import("@earendil-works/pi-coding-agent");
		const { messages } = buildSessionContext(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId());
		if (!messages.length) return stay("There is no conversation to hand off.");
		const conversation = serializeConversation(convertToLlm(messages));
		const own = projectCopy(projectRoot(ctx.cwd), "tiny-handoff");
		const skill = own && fs.existsSync(own) ? own : path.join(path.dirname(BIN), "..", "skills", "tiny-handoff", "SKILL.md");
		const systemPrompt = `${withoutFrontmatter(fs.readFileSync(skill, "utf8")).split("\n## Where it goes")[0].trim()}\n\nAnswer with the prompt itself, and nothing else.`;
		const generate = async (signal?: AbortSignal) => {
			const text = `## Conversation History\n\n${conversation}\n\n## User's Goal for New Thread\n\n${goal}`;
			const answer = await ctx.modelRegistry.complete(ctx.model!, { systemPrompt, messages: [{ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }] }, { signal, cacheRetention: "none", sessionId: randomUUID() });
			if (answer.stopReason === "aborted") return undefined;
			if (answer.stopReason === "error") throw new Error(answer.errorMessage || "The model did not answer.");
			const written = answer.content.map((c) => (c.type === "text" ? c.text : "")).join("\n").trim();
			if (!written) throw new Error("The model wrote nothing.");
			// It answers again, so the next session can use it.
			if (shared.failed) delete shared.failed[`${ctx.model!.provider}/${ctx.model!.id}`];
			return written;
		};
		let draft: string | undefined;
		try {
			if (ctx.mode !== "tui") draft = await generate();
			else {
				const result = await ctx.ui.custom<{ text?: string; error?: Error }>((tui, theme, _keys, done) => {
					const loader = new BorderedLoader(tui, theme, "Writing the handoff...");
					loader.onAbort = () => done({});
					generate(loader.signal).then((text) => done({ text }), (error) => done({ error }));
					return loader;
				});
				if (result.error) throw result.error;
				draft = result.text;
			}
		} catch (error) {
			return stay(`The handoff could not be written: ${(error as Error).message}.`, "error");
		}
		const text = draft && (auto ? draft : await ctx.ui.editor("Edit handoff prompt", draft));
		if (!text?.trim()) return stay("Cancelled.");
		const previous = ctx.sessionManager.getSessionFile();
		const dir = path.join(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"), "handoffs");
		fs.mkdirSync(dir, { recursive: true });
		const now = new Date().toISOString();
		const file = path.join(dir, `handoff-${now.replace(/[:.]/g, "-")}.md`);
		fs.writeFileSync(file, `# Handoff\n\n- Created: ${now}\n- Previous session: ${previous ?? "(ephemeral)"}\n- Goal: ${goal}\n\n---\n\n${text}\n`);
		ctx.ui.notify(`Handoff saved to ${file}`, "info");
		await ctx.newSession({
			parentSession: previous,
			withSession: async (fresh) => {
				await fresh.sendUserMessage(`${text}\n\n---\nPrevious session: ${previous ?? "(ephemeral)"}\nHandoff file: ${file}`);
			},
		});
	}

	/** Run a check while the model is idle. pi's own Esc does nothing then, so Tiny listens for it. */
	async function checking<T>(ctx: ExtensionContext, doing: string, check: () => Promise<T>): Promise<T> {
		escaped = false;
		footer(ctx, doing);
		const stop = ctx.mode === "tui" ? ctx.ui.onTerminalInput((data) => {
			// Escape, also as terminals with the kitty protocol send it.
			if (!/^\x1b(\[27(;1(:1)?)?u)?$/.test(data) || !ctx.isIdle()) return undefined;
			escaped = true;
			footer(ctx, `${doing}. It pauses after that`);
			return { consume: true };
		}) : undefined;
		try {
			return await check();
		} finally {
			stop?.();
			footer(ctx);
		}
	}

	/** The work waits for the user. */
	function halt(ctx: ExtensionContext, word: "paused" | "stopped") {
		escaped = false;
		const goOn = flowOf(ctx) ? "/tiny" : work?.skill === "tdd" || work?.skill === "implement" ? `/skill:tiny-${work.skill}` : undefined;
		ctx.ui.setStatus("tiny", `Tiny: ${word}${goOn ? `. ${goOn} goes on` : ""}`);
		return goOn;
	}

	/** Esc during a check: keep its result, but do not go on. */
	async function pauseHere(ctx: ExtensionContext, problem = "") {
		await hold(ctx);
		const goOn = halt(ctx, "paused");
		ctx.ui.notify(`Paused. Say what to change${goOn ? `, or run ${goOn} to go on` : ""}.${problem && `\n${problem}`}`, "info");
	}

	/** Files from before this step must not pass for its result. */
	async function clearOld(skill: string, ctx: ExtensionContext) {
		if (skill === "critique") await step(ctx, "critique-start");
		else if (PHASE_OF[skill] === "review") await step(ctx, "review-start");
		if (skill === "ship") fs.rmSync(tinyFile(ctx.cwd, "pr.md"), { force: true });
		if (skill === "plan" || skill === "spec") work!.stamp = written(tinyFile(ctx.cwd, `${skill}.md`));
	}

	/** Nobody works on the task from now on, so what changes next is the user's own. */
	async function hold(ctx: ExtensionContext) {
		if (!work?.task && work?.skill !== "tdd") return;
		paused = true;
		await step(ctx, "pause").catch(() => {});
	}

	/** The work goes on. Ask about files the user changed meanwhile, which may or may not belong to it. */
	async function endPause(ctx: ExtensionContext, always = false) {
		if (!work || (!paused && !always)) return;
		paused = false;
		const kind = work.skill === "tdd" ? "tdd" : "task";
		const { files } = await step(ctx, "resume", kind);
		if (!files.length) return;
		const list = files.length > 8 ? `${files.slice(0, 8).join(", ")} and ${files.length - 8} more` : files.join(", ");
		const options = ["Leave them out of its commit", "They belong to the task"];
		// Without git there is no commit to keep them out of.
		const ask = ctx.hasUI && fs.existsSync(path.join(projectRoot(ctx.cwd), ".git"));
		const choice = ask ? await ctx.ui.select(`Changed while the task was paused: ${list}`, options) : options[0];
		await step(ctx, "resume", kind, choice === options[1] ? "keep" : "leave");
	}

	/** The model needs a decision. Ask right here, and let it go on with the answer. */
	async function question(message: string, about: string, ctx: ExtensionContext) {
		await hold(ctx);
		const answer = ctx.hasUI ? (await ctx.ui.input(message, "Your answer. Esc to think about it"))?.trim() : undefined;
		if (!answer) return ctx.ui.notify(`${message}\nType your answer when you have it.`, "warning");
		const file = path.join(projectRoot(ctx.cwd), ".tiny", "decisions.md");
		fs.appendFileSync(file, `- ${about}, answered by the user: ${answer.replace(/\s*\n\s*/g, " ")}\n`);
		await endPause(ctx);
		tries = 0;
		pi.sendUserMessage(`The answer to your question: ${answer}\n\nGo on with the same work, then stop.`);
	}

	/** A model that ends with a question is talking to the user, not finished. */
	function askedSomething(ctx: ExtensionContext) {
		const last = (ctx.sessionManager.getBranch() as any[]).findLast((e) => e.message?.role === "assistant")?.message;
		const text = Array.isArray(last?.content) ? last.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n") : "";
		return /\?["')*_]*\s*$/.test(text);
	}

	/** Check what a plan, spec, review or ship step wrote. Then ask the user, or go on. */
	async function checkStep(ctx: ExtensionContext) {
		const { skill, stamp } = work!;
		const file = tinyFile(ctx.cwd, `${skill}.md`);
		let result = stamp !== undefined && written(file) === stamp
			? { status: "failed", message: `.tiny/${skill}.md was not written.` }
			: await checking(ctx, skill === "review" ? "running the check of each problem" : "checking", () => step(ctx, skill === "critique" ? skill : PHASE_OF[skill]));
		const weak = skill === "spec" && result.status === "done" && !escaped ? await weakTests(ctx) : undefined;
		if (weak) result = { status: "failed", message: weak };
		if (!ctx.isIdle()) return;
		if (result.status === "failed") {
			if (!weak && askedSomething(ctx)) return;
			if (escaped) return pauseHere(ctx, result.message);
			note(tries < MAX_TRIES ? "check failed" : "gave up", ctx, result.message);
			if (tries >= MAX_TRIES) halt(ctx, "stopped");
			if (tries >= MAX_TRIES) return ctx.ui.notify(`Tiny stopped here. Tell the model what to do${flowOf(ctx) ? ", or run /tiny to start this step again" : ""}.\n${result.message}`, "warning");
			tries++;
			ctx.ui.notify(`The ${skill} step is not done yet. Try ${tries} of ${MAX_TRIES} to fix it.`, "info");
			if (overTarget(ctx)) return refresh(ctx, result.message);
			return pi.sendUserMessage(`The ${skill} step is not done. Fix this, then stop.\n\n${result.message}`);
		}
		note("done", ctx);
		work = undefined;
		tries = 0;
		const flow = flowOf(ctx);
		if (skill === "critique" && (flow?.stage === "plan" || flow?.stage === "spec")) return critiqued(flow, result, ctx);
		if (flow?.stage === skill) {
			if (skill === "plan") return decide(flow, ctx);
			if (skill === "spec") return decide({ ...flow, list: TASKS }, ctx);
			if (skill === "review") return reviewed(flow, result, ctx);
		}
		if (skill === "ship") return offerPullRequest(flow?.stage === "ship" ? flow : undefined, ctx);
		footer(ctx);
		const next: Record<string, string> = { plan: "/skill:tiny-spec", spec: "/skill:tiny-implement", review: result.blockers ? `/skill:tiny-implement ${FINDINGS} fixes them` : "/skill:tiny-ship", debrief: result.blockers ? `/skill:tiny-implement ${FINDINGS} fixes them` : "", critique: "" };
		ctx.ui.notify(`${result.message}${next[skill] && `${skill === "plan" || skill === "spec" ? " " : "\n\n"}Next: ${next[skill]}`}`, "info");
	}

	/* ---- /tiny <goal>: every step, one after another, in this session ---- */

	async function startFlow(goal: string, change: string | undefined, ctx: ExtensionContext) {
		if (!ctx.hasUI) return ctx.ui.notify("/tiny works in an open pi session. In a script, use: tiny run", "warning");
		const old = readFlow(ctx.cwd);
		if (old) {
			const options = ["Go on with it", "Start the new one instead", "Cancel"];
			const choice = await ctx.ui.select(`This project has unfinished work, at ${old.stage}: ${old.goal.split("\n")[0].slice(0, 200)}`, options);
			if (choice === options[0]) return resumeFlow(ctx);
			if (choice !== options[1]) return;
		}
		if (change && !(/^[\w.-]+$/.test(change) && fs.existsSync(path.join(projectRoot(ctx.cwd), "openspec", "changes", change, "tasks.md")))) return ctx.ui.notify(`There is no change called "${change}" with tasks in openspec/changes/.`, "warning");
		const { moved } = await step(ctx, "fresh");
		if (moved) ctx.ui.notify(`The files of earlier work are now in ${moved}.`, "info");
		work = undefined;
		shared.pending = undefined;
		const flow: Flow = { goal, change, list: change, stage: change ? "implement" : "plan", round: 1, minor: [] };
		if (change) return build(flow, ctx);
		return runStage(flow, ctx);
	}

	async function resumeFlow(ctx: ExtensionContext) {
		const flow = readFlow(ctx.cwd)!;
		shared.flow = true;
		shared.pending = undefined;
		if (flow.unfixed && (await change(flow, flow.unfixed, ctx))) return;
		// It may only be waiting for an answer.
		if (flow.stage === "plan" && (await step(ctx, "plan")).status === "done") return decide(flow, ctx);
		if (flow.stage === "spec" && !flow.change && (await step(ctx, "spec")).status === "done") return decide({ ...flow, list: TASKS }, ctx);
		return runStage(flow, ctx);
	}

	async function runStage(flow: Flow, ctx: ExtensionContext) {
		shared.flow = true;
		if (escaped) return pauseFlow(flow, ctx);
		saveFlow(ctx.cwd, flow);
		tries = 0;
		footer(ctx);
		const goal = `The goal: ${flow.goal}`;
		if (flow.stage === "plan") return send(`/skill:tiny-plan ${flow.goal}`);
		if (flow.stage === "spec") return send(`/skill:tiny-spec ${flow.change ?? flow.goal}`);
		if (flow.stage === "implement") return send(`/skill:tiny-implement ${flow.list}`);
		if (flow.stage === "review") return send(`/skill:tiny-review ${goal}\n\nThe spec: ${flow.change ? `openspec/changes/${flow.change}/` : ".tiny/spec.md"}`);
		if (flow.stage === "fix") return send(`/skill:tiny-implement ${FINDINGS}`);
		const to = await step(ctx, "where").catch((error: Error) => ({ git: true, local: error.message }));
		if (!to.cli) return finish(flow, to.git ? `The commits are on ${to.branch ? `the branch ${to.branch}` : "your branch"}. Nothing was pushed: ${to.local}.` : "The changes are in your files. This is not a git repository, so there are no commits.", ctx);
		return send(`/skill:tiny-ship ${goal}\n\nUnresolved review findings:\n${flow.minor.join("\n") || "none"}\n\nTests that Tiny ran after the last change: ${to.suite ? `\`${to.suite}\`, passed` : "none"}`);
	}

	function pauseFlow(flow: Flow, ctx: ExtensionContext) {
		saveFlow(ctx.cwd, flow);
		escaped = false;
		shared.flow = false;
		ctx.ui.setStatus("tiny", "Tiny: paused. /tiny goes on");
		ctx.ui.notify("Paused. /tiny goes on from here, also in a new session.", "info");
	}

	/** Files the user may want to read before they agree. */
	function filesOf(flow: Flow, ctx: ExtensionContext) {
		const root = projectRoot(ctx.cwd);
		if (flow.stage === "plan") return [".tiny/plan.md"];
		const at = flow.change ? `openspec/changes/${flow.change}` : ".tiny";
		return (fs.readdirSync(path.join(root, at), { recursive: true }) as string[]).filter((f) => f.endsWith(".md") && (flow.change || f === "spec.md" || f.startsWith("tasks/"))).sort().map((f) => `${at}/${f}`);
	}

	async function editFile(files: string[], ctx: ExtensionContext) {
		const name = files.length > 1 ? await ctx.ui.select("Which file?", files) : files[0];
		if (!name) return;
		const file = path.join(projectRoot(ctx.cwd), name);
		const before = readText(file);
		const after = await ctx.ui.editor(name, before);
		if (after !== undefined && after !== before) fs.writeFileSync(file, after);
	}

	/** Print a finished plan, or the tasks of a finished spec. */
	function show(flow: Flow, ctx: ExtensionContext) {
		const root = projectRoot(ctx.cwd);
		if (flow.stage === "plan") return ctx.ui.notify(readText(path.join(root, ".tiny", "plan.md")).trim(), "info");
		const tasks = filesOf(flow, ctx).filter((f) => /tasks/.test(f)).flatMap((f) => {
			const text = readText(path.join(root, f));
			return flow.change ? text.split("\n").filter((l) => /^\s*[-*] \[/.test(l)) : [`- ${/^#\s*(?:Task:\s*)?(.+)$/m.exec(text)?.[1] ?? f}`];
		});
		ctx.ui.notify(`The spec is in ${flow.change ? `openspec/changes/${flow.change}/` : ".tiny/spec.md"}. Its tasks:\n${tasks.join("\n")}`, "info");
	}

	const byAgent = (ctx: ExtensionContext) => settings(ctx.cwd).approval !== "manual";

	/** A plan or spec is finished. The settings say who decides on it. Esc always brings it to the user. */
	async function decide({ unfixed, ...flow }: Flow, ctx: ExtensionContext) {
		if (!byAgent(ctx) || escaped) return approve(flow, ctx);
		show(flow, ctx);
		if ((flow.critiques ?? 0) < MAX_REVIEWS) return critique(flow, ctx);
		// A reviewer can always find something more, so this has to end somewhere.
		ctx.ui.notify(`The last fixes to the ${flow.stage} were not reviewed again, after ${MAX_REVIEWS} reviews.`, "info");
		const problem = await accept(flow, ctx);
		if (problem) return approve(flow, ctx, problem);
	}

	/** Have a reviewer read the plan or spec. In a new session, so that it does not share the writer's assumptions. */
	function critique(flow: Flow, ctx: ExtensionContext) {
		shared.flow = true;
		saveFlow(ctx.cwd, flow);
		ctx.ui.notify(`A reviewer reads the ${flow.stage} now, in a new session.`, "info");
		const files = flow.stage === "plan" ? "the plan, `.tiny/plan.md`" : `the spec, ${flow.change ? `all of \`openspec/changes/${flow.change}/\`` : "`.tiny/spec.md` and every file in `.tiny/tasks/`"}. It was written from the plan, \`.tiny/plan.md\``;
		shared.pending = { skill: "critique", request: `The goal: ${flow.goal}\n\nReview ${files}.`, refreshes: 0, previous: ctx.sessionManager.getSessionFile() ?? "(ephemeral)" };
		send("/tiny-next --handoff");
	}

	/** The reviewer is done. Go on by itself where the settings allow it, and otherwise ask. */
	async function critiqued(flow: Flow, { message, problems, question, stray }: { message: string; problems: string[]; question: string; stray: string[] }, ctx: ExtensionContext) {
		ctx.ui.notify(message, "info");
		const next = { ...flow, critiques: (flow.critiques ?? 0) + 1 };
		let title = question ? `The reviewer asks: ${question}` : problems.length ? `The reviewer found ${problems.length} problem${problems.length > 1 ? "s" : ""}, listed above.` : stray.length ? "Files changed during the review, listed above." : "The reviewer found no problem.";
		if (byAgent(ctx) && !escaped && !question) {
			// Fixed in the plan or spec itself, since that is all the next steps are sure to see.
			if (problems.length) {
				if (await change(next, problems, ctx)) return;
			} else {
				const problem = await accept(next, ctx);
				if (!problem) return;
				title = problem;
			}
		}
		return approve(next, ctx, title, problems, question);
	}

	/** Send the plan or spec back to the model that writes it. False if that model is not available. */
	async function change(flow: Flow, wish: string | string[], ctx: ExtensionContext) {
		const { stage } = flow;
		if (!(await useRole(stage, ctx))) return false;
		shared.flow = true;
		saveFlow(ctx.cwd, { ...flow, unfixed: wish });
		tries = 0;
		work = { skill: stage, request: flow.goal, refreshes: 0, ...(stage === "spec" && flow.change && { change: flow.change }) };
		const where = stage === "plan" ? "`.tiny/plan.md`" : flow.change ? `\`openspec/changes/${flow.change}/\`` : "`.tiny/spec.md` and `.tiny/tasks/`";
		const rules = "Read it again if you need to, change it, and keep its headings and format. Do not write code. Then stop.";
		if (typeof wish === "string") {
			note("corrected", ctx, wish);
			pi.sendUserMessage(`The user wants a change to the ${stage}, in ${where}:\n\n${wish}\n\n${rules}`);
		} else {
			note("critique found problems", ctx, wish.join("\n"));
			pi.sendUserMessage(`A reviewer found problems in the ${stage}, in ${where}:\n\n${wish.join("\n")}\n\nFix each one. If one is wrong, leave that part as it is and say why. ${rules}`);
		}
		return true;
	}

	/** Go on to the next stage. Returns what is wrong if the plan or spec does not pass its check. */
	async function accept({ critiques, unfixed, ...flow }: Flow, ctx: ExtensionContext): Promise<string | undefined> {
		const { stage } = flow;
		const check = stage === "spec" && flow.change ? JSON.parse(await tiny(ctx.cwd, ["spec", "--check", "--json"])) : await step(ctx, stage);
		if (check.status === "failed") return check.message;
		if (stage === "plan") await runStage({ ...flow, stage: "spec" }, ctx);
		else await build({ ...flow, stage: "implement" }, ctx);
	}

	/** Let the user pick an option, or type an answer of their own. Only the terminal can show both at once: elsewhere, `other` is an option that asks for the text. */
	async function pickOrType(title: string, options: string[], other: { option: string; at: number; hint: string; ask: string }, ctx: ExtensionContext): Promise<{ choice?: string; text?: string }> {
		if (ctx.mode === "tui") {
			// Loaded here, since only pi can provide it.
			const tui = await import("@earendil-works/pi-tui");
			return (await ctx.ui.custom<{ choice?: string; text?: string } | undefined>((screen, theme, _keys, done) => choices(tui, { title, options, hint: other.hint }, screen, theme, done), { blocked: { kind: "question", message: title } })) ?? {};
		}
		const choice = await ctx.ui.select(title, options.toSpliced(other.at, 0, other.option));
		return choice === other.option ? { text: (await ctx.ui.input(other.ask, "in your own words"))?.trim() ?? "" } : { choice };
	}

	/** Show a finished plan or spec, and let the user decide. `found` is what a reviewer said about it, and `question` what it asked. */
	async function approve(flow: Flow, ctx: ExtensionContext, problem = "", found: string[] = [], question = "") {
		escaped = false;
		saveFlow(ctx.cwd, flow);
		const { stage } = flow;
		// After a review, its findings should stay in view.
		if (!flow.critiques) show(flow, ctx);
		const good = stage === "plan" ? "Good. Write the spec" : "Good. Start building";
		const fix = "Fix what the reviewer found";
		const other = { option: question ? "Answer the question" : "Ask for a change", at: found.length ? 2 : 1, hint: question ? "Type your answer" : "Type what to change", ask: question || "What should change?" };
		const edit = "Read or edit it here";
		const review = `Have an agent review it${flow.critiques ? " again" : ""}`;
		const options = [...(found.length ? [fix] : []), good, edit, review, "Pause here"];
		for (;;) {
			ctx.ui.setStatus("tiny", `Tiny: ${stage}, waiting for you`);
			const { choice, text } = await pickOrType(`${problem && `${problem}\n\n`}The ${stage} is ready. What now?`, options, other, ctx);
			problem = "";
			// What the user decides starts the count of reviews again.
			const again = { ...flow, critiques: undefined };
			if (choice === fix) {
				if (await change(again, found, ctx)) return;
			} else if (text !== undefined) {
				// The model that writes the plan has not seen the reviewer's question.
				if (text && (await change(again, question ? `A reviewer asked: ${question}\nThe user answered: ${text}` : text, ctx))) return;
			} else if (choice === edit) {
				await editFile(filesOf(flow, ctx), ctx);
				show(flow, ctx);
			} else if (choice === review) return critique(flow, ctx);
			else if (choice !== good) return pauseFlow(flow, ctx);
			else {
				problem = (await accept(flow, ctx)) ?? "";
				if (!problem) return;
			}
		}
	}

	/** Settle where the commits go, and that the tests can prove anything, before the first task. */
	async function build(flow: Flow, ctx: ExtensionContext) {
		saveFlow(ctx.cwd, flow);
		const to = await step(ctx, "where").catch(() => ({ git: true }));
		if (!to.git) ctx.ui.notify("This is not a git repository, so Tiny makes no commits. Your files change in place.", "info");
		if (to.commits && to.onMain) {
			const slug = flow.goal.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/^-|-$/g, "") || "work";
			const name = `tiny/${flow.change ?? slug}`;
			const options = [`Create the branch ${name}`, `Stay on ${to.branch ?? "this commit"}`, "Pause here"];
			const choice = byAgent(ctx) ? options[0] : await ctx.ui.select(`Tiny commits after each task. You are on ${to.branch ?? "no branch"}.`, options);
			if (choice === options[0]) {
				const made = await step(ctx, "branch", name).catch(() => step(ctx, "branch", `${name}-${Date.now().toString(36)}`));
				ctx.ui.notify(`Now on the branch ${made.branch}.`, "info");
			} else if (choice !== options[1]) return pauseFlow({ ...flow, stage: flow.change ? flow.stage : "spec" }, ctx);
		}
		const { ok, suite, output } = await checking(ctx, "running the test suite first", () => step(ctx, "baseline"));
		if (!ok && !escaped) {
			const options = ["Pause here, to fix that first", "Go on. The tasks will fix it"];
			if (byAgent(ctx)) ctx.ui.notify(`The test suite already fails: ${suite}. Going on, but no task counts as done until it passes.\n\n${output.slice(-800)}`, "warning");
			const choice = byAgent(ctx) ? options[1] : await ctx.ui.select(`The test suite already fails, and no task counts as done until it passes: ${suite}\n\n${output.slice(-800)}`, options);
			if (choice !== options[1]) return pauseFlow(flow, ctx);
		}
		return runStage(flow, ctx);
	}

	const reviewNext = (flow: Flow, ctx: ExtensionContext) => runStage({ ...flow, stage: "review" }, ctx);

	function reviewed(flow: Flow, result: { message: string; blockers: number; minor: string[] }, ctx: ExtensionContext) {
		ctx.ui.notify(result.message, "info");
		const next = { ...flow, minor: [...new Set([...flow.minor, ...result.minor])] };
		return runStage({ ...next, stage: result.blockers ? "fix" : "ship" }, ctx);
	}

	function fixed(flow: Flow, ctx: ExtensionContext) {
		if (flow.round < MAX_REVIEWS) return runStage({ ...flow, stage: "review", round: flow.round + 1 }, ctx);
		ctx.ui.notify(`The last fixes passed their checks. They were not reviewed again, after ${MAX_REVIEWS} rounds.`, "info");
		return runStage({ ...flow, stage: "ship" }, ctx);
	}

	/** Nothing leaves this computer without this answer, or an approval and ship setting that say so. */
	async function offerPullRequest(flow: Flow | undefined, ctx: ExtensionContext) {
		const file = path.join(projectRoot(ctx.cwd), ".tiny", "pr.md");
		const to = await step(ctx, "where").catch((error: Error) => ({ git: true, local: error.message }));
		const keep = `The text is in .tiny/pr.md. Nothing was pushed${to.local ? `: ${to.local}` : ""}.`;
		let message = keep;
		if (to.cli && ctx.hasUI) {
			const options = [`Push ${to.branch} and open a draft pull request`, "Read or edit the text here", "Keep it local"];
			for (;;) {
				ctx.ui.notify(readText(file).trim(), "info");
				const choice = flow && byAgent(ctx) && !escaped ? options[0] : await ctx.ui.select("Ready to ship?", options);
				if (choice === options[1]) {
					await editFile([".tiny/pr.md"], ctx);
					continue;
				}
				if (choice === options[0]) {
					({ message } = await checking(ctx, "pushing", () => step(ctx, "publish")));
				}
				break;
			}
		}
		if (flow) return finish(flow, message, ctx);
		footer(ctx);
		ctx.ui.notify(message, "info");
	}

	function finish(flow: Flow, message: string, ctx: ExtensionContext) {
		fs.rmSync(flowFile(ctx.cwd), { force: true });
		shared.flow = false;
		work = undefined;
		footer(ctx);
		const noted = flow.minor.length ? `\n\nNoted in review, not fixed:\n${flow.minor.join("\n")}` : "";
		const archive = flow.change ? ` Once it is merged: /tiny archive ${flow.change}` : "";
		ctx.ui.notify(`Done: ${flow.goal.split("\n")[0].slice(0, 200)}\n${message}${noted}\n\nTo improve the skills from how this went: /skill:tiny-retro.${archive}`, "info");
	}

	/* ---- /tiny --background: a detached run, followed from here ---- */

	let timer: ReturnType<typeof setInterval> | undefined;

	async function startRun([name, ...args]: string[], ctx: ExtensionContext) {
		const dir = path.join(projectRoot(ctx.cwd), ".tiny", "runs");
		const out = await tiny(ctx.cwd, [name, "--detach", ...args]);
		const id = /^Started run (\S+)/m.exec(out)?.[1];
		if (!id) return ctx.ui.notify(out, "info");
		// A resumed run still shows its old state until it is up again.
		(shared.runs ??= []).push({ cwd: ctx.cwd, id, since: Date.now(), oldPid: readSettings(path.join(dir, id, "state.json")).pid });
		ctx.ui.notify(`Running in the background: ${id}. Its progress is at the bottom, and Tiny tells you here when it ends or has a question. To stop it: /tiny stop ${id}`, "info");
		watch(ctx);
	}

	function watch(ctx: ExtensionContext) {
		clearInterval(timer);
		const mine = () => (shared.runs ?? []).filter((r) => r.cwd === ctx.cwd);
		if (!mine().length) return;
		const tick = () => {
			const lines: string[] = [];
			for (const run of mine()) {
				const dir = path.join(projectRoot(ctx.cwd), ".tiny", "runs", run.id);
				const state = readSettings(path.join(dir, "state.json"));
				const starting = !state.status || state.pid === run.oldPid;
				if (starting && Date.now() - run.since < 20_000) {
					lines.push("starting");
					continue;
				}
				if (!starting && state.status === "running" && alive(state.pid)) {
					const task = readText(path.join(dir, "log.jsonl")).split("\n").findLast((l) => l.includes('"type":"task"'));
					lines.push(`${state.phase}${state.phase === "implement" && task ? ` ${JSON.parse(task).message.slice(0, 60)}` : ""}`);
					continue;
				}
				shared.runs = shared.runs!.filter((r) => r !== run);
				void ended(run.id, starting ? { ...state, status: "stopped", reason: `It did not start.\n${readText(path.join(dir, "output.log")).slice(-1000)}` } : state, ctx);
			}
			ctx.ui.setStatus("tiny-run", lines.length ? `Tiny in the background: ${lines.join(" | ")}` : undefined);
			if (!lines.length) clearInterval(timer);
		};
		timer = setInterval(tick, 2000);
		timer.unref?.();
		tick();
	}

	async function ended(id: string, state: any, ctx: ExtensionContext) {
		try {
			if (state.status === "done") {
				const found = (state.findings ?? []).map((f: any) => `\n- ${f.title}${f.file ? ` (${f.file})` : ""}\n  Check: ${f.check}`).join("");
				return ctx.ui.notify(`Background run finished: ${id}\n${state.result ?? ""}${found}${state.kind === "run" ? `\nWhat it suggests to improve: /tiny proposals ${id}` : ""}`, "info");
			}
			if (state.status === "paused") return ctx.ui.notify(`Background run paused: ${id}\n${state.result}\nThen: /tiny resume ${id}`, "info");
			const reason = state.status === "running" ? "It ended without a word. See its output.log." : state.reason;
			const answerable = /\nTo answer: /.test(reason ?? "");
			if (answerable && ctx.hasUI && ctx.isIdle()) {
				const answer = (await ctx.ui.input(`Background run ${id} has a question.\n${reason.replace(/\nTo answer: .*/s, "")}`, "Your answer. Esc to answer later"))?.trim();
				if (answer) return await startRun(["resume", id, "--answer", answer], ctx);
			}
			ctx.ui.notify(`Background run stopped in ${state.phase}: ${id}\n${reason}\n\nTo go on: /tiny resume ${id}${answerable ? ' --answer "..."' : ""}`, "warning");
		} catch (error) {
			// The user may have changed session while the question was open.
			try {
				ctx.ui.notify((error as Error).message, "error");
			} catch {}
		}
	}

	function alive(pid: number) {
		try {
			return process.kill(pid, 0);
		} catch {
			return false;
		}
	}

	pi.on("agent_settled", async (event, ctx) => {
		if (full) return refresh(ctx);
		const last = (ctx.sessionManager.getBranch() as any[]).findLast((e) => e.type === "message")?.message;
		if (work && !event.aborted && last?.role === "assistant") {
			if (last.stopReason === "error") {
				try {
					return await modelFailed(last.errorMessage || "no reason given", ctx);
				} catch (error) {
					return ctx.ui.notify(`Could not switch models. ${(error as Error).message}`, "error");
				}
			}
			if (ctx.model && shared.failed) delete shared.failed[`${ctx.model.provider}/${ctx.model.id}`];
		}
		const goOn = flowOf(ctx) ? "/tiny" : undefined;
		if (event.aborted) {
			note("interrupted", ctx);
			await hold(ctx);
			if (work) halt(ctx, "paused");
		}
		if (work?.retro) {
			if (event.aborted) return ctx.ui.notify("Retro paused. No skill was changed.", "info");
			try {
				return await finishRetro(work.retro, ctx);
			} catch (error) {
				return ctx.ui.notify(`Retro failed. ${(error as Error).message}`, "error");
			}
		}
		if (work?.skill === "tdd") {
			if (event.aborted) return ctx.ui.notify("Paused. Say what to change, or run /skill:tiny-tdd to go on.", "info");
			try {
				return await checkTdd(ctx);
			} catch (error) {
				try {
					ctx.ui.notify(`Could not check the test. ${(error as Error).message}`, "error");
				} catch {}
				return;
			}
		}
		if (work?.change) {
			const { change } = work;
			if (event.aborted) return ctx.ui.notify(`Paused. Say what to change, or run ${goOn ?? `/skill:tiny-spec ${change}`} to go on.`, "info");
			try {
				return await checkSpec(change, ctx);
			} catch (error) {
				try {
					ctx.ui.notify(`Could not check the spec. ${(error as Error).message}`, "error");
				} catch {}
				return;
			}
		}
		if (work && ["plan", "spec", "review", "critique", "debrief", "ship"].includes(work.skill)) {
			if (event.aborted) return ctx.ui.notify(`Paused. Say what to change, or run ${goOn ?? `/skill:tiny-${work.skill}`} to start this step again.`, "info");
			try {
				return await checkStep(ctx);
			} catch (error) {
				try {
					ctx.ui.notify(`Could not check the ${work?.skill ?? "last"} step. ${(error as Error).message}`, "error");
				} catch {}
				return;
			}
		}
		if (!work?.task) return;
		const { id, list } = work.task;
		if (event.aborted) return ctx.ui.notify(`Paused on task ${id}. Say what to change, or run ${goOn ?? "/skill:tiny-implement"} to start it again.`, "info");
		try {
			const result = JSON.parse(await checking(ctx, "running the checks", () => tiny(ctx.cwd, ["task", "--json", `--done=${id}`, "--", list])));
			// The user wrote something during the checks. This runs again when that is answered.
			if (!ctx.isIdle()) return;
			note(result.status === "failed" ? (tries < MAX_TRIES ? "check failed" : "gave up") : result.status, ctx, result.status === "done" ? undefined : result.message);
			if (result.status === "failed" && escaped) return pauseHere(ctx, result.message);
			if (result.status === "failed" && tries < MAX_TRIES) {
				tries++;
				if (overTarget(ctx)) return refresh(ctx, result.message);
				ctx.ui.notify(`Task ${id} is not done yet. Try ${tries} of ${MAX_TRIES} to fix it.`, "info");
				return pi.sendUserMessage(`The task is not done. Find the cause and fix it, then stop.\n\n${result.message}`);
			}
			if (result.status === "blocked") return question(result.message, `task ${id}, ${work.task.title}`, ctx);
			if (result.status !== "done") {
				await hold(ctx);
				halt(ctx, "stopped");
				return ctx.ui.notify(`Task ${id} still fails, so Tiny stopped here. Tell the model what to do, or fix it yourself and run ${goOn ?? "/skill:tiny-implement"}.\n${result.message}`, "warning");
			}
			work = undefined;
			tries = 0;
			const flow = flowOf(ctx);
			ctx.ui.notify(`${result.message}${result.left || list === "own-words" || flow ? "" : " Next: /skill:tiny-review"}`, "info");
			if (!result.left) {
				if (flow?.stage === "implement" && list === flow.list) return reviewNext(flow, ctx);
				if (flow?.stage === "fix") return fixed(flow, ctx);
				return footer(ctx);
			}
			if (escaped) {
				work = { skill: "implement", refreshes: 0 };
				await pauseHere(ctx);
				work = undefined;
				return;
			}
			if (!overTarget(ctx)) {
				// There is room for another task, so stay here.
				const next = await findTask(list, ctx);
				if (!next || next === "finished" || !ctx.isIdle()) return;
				work = { skill: "implement", request: list, refreshes: 0, task: next };
				footer(ctx);
				note("started", ctx);
				return pi.sendUserMessage(`Next task, under the same rules: do only this one, then stop.\n\n${next.short ?? next.brief}`);
			}
			handOff(`Task ${id} is done. ${/Next: .*/.exec(result.message)?.[0] ?? ""} (in ${list}). Carry over only what that task needs.`, { skill: "implement", list, refreshes: 0 }, ctx);
		} catch (error) {
			// The user may have changed session during the checks, which ends this one's context.
			try {
				footer(ctx);
				ctx.ui.notify(`Could not check task ${id}. ${(error as Error).message}`, "error");
			} catch {}
		}
	});

	// pi compacts on its own 16k tokens before the window ends, which can be before the target.
	pi.on("session_before_compact", (event, ctx) => (work && event.reason === "threshold" && settings(ctx.cwd).action !== "compact" ? { cancel: true } : undefined));

	// Only a command may open a session.
	pi.registerCommand("tiny-next", {
		description: "Implement the next unfinished task in a new session",
		handler: async (input, ctx) => {
			const name = input.trim();
			if (name !== "--handoff") shared.pending = undefined;
			const { skill, list, request } = shared.pending ?? { skill: "implement", list: name };
			await ctx.newSession({
				parentSession: ctx.sessionManager.getSessionFile(),
				withSession: async (fresh) => {
					await fresh.sendUserMessage(`/skill:tiny-${skill} ${list ?? request ?? ""}`.trim(), { expandPromptTemplates: true });
				},
			});
		},
	});

	pi.on("session_start", (_event, ctx) => {
		// pi leaves out the skills of a project that the user does not trust, and so does Tiny. See projectCopy.
		if (ctx.isProjectTrusted()) delete process.env.TINY_UNTRUSTED;
		else process.env.TINY_UNTRUSTED = "1";
		warned = false;
		watch(ctx);
	});
	pi.on("turn_end", (event, ctx) => {
		// Retro is short, and needs what is in this context.
		if (full || work?.retro || !overTarget(ctx)) return;
		const tokens = `${Math.round((ctx.getContextUsage()?.tokens ?? 0) / 1000)}k tokens`;
		if (work && settings(ctx.cwd).action !== "compact") {
			// Without tool results the model has finished, so there is nothing to interrupt.
			if (!event.toolResults.length) return;
			full = true;
			note("context full", ctx, tokens);
			ctx.ui.notify(`Context is at ${tokens}. Handing off to a fresh session.`, "info");
			ctx.abort();
			return;
		}
		if (warned) return;
		warned = true;
		const advice = settings(ctx.cwd).action === "compact" ? "Run /compact to shrink it." : `Run ${hasHandoff(ctx) ? "/handoff" : "/tiny-handoff"} to continue in a fresh session.`;
		ctx.ui.notify(`Context is at ${tokens}. ${advice}`, "warning");
	});
}
