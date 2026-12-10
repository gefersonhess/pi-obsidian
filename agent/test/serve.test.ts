import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AgentRuntime } from "../src/runtime";
import { serve } from "../src/serve";

let vault: string;
let runtime: AgentRuntime;
let input: PassThrough;
let records: Record<string, unknown>[];
let served: Promise<void>;
let waiters: (() => void)[];

beforeEach(async () => {
	vault = await mkdtemp(join(tmpdir(), "pi-serve-"));
	const faux = fauxProvider();
	faux.setResponses([fauxAssistantMessage("pong"), fauxAssistantMessage("quick done")]);
	const models = createModels();
	models.setProvider(faux.provider);
	const model = faux.getModel();
	runtime = await AgentRuntime.open({
		vault,
		storage: new MemoryStorage(),
		models,
		model: { provider: model.provider, modelId: model.id },
	});
	input = new PassThrough();
	const output = new PassThrough();
	records = [];
	waiters = [];
	let buffer = "";
	output.setEncoding("utf8");
	output.on("data", (chunk: string) => {
		buffer += chunk;
		const lines = buffer.split("\n");
		buffer = lines.pop()!;
		for (const line of lines) records.push(JSON.parse(line));
		for (const wake of waiters.splice(0)) wake();
	});
	served = serve(runtime, input, output);
});

afterEach(async () => {
	input.end();
	await served;
	await runtime.close();
	await rm(vault, { recursive: true, force: true });
});

async function until<T>(find: () => T | undefined): Promise<T> {
	for (;;) {
		const found = find();
		if (found !== undefined) return found;
		await new Promise<void>((resolve) => waiters.push(resolve));
	}
}

function request(id: string, body: object): Promise<Record<string, unknown>> {
	input.write(`${JSON.stringify({ id, ...body })}\n`);
	return until(() => records.find((r) => r.type === "response" && r.id === id));
}

it("streams conversation state and answers requests over JSONL", async () => {
	const created = await request("1", { type: "conversation", notePath: "A.md" });
	const conversationId = (created.data as { conversationId: number }).conversationId;
	await request("2", { type: "watch", conversationId });
	await request("3", { type: "prompt", conversationId, text: "ping" });

	const final = await until(() =>
		records.find((r) => {
			const state = r.state as { busy: boolean; blocks: { text: string }[] } | undefined;
			return r.type === "state" && state && !state.busy && state.blocks.some((b) => b.text === "pong") ? r : undefined;
		}),
	);
	expect(final.conversationId).toBe(conversationId);

	const quick = await request("4", { type: "quick", text: "do it" });
	expect(quick).toMatchObject({ success: true, data: { answer: "quick done" } });
});

it("reports unknown requests as failures", async () => {
	expect(await request("x", { type: "nope" })).toMatchObject({ success: false, error: "Unknown request nope" });
});

it("lists models and changes a conversation's model settings", async () => {
	const created = await request("1", { type: "conversation", notePath: "A.md" });
	const conversationId = (created.data as { conversationId: number }).conversationId;
	const { data } = await request("2", { type: "models" });
	const [model] = (data as { models: string[] }).models;
	expect(await request("3", { type: "settings", conversationId })).toMatchObject({ success: true, data: { model, thinkingLevel: "off" } });
	expect(await request("4", { type: "configure", conversationId, model: "nobody" })).toMatchObject({ success: false, error: "Expected provider/model, got nobody" });
});
