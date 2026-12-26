# Side-Ask

Ask side questions about the active Obsidian note using local AI CLI subscriptions and endpoints, with bidirectional quoting and model switching.

Side-Ask is a desktop-only Obsidian plugin (`minAppVersion` 1.11.4). It runs the official local CLIs with your existing logins (or talks to local/remote HTTP endpoints), renders answers with Obsidian-native Markdown and LaTeX, and links every answer back to lines in your note.

## Install

1. Download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/Seza007/side-ask/releases/latest).
2. Put them into `<your vault>/.obsidian/plugins/side-ask/`.
3. Reload Obsidian, turn on **Side-Ask** under **Settings → Community plugins**, and click **Detect local CLIs** in its settings.

With the plugin [BRAT](https://github.com/TfTHacker/obsidian42-brat), add the beta plugin `Seza007/side-ask` instead. It also fetches updates.

You need at least one of the CLIs under [Supported subscriptions](#supported-subscriptions), signed in, or an HTTP endpoint such as Ollama. Side-Ask starts these programs, reads files outside of your vault (their settings, model lists and skills), and sends your question with the note to the provider that you choose. It has no telemetry. [Security & privacy](#security--privacy) tells the details.

## Features

- **Active-doc sidebar Q&A** — the current note is sent as numbered-line context; large notes are trimmed around your quotes and cursor with omission markers.
- **Bidirectional quoting & jump-to-source** — quote a selection into the composer, and click line citations in answers to jump to the source in the editor (with a CodeMirror pulse) or reading view. Works from Markdown, PDF selections (as quotes), and reading-view selections.
- **Multi-model / multi-account switching mid-thread** — switch model, effort, or account on any turn; every turn is stateless and sends the transcript, so any provider can continue any thread. Retry replaces the last answer with the currently selected model.
- **Obsidian-native Markdown & LaTeX rendering** — answers render through Obsidian's Markdown renderer with `$...$` / `$$...$$` math support. Insert into note creates a `> [!quote]- Side-Ask` callout through the editor (single undo).
- **Look at a source without leaving the answer** — rest the pointer on a line citation, or reach it with Tab, to see the passage in a card: formatted, with its heading, the quoted words marked, and the head of a table above its row.
- **Diagrams** — models draw flowcharts, sequences, states and more as real diagrams that grow while the answer is written. They follow your theme. Common mistakes in the source are repaired. You can enlarge a diagram, copy it as a picture, or copy its Mermaid source. **Repair** has the model fix one that cannot be drawn, and **Draw as a diagram** replaces a drawing made of text characters. Both can be undone. Insert, Copy and Save as a note repair the diagram and keep its colours.
- **Side questions in tabs** — open as many as you like for a note with **+**, or with Ctrl/Cmd+Enter in the question box. Up to three CLI answers run at the same time, each in a process of its own. More wait their turn. Tabs with a question survive a restart. Text that was not sent does not. Closing one keeps its answer in **All side questions**, a searchable list grouped by note.
- **Skills** — type `/` in the question box to use up to three skills in a question. A skill is a set of instructions for the answer. Five are built in. Your own come from a folder of the vault, and from the skills of Claude Code, its plugins, Codex, and `~/.agents` on this computer. Side-Ask reads their text only. It runs no scripts.
- **Pictures and files** — paste them into the question box, drop them on it, or use the paperclip button. See [Pictures and files](#pictures-and-files).
- **Studio** — live slides, documents and interactive pages, made from a topic, a note, a PDF or an answer with any model, and edited in a full tab of their own. See [Studio](#studio).
- **Notes on answers** — select text in an answer to highlight it, write a note on it, or ask about it. Notes stay private until you ask about them.
- **Sources and web search** — give a note its own sources: web pages, other notes, PDFs and files. Let a model find them on the web. Answers cite them as `S1`, `S2`. See [Sources and web search](#sources-and-web-search).
- **More tools for a side question** — edit the last question and ask again, search, rename, delete, or save everything as a note.
- **Pop-out windows** — each window has its own panel, note, and pin. The button in the header of every note, the ribbon, and a command show or hide the panel of that window. A new pop-out window opens Side-Ask next to the note; turn this off with **Open automatically in new windows** in settings.
- **Glass look** — follows the colours of your theme, light or dark. Turn off **Glass effects** in settings for solid surfaces. The system settings for less transparency, more contrast, and less motion also apply.
- **Model picker** — searchable in-panel popover with favorites, recents, and per-subscription groups; effort control shown only when the model supports it.

## Supported subscriptions

Ten provider kinds are supported:

| Kind | Transport | Notes |
|---|---|---|
| `claude` | Claude Code CLI | OAuth login or account profile via `CLAUDE_CONFIG_DIR` |
| `codex` | Codex CLI | Account profile via `CODEX_HOME`; optional `-p` profile name |
| `gemini` | Gemini CLI | Account profile via `GEMINI_CLI_HOME` |
| `antigravity` | Antigravity (`agy`) CLI | Experimental profile via `HOME` |
| `commandcode` | Command Code CLI | Experimental profile via `HOME` |
| `opencode` | OpenCode CLI | Experimental profile via `XDG_DATA_HOME` (`--standalone` on every call) |
| `custom-cli` | Any CLI | Configurable args (`{{model}}`, `{{effort}}`, `{{system}}`, `{{promptFile}}`), stdin or prompt file, text or NDJSON output |
| `ollama` | HTTP | Local Ollama server (`ollama serve` must be running) |
| `openai-http` | HTTP | OpenAI-compatible `/models` + `/chat/completions` |
| `anthropic-http` | HTTP | Anthropic-compatible `/v1/models` + `/v1/messages` |

### Pictures and files

A question can have up to 30 attachments of up to 200 MB each. Follow-up questions send them again, so you can keep asking about the same picture.

| What you attach | What the model gets |
|---|---|
| Picture (PNG, JPEG, WebP, GIF, and others that Obsidian can show) | The picture. Larger than 2000 px or 3.5 MB, it is made smaller first. Photos (JPEG) lose their location data. |
| PDF | Its text only. A scanned PDF has no text and is refused: paste a picture of the page instead. |
| Text, code, CSV, and similar files | The text |

One request sends at most the newest 20 pictures. Other files, such as Word documents, are refused with a message.

**Long files.** The whole text is kept, also of a book. But a model can only read so much at once, and every question sends everything again, which uses up your limit. So a request has a budget for files: 60,000 tokens (about 240,000 characters) unless you change **Budget for files and sources** in settings, and never more than fits the model, if its size is known. If the files are longer, Side-Ask picks the parts whose words fit your question best, plus the start of each file, and marks what it left out. The badge **Partial file** at the top then tells how much was sent. The words have to match: ask about a German book in German. For a summary of the whole file, the parts are a sample from start to end.

All of this works with every model. How a picture gets there depends on the model:

- **Models that see** get the picture itself: `claude`, `codex`, `opencode`, `ollama`, `openai-http`, and `anthropic-http`.
- **Other models** get a description. Another of your models reads the picture first, copies its text and formulas, and describes the rest. This is always so with `antigravity`, `commandcode`, `gemini`, and `custom-cli`, because they offer no way to take a picture that keeps their tools locked. It is also so with OpenCode models that OpenCode does not list as seeing, and with Ollama models that cannot see. The answer then says **Picture described by …**.

The model that reads gets the pictures and your question, but not the note. It uses the limits of its own subscription, and takes some extra seconds for each question. **Picture reader** in settings chooses it. Automatic takes your default model, a favorite, or a recent one if it can see, then the first that can. If that one fails, for example because its limit is reached, a model of your next subscription takes over. A description can miss a detail, so choose a model that sees when details matter. An `openai-http` model that cannot see is not recognized: its server refuses the picture.

If you copy text together with a picture of it, as Office programs do, Side-Ask pastes the text.

### Sources and web search

A note alone is often not enough. The **Sources** button below the question box (the books) opens the list of sources of the note. They go along with every question about that note, until you turn one off or remove it.

- **Paste a link** to add a page or a PDF from the web. Side-Ask reads it once and keeps its text.
- **Type what you look for** and press **Find**. A model searches the web, Side-Ask reads the pages it names, and adds up to four that can be read and speak of what you asked for. The notice has **Undo**.
- **Add from vault** takes a note, a PDF or a text file of your vault. It is read again for each question, so changes count. This is also how to have the whole text of an open PDF read.
- **Add a file** keeps the text of a file from your computer.

You can also just ask, for example "find some good sources on this and add them". If an answer needs facts that are nowhere in the note or its sources, the model can propose a search too. It then stands below the answer as **Find sources**, and runs only if you click it. After the sources are there, **Ask again** in the notice repeats the question with them.

Answers cite a source as `S1`. Point at the badge to see the passage with the quoted words marked, and click it to open the page or the note. A dashed badge means that the source does not say this. **Copy** and **Insert** add a list of the cited sources with their links.

This works with every model. The search itself needs a Claude, Codex or Antigravity subscription. If the chosen model is another one, Side-Ask uses one of those for the search, and the chosen model still answers. A search uses the limit of the subscription that searches.

Pages that need a login, or that show nothing without their scripts, cannot be read. Save such a page as a PDF and add the file. A note can have 40 sources. They share the budget for files, see **Long files** above.

### Multi-account profile setup

Each subscription can point at a separate account home. The profile variable is set only for that subscription's child process; the real `HOME` and `PATH` are kept so CLIs can still find their binaries.

- **Claude:** set `CLAUDE_CONFIG_DIR` to the second account's config directory.
- **Codex:** set `CODEX_HOME` to the second account's home (e.g. `~/.codex-work`), optionally with a `-p` profile name.
- **Gemini:** set `GEMINI_CLI_HOME` to the second account's directory.
- **Experimental:** `antigravity` and `commandcode` use `HOME` (which also redirects `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME` beneath it); `opencode` uses `XDG_DATA_HOME`.

"Detect local CLIs" only previews discovered binaries and account homes; nothing is added silently.

## Commands, menus, and presets

All commands are registered without default hotkeys, so you can bind your own:

1. **Show or hide Side-Ask**, for the window in use
2. **Open Side-Ask**
3. **Ask about selection**
4. **Ask about selection in a new tab**
5. **Explain selection**
6. **Quote selection to Side-Ask**
7. **New side question**
8. **Next side question**, **Previous side question**, **Close side question**
9. **Use a skill**
10. **Toggle pin**
11. **Switch model**
12. **Stop response**
13. **Sources of this note**
14. **Make slides from this note**, **Make a document from this note**, **Make an interactive page from this note**
15. **Open Studio**

Editor context menu: **Ask about selection**, **Ask about selection in a new tab**, **Explain selection**, **Quote to Side-Ask**. Without a selection: **Show Side-Ask** or **Hide Side-Ask**.
Reading view: a small floating button appears on selection.

Composer presets act on the current quotes, or on the section at the cursor:

- Explain simply
- Step by step
- Intuition and example
- Check the math
- Summarize section

## Studio

Studio is the part of Side-Ask that makes things: slides, documents and interactive pages. It has a tab of its own, as wide as a note. Open it with **Open Studio** in the ribbon, in the header of every note (next to the button of Side-Ask), or in the command palette. Hold Ctrl/Cmd while you choose an artifact to open it in another tab.

| Kind | Good for |
|---|---|
| Slides | A talk or a short review, with one idea on each |
| Document | A summary, notes or a report |
| Interactive page | Trying something out: sliders, drawings, quizzes, flash cards, small calculators |

The first page of Studio asks what you want to make, and lists everything that you and your agents made before. Write a topic, choose the kind and the model, and turn on what else should go in:

- **Use the note** or **Use the PDF** that is open, or choose another note. Of a long one, the parts that fit your instructions best are used.
- **Its sources**, see [Sources and web search](#sources-and-web-search).
- **Search the web first**. The pages found are added to the sources of the note.
- **Save as PDF**, **Obsidian note** or **Web page**: a copy next to the note, see [Copies in your vault](#copies-in-your-vault).

You can also start from a note, with **Make slides**, **Make a document** or **Make an interactive page** in the command palette or the menu of the note, and from an answer, with **Make…** below it. Every model that can answer a side question can write them. The result opens in Studio, in the main window or a pop-out window, and fills while the model works.

What you can do with an artifact:

- **Change it with a model** in the field below it. Say what to change, or ask about it. The field shows the slide, the heading or the words that you are at, and sends that place along. The model next to it is the one for the next change, so one model can make a deck and a quicker one can edit it. The model knows the note and its sources, and can search first if you ask it to, for example "find sources on this and add a slide". A comment with **Send to Studio** ticked does the same, and gets its answer under the comment.
- **Edit** slides and documents yourself by clicking on them. The editor follows the colours of your theme.
- **Share → Export** saves slides as PDF, PowerPoint or a web page, and documents as Word too. The other entries under **Share** make the artifact visible to other people: on your network, or on a website after you sign in there.

**Interactive pages** are one file that runs by itself, with formulas drawn as in your notes. Side-Ask checks the script, opens the page out of sight, presses its first buttons, and has the model repair what fails. This needs Chrome, Chromium or Edge; without one, only the script is read. What could not be repaired is told in the answer. A page remembers what you did in it, such as the cards you know, on this computer. That usually lasts over a restart, but not if the editor has to use another port.

**Time.** A page takes about a minute with a quick model. Models that think at length can take much longer, and nothing is to be seen until they write. If a model can also answer without thinking, such as DeepSeek V4.1 Flash with Command Code, Side-Ask uses the effort **off** for artifacts unless you choose another one.

The editor is [Open Artifacts](https://github.com/openartifactsai/open-artifacts) (Apache-2.0). Side-Ask downloads one fixed version from npm after you agree, checks it, and runs it on this computer only. Its statistics and its own updates are off. It uses about 300 MB of memory while it runs, and starts with the first artifact.

### Copies in your vault

An artifact lives in the editor, outside of your vault. A copy is an ordinary file in the folder of the note that it was made from.

- Turn on **Save as …** when you make one. Slides are saved as a PDF, a document as an Obsidian note, and a page as one `.html` file that opens in every browser. The copy is written when the model is done, and again after every change that a model makes.
- The button **Save next to the note** in the header of the tab saves what is there now, also what you typed yourself. It also offers PowerPoint, Word, PDF and web page. **Save again after every change** in the same menu turns the automatic copy on or off.
- Side-Ask never writes over your work. If you have changed a copy, or if a file with that name exists, the new copy gets a number behind its name. You can move and rename a copy, and it is still found.
- Pictures of a document go where Obsidian puts your attachments.
- For an artifact that an agent made, the note that you used last counts.

### Your agents have the same tool

Under **Settings → Side-Ask → Studio**, choose an agent and copy its command: Claude Code, Codex, Antigravity, Command Code, Gemini CLI, OpenCode, or the entry for Cursor and any other agent that takes MCP servers. The agent then has the `Artifact` tool, and what it makes opens in Obsidian by itself.

- Start a new session of the agent after that. Each session runs its own small server of about 100 MB.
- A comment on the page of such an agent reaches it with its next use of the tool. To let a model in Obsidian do it at once, ask in the field below it. The model there then takes over.
- Claude Code, Codex and Antigravity put the files in `artifacts/` of the folder they work in, and Git ignores that folder. Command Code and OpenCode use `~/OpenArtifacts`. To have all of them use `~/OpenArtifacts`, run `node ~/.local/share/side-ask/open-artifacts/launch.mjs config set artifactsLocation home` in a terminal (Linux path).

## Security & privacy

### Sandboxing and untrusted text

- Read-only, plan, and strict provider modes run in an **empty working directory**, in the strictest mode each CLI offers. `claude`, `codex`, `commandcode` and `opencode` get no tools for an answer. `antigravity` has no setting that takes its web search away, so it can still search by itself. `gemini` runs in its read-only plan mode. **A read-only CLI sandbox may still read files elsewhere on disk** — do not treat it as an OS-level file boundary.
- Pictures can go to a second provider: see [Pictures and files](#pictures-and-files).
- **Web search** happens apart from the answer. The model that searches gets your words, the name of the note and the links that are there already, not the text of the note. It can only search. Side-Ask itself then reads the pages: without cookies, without running anything in them, and never from your computer or your own network if a model named the link. The model that answers gets their text as untrusted data and has no search. Side-Ask searches only if you ask for it or click **Find sources**.
- **Interactive pages** run scripts that a model wrote. Each runs in a frame with an address of its own, apart from Obsidian and your vault. It cannot load anything from the web or send anything there: Side-Ask puts that rule into the page itself and blocks other addresses in the pane. In the pane it cannot open another address either. A page that you share or open in a browser keeps the rule against loading and sending, but a browser does let a link or a script in it lead to another address.
- Notes and model output are treated as untrusted data:
  - Antigravity (`agy`) has a strict-mode safety gate: if `init.permission_mode` is not `strict`, or text arrives before `init`, the process is killed and the turn fails with `unsafe-mode`.
  - A two-layer output cleaner sanitizes Markdown before and after rendering: raw HTML, remote images, embeds (`![[...]]`, `![](...)`), `dataviewjs`/dangerous code-fence info strings, and unsafe link schemes (`javascript:`, `data:`, `file:`, `obsidian:`, etc.) are defused or stripped. Rendered links are re-checked in the DOM.

### API keys and environment

- API keys are stored in `app.secretStorage` (OS keychain). **An OS keychain is required**; there is no plaintext fallback (if the keychain is unavailable, the key is not saved). `data.json` holds only secret IDs. An environment variable that you add to a subscription as **Plain** is stored there as readable text. Choose **Secret** for keys and tokens.
- Custom instructions can reach `claude` and `codex` as a command-line argument, which other users of this computer can read. Skills, notes, and questions go through stdin, or through a prompt file if a custom CLI asks for one.
- Keys are never placed in argv, logs, thread files, or error cards; stderr shown in error cards is redacted (`sk-...`, `Bearer ...`, `AIza...`, and known secret values).
- A warning is shown when a key would be sent to a non-loopback `http://` URL.
- Unless a subscription enables `inheritApiKeyEnv`, API-key environment variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `COMMAND_CODE_API_KEY`, etc.) are removed from child processes so a stray key cannot bill the API instead of your subscription.

### CLI disk history retention

The CLI adapters minimize or avoid CLI-side session persistence, but retention differs by CLI:

| CLI | Behavior |
|---|---|
| `claude` | `--no-session-persistence` — leaves no session files |
| `codex` | `--ephemeral` — leaves no session files |
| `commandcode` | `--no-session` — leaves no session files |
| `agy` | Saves conversations (visible in `agy conversations list`) |
| `gemini` | Records the working directory in `~/.gemini/projects.json` |
| `opencode` | Writes archived sessions into `~/.local/share/opencode/opencode.db` (`--archived` hides them from session lists) |

### Vault sync

Side-Ask stores side questions, with your highlights, notes, pictures, files, and the text of your sources, under `<plugin dir>/threads/` (`.obsidian/plugins/side-ask/threads/`). The plugin writes `threads/.gitignore` containing `*` before saving any thread data, which keeps chats out of **git-based sync tools** such as `github-sync`. Pictures and the text of files are in `threads/files/`, and are deleted together with their side question.

`threads/.gitignore` does **not** stop non-git sync tools. In particular, **`remotely-save` will sync `threads/`** unless configured otherwise:

1. Open **Settings → Remotely Save → Sync Settings → Filter**.
2. Add `.obsidian/plugins/side-ask/threads/` to the excluded paths (regex), e.g. `^\.obsidian/plugins/side-ask/threads/.*$`.
3. Confirm the vault remote no longer receives `threads/` files.

Also be aware that installing a build into a git-synced vault commits `main.js`, `manifest.json`, and `styles.css`; `scripts/install.mjs` warns when it detects a `.git` directory in the vault.

## Development & build

```bash
npm install --include=dev
npm run check                      # tsc --noEmit, vitest run, production esbuild
node scripts/smoke.mjs             # free probes + model lists; --send adds one real turn
node scripts/install.mjs --vault <path>   # copies the last build, so run `npm run build` first
```

`scripts/install.mjs` copies only `main.js`, `manifest.json`, and `styles.css` into `<vault>/.obsidian/plugins/side-ask/`. It never touches `data.json`, `threads/`, or `<vault>/.obsidian/community-plugins.json`.

After installing, reload Obsidian, enable **Side-Ask**, and click **Detect local CLIs** in Side-Ask settings.

## Not possible yet

- The text of the open PDF as context of a side question (selections can be quoted, a PDF can be attached to a question, and Studio can use one)
- Pictures inside a note or a PDF (paste them into the question box instead)
- Answers of Codex word by word (they come in blocks)
- Search by meaning over the whole vault
- OpenCode effort levels (use a manual model `provider/model#variant`)
- Mobile
