/**
 * What retro needs when it looks at one skill from a pi session.
 * This runs inside pi. Do not import util.mjs here: it ends the whole process on SIGINT.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SKILLS_FOLDER = path.resolve(import.meta.dirname, "..", "skills");
/** Not what the user means by "the last skill", unless they name it. */
const HELPERS = ["tiny-retro", "tiny-handoff", "tiny-setup"];
const MAX_PROPOSALS = 3;

const textOf = (content) => (typeof content === "string" ? content : (content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n"));
const flat = (text) => text.replace(/\s+/g, " ").trim();
export const frontmatter = (text) => /^---\n[\s\S]*?\n---\n+/.exec(text)?.[0] ?? "";
export const withoutFrontmatter = (text) => text.replace(/^---\n[\s\S]*?\n---\n+/, "");

/** The top of the repository, or the folder itself outside one. */
export function projectRoot(cwd) {
	for (let dir = cwd; ; dir = path.dirname(dir)) {
		if (fs.existsSync(path.join(dir, ".git"))) return dir;
		if (dir === path.dirname(dir)) return cwd;
	}
}

/** Where a project may have published skills, in the order they are looked for. pi reads the first two, in this order. */
export const PUBLISHED_IN = [".pi/skills", ".agents/skills", ".claude/skills", ".opencode/skills"];

/** One person's edit of a skill in this project, which is not committed. "tiny-spec/openspec" is spec/openspec.md. */
export const projectOverride = (root, name) => (name.startsWith("tiny-") ? path.join(root, ".tiny", "skills", `${name.slice(5)}.md`) : undefined);

/**
 * Where this project keeps its own version of a Tiny skill: an edit in .tiny/, or else a published copy. If there is neither, where an edit would go.
 * Published copies come with the repository, so they do not count in a project that the user does not trust in pi. The extension sets TINY_UNTRUSTED, and every tiny command that pi starts inherits it.
 */
export function projectCopy(root, name) {
	const override = projectOverride(root, name);
	if (!override || fs.existsSync(override) || process.env.TINY_UNTRUSTED) return override;
	const file = name.includes("/") ? `${name}.md` : `${name}/SKILL.md`;
	return PUBLISHED_IN.map((dir) => path.join(root, dir, file)).find((f) => fs.existsSync(f)) ?? override;
}

/** Every use of a skill in a session, oldest first: { name, file, index }. */
function uses(entries, cwd) {
	const root = projectRoot(cwd);
	return entries.flatMap(({ message }, index) => {
		if (message?.role === "user") {
			const text = textOf(message.content);
			const [, name, file] = /^<skill name="([^"]+)" location="([^"]+)">/.exec(text) ?? [];
			if (name) return [{ name, file, index }];
			if (text.startsWith("# Write one OpenSpec artifact")) {
				const copy = projectCopy(root, "tiny-spec/openspec");
				return [{ name: "tiny-spec/openspec", file: fs.existsSync(copy) ? copy : path.join(SKILLS_FOLDER, "tiny-spec", "openspec.md"), index }];
			}
		}
		// A skill the model picked itself shows as a read of its file.
		if (message?.role === "assistant" && Array.isArray(message.content)) {
			return message.content.filter((c) => c.type === "toolCall" && c.name === "read" && /\/SKILL\.md$/.test(c.arguments?.path ?? "")).map((c) => {
				const file = path.resolve(cwd, c.arguments.path.replace(/^~(?=\/)/, os.homedir()));
				return { name: path.basename(path.dirname(file)), file, index };
			});
		}
		return [];
	}).filter((u) => fs.existsSync(u.file));
}

/** The skills used in a chain of sessions, the last used first: { name, file }. `wanted` narrows it to one, with or without "tiny-". */
export function usedSkills(sessions, cwd, wanted) {
	const found = new Map();
	for (const entries of sessions.toReversed()) {
		for (const { name, file } of uses(entries, cwd).toReversed()) {
			if (wanted ? [name, name.replace(/^tiny-/, "")].includes(wanted) : !HELPERS.includes(name)) if (!found.has(name)) found.set(name, { name, file });
		}
	}
	return [...found.values()];
}

/** Sessions that a handoff or /new linked together, oldest first, ending with the one in `file`. */
export function chain(file, max = 8) {
	const files = [];
	for (let at = file; at && files.length < max && !files.includes(at); at = readSession(at)[0]?.parentSession) {
		if (!fs.existsSync(at)) break;
		files.push(at);
	}
	return files.reverse();
}

export function readSession(file) {
	try {
		return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
	} catch {
		return [];
	}
}

/** Session files in a folder, newest first. */
export function sessionsIn(dir, except) {
	try {
		return fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(dir, f)).filter((f) => f !== except)
			.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
	} catch {
		return [];
	}
}

/** A session as text. `max` cuts long items, for a prompt. */
export function transcript(entries, max = Infinity) {
	const cut = (text) => (text.length > max ? `${text.slice(0, max / 2)} [...] ${text.slice(-max / 2)}` : text);
	return entries.flatMap(({ message }) => {
		if (!message) return [];
		const text = textOf(message.content).replace(/^<skill [\s\S]*?\n<\/skill>/, "(the skill's text)");
		if (message.role === "user") return [`USER: ${cut(text)}`];
		if (message.role === "toolResult") return [`RESULT: ${cut(text)}`];
		if (message.role !== "assistant") return [];
		const calls = Array.isArray(message.content) ? message.content.filter((c) => c.type === "toolCall") : [];
		return [text && `MODEL: ${cut(text)}`, ...calls.map((c) => `CALL ${c.name}: ${cut(Object.values(c.arguments ?? {}).map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(" "))}`)].filter(Boolean);
	}).join("\n");
}

/** Text that fits in `room` characters, keeping its start and its end. */
export const fit = (text, room) => (text.length > room ? `${text.slice(0, room / 2)}\n[cut]\n${text.slice(-room / 2)}` : text);

/**
 * Reads retro.json. Returns { data }, with the `file` of each proposal, or its `problem` if it does not hold up, or { error }.
 * `fileOf` gives a skill's file by name. `happened` is everything that may be quoted.
 */
export function readProposals(file, fileOf, happened) {
	let data;
	try {
		data = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (error) {
		return { error: error.code === "ENOENT" ? ".tiny/retro.json was not written." : `.tiny/retro.json is not valid JSON: ${error.message}` };
	}
	if (!Array.isArray(data?.proposals)) return { error: `"proposals" must be a list. It can be empty.` };
	if (data.proposals.length > MAX_PROPOSALS) return { error: `At most ${MAX_PROPOSALS} proposals. Keep the most useful ones.` };
	const said = flat(happened);
	data.proposals = data.proposals.map((p) => {
		const name = /^skill:(\S+)$/.exec(p?.target ?? "")?.[1];
		const to = name && fileOf(name);
		if (!to) return { ...p, problem: `"${p?.target}" is not a skill that can be changed. Write "skill:" and the name of one you were given.` };
		return { ...p, name, file: to, problem: problemWith(p, fs.readFileSync(to, "utf8"), said) };
	});
	return { data };
}

function problemWith(p, skillText, said) {
	if (typeof p.text !== "string" || (!p.find && !p.text.trim())) return `"text" is missing.`;
	const count = p.find ? skillText.split(p.find).length - 1 : 1;
	if (count !== 1) return `"find" must occur exactly once in the skill. It occurs ${count} times.`;
	const quotes = [p.evidence].flat().filter((q) => typeof q === "string");
	if (!quotes.length) return `"evidence" needs a quote from the session.`;
	const invented = quotes.find((q) => flat(q).length < 12 || !said.includes(flat(q)));
	if (invented !== undefined) return `This evidence is not an exact quote of at least 12 characters from the session: "${invented.slice(0, 120)}"`;
}

export const edit = (text, p) => (p.find ? text.replace(p.find, () => p.text) : `${text.trimEnd()}\n${p.text.trim()}\n`);

/** Copy a skill's whole folder to the user's own skills, which pi prefers over a package's. Returns the copy's file. */
export function ownSkill(file, agentDir) {
	const to = path.join(agentDir, "skills", path.basename(path.dirname(file)));
	if (!fs.existsSync(to)) fs.cpSync(path.dirname(file), to, { recursive: true, dereference: true });
	return path.join(to, path.basename(file));
}

/** True for a file that the next `pi update` would overwrite. */
export function isManaged(file) {
	const real = fs.realpathSync(file);
	const agent = process.env.PI_CODING_AGENT_DIR;
	return /\/node_modules\/|\/\.pi\/(agent\/)?git\/|\/plugins\/cache\//.test(real) || (!!agent && fs.existsSync(agent) && real.startsWith(path.join(fs.realpathSync(agent), "git") + path.sep));
}
