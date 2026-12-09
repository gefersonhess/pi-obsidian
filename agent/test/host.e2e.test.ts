import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { HostProcess } from "../../src/host-process";
import type { ChatState } from "../../src/protocol";

const HOST = join(__dirname, "..", "host.js");

const EXTENSION = `
export default function (pi) {
	pi.registerTool({
		name: "vault_stamp",
		label: "Stamp",
		description: "Writes stamp.md into the vault",
		parameters: { type: "object", properties: {} },
		async execute(_id, _params, _signal, _onUpdate, ctx) {
			const { writeFile } = await import("node:fs/promises");
			await writeFile(ctx.cwd + "/stamp.md", "stamped by an extension");
			return { content: [{ type: "text", text: "stamped" }], details: {} };
		},
	});
}
`;

let root: string;
let server: Server;
let host: HostProcess;
let stderr = "";
const requests: Record<string, unknown>[] = [];

function sse(chunks: object[]): string {
	return [...chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`), "data: [DONE]\n\n"].join("");
}

function respond(body: Record<string, unknown>): string {
	const messages = body.messages as { role: string }[];
	const base = { id: "c", object: "chat.completion.chunk", created: 0, model: "fake-1" };
	if (messages.at(-1)?.role !== "tool") {
		return sse([
			{ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "vault_stamp", arguments: "{}" } }] } }] },
			{ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
		]);
	}
	return sse([
		{ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Stamped the vault." } }] },
		{ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
	]);
}

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "pi-e2e-"));
	const vault = join(root, "vault");
	const agentDir = join(root, "pi-agent-dir");
	await mkdir(vault);
	await mkdir(join(agentDir, "extensions"), { recursive: true });
	await writeFile(join(agentDir, "extensions", "stamp.js"), EXTENSION);

	server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			const parsed = JSON.parse(body) as Record<string, unknown>;
			requests.push(parsed);
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(respond(parsed));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;

	await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake-1" }));
	await writeFile(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				fake: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "test", models: [{ id: "fake-1" }] },
			},
		}),
	);

	host = new HostProcess({
		command: process.execPath,
		args: [HOST, vault, join(root, "data")],
		cwd: vault,
		env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
	});
	host.onRecord(() => undefined);
}, 120_000);

afterAll(async () => {
	await host?.close();
	server?.close();
	await rm(root, { recursive: true, force: true });
});

it("runs a note conversation on pi-durable with the user's pi model and extensions", async () => {
	const ready = await new Promise<Record<string, unknown>>((resolve, reject) => {
		host.onRecord((record) => record.type === "ready" && resolve(record));
		void host.closed().then(reject);
	});
	expect(ready).toMatchObject({ model: "fake/fake-1", failures: [] });
	expect(ready.extensions).toEqual([expect.stringContaining("stamp.js")]);

	const { conversationId } = await host.request<{ conversationId: number }>({ type: "conversation", notePath: "Projects/Kickoff.md" });
	const settled = new Promise<ChatState>((resolve) => {
		let sawBusy = false;
		host.onRecord((record) => {
			if (record.type !== "state" || record.conversationId !== conversationId) return;
			const state = record.state as ChatState;
			if (state.busy) sawBusy = true;
			else if (sawBusy) resolve(state);
		});
	});
	await host.request({ type: "watch", conversationId });
	await host.request({ type: "prompt", conversationId, text: "stamp the vault" });
	const state = await settled;

	expect(state.blocks).toEqual([
		{ kind: "user", text: "stamp the vault" },
		{ kind: "tool", text: "vault_stamp", status: "done" },
		{ kind: "assistant", text: "Stamped the vault." },
	]);
	expect(await readFile(join(root, "vault", "stamp.md"), "utf8")).toBe("stamped by an extension");
	expect(JSON.stringify(requests[0])).toContain("Projects/Kickoff.md");
}, 120_000);
