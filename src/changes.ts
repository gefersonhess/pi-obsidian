import { setIcon } from "obsidian";
import type { NoteChange } from "./protocol";

export interface ChangeActions {
	open(path: string): void;
	/** Resolves true once the change is undone. */
	undo(change: NoteChange): Promise<boolean>;
}

const LINE_CLASS: Record<string, string> = { "+": "is-added", "-": "is-removed", "@": "is-gap" };

/** The files an answer changed, each with its diff. `expanded` holds the ids of the open ones, across redraws. */
export function changesEl(changes: NoteChange[], expanded: Set<number>, actions: ChangeActions): HTMLElement {
	const el = createDiv("pi-agent-changes");
	el.createDiv({ cls: "pi-agent-changes-title", text: `Changed ${changes.length} ${changes.length === 1 ? "file" : "files"}` });
	for (const change of changes) el.append(changeEl(change, expanded, actions));
	return el;
}

function changeEl(change: NoteChange, expanded: Set<number>, actions: ChangeActions): HTMLElement {
	const el = createEl("details", { cls: "pi-agent-change" });
	el.toggleClass("is-undone", change.undone);
	el.open = expanded.has(change.id);
	el.ontoggle = () => (el.open ? expanded.add(change.id) : expanded.delete(change.id));

	const summary = el.createEl("summary");
	setIcon(summary.createSpan("pi-agent-change-chevron"), "chevron-right");
	summary.createSpan({ cls: "pi-agent-change-path", text: change.path.replace(/\.md$/, ""), attr: { title: change.path } });
	if (change.created) summary.createSpan({ cls: "pi-agent-change-new", text: "new" });
	if (change.added > 0) summary.createSpan({ cls: "pi-agent-change-added", text: `+${change.added}` });
	if (change.removed > 0) summary.createSpan({ cls: "pi-agent-change-removed", text: `−${change.removed}` });

	const buttons = summary.createSpan("pi-agent-change-buttons");
	buttons.onclick = (event) => event.preventDefault();
	if (!(change.created && change.undone)) {
		const open = buttons.createEl("button", { cls: "clickable-icon", attr: { "aria-label": `Open ${change.path}` } });
		setIcon(open, "file-text");
		open.onclick = () => actions.open(change.path);
	}
	if (change.undone) {
		buttons.createSpan({ cls: "pi-agent-change-undone", text: "Undone" });
	} else {
		const undo = buttons.createEl("button", { text: "Undo", attr: { "aria-label": change.created ? `Delete ${change.path}, which pi created` : `Undo pi's change to ${change.path}` } });
		undo.onclick = async () => {
			undo.disabled = true;
			undo.disabled = await actions.undo(change);
		};
	}

	const diff = el.createDiv("pi-agent-diff");
	for (const line of change.diff) {
		const sign = line.charAt(0);
		diff.createDiv({ cls: LINE_CLASS[sign], text: sign === "@" ? "⋯" : `${sign} ${line.slice(1)}` });
	}
	if (change.diff.length === 0) diff.createDiv({ cls: "is-gap", text: "Empty file" });
	if (change.hiddenLines > 0) diff.createDiv({ cls: "is-gap", text: `… ${change.hiddenLines} more lines` });
	return el;
}
