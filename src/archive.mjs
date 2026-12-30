import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.mjs";
import { gitCli, pullRequestState } from "./forge.mjs";
import { Run } from "./run.mjs";
import { changeDir, openspec } from "./spec.mjs";
import { git, read, Stop, tryGit } from "./util.mjs";

/** Every "capability > requirement > scenario" in the main specs. */
export function scenarios(repo) {
	const root = path.join(repo, "openspec", "specs");
	const found = new Set();
	if (!fs.existsSync(root)) return found;
	for (const file of fs.readdirSync(root, { recursive: true }).filter((f) => f.endsWith("spec.md"))) {
		let requirement = "";
		for (const line of read(path.join(root, file)).split("\n")) {
			requirement = /^### Requirement:\s*(.+?)\s*$/.exec(line)?.[1] ?? requirement;
			const scenario = /^#### Scenario:\s*(.+?)\s*$/.exec(line)?.[1];
			if (scenario) found.add(`${path.dirname(file)} > ${requirement} > ${scenario}`);
		}
	}
	return found;
}

function unmerged(repo, change) {
	const prs = Run.list(repo).map((id) => new Run(repo, id).state).filter((s) => s.change === change).flatMap((s) => s.prs ?? []).filter((r) => /^https?:/.test(r));
	const cli = prs.length ? gitCli(loadConfig(repo), repo) : undefined;
	const open = [];
	for (const url of prs) {
		const state = pullRequestState(cli, repo, url);
		if (state !== "merged") open.push(state ? `${url} is ${state}` : `${url} could not be checked`);
	}
	return { open, known: prs.length > 0 };
}

/** Merge a finished change into the main specs. Leaves the result uncommitted for the user to read. */
export function archive(repo, change, { force = false } = {}) {
	if (!/^[\w.-]+$/.test(change) || change === "archive" || !fs.existsSync(changeDir(repo, change))) {
		throw new Stop(`There is no change called "${change}" in openspec/changes/. If its pull request was just merged, pull first.`);
	}
	const inGit = tryGit(repo, "rev-parse", "--git-dir");
	if (inGit && git(repo, "status", "--porcelain", "--", "openspec")) throw new Stop("openspec/ has uncommitted changes. Commit them first, so the archive can be reviewed and undone on its own.");
	const { open, known } = unmerged(repo, change);
	if (open.length && !force) throw new Stop(`Not archiving before the work is merged:\n${open.map((o) => `- ${o}`).join("\n")}\nTo archive anyway, add --force.`);

	// `openspec archive` needs --yes to run unattended, and that also skips its own check for open tasks.
	const entry = openspec(repo, "list").changes?.find((c) => c.name === change);
	if (!entry) throw new Stop(`openspec does not list ${change} as an active change.`);
	const left = entry.totalTasks - entry.completedTasks;
	if (left !== 0 && !force) throw new Stop(`${change} still has ${left} open task(s). Finish them, or add --force.`);

	const before = scenarios(repo);
	const result = openspec(repo, "archive", change, "--yes");
	const errors = (result.status ?? []).filter((s) => s.severity === "error");
	if (!result.archive) throw new Stop(`openspec did not archive ${change}:\n${errors.map((e) => `- ${e.message} ${e.fix ?? ""}`).join("\n")}`);

	const after = scenarios(repo);
	const lost = [...before].filter((s) => !after.has(s));
	const added = [...after].filter((s) => !before.has(s));
	const bad = (openspec(repo, "validate", "--specs", "--strict").items ?? []).filter((i) => !i.valid);
	console.log(`Archived ${change}. Main specs: ${added.length} scenario(s) added, ${lost.length} gone.`);
	if (!known) console.log("No Tiny pull request is on record for this change, so whether it was merged was not checked.");
	if (lost.length) console.log(`\nCHECK: these scenarios are no longer in the main specs. OpenSpec's merge can drop or rename them by mistake:\n${lost.map((s) => `- ${s}`).join("\n")}`);
	if (bad.length) console.log(`\nCHECK: these main specs no longer validate:\n${bad.map((i) => `- ${i.id}: ${i.issues.map((x) => x.message).join(" ")}`).join("\n")}`);
	if (inGit) console.log(`\nNothing is committed. Review with: git status openspec && git diff openspec\nTo undo: git restore openspec, then delete the new files git status lists.`);
	if (lost.length || bad.length) process.exitCode = 2;
}
