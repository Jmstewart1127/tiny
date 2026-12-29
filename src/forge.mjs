import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { Stop, tail, tryGit } from "./util.mjs";

/*
 * The command line tool that opens pull requests.
 *   create({ title, bodyFile, branch, base })  arguments that open a draft
 *   view(url)                                  arguments that print its state as JSON
 */
const KNOWN = {
	gh: {
		create: ({ title, bodyFile, branch, base }) => ["pr", "create", "--draft", "--title", title, "--body-file", bodyFile, "--head", branch, ...(base ? ["--base", base] : [])],
		view: (url) => ["pr", "view", url, "--json", "state"],
	},
	glab: {
		create: ({ title, bodyFile, branch, base }) => ["mr", "create", "--draft", "--title", title, "--description-file", bodyFile, "--source-branch", branch, ...(base ? ["--target-branch", base] : []), "--yes"],
		// glab takes an id here, not a link.
		view: (url) => ["mr", "view", /\/merge_requests\/(\d+)/.exec(url)?.[1] ?? url, "--output", "json"],
	},
};

export function checkGitCli(value) {
	const custom = value && typeof value === "object" && typeof value.create === "string" && value.create.trim();
	if (custom || value === "auto" || KNOWN[path.basename(String(value))]) return;
	throw new Stop(`"gitCli" must be "auto", "gh", "glab", or { "create": "a command" } for any other tool. Each tool has its own options, so its name alone is not enough.`);
}

/** The tool for this repository. "auto" picks it from the address of the origin remote. */
export function gitCli(config, dir) {
	const { gitCli: value } = config;
	if (typeof value === "object") return { name: "your create command", custom: value };
	if (value !== "auto") return { name: value, ...KNOWN[path.basename(value)] };
	const remote = tryGit(dir, "remote", "get-url", "origin") ?? "";
	const host = /^(?:\w+:\/\/)?(?:[^@/]*@)?([^/:]+)[/:]/.exec(remote)?.[1]?.toLowerCase() ?? "";
	const name = host.includes("github") ? "gh" : host.includes("gitlab") ? "glab" : undefined;
	if (!name) {
		throw new Stop(`Tiny cannot tell which tool opens pull requests for ${host || "this origin remote"}. In this project, run: tiny setup --project --git-cli gh (or glab). For another tool, use --pr-command. To keep the branch local instead, use --ship branch.`);
	}
	return { name, ...KNOWN[name] };
}

export function signedIn({ name, custom }) {
	if (custom) return true;
	return spawnSync(name, ["auth", "status"], { stdio: "ignore" }).status === 0;
}

export function installed({ name, custom }) {
	return !!custom || !spawnSync(name, ["--version"], { stdio: "ignore" }).error;
}

/** Custom commands get their values as environment variables, so a title cannot be read as shell code. */
const runCustom = (command, cwd, vars) => execFileSync("/bin/sh", ["-c", command], { cwd, env: { ...process.env, ...vars }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** Open a draft pull request. Returns its link, or what the tool printed when there is no link in it. */
export function openPullRequest(cli, cwd, pr) {
	const output = cli.custom
		? runCustom(cli.custom.create, cwd, { TINY_TITLE: pr.title, TINY_BODY_FILE: pr.bodyFile, TINY_BRANCH: pr.branch, TINY_BASE: pr.base ?? "" })
		: execFileSync(cli.name, cli.create(pr), { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	return /https?:\/\/[^\s"'<>]+/.exec(output)?.[0] ?? `Pull request opened for ${pr.branch}. ${tail(output.trim(), 300)}`;
}

/** The state in lower case, such as "open" or "merged". Undefined when it cannot be checked. */
export function pullRequestState(cli, cwd, url) {
	try {
		if (cli.custom) return cli.custom.state ? runCustom(cli.custom.state, cwd, { TINY_PR_URL: url }).trim().toLowerCase() : undefined;
		const output = execFileSync(cli.name, cli.view(url), { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
		return JSON.parse(output).state?.toLowerCase();
	} catch {
		return undefined;
	}
}
