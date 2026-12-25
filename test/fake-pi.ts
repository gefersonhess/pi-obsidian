import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Answer = { text: string } | { toolCall: string; args?: object };
export type Reply = (body: Record<string, unknown>) => Answer | Promise<Answer>;

export interface FakePi {
	root: string;
	vault: string;
	agentDir: string;
	requests: Record<string, unknown>[];
	close(): void;
}

/** A pi config dir whose default model is served by a local OpenAI-compatible server answering with `reply`. */
export async function fakePi(reply: Reply, files: Record<string, string> = {}): Promise<FakePi> {
	const root = await mkdtemp(join(tmpdir(), "pi-fake-"));
	const vault = join(root, "vault");
	const agentDir = join(root, "pi-agent-dir");
	await mkdir(vault);
	for (const [path, content] of Object.entries(files)) {
		await mkdir(join(agentDir, path, ".."), { recursive: true });
		await writeFile(join(agentDir, path), content);
	}
	const requests: Record<string, unknown>[] = [];
	const server: Server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", async () => {
			const parsed = JSON.parse(body) as Record<string, unknown>;
			requests.push(parsed);
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(stream(await reply(parsed)));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;
	await mkdir(agentDir, { recursive: true });
	await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake-1" }));
	await writeFile(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: { fake: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "test", models: [{ id: "fake-1" }] } },
		}),
	);
	return { root, vault, agentDir, requests, close: () => server.close() };
}

export function lastUserText(body: Record<string, unknown>): string {
	const messages = body.messages as { role: string; content: unknown }[];
	const user = [...messages].reverse().find((m) => m.role === "user");
	return typeof user?.content === "string" ? user.content : JSON.stringify(user?.content);
}

export function lastRole(body: Record<string, unknown>): string | undefined {
	return (body.messages as { role: string }[]).at(-1)?.role;
}

function stream(answer: Answer): string {
	const base = { id: "c", object: "chat.completion.chunk", created: 0, model: "fake-1" };
	const chunks =
		"text" in answer
			? [
					{ ...base, choices: [{ index: 0, delta: { role: "assistant", content: answer.text } }] },
					{ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
				]
			: [
					{
						...base,
						choices: [
							{
								index: 0,
								delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: answer.toolCall, arguments: JSON.stringify(answer.args ?? {}) } }] },
							},
						],
					},
					{ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
				];
	return [...chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`), "data: [DONE]\n\n"].join("");
}
