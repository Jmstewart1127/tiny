/**
 * Records of sessions that ran a Tiny skill, kept on this computer for retro to learn from.
 * They hold whole conversations, so they stay out of the project, where they could be committed.
 * This runs inside pi. Do not import util.mjs here: it ends the whole process on SIGINT.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { projectRoot, readSession } from "./skill-retro.mjs";

/** Events that mean something went wrong, as opposed to a step that starts or ends. */
const TROUBLE = ["check failed", "gave up", "context full", "blocked", "interrupted", "corrected"];

export function folder(cwd) {
	const root = projectRoot(cwd);
	const home = process.env.TINY_HOME ?? path.join(os.homedir(), ".tiny");
	// Two projects can have the same folder name.
	return path.join(home, "telemetry", `${path.basename(root)}-${crypto.createHash("sha1").update(root).digest("hex").slice(0, 6)}`);
}

/** Save a copy of the session, and what Tiny saw during it. A second save of the same session adds its events. */
export function save(cwd, sessionFile, events) {
	if (!events.length || !sessionFile || !fs.existsSync(sessionFile)) return;
	const dir = folder(cwd);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const base = path.join(dir, path.basename(sessionFile, ".jsonl"));
	const before = fs.existsSync(`${base}.json`) ? JSON.parse(fs.readFileSync(`${base}.json`, "utf8")).events : [];
	fs.copyFileSync(sessionFile, `${base}.jsonl`);
	fs.writeFileSync(`${base}.json`, `${JSON.stringify({ session: sessionFile, parent: readSession(sessionFile)[0]?.parentSession, saved: new Date().toISOString(), events: [...before, ...events] }, null, 2)}\n`);
	for (const ext of ["json", "jsonl"]) fs.chmodSync(`${base}.${ext}`, 0o600);
}

/** The newest records of this project: { file, events }, newest first. */
export function records(cwd, max = 40) {
	const dir = folder(cwd);
	if (!fs.existsSync(dir)) return [];
	return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort().reverse().slice(0, max).flatMap((f) => {
		try {
			return [{ file: path.join(dir, `${f}l`), events: JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")).events }];
		} catch {
			return [];
		}
	});
}

/** What went wrong, by skill, and the sessions with the most trouble first. `wanted` narrows it to one skill. */
export function trouble(list, wanted) {
	const mine = (e) => !wanted || [e.skill, e.skill.replace(/^tiny-/, "")].includes(wanted);
	const bySkill = {};
	const sessions = [];
	for (const { file, events } of list) {
		const own = events.filter(mine);
		for (const e of own) {
			const s = (bySkill[e.skill] ??= { uses: 0, trouble: 0, counts: {}, notes: [] });
			if (e.kind === "started") s.uses++;
			if (!TROUBLE.includes(e.kind)) continue;
			s.trouble++;
			s.counts[e.kind] = (s.counts[e.kind] ?? 0) + 1;
			s.notes.push(`${e.at.slice(0, 16)} ${e.kind}${e.task ? ` (task ${e.task})` : ""}${e.model ? ` on ${e.model}` : ""}${e.detail ? `: ${e.detail}` : ""}`);
		}
		const n = own.filter((e) => TROUBLE.includes(e.kind)).length;
		if (n) sessions.push({ file, n });
	}
	const skills = Object.entries(bySkill).filter(([, s]) => s.trouble).sort(([, a], [, b]) => b.trouble - a.trouble);
	const text = skills.map(([name, s]) => [
		`#### ${name}: started ${s.uses} times, ${Object.entries(s.counts).map(([kind, n]) => `${kind} ${n}`).join(", ")}`,
		...s.notes.slice(0, 12).map((n) => `- ${n}`),
	].join("\n")).join("\n\n");
	return { skills: skills.map(([name]) => name), sessions: sessions.sort((a, b) => b.n - a.n).map((s) => s.file), text };
}
