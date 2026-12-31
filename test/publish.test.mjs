import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { parseTiny } from "../src/args.mjs";
import { SKILLS } from "../src/publish.mjs";
import { applyProposal } from "../src/retro.mjs";
import { skillText } from "../src/run.mjs";
import { hasPi, ROOT, rpc, world } from "./helpers.mjs";

const packaged = (name) => fs.readFileSync(path.join(ROOT, "skills", name), "utf8");

async function project(t) {
	const w = await world(t);
	const at = (file) => path.join(w.repo, file);
	return {
		...w, at,
		get: (file) => fs.readFileSync(at(file), "utf8"),
		put: (file, text) => (fs.mkdirSync(path.dirname(at(file)), { recursive: true }), fs.writeFileSync(at(file), text)),
	};
}

test("publish: lists without names, and copies whole skills to the folder asked for", async (t) => {
	const w = await project(t);
	assert.match(await w.tiny("publish"), /tiny-plan +-\n/);
	assert.ok(!fs.existsSync(w.at(".agents")), "listing writes nothing");
	await w.tiny("publish", "plan", "tiny-council");
	assert.equal(w.get(".agents/skills/tiny-plan/SKILL.md"), packaged("tiny-plan/SKILL.md"));
	assert.equal(w.get(".agents/skills/tiny-council/judge.md"), packaged("tiny-council/judge.md"));
	assert.match(await w.tiny("publish"), /tiny-plan +\.agents\/skills, up to date/);
	await w.tiny("publish", "--all", "--to", ".claude");
	assert.deepEqual(fs.readdirSync(w.at(".claude/skills")).sort(), SKILLS);
	await assert.rejects(w.tiny("publish", "nope"), /no skill "nope"/);
	await assert.rejects(w.tiny("publish", "plan", "--to", "elsewhere"), /--to must be one of/);
	await assert.rejects(w.tiny("publish", "--force"), /Say which skills/);
});

test("publish: again updates what nobody edited, and keeps what the project changed", async (t) => {
	const w = await project(t);
	await w.tiny("publish", "council");
	const dir = ".agents/skills/tiny-council";
	const record = JSON.parse(w.get(`${dir}/.published.json`));
	// As if an older Tiny had published these two, and the project then edited the second.
	const { createHash } = await import("node:crypto");
	const old = createHash("sha1").update("OLD\n").digest("hex");
	w.put(`${dir}/.published.json`, JSON.stringify({ ...record, "judge.md": old, "frame.md": old }));
	w.put(`${dir}/judge.md`, "OLD\r\n");
	w.put(`${dir}/frame.md`, "MINE");
	w.put(`${dir}/graft.md`, "ALSO MINE");
	assert.match(await w.tiny("publish"), /tiny-council +\.agents\/skills, edited here, and Tiny has a newer version/);
	for (let i = 0; i < 2; i++) {
		const out = await w.tiny("publish", "council");
		assert.match(out, /Kept your \S+frame\.md\. Tiny has a newer version\. To compare: diff/, "it says so every time");
		assert.match(out, /Kept your \S+graft\.md$/m);
	}
	assert.equal(w.get(`${dir}/judge.md`), packaged("tiny-council/judge.md"));
	assert.equal(w.get(`${dir}/frame.md`), "MINE");
	await w.tiny("publish", "council", "--force");
	assert.equal(w.get(`${dir}/frame.md`), packaged("tiny-council/frame.md"));
});

test("publish: never writes through a link", async (t) => {
	const w = await project(t);
	w.put("elsewhere/SKILL.md", "THEIRS");
	fs.mkdirSync(w.at(".agents/skills"), { recursive: true });
	fs.symlinkSync(w.at("elsewhere"), w.at(".agents/skills/tiny-plan"));
	assert.match(await w.tiny("publish", "plan", "--force"), /Skipped \S+tiny-plan: it is a link/);
	assert.equal(w.get("elsewhere/SKILL.md"), "THEIRS");
});

test("publish: background runs and retro use the published copy, and a private edit moves into it", async (t) => {
	const w = await project(t);
	w.put(".tiny/skills/plan.md", "# Plan\n\nPRIVATE\n");
	w.put(".tiny/skills/spec/openspec.md", "PRIVATE SIDE FILE\n");
	assert.match(await w.tiny("publish", "plan", "spec"), /tiny-plan, with the edits from \.tiny\/skills/);
	const file = w.at(".agents/skills/tiny-plan/SKILL.md");
	assert.match(fs.readFileSync(file, "utf8"), /^---\nname: tiny-plan\n[\s\S]*---\n+# Plan\n\nPRIVATE\n$/);
	assert.ok(!fs.existsSync(w.at(".tiny/skills/plan.md")));
	assert.equal(skillText(w.repo, "plan"), "# Plan\n\nPRIVATE\n");
	assert.equal(skillText(w.repo, "spec/openspec"), "PRIVATE SIDE FILE\n");
	await w.tiny("publish", "plan");
	assert.equal(skillText(w.repo, "plan"), "# Plan\n\nPRIVATE\n", "publishing again keeps it");

	const edit = applyProposal(w.repo, { target: "skill:plan", find: "PRIVATE", text: "LEARNED" });
	assert.equal(edit.file, file);
	assert.match(edit.text, /^---\nname: tiny-plan\n[\s\S]*LEARNED/, "the frontmatter stays");
	w.put(".tiny/skills/plan.md", "STILL FIRST");
	assert.equal(skillText(w.repo, "plan"), "STILL FIRST");
	assert.match(await w.tiny("publish", "plan", "--force"), /private edit in \.tiny\/skills\/plan\.md still comes before/);
});

test("publish: /tiny publish takes only skills, so a goal that starts with the word stays a goal", () => {
	for (const name of SKILLS) assert.equal(parseTiny(`publish ${name}`).kind, "command", name);
	assert.deepEqual(parseTiny("publish plan review --to .claude"), { kind: "command", args: ["publish", "plan", "review", "--to", ".claude"] });
	assert.equal(parseTiny("publish").kind, "command");
	assert.equal(parseTiny("publish the docs site").kind, "flow");
});

/** A project with an edited tiny-plan, in a folder that pi does not read itself, so this shows that Tiny finds it. */
async function published(t, trusted) {
	const w = await project(t);
	await w.tiny("setup", "--planner", "stub/stub@65536", "--workhorse", "stub/stub@65536");
	await w.tiny("publish", "plan", "--to", ".claude");
	const file = ".claude/skills/tiny-plan/SKILL.md";
	w.put(file, `${w.get(file)}\nPUBLISHED-EDIT\n`);
	fs.writeFileSync(path.join(w.env.PI_CODING_AGENT_DIR, "trust.json"), JSON.stringify({ [w.repo]: trusted }));
	const pi = rpc(t, w, (e) => e.options?.find((o) => /^Apply to /.test(o)) ?? e.options?.[0]);
	pi.send("/skill:tiny-plan add slugify");
	await pi.until(/Next: \/skill:tiny-spec/);
	const prompt = w.stub.calls.find((c) => /^<skill name="tiny-plan"/.test(c.prompt)).prompt;
	return { w, file, pi, prompt };
}

test("pi: a step uses the published skill, and retro edits it in place", { skip: !hasPi, timeout: 90_000 }, async (t) => {
	const { w, file, pi, prompt } = await published(t, true);
	assert.match(prompt, /PUBLISHED-EDIT/);
	pi.send("/skill:tiny-retro");
	await pi.until(/Applied 1 of 1/);
	assert.match(w.get(file), /^---\nname: tiny-plan[\s\S]*EDITED-BY-RETRO/);
	assert.ok(!fs.existsSync(w.at(".tiny/skills")));
});

test("pi: a published skill is not used in a project that the user does not trust", { skip: !hasPi, timeout: 90_000 }, async (t) => {
	const { prompt } = await published(t, false);
	assert.doesNotMatch(prompt, /PUBLISHED-EDIT/);
});

const hasOpenspec = spawnSync("openspec", ["--version"]).status === 0;
for (const trusted of [true, false]) {
	test(`pi: the handoff and OpenSpec texts are ${trusted ? "the published ones" : "Tiny's own without trust"}`, { skip: !(hasPi && hasOpenspec), timeout: 90_000 }, async (t) => {
		const w = await project(t);
		w.env.OPENSPEC_TELEMETRY = "0";
		await w.tiny("setup", "--planner", "stub/stub@65536", "--workhorse", "stub/stub@65536", "--spec", "openspec");
		await w.tiny("publish", "handoff", "spec");
		const change = (file, from) => w.put(file, w.get(file).replace(from, `${from}\n\nPUBLISHED-EDIT\n`));
		change(".agents/skills/tiny-handoff/SKILL.md", "# Handoff");
		change(".agents/skills/tiny-spec/openspec.md", "# Write one OpenSpec artifact");
		w.put(".tiny/plan.md", "## Goal\nAdd slugify\n\n## Approach\nPLAN-DETAIL");
		fs.writeFileSync(path.join(w.env.PI_CODING_AGENT_DIR, "trust.json"), JSON.stringify({ [w.repo]: trusted }));
		const pi = rpc(t, w);
		pi.send("/skill:tiny-spec");
		await pi.until(/add-slugify is written and valid/);
		pi.send("/skill:tiny-handoff now do titles");
		await pi.until(/Handoff saved/);
		const spec = w.stub.calls.find((c) => c.prompt.startsWith("# Write one OpenSpec artifact"));
		const handoff = w.stub.calls.find((c) => c.prompt.startsWith("## Conversation History"));
		assert.match(handoff.system, /# Handoff/);
		assert.deepEqual([spec.prompt, handoff.system].map((s) => s.includes("PUBLISHED-EDIT")), [trusted, trusted]);
	});
}
