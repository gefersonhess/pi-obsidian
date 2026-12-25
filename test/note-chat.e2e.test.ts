import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { AgentClient, type AgentClientOptions } from "../src/agent-client";
import { NoteChat } from "../src/note-chat";
import type { ChatState, DialogRequest } from "../src/protocol";
import { SessionIndex, type SessionRecord } from "../src/session-index";
import { png } from "./png";
import { fakePi, lastRole, lastUserText, type FakePi } from "./fake-pi";

let pi: FakePi;
let finishSlowAnswer: () => void;
let records: SessionRecord[];
const clients: AgentClient[] = [];

beforeAll(async () => {
	pi = await fakePi(async (body) => {
		const asked = lastUserText(body);
		if (asked.includes("<conversation>")) return { text: "Fruit was discussed." };
		if (asked.includes("take your time")) await new Promise<void>((resolve) => (finishSlowAnswer = resolve));
		if (asked.includes("write a todo") && lastRole(body) !== "tool") return { toolCall: "write", args: { path: "todo.md", content: "- buy milk" } };
		if (asked.includes("which model")) return { text: `model ${String(body.model)}` };
		if (asked.includes("ask me") && lastRole(body) !== "tool") return { toolCall: "confirm_edit" };
		return { text: `answer to: ${asked}` };
	});
	const modelsFile = join(pi.agentDir, "models.json");
	const config = JSON.parse(await readFile(modelsFile, "utf8"));
	config.providers.fake.models.push({ id: "fake-2", reasoning: true }, { id: "fake-eyes", input: ["text", "image"] });
	await writeFile(modelsFile, JSON.stringify(config));
	await writePluginProviders(config.providers.fake.baseUrl);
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

async function writePluginProviders(baseUrl: string): Promise<void> {
	const model = (id: string, provider?: string) =>
		JSON.stringify({ id, name: id, provider, api: "openai-completions", baseUrl, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 });
	const dir = join(pi.agentDir, "extensions");
	await mkdir(dir, { recursive: true });
	await writeFile(
		join(dir, "configured.ts"),
		`export default (pi) => pi.registerProvider("configured", { baseUrl: "${baseUrl}", apiKey: "test", api: "openai-completions", models: [${model("plugged")}] });`,
	);
	await writeFile(
		join(dir, "fetching.ts"),
		`import { createProvider, envApiKeyAuth, openAICompletionsApi } from "@earendil-works/pi-ai";
export default (pi) => pi.registerProvider(createProvider({ id: "fetching", name: "Fetching", auth: { apiKey: envApiKeyAuth("key", ["FETCHING_KEY"]) }, models: [], api: openAICompletionsApi(), fetchModels: async () => [${model("fetched", "fetching")}] }));`,
	);
	process.env.FETCHING_KEY = "test";
	await writeFile(
		join(dir, "ask.ts"),
		`export default (pi) => pi.registerTool({ name: "confirm_edit", label: "Confirm", description: "Asks the user before editing", parameters: { type: "object", properties: {} },
	async execute(_id, _params, _signal, _onUpdate, ctx) { return { content: [{ type: "text", text: "user said " + (await ctx.ui.confirm("Go ahead?", "It edits notes")) }], details: {} }; } });`,
	);
}

function client(dialog?: AgentClientOptions["dialog"]): AgentClient {
	const agent = new AgentClient({
		dialog,
		nodePath: process.execPath,
		agentDir: join(__dirname, "..", "agent"),
		dataDir: join(pi.root, "data"),
		vault: pi.vault,
		log: () => undefined,
	});
	clients.push(agent);
	return agent;
}

function chatWith(agent: AgentClient, defaults?: () => { model?: string }): NoteChat {
	const sessions = new SessionIndex(records, (saved) => (records = saved));
	return new NoteChat(agent, sessions, () => undefined, defaults);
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

it("moves to the note's next conversation when the open one is deleted", async () => {
	const chat = chatWith(client());
	await chat.showNote("Deleting.md");
	await chat.send("keep me");
	await settle(chat, "answer to: keep me");
	const kept = chat.conversationId!;
	await chat.startNew();
	await chat.send("delete me");
	await settle(chat, "answer to: delete me");
	const doomed = chat.conversationId!;

	chat["sessions"].remove(doomed);
	await chat.forget(doomed);

	expect(chat.conversationId).toBe(kept);
	expect(chat.conversations().map((r) => r.conversationId)).toEqual([kept]);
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

it("runs a conversation on the model picked for it, before and after it starts", async () => {
	const agent = client();
	expect(await agent.models()).toEqual(expect.arrayContaining(["fake/fake-1", "fake/fake-2"]));
	const chat = chatWith(agent);
	await chat.showNote("Models.md");
	await chat.choose({ model: "fake/fake-2" });
	expect(chat.pending).toEqual({ model: "fake/fake-2" });
	await chat.send("which model first");
	await settle(chat, "model fake-2");
	expect(chat.settings).toMatchObject({ model: "fake/fake-2", thinkingLevel: "medium" });
	expect(pi.requests.at(-1)).toMatchObject({ model: "fake-2", reasoning_effort: "medium" });

	await chat.choose({ model: "fake/fake-1" });
	expect(chat.settings?.model).toBe("fake/fake-1");
	await chat.send("which model now");
	await expect.poll(() => chat.state.blocks.filter((b) => b.text === "model fake-1").length, { timeout: 30_000 }).toBe(1);
	expect(chat.settings?.thinkingLevel).toBe("off");
	expect(pi.requests.at(-1)).not.toHaveProperty("reasoning_effort");
	await chat.dispose();
}, 60_000);

it("summarizes a long conversation on request, and has nothing to summarize before one exists", async () => {
	const chat = chatWith(client());
	await chat.showNote("Long.md");
	expect(await chat.compact()).toBe("nothing");
	for (const topic of ["apples", "pears"]) {
		const text = `${topic} ${"word ".repeat(15_000)}`.trim();
		await chat.send(text);
		await settle(chat, `answer to: ${text}`);
	}
	const before = chat.state.contextTokens!;

	expect(await chat.compact("keep the fruit names")).toBe("done");

	await expect.poll(() => chat.state.blocks.at(-1), { timeout: 30_000 }).toEqual({ kind: "summary", text: "Fruit was discussed.", automatic: false });
	expect(chat.state.contextTokens).toBeLessThan(before);
	expect(chat.settings?.contextWindow).toBeGreaterThan(0);
	expect(lastUserText(pi.requests.at(-1)!)).toContain("Additional focus: keep the fruit names");
	await chat.dispose();
}, 60_000);

it("sends an image to the model and brings it back after the agent restarts", async () => {
	const chat = chatWith(client(), () => ({ model: "fake/fake-eyes" }));
	await chat.showNote("Images.md");
	const image = png(3, 3);
	await chat.send("", [image]);
	await expect.poll(() => !chat.state.busy && chat.state.blocks.length, { timeout: 30_000 }).toBe(2);
	expect(lastUserText(pi.requests.at(-1)!)).toContain(`data:image/png;base64,${image.data}`);
	await chat.dispose();
	for (const running of clients.splice(0)) await running.stop();

	const agent = client();
	const later = chatWith(agent);
	await later.showNote("Images.md");
	await expect.poll(() => later.state.blocks.length, { timeout: 30_000 }).toBe(2);
	const [asked] = later.state.blocks;
	expect(asked?.kind === "user" && (await agent.image(later.conversationId!, asked.images![0]!))).toEqual(image);
	await later.dispose();
}, 60_000);

it("starts new conversations and quick prompts on the default model from the plugin settings", async () => {
	const agent = client();
	const chat = chatWith(agent, () => ({ model: "fake/fake-2" }));
	await chat.showNote("Defaults.md");
	await chat.send("which model default");
	await settle(chat, "model fake-2");
	expect(await agent.quick("which model quick", undefined, "fake/fake-2")).toBe("model fake-2");
	await chat.dispose();
}, 60_000);

it("lists and runs the models of providers that pi plugins add, before any chat", async () => {
	const agent = client();
	expect(await agent.models()).toEqual(expect.arrayContaining(["configured/plugged", "fetching/fetched"]));
	expect(await agent.quick("which model plugin", undefined, "configured/plugged")).toBe("model plugged");
	expect(await agent.quick("which model fetched", undefined, "fetching/fetched")).toBe("model fetched");
}, 60_000);

it("chats about the whole vault when no note is open, and picks that conversation up again", async () => {
	const agent = client();
	const chat = chatWith(agent);
	await chat.send("hello vault");
	await settle(chat, "answer to: hello vault");
	const system = JSON.stringify((pi.requests.at(-1)?.messages as unknown[])[0]);
	expect(system).toContain(pi.vault);
	expect(system).not.toContain("belongs to the note");
	await chat.dispose();

	const later = chatWith(agent);
	await later.showNote("");
	await expect.poll(() => texts(later.state), { timeout: 30_000 }).toContain("answer to: hello vault");
	await later.dispose();
}, 60_000);

it("shows a pi plugin's confirm dialog and gives the plugin the answer", async () => {
	const asked: DialogRequest[] = [];
	const agent = client(async (request) => {
		asked.push(request);
		return true;
	});
	const chat = chatWith(agent);
	await chat.showNote("Dialogs.md");
	await chat.send("ask me first");
	await settle(chat, "answer to: ask me first");
	expect(asked).toEqual([expect.objectContaining({ conversationId: chat.conversationId, method: "confirm", args: ["Go ahead?", "It edits notes", null] })]);
	expect(chat.state.blocks).toContainEqual(expect.objectContaining({ kind: "tool", status: "done", output: "user said true" }));
	await chat.dispose();
}, 60_000);

it("keeps a chat working after another helper took over its data", async () => {
	const chat = chatWith(client());
	await chat.showNote("Projects/A.md");
	await settle(chat, "answer to: follow up");

	await client().conversation(undefined, "Other.md");
	await chat.send("still there?").catch(() => chat.send("still there?"));

	expect(texts(await settle(chat, "answer to: still there?")).slice(-2)).toEqual(["still there?", "answer to: still there?"]);
	await chat.dispose();
}, 60_000);

it("opens the picked conversation even while its note is still loading its latest one", async () => {
	const chat = chatWith(client());
	await chat.showNote("Picked.md");
	await chat.send("older question");
	await settle(chat, "answer to: older question");
	const older = chat.current!;
	await chat.startNew();
	await chat.send("newer question");
	await settle(chat, "answer to: newer question");
	await chat.showNote("Elsewhere.md");
	await chat.send("other question");
	await settle(chat, "answer to: other question");

	await Promise.all([chat.showNote("Picked.md"), chat.open(older)]);

	expect(chat.current?.conversationId).toBe(older.conversationId);
	await settle(chat, "answer to: older question");
	await chat.dispose();
}, 60_000);

it("takes back one queued message, and the rest when pi is stopped", async () => {
	const chat = chatWith(client());
	await chat.showNote("Queue.md");
	await chat.send("take your time");
	await chat.send("one");
	await chat.send("two");
	await chat.send("three");
	await expect.poll(() => chat.state.queued.map((message) => message.text), { timeout: 30_000 }).toEqual(["one", "two", "three"]);

	expect(await chat.takeBack(chat.state.queued[1]!)).toEqual({ text: "two", images: [] });
	await expect.poll(() => chat.state.queued.map((message) => message.text)).toEqual(["one", "three"]);
	expect((await chat.stop()).map((draft) => draft.text)).toEqual(["one", "three"]);

	await expect.poll(() => chat.state).toMatchObject({ busy: false, queued: [] });
	expect(texts(chat.state)).toEqual(["take your time"]);
	finishSlowAnswer();
	await chat.dispose();
}, 60_000);

it("lists a note pi wrote in the chat and undoes it through the plugin's client", async () => {
	await rm(join(pi.vault, "todo.md"), { force: true });
	const agent = client();
	const chat = chatWith(agent);
	await chat.showNote("Undo.md");
	await chat.send("write a todo");
	const { blocks } = await settle(chat, "answer to: write a todo");
	const last = blocks.at(-1);
	expect(last).toMatchObject({ kind: "changes", changes: [{ path: "todo.md", created: true, undone: false, diff: ["+- buy milk"] }] });

	await agent.undo(chat.conversationId!, last?.kind === "changes" ? last.changes[0]!.id : -1);

	await expect.poll(() => chat.state.blocks.at(-1), { timeout: 30_000 }).toMatchObject({ kind: "changes", changes: [{ undone: true }] });
	await expect(readFile(join(pi.vault, "todo.md"), "utf8")).rejects.toThrow("ENOENT");
	await chat.dispose();
}, 60_000);
