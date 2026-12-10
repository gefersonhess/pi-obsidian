import { mkdir, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getAgentDir, ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { prepareExtensions, startExtensionHost } from "@elflodge/pi-durable-extension-adapter";
import { loadPiResources } from "./pi-resources";
import { AgentRuntime } from "./runtime";
import { serve } from "./serve";

const log = (message: string) => process.stderr.write(`${new Date().toISOString()} ${message}\n`);

async function main(): Promise<void> {
	const [vault, dataDir] = process.argv.slice(2);
	if (!vault || !dataDir) throw new Error("usage: host.js <vault> <data dir>");
	await mkdir(dataDir, { recursive: true });

	const agentDir = getAgentDir();
	const settings = SettingsManager.create(vault, agentDir);
	const models = await ModelRuntime.create();
	const model = await initialModel(settings, models);
	log(`pi config ${agentDir}, model ${model ? `${model.provider}/${model.modelId}` : "none available"}`);

	const resources = await loadPiResources(vault, agentDir, settings);
	log(`pi resources: ${JSON.stringify(resources.summary)}`);

	const sources = [
		...settings.getPackages().map((entry) => (typeof entry === "string" ? entry : entry.source)),
		...settings.getExtensionPaths().filter((path) => !path.startsWith("builtin:")),
		...(await globalExtensions(agentDir)),
	];
	log(`extension sources: ${sources.join(", ") || "none"}`);
	const prepared = await prepareExtensions({
		sources,
		dir: join(dataDir, "extensions"),
		npmCommand: settings.getNpmCommand(),
	});
	for (const failure of prepared.failures) log(`extension ${failure.source} failed: ${failure.message}`);
	const extensionHost = startExtensionHost({ prepared, onError: (error, id) => log(`extension error in ${id}: ${String(error)}`) });

	const runtime = await AgentRuntime.open({
		vault,
		storage: await openNodeSqliteStorage(join(dataDir, "conversations.sqlite")),
		models,
		model,
		extensions: [resources.extension],
		expand: resources.expand,
		attach: async ({ harness, conversation, registry, cwd }) => {
			const attached = await extensionHost.attach(
				{ harness, conversation, registry, models, cwd, env: new NodeExecutionEnv({ cwd }) },
				BACKGROUND_CONTEXT,
			);
			for (const error of attached.errors) log(`extension ${error.source} not loaded: ${error.message}`);
			return attached;
		},
	});

	process.stdout.write(
		`${JSON.stringify({
			type: "ready",
			model: model ? `${model.provider}/${model.modelId}` : null,
			extensions: prepared.extensions.map((extension) => extension.source),
			failures: prepared.failures,
			resources: resources.summary,
		})}\n`,
	);
	log(`ready with ${prepared.extensions.length} extensions`);

	await serve(runtime, process.stdin, process.stdout);
	await runtime.close();
	await extensionHost.close();
	log("stopped");
}

async function globalExtensions(agentDir: string): Promise<string[]> {
	const dir = join(agentDir, "extensions");
	const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
	return entries
		.filter((entry) => entry.isDirectory() || /\.(ts|js)$/.test(entry.name))
		.map((entry) => join(dir, entry.name));
}
// lelelele
main().catch((error: unknown) => {
	log(`fatal: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
	process.exit(1);
});

// pi exports only its package root; findInitialModel is how pi itself picks a model when settings name none.
async function initialModel(settings: SettingsManager, models: ModelRuntime): Promise<{ provider: string; modelId: string } | undefined> {
	const provider = settings.getDefaultProvider();
	const modelId = settings.getDefaultModel();
	// An extension, such as a model gateway, may register the saved default only after this runs.
	if (provider && modelId) return { provider, modelId };
	const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
	const resolver = (await import(pathToFileURL(join(dirname(entry), "core", "model-resolver.js")).href)) as {
		findInitialModel(options: Record<string, unknown>): Promise<{ model?: { provider: string; id: string } }>;
	};
	const { model } = await resolver.findInitialModel({
		scopedModels: [],
		isContinuing: false,
		modelRuntime: models,
	});
	return model && { provider: model.provider, modelId: model.id };
}
