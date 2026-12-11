import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { HostProcess } from "../../src/host-process";
import { fakePi, type FakePi } from "../../test/fake-pi";

const HOST = join(__dirname, "..", "host.js");

let pi: FakePi;
const hosts: HostProcess[] = [];

beforeAll(async () => {
	pi = await fakePi(() => ({ text: "ok" }));
}, 120_000);

afterAll(async () => {
	for (const host of hosts) await host.close();
	pi?.close();
	await rm(pi.root, { recursive: true, force: true });
});

function start(): { host: HostProcess; ready: Promise<unknown> } {
	const host = new HostProcess({
		command: process.execPath,
		args: [HOST, pi.vault, join(pi.root, "data")],
		cwd: pi.vault,
		env: { ...process.env, PI_CODING_AGENT_DIR: pi.agentDir, PI_OFFLINE: "1", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
	});
	hosts.push(host);
	const ready = new Promise((resolve, reject) => {
		host.onRecord((record) => record.type === "ready" && resolve(record));
		void host.closed().then(reject);
	});
	return { host, ready };
}

it("stops a helper left running on the same data before using the conversations database", async () => {
	const first = start();
	await first.ready;
	await first.host.request({ type: "conversation", notePath: "a.md" });

	const second = start();
	await second.ready;
	await first.host.closed();
	const ids = [];
	for (const notePath of ["b.md", "c.md"]) {
		ids.push((await second.host.request<{ conversationId: number }>({ type: "conversation", notePath })).conversationId);
	}

	expect(new Set(ids).size).toBe(2);
}, 120_000);
