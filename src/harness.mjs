import { spawn } from "node:child_process";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { killTree, tail, track } from "./util.mjs";

/**
 * Each adapter builds a command line and turns that harness's JSON events into:
 *   { session }                          the session id
 *   { tool: "<name + arguments>" }       a tool call
 *   { chars }                            characters added to the context
 *   { turn: { tokens, more, text } }     a model turn ended; `more` means it will call the model again
 *   { error }                            the model or provider failed
 */
const ADAPTERS = {
	pi: {
		command: ({ role, config, prompt, session, sessionDir, managed }) => [
			"pi",
			[
				"--mode", "json",
				"--model", role.model,
				...(role.effort ? ["--thinking", role.effort] : []),
				"--session-dir", sessionDir,
				"--session-id", session,
				...config.pi.args,
				...(managed ? ["--extension", path.join(import.meta.dirname, "pi-no-auto-compact.ts")] : []),
				"--", prompt,
			],
		],
		/** pi compacts over its RPC mode, which reads one JSON command per line. */
		compact({ role, config, cwd, session, sessionDir }) {
			const args = ["--mode", "rpc", "--model", role.model, "--session-dir", sessionDir, "--session-id", session, ...config.pi.args];
			return converse("pi", args, cwd, config, (child, settle) => {
				onLines(child.stdout, (event) => {
					if (event.type === "response" && event.command === "compact") settle(event.success ? "" : (event.error ?? "compaction failed"));
				});
				child.stdin.write(`${JSON.stringify({ type: "compact", customInstructions: COMPACT_FOCUS })}\n`);
			});
		},
		parse(event) {
			if (event.type === "session") return { session: event.id };
			if (event.type === "tool_execution_start") return { tool: event.toolName + JSON.stringify(event.args) };
			if (event.type === "message_end") {
				const message = event.message;
				if (message.role === "assistant" && message.stopReason === "error") {
					return { error: message.errorMessage ?? "model error" };
				}
				return { chars: JSON.stringify(message.content ?? "").length };
			}
			if (event.type === "turn_end") {
				const message = event.message;
				if (message.stopReason === "error") return {};
				const text = (message.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
				return { turn: { tokens: message.usage?.totalTokens ?? 0, more: event.toolResults?.length > 0, text } };
			}
			return {};
		},
	},
	opencode: {
		command: ({ role, config, prompt, session, resume, cwd }) => [
			"opencode",
			[
				"run",
				"--format", "json",
				"--model", role.model,
				...(role.effort ? ["--variant", role.effort] : []),
				"--dir", cwd,
				...(resume ? ["--session", session] : []),
				...config.opencode.args,
			],
			// As an argument, opencode wraps the prompt in quotes and escapes the quotes inside it.
			prompt,
		],
		/** opencode compacts through its local server. */
		compact({ role, config, cwd, session }) {
			return converse("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], cwd, config, (child, settle) => {
				let output = "";
				let asked = false;
				child.stdout.on("data", async (chunk) => {
					output += chunk;
					const url = /listening on (http:\/\/\S+)\s/.exec(output)?.[1];
					if (!url || asked) return;
					asked = true;
					const slash = role.model.indexOf("/");
					const password = process.env.OPENCODE_SERVER_PASSWORD;
					try {
						const reply = await fetch(`${url}/session/${session}/summarize?directory=${encodeURIComponent(cwd)}`, {
							method: "POST",
							headers: {
								"content-type": "application/json",
								...(password && { authorization: `Basic ${btoa(`${process.env.OPENCODE_SERVER_USERNAME ?? "opencode"}:${password}`)}` }),
							},
							body: JSON.stringify({ providerID: role.model.slice(0, slash), modelID: role.model.slice(slash + 1) }),
						});
						settle(reply.ok ? "" : `opencode answered ${reply.status}: ${tail(await reply.text(), 300)}`);
					} catch (error) {
						settle(error.message);
					}
				});
			});
		},
		parse(event) {
			const part = event.part ?? {};
			const out = { session: event.sessionID };
			if (event.type === "tool_use") {
				out.tool = part.tool + JSON.stringify(part.state?.input);
				out.chars = JSON.stringify(part.state ?? "").length;
			} else if (event.type === "text") {
				out.text = part.text;
				out.chars = part.text?.length ?? 0;
			} else if (event.type === "step_finish") {
				const t = part.tokens ?? {};
				const tokens = (t.input ?? 0) + (t.output ?? 0) + (t.reasoning ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0);
				out.turn = { tokens, more: part.reason === "tool-calls" };
			} else if (event.type === "error") {
				out.error = event.error?.data?.message ?? event.error?.message ?? event.error?.name ?? "model error";
			}
			return out;
		},
	},
};

const REPEAT_LIMIT = 5;
const COMPACT_FOCUS = "Keep exact file paths, commands, error text, decisions, failed approaches, and the next step.";

/** Call `onEvent` for each JSON object on its own line. Node's readline also splits on characters valid inside JSON. */
function onLines(stream, onEvent) {
	const decoder = new StringDecoder("utf8");
	let buffer = "";
	const take = (line) => {
		if (!line.startsWith("{")) return;
		let event;
		try {
			event = JSON.parse(line);
		} catch {
			return;
		}
		onEvent(event);
	};
	stream.on("data", (chunk) => {
		buffer += decoder.write(chunk);
		let newline;
		while ((newline = buffer.indexOf("\n")) >= 0) {
			take(buffer.slice(0, newline).trim());
			buffer = buffer.slice(newline + 1);
		}
	});
	stream.on("end", () => take(buffer.trim()));
}

/** Start a long-lived harness process, let `talk` use it, then stop it. Resolves with an error, or "" when it worked. */
function converse(bin, args, cwd, config, talk) {
	return new Promise((resolve) => {
		const child = spawn(bin, args, { cwd, detached: true, stdio: ["pipe", "pipe", "pipe"] });
		track(child);
		let answer;
		let stderr = "";
		const settle = (error) => {
			if (answer !== undefined) return;
			answer = error;
			killTree(child);
			setTimeout(() => killTree(child, "SIGKILL"), 5000).unref();
		};
		const timer = setTimeout(() => settle("compaction timed out"), Math.min(config.timeoutMin, 15) * 60_000);
		child.stdin.on("error", () => {});
		child.stderr.on("data", (chunk) => (stderr = tail(stderr + chunk, 1000)));
		child.on("error", (error) => settle(error.message));
		child.on("close", () => {
			clearTimeout(timer);
			resolve(answer ?? (stderr.trim() || `${bin} exited before it compacted`));
		});
		talk(child, settle);
	});
}

/** Shrink a session with the harness's own compaction. Resolves with an error, or "" when it worked. */
export const compactSession = (options) => ADAPTERS[options.role.harness].compact(options);

/**
 * Run one harness process to the end, or stop it early at a turn boundary.
 * `managed` turns off the harness's own automatic compaction.
 * stop: "done" | "context" | "repeat" | "timeout" | "error"
 */
export function runSession({ config, role, cwd, prompt, session, resume = false, sessionDir, limit = Infinity, managed = limit < Infinity }) {
	const adapter = ADAPTERS[role.harness];
	const [bin, args, input] = adapter.command({ config, role, cwd, prompt, session, resume, sessionDir, managed });
	return new Promise((resolve) => {
		// Tiny decides when to refresh the context, so the harness must not compact first.
		const env = managed ? { ...process.env, OPENCODE_DISABLE_AUTOCOMPACT: "1" } : process.env;
		const child = spawn(bin, args, { cwd, env, detached: true, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
		track(child);
		child.stdin?.on("error", () => {});
		child.stdin?.end(input);
		const result = { session, stop: "done", tokens: 0, turns: 0, text: "", error: "" };
		let chars = prompt.length;
		let lastTool = "";
		let repeats = 0;
		let stderr = "";
		let stopping = false;

		const end = (reason) => {
			if (stopping) return;
			stopping = true;
			result.stop = reason;
			killTree(child);
			setTimeout(() => killTree(child, "SIGKILL"), 5000).unref();
		};
		const timer = setTimeout(() => end("timeout"), config.timeoutMin * 60_000);

		onLines(child.stdout, (event) => {
			if (stopping) return;
			const seen = adapter.parse(event);
			if (seen.session) result.session = seen.session;
			if (seen.chars) chars += seen.chars;
			if (seen.text) result.text = seen.text;
			if (seen.error) result.error = String(seen.error);
			if (seen.tool) {
				repeats = seen.tool === lastTool ? repeats + 1 : 1;
				lastTool = seen.tool;
				if (repeats >= REPEAT_LIMIT) end("repeat");
			}
			if (seen.turn) {
				result.turns++;
				result.error = "";
				if (seen.turn.text) result.text = seen.turn.text;
				// Some local servers report no usage. Estimate from text length then.
				result.tokens = seen.turn.tokens || Math.round(chars / 3.5);
				if (seen.turn.more && result.tokens >= limit) end("context");
			}
		});
		child.stderr.on("data", (chunk) => (stderr = tail(stderr + chunk, 2000)));
		child.on("error", (error) => (stderr = error.code === "ENOENT" ? `${bin} is not installed or not on PATH` : error.message));
		child.on("close", (code) => {
			clearTimeout(timer);
			if (!stopping && (result.error || code !== 0 || result.turns === 0)) {
				result.stop = "error";
				result.error ||= stderr.trim() || `${bin} exited with code ${code} without a model reply`;
			}
			resolve(result);
		});
	});
}
