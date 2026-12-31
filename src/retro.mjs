import fs from "node:fs";
import path from "node:path";
import { NOTES_LIMIT, skillText } from "./run.mjs";
import { frontmatter, projectCopy } from "./skill-retro.mjs";
import { read, readJson, ROOT, Stop, tail, write } from "./util.mjs";

const SKILLS = fs.readdirSync(path.join(ROOT, "skills"), { recursive: true })
	.filter((f) => f.startsWith("tiny-") && f.endsWith(".md"))
	.map((f) => (path.basename(f) === "SKILL.md" ? path.dirname(f) : f.slice(0, -3)).slice("tiny-".length));

export function digest(events) {
	return events.map(({ id, phase, type, at, ...rest }) => {
		const { message, error, ...stats } = rest;
		const numbers = Object.entries(stats).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join("+") : v}`).join(" ");
		return `${id} [${phase}] ${type} ${numbers} ${tail(String(message ?? error ?? ""), 600)}`.trim();
	}).join("\n");
}

function target(repo, name) {
	if (name === "notes") return { file: path.join(repo, ".tiny", "notes.md"), text: read(path.join(repo, ".tiny", "notes.md")) };
	const skill = /^skill:(.+)$/.exec(name ?? "")?.[1];
	if (!SKILLS.includes(skill)) return undefined;
	const file = projectCopy(repo, `tiny-${skill}`);
	// A published copy is a whole skill, so an edit must keep its frontmatter.
	return { file, text: skillText(repo, skill), front: frontmatter(read(file)) };
}

/** Returns the new file text, or an error that says why the edit does not fit. */
export function applyProposal(repo, p) {
	const t = target(repo, p.target);
	if (!t) return { error: `"${p.target}" is not a valid target. Use "notes" or "skill:<name>".` };
	if (typeof p.text !== "string" || (!p.find && !p.text.trim())) return { error: `"text" is missing.` };
	let next;
	if (p.find) {
		const count = t.text.split(p.find).length - 1;
		if (count !== 1) return { error: `"find" must occur exactly once in ${p.target}. It occurs ${count} times.` };
		next = t.text.replace(p.find, () => p.text);
	} else next = `${t.text.trimEnd()}\n${p.text.trim()}\n`.trimStart();
	if (p.target === "notes" && next.length > NOTES_LIMIT) {
		return { error: `Notes would exceed ${NOTES_LIMIT} characters. Replace or shorten something instead.` };
	}
	return { file: t.file, text: (t.front ?? "") + next };
}

export function checkRetro(repo, text, events) {
	let data;
	try {
		data = JSON.parse(text);
	} catch (error) {
		return text ? `.tiny/retro.json is not valid JSON: ${error.message}` : ".tiny/retro.json was not written.";
	}
	if (!Array.isArray(data?.proposals)) return `"proposals" must be a list. It can be empty.`;
	if (data.proposals.length > 3) return "At most 3 proposals. Keep the most useful ones.";
	const ids = new Set(events.map((e) => e.id));
	for (const [i, p] of data.proposals.entries()) {
		if (!Array.isArray(p?.evidence) || !p.evidence.length || p.evidence.some((e) => !ids.has(e))) {
			return `proposals[${i}].evidence must list event ids that are in the log.`;
		}
		const { error } = applyProposal(repo, p);
		if (error) return `proposals[${i}]: ${error}`;
	}
}

export async function retro(run, cwd) {
	const events = [...run.events];
	const failed = events.filter((e) => e.type === "check failed").map((e) => e.skill);
	// The ones that had trouble come first, then the ones used last.
	const recent = events.map((e) => e.skill).reverse();
	const skills = [...new Set([...failed, ...recent])].filter((s) => SKILLS.includes(s)).slice(0, 3);
	const file = path.join(cwd, ".tiny", "retro.json");
	fs.rmSync(file, { force: true });
	await run.phase({
		skill: "retro", role: run.config.phases.retro, cwd, escalate: false,
		brief: (role) => [
			run.block(role, "Run log", digest(events), 0.3),
			run.block(role, "Current notes", read(path.join(run.repo, ".tiny", "notes.md")), 0.1),
			...skills.map((s) => run.block(role, `Current text of skill:${s}`, skillText(run.repo, s), 0.06)),
		].join("\n\n"),
		gate: () => checkRetro(run.repo, read(file), events),
	});
	const data = readJson(file);
	write(path.join(run.dir, "retro.json"), JSON.stringify(data, null, 2));
	return data;
}

export function showProposals(run) {
	const data = readJson(path.join(run.dir, "retro.json"), { proposals: [] });
	if (data.summary) console.log(data.summary);
	if (!data.proposals.length) console.log("No proposals.");
	const byId = Object.fromEntries(run.events.map((e) => [e.id, e]));
	data.proposals.forEach((p, i) => {
		console.log(`\n${i + 1}. ${p.target}${p.applied ? " (applied)" : ""}\n   Why: ${p.why ?? ""}`);
		for (const id of p.evidence) console.log(`   ${id}: ${byId[id]?.type} in ${byId[id]?.phase}`);
		if (p.find) console.log(p.find.replace(/^/gm, "   - "));
		console.log(p.text.replace(/^/gm, "   + "));
	});
	if (data.backlog?.length) console.log(`\nBacklog:\n${data.backlog.map((b) => `- ${b}`).join("\n")}`);
	if (data.proposals.some((p) => !p.applied)) console.log(`\nNothing has been changed. To accept: tiny approve ${run.id} <numbers>`);
}

export function approve(run, numbers) {
	const file = path.join(run.dir, "retro.json");
	const data = readJson(file, { proposals: [] });
	if (!numbers.length) throw new Stop("Say which proposals to apply, for example: tiny approve <id> 1 3");
	for (const n of numbers) {
		const p = data.proposals[Number(n) - 1];
		if (!p) throw new Stop(`There is no proposal ${n}.`);
		if (p.applied) continue;
		const { error, file: to, text } = applyProposal(run.repo, p);
		if (error) throw new Stop(`Proposal ${n} no longer applies: ${error}`);
		write(to, text);
		p.applied = true;
		write(file, JSON.stringify(data, null, 2));
		console.log(`Applied ${n} to ${to}`);
	}
}
