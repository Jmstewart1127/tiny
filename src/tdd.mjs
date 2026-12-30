/** Test-first bug fixing in the user's checkout. The runner, not the model, sees the test fail and then pass. */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { detectTest } from "./config.mjs";
import { changedSince, commitFiles, dirty, endPause, head } from "./files.mjs";
import { proves } from "./findings.mjs";
import { commitMessage, ignoreTiny } from "./run.mjs";
import { place } from "./task.mjs";
import { read, readJson, shell, Stop, tail, write } from "./util.mjs";

const PROOF = ".tiny/tdd.json";
const flat = (text) => text.replace(/\s+/g, " ").trim();
const hash = (dir, file) => crypto.createHash("sha1").update(read(path.join(dir, file))).digest("hex");
/** Failures of the test itself, or words that any failure prints. Neither shows the bug. */
const WEAK = /SyntaxError|Cannot find (module|package)|ERR_MODULE_NOT_FOUND|ModuleNotFoundError|ImportError|does not provide an export|^\W*(\w*(Error|Exception)|fail(ed|ing|ure)?s?|exit code \d+)\W*$/i;

/** Every script the test may use. A command can reach them in many ways, so all of them are locked. */
function reproScripts(dir) {
	const root = path.join(dir, ".tiny", "repro");
	if (!fs.existsSync(root)) return [];
	return fs.readdirSync(root, { recursive: true }).map((f) => path.join(".tiny", "repro", f)).filter((f) => fs.statSync(path.join(dir, f)).isFile());
}
const stateFile = (dir) => path.join(dir, ".tiny", "current-tdd.json");

function brief(state, suite) {
	const bug = `### The bug\n\n${state.bug}`;
	if (state.stage === 1) return `${bug}\n\n### Now\n\nStage 1: write the failing test and ${PROOF}, then stop. Do not fix the bug yet.`;
	return [
		bug,
		state.test ? `### The failing test\n\nTiny ran \`${state.test}\`, and it fails as it should:\n\n<input>\n${state.output}\n</input>` : `### No failing test\n\nReason: ${state.impractical}`,
		`### Now\n\nStage 2: fix the bug, then stop.${Object.keys(state.locked).length ? ` Do not change ${Object.keys(state.locked).join(", ")}.` : ""}${suite ? ` Full test suite: \`${suite}\`` : ""}`,
	].join("\n\n");
}

const suiteOf = ({ config, dir }) => config.test || detectTest(dir);
const next = (at, state) => ({ status: state.stage === 1 ? "red" : "green", brief: brief(state, suiteOf(at)) });

/** Start on a bug, or go on with the current one when no bug is given. */
export function startTdd(bug) {
	const at = place();
	const { dir, repo } = at;
	const saved = readJson(stateFile(dir), {});
	if (saved.bug && (!bug || bug === saved.bug)) return next(at, saved);
	if (!bug) throw new Stop("Say what the bug is, for example: a comma in a cell breaks the CSV export");
	if (repo) ignoreTiny(repo);
	for (const file of [PROOF, ".tiny/commit.md", ".tiny/blocked.md", ".tiny/repro"]) fs.rmSync(path.join(dir, file), { force: true, recursive: true });
	const state = { bug, stage: 1, files: dirty(dir), head: head(dir) };
	write(stateFile(dir), JSON.stringify(state));
	return next(at, state);
}

/** Check the stage the model just finished. */
export async function checkTdd() {
	const at = place();
	const { dir, blocked } = at;
	const state = readJson(stateFile(dir), {});
	if (!state.bug) throw new Stop('No bug is being fixed here. Start with: tiny tdd "the bug"');
	const question = read(blocked).trim();
	if (question) {
		fs.rmSync(blocked);
		return { status: "blocked", message: `The model needs your answer:\n${tail(question, 1500)}` };
	}
	const result = state.stage === 1 ? await checkRed(at, state) : await checkGreen(at, state);
	return typeof result === "string" ? { status: "failed", message: result } : result;
}

async function checkRed(at, state) {
	const { dir } = at;
	const text = read(path.join(dir, PROOF));
	if (!text) return `${PROOF} was not written.`;
	let proof;
	try {
		proof = JSON.parse(text);
	} catch (error) {
		return `${PROOF} is not valid JSON: ${error.message}`;
	}
	const { test, files = [], expect, impractical } = proof ?? {};
	if (!Array.isArray(files) || files.some((f) => typeof f !== "string")) return `"files" must be a list of paths.`;
	// In a subfolder of the project, the model may mean its own folder. Then its command runs there too.
	const exists = (from) => files.every((f) => fs.existsSync(path.resolve(from, f)));
	const from = files.length && !exists(dir) && exists(process.cwd()) ? process.cwd() : dir;
	const names = files.map((f) => path.relative(dir, path.resolve(from, f)));
	const missing = names.filter((f) => f.startsWith("..") || !fs.existsSync(path.join(dir, f)));
	if (missing.length) return `These files do not exist in the project: ${missing.join(", ")}`;
	const folders = names.filter((f) => !fs.statSync(path.join(dir, f)).isFile());
	if (folders.length) return `"files" must name files, not folders: ${folders.map((f) => f || ".").join(", ")}`;
	const other = (changedSince(dir, state) ?? []).filter((f) => !names.includes(f));
	if (other.length) return `Stage 1 only adds a test. Undo your changes to ${other.join(", ")}, or add the file to "files" if it is part of the test.`;

	if (!test) {
		if (typeof impractical !== "string" || impractical.trim().length < 15) return `${PROOF} needs "test", or the reason in "impractical" why no test and no script can show the bug.`;
		return advance(at, state, { impractical, locked: {} });
	}
	if (typeof test !== "string") return `"test" must be one command.`;
	if (!names.length && !impractical) return `"files" must name the test file you wrote. If a test is impractical, give the reason in "impractical".`;
	const { proven, output } = await proves(from, test);
	if (!proven) return `The test must fail while the bug exists, but this command ${/does not exist$/.test(output) ? "cannot run" : "passed or could not run"}: ${test}\n${tail(output)}`;
	if (typeof expect !== "string" || flat(expect).length < 5) return `"expect" needs a piece of the failure output that shows the bug. The output was:\n${tail(output)}`;
	if (WEAK.test(flat(expect))) return `"${expect}" does not show the bug: either the test itself is broken, or any failure would print it. Fix the test, or copy the part of the output that shows the wrong behavior. The output was:\n${tail(output)}`;
	if (!flat(output).includes(flat(expect))) return `The test fails, but its output does not contain your "expect" text, so it may fail for another reason. The output was:\n${tail(output)}`;
	return advance(at, state, { test, from: path.relative(dir, from), expect, impractical, output: tail(output, 2000), locked: Object.fromEntries([...names, ...reproScripts(dir)].map((f) => [f, hash(dir, f)])) });
}

function advance(at, state, found) {
	const after = { ...state, ...found, stage: 2, atRed: dirty(at.dir) };
	write(stateFile(at.dir), JSON.stringify(after));
	const message = found.test ? `The test fails because of the bug: ${flat(found.expect).slice(0, 200)}` : `There is no failing test. ${found.impractical}`;
	return { ...next(at, after), message };
}

async function checkGreen(at, state) {
	const { dir, repo } = at;
	const edited = Object.entries(state.locked).filter(([f, before]) => hash(dir, f) !== before).map(([f]) => f);
	if (edited.length) return `The test may not change once it has been seen to fail. Restore ${edited.join(", ")} to how it was, and fix the code instead.`;
	if (state.atRed && head(dir) === state.head && !changedSince(dir, { files: state.atRed })?.length) return "The code was not changed, so the bug is not fixed yet.";
	// Look before the checks run, since they may write files too.
	const changed = changedSince(dir, state);
	const suite = suiteOf(at);
	for (const command of new Set([state.test, suite].filter(Boolean))) {
		const { code, output } = await shell(command, command === state.test ? path.join(dir, state.from ?? "") : dir);
		if (code !== 0) return `Command failed with exit code ${code}: ${command}\n${tail(output)}`;
	}
	let committed;
	if (repo) {
		try {
			committed = commitFiles(dir, changed ?? [], commitMessage(dir, state.bug.split("\n")[0].slice(0, 72))).commit;
		} catch (error) {
			return `The checks pass, but the commit failed. The message comes from .tiny/commit.md. ${error.message}`;
		}
	}
	for (const file of [stateFile(dir), path.join(dir, PROOF), path.join(dir, ".tiny", "commit.md")]) fs.rmSync(file, { force: true });
	endPause(dir);
	const evidence = state.test
		? `Before the fix, \`${state.test}\` failed with: ${flat(state.expect).slice(0, 200)}\nAfter it, the command passes${suite ? ", and so does the full suite" : ". No full test suite was found"}.${state.impractical ? `\nIt is a script and not a lasting test: ${state.impractical}` : ""}`
		: `No test showed the bug before the fix: ${state.impractical}\n${suite ? "Only the full suite was run, and it passes. " : "Nothing was run. "}Check the fix yourself.`;
	return { status: "done", message: `The bug is fixed.\n${evidence}${committed ? `\nCommitted ${committed}.` : ""}` };
}
