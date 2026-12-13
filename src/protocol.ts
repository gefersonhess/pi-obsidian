export type Block =
	| { kind: "user"; text: string }
	| { kind: "assistant"; text: string }
	| { kind: "tool"; text: string; status: "running" | "done" | "error"; args: string; output?: string }
	| { kind: "notice"; text: string };

export interface ChatState {
	blocks: Block[];
	busy: boolean;
	/** The pi-modes workflow mode, such as `build`; absent when the extension isn't installed. */
	mode?: string;
}

/** A dialog an extension opened, such as ctx.ui.confirm; the answer goes back to it. "status" is ctx.ui.setStatus, args [key, text | null]. */
export interface DialogRequest {
	dialogId: number;
	conversationId: number;
	method: "select" | "confirm" | "input" | "editor" | "notify" | "status";
	args: unknown[];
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
}

export interface SettingsChange {
	model?: string;
	thinkingLevel?: string;
}
