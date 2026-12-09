import { build } from "esbuild";
import { builtinModules } from "node:module";

const nodeBuiltins = [...builtinModules, ...builtinModules.map((m) => `node:${m}`)];

await build({
	entryPoints: ["src/main.ts"],
	bundle: true,
	outfile: "main.js",
	format: "cjs",
	platform: "node",
	target: "es2022",
	external: ["obsidian", "electron", ...nodeBuiltins],
	logLevel: "info",
});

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
