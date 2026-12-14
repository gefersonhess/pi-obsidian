import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
// @ts-expect-error plain ESM extension without types
import { describe as describeAnswer, normalize } from "../obsidian-ask.mjs";

const AGENT = join(__dirname, "..");
const ADAPTER = join(AGENT, "node_modules", "@elflodge", "pi-durable-extension-adapter");
const FILES = ["index.mjs", "host-worker.mjs", "runtime.mjs", "prepare-process.mjs"];
const dirs: string[] = [];

afterEach(async () => {
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const firstLine = async (path: string) => (await readFile(path, "utf8")).split("\n")[0];

// A copy of the agent folder with the installed (patched) adapter, to run the patch against.
async function scratchAgent(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-patch-"));
	dirs.push(dir);
	await cp(join(AGENT, "patch-adapter.mjs"), join(dir, "patch-adapter.mjs"));
	await cp(join(AGENT, "package.json"), join(dir, "package.json"));
	await cp(ADAPTER, join(dir, "node_modules", "@elflodge", "pi-durable-extension-adapter"), { recursive: true });
	return dir;
}

const run = (dir: string) => execFileSync(process.execPath, [join(dir, "patch-adapter.mjs")], { cwd: dir, stdio: "pipe" });

it("marks the installed adapter with a hash of this exact patch", async () => {
	const hash = createHash("sha256").update(await readFile(join(AGENT, "patch-adapter.mjs"))).digest("hex").slice(0, 12);
	for (const file of FILES) expect(await firstLine(join(ADAPTER, "dist", file))).toBe(`/* pi-obsidian: ${hash} */`);
});

it("leaves an adapter with this patch alone, and refuses one patched by another version", async () => {
	const dir = await scratchAgent();
	const index = join(dir, "node_modules/@elflodge/pi-durable-extension-adapter/dist/index.mjs");
	const before = await readFile(index, "utf8");
	run(dir);
	expect(await readFile(index, "utf8")).toBe(before);

	await writeFile(index, before.replace(/^[^\n]*/, "/* pi-obsidian: dialogs, commands, status, dirname */"));
	expect(() => run(dir)).toThrow(/older patch/);
});

it("fills in labels and refuses choice questions without options", () => {
	expect(normalize([{ id: "a", prompt: "?", type: "text" }])).toEqual([{ id: "a", prompt: "?", type: "text", label: "Q1", options: [] }]);
	expect(() => normalize([])).toThrow("No questions provided.");
	expect(() => normalize([{ id: "a", prompt: "?", type: "single" }])).toThrow('Question "a" is type "single" but has no options.');
});

it("describes a submission with no answers", () => {
	const questions = normalize([{ id: "a", prompt: "?", type: "text" }]);
	expect(describeAnswer(questions, { answers: [{ id: "a", values: [], text: " " }] })).toEqual({ text: "User submitted with no answers.", modes: [] });
});
