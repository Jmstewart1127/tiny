/** The spec skill in the user's own checkout, in the format their settings name. The loop has its own version. */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { detectTest, loadConfig } from "./config.mjs";
import { Run, skillText } from "./run.mjs";
import { artifactError, changeDir, changeError, newChangeName, nextArtifact, openspec } from "./spec.mjs";
import { read, readJson, Stop, tail, tryGit, write } from "./util.mjs";

function place() {
	const repo = tryGit(process.cwd(), "rev-parse", "--show-toplevel");
	const dir = repo ?? process.cwd();
	return { dir, config: loadConfig(repo), file: path.join(dir, ".tiny", "current-spec.json") };
}

/** As much of a run as writing one artifact needs. */
const asRun = (config, state) => ({ state, config, suite: (dir) => config.test || detectTest(dir), block: Run.prototype.block });

function step({ dir, config, file }, state) {
	const next = nextArtifact(asRun(config, state), dir);
	write(file, JSON.stringify({ ...state, artifact: next?.id }));
	if (!next) {
		const problem = changeError(dir, state.change);
		if (problem) return { status: "failed", change: state.change, message: `openspec/changes/${state.change} has problems:\n${problem}` };
		return { status: "finished", change: state.change, message: `The OpenSpec change ${state.change} is written and valid. Read it in openspec/changes/${state.change}/.` };
	}
	const role = config.roles[config.phases.spec]?.[0] ?? { target: 20_000 };
	return { status: "artifact", change: state.change, id: next.id, brief: `${skillText(dir, "spec/openspec").trim()}\n\n${next.brief(role)}` };
}

/** Go on with a change. A file that exists but failed its check is fixed before the next one is written. */
function resume(at, state) {
	const next = nextArtifact(asRun(at.config, state), at.dir);
	const problem = state.artifact && next?.id !== state.artifact && artifactError(at.dir, state.change, state.artifact);
	return problem ? { status: "failed", change: state.change, message: `The ${state.artifact} artifact is not right yet:\n${problem}` } : step(at, state);
}

/** `text` names a change to go on with, or is the goal of a new one. Without it, the goal is the plan's. */
export function startSpec(text) {
	const at = place();
	const { dir, config, file } = at;
	if (config.spec !== "openspec") return { status: "tiny", message: "This project uses Tiny's own format. Write .tiny/spec.md and .tiny/tasks/, as the tiny-spec skill describes." };
	if (!fs.existsSync(path.join(dir, "openspec"))) {
		return { status: "missing", message: `"spec" is set to "openspec", but ${dir} has no openspec/ folder. Create it with: tiny spec --init` };
	}
	const saved = readJson(file, {});
	const exists = (change) => change && fs.existsSync(changeDir(dir, change));
	if (/^[\w.-]+$/.test(text) && text !== "archive" && exists(text)) return resume(at, saved.change === text ? saved : { change: text, goal: text });
	const goal = text || /^## Goal\s*\n+([^#][^\n]*)/m.exec(read(path.join(dir, ".tiny", "plan.md")))?.[1].trim();
	if (!goal) throw new Stop("There is no plan here yet. Use the tiny-plan skill first, or say what the change is for.");
	// The same goal again means the same change, not a second one.
	if (saved.goal === goal && exists(saved.change)) return resume(at, saved);
	const change = newChangeName(dir, goal);
	openspec(dir, "new", "change", change);
	return step(at, { change, goal });
}

/** Check the artifact that was asked for last, then give the next one. */
export function checkSpec() {
	const at = place();
	const { dir, file } = at;
	const { change, goal, artifact } = readJson(file, {});
	if (!change || !fs.existsSync(changeDir(dir, change))) throw new Stop("No spec is being written here. Run: tiny spec");
	const problem = artifact && artifactError(dir, change, artifact);
	if (problem) return { status: "failed", change, message: `The ${artifact} artifact is not right yet:\n${problem}` };
	return step(at, { change, goal });
}

export function initOpenspec() {
	const { dir } = place();
	// "none": only the folder. Adding OpenSpec's own skills to the user's tools is their choice.
	const { error, status, stdout, stderr } = spawnSync("openspec", ["init", "--tools", "none", dir], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	if (error) throw new Stop(error.code === "ENOENT" ? "The openspec CLI is not installed. See https://github.com/Fission-AI/OpenSpec" : error.message);
	if (status !== 0 || !fs.existsSync(path.join(dir, "openspec"))) throw new Stop(`openspec init failed: ${tail((stderr || stdout).trim(), 1000)}`);
}
