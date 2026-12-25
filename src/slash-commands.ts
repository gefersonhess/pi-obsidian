export interface SlashSources {
	models: string[];
	thinkingLevels: string[];
	skills: string[];
	prompts: string[];
	/** Slash commands from pi plugins. */
	commands?: { name: string; description: string }[];
}

export type SlashAction =
	| { kind: "complete"; text: string; caret?: number }
	| { kind: "model"; model: string }
	| { kind: "thinking"; level: string }
	| { kind: "new" }
	| { kind: "compact" };

export interface SlashItem {
	label: string;
	detail: string;
	action: SlashAction;
}

/** What the `/` menu offers for the message typed so far, or undefined when it should stay closed. */
export function slashSuggestions(input: string, sources: SlashSources): SlashItem[] | undefined {
	if (!input.startsWith("/") || input.includes("\n")) return undefined;
	const space = input.indexOf(" ");
	if (space === -1) return search(input.slice(1), commands(sources));
	const query = input.slice(space + 1);
	switch (input.slice(0, space)) {
		case "/model":
			return search(query, sources.models.map((model) => ({ label: model, detail: "model", action: { kind: "model", model } })));
		case "/thinking":
			return search(query, sources.thinkingLevels.map((level) => ({ label: level, detail: "thinking level", action: { kind: "thinking", level } })));
		default:
			return undefined;
	}
}

function commands(sources: SlashSources): SlashItem[] {
	return [
		{ label: "/model", detail: "Switch this conversation's model", action: { kind: "complete", text: "/model " } },
		{ label: "/thinking", detail: "Set the thinking level", action: { kind: "complete", text: "/thinking " } },
		{ label: "/new", detail: "Start a new conversation in this note", action: { kind: "new" } },
		{ label: "/compact", detail: "Summarize earlier messages to free context", action: { kind: "compact" } },
		...sources.skills.map((name): SlashItem => ({ label: `/skill:${name}`, detail: "skill", action: { kind: "complete", text: `/skill:${name} ` } })),
		...sources.prompts.map((name): SlashItem => ({ label: `/${name}`, detail: "prompt template", action: { kind: "complete", text: `/${name} ` } })),
		...(sources.commands ?? []).map(({ name, description }): SlashItem => ({ label: `/${name}`, detail: description || "plugin command", action: { kind: "complete", text: `/${name} ` } })),
	];
}

function search(query: string, items: SlashItem[]): SlashItem[] {
	const needle = query.trim().toLowerCase();
	if (!needle) return items;
	const name = (item: SlashItem) => item.label.toLowerCase().replace(/^\/(skill:)?/, "");
	const prefix = items.filter((item) => name(item).startsWith(needle) || item.label.toLowerCase().startsWith(`/${needle}`));
	const rest = items.filter((item) => !prefix.includes(item) && item.label.toLowerCase().includes(needle));
	return [...prefix, ...rest];
}
