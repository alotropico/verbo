# Using Verbo

[Back to Verbo](../README.md) · [Setup](setup.md) · [Commands](#actions) · [Files](#files-and-changes) · [Voice](#voice) · [Model settings](#model-settings-and-status) · [Privacy and Grok](#optional-grok-recovery)

## Conversations

- **Local answers:** Ollama handles inference; the backend releases answer text after a tool-free response completes. While the microphone is live, the composer square stops listening and leaves a turn already sent to Ollama running. **Stop generating** cancels that turn, including one waiting on approval.
- **Editable starting points:** “Explore an idea,” “Create something,” and “Challenge a belief” fill the composer with a prompt you can change before sending.
- **Iteration:** edit a user message, regenerate an assistant response, and navigate alternative message branches using assistant-ui controls.
- **Markdown:** answers support headings, lists, tables, links, blockquotes, and fenced code blocks through GitHub-flavored Markdown.
- **Copy and export:** copy an answer or code block, or export an assistant message as Markdown from its action menu.
- **A persistent composer:** the input stays available while a reply, tool round, or approval is in progress. A control returns you to the latest messages.

### Chat miniatures

Under **Settings → Model**, turn off **Automatically generate chat images** to stop automatic generation, including active and queued automatic jobs. Manual generation and previews stay available. Verbo requests four steps per image without changing Alo’s own default.

When automatic generation is enabled, Verbo waits for the first completed reply and asks Alo to illustrate the chat title locally. It saves the miniature with the chat. The prompt asks for a single bold silhouette. Chats cycle through 18 high-contrast color pairs in creation order. The textured disc and Alo’s prompt share the same pair, even after a rename or regeneration. Common tasks use familiar objects such as a wrench for repairs. Click a sidebar image to see the full square in a dialog. Right-click it and choose **Regenerate miniature** to replace it using the current title. Left-click a textured disc to generate its first image directly, or right-click it for the **Generate miniature** menu. Older images open at their saved resolution. New generations keep the 512 × 512 original. On Windows, Verbo generates one miniature at a time across profiles in the same session. The worker runs on CPU at below-normal priority with a 15% CPU cap, leaving the GPU free for chat. If the local model is unavailable, check it with `alo image-generation status`. A failed retry keeps the previous image.

### Titles and context

Titles are generated locally from the first user message using the selected Ollama model. Title generation uses a separate, non-streaming request with thinking disabled and a short timeout. If it fails or produces an unusable title, the conversation keeps its fallback `Chat …` title.

Each turn freezes its instructions, settings, and always-on memory, then keeps about a quarter of the context window free. The latest user message, open tool or approval state, and the newest history come first. Older messages stay in SQLite when they are left out of a request. Meters show a character estimate and the last Ollama prompt count when a turn reported one.

The model can call four tools: `capabilities.list`, `capabilities.search`, `capabilities.describe`, and `actions.invoke`. They discover and run the same registered commands as human routes. The backend withholds model text until a tool-free response completes and all commands or approvals settle. Tool receipts are stored with the turn.

### Saving and recovery

The main Controller saves a canonical final response before releasing the queue. A storage failure shows **Retry saving response**; recovery saves the frozen result without rerunning models or commands, including after restart. Versioned workflows handle conversation, commands and Obsidian notes by default; `VERBO_WORKFLOW_V1=0` selects the compatibility worker. Obsidian's explicit command wrappers expose qualified read/create/move/rename operations, with installation-specific activation and normal permissions/approvals. Full edit and system-trash equivalence remain unsupported. See [turn lifecycle and workflows](turn-runtime.md).

## Conversation history

Create, switch, search by title, rename, archive, and delete conversations from the sidebar. Threads, messages, workflows, the turn queue and voice drafts stay in Verbo’s SQLite database. Memory, file scopes, command receipts and mutation plans live in Alo’s separate profile.

## Memory

`/remember <text>` saves a global note for Conversational without calling Ollama. Settings → Commands → Memory lists, edits, and removes entries, and assigns recipients individually or to the displayed unassigned group. Legacy notes stay unassigned and uninjected until you choose recipients; new notes visibly default to Conversational. Always-on context has a budget of about 512 estimated tokens per recipient. Other notes are on demand. The top-level Memory tab and `/memories` open memory settings; `/forget <id>` removes an entry.

## Files and changes

Folders marked as Obsidian vaults require the qualified Obsidian backend for mutations, including through generic file commands. Availability depends on your installation. Unsupported operations report their limitation without falling back to native writes. See [vault entities](vault-entity-creation.md) for registry-based notes.

Registered folders are the write boundary. Reads go through the same path checks, including Windows junctions and protected locations. To try a local search, register a folder in **Settings → Commands → Files**. Put a Markdown note named `Watchlist.md` there, with one line per film and a checkbox next to each title. Ask “What’s the first unchecked film in Watchlist.md?” Check the returned title against the file.

Settings → Commands → Files can list, search, read, stat, hash, inspect, and compare; the top-level Files tab links there. The same actions are available to the model and to `/files` and `/action`. A list or summary reports an observed count and an exact total when the scan completes. Hidden names and folders that are not entered, such as `.git` and `node_modules`, stay out of an exact total and are named in the scan.

Uploaded attachments are copies kept with the app data. Messages store ids, not the file bytes. Chat images are sent only when the selected model reports vision support, and only up to 1 MB. The same attachment subsystem stores live references to verified command files without copying their contents. Receipts retain complete file sets and child outcomes; the UI initially shows four files, with a disclosure for the rest. Open, Reveal and Copy recheck current access and file availability.

A change is an immutable plan: create, copy, move, rename, edit, or trash. One new regular file, one new empty directory, or one ordinary same-volume copy, move, or rename of a regular file or empty directory can run after preflight. An edit, trash, any batch, a non-empty directory transfer, or a cross-volume transfer waits on the operation card. Approving or denying continues the same turn and writes one receipt. Trash uses the Windows Recycle Bin. A failed trash is left in place. Finished renames and moves can be undone. An interrupted plan is marked for review and is not replayed. Reloading the window does not cancel the turn or run the change again.

## Queue

One turn runs at a time. Further sends wait in a persistent per-conversation queue. The main process starts the next eligible item when the current turn finishes. Waiting messages appear as plain single-line rows above the composer, with edit, remove and reorder controls. Save keeps an item's identity and place. A failure pauses the queue until you resume or discard it. Restart keeps unsent drafts and does not replay a mutation. Editing or regenerating a branch pins queued drafts until you rebind them. Completed user messages collapse to three lines and can be expanded with the keyboard or mouse.

## Voice

Follow [voice setup](setup.md#add-voice) before using the microphone. The microphone button sits to the right of Send. One click starts listening after the system grants microphone permission. The voice service starts on that first request, or from the header Start control. Typed chat does not start it. Cumulative audio prefixes produce provisional text in a pending chat bubble; only final recognition commits the draft. A short quiet stretch sends it when recognition has settled, the model is idle and queued work is not ahead. While a reply is running, ordinary speech is ignored. Exact standalone `stop` or `cancel` cancels the active turn. Speech that began while idle and finishes after typing starts stays in the chat draft. The typed composer remains available. You can edit, send or discard the draft. Stopping capture keeps committed unsent text; switching conversations stops capture and retains the owning conversation's draft. A centered orb reflects listening and playback.

Spoken `clear chat` or `empty chat`, alone and while idle, opens a blank conversation and leaves stored chats in the list. Any extra words stay ordinary text.

Completed replies are spoken while the voice session is on and reply speech is enabled in Settings. The microphone pauses during playback so the reply is not transcribed again. Speech recognition accepts English and Spanish. A clip detected as another language is decoded again as whichever of those two scored higher.

Typed chat keeps working when the voice service or the microphone is unavailable.

## Actions

Settings → Commands shows the registered catalog and recent history. `/capabilities` lists the same actions. `/action <id> <JSON>` runs one. `/help` lists the local commands. A leading slash is always handled locally, including a malformed command. Approval is the operation card, not a command.

**All commands** shows the complete catalog in a three-column table: click a command's code label to copy it, edit aliases as tags, or open its details. Rows use a plain background with feedback while saving or on errors. Details show usage, examples, parameters, and execution policy; the full definition is under **Technical details**.

Each module has **Other settings** and **Commands** disclosures. Other settings starts open and Commands starts closed. Each disclosure's open state is shared across modules and saved locally across app launches.

| Command               | Effect                                                    |
| --------------------- | --------------------------------------------------------- |
| `/help`               | List local commands.                                      |
| `/capabilities`       | List registered actions.                                  |
| `/search <text>`      | Find commands and aliases using at least two characters.  |
| `/remember <text>`    | Save a global always-on memory.                           |
| `/memories`           | Open memory settings.                                     |
| `/forget <id>`        | Remove a memory.                                          |
| `/files …`            | Query or read through the file actions.                   |
| `/action <id> <JSON>` | Run a registered action.                                  |
| `/new`                | Open a blank conversation. Stored chats stay in the list. |

### Rotate an image

Install Python 3 with Pillow for image rotation. In Verbo, attach a single PNG, JPEG or WebP file (up to 8 MiB and 16 megapixels). Try “Rotate this image 90 degrees clockwise with Alo and show me the result here.” Verbo [passes a temporary copy to Alo](../src/main/alo/rotate-upload.ts) and checks the result before displaying it. The [README illustration](../README.md#when-you-know-the-command) uses simplified filenames and JSON.

To try the CLI directly, open PowerShell in a folder with a spare copy of a single-frame JPEG named `scan.jpg`. With the [Alo CLI](setup.md#install-alo) installed, choose an unused output name.

```powershell
alo media rotate scan.jpg --output turned.jpg --original keep --dry
alo media rotate scan.jpg --output turned.jpg --original keep
```

The first line previews the change. Run the second after checking both paths. Alo defaults to 90° clockwise. Keep `--original keep` to leave the source in place. Without it, Alo can send the original to the Recycle Bin. The optional `my-project` prefix in the illustration resolves paths from a registered project. See [Alo media commands](https://github.com/alotropico/alo#rotate-images-and-videos).

## Model settings and status

Model settings tune thinking, temperature and context size independently for each inference role. The role selector is populated from persisted role configuration, including custom profiles; workflow permissions and agent identity remain enforced by the backend. Existing global values provide migration defaults for older settings files.

The Diagnostics section defaults to 7 days and 500 MB of detailed diagnostic payloads. Credentials are redacted and image payloads omitted; ordinary private messages and note text remain sensitive local data. An explicit switch enables exact recording for 15 minutes. Exact records follow the same retention policy, while standard inspector views and exports remain redacted. Automatic cleanup and **Clear saved diagnostics** preserve conversations, compact execution stories, core turn history, and active runs. The payload limit is independent of the SQLite file's allocated size; deleted space is reusable.

`npm run test:diagnostics` runs the targeted privacy, cleanup, context-accounting, argument-provenance and inspector/export regressions in one command. It is a headless subset; `npm test` remains the complete suite.

Settings → Commands contains module aliases and protected descriptor details. Project preferences select a registered default application and ordered favorites. Application registration explicitly trusts an existing Windows executable, with fixed argument templates and working-directory rules. `projects.open` resolves the project and applications before requesting one grouped approval; launch receipts report successful OS spawning, without asserting that a GUI finished loading.

Alo owns the registered domain commands, including bounded Web search/page reading and permission-gated CLI inspection. Verbo forwards discovery, invocation, settings and approvals through a typed subprocess bridge. Process control remains disabled pending its approval-gated lifecycle implementation.

Settings is a centered workspace, capped at 1200 px, with Model, Memory, Files, Listening, Speech, and Commands tabs. Changes save automatically. Only the active tab and command module render; draft edits and save feedback survive navigation within the current window. No chat appears active while Settings is open. The arrow beside its title returns to the previously selected chat.

| Setting        | Default             | Behavior                                                                                  |
| -------------- | ------------------- | ----------------------------------------------------------------------------------------- |
| Model          | `qwen3.5:4b-q4_K_M` | Installed Ollama tags only. The control lists models that are already present.            |
| Thinking mode  | Role-specific       | Conversation initially follows the saved preference; other built-in roles default to Off. |
| Temperature    | Role-specific       | Independent sliders from `0` to `2` in steps of `0.1`.                                    |
| Context window | `8192`              | Presets from `2048` to `131072`. Larger windows need more memory.                         |
| Keep alive     | `5m`                | Sent to Ollama as `keep_alive`. The form keeps the stored value.                          |

The header has one Ollama and model control, then a Voice control, to the left of Settings. Each popover separates daemon state from model load, and speech-service readiness from the microphone session. Stop asks for confirmation and names the service. Quitting the app stops only processes this launch started. A reused Ollama or voice service stays up. A confirmed Stop also pauses new sends until you start that service again in this session.

## Optional Grok recovery

**Settings → Model → Use Grok if Ollama fails** is off by default. Enabling it authorizes automatic text transfer to Grok. The current role's prompt may contain private conversation history, notes, source code and tool results. Keep this off for sensitive work. The size and credential filters are best-effort checks. Verbo excludes turns with new attachments and calls containing images.

Verbo uses the signed-in Grok CLI at `~/.grok/bin/grok` (`grok.exe` on Windows) with Grok 4.7 at low effort. It checks authentication, extension isolation and the subscription before sending text. It skips the request if usage is at least 75%, paid overages are possible or the checks fail. No xAI API key is needed.

Ollama goes first. Eligible calls get a 20-second local window. A timeout, provider failure, unusable reply or another tool proposal after two recoverable tool errors can trigger Grok. For a direct conversational reply, Ollama can explicitly defer a reasoning problem. Missing evidence or user input is a reason to report a limitation or ask a question.

Verbo checks ambiguous offline and clarification routes locally. A conflict requires a quoted part of the request that calls for external state or an action. Other checks cover reminder text, section boundaries, source references and answers without tool evidence. When a check fails, Ollama gets one correction per turn before Grok is considered. The correction runs before dispatch. Grok receives the original role and a short diagnostic. Its proposal must pass the same checks.

Each Grok attempt has up to 50 seconds within the existing role deadline, with at most three attempts per user turn. Each generation counts against the shared inference budget. The next round starts locally again.

Grok can return an answer, decline an incompatible task or propose one function call. Its native tools are disabled. Verbo retains the role, history, command permissions, approval rules and receipts. An approval request, denial or observed change stops further fallback for that turn. A plausible but incorrect local answer or routing decision can still pass validation. Check the model exchanges for `grok-4.7` and `fallbackReason`.

The automated tests use a fake provider by default. Set `VERBO_TEST_GROK_LIVE=1` only when running the Grok service tests with a signed-in subscription to include the live synthetic prompts.

## Visual language and controls

The interface uses a dark, textured canvas with glass-like panels, fine borders, soft shadows, and subtle glows. Mint marks primary actions and readiness, warm accents identify creative prompts, and lilac accents identify challenge prompts and reasoning components. Color supports the controls without crowding the conversation.

The sidebar can fold away, the layout adapts to smaller windows, and surface transitions include reduced-motion handling.

| Shortcut               | Action                                       |
| ---------------------- | -------------------------------------------- |
| `Enter`                | Send a message.                              |
| `Shift + Enter`        | Insert a line break.                         |
| `Ctrl + B` / `Cmd + B` | Toggle the sidebar.                          |
| `Escape`               | Close an open details or confirmation modal. |
