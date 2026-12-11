export type Block =
	| { kind: "user"; text: string }
	| { kind: "assistant"; text: string }
	| { kind: "tool"; text: string; status: "running" | "done" | "error"; args: string; output?: string }
	| { kind: "notice"; text: string };

export interface ChatState {
	blocks: Block[];
	busy: boolean;
}

/** A dialog an extension opened, such as ctx.ui.confirm; the answer goes back to it. */
export interface DialogRequest {
	dialogId: number;
	conversationId: number;
	method: "select" | "confirm" | "input" | "editor" | "notify";
	args: unknown[];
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
