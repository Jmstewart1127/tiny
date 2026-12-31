import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkGitCli } from "./forge.mjs";
import { MIN_TARGET, targetError, targetTokens } from "./target.mjs";
import { readJson, Stop } from "./util.mjs";

export const USER_CONFIG = process.env.TINY_CONFIG ?? path.join(os.homedir(), ".config", "tiny", "config.json");

export const DEFAULTS = {
	harness: "pi",
	// Each role is one model, or a list tried in order until one answers.
	// A model is "provider/id" or { model, window, target?, effort?, harness? }.
	// `effort` is how hard the model thinks. Unset leaves it to the harness.
	// `window` is the context size the server really runs with. `target` overrides context.target.
	// Roles used by default: planner, workhorse, and optionally oracle, which takes over when a step keeps failing.
	roles: {},
	phases: {
		plan: "planner",
		spec: "planner",
		implement: "workhorse",
		review: "planner",
		ship: "workhorse",
		retro: "planner",
	},
	panels: { council: ["planner", "workhorse"], debrief: ["planner", "workhorse"] },
	judge: "planner",
	// "tiny": temporary files in .tiny/. "openspec": a change in openspec/changes/, committed with the code.
	spec: "tiny",
	// target: how full a session may get before its context is refreshed: "70%" of the window, or a number of tokens.
	// null means 85%.
	// action: "handoff" continues in a fresh session, "compact" uses the harness's own compaction.
	context: { target: null, action: "handoff", maxRefreshes: 4 },
	retries: 2,
	oracleAttempts: 2,
	reviewRounds: 2,
	timeoutMin: 60,
	setup: "",
	test: "",
	// How /tiny runs in the open session. "agent": to the end, with a reviewer for the plan and the spec.
	// "manual": it asks the user after the plan and the spec, about the branch, and before a push.
	approval: "agent",
	ship: "draft-pr",
	// Opens pull requests: "auto" (by the origin remote), "gh", "glab", or { create, state? } with your own commands.
	gitCli: "auto",
	// Keep a copy of each pi session that ran a Tiny skill, with its checks and retries, in ~/.tiny/telemetry. For retro.
	telemetry: false,
	// Lean by default: other extensions, skills and MCP tools use up a small context window.
	pi: { args: ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-mcp"] },
	opencode: { args: [] },
};

const isObject = (value) => value && typeof value === "object" && !Array.isArray(value);
export function merge(base, over) {
	const out = { ...base };
	for (const [key, value] of Object.entries(over ?? {})) {
		out[key] = isObject(value) && isObject(base[key]) ? merge(base[key], value) : value;
	}
	return out;
}

export function loadConfig(repo) {
	let config = merge(DEFAULTS, readJson(USER_CONFIG, {}));
	if (repo) {
		const project = readJson(path.join(repo, ".tiny", "config.json"), {});
		// Another model for a role must not inherit the window and effort of the first.
		const names = Object.entries(project.roles ?? {}).filter(([, role]) => !isObject(role) || role.model).map(([name]) => name);
		const roles = Object.fromEntries(Object.entries(config.roles).filter(([name]) => !names.includes(name)));
		config = merge({ ...config, roles }, project);
	}
	const { target, action } = config.context;
	if (!["handoff", "compact"].includes(action)) throw new Stop(`"context.action" must be "handoff" or "compact".`);
	if (targetError(target)) throw new Stop(`"context.target" ${targetError(target)}.`);
	config.roles = Object.fromEntries(Object.entries(config.roles).map(([name, value]) => [name, roleModels(config, name, value)]));
	if (!["draft-pr", "branch"].includes(config.ship)) throw new Stop(`"ship" must be "draft-pr" or "branch".`);
	if (!["manual", "agent"].includes(config.approval)) throw new Stop(`"approval" must be "manual" or "agent".`);
	checkGitCli(config.gitCli);
	if (typeof config.telemetry !== "boolean") throw new Stop(`"telemetry" must be true or false.`);
	if (!["tiny", "openspec"].includes(config.spec)) throw new Stop(`"spec" must be "tiny" or "openspec".`);
	return config;
}

export const EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** A role's models in the order to try them, with every setting filled in. */
function roleModels(config, name, value) {
	const entries = (Array.isArray(value) ? value : [value])
		.map((entry) => (typeof entry === "string" ? { model: entry } : (entry ?? {})))
		// { model: ["a", "b"], window: N } shares its settings between the models.
		.flatMap((entry) => (Array.isArray(entry.model) ? entry.model.map((model) => ({ ...entry, model })) : [entry]));
	if (!entries.length) throw new Stop(`Role "${name}" has no model.`);
	return entries.map((entry) => {
		const full = { name, window: 65536, harness: config.harness, ...entry };
		const label = `Role "${name}"${full.model ? ` (${full.model})` : ""}`;
		if (typeof full.model !== "string" || !full.model) throw new Stop(`${label} has no model.`);
		if (!["pi", "opencode"].includes(full.harness)) throw new Stop(`${label}: unknown harness "${full.harness}".`);
		if (!(full.window > 0)) throw new Stop(`${label}: window must be a positive number of tokens.`);
		// opencode lets each model name its own levels, so only pi's can be checked.
		if (full.effort !== undefined && (full.harness === "pi" ? !EFFORTS.includes(full.effort) : typeof full.effort !== "string" || !full.effort)) {
			throw new Stop(`${label}: effort must be one of ${EFFORTS.join(", ")}.`);
		}
		if (entry.target !== undefined && !(entry.target >= MIN_TARGET && entry.target < full.window)) {
			throw new Stop(`${label}: target must be at least ${MIN_TARGET} tokens and below its window of ${full.window}.`);
		}
		// The shared target may be too big for one model's window. Keep room there for the refresh itself.
		full.target ??= targetTokens(config.context.target, full.window);
		return full;
	});
}

export function models(config, name) {
	if (config.roles[name]) return config.roles[name];
	throw new Stop(`No model is set for the "${name}" role. Run: tiny setup --planner <provider/model> --workhorse <provider/model>`);
}

export function detectTest(dir) {
	const has = (file) => fs.existsSync(path.join(dir, file));
	if (has("package.json")) {
		const script = readJson(path.join(dir, "package.json")).scripts?.test;
		if (script && !script.includes("no test specified")) {
			if (has("bun.lock") || has("bun.lockb")) return "bun run test";
			return has("pnpm-lock.yaml") ? "pnpm test" : has("yarn.lock") ? "yarn test" : "npm test";
		}
	}
	if (has("artisan")) return "php artisan test";
	if (has("go.mod")) return "go test ./...";
	if (has("Cargo.toml")) return "cargo test";
	if (has("pytest.ini") || has("pyproject.toml")) return "python3 -m pytest";
	return "";
}
