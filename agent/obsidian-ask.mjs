// A pi extension the plugin adds to every conversation: the ask_user tool, drawn as an Obsidian form.
// Pi's own ask_user extensions (such as @pedro_klein/pi-ask) draw a terminal component with
// ctx.ui.custom, which Obsidian can't show, so the helper leaves them out and loads this one instead.
// It takes the same parameters, so prompts and skills that say "use ask_user" keep working.

const Action = {
	type: "object",
	properties: {
		type: { type: "string", enum: ["mode-switch"], description: "Action type" },
		mode: { type: "string", description: "Target mode for mode-switch (e.g. 'build', 'plan', 'ask', 'brainstorm')" },
	},
	required: ["type"],
};

const Option = {
	type: "object",
	properties: {
		value: { type: "string", description: "Value identifier for this option" },
		label: { type: "string", description: "Display label" },
		description: { type: "string", description: "Shown under the option. Always provide this." },
		recommended: { type: "boolean", description: "Mark as recommended (preselected, shows ★)" },
		action: Action,
	},
	required: ["value", "label"],
};

const Question = {
	type: "object",
	properties: {
		id: { type: "string", description: "Unique question identifier" },
		label: { type: "string", description: "Short label (2-3 words), defaults to Q1, Q2..." },
		prompt: { type: "string", description: "Full question text" },
		type: { type: "string", enum: ["single", "multi", "text"], description: "single=pick one, multi=pick many, text=free input" },
		context: { type: "string", description: "Help text shown below the question" },
		options: { type: "array", items: Option, description: "Choices (required for single/multi, omit for text)" },
	},
	required: ["id", "prompt", "type"],
};

export const parameters = {
	type: "object",
	properties: { questions: { type: "array", items: Question, description: "One or more questions to present to the user" } },
	required: ["questions"],
};

const DISMISSED =
	"User dismissed the questions without answering. Don't act on them or pick their recommended options: the user may want something else. Ask what they want, in words, before going on.";

/** Fills in labels and options, and refuses questions the form can't show. */
export function normalize(raw) {
	const questions = (Array.isArray(raw) ? raw : []).map((question, index) => ({
		...question,
		label: question.label || `Q${index + 1}`,
		options: question.options ?? [],
	}));
	if (questions.length === 0) throw new Error("No questions provided.");
	for (const question of questions) {
		if (question.type !== "text" && question.options.length === 0) throw new Error(`Question "${question.id}" is type "${question.type}" but has no options.`);
	}
	return questions;
}

/** The answer as the model reads it, in pi-ask's wording, and the mode-switch actions the user chose. */
export function describe(questions, answer) {
	if (!answer) return { text: DISMISSED, modes: [] };
	const lines = [];
	const modes = [];
	for (const given of answer.answers ?? []) {
		const question = questions.find((each) => each.id === given.id);
		if (!question) continue;
		if (question.type === "text") {
			const text = given.text?.trim();
			if (text) lines.push(`- ${question.label}: ${text}`);
			continue;
		}
		for (const value of given.values ?? []) {
			const option = question.options.find((each) => each.value === value);
			if (!option) continue;
			lines.push(`- ${question.label}: ${option.label}`);
			if (option.action?.type === "mode-switch" && option.action.mode) modes.push(option.action.mode);
		}
	}
	if (answer.note?.trim()) lines.push(`- Additional notes: ${answer.note.trim()}`);
	const text = lines.length === 0 ? "User submitted with no answers." : ["User answers:", ...lines].join("\n");
	return { text: [text, ...modes.map((mode) => `[Mode switched to: ${mode}]`)].join("\n\n"), modes };
}

export default function obsidianAsk(pi) {
	pi.registerTool({
		name: "ask_user",
		label: "Ask User",
		description:
			"Present structured questions to the user in a form. " +
			"Use this tool whenever you need to ask the user to choose between options, confirm decisions, or provide input. " +
			"Supports single-select (pick one), multi-select (pick many), and free-text questions, and the user can add a note. " +
			"Always provide a description for each option — it is shown under the option. " +
			"Options can include an 'action' field to trigger side effects like switching modes.",
		promptSnippet: "Ask the user structured questions in a form (single/multi select, free text)",
		promptGuidelines: [
			"ALWAYS use ask_user when you need user input on choices or decisions. Never list options as plain text and ask the user to pick.",
			"Provide a meaningful 'description' for EVERY option — it is shown under the option and helps the user decide.",
			"Use 'recommended: true' on options you think are best, with reasoning in the description.",
			"Use 'multi' type when several options could apply, 'single' when exactly one must be chosen, 'text' for open-ended questions.",
			"To switch modes (e.g., from brainstorm to build), add action: { type: 'mode-switch', mode: 'build' } to the option. The mode switch happens automatically when the user selects it.",
			"For questions that need context or explanation, present the context in your chat message before calling ask_user. Keep the 'prompt' field short (one line).",
		],
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const questions = normalize(params.questions);
			// An adapter without the plugin's patch has no ask; say so rather than answer for the user.
			if (typeof ctx.ui?.ask !== "function") throw new Error("ask_user can't show its form: the helper's adapter isn't patched. Restart the agent from the plugin.");
			const { text, modes } = describe(questions, await ctx.ui.ask(questions));
			for (const mode of modes) pi.events.emit("pi-ask:mode-switch", { mode });
			return { content: [{ type: "text", text }], details: { questions } };
		},
	});
}
