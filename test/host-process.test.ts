import { afterEach, expect, it } from "vitest";
import { HostProcess, type HostRecord } from "../src/host-process";

const ECHO_HOST = `
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let i;
	while ((i = buffer.indexOf("\\n")) !== -1) {
		const request = JSON.parse(buffer.slice(0, i));
		buffer = buffer.slice(i + 1);
		if (request.type === "fail") {
			process.stdout.write(JSON.stringify({ type: "response", id: request.id, success: false, error: "boom" }) + "\\n");
			continue;
		}
		const part = JSON.stringify({ type: "state", text: "a\\u2028b" }) + "\\n";
		process.stdout.write(part.slice(0, 5));
		setTimeout(() => {
			process.stdout.write(part.slice(5));
			process.stdout.write(JSON.stringify({ type: "response", id: request.id, success: true, data: request.type }) + "\\n");
		}, 5);
	}
});
process.stdin.on("end", () => process.exit(0));
`;

let host: HostProcess | undefined;
afterEach(async () => {
	await host?.close();
});

function start(script: string): HostProcess {
	host = new HostProcess({ command: process.execPath, args: ["-e", script], cwd: process.cwd() });
	return host;
}

it("correlates responses and delivers other records split across chunks", async () => {
	const process_ = start(ECHO_HOST);
	const records: HostRecord[] = [];
	process_.onRecord((record) => records.push(record));

	await expect(process_.request({ type: "hello" })).resolves.toBe("hello");
	expect(records).toEqual([{ type: "state", text: "a b" }]);
});

it("rejects failed requests with the host's error", async () => {
	await expect(start(ECHO_HOST).request({ type: "fail" })).rejects.toThrow("boom");
});

it("rejects pending requests when the host dies, with its stderr", async () => {
	const process_ = start(`process.stderr.write("no config"); process.stdin.on("data", () => process.exit(3));`);
	await expect(process_.request({ type: "x" })).rejects.toThrow(/code 3.*no config/);
	expect(process_.running).toBe(false);
});
