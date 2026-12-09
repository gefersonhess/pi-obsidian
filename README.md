# Pi Agent for Obsidian

Chat with your pi agent from Obsidian's right sidebar. Every note gets its own conversations, kept by
[pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable), so they survive restarts and
you can come back to any of them. A hotkey sends a throwaway prompt that acts on your vault.

## How it works

The plugin starts a small Node.js helper (`agent/host.js`) and talks to it over stdin and stdout.
The helper:

- opens a pi-durable harness on `data/conversations.sqlite` in the plugin folder,
- reads your pi config from `~/.pi/agent` (or `PI_CODING_AGENT_DIR`): logins (`auth.json`), custom
  models (`models.json`), and the default model from `settings.json`,
- loads your pi plugins (the `packages` and `extensions` in `settings.json`, and everything in
  `~/.pi/agent/extensions/`) through
  [`@elflodge/pi-durable-extension-adapter`](https://www.npmjs.com/package/@elflodge/pi-durable-extension-adapter),
- adds what pi puts in its system prompt: your `AGENTS.md` context files, `SYSTEM.md` and
  `APPEND_SYSTEM.md`, and the list of your skills,
- expands `/skill:name` and your prompt templates (`/template args`) in chat and quick prompts, as pi does,
- gives the agent pi-durable's `read`, `write`, `edit` and `bash` tools, working in the vault folder.

Each conversation is told which note it belongs to. The plugin keeps the note → conversation list
in its own `data.json` and follows renamed notes and folders.

## Install

Requires Obsidian desktop, Node.js 22.19 or later, and npm.

```sh
npm install
npm run build
PLUGIN=/path/to/vault/.obsidian/plugins/pi-agent
mkdir -p "$PLUGIN/agent"
cp main.js manifest.json styles.css "$PLUGIN/"
cp agent/host.js agent/package.json agent/package-lock.json "$PLUGIN/agent/"
```

Enable **Pi Agent** under Settings → Community plugins. The first time you open the chat, the plugin
runs `npm install` in `agent/` (a minute or so). If Obsidian can't find `node`, set the full path in
the plugin settings (`which node`).

## Use

- **Chat**: the ribbon's bot icon or the command *Pi Agent: Open chat for the current note*. The
  sidebar follows the open note and shows its latest conversation.
- **Switch conversations**: the dropdown under the title lists the note's conversations; *+* starts a
  new one. *Browse all conversations* searches every note's conversations.
- **Quick prompt**: `Ctrl/Cmd + Shift + Space` (change it under Hotkeys). The prompt runs in a
  throwaway conversation with the open note as context, and the answer shows as a notice.
- **Restart the agent** after changing your pi config, logins or plugins.

## Limits

- Pop-up prompts from pi plugins (`ctx.ui.confirm`, `select`, `input`) never reach Obsidian: the adapter
  runs plugins the way pi's print mode does, with no UI. Plugin slash commands don't run either.
- pi's own built-in system prompt text is not used; pi-durable writes its own around the sections above. Extensions can't register OAuth providers or virtual models; the rest of such an extension still loads.
- Project-local `.pi/extensions` in the vault are not loaded.
- pi-durable and the adapter are both marked experimental, so the helper pins exact versions.

## Develop

```sh
npm install && (cd agent && npm install)
npm test        # builds, then runs unit tests and an end-to-end test of the helper
npm run typecheck
```

The end-to-end tests start the built helper with a temporary pi config dir (extension, `AGENTS.md`,
skill, prompt template) and a fake OpenAI-compatible server. One drives the helper's protocol
directly; the other drives the sidebar's logic (`NoteChat`) through the plugin's client: per-note
reuse, the picker, restarts, and quick prompts.
