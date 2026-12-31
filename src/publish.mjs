/** Copies Tiny's skills into a project's own skills folder, where its people can change them and commit them. */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { frontmatter, projectOverride, PUBLISHED_IN, SKILLS_FOLDER, withoutFrontmatter } from "./skill-retro.mjs";
import { read, readJson, Stop, write } from "./util.mjs";

/** Beside each published skill: the hash of every file as it was published, to tell the project's edits from old text of Tiny's. */
const RECORD = ".published.json";
const DEFAULT = PUBLISHED_IN.find((d) => d.startsWith(".agents"));
/** Git may check files out with other line endings. */
const hash = (text) => crypto.createHash("sha1").update(text.replaceAll("\r\n", "\n")).digest("hex");
const filesIn = (dir) => fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile()).sort();
const isThere = (file) => !!fs.lstatSync(file, { throwIfNoEntry: false });

export const SKILLS = fs.readdirSync(SKILLS_FOLDER).filter((s) => fs.existsSync(path.join(SKILLS_FOLDER, s, "SKILL.md"))).sort();

function fullName(name) {
	const found = [name, `tiny-${name}`].find((n) => SKILLS.includes(n));
	if (!found) throw new Stop(`Tiny has no skill "${name}". It has: ${SKILLS.join(", ")}`);
	return found;
}

/** ".claude" and ".claude/skills" both mean .claude/skills. */
function folder(to) {
	const found = PUBLISHED_IN.find((d) => [d, path.dirname(d)].includes(path.normalize(to).replace(/\/$/, "")));
	if (!found) throw new Stop(`--to must be one of: ${PUBLISHED_IN.map((d) => path.dirname(d)).join(", ")}`);
	return found;
}

/** Each file of a skill, compared with the copy in `dir`: new, same, old (Tiny changed it), edited (by the project), or both. */
function compare(name, dir) {
	const recorded = readJson(path.join(dir, RECORD), {});
	return filesIn(path.join(SKILLS_FOLDER, name)).map((file) => {
		const ours = read(path.join(SKILLS_FOLDER, name, file));
		const to = path.join(dir, file);
		const [now, latest, was] = [isThere(to) && hash(read(to)), hash(ours), recorded[file]];
		const state = !now ? "new" : now === latest ? "same" : now === was ? "old" : was === latest ? "edited" : "both";
		return { file, ours, to, latest, was, state };
	});
}

const STATES = { both: "edited here, and Tiny has a newer version", edited: "edited here", old: "Tiny has a newer version", new: "Tiny has a newer version", same: "up to date" };

function list(repo) {
	const lines = SKILLS.map((name) => {
		const copies = PUBLISHED_IN.filter((d) => isThere(path.join(repo, d, name))).map((d) => {
			const states = compare(name, path.join(repo, d, name)).map((f) => f.state);
			return `${d}, ${STATES[Object.keys(STATES).find((s) => states.includes(s))]}`;
		});
		return `  ${name.padEnd(15)} ${copies.join("; ") || "-"}`;
	});
	return `Skills, and where this project has its own copy:\n${lines.join("\n")}\n\nTo copy some into the project: tiny publish plan review\nAll of them: tiny publish --all`;
}

function publishOne(repo, name, where, force) {
	const dir = path.join(repo, where, name);
	const shown = path.join(where, name);
	if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) return [`Skipped ${shown}: it is a link, and writing there would change what it points to`];
	const recorded = readJson(path.join(dir, RECORD), {});
	const kept = [];
	let wrote = false;
	let moved = false;
	for (const { file, ours, to, latest, was, state } of compare(name, dir)) {
		if (["edited", "both"].includes(state) && !force) {
			kept.push(state === "both" ? `Kept your ${path.join(shown, file)}. Tiny has a newer version. To compare: diff ${JSON.stringify(to)} ${JSON.stringify(path.join(SKILLS_FOLDER, name, file))}` : `Kept your ${path.join(shown, file)}`);
			continue;
		}
		// An edit that retro saved for this project alone goes along, or it would hide the published file.
		const override = projectOverride(repo, file === "SKILL.md" ? name : `${name}/${file.slice(0, -3)}`);
		const own = !force && override && read(override);
		const text = own ? frontmatter(ours) + withoutFrontmatter(own) : ours;
		if (state !== "same" || own) {
			write(to, text);
			wrote = true;
		}
		if (own) {
			moved = true;
			fs.rmSync(override);
		}
		if (latest !== was) recorded[file] = latest;
	}
	const hiding = filesIn(path.join(SKILLS_FOLDER, name)).map((f) => projectOverride(repo, f === "SKILL.md" ? name : `${name}/${f.slice(0, -3)}`)).filter((f) => f && isThere(f));
	kept.push(...hiding.map((f) => `Your private edit in ${path.relative(repo, f)} still comes before the published one. Delete it to use that`));
	if (Object.keys(recorded).length) write(path.join(dir, RECORD), `${JSON.stringify(recorded, null, 2)}\n`);
	const result = wrote ? `Published ${shown}${moved ? ", with the edits from .tiny/skills" : ""}` : !kept.length && `${shown} is up to date`;
	return [result, ...kept].filter(Boolean);
}

/** `tiny publish`. Without names, says what there is. Returns what to tell the user. */
export function publish(repo, names, { all, to = [], force } = {}) {
	if (path.resolve(repo) === os.homedir()) throw new Stop("This is your home folder, not a project. Run it inside a project.");
	if (!names.length && !all) {
		if (force || to.length) throw new Stop("Say which skills: tiny publish plan review, or tiny publish --all");
		return list(repo);
	}
	if (names.length && all) throw new Stop("Give either names or --all.");
	const skills = all ? SKILLS : [...new Set(names.map(fullName))];
	const chosen = [...new Set(to.map(folder))];
	const lines = skills.flatMap((name) => {
		// Without --to, a skill stays where the project has it already.
		const there = PUBLISHED_IN.filter((d) => isThere(path.join(repo, d, name)));
		return (chosen.length ? chosen : there.length ? there : [DEFAULT]).flatMap((where) => publishOne(repo, name, where, force));
	});
	return `${lines.join("\n")}\n\nEdit these files as you like, and commit them to share them. Tiny uses them in this project from now on. An open pi session finds new ones after /reload.`;
}
