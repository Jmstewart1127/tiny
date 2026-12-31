/** What changed in a project since some moment, and how to commit it. Works without git too, by reading the folder. */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { git, read, readJson, tryGit, write } from "./util.mjs";

export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const NOT_TINY = ["--", ".", ":(exclude).tiny"];
const sha1 = (content) => crypto.createHash("sha1").update(content).digest("hex");
const literal = (file) => `:(literal)${file}`;
const isRepo = (dir) => tryGit(dir, "rev-parse", "--is-inside-work-tree") === "true";
export const head = (dir) => tryGit(dir, "rev-parse", "-q", "--verify", "HEAD") ?? EMPTY_TREE;

/** Folders that hold installed or generated files, when there is no .gitignore to say so. */
const SKIP = new Set([".git", ".tiny", "node_modules", "vendor", "target", ".venv", "venv", "__pycache__", ".next", ".cache"]);
const MAX_FILES = 5000;
const MAX_BYTES = 50 * 1024 * 1024;

/** Every file of a folder outside git. Undefined for one that is too big to be a project, such as the home folder. */
export function listFiles(dir) {
	if ([os.homedir(), path.parse(dir).root].includes(path.resolve(dir))) return undefined;
	const files = [];
	const folders = [""];
	let bytes = 0;
	while (folders.length) {
		const folder = folders.pop();
		for (const entry of fs.readdirSync(path.join(dir, folder), { withFileTypes: true })) {
			const name = path.join(folder, entry.name);
			if (entry.isDirectory()) {
				if (!SKIP.has(entry.name)) folders.push(name);
			} else if (entry.isFile()) {
				files.push(name);
				bytes += fs.statSync(path.join(dir, name)).size;
				if (files.length > MAX_FILES || bytes > MAX_BYTES) return undefined;
			}
		}
	}
	return files.sort();
}

/**
 * The state of the project's files as { file: hash }. In a repository only what differs from the last commit,
 * elsewhere every file. Two of these show what changed in between. Undefined when a folder is too big to read.
 */
export function dirty(dir) {
	if (!isRepo(dir)) {
		const files = listFiles(dir);
		return files && Object.fromEntries(files.map((f) => [f, sha1(fs.readFileSync(path.join(dir, f)))]));
	}
	const out = git(dir, "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", ...NOT_TINY);
	return Object.fromEntries(out.split("\0").filter(Boolean).map((line) => {
		const file = line.slice(3);
		const full = path.join(dir, file);
		const stat = fs.lstatSync(full, { throwIfNoEntry: false });
		// A folder here is a submodule, or another repository.
		const content = !stat ? "deleted" : stat.isFile() ? fs.readFileSync(full) : stat.isSymbolicLink() ? fs.readlinkSync(full) : `${head(full)} ${tryGit(full, "status", "--porcelain") ?? ""}`;
		return [file, sha1(content)];
	}));
}

/** Files that changed since `started` was recorded. What the user had already changed, and nobody touched since, is left out. */
export function changedSince(dir, started) {
	const now = started.files && dirty(dir);
	if (!now) return undefined;
	return [...new Set([...Object.keys(now), ...Object.keys(started.files)])].filter((f) => now[f] !== started.files[f]);
}

/**
 * Commit only these files, whatever else is changed or staged.
 * Returns the commit as "abc1234 Subject (files)", and folders with a repository of their own that it could not include.
 */
export function commitFiles(dir, files, message) {
	const now = dirty(dir);
	const inner = files.filter((f) => now[f] && fs.lstatSync(path.join(dir, f), { throwIfNoEntry: false })?.isDirectory()
		&& (f.endsWith("/") || tryGit(dir, "diff", "--quiet", "--ignore-submodules=dirty", "HEAD", "--", literal(f)) !== undefined));
	const present = files.filter((f) => now[f] && !inner.includes(f));
	if (!present.length) return { inner };
	const paths = present.map(literal);
	// `git mv` and `git rm` have taken the old name out of the index already, and `git add` refuses a name it cannot find.
	const known = new Set(git(dir, "ls-files", "-z", "--", ...paths).split("\0"));
	const add = present.filter((f) => known.has(f) || fs.lstatSync(path.join(dir, f), { throwIfNoEntry: false })).map(literal);
	if (add.length) git(dir, "add", "-A", "--", ...add);
	try {
		git(dir, "commit", "-q", "-m", message, "--", ...paths);
	} catch (error) {
		tryGit(dir, "reset", "-q", "--", ...paths);
		throw error;
	}
	const names = present.length > 5 ? `${present.slice(0, 4).join(", ")} and ${present.length - 4} more` : present.join(", ");
	return { commit: `${git(dir, "log", "-1", "--format=%h %s")} (${names})`, inner };
}

const pauseFile = (dir) => path.join(dir, ".tiny", "paused.json");

/** Remember how the files are while nobody works on the task, so later changes can be told apart as the user's. */
export function pause(dir) {
	write(pauseFile(dir), JSON.stringify({ files: dirty(dir) }));
}

/** Files the user changed during a pause, which the task had not touched before it. `started` is the task's own record. */
export function changedInPause(dir, started) {
	const { files } = readJson(pauseFile(dir), {});
	if (!files || !started.files) return [];
	return changedSince(dir, { files }).filter((f) => files[f] === started.files[f]);
}

export const endPause = (dir) => fs.rmSync(pauseFile(dir), { force: true });

const beforeDir = (dir) => path.join(dir, ".tiny", "before");

/** Without git, keep a copy of the project, so a review can still see what changed. */
export function keepCopy(dir) {
	fs.rmSync(beforeDir(dir), { recursive: true, force: true });
	for (const file of listFiles(dir) ?? []) {
		const to = path.join(beforeDir(dir), file);
		fs.mkdirSync(path.dirname(to), { recursive: true });
		fs.copyFileSync(path.join(dir, file), to);
	}
}

/** The diff since a commit, or without git since `keepCopy`. */
export function diffSince(dir, sha) {
	if (isRepo(dir)) {
		const known = sha && (sha === EMPTY_TREE || tryGit(dir, "cat-file", "-e", `${sha}^{commit}`) !== undefined);
		const untracked = tryGit(dir, "ls-files", "--others", "--exclude-standard", ...NOT_TINY);
		return `${git(dir, "diff", known ? sha : head(dir), ...NOT_TINY)}${untracked ? `\n\nNew files, not committed:\n${untracked}` : ""}`.trim();
	}
	const now = listFiles(dir);
	if (!now || !fs.existsSync(beforeDir(dir))) return "Tiny cannot tell what changed: this folder has no git repository and no copy from before the work. Read the files that the tasks name.";
	const same = (f) => read(path.join(beforeDir(dir), f)) === read(path.join(dir, f)) && fs.existsSync(path.join(beforeDir(dir), f)) === fs.existsSync(path.join(dir, f));
	return [...new Set([...now, ...listFiles(beforeDir(dir))])].sort().filter((f) => !same(f))
		.map((f) => spawnSync("diff", ["-u", "-N", "--label", `before/${f}`, "--label", f, path.join(beforeDir(dir), f), path.join(dir, f)], { encoding: "utf8", maxBuffer: 1 << 26 }).stdout.trim()).join("\n");
}

const PASSED_ON = ["plan.md", "spec.md", "tasks", "tdd.json", "review.json", "repro", "pr.md", "commit.md", "blocked.md", "decisions.md", "no-change.md", "retro.json", "handoff.md"];

/** A model in a subfolder writes .tiny/ there. Move what it wrote to the root, where Tiny looks for it. */
export function gather(root, cwd) {
	if (path.resolve(root) === path.resolve(cwd)) return;
	for (const name of PASSED_ON) {
		const from = path.join(cwd, ".tiny", name);
		if (!fs.existsSync(from)) continue;
		fs.cpSync(from, path.join(root, ".tiny", name), { recursive: true });
		fs.rmSync(from, { recursive: true, force: true });
	}
}
