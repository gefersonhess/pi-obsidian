import { type App, Modal, Notice, Setting, SuggestModal } from "obsidian";
import type { DialogRequest } from "./protocol";

/** Shows a dialog that a pi extension opened, such as an approval, and resolves with the answer. */
export function showDialog(app: App, { method, args }: DialogRequest): Promise<unknown> {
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
