#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { archive } from "../src/archive.mjs";
import { councilCommand } from "../src/council.mjs";
import { detectTest, EFFORTS, loadConfig, merge, models, USER_CONFIG } from "../src/config.mjs";
import { gitCli, signedIn } from "../src/forge.mjs";
import { debrief } from "../src/findings.mjs";
import { runSession } from "../src/harness.mjs";
import { loop } from "../src/loop.mjs";
import { listModels, localModels, searchModels } from "../src/models.mjs";
import { publish } from "../src/publish.mjs";
import { approve, showProposals } from "../src/retro.mjs";
import { repoRoot, Run } from "../src/run.mjs";
import { checkSpec, initOpenspec, startSpec } from "../src/spec-step.mjs";
import { step } from "../src/step.mjs";
import { checkTdd, startTdd } from "../src/tdd.mjs";
import { changeDiff, finishTask, nextTask, ownTask } from "../src/task.mjs";
import { git, readJson, ROOT, Stop, tryGit, write } from "../src/util.mjs";

const HELP = `tiny: a development loop for local models

  tiny setup --planner <provider/model> --workhorse <provider/model>
             [--oracle <provider/model>]          takes over when a step keeps failing
             [--planner-window N] [--workhorse-window N] [--oracle-window N]
             [--planner-effort L] [--workhorse-effort L] [--oracle-effort L]
                                                  off, minimal, low, medium, high, xhigh or max
             [--target N%|N] [--when-full handoff|compact]   refresh the context at N% of the window, or N tokens
             [--harness pi|opencode] [--spec tiny|openspec] [--project]
             [--ship draft-pr|branch] [--test "cmd"] [--setup-command "cmd"]
             [--git-cli auto|gh|glab]                opens pull requests. auto goes by the origin remote
             [--pr-command "cmd"] [--pr-state-command "cmd"]   for any other tool, see the README
             [--approval manual|agent]   /tiny asks you at each stage, or goes on to the end with a reviewer (default)
             [--telemetry on|off]    keep sessions that ran Tiny skills in ~/.tiny/telemetry, for retro
             Repeat a model option to add fallbacks, in order. Add @ for one model's window and effort:
               --planner a/big@65536@high --planner b/small@32768
             --oracle none removes it. --target default goes back to 85%.
             With no options, shows the current settings. In pi, /tiny setup is a wizard for all of this.
  tiny models [search]            list local models, whether they are up, and their real window
  tiny doctor                     check the setup, and ask each model for a reply

  tiny run "goal"                 plan, spec, implement, review, ship, retro, without questions, in a separate copy.
                                  In pi, /tiny "goal" does it in the open session instead
      --council                     several models compete on the plan
      --debrief                   several models attack the change in review
      --change <name>             build an OpenSpec change you already have, instead of planning one
      --chain                     one draft PR per task group, each based on the one before. Needs git
      --pause-after plan|spec     stop there so you can read and edit it, then resume
      --detach                    run in the background
  tiny resume [id] [--detach]     continue a stopped or paused run
      --answer "..."              answer the question it stopped on
  tiny status [id]                list runs, or show one
  tiny stop [id]                  stop a background run

  tiny spec ["goal"|change]       what to write next for the spec, by hand, in the format you chose
      --check                     check it, and give the next part
      --init                      create the openspec/ folder first
  tiny task [change]              show the next unfinished task, to do by hand in your checkout
      --done <id>                 run its test and the full suite. If they pass, tick it off, and commit it in a git repository
      --own "..."                 a task in your own words instead of one from a list
  tiny tdd ["the bug"]            fix a bug test-first, by hand. Without a bug, goes on with the last one
      --check                     check that the test fails, or later that the fix passes it
  tiny diff                       everything since the first task of the current change

  tiny proposals [id]             show what retro suggests
  tiny approve <id> <numbers>     apply suggestions

  tiny archive <change> [--force] merge a finished OpenSpec change into the main specs

  tiny council "task" [--doc]       several attempts, one judged result
  tiny debrief ["intent"] [--base ref]       attack your current changes
  tiny publish [skill...]         copy skills into this project, to edit and commit. Without names, lists them
      --all                       every skill
      --to .agents|.pi|.claude|.opencode   whose skills folder (default .agents, which pi and opencode both read)
      --force                     replace your edits with Tiny's version
  tiny install-opencode           add the /tiny command and skills to opencode
`;

const { values: flags, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		council: { type: "boolean" }, debrief: { type: "boolean" }, detach: { type: "boolean" }, doc: { type: "boolean" },
		project: { type: "boolean" }, json: { type: "boolean" }, phase: { type: "string" }, done: { type: "string" }, check: { type: "boolean" }, init: { type: "boolean" }, approval: { type: "string" }, telemetry: { type: "string" }, own: { type: "boolean" }, help: { type: "boolean", short: "h" }, base: { type: "string" }, id: { type: "string" },
		planner: { type: "string", multiple: true }, workhorse: { type: "string", multiple: true }, oracle: { type: "string", multiple: true }, "oracle-window": { type: "string" },
		"planner-effort": { type: "string" }, "workhorse-effort": { type: "string" }, "oracle-effort": { type: "string" },
		target: { type: "string" }, "when-full": { type: "string" }, ship: { type: "string" }, "git-cli": { type: "string" }, "pr-command": { type: "string" }, "pr-state-command": { type: "string" }, test: { type: "string" }, "setup-command": { type: "string" }, harness: { type: "string" },
		"planner-window": { type: "string" }, "workhorse-window": { type: "string" },
		spec: { type: "string" }, change: { type: "string" }, chain: { type: "boolean" }, "pause-after": { type: "string" }, force: { type: "boolean" }, all: { type: "boolean" }, to: { type: "string", multiple: true }, answer: { type: "string" },
	},
});
const [command, ...rest] = positionals;
const text = rest.join(" ").trim() || (command === "run" && flags.change ? `Implement the OpenSpec change ${flags.change}` : "");

const WORK = { run: loop, council: councilCommand, debrief };

async function work(run) {
	run.save({ status: "running", pid: process.pid, reason: undefined });
	try {
		await WORK[run.state.kind](run);
	} catch (error) {
		run.save({ status: "stopped", reason: error.message });
		if (!(error instanceof Stop)) throw error;
		console.error(`\nStopped in ${run.state.phase}: ${error.message}`);
		console.error(run.state.kind === "run" ? `\nThe work is kept. Fix the cause, then: tiny resume ${run.id}` : "\nRun the command again after fixing the cause.");
		process.exitCode = 1;
	}
}

function detach(repo, id, args) {
	const log = path.join(repo, ".tiny", "runs", id, "output.log");
	fs.mkdirSync(path.dirname(log), { recursive: true });
	const fd = fs.openSync(log, "a");
	spawn(process.execPath, [import.meta.filename, ...args], { cwd: repo, detached: true, stdio: ["ignore", fd, fd] }).unref();
	console.log(`Started run ${id}\nLog: ${log}\nCheck on it with: tiny status ${id}`);
}

function start(kind, options = {}) {
	const repo = repoRoot();
	const config = loadConfig(repo);
	for (const name of ["planner", "workhorse"]) models(config, name);
	if (flags.detach) {
		const id = Run.newId(text || kind);
		return detach(repo, id, ["--id", id, ...process.argv.slice(2).filter((a) => a !== "--detach")]);
	}
	return work(Run.create(repo, kind, text, options, flags.id));
}

/** True only when the recorded pid is still a tiny process, since pids are reused. */
function alive(run) {
	try {
		return execFileSync("ps", ["-o", "command=", "-p", String(run.state.pid)], { encoding: "utf8" }).includes("tiny");
	} catch {
		return false;
	}
}
const statusOf = (run) => (run.state.status === "running" && !alive(run) ? "crashed" : run.state.status);

async function listOrPick() {
	if (flags.phase) {
		// For the pi extension: this phase's models in order, without those whose server is down.
		// A model that its server does not list goes last. It may still work, since some servers load on demand.
		const config = loadConfig(repoRoot());
		const role = config.phases[flags.phase];
		if (!role) throw new Stop(`Unknown phase "${flags.phase}".`);
		const list = models(config, role).filter((m) => m.harness === "pi");
		const local = await localModels("pi", list.map((m) => m.model.split("/")[0]));
		const those = (test) => list.filter((m) => test(local.find((l) => l.model === m.model) ?? {})).map(({ model, effort, target }) => ({ model, effort, target }));
		const unlisted = those((l) => l.unlisted);
		return console.log(JSON.stringify({ role, models: [...those((l) => l.state !== "down" && !l.unlisted), ...unlisted], down: those((l) => l.state === "down"), unlisted: unlisted.map((m) => m.model) }));
	}
	const harness = flags.harness ?? loadConfig(repoRoot()).harness;
	if (!["pi", "opencode"].includes(harness)) throw new Stop("--harness must be pi or opencode.");
	if (flags.json) return console.log(JSON.stringify(text ? searchModels(harness, text) : await localModels(harness)));
	return listModels(harness, text);
}

const COMMANDS = {
	run() {
		if (!text) throw new Stop('Say what to build: tiny run "add CSV export"');
		const pauseAfter = flags["pause-after"];
		if (pauseAfter && !["plan", "spec"].includes(pauseAfter)) throw new Stop("--pause-after takes plan or spec.");
		if (flags.change && (pauseAfter === "plan" || flags.council)) throw new Stop("--change skips planning, so it cannot be used with --council or --pause-after plan.");
		return start("run", { council: !!flags.council, debrief: !!flags.debrief, change: flags.change, chain: !!flags.chain, pauseAfter });
	},
	council() {
		if (!text) throw new Stop('Give the council a task: tiny council "design the cache layer"');
		return start("council", { doc: !!flags.doc });
	},
	debrief() {
		const repo = repoRoot();
		const main = tryGit(repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD") ?? ["main", "master"].find((b) => tryGit(repo, "rev-parse", "--verify", "-q", b));
		if (!tryGit(repo, "rev-parse", "HEAD")) throw new Stop("A debrief compares with an earlier commit, and there is none here. Use the tiny-debrief skill instead.");
		const base = flags.base ? git(repo, "rev-parse", `${flags.base}^{commit}`) : (main && tryGit(repo, "merge-base", main, "HEAD")) || git(repo, "rev-parse", "HEAD");
		return start("debrief", { base });
	},
	resume() {
		const repo = repoRoot();
		const run = Run.open(repo, rest[0]);
		if (run.state.kind !== "run") throw new Stop(`Only "tiny run" can be resumed. Start the ${run.state.kind} again.`);
		if (run.state.status === "done") throw new Stop("That run already finished.");
		if (statusOf(run) === "running" && run.state.pid !== process.pid) throw new Stop("That run is still going.");
		if (flags.answer) run.save({ answer: flags.answer });
		if (flags.detach) return detach(repo, run.id, ["resume", run.id]);
		return work(run);
	},
	status() {
		const repo = repoRoot();
		if (!rest[0]) {
			const ids = Run.list(repo).slice(-10);
			if (!ids.length) console.log("No runs yet.");
			for (const id of ids) {
				const run = new Run(repo, id);
				console.log(`${id}  ${statusOf(run)}  ${run.state.kind}/${run.state.phase}  ${run.state.goal.slice(0, 60)}`);
			}
			return;
		}
		const run = Run.open(repo, rest[0]);
		const s = run.state;
		console.log(`${run.id}\nGoal: ${s.goal}\nStatus: ${statusOf(run)} in ${s.phase}`);
		if (s.reason) console.log(`Reason: ${s.reason}`);
		if (s.result) console.log(`Result: ${s.result}`);
		console.log(`Files: ${run.dir}\n\nLast events:`);
		for (const e of run.events.slice(-12)) console.log(`${e.at.slice(11, 19)} [${e.phase}] ${e.type}${e.message || e.error ? `: ${String(e.message ?? e.error).split("\n")[0].slice(0, 160)}` : ""}`);
	},
	stop() {
		const run = Run.open(repoRoot(), rest[0]);
		if (statusOf(run) !== "running") throw new Stop(`Run ${run.id} is not running.`);
		process.kill(run.state.pid, "SIGTERM");
		run.save({ status: "stopped", reason: "Stopped by the user." });
		console.log(`Stopped ${run.id}. Continue with: tiny resume ${run.id}`);
	},
	spec() {
		if (flags.init) initOpenspec();
		const result = flags.check ? checkSpec() : startSpec(text);
		if (flags.json) return console.log(JSON.stringify(result));
		console.log(result.status === "artifact" ? `${result.brief}\n\nWhen it is written: tiny spec --check` : result.message);
		if (["failed", "missing"].includes(result.status)) process.exitCode = 1;
	},
	async tdd() {
		const result = flags.check ? await checkTdd() : startTdd(text);
		if (flags.json) return console.log(JSON.stringify(result));
		console.log([result.message, result.brief && `${result.brief}\n\nWhen this stage is finished: tiny tdd --check`].filter(Boolean).join("\n\n"));
		if (["failed", "blocked"].includes(result.status)) process.exitCode = 1;
	},
	async task() {
		const result = flags.own ? ownTask(text) : flags.done === undefined ? nextTask(rest[0]) : await finishTask(flags.done, rest[0]);
		if (flags.json) return console.log(JSON.stringify(result));
		console.log(result.status === "task" ? `${result.brief}\n\nWhen it is finished: tiny task${flags.own ? "" : rest[0] ? ` ${rest[0]}` : ""} --done "${result.id}"` : result.message);
		if (["failed", "blocked", "choose"].includes(result.status)) process.exitCode = 1;
	},
	/** For the pi extension. Prints JSON. */
	step: async () => console.log(JSON.stringify(await step(...rest))),
	diff: () => console.log(changeDiff()),
	proposals: () => showProposals(Run.open(repoRoot(), rest[0])),
	approve() {
		if (rest.length < 2) throw new Stop("Usage: tiny approve <id> <numbers>");
		approve(Run.open(repoRoot(), rest[0]), rest.slice(1));
	},
	archive() {
		if (rest.length !== 1) throw new Stop("Usage: tiny archive <change>");
		archive(repoRoot(), rest[0], { force: !!flags.force });
	},
	async models() {
		await listOrPick();
		// A connection that a silent server never answered would keep this process open for some seconds more.
		process.stdout.write("", () => process.exit());
	},
	setup() {
		const file = flags.project ? path.join(repoRoot(), ".tiny", "config.json") : USER_CONFIG;
		const old = readJson(file, {});
		const show = () => {
			const c = loadConfig(flags.project ? repoRoot() : undefined);
			for (const list of Object.values(c.roles)) list.forEach((m, i) => console.log(`${i ? "  then " : `${m.name}: `}${m.model} via ${m.harness}, ${m.window} token window, ${c.context.action} at ${m.target}, ${m.effort ?? "default"} effort`));
			if (!Object.keys(c.roles).length) console.log("No models are set yet.");
			console.log(`spec: ${c.spec}\napproval: ${c.approval}\nship: ${c.ship}\ngit cli: ${typeof c.gitCli === "string" ? c.gitCli : c.gitCli.create}\ntest: ${c.test || "detected per project"}\nsetup command: ${c.setup || "none"}\ntelemetry: ${c.telemetry ? "on, kept on this computer" : "off"}`);
		};
		if (flags.json) {
			const c = loadConfig(flags.project ? repoRoot() : undefined);
			const values = { harness: c.harness, planner: c.roles.planner, workhorse: c.roles.workhorse, oracle: c.roles.oracle ?? [], target: c.context.target, action: c.context.action, spec: c.spec, approval: c.approval, ship: c.ship, gitCli: c.gitCli, telemetry: c.telemetry };
			for (const role of ["planner", "workhorse", "oracle"]) values[role] = values[role]?.map(({ model, window, effort }) => ({ model, window, effort }));
			return console.log(JSON.stringify({ file, exists: fs.existsSync(file), values }));
		}
		const { project, ...given } = flags;
		if (!Object.keys(given).length) {
			console.log(fs.existsSync(file) ? `Settings in ${file}` : `Nothing is saved in ${file} yet. Defaults:`);
			return show();
		}

		const tokens = (value, name) => {
			if (!(Number(value) > 0)) throw new Stop(`${name} must be a number of tokens.`);
			return Number(value);
		};
		const roles = { ...old.roles };
		for (const name of ["oracle", "planner", "workhorse"]) {
			const shared = flags[`${name}-window`] && tokens(flags[`${name}-window`], `--${name}-window`);
			const effort = flags[`${name}-effort`];
			const before = roles[name];
			if (flags[name]) {
				if (name === "oracle" && flags[name].join() === "none") {
					delete roles[name];
					continue;
				}
				const entries = flags[name].map((value) => {
					const [, model, extras] = new RegExp(`^(.+?)((?:@(?:\\d+|${EFFORTS.join("|")}))*)$`).exec(value) ?? [];
					const parts = (extras ?? "").split("@").filter(Boolean);
					const own = parts.find((p) => /^\d+$/.test(p));
					const level = parts.find((p) => EFFORTS.includes(p)) ?? effort;
					if (!/^[^/\s]+\/\S+$/.test(model ?? "")) throw new Stop(`"${value}" is not a model. Write it as provider/model.`);
					const window = own ? tokens(own, value) : shared;
					// Keep a model's other settings only when it is still the same model.
					const same = [before].flat().find((b) => b?.model === model);
					return { ...same, model, ...(window && { window }), ...(level && { effort: level }) };
				});
				roles[name] = entries.length > 1 ? entries : entries[0];
			} else if (shared || effort) {
				if (!before) throw new Stop(`Choose a model first, with --${name}.`);
				if (shared && Array.isArray(before)) throw new Stop(`${name} has several models. Give each its window: --${name} <model>@N`);
				const update = (m) => ({ ...(typeof m === "string" ? { model: m } : m), ...(shared && { window: shared }), ...(effort && { effort }) });
				roles[name] = Array.isArray(before) ? before.map(update) : update(before);
			}
		}
		const context = {
			...(flags.target && { target: flags.target === "default" ? null : flags.target.endsWith("%") ? flags.target : tokens(flags.target, "--target") }),
			...(flags["when-full"] && { action: flags["when-full"] }),
		};
		const next = merge(old, {
			...Object.fromEntries(["harness", "spec", "approval", "ship", "test"].filter((k) => flags[k] !== undefined).map((k) => [k, flags[k]])),
			...(flags["setup-command"] !== undefined && { setup: flags["setup-command"] }),
			...(Object.keys(context).length && { context: merge(old.context ?? {}, context) }),
		});
		next.roles = roles;
		if (flags["git-cli"] && flags["pr-command"]) throw new Stop("Use either --git-cli or --pr-command.");
		if (flags["pr-state-command"] && !flags["pr-command"]) throw new Stop("--pr-state-command needs --pr-command too.");
		if (flags.telemetry !== undefined) {
			if (!["on", "off"].includes(flags.telemetry)) throw new Stop("--telemetry must be on or off.");
			next.telemetry = flags.telemetry === "on";
		}
		if (flags["git-cli"]) next.gitCli = flags["git-cli"];
		if (flags["pr-command"]) next.gitCli = { create: flags["pr-command"], ...(flags["pr-state-command"] && { state: flags["pr-state-command"] }) };
		write(file, `${JSON.stringify(next, null, 2)}\n`);
		try {
			loadConfig(flags.project ? repoRoot() : undefined);
		} catch (error) {
			// Do not leave a config behind that stops every other command.
			write(file, `${JSON.stringify(old, null, 2)}\n`);
			throw new Stop(`${error.message}\nNothing was changed.`);
		}
		console.log(`Saved ${file}`);
		show();
		console.log("\nCheck that each window matches the context size your server really runs with. Then: tiny doctor");
	},
	async doctor() {
		const repo = tryGit(process.cwd(), "rev-parse", "--show-toplevel");
		const config = loadConfig(repoRoot());
		let bad = false;
		const say = (ok, line) => {
			if (!ok) bad = true;
			console.log(`${ok ? "ok  " : "FAIL"} ${line}`);
		};
		for (const name of new Set([...Object.values(config.phases), ...Object.values(config.panels).flat(), config.judge, ...(config.roles.oracle ? ["oracle"] : [])])) {
			let up = 0;
			let list = [];
			try {
				list = models(config, name);
			} catch (error) {
				say(false, error.message);
				continue;
			}
			for (const m of list) {
				const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tiny-doctor-"));
				const result = await runSession({ config: { ...config, timeoutMin: 5 }, role: m, cwd: dir, prompt: "Reply with the single word: ready", session: crypto.randomUUID(), sessionDir: dir });
				fs.rmSync(dir, { recursive: true, force: true });
				if (result.turns) up++;
				console.log(`     ${name}: ${m.model} via ${m.harness} ${result.turns ? `replied. Window ${m.window}, ${config.context.action} at ${m.target}` : `is unavailable: ${result.error || result.stop}`}`);
			}
			say(up > 0, `${name}: ${up} of ${list.length} model(s) available`);
		}
		if (repo) console.log(`     test suite: ${config.test || detectTest(repo) || "none found"}\n     setup command: ${config.setup || "none"}`);
		if (config.spec === "openspec") {
			try {
				say(true, `openspec ${execFileSync("openspec", ["--version"], { encoding: "utf8" }).trim()}`);
				if (repo) say(!!tryGit(repo, "ls-files", "openspec"), "openspec/ is committed in this repository");
			} catch {
				say(false, 'the openspec CLI is missing. Install it, or set "spec" to "tiny"');
			}
		}
		if (config.ship === "draft-pr") {
			if (!repo || !tryGit(repo, "remote", "get-url", "origin")) console.log("     pull requests: not checked, since there is no origin remote here");
			else {
				try {
					const cli = gitCli(config, repo);
					if (cli.custom) console.log("     pull requests: opened by your own command, which was not checked");
					else say(signedIn(cli), signedIn(cli) ? `${cli.name} is signed in, so draft pull requests will open` : `${cli.name} is missing or signed out. Fix that, or set "ship" to "branch"`);
				} catch (error) {
					say(false, error.message);
				}
			}
		}
		if (bad) process.exitCode = 1;
	},
	publish: () => console.log(publish(repoRoot(), rest, { all: flags.all, to: flags.to, force: flags.force })),
	"install-opencode"() {
		const target = path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"), "opencode");
		const links = [["opencode/commands/tiny.md", "commands/tiny.md"], ...fs.readdirSync(path.join(ROOT, "skills")).map((s) => [`skills/${s}`, `skills/${s}`])];
		for (const [from, to] of links) {
			const dest = path.join(target, to);
			if (fs.lstatSync(dest, { throwIfNoEntry: false })) {
				console.log(`Skipped ${dest}: it already exists`);
				continue;
			}
			fs.mkdirSync(path.dirname(dest), { recursive: true });
			fs.symlinkSync(path.join(ROOT, from), dest);
			console.log(`Linked ${dest}`);
		}
	},
};

try {
	if (flags.help || !command) console.log(HELP);
	else if (!COMMANDS[command]) throw new Stop(`Unknown command "${command}".\n\n${HELP}`);
	else await COMMANDS[command]();
} catch (error) {
	if (!(error instanceof Stop)) throw error;
	console.error(error.message);
	process.exitCode = 1;
}
