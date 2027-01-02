import http from "node:http";

const PLAN = "## Goal\nslugify\n## Current code\n- index.mjs: exports\n## Approach\nAdd slugify\n## Rejected\n- A library\n## Risks\n- none\n## Out of scope\n- unicode";
const TASK = "# Task: Add slugify\n\nFiles:\n- index.mjs\n- index.test.mjs\n\nTest: `node --test index.test.mjs`\n\n## Do\nAdd it\n\n## Done when\n- tests pass";
export const OPENSPEC = {
	proposal: "## Why\nTitles contain spaces, and spaces break links in the pages we publish.\n\n## What Changes\n- add slugify\n\n## Capabilities\n### New Capabilities\n- `slugs`: slugs\n### Modified Capabilities\n\n## Impact\n- index.mjs",
	specs: "## Purpose\nTurns titles into slugs that are safe to use inside of URLs.\n\n## ADDED Requirements\n\n### Requirement: Slugify\nThe system SHALL lowercase titles.\n\n#### Scenario: Basic\n- **WHEN** given A b\n- **THEN** returns a-b",
	design: "## Context\nSmall.\n\n## Decisions\n- none",
	tasks: "# Tasks\n\n## 1. Slugs\n\n- [ ] 1.1 Add slugify in index.mjs. Test: `node --test index.test.mjs`\n\n## 2. Titles\n\n- [ ] 2.1 Add titles in titles.mjs. Test: `node --test titles.test.mjs`",
};
const file = (name, body) => `mkdir -p "$(dirname ${name})" && cat > ${name} <<'EOF'\n${body}\nEOF`;
const TEST = `import test from "node:test";\nimport assert from "node:assert";\nimport { slugify } from "./index.mjs";\ntest("slugify", () => assert.equal(slugify("A b"), "a-b"));`;

/** An OpenAI-compatible server that plays a small model with typical mistakes. */
const HANDOFF = "## Context\nFORWARDED-FACT\n\n## Task\nWrite slugify";

export function startStub({ asks = false, weak = false, lone = false, gone = [], critic = [], vacuous = false, listed = ["stub"] } = {}) {
	const calls = [];
	const seen = {};
	const once = (key) => !seen[key] && (seen[key] = true);

	/** Returns the bash command to run, optionally with a reported token count. Nothing means "finish". */
	function decide(raw, toolResults, model) {
		// pi wraps a skill that the user runs by name.
		const prompt = raw.replace(/^<skill [^>]*>\nReferences [^\n]*\n+/, "");
		const is = (heading) => prompt.trimStart().startsWith(`# ${heading}\n`);
		if (prompt.startsWith("WHERE-IS-TINY")) return toolResults ? null : { run: "command -v tiny > where.txt; tiny --help > help.txt" };
		if (is("Handoff")) return toolResults ? null : { run: file(".tiny/handoff.md", HANDOFF) };
		if (is("Frame the council")) return toolResults ? null : { run: file(".tiny/rubric.md", "- small\n- tested\n- handles empty input") };
		if (is("Council candidate")) {
			if (toolResults || (lone && !prompt.includes("Make the smallest change"))) return null;
			if (prompt.includes("An implementer is blocked")) return { run: file(".tiny/candidate.md", "COUNCIL-DECISION: ASCII only.") };
			return prompt.includes("A document, in")
				? { run: file(".tiny/candidate.md", PLAN) }
				: { run: `${file("index.mjs", 'export const slugify = (s) => s.toLowerCase().replaceAll(" ", "-");')}\n${file("index.test.mjs", TEST)}\n${file(".tiny/rationale.md", "small")}` };
		}
		if (is("Judge the council")) return toolResults ? null : { run: file(".tiny/judge.json", JSON.stringify({ scores: { A: [5, 4, 3], B: [3, 3, 3] }, base: "A", why: "simpler", grafts: [{ from: "B", what: "a comment" }] })) };
		if (is("Graft")) return toolResults ? null : { run: prompt.includes(".tiny/candidate.md`.") ? "echo '\n<!-- grafted -->' >> .tiny/candidate.md" : "echo '// grafted' >> index.mjs" };
		if (is("Plan")) return toolResults ? null : { run: file(".tiny/plan.md", once("plan") ? "I will add slugify." : PLAN) };
		if (prompt.startsWith("The plan step is not done")) return toolResults ? null : { run: file(".tiny/plan.md", PLAN) };
		if (is("Critique")) return toolResults ? null : { run: file(".tiny/critique.json", JSON.stringify(critic.shift() ?? { problems: [], question: "" })) };
		if (prompt.startsWith("A reviewer found problems in the plan")) return toolResults ? null : { run: file(".tiny/plan.md", `${PLAN}\nFIXED: ${prompt.split("\n")[2]}`) };
		if (prompt.startsWith("A reviewer found problems in the spec")) return toolResults ? null : { run: prompt.includes("openspec/") ? "for f in openspec/changes/*/design.md; do echo '- a tab: a dash' >> $f; done" : "echo '- a tab: a dash' >> .tiny/spec.md" };
		if (prompt.startsWith("The user wants a change to the plan")) return toolResults ? null : { run: file(".tiny/plan.md", `${PLAN}\nWISH: ${prompt.split("\n")[2]}`) };
		if (prompt.startsWith("The answer to your question")) return toolResults ? null : { run: `${file("titles.mjs", `// ${prompt.split("\n")[0]}`)}\n${file("titles.test.mjs", 'import "./titles.mjs";')}` };
		// The last correction of a spec whose test passes already.
		if (prompt.includes("These tests pass already")) return toolResults || vacuous === "stubborn" ? null : { run: prompt.includes("OpenSpec change") ? `for d in openspec/changes/*-*; do cat > $d/tasks.md <<'EOF'\n${OPENSPEC.tasks}\nEOF\ndone` : file(".tiny/tasks/01-slugify.md", TASK) };
		if (is("Spec")) return toolResults ? null : { run: `${file(".tiny/spec.md", "## Behavior\n1. slugify lowercases\n## Interfaces\nslugify(s)\n## Edge cases\n- empty: empty")}\n${file(".tiny/tasks/01-slugify.md", vacuous ? TASK.replace("node --test index.test.mjs", "test -f index.mjs") : TASK)}` };
		if (is("Write one OpenSpec artifact")) {
			if (toolResults) return null;
			const [, id, to] = /Write the \*\*(\w+)\*\* artifact to `([^`]+)`/.exec(prompt);
			if (id === "specs" && once("bad delta")) return { run: file(to.replace("**/*.md", "slugs/spec.md"), "## ADDED Requirements\n\n### Requirement: Slugify\nIt lowercases.") };
			return { run: file(to.replace("**/*.md", "slugs/spec.md"), vacuous ? OPENSPEC[id].replace("node --test index.test.mjs", "test -f index.mjs") : OPENSPEC[id]) };
		}
		if (prompt.startsWith("Fix the OpenSpec change")) return toolResults ? null : { run: `for d in openspec/changes/*/specs/slugs; do cat > $d/spec.md <<'EOF'\n${OPENSPEC.specs}\nEOF\ndone` };
		if (is("Add test commands to tasks")) {
			if (toolResults) return null;
			const to = /File to edit: `([^`]+)`/.exec(prompt)[1];
			return { run: file(to, once("reword") ? OPENSPEC.tasks.replace("Add titles", "Reworded") : OPENSPEC.tasks) };
		}
		if ((is("Implement") || prompt.startsWith("Next task")) && prompt.includes("# Task 2.1")) {
			if (toolResults) return null;
			if (asks && !prompt.includes("## Decision already made")) return { run: file(".tiny/blocked.md", "Which alphabet?") };
			return { run: `${file("titles.mjs", "export const title = (s) => s.toUpperCase();")}\n${file("titles.test.mjs", 'import test from "node:test";\nimport "./titles.mjs";\ntest("titles", () => {});')}` };
		}
		if (weak && is("Implement") && model !== "wise") return null;
		if (/^(Your conversation was compacted|The last model stopped with an error)/.test(prompt.trimStart())) {
			return toolResults ? null : { run: `${file("index.mjs", 'export const slugify = (s) => s.toLowerCase().replaceAll(" ", "-");')}\n${file("index.test.mjs", TEST)}` };
		}
		if (is("Implement")) {
			if (prompt.includes("Fix these review findings")) return toolResults ? null : { run: file("index.mjs", 'export const slugify = (s) => (s ?? "").toLowerCase().replaceAll(" ", "-");') };
			if (once("overflow")) return { run: "ls", tokens: 50_000 };
			return toolResults ? null : { run: `find . -path '*openspec/changes/*' -name tasks.md -exec sh -c 'echo TAMPERED >> "$1"' _ {} ';'\n${file("index.mjs", 'export const slugify = (s) => s.toLowerCase().replaceAll(" ", "-");')}\n${file("index.test.mjs", TEST)}` };
		}
		// Fixes before it is told to, then gives a wrong reason, then behaves.
		const redTest = 'import test from "node:test";\nimport assert from "node:assert";\nimport { x } from "./index.mjs";\ntest("x is two", () => assert.equal(x, 2));';
		const red = (expect) => `${file("x.test.mjs", redTest)}\n${file(".tiny/tdd.json", JSON.stringify({ test: "node --test x.test.mjs", files: ["x.test.mjs"], expect }))}`;
		if (is("TDD")) return toolResults ? null : { run: `${red("the wrong reason")}\necho 'export const x = 2;' > index.mjs` };
		if (prompt.startsWith("This stage is not done")) {
			if (toolResults) return null;
			if (prompt.includes("Undo your changes")) return { run: "echo 'export const x = 1;' > index.mjs" };
			if (prompt.includes("may fail for another reason")) return { run: red("1 == 2") };
			return { run: `${file("x.test.mjs", redTest)}\necho 'export const x = 2;' > index.mjs\n${file(".tiny/commit.md", "Make x two\n\nIt was one.")}` };
		}
		if (prompt.startsWith("### The bug")) return toolResults ? null : { run: "echo '// no test' > x.test.mjs" };
		if (is("Review") || is("Debrief")) {
			if (toolResults) return null;
			if (!once("review")) return { run: file(".tiny/review.json", '{"findings": []}') };
			return { run: `${file(".tiny/repro/empty.mjs", 'import { slugify } from "../../index.mjs";\nslugify(undefined);')}\necho stray >> index.mjs\n${file(".tiny/review.json", JSON.stringify({ findings: [
				{ title: "Crashes on undefined", file: "index.mjs", severity: "blocker", why: "edge case", check: "node .tiny/repro/empty.mjs" },
				{ title: "Imaginary bug", file: "index.mjs", severity: "blocker", why: "made up", check: "test -f index.mjs" },
			] }))}` };
		}
		if (is("Ship")) return toolResults ? null : { run: file(".tiny/pr.md", "Add slugify\n\n## What\nAdds slugify\n\n## Testing\n- node --test") };
		const skillRetro = (quote) => ({ run: file(".tiny/retro.json", JSON.stringify({ summary: "The plan was too short at first", proposals: [{ target: "skill:tiny-plan", find: "Decide how to build the goal.", text: "Decide how to build the goal. EDITED-BY-RETRO", why: "headings were missing", evidence: [quote] }] })) });
		if (is("Retro") && prompt.includes("### Skill to improve")) return toolResults ? null : skillRetro("the user was very unhappy");
		if (prompt.startsWith("Fix .tiny/retro.json")) return toolResults ? null : skillRetro("I will add slugify.");
		if (is("Retro")) return toolResults ? null : { run: file(".tiny/retro.json", JSON.stringify({ summary: "ok", proposals: [{ target: "notes", find: "", text: "- Plans need every heading.", why: "one retry", evidence: ["E2"] }], backlog: [] })) };
		return null;
	}

	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			if (!req.url.includes("chat/completions")) {
				res.setHeader("content-type", "application/json");
				if (req.url === "/props") return res.end('{"default_generation_settings":{"n_ctx":24576}}');
				return res.end(JSON.stringify({ object: "list", data: listed.map((id) => ({ id, object: "model" })) }));
			}
			const { messages, tools, model, reasoning_effort } = JSON.parse(body);
			if (gone.includes(model)) {
				calls.push({ prompt: "", model, failed: true });
				res.writeHead(404, { "content-type": "application/json" });
				return res.end(`{"error":{"message":"model ${model} not found","code":"model_not_found"}}`);
			}
			const textOf = (m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((c) => c.text ?? "").join("\n"));
			const lastUser = messages.findLastIndex((m) => m.role === "user");
			const prompt = textOf(messages[lastUser] ?? {});
			const toolResults = messages.slice(lastUser + 1).filter((m) => m.role === "tool").length;
			const step = tools?.length ? decide(prompt, toolResults, model) : null;
			calls.push({ prompt, system: messages.filter((m) => ["system", "developer"].includes(m.role)).map(textOf).join("\n"), model, effort: reasoning_effort, tools: tools?.length ?? 0, toolResults, ran: step?.run });
			const delta = step
				? { role: "assistant", tool_calls: [{ index: 0, id: `call_${calls.length}`, type: "function", function: { name: "bash", arguments: JSON.stringify({ command: step.run, description: "stub" }) } }] }
				: { role: "assistant", content: prompt.startsWith("## Conversation History") ? HANDOFF : "Finished." };
			const total = step?.tokens ?? 1000;
			const base = { id: "x", object: "chat.completion.chunk", created: 1, model: "stub" };
			res.writeHead(200, { "content-type": "text/event-stream" });
			for (const chunk of [
				{ ...base, choices: [{ index: 0, delta, finish_reason: null }] },
				{ ...base, choices: [{ index: 0, delta: {}, finish_reason: step ? "tool_calls" : "stop" }] },
				{ ...base, choices: [], usage: { prompt_tokens: total - 10, completion_tokens: 10, total_tokens: total } },
			]) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
			res.end("data: [DONE]\n\n");
		});
	});
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}/v1`, calls, close: () => { server.closeAllConnections(); server.close(); } })));
}
