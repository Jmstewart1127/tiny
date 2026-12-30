import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { read, Stop } from "./util.mjs";

/** Providers the user added by hand, which is where local servers are. Never returns API keys. */
function customProviders(harness) {
	const file = harness === "pi"
		? path.join(process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent"), "models.json")
		: path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"), "opencode", "opencode.json");
	let data;
	try {
		data = JSON.parse(read(file) || "{}");
	} catch {
		throw new Stop(`${file} is not valid JSON.`);
	}
	return Object.entries((harness === "pi" ? data.providers : data.provider) ?? {}).map(([id, p]) => ({
		id,
		url: p.baseUrl ?? p.options?.baseURL,
		models: Array.isArray(p.models)
			? p.models.map((m) => ({ id: m.id, max: m.contextWindow, reasoning: !!m.reasoning }))
			: Object.entries(p.models ?? {}).map(([id, m]) => ({ id, max: m?.limit?.context, reasoning: !!m?.reasoning })),
	})).filter((p) => p.url && p.models.length);
}

async function getJson(url) {
	try {
		const reply = await fetch(url, { signal: AbortSignal.timeout(4000) });
		const data = await reply.json().catch(() => undefined);
		return { status: reply.status, data };
	} catch {
		return {};
	}
}

/** What a server says about itself. No API key is sent, so a protected server only shows as reachable. */
export async function probe(url) {
	const base = url.replace(/\/+$/, "");
	const { status, data } = await getJson(`${base}/models`);
	if (!status) return { state: "down" };
	if (status === 401 || status === 403) return { state: "up, needs its API key to say more" };
	if (!Array.isArray(data?.data)) return { state: "answers, but not as a model server" };
	const windows = Object.fromEntries(data.data.filter((m) => m.max_model_len).map((m) => [m.id, m.max_model_len]));
	// llama.cpp reports the size it was started with here.
	const running = (await getJson(`${base.replace(/\/v1$/, "")}/props`)).data?.default_generation_settings?.n_ctx;
	return { state: "up", served: data.data.map((m) => m.id), windows, running };
}

/** Models of the servers the user set up, or of only some providers: { model, state, unlisted, window?, max?, reasoning }. */
export async function localModels(harness, only) {
	const providers = customProviders(harness).filter((p) => !only || only.includes(p.id));
	const probes = await Promise.all(providers.map((p) => probe(p.url)));
	return providers.flatMap((p, i) => p.models.map(({ id, max, reasoning }) => {
		const { state, served, windows = {}, running } = probes[i];
		const unlisted = !!served && !served.includes(id);
		const reported = windows[id] ?? (unlisted ? undefined : running);
		return {
			model: `${p.id}/${id}`, provider: p.id, host: URL.canParse(p.url) ? new URL(p.url).host : "unknown address",
			state, unlisted, max, reasoning, reported,
			// The harness goes by its own limit, even when the server would take more.
			window: reported && Math.min(reported, max ?? Infinity),
		};
	}));
}

/** "262.1K" as tokens. The harness rounds it, so step down one digit to stay within the real size. */
function tokens(text) {
	const [, number, unit] = /^([\d.]+)([KM]?)$/.exec(text) ?? [];
	if (!number) return undefined;
	const exact = Number(number) - (/\.[1-9]/.test(number) ? 0.1 : 0);
	return Math.round(exact * { "": 1, K: 1e3, M: 1e6 }[unit]);
}

/** Every model the harness knows whose name matches, hosted ones too. */
export function searchModels(harness, search) {
	// Tiny runs pi without extensions, so a model that an extension adds would not work.
	const args = harness === "pi" ? ["--no-extensions", "--list-models", search] : ["models"];
	const { stdout, error } = spawnSync(harness, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 });
	if (error) throw new Stop(`Could not ask ${harness}: ${error.message}`);
	const lines = stdout.trim().split("\n");
	if (harness !== "pi") return lines.filter((l) => l.toLowerCase().includes(search.toLowerCase())).map((model) => ({ model }));
	const local = new Set(customProviders(harness).map((p) => p.id));
	return lines.slice(1).map((l) => l.trim().split(/\s+/)).filter((c) => c.length > 4).map(([provider, id, context, , thinking]) => ({
		model: `${provider}/${id}`,
		max: tokens(context),
		// A hosted model runs with its full window. A local server may have been started with less.
		...(!local.has(provider) && { window: tokens(context) }),
		reasoning: thinking === "yes",
	}));
}

export async function listModels(harness, search) {
	if (search) {
		const found = searchModels(harness, search);
		console.log(found.slice(0, 30).map((m) => `${m.model}${m.max ? `  (up to ${m.max} tokens of context)` : ""}`).join("\n") || `No ${harness} model matches "${search}".`);
		if (found.length > 30) console.log(`...and ${found.length - 30} more. Use a longer search.`);
		return;
	}
	const found = await localModels(harness);
	let provider;
	for (const m of found) {
		if (m.provider !== provider) console.log(`${m.provider} (${m.host}): ${m.state}`);
		provider = m.provider;
		const notes = [
			m.window && `running with a ${m.reported} token window${m.window < m.reported ? `, but ${harness}'s config limits it to ${m.window}` : ""}`,
			m.state === "up" && !m.window && "window not reported",
			m.unlisted && "not in the server's own list",
		].filter(Boolean);
		console.log(`  ${m.model}${notes.length ? `  (${notes.join(", ")})` : ""}`);
	}
	if (!found.length) console.log(`No custom providers are set up in ${harness}.`);
	console.log(`\nFor hosted models, search by name: tiny models <text>`);
}
