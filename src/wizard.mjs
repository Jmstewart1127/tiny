/**
 * The setup wizard. Its only inputs are dialogs and the tiny command, so it runs inside pi.
 * Do not import other Tiny modules here: util.mjs ends the whole process on SIGINT.
 *
 * ui:   { select(title, options), input(title, placeholder), status(text) }. Both dialogs give undefined on Esc.
 * tiny: (...args) => Promise<string>, which rejects with the command's message.
 * Resolves with the saved settings as text, or undefined when the user cancels.
 */
const EFFORTS = {
	off: "no thinking, fastest", minimal: "", low: "", medium: "", high: "", xhigh: "", max: "slowest, uses the most context",
};
const ROLES = {
	planner: "plans, writes specs and reviews. Pick your strongest local model",
	workhorse: "writes the code. A faster model works well",
	oracle: "takes over when a step keeps failing",
};
const SUGGESTED = { planner: "high", workhorse: "low", oracle: "high" };
const BACK = Symbol("back");

const k = (tokens) => (tokens % 1024 ? `${Math.round(tokens / 1000)}k` : `${tokens / 1024}K`);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const size = (id) => Number(/(\d+(?:\.\d+)?)B\b/i.exec(id)?.[1] ?? 0);
const describe = (m) => `${m.model} (${[`${k(m.window)} window`, m.effort && `${m.effort} effort`].filter(Boolean).join(", ")})`;
const describeAll = (list) => (list?.length ? list.map(describe).join(", then ") : "none");

export async function wizard(ui, tiny) {
	/** Options are [label, value]. The current value is marked and comes first, where the cursor starts. */
	const choose = async (title, options, current) => {
		const rows = options.map(([label, value]) => ({ label, value, now: current !== undefined && same(value, current) }));
		rows.sort((a, b) => b.now - a.now);
		const labels = rows.map((r) => (r.now ? `${r.label}  [current]` : r.label));
		const picked = labels.indexOf(await ui.select(title, labels));
		return picked < 0 ? BACK : rows[picked].value;
	};
	const askTokens = async (title, min) => {
		for (let note = ""; ; note = `\nEnter a whole number of at least ${min}.`) {
			const text = await ui.input(title + note, "for example 65536");
			if (text === undefined) return BACK;
			const value = Number(text.replaceAll(/[,_\s]/g, ""));
			if (Number.isInteger(value) && value >= min) return value;
		}
	};

	ui.status("reading your settings");
	const [all, project] = await Promise.all([
		tiny("setup", "--json").then(JSON.parse),
		// Outside a repository there is only one scope.
		tiny("setup", "--json", "--project").then(JSON.parse, () => undefined),
	]);
	const settings = { all, project };
	let scope = settings.project?.exists ? "project" : "all";
	const edits = {};
	const now = () => ({ ...settings[scope].values, ...edits });
	const { harness } = now();
	// A server that is down takes seconds to give up on, and only choosing a model needs the answer.
	const servers = tiny("models", "--json", "--harness", harness).then(JSON.parse);
	servers.catch(() => {});
	ui.status();
	const up = (m) => m.state === "up" && !m.unlisted;
	const state = (m) => (m.state === "up" && m.unlisted ? "server is up, but does not list this model" : m.state);

	async function pickModel(title, role, taken) {
		ui.status("checking your model servers");
		const local = await servers.finally(() => ui.status());
		const current = now()[role]?.[0]?.model;
		const found = local.filter((m) => !taken.includes(m.model));
		// Stable sort: servers that are up first, then the largest for the planner.
		found.sort((a, b) => up(b) - up(a) || (role === "planner" ? size(b.model) - size(a.model) : 0));
		const options = found.map((m) => [`${m.model}  (${[state(m), m.window && `${k(m.window)} window`].filter(Boolean).join(", ")})`, m.model]);
		if (current && !taken.includes(current) && !found.some((m) => m.model === current)) options.unshift([current, current]);
		options.push(["Search all models, hosted ones too...", "search"]);
		if (role === "oracle" && !taken.length) options.push(["No oracle", "none"]);
		const choice = await choose(title, options, taken.length ? undefined : current);
		if (choice !== "search") return choice === BACK || choice === "none" ? choice : (local.find((m) => m.model === choice) ?? { model: choice });

		for (let note = ""; ; ) {
			const text = (await ui.input(`Search ${harness}'s models${note}`, "for example opus"))?.trim();
			if (!text) return BACK;
			ui.status(`searching for "${text}"`);
			const hits = JSON.parse(await tiny("models", "--json", "--harness", harness, "--", text)).filter((m) => !taken.includes(m.model));
			ui.status();
			if (hits.length) {
				const model = await choose("Which one? A hosted model's provider will see your code.", hits.map((m) => [m.model, m.model]));
				return model === BACK ? BACK : (local.find((m) => m.model === model) ?? hits.find((m) => m.model === model));
			}
			note = `\nNothing matches "${text}". Models that another pi extension adds do not work in Tiny.`;
		}
	}

	/** The window and effort of one model. */
	async function pickLimits(found, role) {
		const before = now()[role]?.find((m) => m.model === found.model);
		let window = found.window;
		// What the server reports will do for a new model. Coming back to one is how to change it.
		if (!window || before) {
			const sizes = [...new Set([before?.window, found.window, 32768, 65536, 131072].filter((n) => n && (n === before?.window || !(n > found.max))))];
			const limit = found.max ? ` ${harness}'s own limit for it is ${found.max}.` : "";
			window = await choose(
				`Context window for ${found.model}\nThe size its server was started with, such as -c in llama.cpp. Not the model's maximum. A smaller number makes Tiny hand off sooner.${limit}`,
				[...sizes.map((n) => [`${n}${n === found.window ? "  (the most it can use now)" : ""}`, n]), ["Another size...", "other"]],
				before?.window,
			);
			if (window === "other") window = await askTokens(`Context window for ${found.model}, in tokens`, 8000);
			if (window === BACK) return BACK;
		}
		// Without "reasoning": true on the model, the harness silently ignores its effort.
		let effort = before?.effort;
		if (found.reasoning !== false) {
			const levels = Object.entries(EFFORTS).map(([name, note]) => [note ? `${name}  (${note})` : name, name]);
			// With nothing set yet, the cursor starts on the suggestion.
			if (!effort) levels.unshift([`${SUGGESTED[role]}  (suggested)`, SUGGESTED[role]], ...levels.splice(0).filter(([, name]) => name !== SUGGESTED[role]), [`Leave it to ${harness}`, "default"]);
			effort = await choose(`How hard should ${found.model} think as the ${role}?`, levels, effort);
			if (effort === BACK) return BACK;
			if (effort === "default") effort = undefined;
		}
		return { model: found.model, window, ...(effort && { effort }) };
	}

	async function pickRole(role, step = "") {
		const first = await pickModel(`${step}${role[0].toUpperCase()}${role.slice(1)}: ${ROLES[role]}`, role, []);
		if (first === "none") return [];
		const main = first === BACK ? BACK : await pickLimits(first, role);
		if (main === BACK) return BACK;
		// The first pass stays short. Fallbacks can be added from the summary.
		if (step) return [main];
		// Changing the main model leaves its fallbacks alone.
		let list = [main, ...(now()[role] ?? []).slice(1).filter((m) => m.model !== main.model)];
		for (;;) {
			const fallbacks = list.slice(1);
			const choice = await choose(`${role}: ${describeAll(list)}`, [
				["Done", "done"],
				["Add a fallback...", "add"],
				...fallbacks.map((m) => [`Change ${m.model}...`, m]),
				...(fallbacks.length ? [["Remove all fallbacks", "remove"]] : []),
			]);
			if (choice === BACK || choice === "done") return list;
			if (choice === "remove") list = [main];
			else if (choice === "add") {
				const found = await pickModel(`Fallback for the ${role}, used when ${list.at(-1).model} does not answer`, role, list.map((m) => m.model));
				const added = found === BACK ? BACK : await pickLimits(found, role);
				if (added !== BACK) list.push(added);
			} else {
				const found = (await servers).find((m) => m.model === choice.model) ?? { model: choice.model };
				const changed = await pickLimits(found, role);
				if (changed !== BACK) list = list.map((m) => (m === choice ? changed : m));
			}
		}
	}

	const pickShip = (step = "") => choose(`${step}Shipping: what happens when a change is ready?`, [
		["branch  (keep it on a local branch, good for a first try)", "branch"],
		["draft-pr  (push it and open a draft pull request, without asking)", "draft-pr"],
	], settings[scope].exists ? now().ship : undefined);

	const pickGitCli = async () => {
		const choice = await choose("Git CLI: what opens pull requests?", [
			["auto  (gh for GitHub, glab for GitLab, by the origin remote)", "auto"],
			["gh  (always)", "gh"],
			["glab  (always)", "glab"],
			["Another command...", "custom"],
		], typeof now().gitCli === "string" ? now().gitCli : "custom");
		if (choice !== "custom") return choice;
		const create = (await ui.input("Command that opens a pull request and prints its address\nIt can use $TINY_TITLE, $TINY_BODY_FILE, $TINY_BRANCH and $TINY_BASE.", now().gitCli.create ?? ""))?.trim();
		return create ? { create } : BACK;
	};

	const pickTarget = async () => {
		const { target } = now();
		const shares = [...new Set([typeof target === "string" ? target : "85%", "85%", "75%", "60%", "50%"])];
		const choice = await choose("Context target: how full may a session get before a handoff?\nLower keeps smaller models sharper. Higher means fewer handoffs.", [
			...shares.map((s) => [`${s} of the window${s === "85%" ? "  (default)" : ""}`, s === "85%" ? null : s]),
			["Another percentage...", "percent"],
			["A number of tokens...", "tokens"],
		], target === "85%" ? null : typeof target === "number" ? "tokens" : target);
		if (choice === "tokens") return askTokens("Refresh a session at this many tokens", 4000);
		if (choice !== "percent") return choice;
		for (let note = ""; ; note = "\nEnter a whole number from 10 to 90.") {
			const text = await ui.input(`Refresh a session at this percentage of its window${note}`, "for example 70");
			if (text === undefined) return BACK;
			const share = Number(text.replace(/%\s*$/, "").trim());
			if (Number.isInteger(share) && share >= 10 && share <= 90) return `${share}%`;
		}
	};

	const ROWS = {
		planner: ["Planner", () => describeAll(now().planner), pickRole],
		workhorse: ["Workhorse", () => describeAll(now().workhorse), pickRole],
		oracle: ["Oracle", () => describeAll(now().oracle), pickRole],
		target: ["Context target", () => (typeof now().target === "number" ? `${now().target} tokens` : `${now().target ?? "85%"} of each window`), pickTarget],
		action: ["At the target", () => now().action, () => choose("When a session reaches its target", [["handoff  (continue in a fresh session, best for smaller models)", "handoff"], ["compact  (shrink the same session)", "compact"]], now().action)],
		spec: ["Specs", () => now().spec, () => choose("Where do specs live?", [["tiny  (temporary files)", "tiny"], ["openspec  (kept in the repository, needs the openspec command)", "openspec"]], now().spec)],
		approval: ["Approval", () => now().approval, () => choose("Who approves the work while /tiny runs in the session?", [["agent  (goes on until it is done. A reviewer checks the plan and the spec)", "agent"], ["manual  (asks you after the plan and the spec, about the branch, and before a push)", "manual"]], now().approval)],
		ship: ["Shipping", () => now().ship, () => pickShip()],
		telemetry: ["Telemetry", () => (now().telemetry ? "on" : "off"), () => choose("Telemetry: keep a copy of each session that runs a Tiny skill, for /skill:tiny-retro history?\nThe copies hold the whole conversation, code included. They stay on this computer, in ~/.tiny/telemetry.", [["off", false], ["on", true]], now().telemetry)],
		gitCli: ["Git CLI", () => now().gitCli.create ?? now().gitCli, pickGitCli],
	};

	// First time: only what has no safe default. Everything else is on the summary.
	const missing = ["planner", "workhorse"].filter((role) => !now()[role]?.length);
	const steps = missing.length + (missing.length && !settings[scope].exists ? 1 : 0);
	for (const [i, role] of missing.entries()) {
		const picked = await pickRole(role, `Step ${i + 1} of ${steps}. `);
		if (picked === BACK) return undefined;
		edits[role] = picked;
	}
	if (steps > missing.length) {
		const picked = await pickShip(`Step ${steps} of ${steps}. `);
		if (picked === BACK) return undefined;
		edits.ship = picked;
	}

	for (let problem = ""; ; ) {
		const changed = Object.keys(edits).filter((key) => !same(edits[key], settings[scope].values[key]));
		const rows = Object.entries(ROWS)
			.filter(([key]) => key !== "gitCli" || now().ship === "draft-pr")
			.map(([key, [label, value]]) => [`${changed.includes(key) ? "* " : ""}${label}: ${value()}`, key]);
		if (settings.project) rows.push([`Applies to: ${scope === "all" ? "all projects" : "only this project"}`, "scope"]);
		rows.unshift(changed.length ? ["Save", "save"] : ["Close, nothing to save", "close"]);
		const key = await choose(`Tiny setup. Save, or pick a line to change it.${problem && `\n${problem}`}`, rows);
		problem = "";
		if (key === BACK || key === "close") return undefined;
		if (key === "scope") {
			scope = scope === "all" ? "project" : "all";
			for (const role of ["planner", "workhorse"]) if (!now()[role]?.length) edits[role] = settings[scope === "all" ? "project" : "all"].values[role];
			continue;
		}
		if (key !== "save") {
			const picked = await ROWS[key][2](key in ROLES ? key : undefined);
			if (picked !== BACK) edits[key] = picked;
			continue;
		}
		try {
			return await tiny("setup", ...(scope === "project" ? ["--project"] : []), ...toArgs(Object.fromEntries(changed.map((c) => [c, edits[c]]))));
		} catch (error) {
			problem = error.message;
		}
	}
}

/** The options of `tiny setup` that save these values. */
export function toArgs(values) {
	const args = [];
	for (const role of Object.keys(ROLES)) {
		if (!values[role]) continue;
		if (!values[role].length) args.push(`--${role}=none`);
		for (const m of values[role]) args.push(`--${role}=${m.model}@${m.window}${m.effort ? `@${m.effort}` : ""}`);
	}
	if (values.target !== undefined) args.push(`--target=${values.target ?? "default"}`);
	if (values.action) args.push(`--when-full=${values.action}`);
	if (values.spec) args.push(`--spec=${values.spec}`);
	if (values.approval) args.push(`--approval=${values.approval}`);
	if (values.ship) args.push(`--ship=${values.ship}`);
	if (values.telemetry !== undefined) args.push(`--telemetry=${values.telemetry ? "on" : "off"}`);
	if (values.gitCli) args.push(values.gitCli.create ? `--pr-command=${values.gitCli.create}` : `--git-cli=${values.gitCli}`);
	return args;
}
