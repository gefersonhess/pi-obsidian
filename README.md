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
- starts conversations and quick prompts at medium thinking, or the nearest level the model supports,
- loads your pi plugins (the `packages` and `extensions` in `settings.json`, and everything in
  `~/.pi/agent/extensions/`) through
  [`@elflodge/pi-durable-extension-adapter`](https://www.npmjs.com/package/@elflodge/pi-durable-extension-adapter),
- adds what pi puts in its system prompt: your `AGENTS.md` context files, `SYSTEM.md` and
  `APPEND_SYSTEM.md`, and the list of your skills,
- expands `/skill:name` and your prompt templates (`/template args`) in chat and quick prompts, as pi does,
- gives the agent pi-durable's `read`, `write`, `edit` and `bash` tools, working in the vault folder, and its
  own `ask_user`, which asks you in an Obsidian form.

Each conversation is told which note it belongs to. The plugin keeps the note → conversation list
in its own `data.json` and follows renamed notes and folders.

## Install

Requires Obsidian desktop, Node.js 22.19 or later, and npm.

**With BRAT:** install the BRAT plugin, run *BRAT: Add a beta plugin for testing*, enter
`gefersonhess/pi-obsidian`, then enable **Pi Agent** under Settings → Community plugins.

**By hand:** download `main.js`, `manifest.json` and `styles.css` from the latest
[release](https://github.com/gefersonhess/pi-obsidian/releases) into
`<vault>/.obsidian/plugins/pi-agent/` and enable the plugin.

The agent helper is bundled inside `main.js`. The first time you open the chat, the plugin writes
it to `agent/` in the plugin folder and runs `npm install` there (a minute or so); it reinstalls
only when an update changes the helper's dependencies. If Obsidian can't find `node`, set the
full path in the plugin settings (`which node`).

## Release

Bump `version` in `manifest.json` and `package.json`, add it to `versions.json`, then push a tag
with the same version (no `v` prefix). The Release workflow tests, builds and publishes
`main.js`, `manifest.json` and `styles.css`.

## Use

- **Chat**: the ribbon's bot icon or the command *Pi Agent: Open chat for the current note*. The
  sidebar follows the open note and shows its latest conversation. *Toggle chat sidebar* opens the
  chat, or collapses the right sidebar when the chat is already showing.
- **Tall screens**: set *Open chat in* to *Below the note* and the chat opens in a split under the
  note instead of the right sidebar; *Toggle chat sidebar* then closes and reopens that split.
- **Mention notes**: type `@` in the message box and part of a note's name or folder, then pick it with
  Enter, Tab or a click. The message gets the note's path, which pi reads when it needs the note.
- **Workflow mode**: with the pi-modes extension, the status line under the message box shows the
  conversation's mode (ask, plan, build…) once you switch it with `/ask`, `/build` and the like.
- **Switch conversations**: the dropdown under the title lists the note's conversations; *+* starts a
  new one. *Browse all conversations* searches every note's conversations. Opening a conversation also
  opens its note.
  Names start with the note's name (`Note: first message`), and follow the note when you rename it.
- **Workflow mode**: with pi-modes installed, the status line shows the conversation's mode (ask,
  brainstorm, plan, build…) once pi has started on it; click it to switch.
- **Context use**: the top right of the chat shows how much of the model's context the conversation takes. When it
  runs short, pi summarizes the earlier messages by itself; `/compact` does it on demand, and
  `/compact keep the decisions` says what the summary must keep. The chat marks the spot, and a click
  there shows the summary pi continues from. The summarized messages stay in the chat.
- **Queued messages**: a message sent while pi is working waits above the message box, marked *Queued*,
  and pi gets it when the current answer is done. Its **×** takes it back into the message box, and
  stopping pi takes back all of them.
- **Images**: paste or drop screenshots (PNG, JPEG, GIF or WebP, up to 5) into the message box to send them with the
  message. Large ones are shrunk to what the model accepts, and a model that can't read images says so.
- **Review and undo**: under each answer, the chat lists the files pi changed. Click one to see its diff, or *Undo* to
  take pi's change back out. What you wrote elsewhere in the note since stays; if you edited the same lines, nothing is
  changed and the chat says so. Undoing a note pi created deletes it.
- **Delete conversations**: *Delete conversation…* in the dropdown, the *Delete the open conversation*
  command, or the trash icon in *Browse all conversations*. Each asks first.
- **Quick prompt**: `Ctrl/Cmd + Shift + Space` (change it under Hotkeys). The prompt runs in a
  throwaway conversation with the open note as context, and the answer shows as a notice.
- **Restart the agent** after changing your pi config, logins or plugins.

## Limits

- Pop-up prompts from pi plugins (`ctx.ui.confirm`, `select`, `input`, `editor`) open as Obsidian dialogs, and plugin
  slash commands run. Terminal components (`ctx.ui.custom`), custom editors and keyboard shortcuts don't: they
  need pi's terminal.
- `ask_user` is the plugin's own, drawn as an Obsidian form, with the parameters of
  [pi-ask](https://www.npmjs.com/package/@pedro_klein/pi-ask). A pi plugin that also registers `ask_user`
  (and its slash commands) is left out of the chat, since its form is a terminal component; the helper log says so.
- pi's own built-in system prompt text is not used; pi-durable writes its own around the sections above. Extensions can't register OAuth providers or virtual models; the rest of such an extension still loads.
- The list of changed files covers pi's `write` and `edit` tools in the chat. Changes made through `bash`, by a pi plugin's own
  tools or by a quick prompt aren't listed and can't be undone there.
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
