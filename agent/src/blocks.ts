import type { Block, ChatState, ImageAttachment, ImageRef } from "../../src/protocol";

interface Part {
	type: string;
	text?: string;
	name?: string;
	id?: string;
	arguments?: Record<string, unknown>;
	mimeType?: string;
	data?: string;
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
	readonly entries: readonly { readonly id: number; readonly kind: string; readonly model?: readonly unknown[]; readonly data?: unknown }[];
	readonly docs: Readonly<Record<string, unknown>>;
}

interface Live {
	run?: unknown;
	generation?: { message?: Message; retry?: { error: string } };
	runFailure?: { reason: string; detail?: string };
}

const ARG_PREVIEW = 80;
const OUTPUT_LIMIT = 4000;
/** The entry pi-modes appends on every mode switch; the extension adapter prefixes it with `piext.`. */
const MODE_ENTRY = "piext.pi-mode";

export function chatState(view: ViewLike): ChatState {
	const live = (view.docs["pi.live"] ?? {}) as Live;
	const busy = live.run !== undefined;
	const mode = modeOf(view);
	const entries = view.entries.filter((entry) => entry.kind !== "pi.compaction");
	const messages = entries.flatMap((entry) => (entry.model ?? []) as Message[]);
	const images = new Map(entries.flatMap((entry) => imageRefs(entry)));

	const blocks: Block[] = [];
	messages.forEach((message, index) => {
		if (message.role === "user") {
			const text = textOf(message.content).trim();
			const refs = images.get(message);
			if (text || refs) blocks.push({ kind: "user", text, ...(refs && { images: refs }) });
		}
		if (message.role !== "assistant") return;
		const results = resultsAfter(messages, index);
		for (const part of partsOf(message.content)) {
			if (part.type === "text") pushAnswer(blocks, part.text ?? "");
			if (part.type === "toolCall") {
				const result = results.get(part.id);
				const status = result === undefined ? (busy ? "running" : "error") : result.isError === true ? "error" : "done";
				const output = result && clip(textOf(result.content));
				blocks.push({ kind: "tool", text: describeCall(part), status, args: JSON.stringify(part.arguments ?? {}, null, 2), ...(output && { output }) });
			}
		}
		if (message.stopReason === "error" && message.errorMessage) blocks.push({ kind: "notice", text: message.errorMessage });
	});
	if (live.generation?.message) pushAnswer(blocks, textOf(live.generation.message.content));
	if (live.generation?.retry) blocks.push({ kind: "notice", text: `Retrying: ${live.generation.retry.error}` });
	if (!busy && live.runFailure && live.runFailure.reason !== "aborted") {
		const { reason, detail } = live.runFailure;
		blocks.push({ kind: "notice", text: detail ? `${reason}: ${detail}` : reason });
	}
	return { blocks, busy, ...(mode && { mode }) };
}

/** The workflow mode the pi-modes extension last recorded, such as `build`. */
function modeOf(view: ViewLike): string | undefined {
	for (let i = view.entries.length - 1; i >= 0; i--) {
		const entry = view.entries[i]!;
		const mode = (entry.data as { mode?: unknown } | undefined)?.mode;
		if (entry.kind === MODE_ENTRY && typeof mode === "string") return mode;
	}
	return undefined;
}

export function lastAnswer(view: ViewLike): string {
	const blocks = chatState(view).blocks;
	return [...blocks].reverse().find((block) => block.kind === "assistant")?.text ?? "";
}

/** The results of the tool calls of the assistant message at `index`. Some providers reuse call ids across turns. */
function resultsAfter(messages: Message[], index: number): Map<string | undefined, Message> {
	const results = new Map<string | undefined, Message>();
	for (const message of messages.slice(index + 1)) {
		if (message.role !== "toolResult") break;
		results.set(message.toolCallId, message);
	}
	return results;
}

function clip(text: string): string {
	return text.length > OUTPUT_LIMIT ? `${text.slice(0, OUTPUT_LIMIT)}\n… ${text.length - OUTPUT_LIMIT} more characters` : text;
}

function pushAnswer(blocks: Block[], text: string): void {
	if (text.trim()) blocks.push({ kind: "assistant", text: text.trim() });
}

/** The images in an entry's messages, in the order an ImageRef's index counts them. */
export function imagesOf(model: readonly unknown[] = []): ImageAttachment[] {
	return (model as Message[]).flatMap((message) => imageParts(message));
}

function imageRefs({ id, model = [] }: ViewLike["entries"][number]): [Message, ImageRef[]][] {
	let index = 0;
	return (model as Message[]).flatMap((message) => {
		const refs = imageParts(message).map(() => ({ entryId: id, index: index++ }));
		return refs.length > 0 ? [[message, refs] as [Message, ImageRef[]]] : [];
	});
}

function imageParts({ content }: Message): ImageAttachment[] {
	return partsOf(content)
		.filter((part) => part.type === "image")
		.map(({ mimeType = "", data = "" }) => ({ mimeType, data }));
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
