# Setting up Verbo on Windows

[Back to Verbo](../README.md) · [Using Verbo](using-verbo.md) · [Development](development.md)

Start with standalone Node.js 24 or newer, pnpm and Ollama. Use a model and context window that fit in your RAM or VRAM. The first install downloads packages and model weights. Voice is optional.

## Install Alo

Verbo uses a global installation of [Alo](https://github.com/alotropico/alo) with bridge v2, entity support and client API v1. If you already have one, go straight to [the runtime check](#run-verbo). The app and installer both use the separate installation.

For a first install from source, open PowerShell in the directory containing the Verbo checkout. Clone Alo beside it, build the CLI and link that checkout into npm’s global directory.

```powershell
git clone https://github.com/alotropico/alo.git
cd alo
npm ci
npm run build
npm link
cd ../verbo
```

If you already have an Alo checkout, start at `cd alo`. Keep the linked directory in place. Rebuild Alo after changing its source. Development type checks and tests that import Alo source directly also expect this sibling directory and its installed dependencies.

## Run Verbo

**Existing profiles** with database schema 23 need a verified backup and [one-time migration](alo-extraction.md) before launch. Verbo refuses to open them as schema 24. A fresh profile needs no migration.

From the Verbo root, with Ollama running for the model download, run the following.

```powershell
pnpm install
pnpm alo:verify
ollama pull qwen3.5:4b-q4_K_M
pnpm start
```

The [runtime check](../scripts/global-runtime-check.mjs) uses a disposable profile. The [launcher](../scripts/start.mjs) opens Electron, which starts or reuses Ollama. On subsequent runs use `pnpm start` alone. The renderer runs on port `5273`. Only the Electron window has the preload bridge for chat, history, files and voice.

| Symptom                                     | What to check                                                                                                                                                                                                               |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The Alo check fails                         | Check `node --version` and `npm prefix -g`. Verbo looks for `node.exe` in `%ProgramFiles%\nodejs` or the npm prefix and for `node_modules\alo\dist\cli\main.js` in that prefix. See [runtime discovery](alo-extraction.md). |
| Ollama is unavailable                       | Check the header control. Make sure Ollama is on `PATH` or serving at `http://127.0.0.1:11434`.                                                                                                                             |
| The model is missing                        | Run `ollama list` and compare the installed tag with **Settings → Model**.                                                                                                                                                  |
| You see a page without working app controls | Switch to the Electron window.                                                                                                                                                                                              |

## Choose a model

Run `ollama pull <model-tag>` with the tag you want, then select the installed model in **Settings → Model**. If you already have a suitable model, you can skip pulling the default above. The app saves your selection. See [model controls and diagnostics](using-verbo.md#model-settings-and-status).

## Add voice

Follow the [Python environment instructions](../voice-service/README.md#install) and [asset layout](../voice-service/README.md#assets) for faster-whisper, Piper and a voice. The service does not download its own models. Packaged builds use a [separate asset directory](release-runtime.md).

Click the microphone to start listening, or use **Voice → Start** in the header to start the service first. From the project root, `pnpm voice:start` also starts it or leaves a compatible process running. Missing assets appear in the service health response. You can keep typing while you fix them.

## Local data

Verbo stores app data in Electron’s `app.getPath('userData')` directory.

| Path                               | Contents                                                                              |
| ---------------------------------- | ------------------------------------------------------------------------------------- |
| `verbo.sqlite`                     | Conversations, branches, workflows, upload metadata, turn queue and voice drafts      |
| `settings.json`                    | Model and generation settings                                                         |
| `attachments/`                     | Managed copies of uploads                                                             |
| `%APPDATA%\alo\alo.sqlite`         | Separate Alo profile with permissions, memory, projects, receipts and operation plans |
| `%LOCALAPPDATA%\Verbo\voice-token` | Token for the local speech service                                                    |

Ollama and speech run locally. Web requests and [optional Grok recovery](using-verbo.md#optional-grok-recovery) can send data outside your machine. Treat saved chats, uploads and [diagnostic records](using-verbo.md#model-settings-and-status) as private.
