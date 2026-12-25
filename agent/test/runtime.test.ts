import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChatState } from "../../src/protocol";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { Storage } from "@earendil-works/pi-durable";
import { AgentRuntime, type AttachExtensions, type InputResult } from "../src/runtime";
import { png } from "../../test/png";

let vault: string;
let faux: ReturnType<typeof fauxProvider>;
const opened: AgentRuntime[] = [];

beforeEach(async () => {
	vault = await mkdtemp(join(tmpdir(), "pi-vault-"));
	faux = fauxProvider();
});

afterEach(async () => {
	for (const runtime of opened.splice(0)) await runtime.close();
	await rm(vault, { recursive: true, force: true });
});

async function open(options: { attach?: AttachExtensions; db?: string; provider?: typeof faux.provider; storage?: Storage; expand?: (text: string) => string } = {}): Promise<AgentRuntime> {
	const sessionDir = join(vault, ".pi-sessions");
	const models = createModels();
	models.setProvider(options.provider ?? faux.provider);
	const model = faux.getModel();
	const runtime = await AgentRuntime.open({
		vault,
		storage: options.storage ?? (await openNodeSqliteStorage(options.db ?? join(vault, "pi.sqlite"))),
		models,
		model: { provider: model.provider, modelId: model.id },
		attach: options.attach,
		expand: options.expand,
		sessionDir,
	});
	opened.push(runtime);
	return runtime;
}

async function settledState(runtime: AgentRuntime, id: number, send: () => Promise<void>): Promise<ChatState> {
	let sawBusy = false;
	let resolve!: (state: ChatState) => void;
	const done = new Promise<ChatState>((r) => (resolve = r));
	const stop = await runtime.watch(id, (state) => {
		if (state.busy) sawBusy = true;
		else if (sawBusy) resolve(state);
	});
	await send();
	const state = await done;
	await stop();
	return state;
}

/** A response that keeps pi working until `release` is called. */
function heldAnswer(text: string) {
	let release!: () => void;
	const released = new Promise<void>((resolve) => (release = resolve));
	const answer = async () => {
		await released;
		return fauxAssistantMessage(text);
	};
	return { answer, release };
}

describe("AgentRuntime", () => {
	it("answers a prompt in a note's conversation", async () => {
		faux.setResponses([fauxAssistantMessage("Hello from pi")]);
		const runtime = await open();
		const id = await runtime.conversation(undefined, "Projects/Kickoff.md");

		const state = await settledState(runtime, id, () => runtime.prompt(id, "hi"));

		expect(state.blocks).toEqual([
			{ kind: "user", text: "hi" },
			{ kind: "assistant", text: "Hello from pi" },
		]);
	});

	it("sends images with a message, and gives them back for the transcript", async () => {
		let sent: unknown;
		faux.setResponses([
			(ctx) => {
				sent = ctx.messages.at(-1)?.content;
				return fauxAssistantMessage("two dots");
			},
			fauxAssistantMessage("one dot"),
		]);
		const runtime = await open();
		const id = await runtime.conversation(undefined, "Note.md");
		const [first, second] = [png(1, 1), png(2, 1)];

		const state = await settledState(runtime, id, () => runtime.prompt(id, "what are these", [first, second]));

		expect(sent).toEqual([{ type: "text", text: "what are these" }, { type: "image", ...first }, { type: "image", ...second }]);
		const [asked] = state.blocks;
		expect(asked).toMatchObject({ kind: "user", text: "what are these" });
		const refs = asked?.kind === "user" ? asked.images! : [];
		expect(await Promise.all(refs.map((ref) => runtime.image(id, ref)))).toEqual([first, second]);

		const later = await settledState(runtime, id, () => runtime.prompt(id, "", [first]));
		expect(later.blocks.slice(2)).toEqual([
			{ kind: "user", text: "", images: [expect.anything()] },
			{ kind: "assistant", text: "one dot" },
		]);
	});

	it("shrinks an image larger than the model takes", async () => {
		faux.setResponses([fauxAssistantMessage("wide")]);
		const runtime = await open();
		const id = await runtime.conversation(undefined, "Note.md");
		const state = await settledState(runtime, id, () => runtime.prompt(id, "look", [png(4000, 10)]));
		const [asked] = state.blocks;
		const { data } = await runtime.image(id, asked?.kind === "user" ? asked.images![0]! : { entryId: 0, index: 0 });
		expect(Buffer.from(data, "base64").readUInt32BE(16)).toBe(2000);
	});

	it("refuses images the model can't read or that are damaged, and sends nothing", async () => {
		faux = fauxProvider({ models: [{ id: "blind", input: ["text"] }, { id: "sighted" }] });
		const runtime = await open();
		const id = await runtime.conversation(undefined, "Note.md");
		await expect(runtime.prompt(id, "look", [png(1, 1)])).rejects.toThrow("blind can't read images");
		await runtime.configure(id, { model: `${faux.getModel().provider}/sighted` });
		await expect(runtime.prompt(id, "look", [{ mimeType: "image/png", data: "bm90IGEgcG5n" }])).rejects.toThrow("An image is damaged");
		let state: ChatState | undefined;
		await (await runtime.watch(id, (now) => (state = now)))();
		expect(state).toEqual({ blocks: [], queued: [], busy: false });
	});

	it("shows extensions a message's images and sends the ones they return", async () => {
		faux.setResponses([fauxAssistantMessage("ok")]);
		const [given, replaced] = [png(1, 1), png(2, 2)];
		let seen: unknown;
		const runtime = await open({
			attach: async () => ({
				input: async (text, options) => {
					seen = options?.images;
					return { action: "transform", text, images: [{ type: "image", ...replaced }] };
				},
				close: async () => undefined,
			}),
		});
		const id = await runtime.conversation(undefined, "Note.md");
		const state = await settledState(runtime, id, () => runtime.prompt(id, "look", [given]));
		expect(seen).toEqual([{ type: "image", ...given }]);
		const [asked] = state.blocks;
		expect(await runtime.image(id, asked?.kind === "user" ? asked.images![0]! : { entryId: 0, index: 0 })).toEqual(replaced);
	});

	it("tells the model which note the conversation belongs to", async () => {
		let systemPrompt = "";
		faux.setResponses([
			(ctx) => {
				systemPrompt = JSON.stringify(ctx);
				return fauxAssistantMessage("ok");
			},
		]);
		const runtime = await open();
		const id = await runtime.conversation(undefined, "Projects/Kickoff.md");

		await settledState(runtime, id, () => runtime.prompt(id, "hi"));

		expect(systemPrompt).toContain("Projects/Kickoff.md");
		expect(systemPrompt).toContain(vault);
	});

	it("keeps a conversation across restarts and reuses it by id", async () => {
		faux.setResponses([fauxAssistantMessage("first answer")]);
		const db = join(vault, "keep.sqlite");
		const first = await open({ db });
		const id = await first.conversation(undefined, "Note.md");
		await settledState(first, id, () => first.prompt(id, "remember this"));
		await first.close();
		opened.splice(opened.indexOf(first), 1);

		const second = await open({ db });
		expect(await second.conversation(id, "Note.md")).toBe(id);
		let history: ChatState | undefined;
		const stop = await second.watch(id, (state) => (history = state));
		await stop();

		expect(history?.blocks.map((b) => b.text)).toEqual(["remember this", "first answer"]);
	});

	it("shows each tool call's own outcome when the provider reuses call ids across turns", async () => {
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("read", { path: "missing.md" }, { id: "call_1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("write", { path: "made.md", content: "x" }, { id: "call_1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const runtime = await open();
		const id = await runtime.conversation(undefined, "Note.md");
		const state = await settledState(runtime, id, () => runtime.prompt(id, "go"));
		expect(state.blocks.filter((block) => block.kind === "tool")).toMatchObject([
			{ kind: "tool", text: "read missing.md", status: "error" },
			{ kind: "tool", text: "write made.md", status: "done" },
		]);
	});

	it("gives each tool call its full arguments and output", async () => {
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "made.md", content: "hello there" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("read", { path: "missing.md" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const runtime = await open();
		const id = await runtime.conversation(undefined, "Note.md");
		const state = await settledState(runtime, id, () => runtime.prompt(id, "go"));
		const [write, read] = state.blocks.filter((block) => block.kind === "tool");
		expect(JSON.parse(write?.kind === "tool" ? write.args : "")).toEqual({ path: "made.md", content: "hello there" });
		expect(write).toMatchObject({ status: "done", output: expect.stringContaining("made.md") });
		expect(read).toMatchObject({ status: "error", output: expect.stringMatching(/missing\.md|ENOENT|not found/i) });
	});

	it("hands a conversation to pi in the terminal and picks a terminal session up again", async () => {
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "plan.md", content: "- ship" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Wrote the plan."),
			(context) => fauxAssistantMessage(`I remember: ${JSON.stringify(context.messages).includes("Wrote the plan.") ? "yes" : "no"}`),
		]);
		const runtime = await open();
		const id = await runtime.conversation(undefined, "Plan.md");
		await settledState(runtime, id, () => runtime.prompt(id, "write a plan"));

		const exported = await runtime.exportSession(id);
		const sessions = await runtime.terminalSessions();
		expect(sessions).toEqual([expect.objectContaining({ path: exported.path, id: exported.sessionId, title: "write a plan", messageCount: 4 })]);
		const piSession = SessionManager.open(exported.path, join(vault, ".pi-sessions")).buildSessionContext().messages;
		expect(piSession.map((message) => message.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);

		const imported = await runtime.importSession(exported.path, "Other.md");
		expect(imported).not.toBe(id);
		const state = await settledState(runtime, imported, () => runtime.prompt(imported, "do you remember?"));
		expect(state.blocks.map((block) => block.text)).toEqual(["write a plan", "write plan.md", "Wrote the plan.", "plan.md", "do you remember?", "I remember: yes"]);
	});

	it("rewrites a passage as asked and answers with only the new text", async () => {
		let sent = "";
		faux.setResponses([
			(ctx) => {
				sent = JSON.stringify(ctx);
				return fauxAssistantMessage("```markdown\nShip it on Friday.\n```");
			},
		]);
		const runtime = await open();
		expect(await runtime.rewrite("We will maybe try to ship it at some point on Friday.", "make it shorter", "Plan.md")).toBe("Ship it on Friday.");
		expect(sent).toContain("make it shorter");
		expect(sent).toContain("We will maybe try to ship it at some point on Friday.");
		expect(sent).toContain('the note \\"Plan.md\\"');
		expect(sent).toContain("Reply with only the rewritten passage");
	});

	it("lists models of providers that only know them after fetching their catalog", async () => {
		let fetched = false;
		const provider = Object.assign(Object.create(faux.provider), {
			getModels: () => (fetched ? faux.provider.getModels() : []),
			refreshModels: async () => {
				fetched = true;
			},
		});
		const runtime = await open({ provider });
		expect(await runtime.models()).toEqual([`${faux.getModel().provider}/${faux.getModel().id}`]);
	});

	it("lists available models and switches a conversation's model and thinking level, across restarts", async () => {
		faux = fauxProvider({ models: [{ id: "small" }, { id: "big", reasoning: true }] });
		faux.setResponses([(_context, _options, _state, model) => fauxAssistantMessage(`answered by ${model.id}`)]);
		const db = join(vault, "settings.sqlite");
		const first = await open({ db });
		const provider = faux.getModel().provider;
		expect(await first.models()).toEqual([`${provider}/small`, `${provider}/big`]);

		const id = await first.conversation(undefined, "Note.md");
		expect(await first.settings(id)).toEqual({ model: `${provider}/small`, thinkingLevel: "off", thinkingLevels: ["off"], contextWindow: faux.getModel().contextWindow });
		const changed = await first.configure(id, { model: `${provider}/big`, thinkingLevel: "high" });
		expect(changed).toMatchObject({ model: `${provider}/big`, thinkingLevel: "high" });
		expect(changed.thinkingLevels).toContain("high");

		const state = await settledState(first, id, () => first.prompt(id, "who are you"));
		expect(state.blocks.at(-1)).toEqual({ kind: "assistant", text: "answered by big" });
		await first.close();
		opened.splice(opened.indexOf(first), 1);

		const second = await open({ db });
		expect(await second.settings(id)).toMatchObject({ model: `${provider}/big`, thinkingLevel: "high" });
	});

	it("thinks at medium by default, in conversations, quick prompts and rewrites", async () => {
		faux = fauxProvider({ models: [{ id: "thinker", reasoning: true }] });
		const levels: unknown[] = [];
		const answer = (_context: unknown, options: unknown) => {
			levels.push((options as { reasoning?: string }).reasoning);
			return fauxAssistantMessage("ok");
		};
		faux.setResponses([answer, answer, answer]);
		const runtime = await open();
		const id = await runtime.conversation(undefined, "Note.md");
		expect(await runtime.settings(id)).toMatchObject({ thinkingLevel: "medium" });

		await settledState(runtime, id, () => runtime.prompt(id, "hi"));
		await runtime.quick("hi", "Note.md");
		await runtime.rewrite("text", "shorter", "Note.md");

		expect(levels).toEqual(["medium", "medium", "medium"]);
	});

	it("shows thinking off on a model that can't think, and medium after switching to one that can", async () => {
		faux = fauxProvider({ models: [{ id: "small" }, { id: "big", reasoning: true }] });
		const runtime = await open();
		const id = await runtime.conversation(undefined, "Note.md");
		expect(await runtime.settings(id)).toMatchObject({ thinkingLevel: "off" });
		expect(await runtime.configure(id, { model: `${faux.getModel().provider}/big` })).toMatchObject({ thinkingLevel: "medium" });
	});

	const long = (topic: string) => `${topic} ${"word ".repeat(20_000)}`;

	it("summarizes earlier messages on demand, keeps them in the chat, and continues from the summary", async () => {
		const sent: string[] = [];
		const answer = (text: string) => (ctx: unknown) => {
			sent.push(JSON.stringify(ctx));
			return fauxAssistantMessage(text);
		};
		faux.setResponses([answer("noted"), answer("noted too"), answer("The user talked about apples."), answer("done")]);
		const runtime = await open();
		const id = await runtime.conversation(undefined, "Note.md");
		await settledState(runtime, id, () => runtime.prompt(id, long("apples")));
		const before = await settledState(runtime, id, () => runtime.prompt(id, long("pears")));
		const seen: ChatState[] = [];
		const stop = await runtime.watch(id, (state) => seen.push(state));

		expect(await runtime.compact(id, "keep the fruit names")).toBe("done");

		await expect.poll(() => seen.at(-1)?.blocks.at(-1)).toEqual({ kind: "summary", text: "The user talked about apples.", automatic: false });
		await stop();
		expect(seen.some((state) => state.summarizing === "manual")).toBe(true);
		const after = seen.at(-1)!;
		expect(after.summarizing).toBeUndefined();
		expect(after.blocks.slice(0, -1)).toEqual(before.blocks);
		expect(after.contextTokens).toBeLessThan(before.contextTokens! * 0.7);
		expect(sent[2]).toContain("keep the fruit names");

		await settledState(runtime, id, () => runtime.prompt(id, "go on"));
		expect(sent[3]).toContain("The user talked about apples.");
		expect(sent[3]).not.toContain("apples word");
		expect(sent[3]).toContain("pears word");
	});

	it("marks where a conversation that ran out of room was summarized automatically", async () => {
		faux = fauxProvider({ models: [{ id: "small", contextWindow: 60_000 }] });
		faux.setResponses(["one", "two", "three", "four"].map((text) => fauxAssistantMessage(text)));
		const runtime = await open();
		const id = await runtime.conversation(undefined, "Note.md");
		await settledState(runtime, id, () => runtime.prompt(id, long("apples")));
		const state = await settledState(runtime, id, () => runtime.prompt(id, long("pears")));
		expect(state.blocks).toContainEqual({ kind: "summary", text: "two", automatic: true });
		expect(state.blocks.at(-1)).toEqual({ kind: "assistant", text: "three" });
	});

	it("has nothing to summarize in a short conversation", async () => {
		faux.setResponses([fauxAssistantMessage("hello")]);
		const runtime = await open();
		const id = await runtime.conversation(undefined, "Note.md");
		const state = await settledState(runtime, id, () => runtime.prompt(id, "hi"));
		expect(await runtime.compact(id)).toBe("nothing");
		expect(state.contextTokens).toBeGreaterThan(0);
		expect((await runtime.settings(id)).contextWindow).toBe(faux.getModel().contextWindow);
	});

	it("cancels a summary the user stops, and says why one failed", async () => {
		faux.setResponses([
			fauxAssistantMessage("noted"),
			fauxAssistantMessage("noted too"),
			(_context, options) =>
				new Promise((resolve) => options?.signal?.addEventListener("abort", () => resolve(fauxAssistantMessage("late")), { once: true })),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "model said no" }),
		]);
		const runtime = await open();
		const id = await runtime.conversation(undefined, "Note.md");
		await settledState(runtime, id, () => runtime.prompt(id, long("apples")));
		await settledState(runtime, id, () => runtime.prompt(id, long("pears")));

		const cancelled = runtime.compact(id);
		await expect.poll(() => faux.state.callCount).toBe(3);
		await runtime.abort(id);
		expect(await cancelled).toBe("cancelled");

		await expect(runtime.compact(id)).rejects.toThrow("model said no");
	});

	it("starts a new conversation for an unknown id", async () => {
		const runtime = await open();
		const id = await runtime.conversation(999_999, "Note.md");
		expect(id).not.toBe(999_999);
		expect(await runtime.conversation(id, "Note.md")).toBe(id);
	});

	it("runs tools in the vault and shows them", async () => {
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "Inbox/todo.md", content: "- milk" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Wrote it"),
		]);
		const runtime = await open();
		const id = await runtime.conversation(undefined, "Note.md");

		const state = await settledState(runtime, id, () => runtime.prompt(id, "add milk"));

		expect(await readFile(join(vault, "Inbox/todo.md"), "utf8")).toBe("- milk");
		expect(state.blocks).toContainEqual(expect.objectContaining({ kind: "tool", text: "write Inbox/todo.md", status: "done" }));
		expect(state.blocks).toContainEqual({ kind: "assistant", text: "Wrote it" });
	});

	it("returns a quick prompt's answer after acting on the vault", async () => {
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "quick.md", content: "x" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Created quick.md")]),
		]);
		const runtime = await open();

		const answer = await runtime.quick("make a note", "Note.md");

		expect(answer).toBe("Created quick.md");
		expect(await readFile(join(vault, "quick.md"), "utf8")).toBe("x");
	});

	it("lets extensions transform or handle input", async () => {
		const seen: string[] = [];
		faux.setResponses([
			(ctx) => {
				seen.push(JSON.stringify(ctx.messages.at(-1)));
				return fauxAssistantMessage("ok");
			},
		]);
		const results: InputResult[] = [{ action: "handled" }, { action: "transform", text: "rewritten" }];
		const runtime = await open({
			attach: async () => ({ input: async () => results.shift()!, close: async () => {} }),
		});
		const id = await runtime.conversation(undefined, "Note.md");

		await runtime.prompt(id, "/local-command");
		await settledState(runtime, id, () => runtime.prompt(id, "original"));

		expect(seen).toHaveLength(1);
		expect(seen[0]).toContain("rewritten");
	});

	it("queues messages sent while pi is working, sends them in order, and lets one be taken back", async () => {
		const { answer, release } = heldAnswer("first done");
		faux.setResponses([answer, fauxAssistantMessage("third done")]);
		const runtime = await open();
		const id = await runtime.conversation(undefined, "Note.md");
		let state!: ChatState;
		await runtime.watch(id, (next) => (state = next));
		await runtime.prompt(id, "first");
		await runtime.prompt(id, "second");
		await runtime.prompt(id, "third");

		await expect.poll(() => state.queued.map((message) => message.text)).toEqual(["second", "third"]);
		expect(state.blocks.map((block) => block.text)).toEqual(["first"]);
		const second = state.queued[0]!.id;
		expect(await runtime.unqueue(id, second)).toEqual([]);
		await expect.poll(() => state.queued.map((message) => message.text)).toEqual(["third"]);

		release();
		await expect.poll(() => state.blocks.map((block) => block.text)).toEqual(["first", "first done", "third", "third done"]);
		expect(state.queued).toEqual([]);
		expect(await runtime.unqueue(id, second)).toBeUndefined();
	});

	it("gives back the images of a queued message that is taken back", async () => {
		faux = fauxProvider({ models: [{ id: "seeing", input: ["text", "image"] }] });
		const { answer, release } = heldAnswer("first done");
		faux.setResponses([answer]);
		const runtime = await open();
		const id = await runtime.conversation(undefined, "Note.md");
		let state!: ChatState;
		await runtime.watch(id, (next) => (state = next));
		await runtime.prompt(id, "first");
		await runtime.prompt(id, "look", [png(1, 1), png(2, 1)]);
		await expect.poll(() => state.queued).toEqual([{ id: expect.any(Number), text: "look", images: 2 }]);

		expect(await runtime.unqueue(id, state.queued[0]!.id)).toEqual([png(1, 1), png(2, 1)]);

		await expect.poll(() => state.queued).toEqual([]);
		release();
	});

	it("shows a queued prompt template as it was typed", async () => {
		const { answer, release } = heldAnswer("first done");
		faux.setResponses([answer, (ctx) => fauxAssistantMessage(JSON.stringify(ctx.messages.at(-1)).includes("a long template") ? "expanded" : "typed")]);
		const runtime = await open({ expand: (text) => text.replace("/template", "a long template") });
		const id = await runtime.conversation(undefined, "Note.md");
		let state!: ChatState;
		await runtime.watch(id, (next) => (state = next));
		await runtime.prompt(id, "first");
		await runtime.prompt(id, "/template now");

		await expect.poll(() => state.queued.map((message) => message.text)).toEqual(["/template now"]);
		release();
		await expect.poll(() => state.blocks.at(-1)?.text).toBe("expanded");
	});

	it("reports when its conversations database fails", async () => {
		const storage = new MemoryStorage();
		const runtime = await open({ storage });
		const failures: unknown[] = [];
		runtime.onFailure((error) => failures.push(error));
		storage.commit = () => Promise.reject(new Error("disk gone"));

		await expect(runtime.conversation(undefined, "a.md")).rejects.toThrow();

		await expect.poll(() => failures.map((error) => (error as Error).message)).toEqual(["disk gone"]);
	});
});
