export type Block =
	| { kind: "user"; text: string }
	| { kind: "assistant"; text: string }
	| { kind: "tool"; text: string; status: "running" | "done" | "error"; args: string; output?: string }
	| { kind: "notice"; text: string };

export interface ChatState {
	blocks: Block[];
	busy: boolean;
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
