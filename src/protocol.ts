export const DEFAULT_THINKING_LEVEL = "medium" as const;

/** An image sent with a message; `data` is base64. */
export interface ImageAttachment {
	mimeType: string;
	data: string;
}

/** Where a conversation keeps a sent image. Chat states carry this instead of the image, since they are resent on every token. */
export interface ImageRef {
	entryId: number;
	index: number;
}

export type Block =
	| { kind: "user"; text: string; images?: ImageRef[] }
	| { kind: "assistant"; text: string }
	| { kind: "tool"; text: string; status: "running" | "done" | "error"; args: string; output?: string }
	| { kind: "notice"; text: string }
	| { kind: "changes"; text: string; changes: NoteChange[] }
	/** Where pi replaced the messages before with a summary; `automatic` when the user did not ask for it. */
	| { kind: "summary"; text: string; automatic: boolean };

/** What one answer changed in one file with pi's write and edit tools. */
export interface NoteChange {
	id: number;
	/** Relative to the vault, or absolute for a file outside it. */
	path: string;
	created: boolean;
	undone: boolean;
	added: number;
	removed: number;
	/** Lines starting with "+", "-" or " "; "@" alone separates parts of the file. */
	diff: string[];
	/** How many more lines the diff has. */
	hiddenLines: number;
}

/** A message sent while pi was working, waiting for its turn. */
export interface QueuedMessage {
	id: number;
	text: string;
	/** How many images it carries; absent without any. */
	images?: number;
}

/** A message that isn't sent, or was taken back. */
export interface MessageDraft {
	text: string;
	images: ImageAttachment[];
}

export interface ChatState {
	blocks: Block[];
	queued: QueuedMessage[];
	busy: boolean;
	/** Set while pi summarizes earlier messages; `manual` when the user asked, and then aborting cancels it. */
	summarizing?: "manual" | "automatic";
	/** Roughly how much of the model's context the conversation takes; absent while it is empty. */
	contextTokens?: number;
	/** The pi-modes workflow mode, such as `build`; absent when the extension isn't installed. */
	mode?: string;
}

/**
 * A dialog an extension opened, such as ctx.ui.confirm; the answer goes back to it. "status" is ctx.ui.setStatus,
 * args [key, text | null]. "ask" is the plugin's own ask_user form, args [AskQuestion[]], answered with an AskAnswer or undefined.
 */
export interface DialogRequest {
	dialogId: number;
	conversationId: number;
	method: "select" | "confirm" | "input" | "editor" | "notify" | "status" | "ask";
	args: unknown[];
}

/** One ask_user option, as the model writes it. */
export interface AskOption {
	value: string;
	label: string;
	description?: string;
	recommended?: boolean;
	action?: { type: "mode-switch"; mode?: string };
}

/** One ask_user question, with label and options filled in. */
export interface AskQuestion {
	id: string;
	label: string;
	prompt: string;
	type: "single" | "multi" | "text";
	context?: string;
	options: AskOption[];
}

/** What the user submitted in the ask_user form: chosen option values per question, or text for text questions. */
export interface AskAnswer {
	answers: { id: string; values: string[]; text?: string }[];
	note?: string;
}

/** A pi session in the vault, such as one started by pi in the terminal. */
export interface TerminalSession {
	path: string;
	id: string;
	title: string;
	modified: number;
	messageCount: number;
}

export interface ConversationSettings {
	model: string | null;
	thinkingLevel: string;
	thinkingLevels: string[];
	/** How many tokens the model can hold; absent when unknown. */
	contextWindow?: number;
}

/** How a /compact ended; `nothing` when the conversation is too short to have messages worth summarizing. */
export type CompactResult = "done" | "nothing" | "cancelled";

export interface SettingsChange {
	model?: string;
	thinkingLevel?: string;
}
