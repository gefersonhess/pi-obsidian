import type { Block, ChatState } from "../../src/protocol";

interface Part {
	type: string;
	text?: string;
	name?: string;
	id?: string;
	arguments?: Record<string, unknown>;
}

interface Message {
	role: string;
	content?: string | Part[];
	stopReason?: string;
	errorMessage?: string;
	toolCallId?: string;
	isError?: boolean;
}

interface ViewLike {
	readonly entries: readonly { readonly kind: string; readonly model?: readonly unknown[] }[];
	readonly docs: Readonly<Record<string, unknown>>;
}

interface Live {
	run?: unknown;
	generation?: { message?: Message; retry?: { error: string } };
	runFailure?: { reason: string; detail?: string };
}

const ARG_PREVIEW = 80;

export function chatState(view: ViewLike): ChatState {
	const live = (view.docs["pi.live"] ?? {}) as Live;
	const busy = live.run !== undefined;
	const messages = view.entries.flatMap((entry) => (entry.kind === "pi.compaction" ? [] : ((entry.model ?? []) as Message[])));

	const blocks: Block[] = [];
	messages.forEach((message, index) => {
		if (message.role === "user") pushText(blocks, "user", textOf(message.content));
		if (message.role !== "assistant") return;
		const results = resultsAfter(messages, index);
		for (const part of partsOf(message.content)) {
			if (part.type === "text") pushText(blocks, "assistant", part.text ?? "");
			if (part.type === "toolCall") {
				const result = results.get(part.id);
				const status = result === undefined ? (busy ? "running" : "error") : result ? "error" : "done";
				blocks.push({ kind: "tool", text: describeCall(part), status });
			}
		}
		if (message.stopReason === "error" && message.errorMessage) blocks.push({ kind: "notice", text: message.errorMessage });
	});
	if (live.generation?.message) pushText(blocks, "assistant", textOf(live.generation.message.content));
	if (live.generation?.retry) blocks.push({ kind: "notice", text: `Retrying: ${live.generation.retry.error}` });
	if (!busy && live.runFailure && live.runFailure.reason !== "aborted") {
		const { reason, detail } = live.runFailure;
		blocks.push({ kind: "notice", text: detail ? `${reason}: ${detail}` : reason });
	}
	return { blocks, busy };
}

export function lastAnswer(view: ViewLike): string {
	const blocks = chatState(view).blocks;
	return [...blocks].reverse().find((block) => block.kind === "assistant")?.text ?? "";
}

/** Whether each tool call of the assistant message at `index` failed. Some providers reuse call ids across turns. */
function resultsAfter(messages: Message[], index: number): Map<string | undefined, boolean> {
	const results = new Map<string | undefined, boolean>();
	for (const message of messages.slice(index + 1)) {
		if (message.role !== "toolResult") break;
		results.set(message.toolCallId, message.isError === true);
	}
	return results;
}

function pushText(blocks: Block[], kind: "user" | "assistant", text: string): void {
	if (text.trim()) blocks.push({ kind, text: text.trim() });
}

function partsOf(content: Message["content"]): Part[] {
	return typeof content === "string" ? [{ type: "text", text: content }] : (content ?? []);
}

function textOf(content: Message["content"]): string {
	return partsOf(content)
		.filter((part) => part.type === "text")
		.map((part) => part.text ?? "")
		.join("\n");
}

function describeCall(call: Part): string {
	const args = call.arguments ?? {};
	const main = args.path ?? args.command ?? Object.values(args)[0];
	if (main === undefined) return String(call.name);
	const preview = typeof main === "string" ? main : JSON.stringify(main);
	return `${call.name} ${preview.length > ARG_PREVIEW ? `${preview.slice(0, ARG_PREVIEW)}…` : preview}`;
}
