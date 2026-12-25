import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ChatState, NoteChange } from "../../src/protocol";
import { AgentRuntime } from "../src/runtime";

let root: string;
let vault: string;
let faux: ReturnType<typeof fauxProvider>;
let runtime: AgentRuntime;
let id: number;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "pi-changes-"));
	vault = await mkdtemp(join(root, "vault-"));
	faux = fauxProvider();
	await start();
	id = await runtime.conversation(undefined, "Note.md");
});

afterEach(async () => {
	await runtime.close();
	await rm(root, { recursive: true, force: true });
});

async function start(): Promise<void> {
	const models = createModels();
	models.setProvider(faux.provider);
	const model = faux.getModel();
	runtime = await AgentRuntime.open({
		vault,
		storage: await openNodeSqliteStorage(join(root, "pi.sqlite")),
		models,
		model: { provider: model.provider, modelId: model.id },
	});
}

type Call = ReturnType<typeof fauxToolCall>;
const write = (path: string, content: string) => fauxToolCall("write", { path, content });
const edit = (path: string, oldText: string, newText: string) => fauxToolCall("edit", { path, edits: [{ oldText, newText }] });

/** Runs one answer that makes `calls`, one round each, with `between` running before the last answer text. */
async function answer(calls: Call[], between?: () => Promise<void>): Promise<ChatState> {
	faux.setResponses([
		...calls.map((call, index) => async () => {
			if (index === calls.length - 1) await between?.();
			return fauxAssistantMessage([call], { stopReason: "toolUse" as const });
		}),
		fauxAssistantMessage("done"),
	]);
	let sawBusy = false;
	let resolve!: (state: ChatState) => void;
	const settled = new Promise<ChatState>((r) => (resolve = r));
	const stop = await runtime.watch(id, (state) => {
		if (state.busy) {
			sawBusy = true;
			expect(state.blocks.at(-1)?.kind).not.toBe("changes");
		} else if (sawBusy) resolve(state);
	});
	await runtime.prompt(id, "go");
	const state = await settled;
	await stop();
	return state;
}

async function state(): Promise<ChatState> {
	let latest!: ChatState;
	await (await runtime.watch(id, (value) => (latest = value)))();
	return latest;
}

const changesIn = ({ blocks }: ChatState): NoteChange[][] => blocks.flatMap((block) => (block.kind === "changes" ? [block.changes] : []));
const put = (path: string, text: string) => writeFile(join(vault, path), text);
const read = (path: string) => readFile(join(vault, path), "utf8");

it("lists what an answer changed after its text, one entry per file with the net diff", async () => {
	await put("Plan.md", "# Plan\n\nold\n");
	const result = await answer([edit("Plan.md", "old", "newer"), edit("Plan.md", "newer", "newest"), write("Made.md", "a\nb\n")]);

	expect(result.blocks.at(-1)?.kind).toBe("changes");
	expect(changesIn(result)).toEqual([
		[
			{ id: expect.any(Number), path: "Plan.md", created: false, undone: false, added: 1, removed: 1, diff: [" # Plan", " ", "-old", "+newest"], hiddenLines: 0 },
			{ id: expect.any(Number), path: "Made.md", created: true, undone: false, added: 2, removed: 0, diff: ["+a", "+b"], hiddenLines: 0 },
		],
	]);
});

it("lists nothing for an answer that changed no text", async () => {
	await put("Same.md", "same");
	expect(changesIn(await answer([write("Same.md", "same"), fauxToolCall("read", { path: "Same.md" }), edit("Same.md", "missing", "x")]))).toEqual([]);
});

it("restores an edited file and deletes a created one, and remembers that across restarts", async () => {
	await put("Plan.md", "\uFEFFone\r\ntwo\r\n");
	const [changes] = changesIn(await answer([edit("Plan.md", "two", "2"), write("Made.md", "made")]));

	await runtime.undo(id, changes![0]!.id);
	expect(await read("Plan.md")).toBe("\uFEFFone\r\ntwo\r\n");
	expect(changesIn(await state())[0]!.map((change) => change.undone)).toEqual([true, false]);

	await runtime.close();
	await start();
	await runtime.undo(id, changes![1]!.id);
	await expect(access(join(vault, "Made.md"))).rejects.toThrow();
	expect(changesIn(await state())[0]!.map((change) => change.undone)).toEqual([true, true]);
	await expect(runtime.undo(id, changes![0]!.id)).rejects.toThrow("already undone");
});

it("undoes an older answer's change and keeps a newer one's", async () => {
	await put("List.md", "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n");
	await answer([edit("List.md", "a\n", "A\n")]);
	const [first, second] = changesIn(await answer([edit("List.md", "j\n", "J\n")]));
	expect(second![0]!.diff).toContain("+J");

	await runtime.undo(id, first![0]!.id);

	expect(await read("List.md")).toBe("a\nb\nc\nd\ne\nf\ng\nh\ni\nJ\n");
});

it("keeps what the user wrote since, during the answer or after it", async () => {
	await put("Note.md", "1\n2\n3\n4\n5\n6\n7\n8\n9\n");
	const [changes] = changesIn(
		await answer([edit("Note.md", "1\n", "one\n"), edit("Note.md", "9\n", "nine\n")], async () => put("Note.md", (await read("Note.md")).replace("5\n", "5 mine\n"))),
	);
	expect(changes![0]!).toMatchObject({ added: 2, removed: 2 });
	await put("Note.md", `top\n${await read("Note.md")}`);

	await runtime.undo(id, changes![0]!.id);

	expect(await read("Note.md")).toBe("top\n1\n2\n3\n4\n5 mine\n6\n7\n8\n9\n");
});

it("changes nothing when the same lines were edited since, or a created file was", async () => {
	await put("Plan.md", "old\n");
	const [changes] = changesIn(await answer([edit("Plan.md", "old", "new"), write("Made.md", "made")]));
	await put("Plan.md", "new, and mine\n");
	await put("Made.md", "made, and mine");

	await expect(runtime.undo(id, changes![0]!.id)).rejects.toThrow("Plan.md changed since");
	await expect(runtime.undo(id, changes![1]!.id)).rejects.toThrow("Made.md changed since");
	expect(await read("Plan.md")).toBe("new, and mine\n");
	expect(await read("Made.md")).toBe("made, and mine");

	await rm(join(vault, "Plan.md"));
	await expect(runtime.undo(id, changes![0]!.id)).rejects.toThrow("moved or deleted");
	expect(changesIn(await state())[0]!.map((change) => change.undone)).toEqual([false, false]);
});

it("refuses to undo while pi is working", async () => {
	await put("Plan.md", "old");
	const [changes] = changesIn(await answer([edit("Plan.md", "old", "new")]));
	let refused: unknown;
	await answer([fauxToolCall("read", { path: "Plan.md" })], async () => {
		refused = await runtime.undo(id, changes![0]!.id).catch((error: Error) => error.message);
	});
	expect(refused).toContain("still working");
	expect(await read("Plan.md")).toBe("new");
});

it("leaves out a file that wasn't text, which undo couldn't restore", async () => {
	await writeFile(join(vault, "image.png"), Buffer.from([0x89, 0x50, 0xff, 0x00]));
	expect(changesIn(await answer([write("image.png", "text now")]))).toEqual([]);
});
