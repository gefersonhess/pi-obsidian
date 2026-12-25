import { readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { defineEntry, defineExtension, type ToolRegistration, wrapTool } from "@earendil-works/pi-durable";
import { createEditTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { applyPatch, reversePatch, structuredPatch } from "diff";
import type { NoteChange } from "../../src/protocol";

/** What one `write` or `edit` call did to a file, kept in the call's result details. */
export type FileChange = {
	/** Relative to the vault, or absolute for a file outside it. */
	path: string;
	/** Null when the call created the file. */
	before: string | null;
	after: string;
};

/** Marks the change whose first call's result is entry `changeId` as undone. */
export const UndoEntry = defineEntry<{ changeId: number }>("obsidian.undo");

const DIFF_LINES = 400;
const DIFF_TIMEOUT_MS = 500;

/** Makes pi's `write` and `edit` tools keep the file's text before and after each call. */
export function recordNoteChanges(vault: string) {
	const recording = <Tool extends ToolRegistration>(tool: Tool): Tool => ({
		...tool,
		async execute(args, api, context) {
			const env = api.env;
			if (!env) return tool.execute(args, api, context);
			let change: FileChange | undefined;
			const writeFile: typeof env.writeFile = async (path, content, writeContext) => {
				const old = await env.readBinaryFile(path, writeContext);
				const written = await env.writeFile(path, content, writeContext);
				const before = old.ok ? decode(old.value) : old.error.code === "not_found" ? null : undefined;
				if (written.ok && before !== undefined && typeof content === "string") change = { path: shownPath(vault, path), before, after: content };
				return written;
			};
			const result = await tool.execute(args, { ...api, env: Object.create(env, { writeFile: { value: writeFile } }) }, context);
			if (!change || !("output" in result)) return result;
			return { ...result, details: { ...(result.details as object | undefined), change } };
		},
	});
	return defineExtension({
		name: "note-changes",
		wraps: [wrapTool(createWriteTool() as ToolRegistration, recording), wrapTool(createEditTool() as ToolRegistration, recording)],
	});
}

/** The changes that one answer's calls made to one file. */
export interface ChangeGroup {
	id: number;
	path: string;
	/** Oldest first. Calls that followed each other directly are one step; an edit by someone else in between starts another. */
	steps: FileChange[];
	/** The last call's change, as the conversation stores it. */
	last: FileChange;
}

export function groupChanges(calls: { id: number; change: FileChange }[]): ChangeGroup[] {
	const groups = new Map<string, ChangeGroup>();
	for (const { id, change } of calls) {
		const group = groups.get(change.path);
		if (!group) {
			groups.set(change.path, { id, path: change.path, steps: [change], last: change });
			continue;
		}
		group.last = change;
		const previous = group.steps.at(-1)!;
		if (previous.after === change.before) group.steps[group.steps.length - 1] = { ...change, before: previous.before };
		else group.steps.push(change);
	}
	return [...groups.values()]
		.map((group) => ({ ...group, steps: group.steps.filter((step) => step.before !== step.after) }))
		.filter((group) => group.steps.length > 0);
}

export function describeChange({ id, path, steps }: ChangeGroup): Omit<NoteChange, "undone"> {
	const hunks = steps.flatMap(({ before, after }) => {
		const patch = diff(before ?? "", after);
		return patch ? patch.hunks.map((hunk) => hunk.lines) : [[...prefixed("-", before ?? ""), ...prefixed("+", after)]];
	});
	const lines = hunks.flatMap((hunk, index) => [...(index > 0 ? ["@"] : []), ...hunk.filter((line) => !line.startsWith("\\"))]);
	const count = (sign: string) => lines.filter((line) => line.startsWith(sign)).length;
	return {
		id,
		path,
		created: steps[0]!.before === null,
		added: count("+"),
		removed: count("-"),
		diff: lines.slice(0, DIFF_LINES),
		hiddenLines: Math.max(0, lines.length - DIFF_LINES),
	};
}

/** Takes the change out of the file and keeps what others wrote there since; throws, changing nothing, when it can't. */
export async function undoChange(vault: string, { path, steps }: ChangeGroup): Promise<void> {
	const file = resolve(vault, path);
	const current = await readFile(file).then(decode, (error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") throw new Error(`${path} was moved or deleted since.`);
		throw error;
	});
	let text: string | null | undefined = current;
	for (const step of [...steps].reverse()) text = typeof text === "string" ? revert(text, step) : undefined;
	if (text === undefined) throw new Error(`${path} changed since in the same place, so pi's change can't be taken out.`);
	if (text === null) await rm(file);
	else await writeFile(file, text);
}

function revert(text: string, { before, after }: FileChange): string | null | undefined {
	if (text === after) return before;
	if (before === null) return undefined;
	const patch = diff(before, after);
	const reverted = patch && applyPatch(text, reversePatch(patch));
	return typeof reverted === "string" ? reverted : undefined;
}

function diff(before: string, after: string) {
	return structuredPatch("", "", before, after, undefined, undefined, { context: 3, timeout: DIFF_TIMEOUT_MS });
}

function prefixed(sign: string, text: string): string[] {
	return text ? text.replace(/\n$/, "").split("\n").map((line) => sign + line) : [];
}

function decode(bytes: Uint8Array): string | undefined {
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		return undefined;
	}
}

function shownPath(vault: string, path: string): string {
	const inVault = relative(vault, path);
	return inVault.startsWith("..") || isAbsolute(inVault) ? path : inVault.split(sep).join("/");
}
