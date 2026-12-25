import type { Readable, Writable } from "node:stream";
import { splitLines } from "../../src/lines";
import type { ImageAttachment } from "../../src/protocol";
import type { AgentRuntime } from "./runtime";

type Request = { id: string; type: string; [key: string]: unknown };

/** Dialogs that extensions open, such as ctx.ui.confirm, which the app shows and answers. */
export class Dialogs {
	send: ((record: object) => void) | undefined;
	private readonly open = new Map<number, (value: unknown) => void>();
	private nextId = 0;

	ask = (conversationId: number, method: string, args: unknown[]): Promise<unknown> => {
		if (!this.send) return Promise.resolve(undefined);
		const dialogId = ++this.nextId;
		this.send({ type: "dialog", dialogId, conversationId, method, args });
		if (method === "notify" || method === "status") return Promise.resolve(undefined);
		return new Promise((resolve) => this.open.set(dialogId, resolve));
	};

	answer(dialogId: number, value: unknown): void {
		this.open.get(dialogId)?.(value);
		this.open.delete(dialogId);
	}
}

export function serve(runtime: AgentRuntime, input: Readable, output: Writable, dialogs = new Dialogs()): Promise<void> {
	const watches = new Map<number, () => Promise<void>>();
	const send = (record: object) => output.write(`${JSON.stringify(record)}\n`);
	dialogs.send = send;

	const handlers: Record<string, (request: Request) => Promise<unknown>> = {
		conversation: async ({ conversationId, notePath }) => ({
			conversationId: await runtime.conversation(conversationId as number | undefined, String(notePath)),
		}),
		watch: async ({ conversationId }) => {
			const id = Number(conversationId);
			if (watches.has(id)) return null;
			watches.set(id, await runtime.watch(id, (state) => send({ type: "state", conversationId: id, state })));
			return null;
		},
		unwatch: async ({ conversationId }) => {
			const stop = watches.get(Number(conversationId));
			watches.delete(Number(conversationId));
			await stop?.();
			return null;
		},
		prompt: ({ conversationId, text, images }) =>
			runtime.prompt(Number(conversationId), String(text), images as ImageAttachment[] | undefined).then(() => null),
		unqueue: async ({ conversationId, messageId }) => ({ images: await runtime.unqueue(Number(conversationId), Number(messageId)) }),
		image: ({ conversationId, entryId, index }) => runtime.image(Number(conversationId), { entryId: Number(entryId), index: Number(index) }),
		abort: ({ conversationId }) => runtime.abort(Number(conversationId)).then(() => null),
		compact: async ({ conversationId, instructions }) => ({
			result: await runtime.compact(Number(conversationId), instructions as string | undefined),
		}),
		undo: ({ conversationId, changeId }) => runtime.undo(Number(conversationId), Number(changeId)).then(() => null),
		models: async () => ({ models: await runtime.models() }),
		settings: ({ conversationId }) => runtime.settings(Number(conversationId)),
		configure: ({ conversationId, model, thinkingLevel }) =>
			runtime.configure(Number(conversationId), { model: model as string | undefined, thinkingLevel: thinkingLevel as string | undefined }),
		terminalSessions: async () => ({ sessions: await runtime.terminalSessions() }),
		importSession: async ({ path, notePath }) => ({ conversationId: await runtime.importSession(String(path), String(notePath)) }),
		exportSession: ({ conversationId }) => runtime.exportSession(Number(conversationId)),
		rewrite: async ({ passage, request, notePath, model }) => ({
			text: await runtime.rewrite(String(passage), String(request), String(notePath), model as string | undefined),
		}),
		answer: async ({ dialogId, value }) => {
			dialogs.answer(Number(dialogId), value);
			return null;
		},
		quick: async ({ text, notePath, model }) => ({
			answer: await runtime.quick(String(text), notePath as string | undefined, model as string | undefined),
		}),
	};

	const handle = async (request: Request) => {
		const handler = handlers[request.type];
		try {
			if (!handler) throw new Error(`Unknown request ${request.type}`);
			send({ type: "response", id: request.id, success: true, data: await handler(request) });
		} catch (error) {
			send({ type: "response", id: request.id, success: false, error: error instanceof Error ? error.message : String(error) });
		}
	};

	return new Promise((resolve) => {
		input.setEncoding("utf8");
		input.on(
			"data",
			splitLines((line) => {
				if (!line.trim()) return;
				try {
					void handle(JSON.parse(line) as Request);
				} catch {
					send({ type: "response", success: false, error: "Malformed request" });
				}
			}),
		);
		input.on("end", async () => {
			await Promise.all([...watches.values()].map((stop) => stop()));
			resolve();
		});
	});
}
