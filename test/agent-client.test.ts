import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AgentClient } from "../src/agent-client";

let dir: string;
let agent: AgentClient;
const files = { "host.js": "console.log(1)", "package.json": '{"dependencies":{"a":"1"}}' };

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "pi-prepare-"));
	agent = new AgentClient({ nodePath: "node", agentDir: join(dir, "agent"), dataDir: join(dir, "data"), vault: dir, log: () => undefined });
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

it("writes the bundled helper and asks for an install the first time", async () => {
	expect(agent.prepare(files)).toBe(true);
	expect(await readFile(join(dir, "agent", "host.js"), "utf8")).toBe("console.log(1)");
});

it("skips the install when dependencies are unchanged and installed", async () => {
	agent.prepare(files);
	await mkdir(join(dir, "agent", "node_modules"));
	expect(agent.prepare({ ...files, "host.js": "console.log(2)" })).toBe(false);
	expect(await readFile(join(dir, "agent", "host.js"), "utf8")).toBe("console.log(2)");
});

it("asks for an install when an update changes the dependencies", async () => {
	agent.prepare(files);
	await mkdir(join(dir, "agent", "node_modules"));
	expect(agent.prepare({ ...files, "package.json": '{"dependencies":{"a":"2"}}' })).toBe(true);
});

it("reinstalls the patched adapter fresh when an update changes its patch", async () => {
	const patched = { ...files, "patch-adapter.mjs": "// v1" };
	agent.prepare(patched);
	const adapter = join(dir, "agent", "node_modules", "@elflodge", "pi-durable-extension-adapter");
	await mkdir(adapter, { recursive: true });
	expect(agent.prepare(patched)).toBe(false);
	expect(agent.prepare({ ...patched, "patch-adapter.mjs": "// v2" })).toBe(true);
	await expect(readFile(join(adapter, "package.json"))).rejects.toThrow();
	expect(existsSync(adapter)).toBe(false);
});
