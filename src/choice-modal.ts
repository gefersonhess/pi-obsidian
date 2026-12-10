import { type App, FuzzySuggestModal } from "obsidian";

/** Picks one of `items`, such as a model or a /skill: command. */
export class ChoiceModal extends FuzzySuggestModal<string> {
	constructor(
		app: App,
		private readonly items: string[],
		placeholder: string,
		private readonly choose: (item: string) => void,
	) {
		super(app);
		this.setPlaceholder(placeholder);
	}

	getItems(): string[] {
		return this.items;
	}

	getItemText(item: string): string {
		return item;
	}

	onChooseItem(item: string): void {
		this.choose(item);
	}
}
