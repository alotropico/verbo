# Developing Verbo

[Back to Verbo](../README.md) · [Setup](setup.md) · [Stack](#stack) · [Source layout](#project-layout) · [Build and test](#development-and-builds)

## Opening a terminal

Compare the [watchlist question](../README.md#whats-next-on-my-watchlist) with an explicit request to open a known project. In a chat, the following example assumes a registered project called `my-project` and a registered application called `terminal`.

```text
/action projects.open {"project":"my-project","applications":["terminal"]}
```

![The direct command goes from the input through the controller, bridge, permissions, Projects and Software. The model, role selection and speech are idle.](images/terminal.webp)

Verbo parses the slash command locally. Alo resolves the project and application, checks the launch and prepares the operation for review. A successful receipt records the process launch. The application may still be loading.

Follow the [command parser](../src/shared/local-commands.ts), [Alo client](../src/main/alo/client.ts) and [turn lifecycle](turn-runtime.md). The diagram is a static view of the [interactive examples](https://alotropico.com/writings/where-should-intelligence-reside#a-small-model-standing-in-the-shoulders-of-giants).

## How a turn moves

Typed text and speech meet in one queue. The main process owns the turn, the tools, and the voice token. The renderer never calls Ollama or the voice service directly. Green boxes are speech. Stone boxes are text, the queue, and Ollama.

![How a turn moves. Typed text and speech meet in one queue, then one Ollama turn. A voice session speaks the reply and pauses the microphone.](system-flow.svg)

| Piece                        | Where it lives                      | Role                                                                                                       |
| ---------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Microphone and capture clock | Renderer                            | Records speech, watches level, and marks a quiet end.                                                      |
| Voice draft                  | SQLite, one row per conversation    | Holds text until it can send. Stop listening leaves this text in place.                                    |
| Main voice client            | Electron main                       | Uploads audio and reply text. Holds the bearer token. Cancels recognition and synthesis on separate lanes. |
| STT                          | Voice service, faster-whisper small | Returns English or Spanish text.                                                                           |
| TTS                          | Voice service, Piper                | Returns wav for the installed voice, by default `en_US-ljspeech-medium`.                                   |
| Speaker                      | Renderer                            | Plays the wav. Capture stays paused until playback ends.                                                   |
| Queue and turn               | Electron main                       | One Ollama turn at a time. Speech and typing share this line.                                              |
| Stop voice                   | Composer square while listening     | Releases the microphone. A turn already with Ollama, its spoken reply, and the queue continue.             |

The voice service binds to `127.0.0.1:8765` only. Callers send `Authorization: Bearer <token>` and no `Origin` header. Setup and the HTTP API are documented in [voice-service/README.md](../voice-service/README.md).

## Stack

| Layer                     | Technology                                       | Role                                                                              |
| ------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------- |
| Desktop                   | Electron 39                                      | Window lifecycle, isolated preload bridge, and main-process services.             |
| UI                        | React 19 and TypeScript 5                        | Application shell and typed components.                                           |
| Chat                      | assistant-ui                                     | Thread state, streaming runtime, message actions, branches, and history adapters. |
| Components and forms      | Mantine 9                                        | Layout, controls, dialogs, tooltips, and uncontrolled forms.                      |
| Styling                   | CSS modules and PostCSS                          | Component styles and shared semantic tokens.                                      |
| Icons                     | Lucide React                                     | Interface icons alongside Verbo's SVG mark.                                       |
| Markdown                  | `@assistant-ui/react-markdown` and `remark-gfm`  | Message rendering and GitHub-flavored Markdown.                                   |
| Inference                 | Ollama HTTP API                                  | Local chat streaming, tool rounds, title generation, and model status.            |
| Speech                    | FastAPI, faster-whisper, and Piper               | Local transcription and wav synthesis on `127.0.0.1`.                             |
| Persistence               | SQLite via `node:sqlite`                         | Separate app and command databases, owned by Verbo and Alo.                       |
| Validation                | Zod                                              | Settings, action, and IPC payload schemas.                                        |
| Development and packaging | electron-vite, Vite, and electron-builder        | Development builds, renderer updates, and packaging scripts.                      |
| Verification              | Vitest, pytest, TypeScript, ESLint, and Prettier | App tests, voice-service tests, type checks, linting, and formatting.             |

Dependency versions and scripts are defined in [package.json](../package.json), with resolved versions in [pnpm-lock.yaml](../pnpm-lock.yaml). Speech pins and licenses are in [voice-service/README.md](../voice-service/README.md).

## Architecture and patterns

### Process boundaries

```text
React renderer
  → typed preload APIs
  → Electron main-process IPC handlers
  → Ollama / local services / Verbo SQLite / settings.json
  → Alo bridge → registered commands / Alo SQLite
```

The renderer handles presentation, assistant-ui state, microphone capture, and reply playback. The main process owns app persistence, turn scheduling, approval presentation and requests to Ollama and local services. It delegates domain operations to Alo. The sandboxed preload exposes a narrow API through `contextBridge`. Main-process handlers verify the sender and frame. Request payloads are validated with Zod.

The window enables context isolation and sandboxing, disables renderer Node integration, and applies a Content Security Policy. Microphone permission is audio-only on the main window.

### Streaming and runtime adapters

[VerboRuntimeProvider](../src/renderer/src/runtime/VerboRuntimeProvider.tsx) combines assistant-ui's `useLocalRuntime` with `useRemoteThreadListRuntime`. The thread-list adapter uses local SQLite storage through IPC.

The [chat model adapter](../src/renderer/src/runtime/chat-model-adapter.ts) serializes the conversation and turns MessagePort events into an async generator consumed by assistant-ui. Tool calls, receipts, and text snapshots are projected from main. Detaching an observer leaves the main process running. **Stop generating** requests cancellation through the [controller](../src/main/runtime/controller.ts).

The [thread-list adapter](../src/renderer/src/runtime/thread-list-adapter.tsx) supplies thread operations, generated titles, and per-thread history adapters. Message payloads are stored as JSON with parent references. Separate rows hold queued messages and voice drafts.

### Shared contracts and services

Command definitions, schemas, handlers, preparation and domain persistence live in Alo. Verbo’s `src/main/alo` contains the trusted subprocess client, caller/policy construction and workflow correlation. App-side command interfaces are thin adapters; Alo implements the four model-facing operations and enforces command/file permissions and exact operation confirmation.

Add commands in the [Alo repository](https://github.com/alotropico/alo). Define each command’s canonical ID, strict argument schema and valid example in its module's command array. Declare aliases, requirements, effect, output, messages and attachment policy there. Bind its fixed handler/process ID in the corresponding backend bindings factory and compose the bindings in `catalog.ts`. Mutation handlers retain native preflight/confirmation, or declare a trusted preparation binding for the existing operation service. Composite children reference registered IDs and typed input/receipt bindings. Add behavior tests and preserve existing discovery contracts; never accept model-selected executables, imports or scripts.

[src/shared](../src/shared) contains IPC channel names, action and voice contracts, queue and file schemas, and command parsers. The preload and main process share those contracts.

[src/main](../src/main) separates the turn loop, Ollama gate, context builder, capability registry, file policy, mutation plans, and the voice client. Database initialization and schema migration live in [src/main/db](../src/main/db).

### One semantic theme

[globals.css](../src/renderer/src/assets/globals.css) is the source of truth for semantic colors, radii, surfaces, shadows, glows, and shared motion durations. [theme/mantine.ts](../src/renderer/src/theme/mantine.ts) maps these tokens into Mantine's CSS variables and component styles. The [ThemeProvider](../src/renderer/src/theme/ThemeProvider.tsx) currently forces the dark scheme.

Renderer components use adjacent CSS modules and the shared `cx` helper for class composition. Styles consume semantic tokens and Mantine's spacing scale; shared Mantine changes go through the existing theme. Keep one palette and do not introduce Tailwind. [UI styling](ui-styling.md) documents ownership, declaration conventions, motion, and layering.

Settings views use a shared session store so inactive views can unmount without losing drafts or pending saves. Mantine forms use uncontrolled mode, `form.key(...)`, and `getInputProps(...)` where applicable. Main-process handlers validate changes before persistence. Closing a modal retains its content until the exit transition ends, avoiding a layout jump during dismissal.

### Project layout

```text
scripts/start.mjs                         Development launcher for Electron
scripts/voice-start.mjs                   Voice service launcher
voice-service/                            Local STT and TTS API
src/main/                                 Electron lifecycle, IPC, turns, files, and SQLite
src/preload/                              Isolated renderer API bridge
src/shared/                               IPC contracts, schemas, and shared helpers
src/renderer/src/
  assets/globals.css                      Semantic design tokens
  components/                             App controls, settings, and assistant-ui elements
  runtime/                                Chat, thread-list, queue, and voice capture
  theme/                                  Mantine theme and provider
  App.tsx                                 Desktop shell
```

## Development and builds

Follow [setup](setup.md) first. Tests that import Alo source also require the sibling `../alo` checkout with its dependencies installed. See [Windows release runtimes](release-runtime.md) for the two service environments needed for packaging.

| Command             | Purpose                                                                                      |
| ------------------- | -------------------------------------------------------------------------------------------- |
| `pnpm start`        | Launch Electron. The app starts or reuses Ollama. Voice starts on demand.                    |
| `pnpm dev`          | Run electron-vite directly.                                                                  |
| `pnpm alo:verify`   | Check standalone Node and the global Alo CLI against a disposable profile.                   |
| `pnpm voice:start`  | Start the voice service, or leave a compatible one running.                                  |
| `pnpm voice:test`   | Run the voice-service pytest suite.                                                          |
| `pnpm typecheck`    | Check the main/preload and renderer TypeScript projects.                                     |
| `pnpm test`         | Run Vitest tests serially with an isolated physical temp directory.                          |
| `pnpm verify:quick` | Check runtime prerequisites and selected deterministic integrations; save a local scorecard. |
| `pnpm lint`         | Run repository-wide ESLint.                                                                  |
| `pnpm format`       | Format the repository with Prettier. This writes files.                                      |
| `pnpm build`        | Type-check and produce application bundles in `out/`.                                        |
| `pnpm build:unpack` | Build and create an unpacked application.                                                    |
| `pnpm build:win`    | Build and package for Windows.                                                               |
| `pnpm build:linux`  | Build and package for Linux.                                                                 |

Vitest covers the app contracts: history, queue, files, voice policy, and the Ollama wire. Pytest covers the voice service. UI behavior still needs a pass in the Electron window, because a browser tab has no preload bridge.

`pnpm test -- <test-file>` forwards filters and Vitest options. The test launcher gives the parent and child processes one physical temporary root and removes it after Vitest exits. The default single worker bounds contention between real Alo/service subprocesses without increasing their timeouts.

`pnpm verify:quick` requires standalone Node 24 or newer, native atomic rename and junction support, and the global Alo installation. It runs file creation/approval, owner settings, folder import, bridge, autosave and state-contract checks with live model tests disabled. JSON and Markdown scorecards under `.tmp/records/` retain source hashes, commits, commands, counts and evidence paths. A missing prerequisite, failed test, missing report or source change during the run exits unsuccessfully. This subset does not establish full release acceptance.

Packaging output goes to `dist/`. Windows is the current release target; macOS packaging is disabled and Linux packaging remains unverified. Publisher metadata uses `alotropico`, and [electron-builder.yml](../electron-builder.yml) configures release artifacts for [GitHub Releases](https://github.com/alotropico/verbo/releases). Use `pnpm build:win -- --publish never` for a local packaging check without publishing. See [update eligibility](release-runtime.md#updates) for signing and installation requirements. Packaged apps require Node.js 24+, [global Alo](alo-extraction.md), Ollama and an installed model. Speech also needs its runtime and assets. A local package build does not establish installer, signing, update or speech acceptance.
