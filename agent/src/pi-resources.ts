import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DefaultResourceLoader, formatSkillsForPrompt, type SettingsManager, type Skill } from "@earendil-works/pi-coding-agent";
import { defineExtension, section, type Extension } from "@earendil-works/pi-durable";

interface PromptTemplate {
	name: string;
}
type ExpandTemplate = (text: string, templates: PromptTemplate[]) => string;

export interface PiResources {
	/** pi-durable extension with the prompt sections pi would add: custom prompt, context files, skills. */
	extension: Extension;
	/** pi's input expansion: `/skill:name args`, then prompt templates. */
	expand(text: string): string;
	summary: { contextFiles: string[]; skills: string[]; prompts: string[] };
}

export async function loadPiResources(cwd: string, agentDir: string, settingsManager: SettingsManager): Promise<PiResources> {
	const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noThemes: true });
	await loader.reload();
	const skills = loader.getSkills().skills;
	const prompts = loader.getPrompts().prompts;
	const contextFiles = loader.getAgentsFiles().agentsFiles;
	const expandTemplate = await loadTemplateExpander();

	const text = (value: string | undefined) => (value?.trim() ? value.trim() : undefined);
	const extension = defineExtension({
		name: "pi-resources",
		sections: [
			section("pi_system_prompt", () => text(loader.getSystemPrompt()), { tag: false }),
			section("pi_append_system_prompt", () => text(loader.getAppendSystemPrompt().join("\n\n")), { tag: false }),
			section("project_context", () =>
				contextFiles.length === 0
					? undefined
					: [
							"Project-specific instructions and guidelines:",
							...contextFiles.map(({ path, content }) => `<project_instructions path="${path}">\n${content}\n</project_instructions>`),
						].join("\n\n"),
			),
			section("skills", () => text(formatSkillsForPrompt(skills, "read")), { tag: false }),
		],
	});

	return {
		extension,
		expand: (input) => expandTemplate(expandSkill(input, skills), prompts),
		summary: {
			contextFiles: contextFiles.map((file) => file.path),
			skills: skills.map((skill) => skill.name),
			prompts: prompts.map((prompt) => prompt.name),
		},
	};
}

// Same expansion as pi's AgentSession, which keeps it private.
function expandSkill(text: string, skills: Skill[]): string {
	if (!text.startsWith("/skill:")) return text;
	const space = text.indexOf(" ");
	const name = space === -1 ? text.slice(7) : text.slice(7, space);
	const args = space === -1 ? "" : text.slice(space + 1).trim();
	const skill = skills.find((candidate) => candidate.name === name);
	if (!skill) return text;
	const body = readFileSync(skill.filePath, "utf8").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
	const block = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
	return args ? `${block}\n\n${args}` : block;
}

// pi exports only its package root; its template expander lives in a module next to the entry point.
async function loadTemplateExpander(): Promise<ExpandTemplate> {
	const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
	const module = (await import(pathToFileURL(join(dirname(entry), "core", "prompt-templates.js")).href)) as { expandPromptTemplate: ExpandTemplate };
	return module.expandPromptTemplate;
}
