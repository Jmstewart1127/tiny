/** Finds tasks whose test passes before any work is done, and so cannot show that the work was done. */
import crypto from "node:crypto";
import path from "node:path";
import { dirty, head } from "./files.mjs";
import { FRAMEWORKS } from "./spec.mjs";
import { readJson, shell, write } from "./util.mjs";

const TIMEOUT_MS = 2 * 60_000;
const record = (dir) => path.join(dir, ".tiny", "weak-tests.json");

/** The code as it is now. The spec does not count, since that is what gets corrected. */
function codeState(dir) {
	const files = Object.entries(dirty(dir) ?? {}).filter(([f]) => !f.startsWith("openspec/"));
	return crypto.createHash("sha1").update(JSON.stringify([head(dir), files])).digest("hex");
}

/**
 * Run the test of each open task on the code as it is. Returns { message } when some pass already, but only once for the same code:
 * a refactoring or a last check of everything can have no test that fails first, so the second time the model's choice stands.
 */
export async function weakTests({ dir }, change) {
	const tasks = FRAMEWORKS[change ? "openspec" : "tiny"].tasks({ state: { change } }, dir).filter((t) => !t.done && t.test);
	const told = readJson(record(dir), {}).code === codeState(dir);
	const passed = [];
	for (const test of new Set(tasks.map((t) => t.test))) {
		if ((await shell(test, dir, TIMEOUT_MS)).code === 0) passed.push(test);
	}
	// Taken after the tests, which may write files too.
	write(record(dir), JSON.stringify({ code: codeState(dir), passed }));
	const weak = tasks.filter((t) => passed.includes(t.test));
	if (!weak.length || told) return {};
	return {
		message: [
			"These tests pass already, before any work is done, so they cannot show that their task was done:",
			weak.map((t) => `- ${t.id}: \`${t.test}\``).join("\n"),
			`Change each one so that it fails now, and passes once the task is done. If the task adds a test to a file that exists, look for that test by its name first: \`grep -q "name of the new test" path/to/the/test/file && ${weak[0].test}\`. Say in the task which name the new test must have. Do not only filter by name, since many test runners pass when nothing matches.`,
			"Leave a test as it is only when nothing can fail beforehand, such as for a refactoring or a last check of everything. Do not write code.",
		].join("\n\n"),
	};
}

/** True when this test passed before the work began. */
export const wasWeak = (dir, test) => !!test && (readJson(record(dir), {}).passed ?? []).includes(test);
