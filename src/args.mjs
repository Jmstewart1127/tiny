/** What the user means by the text after /tiny. This runs inside pi, so it imports nothing. */

/** Split like a shell does, so a quoted answer or command stays whole. An apostrophe inside a word is only a letter. */
export function words(text) {
	return [...text.matchAll(/(?:[^\s"']+|"((?:[^"\\]|\\.)*)"|(?<![^\s=])'([^']*)'|["'])+/g)].map(([word]) =>
		word.replace(/"((?:[^"\\]|\\.)*)"/g, (_, s) => s.replace(/\\(["\\])/g, "$1")).replace(/(^|=)'([^']*)'$/, "$1$2"));
}

const RUN_ID = /^\d{6,}(-[\w-]*)?$/;
const SKILL = /^(tiny|(tiny-)?(archive|council|critique|debrief|handoff|implement|plan|retro|review|setup|ship|spec|tdd))$/;
/** Commands of `tiny`, and what their arguments look like. Anything else that starts with these words is a goal. */
const COMMANDS = {
	status: (a) => !a.length || (a.length === 1 && RUN_ID.test(a[0])),
	stop: (a) => !a.length || (a.length === 1 && RUN_ID.test(a[0])),
	resume: (a) => !a.length || RUN_ID.test(a[0]) || a[0].startsWith("--"),
	proposals: (a) => !a.length || (a.length === 1 && RUN_ID.test(a[0])),
	approve: (a) => a.length > 1 && RUN_ID.test(a[0]) && a.slice(1).every((n) => /^\d+,?$/.test(n)),
	archive: (a) => a.length === 1 || (a.length === 2 && a.includes("--force")),
	doctor: (a) => !a.length,
	models: (a) => a.length < 2,
	diff: (a) => !a.length,
	setup: (a) => !a.length || a[0].startsWith("--"),
	publish: (a) => a.every((w, i) => w.startsWith("--") || a[i - 1] === "--to" || SKILL.test(w)),
};
/** Options of `tiny run` that only a background run has. */
const BACKGROUND_ONLY = ["--chain", "--council", "--debrief", "--pause-after"];

/**
 * { kind: "resume" }                 nothing was typed
 * { kind: "flow", goal, change }     work in this session
 * { kind: "background", args }       arguments for a detached run
 * { kind: "command", args }
 * { kind: "tdd", bug }
 * { kind: "error", message }
 */
export function parseTiny(input) {
	const text = input.trim();
	if (!text) return { kind: "resume" };
	const [first, ...rest] = words(text);
	if (COMMANDS[first]?.(rest)) return { kind: "command", args: [first, ...rest] };
	if (first === "tdd") return { kind: "tdd", bug: text.slice(3).trim() };
	const quoted = /^\w+\s+["']/.test(text);
	if ((first === "debrief" && (!rest.length || quoted || rest[0].startsWith("--"))) || (first === "council" && (quoted || rest[0]?.startsWith("--")))) return { kind: "background", args: [first, ...rest] };
	if (first === "run" && (quoted || rest[0]?.startsWith("--"))) return { kind: "background", args: ["run", ...rest] };

	if (!first.startsWith("--")) return { kind: "flow", goal: unquote(text) };
	// Options come first. The goal is the rest, exactly as typed.
	const options = [];
	let goal = text;
	let change;
	for (let m; (m = /^--([\w-]+)(?:=(\S+))?\s*/.exec(goal)); ) {
		goal = goal.slice(m[0].length);
		const takesValue = ["change", "pause-after"].includes(m[1]);
		let value = m[2];
		if (takesValue && value === undefined) {
			value = /^\S+/.exec(goal)?.[0];
			goal = goal.slice(value?.length ?? 0).trimStart();
		}
		if (!["background", "change", ...BACKGROUND_ONLY.map((o) => o.slice(2))].includes(m[1])) return { kind: "error", message: `/tiny has no option --${m[1]}.` };
		if (takesValue && !value) return { kind: "error", message: `--${m[1]} needs a value.` };
		if (m[1] === "change") change = value;
		if (m[1] !== "background") options.push(`--${m[1]}${takesValue ? `=${value}` : ""}`);
		else options.unshift("--background");
	}
	goal = unquote(goal);
	if (!goal && !change) return { kind: "error", message: "Say what to build, for example: /tiny add CSV export to the reports page" };
	if (options[0] === "--background") return { kind: "background", args: ["run", ...options.slice(1), ...(goal ? ["--", goal] : [])] };
	const needs = options.filter((o) => BACKGROUND_ONLY.includes(o.split("=")[0]));
	if (needs.length) return { kind: "error", message: `${needs.join(" and ")} only works in a background run: /tiny --background ${options.join(" ").replaceAll("=", " ")} ${goal}`.trim() };
	return { kind: "flow", goal: goal || `Implement the OpenSpec change ${change}`, change };
}

const unquote = (text) => /^(["'])([\s\S]*)\1$/.exec(text)?.[2] ?? text;
