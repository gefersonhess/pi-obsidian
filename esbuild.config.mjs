import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { builtinModules } from "node:module";

const nodeBuiltins = [...builtinModules, ...builtinModules.map((m) => `node:${m}`)];

await build({
	entryPoints: ["agent/src/host.ts"],
	bundle: true,
	outfile: "agent/host.js",
	format: "esm",
	platform: "node",
	target: "node22",
	packages: "external",
	logLevel: "info",
});

// BRAT and the community store install only main.js, manifest.json and styles.css,
// so the helper ships inside main.js and the plugin writes it out on first run.
const agentFiles = Object.fromEntries(
	await Promise.all(["host.js", "obsidian-ask.mjs", "obsidian-status.mjs", "package.json", "package-lock.json", "patch-adapter.mjs"].map(async (name) => [name, await readFile(`agent/${name}`, "utf8")])),
);

await build({
	entryPoints: ["src/main.ts"],
	bundle: true,
	outfile: "main.js",
	format: "cjs",
	platform: "node",
	target: "es2022",
	external: ["obsidian", "electron", ...nodeBuiltins],
	define: { AGENT_FILES: JSON.stringify(agentFiles) },
	logLevel: "info",
});
