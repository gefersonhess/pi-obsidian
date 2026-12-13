import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { HostProcess, type HostRecord } from "../../src/host-process";
import type { ChatState } from "../../src/protocol";
import { fakePi, lastRole, type FakePi } from "../../test/fake-pi";

const HOST = join(__dirname, "..", "host.js");

const EXTENSION = `
export default function (pi) {
	pi.registerCommand("greet", {
		description: "Says hello",
		handler: async (args, ctx) => ctx.ui.notify("hello " + args, "info"),
	});
	pi.registerTool({
		name: "tidy_inbox",
		label: "Tidy",
		description: "Moves notes after the user agrees",
		parameters: { type: "object", properties: {} },
		async execute(_id, _params, _signal, _onUpdate, ctx) {
			if (!ctx.hasUI) return { content: [{ type: "text", text: "no UI" }], details: {} };
			ctx.ui.notify("Tidying the inbox", "info");
			const folder = await ctx.ui.select("Where to?", ["Archive", "Projects"]);
			const sure = await ctx.ui.confirm("Move 3 notes?", "They go to " + folder);
			const tag = await ctx.ui.input("Tag them with", "#tidied");
			return { content: [{ type: "text", text: [folder, sure, tag].join(" / ") }], details: {} };
		},
	});
}
`;

// Stands in for pi-modes: reports its mode when asked, as pi-modes does for pi-workbench.
const MODES = `
export default function (pi) {
	pi.events.on("pi-workbench:request-mode", () => pi.events.emit("pi-modes:changed", { mode: "plan" }));
}
`;

// Reads a file beside itself through __dirname, as pi-modes reads its prompts; Pi supplies __dirname.
const BESIDE = `
import { readFileSync } from "node:fs";
import { join } from "node:path";
export default function (pi) {
	const text = readFileSync(join(__dirname, "beside.txt"), "utf8").trim();
	pi.registerCommand("beside", {
		description: "Reads a file beside the extension",
		handler: async (_args, ctx) => ctx.ui.notify(text, "info"),
	});
}
`;

let pi: FakePi;
let host: HostProcess;
let ready: HostRecord;
const records: HostRecord[] = [];

beforeAll(async () => {
	pi = await fakePi((body) => (lastRole(body) === "tool" ? { text: "Done." } : { toolCall: "tidy_inbox" }), { "extensions/tidy.js": EXTENSION, "extensions/modes.js": MODES, "extensions/beside/index.js": BESIDE, "extensions/beside/beside.txt": "read beside" });
	host = new HostProcess({
		command: process.execPath,
		args: [HOST, pi.vault, join(pi.root, "data")],
		cwd: pi.vault,
		env: { ...process.env, PI_CODING_AGENT_DIR: pi.agentDir, PI_OFFLINE: "1", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
	});
	await new Promise<void>((resolve, reject) => {
		host.onRecord((record) => {
			records.push(record);
			if (record.type === "ready") {
				ready = record;
				resolve();
			}
		});
		void host.closed().then(reject);
	});
}, 120_000);

afterAll(async () => {
	await host?.close();
	pi?.close();
	await rm(pi.root, { recursive: true, force: true });
});

it("shows an extension's dialogs to the app and hands the answers back to it", async () => {
	const answers: Record<string, unknown> = { select: "Projects", confirm: true, input: "#done" };
	host.onRecord((record) => {
		if (record.type === "dialog" && record.method !== "notify")
			void host.request({ type: "answer", dialogId: record.dialogId, value: answers[String(record.method)] });
	});
	const { conversationId } = await host.request<{ conversationId: number }>({ type: "conversation", notePath: "Inbox.md" });
	await host.request({ type: "watch", conversationId });
	await host.request({ type: "prompt", conversationId, text: "tidy my inbox" });
	await expect
		.poll(() => records.some((r) => r.type === "state" && (r.state as ChatState).blocks.some((b) => b.kind === "assistant" && b.text === "Done.")), { timeout: 30_000 })
		.toBe(true);

	expect(records.filter((r) => r.type === "dialog" && r.method !== "status").map((r) => [r.conversationId, r.method, r.args])).toEqual([
		[conversationId, "notify", ["Tidying the inbox", "info"]],
		[conversationId, "select", ["Where to?", ["Archive", "Projects"], null]],
		[conversationId, "confirm", ["Move 3 notes?", "They go to Projects", null]],
		[conversationId, "input", ["Tag them with", "#tidied", null]],
	]);
	expect(JSON.stringify(pi.requests.at(-1))).toContain("Projects / true / #done");
}, 60_000);

it("lists pi plugins' slash commands and runs one in the conversation instead of prompting the model", async () => {
	expect(ready.commands).toEqual([
		{ name: "beside", description: "Reads a file beside the extension" },
		{ name: "greet", description: "Says hello" },
	]);
	const { conversationId } = await host.request<{ conversationId: number }>({ type: "conversation", notePath: "Greet.md" });
	const before = pi.requests.length;
	await host.request({ type: "prompt", conversationId, text: "/greet Ana Lu" });
	await expect.poll(() => records.some((r) => r.type === "dialog" && r.method === "notify" && JSON.stringify(r.args) === '["hello Ana Lu","info"]'), { timeout: 30_000 }).toBe(true);
	expect(pi.requests.length).toBe(before);
}, 60_000);

it("runs an extension that finds its own files through __dirname", async () => {
	expect(ready.failures).toEqual([]);
	const { conversationId } = await host.request<{ conversationId: number }>({ type: "conversation", notePath: "Beside.md" });
	const before = pi.requests.length;
	await host.request({ type: "prompt", conversationId, text: "/beside" });
	await expect.poll(() => records.some((r) => r.type === "dialog" && r.method === "notify" && JSON.stringify(r.args) === '["read beside","info"]'), { timeout: 30_000 }).toBe(true);
	expect(pi.requests.length).toBe(before);
}, 60_000);

it("shows the pi-modes workflow mode in the status line", async () => {
	const { conversationId } = await host.request<{ conversationId: number }>({ type: "conversation", notePath: "Modes.md" });
	await host.request({ type: "prompt", conversationId, text: "/greet modes" });
	await expect
		.poll(() => records.some((r) => r.type === "dialog" && r.conversationId === conversationId && r.method === "status" && JSON.stringify(r.args) === '["mode","plan"]'), { timeout: 30_000 })
		.toBe(true);
}, 60_000);
