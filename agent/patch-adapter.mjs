// Lets extensions in the adapter's worker open dialogs (ctx.ui.select, confirm, input, editor and
// notify): the worker asks the host, which hands them to the app's `ui` option of startExtensionHost.
// Also lets the app run a conversation's extension slash commands: attach() returns command().
// Written against @elflodge/pi-durable-extension-adapter 0.11.0; fails loudly if that changes.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MARKER = "/* pi-obsidian: dialogs, commands */";
const dist = dirname(fileURLToPath(import.meta.resolve("@elflodge/pi-durable-extension-adapter")));

function patch(file, edits) {
	const path = join(dist, file);
	let source = readFileSync(path, "utf8");
	if (source.includes(MARKER)) return;
	if (source.startsWith("/* pi-obsidian:")) throw new Error(`patch-adapter: ${file} has an older patch; reinstall the adapter`);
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
	[
		"\t\t\tinput: (text, given) => attached.input(text, given),\n",
		"\t\t\tinput: (text, given) => attached.input(text, given),\n\t\t\tcommand: (name, args) => attached.command(name, args),\n",
	],
	[
		"\tasync input(text, options = {}) {",
		`\tasync command(name, args) {
		await this.#ready;
		if (this.#closed) throw new Error("The conversation's extensions are closed");
		if (!this.#hosted) return false;
		return this.#rpc.command(this.#route, name, args);
	}
	async input(text, options = {}) {`,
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
	[
		"\tinput: (key, ...args) => runnerFor(key).emitInput(...args),",
		`\tinput: (key, ...args) => runnerFor(key).emitInput(...args),
	async command(key, name, args) {
		const runner = runnerFor(key);
		const found = runner.getCommand(name);
		if (!found) return false;
		await found.handler(args, runner.createCommandContext());
		return true;
	},`,
	],
]);

patch("runtime.mjs", [
	[
		`runner.setUIContext(void 0, "print");`,
		`runner.setUIContext(void 0, "print");\n\tif (bridge.ui) runner.setUIContext({ ...runner.getUIContext(), ...bridge.ui }, "rpc");`,
	],
]);
