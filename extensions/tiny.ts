/**
 * Tiny for pi.
 *   /tiny <goal>          start the loop in the background
 *   /tiny --chain <goal>  options work too
 *   /tiny setup           the setup wizard. /tiny-setup and /skill:tiny-setup open it too
 *   /tiny status [id]     any other tiny command also works
 *   /skill:tiny-plan      a step on its own, in this session. It switches the session to that step's model
 *   /skill:tiny-implement  the next unfinished task. Once its checks pass, the one after it starts
 *   /skill:tiny-spec      with "openspec", one artifact at a time, each checked before the next
 *   /skill:tiny-tdd <bug>  a failing test first, then the fix. Code checks both
 *   /skill:tiny-retro [name]  how the skills just used could be improved. You approve each edit
 *   /skill:tiny-retro history [name]  the same, from the sessions that the telemetry setting kept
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
import { chain, edit, fit, isManaged, ownSkill, projectCopy, projectRoot, readProposals, readSession, sessionsIn, transcript, usedSkills, withoutFrontmatter } from "../src/skill-retro.mjs";
import { records, save, trouble } from "../src/telemetry.mjs";
import { targetTokens } from "../src/target.mjs";
import { wizard } from "../src/wizard.mjs";

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "tiny.mjs");
const BIN_FOLDER = path.join(path.dirname(BIN), "path");
/** Skills that do one phase's work in the open session. The others only call the tiny command. */
const PHASE_OF: Record<string, string> = { plan: "plan", spec: "spec", implement: "implement", tdd: "implement", review: "review", debrief: "review", ship: "ship", retro: "retro" };
const COMMANDS = ["status", "stop", "resume", "proposals", "approve", "archive", "doctor", "models", "setup", "task", "spec", "diff", "tdd"];

/** True when the context has reached the target from the settings. */
function overTarget(ctx: ExtensionContext) {
	const usage = ctx.getContextUsage();
	if (usage?.tokens == null || !usage.contextWindow) return false;
	return usage.tokens >= targetTokens(settings(ctx.cwd).target, usage.contextWindow);
}

const MAX_TRIES = 2;
const MAX_REFRESHES = 4;
const RETRO = path.join(".tiny", "retro.json");
const HANDOFF = path.join(".tiny", "handoff.md");
interface Task {
	list: string;
	id: string;
	title: string;
	left: number;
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

/** What a session is working on. Only an implement step has a task. */
interface Work {
	skill: string;
	refreshes: number;
	task?: Task;
	/** The OpenSpec change being written, in a spec step. */
	change?: string;
	/** The skills a retro may change, and all that it may quote. */
	retro?: { files: Record<string, string>; happened: string };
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

function readSettings(file: string) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return {};
	}
}

function settings(cwd: string): { target?: number | string | null; action?: string; telemetry?: boolean } {
	const user = readSettings(process.env.TINY_CONFIG ?? path.join(os.homedir(), ".config", "tiny", "config.json"));
	const project = readSettings(path.join(projectRoot(cwd), ".tiny", "config.json"));
	return { ...user.context, ...project.context, telemetry: project.telemetry ?? user.telemetry };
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

	const events: { at: string; skill: string; kind: string; task?: string; model?: string; detail?: string }[] = [];
	function note(kind: string, ctx: ExtensionContext, detail?: string) {
		if (!work) return;
		events.push({ at: new Date().toISOString(), skill: `tiny-${work.skill}`, kind, task: work.task?.id, model: ctx.model && `${ctx.model.provider}/${ctx.model.id}`, ...(detail && { detail: detail.replace(/\s+/g, " ").slice(0, 600) }) });
	}
	// A handoff, /new and leaving pi all end the session, so this is the one place to save it.
	pi.on("session_shutdown", (_event, ctx) => {
		try {
			if (settings(ctx.cwd).telemetry) save(ctx.cwd, ctx.sessionManager.getSessionFile(), events);
		} catch (error) {
			ctx.ui.notify(`Tiny could not save its telemetry. ${(error as Error).message}`, "warning");
		}
	});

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

	async function findTask(name: string, ctx: ExtensionContext): Promise<Task | undefined> {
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
		if (work && event.source !== "extension" && !event.text.startsWith("/")) note("corrected", ctx, event.text);
		const result = await startSkill(event, ctx);
		if (result?.action === "handled") return result;
		if (work && PHASE_OF[/^\/skill:tiny-([a-z]+)/.exec(event.text)?.[1] ?? ""] && ctx.isIdle()) note("started", ctx);
		const before = result?.text ?? event.text;
		const text = ownCopy(before, ctx);
		return text === event.text ? undefined : { action: "transform", text };
	});

	async function startSkill(event: { text: string; source: string }, ctx: ExtensionContext): Promise<{ action: "handled"; text?: undefined } | { action: "transform"; text: string } | undefined> {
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
		if (!ctx.isIdle()) {
			ctx.ui.notify(`tiny-${skill} joins the work in progress, so it stays on the current model.`, "warning");
			return;
		}
		shared.pending = undefined;
		if (!(await useRole(skill, ctx))) return { action: "handled" };
		work = { skill, refreshes: pending?.refreshes ?? 0 };
		const carry = pending?.carry ? `\n\n### Handoff from the previous session\n\n${pending.carry}` : "";
		const words = event.text.trim().split(/\s+/).slice(1);
		if (skill === "implement") {
			const next = await findTask(event.text.trim().replace(/^\S+\s*/, ""), ctx);
			if (!next) {
				work = undefined;
				return { action: "handled" };
			}
			work.task = next;
			if (next.list !== "own-words") ctx.ui.notify(`Task ${next.id} of ${next.list}: ${next.title}. ${next.left - 1} more after it.`, "info");
			return { action: "transform", text: `/skill:tiny-implement ${next.brief}${carry}` };
		}
		if (skill === "tdd") {
			try {
				const bug = event.text.trim().replace(/^\S+\s*/, "");
				const next = JSON.parse(await tiny(ctx.cwd, ["tdd", "--json", "--", bug]));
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
			fs.rmSync(path.join(ctx.cwd, RETRO), { force: true });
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
				ctx.ui.notify(`Writing the OpenSpec change ${next.change}${next.id ? `: ${next.id}` : ""}.`, "info");
				return { action: "transform", text: `${specPrompt(next)}${carry}` };
			}
		}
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
		const { data, error } = readProposals(path.join(ctx.cwd, RETRO), fileOf, happened);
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
			const text = fs.readFileSync(fs.existsSync(to) ? to : p.file, "utf8");
			if (p.find && text.split(p.find).length !== 2) {
				ctx.ui.notify(`Proposal ${i + 1} no longer fits ${to}, so it was skipped.`, "warning");
				continue;
			}
			fs.mkdirSync(path.dirname(to), { recursive: true });
			fs.writeFileSync(to, choice === here ? withoutFrontmatter(edit(text, p)) : edit(text, p));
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
			note("done", ctx);
			work = undefined;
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

	/** Check that the test fails, then that the fix passes it. */
	async function checkTdd(ctx: ExtensionContext) {
		ctx.ui.setStatus("tiny", "Tiny: running the test");
		const result = await tiny(ctx.cwd, ["tdd", "--check", "--json"]).then(JSON.parse).finally(() => ctx.ui.setStatus("tiny", undefined));
		// Read the outcome even when the user has moved on: the runner has saved it already.
		if (result.status === "failed") note(tries < MAX_TRIES ? "check failed" : "gave up", ctx, result.message);
		else if (result.status !== "green") note(result.status, ctx, result.status === "done" ? undefined : result.message);
		if (result.status === "done") {
			work = undefined;
			return ctx.ui.notify(result.message, "info");
		}
		if (result.status === "blocked") return ctx.ui.notify(result.message, "warning");
		if (result.status === "failed" && tries >= MAX_TRIES) return ctx.ui.notify(`Tiny stopped here. Tell the model what to do, or run /skill:tiny-tdd to go on.\n${result.message}`, "warning");
		if (result.status === "green") ctx.ui.notify(result.message, "info");
		if (!ctx.isIdle()) return;
		if (result.status === "failed") {
			tries++;
			ctx.ui.notify(`This stage is not done yet. Try ${tries} of ${MAX_TRIES} to fix it.`, "info");
		} else tries = 0;
		if (overTarget(ctx)) return refresh(ctx, result.status === "failed" ? result.message : "");
		pi.sendUserMessage(result.status === "green" ? result.brief : `This stage is not done. Fix it, then stop.\n\n${result.message}`);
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
		if (event.aborted) note("interrupted", ctx);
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
			note(result.status === "failed" ? (tries < MAX_TRIES ? "check failed" : "gave up") : result.status, ctx, result.status === "done" ? undefined : result.message);
			if (result.status === "failed" && tries < MAX_TRIES) {
				tries++;
				if (overTarget(ctx)) return refresh(ctx, result.message);
				ctx.ui.notify(`Task ${id} is not done yet. Try ${tries} of ${MAX_TRIES} to fix it.`, "info");
				return pi.sendUserMessage(`The task is not done. Find the cause and fix it, then stop.\n\n${result.message}`);
			}
			if (result.status !== "done") return ctx.ui.notify(result.status === "failed" ? `Task ${id} still fails, so Tiny stopped here. Tell the model what to do, or fix it yourself and run /skill:tiny-implement.\n${result.message}` : result.message, "warning");
			work = undefined;
			ctx.ui.notify(`${result.message}${result.left || list === "own-words" ? "" : " Next: /skill:tiny-review"}`, "info");
			if (!result.left) return;
			if (!overTarget(ctx)) {
				// There is room for another task, so stay here.
				const next = await findTask(list, ctx);
				if (!next || !ctx.isIdle()) return;
				work = { skill: "implement", refreshes: 0, task: next };
				tries = 0;
				note("started", ctx);
				return pi.sendUserMessage(`Next task, under the same rules: do only this one, then stop.\n\n${next.short ?? next.brief}`);
			}
			handOff(`Task ${id} is done. ${/Next: .*/.exec(result.message)?.[0] ?? ""} (in ${list}). Carry over only what that task needs.`, { skill: "implement", list, refreshes: 0 }, false, ctx);
		} catch (error) {
			// The user may have changed session during the checks, which ends this one's context.
			try {
				ctx.ui.setStatus("tiny", undefined);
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
		// Retro is short, and needs what is in this context.
		if (writing || full || work?.retro || !overTarget(ctx)) return;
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
		const advice = settings(ctx.cwd).action === "compact" ? "Run /compact to shrink it." : "Run /handoff to continue in a fresh session.";
		ctx.ui.notify(`Context is at ${tokens}. ${advice}`, "warning");
	});
}
