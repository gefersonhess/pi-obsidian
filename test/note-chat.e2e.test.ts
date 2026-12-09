import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { AgentClient } from "../src/agent-client";
import { NoteChat } from "../src/note-chat";
import type { ChatState } from "../src/protocol";
import { SessionIndex, type SessionRecord } from "../src/session-index";
import { fakePi, lastRole, lastUserText, type FakePi } from "./fake-pi";

let pi: FakePi;
let records: SessionRecord[];
const clients: AgentClient[] = [];

beforeAll(async () => {
	pi = await fakePi((body) => {
		const asked = lastUserText(body);
		if (asked.includes("write a todo") && lastRole(body) !== "tool") return { toolCall: "write", args: { path: "todo.md", content: "- buy milk" } };
		return { text: `answer to: ${asked}` };
	});
	process.env.PI_CODING_AGENT_DIR = pi.agentDir;
	process.env.PI_OFFLINE = "1";
	process.env.NO_PROXY = "127.0.0.1";
	process.env.no_proxy = "127.0.0.1";
	records = [];
});

afterAll(async () => {
	for (const client of clients) await client.stop();
	pi.close();
	await rm(pi.root, { recursive: true, force: true });
});

function client(): AgentClient {
	const agent = new AgentClient({
		nodePath: process.execPath,
		agentDir: join(__dirname, "..", "agent"),
		dataDir: join(pi.root, "data"),
		vault: pi.vault,
		log: () => undefined,
	});
	clients.push(agent);
	return agent;
}

function chatWith(agent: AgentClient): NoteChat {
	const sessions = new SessionIndex(records, (saved) => (records = saved));
	return new NoteChat(agent, sessions, () => undefined);
}

async function settle(chat: NoteChat, answer: string): Promise<ChatState> {
	await expect.poll(() => !chat.state.busy && chat.state.blocks.some((b) => b.text === answer), { timeout: 30_000 }).toBe(true);
	return chat.state;
}

const texts = (state: ChatState) => state.blocks.map((block) => block.text);

it("starts a conversation for a note, reuses it when the note comes back, and keeps others apart", async () => {
	const chat = chatWith(client());

	await chat.showNote("Projects/A.md");
	expect(chat.conversationId).toBeUndefined();
	await chat.send("hello A");
	expect(texts(await settle(chat, "answer to: hello A"))).toEqual(["hello A", "answer to: hello A"]);
	const first = chat.conversationId;

	await chat.showNote("B.md");
	expect(chat.conversationId).toBeUndefined();
	expect(chat.state.blocks).toEqual([]);

	await chat.showNote("Projects/A.md");
	expect(chat.conversationId).toBe(first);
	expect(texts(await settle(chat, "answer to: hello A"))).toEqual(["hello A", "answer to: hello A"]);
	await chat.dispose();
}, 60_000);

it("lists a note's conversations in the picker and resumes an older one", async () => {
	const chat = chatWith(client());
	await chat.showNote("Projects/A.md");
	const older = chat.conversationId;

	await chat.startNew();
	await chat.send("second topic");
	await settle(chat, "answer to: second topic");

	expect(chat.conversations().map((r) => r.title)).toEqual(["second topic", "hello A"]);
	await chat.open(chat.conversations().find((r) => r.conversationId === older));
	expect(texts(await settle(chat, "answer to: hello A"))).toEqual(["hello A", "answer to: hello A"]);

	await chat.send("follow up");
	expect(texts(await settle(chat, "answer to: follow up"))).toEqual(["hello A", "answer to: hello A", "follow up", "answer to: follow up"]);
	await chat.dispose();
}, 60_000);

it("brings conversations back after the agent restarts", async () => {
	for (const running of clients.splice(0)) await running.stop();
	const chat = chatWith(client());

	await chat.showNote("Projects/A.md");

	expect(texts(await settle(chat, "answer to: follow up"))).toEqual(["hello A", "answer to: hello A", "follow up", "answer to: follow up"]);
	await chat.dispose();
}, 60_000);

it("runs quick prompts as throwaway conversations that act on the vault", async () => {
	const agent = client();
	const before = records.length;

	const answer = await agent.quick("write a todo", "Projects/A.md");

	expect(answer).toBe("answer to: write a todo");
	expect(records).toHaveLength(before);
	expect(JSON.stringify(pi.requests.at(-1))).toContain("Projects/A.md");
	expect(await readFile(join(pi.vault, "todo.md"), "utf8")).toBe("- buy milk");
}, 60_000);
