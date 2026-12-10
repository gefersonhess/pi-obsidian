import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { HostProcess } from "../../src/host-process";
import { fakePi, type FakePi } from "../../test/fake-pi";

const HOST = join(__dirname, "..", "host.js");

let pi: FakePi;
let host: HostProcess;

afterAll(async () => {
	await host?.close();
	pi?.close();
	await rm(pi.root, { recursive: true, force: true });
});

it("picks the model pi would pick when settings name no default", async () => {
	pi = await fakePi(() => ({ text: "hi" }));
	await writeFile(join(pi.agentDir, "settings.json"), "{}");
	host = new HostProcess({
		command: process.execPath,
		args: [HOST, pi.vault, join(pi.root, "data")],
		cwd: pi.vault,
		env: { PATH: process.env.PATH, HOME: pi.root, PI_CODING_AGENT_DIR: pi.agentDir, PI_OFFLINE: "1" },
	});
	const ready = await new Promise<Record<string, unknown>>((resolve, reject) => {
		host.onRecord((record) => record.type === "ready" && resolve(record));
		void host.closed().then(reject);
	});
	expect(ready.model).toBe("fake/fake-1");
}, 120_000);
