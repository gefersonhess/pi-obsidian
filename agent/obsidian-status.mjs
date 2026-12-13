// A pi extension the plugin adds to every conversation: it shows the pi-modes workflow mode
// (ask, brainstorm, plan, build…) in the chat's status line through ctx.ui.setStatus.
// Without pi-modes it does nothing.
export default function obsidianStatus(pi) {
	let ui;
	pi.events.on("pi-modes:changed", (event) => {
		if (typeof event?.mode === "string") ui?.setStatus("mode", event.mode);
	});
	pi.on("session_start", (_event, ctx) => {
		ui = ctx.ui;
		// pi-modes answers with the current mode; it starts before this extension.
		pi.events.emit("pi-workbench:request-mode");
	});
}
