import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { HostProcess } from "../../src/host-process";
import type { ChatState } from "../../src/protocol";
import { fakePi, lastRole, type FakePi } from "../../test/fake-pi";

const HOST = join(__dirname, "..", "host.js");

const EXTENSION = `
export default function (pi) {
	pi.registerTool({
		name: "vault_stamp",
		label: "Stamp",
		description: "Writes stamp.md into the vault",
		parameters: { type: "object", properties: {} },
		async execute(_id, _params, _signal, _onUpdate, ctx) {
			const { writeFile } = await import("node:fs/promises");
			await writeFile(ctx.cwd + "/stamp.md", "stamped by an extension");
			return { content: [{ type: "text", text: "stamped" }], details: {} };
		},
	});
}
`;

let pi: FakePi;
let host: HostProcess;
let ready: Promise<Record<string, unknown>>;

beforeAll(async () => {
	pi = await fakePi((body) => (lastRole(body) === "tool" ? { text: "Stamped the vault." } : { toolCall: "vault_stamp" }), {
		"extensions/stamp.js": EXTENSION,
		"AGENTS.md": "Always answer like a pirate.",
		"skills/vault-tidy/SKILL.md": "---\nname: vault-tidy\ndescription: Tidies a vault folder\n---\nMove stray notes into Inbox.\n",
		"prompts/stamp.md": "---\ndescription: Stamp a vault\n---\nStamp the vault for $1 please",
	});
	host = new HostProcess({
		command: process.execPath,
		args: [HOST, pi.vault, join(pi.root, "data")],
		cwd: pi.vault,
		env: { ...process.env, PI_CODING_AGENT_DIR: pi.agentDir, PI_OFFLINE: "1", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
	});
	ready = new Promise((resolve, reject) => {
		host.onRecord((record) => record.type === "ready" && resolve(record));
		void host.closed().then(reject);
	});
}, 120_000);

afterAll(async () => {
	await host?.close();
	pi?.close();
	await rm(pi.root, { recursive: true, force: true });
});

it("runs a note conversation on pi-durable with the user's pi model, extensions, context and prompt templates", async () => {
	const info = (await ready) as { model: string; failures: unknown[]; extensions: string[]; resources: { skills: string[]; prompts: string[] } };
	expect(info).toMatchObject({ model: "fake/fake-1", failures: [], resources: { prompts: ["stamp"] } });
	expect(info.resources.skills).toContain("vault-tidy");
	expect(info.extensions).toEqual([expect.stringContaining("stamp.js"), expect.stringContaining("obsidian-ask.mjs"), expect.stringContaining("obsidian-status.mjs")]);

	const { conversationId } = await host.request<{ conversationId: number }>({ type: "conversation", notePath: "Projects/Kickoff.md" });
	const settled = new Promise<ChatState>((resolve) => {
		let sawBusy = false;
		host.onRecord((record) => {
			if (record.type !== "state" || record.conversationId !== conversationId) return;
			const state = record.state as ChatState;
			if (state.busy) sawBusy = true;
			else if (sawBusy) resolve(state);
		});
	});
	await host.request({ type: "watch", conversationId });
	await host.request({ type: "prompt", conversationId, text: "/stamp Geferson" });
	const state = await settled;

	expect(state.blocks).toMatchObject([
		{ kind: "user", text: "Stamp the vault for Geferson please" },
		{ kind: "tool", text: "vault_stamp", status: "done" },
		{ kind: "assistant", text: "Stamped the vault." },
	]);
	expect(await readFile(join(pi.vault, "stamp.md"), "utf8")).toBe("stamped by an extension");
	const firstRequest = JSON.stringify(pi.requests[0]);
	expect(firstRequest).toContain("Projects/Kickoff.md");
	expect(firstRequest).toContain("Always answer like a pirate.");
	expect(firstRequest).toContain("<name>vault-tidy</name>");
}, 120_000);

it("expands /skill: commands into the skill's instructions", async () => {
	const { conversationId } = await host.request<{ conversationId: number }>({ type: "conversation", notePath: "Inbox.md" });
	const before = pi.requests.length;
	await host.request({ type: "prompt", conversationId, text: "/skill:vault-tidy the Inbox folder" });
	await expect.poll(() => pi.requests.length, { timeout: 20_000 }).toBeGreaterThan(before);
	const sent = JSON.stringify(pi.requests[before]);
	expect(sent).toContain('<skill name=\\"vault-tidy\\"');
	expect(sent).toContain("Move stray notes into Inbox.");
	expect(sent).toContain("the Inbox folder");
}, 60_000);
