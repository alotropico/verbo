# Windows release runtimes

Local Windows artifacts are unsigned by explicit choice. Build and inspect locally; publication, installer/portable execution and signed installed-update acceptance are separate gates.

## Prepare and build

Use Windows x64 and the dedicated Python environments described in [voice-service](../voice-service/README.md) and [web-service](../web-service/README.md). Install each folder's `requirements-build.txt` into that environment. The freezer is pinned to PyInstaller 6.22.3; the build manifest records the actual Python and package versions. The current candidate uses Python 3.14.6.

```powershell
voice-service\.venv\Scripts\python.exe -m pip install -r voice-service\requirements-build.txt
web-service\.venv\Scripts\python.exe -m pip install -r web-service\requirements-build.txt
npm run services:prepare
npm run services:verify
npm run build:win -- --publish never
```

For an unsigned local build, disable certificate auto-discovery in the build environment (`CSC_IDENTITY_AUTO_DISCOVERY=false`) and remove inherited signing credential selectors from that child process. Do not configure a publisher certificate or disable update signature verification to accommodate unsigned artifacts.

`services:prepare` freezes separate voice and web executables with their Python runtime, native libraries and package metadata. It never fetches speech assets or installs dependencies. It reuses a bundle only when source/recipe/supervisor fingerprints and every packaged file hash match. New output is staged under dated `.tmp/scratch/` folders, checked for local state, and atomically replaces `resources/services`; the preceding bundle is retained in staging. `beforePack` checks the voice and web service bundle. Install [standalone Node.js and global Alo](setup.md#install-alo) separately. The generated bundles are ignored by Git.

Windows packages copy `resources/services` outside ASAR. Supervisors start the matching executable directly with `windowsHide`; users do not need Python, pip, Git or a workspace virtual environment. The development launch still uses its dedicated virtual environments. Services retain loopback-only bindings, bearer authentication and existing ownership checks. Service readiness does not delay the main window.

## Speech assets and writable state

The package includes the speech engine libraries, but Whisper transcription weights, Piper binaries and voice models remain separately supplied. Place the same layout shown in the [voice assets instructions](../voice-service/README.md#assets) under `%LOCALAPPDATA%\Verbo\voice-assets` for a packaged app:

```text
voice-assets/stt/faster-whisper-small/{model.bin,config.json,tokenizer.json,vocabulary.txt}
voice-assets/piper/piper.exe (plus its DLLs and espeak-ng-data)
voice-assets/voices/en_US-ljspeech-medium.onnx
voice-assets/voices/en_US-ljspeech-medium.onnx.json
```

Existing `VERBO_VOICE_STT_DIR`, `VERBO_VOICE_PIPER`, `VERBO_VOICE_VOICES` and `VERBO_VOICE_DEFAULT` overrides remain available. Missing assets produce unavailable STT/TTS capabilities without downloading anything. Health probes do not load Whisper weights. Package-internal assets such as faster-whisper's VAD model remain with their package notices; runtime transcription keeps VAD disabled.

Tokens remain under `%LOCALAPPDATA%\Verbo`. Packaged web configuration and caches default to `%LOCALAPPDATA%\Verbo\web-runtime`; `VERBO_WEB_RUNTIME_DIR` can override this. No mutable service data belongs in the installed resources directory. Ollama and its language models remain separately installed dependencies.

## Background acceptance

```powershell
npm run services:verify -- --assets voice-service/assets --online
```

The acceptance command uses isolated random ports and tokens, an unrelated working directory, and a PATH without Python or Git. It starts hidden processes, checks authentication, missing-asset behavior, pinned search-engine initialization, request validation and unchanged bundle bytes. `--assets` additionally checks real Piper WAV synthesis and local Whisper transcription without playback or microphone access. `--online` requests one public Wikipedia search; its recorded results/failures distinguish local engine startup from actual provider availability. It writes a result and redacted logs to a dated scratch directory and stops only its own child processes.

The service's source tests remain separate (`npm run voice:test`, `node scripts/web-test.mjs`). All JavaScript/TypeScript unit and integration tests use `npm test`; focused filters and worker limits can be appended. Quick verification, diagnostics, builds, package inspection and native UI acceptance serve different purposes.

## Updates

Settings → Updates exposes the running version and update capability. Development, isolated acceptance, portable, unpacked and unsigned builds use the fixed [release downloads](https://github.com/alotropico/verbo/releases) destination. An installed Windows NSIS build must have the intended GitHub provider, a configured signing publisher and signature verification enabled before in-app updates become available.

Eligible builds check after startup and periodically. Checking never downloads automatically. Download and restart/install each require an explicit user action; quitting normally never installs. Download verification rejects checksum errors, missing/blocked signature tooling, catalog signatures and mismatched publishers. Restart first flushes settings, blocks active chats, closes new turn admission and awaits owned process/service shutdown. Ordinary unsent composer text must be saved by the user before restart.

The updater uses electron-updater 6.8.12 with the existing electron-builder 26 line. Its supported Windows verifier callback is fail-closed. Real signed release download/install/rollback acceptance remains outstanding while local artifacts are unsigned and no release has been published. See [electron-builder 26 update documentation](https://www.electron.build/v26/docs/features/auto-update/).

## Distribution gate

Keep collected license/metadata files and `RUNTIME-NOTICES.txt` with each helper. PyInstaller's bootloader exception, Python and all dependency notices must be reviewed for the actual artifact. The web helper includes the pinned SearXNG source under AGPL-3.0-or-later; a public distribution needs the corresponding source and notices for that exact revision and any modifications. Review native library and package-internal asset notices as well. External Piper/espeak/voice/Whisper assets have the separate provenance and license boundaries documented in the voice README. This local implementation and acceptance do not close that public distribution gate.

Still required before a release claim: installer and portable launcher execution in a suitable disposable environment, persistence/uninstall and native UX checks, the chosen distribution's source/notices review, and separate publication authorization. A signed update channel additionally needs a real configured signing identity and installed-update acceptance.
