export type Block =
	| { kind: "user"; text: string }
	| { kind: "assistant"; text: string }
	| { kind: "tool"; text: string; status: "running" | "done" | "error" }
	| { kind: "notice"; text: string };

export interface ChatState {
	blocks: Block[];
	busy: boolean;
}
