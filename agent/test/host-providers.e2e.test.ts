import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { HostProcess } from "../../src/host-process";
import type { ChatState } from "../../src/protocol";
import { fakePi, type FakePi } from "../../test/fake-pi";

const HOST = join(__dirname, "..", "host.js");

// Routes an alias to a provider the user already has, the way pi-gateway does.
const RELAY = `
export default function (pi) {
	pi.on("session_start", async (_event, ctx) => {
		const config = ctx.modelRegistry.getRegisteredProviderConfig("fake");
		const backend = ctx.modelRegistry.getProvider("fake");
		const real = ctx.modelRegistry.find("fake", "fake-1");
		pi.registerProvider("relay", {
			api: "relay-api",
			baseUrl: "http://relay.invalid",
			apiKey: "relay",
			models: [{ id: "alias-1", name: "alias-1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 }],
			streamSimple: (_model, context, options) => backend.streamSimple(real, context, { ...options, apiKey: config?.apiKey ?? "test" }),
		});
	});
}
`;

let pi: FakePi;
let host: HostProcess;

afterAll(async () => {
	await host?.close();
	pi?.close();
	await rm(pi.root, { recursive: true, force: true });
});

it("lets an extension stream through a provider the user already has", async () => {
	pi = await fakePi(() => ({ text: "Relayed through fake." }), { "extensions/relay.js": RELAY });
	await writeFile(join(pi.agentDir, "settings.json"), JSON.stringify({ defaultProvider: "relay", defaultModel: "alias-1" }));
	host = new HostProcess({
		command: process.execPath,
		args: [HOST, pi.vault, join(pi.root, "data")],
		cwd: pi.vault,
		env: { ...process.env, PI_CODING_AGENT_DIR: pi.agentDir, PI_OFFLINE: "1", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
	});
	const ready = await new Promise<Record<string, unknown>>((resolve, reject) => {
		host.onRecord((record) => record.type === "ready" && resolve(record));
		void host.closed().then(reject);
	});
	expect(ready).toMatchObject({ model: "relay/alias-1", failures: [] });

	const { conversationId } = await host.request<{ conversationId: number }>({ type: "conversation", notePath: "Note.md" });
	const settled = new Promise<ChatState>((resolve) =>
		host.onRecord((record) => {
			const state = record.state as ChatState | undefined;
			if (record.type === "state" && state && !state.busy && state.blocks.length > 1) resolve(state);
		}),
	);
	await host.request({ type: "watch", conversationId });
	await host.request({ type: "prompt", conversationId, text: "hi" });
	expect((await settled).blocks.at(-1)).toEqual({ kind: "assistant", text: "Relayed through fake." });
	expect(pi.requests).toHaveLength(1);
}, 120_000);
