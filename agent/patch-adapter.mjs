// Lets extensions in the adapter's worker open dialogs (ctx.ui.select, confirm, input, editor and
// notify): the worker asks the host, which hands them to the app's `ui` option of startExtensionHost.
// Written against @elflodge/pi-durable-extension-adapter 0.11.0; fails loudly if that changes.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MARKER = "/* pi-obsidian: dialogs */";
const dist = dirname(fileURLToPath(import.meta.resolve("@elflodge/pi-durable-extension-adapter")));

function patch(file, edits) {
	const path = join(dist, file);
	let source = readFileSync(path, "utf8");
	if (source.includes(MARKER)) return;
	for (const [anchor, replacement] of edits) {
		if (source.split(anchor).length !== 2) throw new Error(`patch-adapter: ${file} no longer has ${JSON.stringify(anchor)}`);
		source = source.replace(anchor, () => replacement);
	}
	writeFileSync(path, `${MARKER}\n${source}`);
}

patch("index.mjs", [
	[
		"setModel: (key, model) => attached(key).setModel(model),",
		"setModel: (key, model) => attached(key).setModel(model),\n\t\t\tui: (key, method, args) => this.#options.ui?.(attached(key).conversationId, method, args),",
	],
]);

patch("host-worker.mjs", [
	[
		"const functions = {",
		`function dialogs(key) {
	const plain = (options) => options?.timeout === undefined ? undefined : { timeout: options.timeout };
	return {
		select: (title, options, opts) => host.ui(key, "select", [title, options, plain(opts)]),
		confirm: (title, message, opts) => host.ui(key, "confirm", [title, message, plain(opts)]),
		input: (title, placeholder, opts) => host.ui(key, "input", [title, placeholder, plain(opts)]),
		editor: (title, prefill) => host.ui(key, "editor", [title, prefill]),
		notify: (message, type) => void host.ui(key, "notify", [message, type]).catch(() => {}),
	};
}
const functions = {`,
	],
	["\t\t\tcwd,\n\t\t\tflags,\n", "\t\t\tcwd,\n\t\t\tflags,\n\t\t\tui: dialogs(key),\n"],
]);

patch("runtime.mjs", [
	[
		`runner.setUIContext(void 0, "print");`,
		`runner.setUIContext(void 0, "print");\n\tif (bridge.ui) runner.setUIContext({ ...runner.getUIContext(), ...bridge.ui }, "rpc");`,
	],
]);
