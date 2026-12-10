import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { HostProcess } from "../../src/host-process";
import { fakePi } from "../../test/fake-pi";

const HOST = join(__dirname, "..", "host.js");

async function readyModel(settings: object): Promise<unknown> {
	const pi = await fakePi(() => ({ text: "hi" }));
	await writeFile(join(pi.agentDir, "settings.json"), JSON.stringify(settings));
	const host = new HostProcess({
		command: process.execPath,
		args: [HOST, pi.vault, join(pi.root, "data")],
		cwd: pi.vault,
		env: { PATH: process.env.PATH, HOME: pi.root, PI_CODING_AGENT_DIR: pi.agentDir, PI_OFFLINE: "1" },
	});
	const ready = await new Promise<Record<string, unknown>>((resolve, reject) => {
		host.onRecord((record) => record.type === "ready" && resolve(record));
		void host.closed().then(reject);
	});
	await host.close();
	pi.close();
	await rm(pi.root, { recursive: true, force: true });
	return ready.model;
}

it("picks the model pi would pick when settings name no default", async () => {
	expect(await readyModel({})).toBe("fake/fake-1");
}, 120_000);

it("keeps the saved default even when an extension registers its provider later", async () => {
	expect(await readyModel({ defaultProvider: "gateway", defaultModel: "heavy-1" })).toBe("gateway/heavy-1");
}, 120_000);
