import { type App, Modal, Notice, Setting, SuggestModal } from "obsidian";
import type { AskAnswer, AskQuestion, DialogRequest } from "./protocol";

/** Shows a dialog that a pi extension opened, such as an approval, and resolves with the answer. */
export function showDialog(app: App, { method, args }: DialogRequest): Promise<unknown> {
	if (method === "ask") return new Promise((resolve) => new AskDialog(app, args[0] as AskQuestion[], resolve).open());
	const [title, second, options] = args as [string, unknown, { timeout?: number } | null];
	if (method === "notify") {
		new Notice(`pi: ${title}`, second === "error" ? 10000 : 5000);
		return Promise.resolve(undefined);
	}
	return new Promise((resolve) => {
		const modal =
			method === "select"
				? new SelectDialog(app, title, second as string[], resolve)
				: method === "confirm"
					? new ConfirmDialog(app, title, String(second ?? ""), resolve)
					: new TextDialog(app, title, method === "editor", String(second ?? ""), resolve);
		modal.open();
		if (options?.timeout) window.setTimeout(() => modal.close(), options.timeout);
	});
}

class SelectDialog extends SuggestModal<string> {
	private chosen: string | undefined;

	constructor(
		app: App,
		title: string,
		private readonly options: string[],
		private readonly done: (value: string | undefined) => void,
	) {
		super(app);
		this.setPlaceholder(title);
	}

	getSuggestions(query: string): string[] {
		return this.options.filter((option) => option.toLowerCase().includes(query.toLowerCase()));
	}

	renderSuggestion(option: string, el: HTMLElement): void {
		el.setText(option);
	}

	onChooseSuggestion(option: string): void {
		this.chosen = option;
	}

	onClose(): void {
		// Obsidian calls onClose before onChooseSuggestion.
		window.setTimeout(() => this.done(this.chosen));
	}
}

/** Asks a yes/no question; resolves true when the user confirms with `action`. */
export function confirm(app: App, title: string, message: string, action = "OK"): Promise<boolean> {
	return new Promise((resolve) => new ConfirmDialog(app, title, message, resolve, action).open());
}

class ConfirmDialog extends Modal {
	private answer = false;

	constructor(
		app: App,
		title: string,
		message: string,
		private readonly done: (value: boolean) => void,
		action = "OK",
	) {
		super(app);
		this.setTitle(title);
		if (message) this.contentEl.createEl("p", { text: message });
		new Setting(this.contentEl)
			.addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((button) =>
				button
					.setButtonText(action)
					.setCta()
					.onClick(() => {
						this.answer = true;
						this.close();
					}),
			);
	}

	onClose(): void {
		this.done(this.answer);
	}
}

class TextDialog extends Modal {
	private answer: string | undefined;

	constructor(
		app: App,
		title: string,
		multiline: boolean,
		initial: string,
		private readonly done: (value: string | undefined) => void,
	) {
		super(app);
		this.setTitle(title);
		const field = multiline ? this.contentEl.createEl("textarea", { cls: "pi-agent-dialog-editor" }) : this.contentEl.createEl("input", { type: "text", cls: "pi-agent-dialog-input" });
		if (multiline) field.value = initial;
		else field.placeholder = initial;
		const submit = () => {
			this.answer = field.value;
			this.close();
		};
		field.onkeydown = (event) => {
			if (event.key === "Enter" && (!multiline || event.metaKey || event.ctrlKey)) {
				event.preventDefault();
				submit();
			}
		};
		new Setting(this.contentEl)
			.addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((button) => button.setButtonText("OK").setCta().onClick(submit));
		window.setTimeout(() => field.focus());
	}

	onClose(): void {
		this.done(this.answer);
	}
}

/**
 * The ask_user form: every question at once, each option's description under it, and a note.
 * Resolves with the answers, or undefined when the user closes it without submitting.
 */
export class AskDialog extends Modal {
	private answer: AskAnswer | undefined;
	private readonly chosen = new Map<string, Set<string>>();
	private readonly texts = new Map<string, string>();
	private note = "";
	private submitButton: { setDisabled(disabled: boolean): unknown } | undefined;

	constructor(
		app: App,
		private readonly questions: AskQuestion[],
		private readonly done: (value: AskAnswer | undefined) => void,
	) {
		super(app);
		this.setTitle(questions.length === 1 ? (questions[0]?.label ?? "Pi asks") : "Pi asks");
		this.modalEl.addClass("pi-agent-ask");
		questions.forEach((question, index) => this.renderQuestion(question, index));
		const note = this.contentEl.createEl("textarea", { cls: "pi-agent-ask-note", attr: { placeholder: "Note (optional)", rows: "2" } });
		note.oninput = () => (this.note = note.value);
		new Setting(this.contentEl)
			.addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((button) => {
				this.submitButton = button;
				button.setButtonText("Submit").setCta().onClick(() => this.submit());
			});
		this.scope.register(["Mod"], "Enter", (event) => {
			event.preventDefault();
			this.submit();
		});
		this.refresh();
	}

	private renderQuestion(question: AskQuestion, index: number): void {
		const section = this.contentEl.createDiv({ cls: "pi-agent-ask-question" });
		if (this.questions.length > 1) section.createDiv({ cls: "pi-agent-ask-label", text: question.label });
		section.createDiv({ cls: "pi-agent-ask-prompt", text: question.prompt });
		if (question.context) section.createDiv({ cls: "pi-agent-ask-context", text: question.context });
		if (question.type === "text") {
			const field = section.createEl("textarea", { cls: "pi-agent-ask-text", attr: { rows: "3" } });
			field.oninput = () => this.texts.set(question.id, field.value);
			if (index === 0) window.setTimeout(() => field.focus());
			return;
		}
		const chosen = new Set(question.type === "single" ? question.options.filter((option) => option.recommended).slice(0, 1).map((option) => option.value) : []);
		this.chosen.set(question.id, chosen);
		for (const option of question.options) {
			const row = section.createEl("label", { cls: "pi-agent-ask-option" });
			const input = row.createEl("input", {
				type: question.type === "single" ? "radio" : "checkbox",
				attr: { name: `pi-agent-ask-${index}`, value: option.value },
			});
			input.checked = chosen.has(option.value);
			input.onchange = () => {
				if (question.type === "single") chosen.clear();
				if (input.checked) chosen.add(option.value);
				else chosen.delete(option.value);
				this.refresh();
			};
			const body = row.createDiv({ cls: "pi-agent-ask-option-body" });
			body.createSpan({ cls: "pi-agent-ask-option-label", text: option.recommended ? `${option.label} ★` : option.label });
			if (option.description) body.createDiv({ cls: "pi-agent-ask-option-description", text: option.description });
		}
	}

	/** Every single and multi question needs a choice before the form can be sent. */
	private complete(): boolean {
		return this.questions.every((question) => question.type === "text" || (this.chosen.get(question.id)?.size ?? 0) > 0);
	}

	private refresh(): void {
		this.submitButton?.setDisabled(!this.complete());
	}

	private submit(): void {
		if (!this.complete()) return;
		this.answer = {
			answers: this.questions.map((question) =>
				question.type === "text" ? { id: question.id, values: [], text: this.texts.get(question.id) ?? "" } : { id: question.id, values: [...(this.chosen.get(question.id) ?? [])] },
			),
			...(this.note.trim() && { note: this.note.trim() }),
		};
		this.close();
	}

	onClose(): void {
		this.done(this.answer);
	}
}
