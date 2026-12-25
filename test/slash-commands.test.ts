import { expect, it } from "vitest";
import { slashSuggestions, type SlashSources } from "../src/slash-commands";

const sources: SlashSources = {
	models: ["anthropic/claude-opus-5-5", "openai/gpt-6.2-sol", "fake/fake-2"],
	thinkingLevels: ["off", "low", "high"],
	skills: ["vault-tidy", "daily-review"],
	prompts: ["summarize", "stamp"],
};

const labels = (input: string) => slashSuggestions(input, sources)?.map((item) => item.label);

it("shows nothing unless the message starts with a slash", () => {
	expect(slashSuggestions("hello /model", sources)).toBeUndefined();
	expect(slashSuggestions("", sources)).toBeUndefined();
});

it("lists every command for a bare slash and filters by what is typed, prefix matches first", () => {
	expect(labels("/")).toEqual(["/model", "/thinking", "/new", "/compact", "/skill:vault-tidy", "/skill:daily-review", "/summarize", "/stamp"]);
	expect(labels("/s")).toEqual(["/skill:vault-tidy", "/skill:daily-review", "/summarize", "/stamp"]);
	expect(labels("/TIDY")).toEqual(["/skill:vault-tidy"]);
	expect(labels("/nothing-like-this")).toEqual([]);
});

it("completes commands into what they do", () => {
	const first = (input: string) => slashSuggestions(input, sources)?.[0]?.action;
	expect(first("/mod")).toEqual({ kind: "complete", text: "/model " });
	expect(first("/skill:v")).toEqual({ kind: "complete", text: "/skill:vault-tidy " });
	expect(first("/new")).toEqual({ kind: "new" });
	expect(first("/comp")).toEqual({ kind: "compact" });
});

it("searches models and thinking levels after their command", () => {
	expect(labels("/model ")).toEqual(sources.models);
	expect(slashSuggestions("/model opus", sources)).toEqual([
		{ label: "anthropic/claude-opus-5-5", detail: "model", action: { kind: "model", model: "anthropic/claude-opus-5-5" } },
	]);
	expect(slashSuggestions("/thinking hi", sources)).toEqual([{ label: "high", detail: "thinking level", action: { kind: "thinking", level: "high" } }]);
});

it("stops suggesting once a skill or prompt has its arguments", () => {
	expect(slashSuggestions("/skill:vault-tidy the Inbox", sources)).toBeUndefined();
	expect(slashSuggestions("/summarize\nmore", sources)).toBeUndefined();
});

it("offers pi plugins' slash commands with their descriptions", () => {
	const withPlugins = { ...sources, commands: [{ name: "gateway", description: "Manage model routes" }, { name: "plain", description: "" }] };
	expect(slashSuggestions("/gat", withPlugins)).toEqual([{ label: "/gateway", detail: "Manage model routes", action: { kind: "complete", text: "/gateway " } }]);
	expect(slashSuggestions("/plain", withPlugins)?.[0]?.detail).toBe("plugin command");
});
