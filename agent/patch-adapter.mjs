// Lets extensions in the adapter's worker stream through the app's own providers, as pi-gateway
// does, by proxying ctx.modelRegistry.getProvider(name).stream/streamSimple to the host.
// Written against @elflodge/pi-durable-extension-adapter 0.11.0; fails loudly if that changes.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MARKER = "/* pi-obsidian: host providers */";
const dist = dirname(fileURLToPath(import.meta.resolve("@elflodge/pi-durable-extension-adapter")));

function patch(file, edits) {
	const path = join(dist, file);
	let source = readFileSync(path, "utf8");
	if (source.includes(MARKER)) return;
	for (const [anchor, replacement] of edits) {
		if (source.split(anchor).length !== 2) throw new Error(`patch-adapter: ${file} no longer has ${JSON.stringify(anchor)}`);
		source = source.replace(anchor, () => replacement);
	}
	writeFileSync(path, `${MARKER}\n${source}`);
}

patch("host-worker.mjs", [
	[
		`import { createBirpc } from "birpc";`,
		`import { createBirpc } from "birpc";\nimport { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";`,
	],
	[
		`const functions = {`,
		`const hostStreams = new Map();
let nextHostStream = 0;
function hostProvider(key, name, kind) {
	return (model, context, options = {}) => {
		const stream = createAssistantMessageEventStream();
		const id = ++nextHostStream;
		hostStreams.set(id, stream);
		const { signal, ...rest } = options;
		const settings = Object.fromEntries(Object.entries(rest).filter(([, value]) => typeof value !== "function"));
		const cancel = () => void host.cancelHostStream(id).catch(() => {});
		signal?.addEventListener("abort", cancel, { once: true });
		host.streamHostProvider(key, id, name, kind, model, context, settings).then(
			(message) => stream.end(message),
			(error) => stream.push({ type: "error", reason: "error", error: {
				role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "error", errorMessage: error instanceof Error ? error.message : String(error), timestamp: Date.now(),
			} }),
		).finally(() => {
			hostStreams.delete(id);
			signal?.removeEventListener("abort", cancel);
		});
		return stream;
	};
}
const functions = {
	hostStreamEvent: (id, event) => void hostStreams.get(id)?.push(event),`,
	],
	[
		`getProvider: (name) => read(key, "getProvider", name),`,
		`getProvider: (name) => {
			const provider = read(key, "getProvider", name);
			return provider && { ...provider, stream: hostProvider(key, name, "stream"), streamSimple: hostProvider(key, name, "streamSimple") };
		},
		getRegisteredProviderConfig: (name) => read(key, "getRegisteredProviderConfig", name),`,
	],
]);

patch("index.mjs", [
	[
		`const requests = new ProviderRequests();`,
		`const requests = new ProviderRequests();
		const hostStreams = new Map();`,
	],
	[
		`getApiKeyForProvider: async (key, provider) => (await attached(key).models.getAuth(provider))?.auth.apiKey,`,
		`getApiKeyForProvider: async (key, provider) => (await attached(key).models.getAuth(provider))?.auth.apiKey,
			streamHostProvider: async (key, id, name, kind, model, context, options) => {
				const provider = attached(key).models.getProvider(name);
				if (!provider?.[kind]) throw new Error(\`No provider \${name} to stream through\`);
				const controller = new AbortController();
				hostStreams.set(id, controller);
				try {
					const stream = provider[kind](model, context, { ...options, signal: controller.signal });
					for await (const event of stream) await client.hostStreamEvent(id, event);
					return await stream.result();
				} finally {
					hostStreams.delete(id);
				}
			},
			cancelHostStream: (id) => hostStreams.get(id)?.abort(),`,
	],
	[
		`getProvider: (session, name) => session.providers.get(name),`,
		`getProvider: (session, name) => session.providers.get(name),
		getRegisteredProviderConfig: (session, name) => {
			const config = session.models.getRegisteredProviderConfig?.(name);
			return config === void 0 ? void 0 : JSON.parse(JSON.stringify(config));
		},`,
	],
]);
