import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { HostProcess, type HostRecord } from "../../src/host-process";
import type { AskAnswer, AskQuestion, ChatState } from "../../src/protocol";
import { fakePi, lastRole, type FakePi } from "../../test/fake-pi";

const HOST = join(__dirname, "..", "host.js");

// Stands in for @pedro_klein/pi-ask: a terminal-only ask_user and an /answer command.
const TERMINAL_ASK = `
export default function (pi) {
	pi.registerCommand("answer", { description: "Answers in the terminal", handler: async () => {} });
	pi.registerTool({
		name: "ask_user",
		label: "Ask",
		description: "Terminal form",
		parameters: { type: "object", properties: {} },
		async execute(_id, _params, _signal, _onUpdate, ctx) {
			await ctx.ui.custom(() => undefined);
			return { content: [{ type: "text", text: "from the terminal extension" }], details: {} };
		},
	});
}
`;

// Stands in for pi-modes: records the mode switches ask_user asks for, and shows them as status.
const MODES = `
export default function (pi) {
	let ui;
	pi.on("session_start", (_event, ctx) => (ui = ctx.ui));
	pi.events.on("pi-ask:mode-switch", (event) => ui?.setStatus("switched", event.mode));
}
`;

const QUESTIONS = [
	{
		id: "where",
		label: "Where",
		prompt: "Where should the notes go?",
		type: "single",
		options: [
			{ value: "archive", label: "Archive", description: "Out of the way" },
			{ value: "projects", label: "Projects", recommended: true, action: { type: "mode-switch", mode: "build" } },
		],
	},
	{ id: "tags", prompt: "Which tags?", type: "multi", options: [{ value: "a", label: "#a" }, { value: "b", label: "#b" }] },
	{ id: "why", prompt: "Why?", type: "text" },
];

let pi: FakePi;
let host: HostProcess;
let ready: HostRecord;
const records: HostRecord[] = [];
let reply: (questions: AskQuestion[]) => AskAnswer | undefined = () => undefined;

beforeAll(async () => {
	pi = await fakePi((body) => (lastRole(body) === "tool" ? { text: "Done." } : { toolCall: "ask_user", args: { questions: QUESTIONS } }), {
		"extensions/terminal-ask.js": TERMINAL_ASK,
		"extensions/modes.js": MODES,
	});
	host = new HostProcess({
		command: process.execPath,
		args: [HOST, pi.vault, join(pi.root, "data")],
		cwd: pi.vault,
		env: { ...process.env, PI_CODING_AGENT_DIR: pi.agentDir, PI_OFFLINE: "1", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
	});
	await new Promise<void>((resolve, reject) => {
		host.onRecord((record) => {
			records.push(record);
			if (record.type === "dialog" && record.method === "ask")
				void host.request({ type: "answer", dialogId: record.dialogId, value: reply((record.args as AskQuestion[][])[0] ?? []) });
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

async function ask(notePath: string): Promise<{ conversationId: number; result: string }> {
	const { conversationId } = await host.request<{ conversationId: number }>({ type: "conversation", notePath });
	await host.request({ type: "watch", conversationId });
	const before = pi.requests.length;
	await host.request({ type: "prompt", conversationId, text: "ask me" });
	await expect
		.poll(() => records.some((r) => r.type === "state" && r.conversationId === conversationId && (r.state as ChatState).blocks.some((b) => b.kind === "assistant" && b.text === "Done.")), {
			timeout: 30_000,
		})
		.toBe(true);
	const sent = JSON.stringify(pi.requests.slice(before).at(-1));
	return { conversationId, result: sent };
}

it("leaves out a user extension that registers ask_user, and its commands", () => {
	expect(ready.extensions).not.toContainEqual(expect.stringContaining("terminal-ask.js"));
	expect(ready.extensions).toContainEqual(expect.stringContaining("obsidian-ask.mjs"));
	expect(ready.commands).not.toContainEqual(expect.objectContaining({ name: "answer" }));
});

it("asks through the app's form and gives the model the answers", async () => {
	reply = () => ({
		answers: [
			{ id: "where", values: ["projects"] },
			{ id: "tags", values: ["a", "b"] },
			{ id: "why", values: [], text: "tidy up" },
		],
		note: "thanks",
	});
	const { conversationId, result } = await ask("Ask.md");

	const asked = records.find((r) => r.type === "dialog" && r.method === "ask" && r.conversationId === conversationId);
	const questions = (asked?.args as AskQuestion[][] | undefined)?.[0] ?? [];
	expect(questions.map((q) => [q.id, q.label, q.options.length])).toEqual([
		["where", "Where", 2],
		["tags", "Q2", 2],
		["why", "Q3", 0],
	]);
	expect(result).toContain("User answers:");
	expect(result).toContain("- Where: Projects");
	expect(result).toContain("- Q2: #a");
	expect(result).toContain("- Q2: #b");
	expect(result).toContain("- Q3: tidy up");
	expect(result).toContain("- Additional notes: thanks");
	expect(result).toContain("[Mode switched to: build]");
	expect(result).not.toContain("from the terminal extension");
	await expect
		.poll(() => records.some((r) => r.type === "dialog" && r.conversationId === conversationId && r.method === "status" && JSON.stringify(r.args) === '["switched","build"]'), {
			timeout: 10_000,
		})
		.toBe(true);
}, 60_000);

it("tells the model not to act when the user dismisses the form", async () => {
	reply = () => undefined;
	const { result } = await ask("Dismissed.md");
	expect(result).toContain("User dismissed the questions without answering");
}, 60_000);
