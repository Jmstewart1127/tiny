import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { read } from "./util.mjs";

/** Providers the user added by hand, which is where local servers are. Never returns API keys. */
function customProviders(harness) {
	const file = harness === "pi"
		? path.join(process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent"), "models.json")
		: path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"), "opencode", "opencode.json");
	let data;
	try {
		data = JSON.parse(read(file) || "{}");
	} catch {
		console.log(`Could not read ${file}`);
		return [];
	}
	return Object.entries((harness === "pi" ? data.providers : data.provider) ?? {}).map(([id, p]) => ({
		id,
		url: p.baseUrl ?? p.options?.baseURL,
		models: Array.isArray(p.models) ? p.models.map((m) => m.id) : Object.keys(p.models ?? {}),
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

export async function listModels(harness, search) {
	if (search) {
		const args = harness === "pi" ? ["--list-models", search] : ["models"];
		const { stdout, error } = spawnSync(harness, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 });
		if (error) return console.log(`Could not ask ${harness}: ${error.message}`);
		const lines = stdout.trim().split("\n").filter((l) => harness === "pi" || l.toLowerCase().includes(search.toLowerCase()));
		const rows = harness === "pi" ? lines.slice(1).map((l) => l.trim().split(/\s+/)).filter((c) => c.length > 2).map(([p, m, ctx]) => `${p}/${m}  (up to ${ctx} context)`) : lines;
		console.log(rows.slice(0, 30).join("\n") || `No ${harness} model matches "${search}".`);
		if (rows.length > 30) console.log(`...and ${rows.length - 30} more. Use a longer search.`);
		return;
	}
	const providers = customProviders(harness);
	const probes = await Promise.all(providers.map((p) => probe(p.url)));
	providers.forEach((p, i) => {
		const { state, served, windows = {}, running } = probes[i];
		console.log(`${p.id} (${URL.canParse(p.url) ? new URL(p.url).host : "unknown address"}): ${state}`);
		for (const model of p.models) {
			const window = windows[model] ?? running;
			const notes = [
				window && `running with a ${window} token window`,
				state === "up" && !window && "window not reported",
				served && !served.includes(model) && "not in the server's own list",
			].filter(Boolean);
			console.log(`  ${p.id}/${model}${notes.length ? `  (${notes.join(", ")})` : ""}`);
		}
	});
	if (!providers.length) console.log(`No custom providers are set up in ${harness}.`);
	console.log(`\nFor hosted models, search by name: tiny models <text>`);
}
