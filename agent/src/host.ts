import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { DefaultPackageManager, getAgentDir, type LoadExtensionsResult, ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { prepareExtensions, startExtensionHost } from "@elflodge/pi-durable-extension-adapter";
import { loadPiResources } from "./pi-resources";
import { AgentRuntime } from "./runtime";
import { Dialogs, serve } from "./serve";
import { claimDataDir } from "./single-host";

const log = (message: string) => process.stderr.write(`${new Date().toISOString()} ${message}\n`);

async function main(): Promise<void> {
	const [vault, dataDir] = process.argv.slice(2);
	if (!vault || !dataDir) throw new Error("usage: host.js <vault> <data dir>");
	await mkdir(dataDir, { recursive: true });
	await claimDataDir(dataDir, log);

	const agentDir = getAgentDir();
	const settings = SettingsManager.create(vault, agentDir);
	const models = await ModelRuntime.create();
	const model = await initialModel(settings, models);
	log(`pi config ${agentDir}, model ${model ? `${model.provider}/${model.modelId}` : "none available"}`);

	const [resources, resolved] = await Promise.all([
		loadPiResources(vault, agentDir, settings),
		new DefaultPackageManager({ cwd: vault, agentDir, settingsManager: settings }).resolve(),
	]);
	log(`pi resources: ${JSON.stringify(resources.summary)}`);

	// The plugin's own extensions go last, so they start after the ones they listen to.
	// Custom-stream providers (such as @pedro_klein/pi-gateway) run on the host's ModelRuntime
	// rather than inside the worker thread, where registered provider dispatch is unavailable.
	// Extensions that register ask_user are left out: their form is a terminal component, which
	// Obsidian can't draw, and obsidian-ask.mjs gives the same tool as an Obsidian form.
	const here = dirname(fileURLToPath(import.meta.url));
	const own = [join(here, "obsidian-ask.mjs"), join(here, "obsidian-status.mjs")];
	const sources = resolved.extensions.filter((entry) => entry.enabled).map((entry) => entry.path);
	log(`extension sources: ${sources.join(", ") || "none"}`);
	const { commands, hostOnly, askOwners } = await loadPlugins(sources, vault, models);
	for (const source of askOwners) log(`extension ${source} left out: the plugin's own ask_user replaces its terminal form`);
	const workerSources = sources.filter((source) => !hostOnly.has(source) && !askOwners.has(source));
	const prepared = await prepareExtensions({
		sources: [...workerSources, ...own],
		dir: join(dataDir, "extensions"),
		npmCommand: settings.getNpmCommand(),
	});
	for (const failure of prepared.failures) log(`extension ${failure.source} failed: ${failure.message}`);
	const dialogs = new Dialogs();
	const extensionHost = startExtensionHost({
		prepared,
		onError: (error, id) => log(`extension error in ${id}: ${String(error)}`),
		ui: dialogs.ask,
	} as Parameters<typeof startExtensionHost>[0]);

	const runtime = await AgentRuntime.open({
		vault,
		storage: await openNodeSqliteStorage(join(dataDir, "conversations.sqlite")),
		models,
		model,
		extensions: [resources.extension],
		expand: resources.expand,
		sessionDir: settings.getSessionDir(),
		attach: async ({ harness, conversation, registry, cwd }) => {
			const attached = await extensionHost.attach(
				{ harness, conversation, registry, models, cwd, env: new NodeExecutionEnv({ cwd }) },
				BACKGROUND_CONTEXT,
			);
			for (const error of attached.errors) log(`extension ${error.source} not loaded: ${error.message}`);
			return attached;
		},
	});
	runtime.onFailure((error) => {
		log(`conversations database failed, exiting so the plugin starts a fresh helper: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
		process.exit(1);
	});

	process.stdout.write(
		`${JSON.stringify({
			type: "ready",
			model: model ? `${model.provider}/${model.modelId}` : null,
			extensions: prepared.extensions.map((extension) => extension.source),
			failures: prepared.failures,
			resources: resources.summary,
			commands,
		})}\n`,
	);
	log(`ready with ${prepared.extensions.length} extensions`);

	await serve(runtime, process.stdin, process.stdout, dialogs);
	await runtime.close();
	await extensionHost.close();
	log("stopped");
}

main().catch((error: unknown) => {
	log(`fatal: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
	process.exit(1);
});

// pi exports only its package root.
async function importPi<T>(path: string): Promise<T> {
	const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
	return (await import(pathToFileURL(join(dirname(entry), path)).href)) as T;
}

/**
 * Providers that pi plugins add, such as SAP AI Core, register here the way pi registers them, so they
 * are listed and can fetch their models and log in. The extension bridge adds them only while a
 * conversation runs, and not those that fetch their model list. Returns the plugins' slash commands,
 * which run in each conversation's own extensions, and the plugins that register ask_user.
 */
async function loadPlugins(
	paths: string[],
	cwd: string,
	models: ModelRuntime,
): Promise<{ commands: { name: string; description: string }[]; hostOnly: Set<string>; askOwners: Set<string> }> {
	const { loadExtensions } = await importPi<{ loadExtensions(paths: string[], cwd: string): Promise<LoadExtensionsResult> }>(
		"core/extensions/loader.js",
	);
	const { runtime, errors, extensions } = await loadExtensions(paths, cwd);
	for (const error of errors) log(`extension ${error.path} failed to load for its providers: ${error.error}`);
	const hostOnly = new Set<string>();
	const register = (extensionPath: string, apply: () => void) => {
		try {
			apply();
		} catch (error) {
			log(`extension ${extensionPath} provider not registered: ${(error as Error).message}`);
		}
	};
	for (const { name, config, extensionPath } of runtime.pendingProviderRegistrations) {
		if (typeof config.streamSimple === "function") hostOnly.add(extensionPath);
		register(extensionPath, () => models.registerProvider(name, config));
	}
	for (const { provider, extensionPath } of runtime.pendingNativeProviderRegistrations)
		register(extensionPath, () => models.registerNativeProvider(provider));
	for (const { definition, extensionPath } of runtime.pendingVirtualModelRegistrations)
		register(extensionPath, () => models.registerVirtualModel(definition));

	if (hostOnly.size > 0) {
		runtime.registerProvider = (name, config) => register("<host>", () => models.registerProvider(name, config));
		const modelRegistry = {
			getProvider: (name: string) => models.getProvider(name),
			getRegisteredProviderConfig: (name: string) => models.getRegisteredProviderConfig(name),
			find: (provider: string, id: string) => models.getModel(provider, id),
			getAll: () => [...models.getModels()],
			getProviderAuth: (name: string) => models.getAuth(name),
			getApiKeyForProvider: async (name: string) => (await models.getAuth(name))?.auth.apiKey,
		};
		const ctx = {
			mode: "rpc",
			hasUI: false,
			ui: { notify: (message: string, type?: string) => log(`[${type ?? "info"}] ${message}`) },
			modelRegistry,
			isIdle: () => true,
		};
		for (const extension of extensions) {
			if (!hostOnly.has(extension.path)) continue;
			for (const handler of extension.handlers.get("session_start") ?? []) {
				try {
					await handler({ type: "session_start", reason: "startup" }, ctx as never);
				} catch (error) {
					log(`extension ${extension.path} session_start failed: ${(error as Error).message}`);
				}
			}
		}
	}

	const askOwners = new Set(extensions.filter((extension) => extension.tools.has("ask_user")).map((extension) => extension.path));
	const commands = extensions
		.filter((extension) => !askOwners.has(extension.path))
		.flatMap((extension) => [...extension.commands.values()].map(({ name, description }) => ({ name, description: description ?? "" })));
	return { commands, hostOnly, askOwners };
}

// findInitialModel is how pi itself picks a model when settings name none.
async function initialModel(settings: SettingsManager, models: ModelRuntime): Promise<{ provider: string; modelId: string } | undefined> {
	const provider = settings.getDefaultProvider();
	const modelId = settings.getDefaultModel();
	// An extension, such as a model gateway, may register the saved default only after this runs.
	if (provider && modelId) return { provider, modelId };
	const resolver = await importPi<{
		findInitialModel(options: Record<string, unknown>): Promise<{ model?: { provider: string; id: string } }>;
	}>("core/model-resolver.js");
	const { model } = await resolver.findInitialModel({
		scopedModels: [],
		isContinuing: false,
		modelRuntime: models,
	});
	return model && { provider: model.provider, modelId: model.id };
}
