import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { detectTest, loadConfig, models } from "./config.mjs";
import { listFiles } from "./files.mjs";
import { compactSession, runSession } from "./harness.mjs";
import { projectCopy, withoutFrontmatter } from "./skill-retro.mjs";
import { git, HOME, read, readJson, ROOT, shell, Stop, tail, tryGit, write } from "./util.mjs";

export const NOTES_LIMIT = 6000;
/** How long a model that did not answer is tried last instead of first. */
const DOWN_MS = 10 * 60_000;

/** The top of the repository, or the current folder outside one. */
export function repoRoot(cwd = process.cwd()) {
	const common = tryGit(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
	if (!common) return cwd;
	return tryGit(cwd, "rev-parse", "--show-toplevel") ?? path.dirname(common);
}

/** Skill text without frontmatter. "plan" is skills/tiny-plan, prefixed because pi has no namespaces. A copy that the project has of its own replaces the packaged one. */
export function skillText(repo, name) {
	const packaged = path.join(ROOT, "skills", name.includes("/") ? `tiny-${name}.md` : `tiny-${name}/SKILL.md`);
	const text = read(projectCopy(repo, `tiny-${name}`)) || read(packaged);
	if (!text) throw new Stop(`Unknown skill: ${name}`);
	return withoutFrontmatter(text);
}

/** One run: its state, its event log, and a git worktree that belongs only to it. */
export class Run {
	constructor(repo, id) {
		this.repo = repo;
		this.id = id;
		this.dir = path.join(repo, ".tiny", "runs", id);
		this.config = loadConfig(repo);
		this.down = new Map();
		this.state = readJson(path.join(this.dir, "state.json"), {});
		this.events = read(path.join(this.dir, "log.jsonl")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
	}

	static create(repo, kind, goal, options = {}, id = Run.newId(goal)) {
		if (tryGit(repo, "rev-parse", "--git-dir")) ignoreTiny(repo);
		const run = new Run(repo, id);
		// The run needs commits to work from. Without any, it gets a repository of its own, in a copy.
		const commits = tryGit(repo, "rev-parse", "-q", "--verify", "HEAD");
		if (!commits && options?.chain) throw new Stop("--chain makes a pull request per part, so it needs a git repository with a commit. Run it without --chain.");
		const copy = commits ? undefined : copyProject(repo, id);
		run.save({ copy, id, kind, goal, options, status: "running", phase: "setup", pid: process.pid, started: new Date().toISOString() });
		return run;
	}

	static newId(goal) {
		const stamp = new Date().toISOString().replace(/\D/g, "").slice(2, 14);
		const slug = goal.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 32).replace(/^-|-$/g, "");
		return `${stamp}-${slug || "run"}`;
	}

	static open(repo, id) {
		const runs = Run.list(repo);
		const matches = id ? runs.filter((r) => r === id || r.startsWith(id)) : runs.slice(-1);
		if (matches.length !== 1) throw new Stop(matches.length ? `"${id}" matches several runs.` : "No such run. See: tiny status");
		return new Run(repo, matches[0]);
	}

	static list(repo) {
		const dir = path.join(repo, ".tiny", "runs");
		if (!fs.existsSync(dir)) return [];
		return fs.readdirSync(dir).filter((id) => fs.existsSync(path.join(dir, id, "state.json"))).sort();
	}

	save(patch) {
		Object.assign(this.state, patch);
		write(path.join(this.dir, "state.json"), JSON.stringify(this.state, null, 2));
	}

	log(type, data = {}) {
		const event = { id: `E${this.events.length + 1}`, at: new Date().toISOString(), phase: this.state.phase, type, ...data };
		this.events.push(event);
		fs.appendFileSync(path.join(this.dir, "log.jsonl"), `${JSON.stringify(event)}\n`);
		const detail = data.message ?? data.error ?? "";
		console.log(`[${event.phase}] ${type}${detail ? `: ${tail(String(detail), 400)}` : ""}`);
		return event;
	}

	/** The repository that worktrees come from. */
	get source() {
		return this.state.copy ?? this.repo;
	}

	/** Create a worktree of the current HEAD. With `dirty`, include uncommitted work as a commit in it. */
	async worktree(name, { branch, dirty = false, from = "HEAD" } = {}) {
		const dir = path.join(HOME, "worktrees", path.basename(this.repo), this.id, name);
		if (fs.existsSync(dir)) {
			await this.prepare(dir);
			return dir;
		}
		fs.mkdirSync(path.dirname(dir), { recursive: true });
		git(this.source, "worktree", "add", "-q", ...(branch ? ["-b", branch] : ["--detach"]), dir, from);
		if (dirty && !this.state.copy) {
			const patch = path.join(this.dir, "uncommitted.patch");
			if (writePatch(this.repo, patch, "HEAD")) git(dir, "apply", "--index", "--whitespace=nowarn", patch);
			const untracked = git(this.repo, "ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean);
			for (const file of untracked) fs.cpSync(path.join(this.repo, file), path.join(dir, file), { recursive: true });
			commit(dir, "tiny: snapshot of uncommitted work", true);
		}
		fs.mkdirSync(path.join(dir, ".tiny"), { recursive: true });
		await this.prepare(dir);
		return dir;
	}

	/** Run the setup command, once for each worktree. Again when it changed, or failed the last time. */
	async prepare(dir) {
		const { setup } = this.config;
		if (!setup || this.state.prepared?.[dir] === setup) return;
		this.log("setup", { message: setup });
		const { code, output } = await shell(setup, dir);
		if (code !== 0) throw new Stop(`Setup command failed: ${setup}\n${tail(output)}`);
		this.save({ prepared: { ...this.state.prepared, [dir]: setup } });
	}

	dropWorktree(dir) {
		tryGit(this.source, "worktree", "remove", "--force", dir);
	}

	suite(dir) {
		return this.config.test || detectTest(dir);
	}

	/** Copy what a phase wrote in the worktree into the run folder, so it outlives the worktree. */
	collect(dir, name = "files") {
		const from = path.join(dir, ".tiny");
		if (fs.existsSync(from)) fs.cpSync(from, path.join(this.dir, name), { recursive: true });
	}

	/** Fence a file or text into a prompt, cut to a share of the context target. */
	block(role, title, text, share = 0.2) {
		const max = Math.floor(role.target * share * 3.5);
		const cut = text.length > max ? `${text.slice(0, max)}\n[cut: ${text.length - max} more characters]` : text;
		return `### ${title}\n\n<input>\n${cut.trim() || "(empty)"}\n</input>`;
	}

	/**
	 * Run one skill until `gate` accepts the result. Each attempt starts a fresh session.
	 * A session that reaches its context target is handed off or compacted, and then goes on.
	 * When the role runs out of attempts, the oracle gets some, unless `escalate` is false.
	 * `gate` returns an error for the model to fix, or nothing when the result is good.
	 */
	async phase({ skill, role: roleName, cwd, brief, gate, escalate = true }) {
		const { config } = this;
		const attempts = Array(config.retries + 1).fill(roleName);
		if (escalate && roleName !== "oracle" && config.roles.oracle) attempts.push(...Array(config.oracleAttempts).fill("oracle"));
		let problem = "";

		for (const [i, name] of attempts.entries()) {
			const attempt = i + 1;
			if (name !== attempts[i - 1] && i > 0) this.log("escalated", { message: `${skill} goes to the oracle after ${i} failed attempts`, skill });
			const started = Date.now();
			const { role, result } = await this.answer(name, { skill, attempt, cwd, brief, problem });
			const stats = { skill, attempt, model: role.model, seconds: Math.round((Date.now() - started) / 1000), tokens: result.tokens };
			const failed = await gate(result);
			if (!failed) {
				this.log("passed", stats);
				return result;
			}
			const why = {
				repeat: "You repeated the same tool call 5 times and were stopped. Try something different.\n",
				timeout: `You ran out of time (${config.timeoutMin} minutes).\n`,
				error: `The session ended with an error: ${result.error}\n`,
			}[result.stop] ?? "";
			problem = tail(why + failed, 4000);
			this.log("check failed", { ...stats, error: problem });
		}
		throw new Stop(`${skill} still fails its check after ${attempts.length} attempts:\n${problem}`);
	}

	/** Run the first of the role's models that answers. Ones that recently did not are tried last. */
	async answer(name, options) {
		const recent = (m) => Date.now() - (this.down.get(`${m.harness} ${m.model}`) ?? -Infinity) < DOWN_MS;
		const list = models(this.config, name);
		const errors = [];
		for (const role of [...list.filter((m) => !recent(m)), ...list.filter(recent)]) {
			const result = await this.attempt(role, options);
			if (result.stop !== "error" || result.turns > 0) {
				this.down.delete(`${role.harness} ${role.model}`);
				return { role, result };
			}
			this.down.set(`${role.harness} ${role.model}`, Date.now());
			errors.push(`${role.model} did not respond: ${result.error}`);
			this.log("model unavailable", { message: errors.at(-1) });
		}
		// No model answered, so retrying cannot help. The user has to fix it.
		throw new Stop(errors.join("\n"));
	}

	/** One attempt by one model, over as many sessions as its context target makes necessary. */
	async attempt(role, { skill, attempt, cwd, brief, problem }) {
		const { config } = this;
		const { maxRefreshes, action } = config.context;
		const notes = read(path.join(this.repo, ".tiny", "notes.md")).trim();
		const base = [
			skillText(this.repo, skill),
			notes && `# Project notes\n\n${notes}`,
			`# Your input\n\nWork in the current directory, which is the project root.\n\n${brief(role)}`,
			problem && `# The last attempt failed this check\n\nFiles from that attempt are still there. Fix the cause.\n\n<input>\n${problem}\n</input>`,
		].filter(Boolean).join("\n\n");
		const sessionDir = path.join(this.dir, "sessions");
		this.log("start", { message: `${skill} with ${role.name} (${role.model})${attempt > 1 ? `, attempt ${attempt}` : ""}`, skill, attempt });

		let next = { prompt: base, session: randomUUID(), resume: false };
		let turns = 0;
		for (let refreshes = 0; ; refreshes++) {
			const limit = refreshes >= maxRefreshes ? Infinity : role.target;
			const result = await runSession({ config, role, cwd, sessionDir, limit, ...next });
			const compacted = next.resume;
			turns += result.turns;
			if (result.stop !== "context") return { ...result, turns };

			if (action === "compact") {
				// Straight back at the target means compaction frees too little here, so hand off.
				const error = compacted && result.turns <= 1
					? "the session was still over its target afterwards"
					: await compactSession({ config, role, cwd, sessionDir, session: result.session });
				if (!error) {
					this.log("compacted", { message: `at ${result.tokens} tokens, target ${role.target}` });
					// The summary may have lost the instructions, so give them again.
					next = { prompt: `Your conversation was compacted. Continue the work from where it stopped. These are the full instructions again.\n\n${base}`, session: result.session, resume: true };
					continue;
				}
				this.log("compaction did not help", { message: `${error}. Handing off instead.` });
			}
			const handoff = await this.handoff({ role, cwd, result, sessionDir });
			next = {
				prompt: `${base}\n\n# Handoff from the previous session\n\nThis work is already under way. Continue from "Task".\n\n${handoff}`,
				session: randomUUID(),
				resume: false,
			};
		}
	}

	async handoff({ role, cwd, result, sessionDir }) {
		const file = path.join(cwd, ".tiny", "handoff.md");
		fs.rmSync(file, { force: true });
		await runSession({
			config: this.config, role, cwd, sessionDir,
			prompt: skillText(this.repo, "handoff"),
			session: result.session,
			resume: true,
			managed: true,
		});
		let text = read(file).trim();
		const good = /^## Context/m.test(text) && /^## Task/m.test(text);
		if (!good) {
			// Fall back to facts the script can read, so the work is not lost.
			text = `## Context\nThe previous session ran out of context. Files it changed:\n${git(cwd, "status", "--short") || "(none)"}\n\nIts last message:\n${tail(result.text, 1500) || "(none)"}\n\n## Task\nRead those files with \`git diff\`, then continue the task.`;
		}
		text = text.slice(0, Math.floor(role.target * 0.1 * 3.5));
		const count = this.events.filter((e) => e.type === "handoff").length + 1;
		write(path.join(this.dir, "handoffs", `${count}.md`), text);
		this.log("handoff", { message: `at ${result.tokens} tokens, target ${role.target}${good ? "" : " (model wrote no usable handoff; used git status)"}`, usable: good });
		return text;
	}
}

export function commit(dir, message, allowEmpty = false) {
	git(dir, "add", "-A");
	if (!git(dir, "status", "--porcelain") && !allowEmpty) return;
	git(dir, "commit", "-q", ...(allowEmpty ? ["--allow-empty", "--no-verify"] : []), "-m", message);
}

/** Write the diff between commits, or from one to the working tree, as a patch. False when there is none. */
export function writePatch(dir, file, ...range) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	// Straight to the file, and without the user's own diff settings: every byte of a patch counts.
	git(dir, "diff", "--binary", "--no-ext-diff", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", `--output=${file}`, ...range);
	return fs.statSync(file).size > 0;
}

/** A private repository with a copy of a project that has none, or has no commits. */
function copyProject(from, id) {
	const files = tryGit(from, "rev-parse", "--git-dir") ? git(from, "ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0").filter((f) => f && fs.existsSync(path.join(from, f))) : listFiles(from);
	if (!files) throw new Stop("A background run works in a copy, and this folder has no git repository and is too big to copy. Start Tiny inside the project's own folder, or use /tiny in pi, which works in place.");
	const to = path.join(HOME, "copies", id);
	fs.mkdirSync(to, { recursive: true });
	for (const file of files) fs.cpSync(path.join(from, file), path.join(to, file), { recursive: true });
	git(to, "init", "-q", "-b", "main");
	git(to, "config", "user.name", "Tiny");
	git(to, "config", "user.email", "tiny@localhost");
	ignoreTiny(to);
	commit(to, "Start", true);
	return to;
}

/** Bring a finished change from the private copy into the user's folder. Returns what happened. */
export function applyToProject(run, from, to = "HEAD", dir = run.source) {
	const patch = path.join(run.dir, `result-${to === "HEAD" ? git(dir, "rev-parse", "--short", "HEAD") : to.slice(0, 7)}.patch`);
	if (!writePatch(dir, patch, from, to)) return "Nothing was changed.";
	const apply = (...options) => git(run.repo, "apply", "--whitespace=nowarn", ...options, patch);
	try {
		apply("--check");
	} catch (error) {
		return `The result does not fit your files as they are now, so nothing was changed. It is in ${patch}\n${error.message}`;
	}
	apply();
	return `Applied to ${run.repo}. The changes are also in ${patch}`;
}

/** The message the model left in .tiny/commit.md if it is usable, or the task's title. */
export function commitMessage(dir, title) {
	const [subject = "", ...body] = read(path.join(dir, ".tiny", "commit.md")).trim().split("\n");
	const usable = subject.length >= 10 && subject.length <= 90 && !/^(#|```|[-*] )/.test(subject);
	// "1.2 Add a thing." is a good heading for a list, but not for a commit.
	const plain = title.replace(/^[\d.]+\s+/, "").replace(/\.$/, "");
	return usable ? [subject.trim(), body.join("\n").trim()].filter(Boolean).join("\n\n") : plain;
}

/** Keep .tiny/ out of commits without changing the project's own .gitignore. */
export function ignoreTiny(repo) {
	const file = path.join(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"), "info", "exclude");
	const text = read(file);
	if (!text.split("\n").includes(".tiny/")) write(file, `${text}${text && !text.endsWith("\n") ? "\n" : ""}.tiny/\n`);
}
