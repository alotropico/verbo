# Verbo project handoff

Updated: **2026-11-02**. This is a practical save-point handoff for the integrated runtime, retrieval, execution-story and diagnostic changes. It is a snapshot, not release certification. Read `AGENTS.md` and relevant local guidance before making changes.

## Product and user expectations

Verbo is a local AI desktop chat application. Its tagline is **“Think out loud.”** It supports persistent conversations, message branches, queued follow-ups, local commands, file attachments, approvals, memory, and optional voice input/output.

Inference uses Ollama. Speech uses a separate local service. The interface uses Electron, React, TypeScript, Mantine, and assistant-ui. Application data stays in local storage; domain command data belongs to the separate Alo application.

Important expectations established during recent work:

- A question about “my vault” means the configured Obsidian vault. Search its contents for the requested subject, such as restaurants. Select a named vault or the sole configured vault; clarify when several vaults remain ambiguous.
- Unqualified command discovery searches available operations. Explicit local/code/web retrieval through `capabilities.search` uses the ordinary owner command pipeline and scoped permissions. Saved information requires an actual content lookup.
- Replies should be natural prose with useful formatting. Short sentences, paragraphs, lists, headings, emphasis, quotations, inline code, and occasional symbols are available choices. Do not replace a readable answer with internal JSON or a diagnostic report.
- Attachments should represent relevant results, not every file enumerated during discovery or scanning.
- Sending during a response must retain the follow-up and eventually show its response in order. Seeing a queue row disappear must not mean losing the message.
- Keep the composer available while work or approval is pending. Show failures and recovery controls clearly.

## Start here

| Reference                                   | Purpose                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------- |
| [README](../README.md)                      | Setup, product behavior, commands, and project layout                     |
| [Turn runtime](turn-runtime.md)             | Execution ownership, persistence, recovery, workflows, and authority      |
| [Alo extraction](alo-extraction.md)         | Domain ownership, bundled runtime, profile split, and migration history   |
| [UI styling](ui-styling.md)                 | Tokens, Mantine, CSS modules, settings lifecycle, and visual verification |
| [Voice service](../voice-service/README.md) | Speech assets, Python environment, and local API                          |
| [AGENTS.md](../AGENTS.md)                   | Repository rules and skill usage                                          |

Some documentation describes earlier stages of the architecture. In particular, distinguish old in-process domain implementations from the current Alo bridge, and distinguish attaching a renderer observer from cancelling main-process execution. Check the current source and behavioral tests when documentation disagrees.

## Architecture and ownership

```text
React / Mantine / assistant-ui
  -> sandboxed preload API: window.verbo
  -> Electron main IPC and Controller
     -> Ollama inference
     -> persistent app state / workflow and queue state
     -> trusted Alo subprocess bridge -> domain commands and domain storage
     -> local voice service
```

**Electron main owns execution.** The renderer presents state and observes turns; it must not execute a competing turn or persist a competing assistant final. IPC contracts are shared, requests are validated, and sender/frame checks belong in main. Keep renderer Node integration disabled and preserve context isolation and sandboxing.

**Alo owns domain commands.** Its source checkout is the sibling `../alo` repository. Verbo's `src/main/alo/` is the trusted bridge and correlation layer. Command definitions, domain settings, memory, scopes, application/project registrations, receipts, queries, and operation plans belong to Alo. Existing Verbo domain files may still support adapters, compatibility, or tests; their presence does not establish current ownership.

**Verbo owns app state.** Conversations, messages and branches, workflows, queued turns, voice drafts, and upload metadata live in its SQLite database. Upload bytes stay with Verbo's app data. The database is under Electron's `app.getPath('userData')`; do not assume a test profile and a real profile are interchangeable. Alo normally stores its database at `%APPDATA%/alo/alo.sqlite`.

**Voice is optional.** The renderer captures audio and plays replies. Main owns the voice client and bearer token. The service binds to `127.0.0.1:8765` and uses faster-whisper for recognition and Piper for synthesis. Typed chat should remain usable when speech is unavailable.

## Code map

| Area                                   | Main entry points                                                                                                         |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| App startup and services               | `src/main/index.ts`, `src/main/services/`, `scripts/start.mjs`                                                            |
| IPC bridge                             | `src/preload/index.ts`, `src/preload/index.d.ts`, `src/main/ipc/`, `src/shared/`                                          |
| Turn admission, execution, persistence | `src/main/runtime/controller.ts`, `turn-dispatcher.ts`, `request-gate.ts`                                                 |
| Workflow execution                     | `src/main/runtime/workflow-runner.ts`, `src/main/workflows/interpreter.ts`, `src/main/workflows/definitions/`             |
| Agent prompts and preparation          | `src/main/agents/text/`, `src/main/agents/preparation/`, `src/main/agents/profiles.ts`                                    |
| Final outcome and fallback prose       | `src/main/runtime/workflow-outcome.ts`, `src/main/agents/text/presentation.ts`                                            |
| Alo bridge                             | `src/main/alo/client.ts`, `data-client.ts`, `registry.ts`, `settings.ts`                                                  |
| App persistence                        | `src/main/db/`                                                                                                            |
| Chat runtime and history adapters      | `src/renderer/src/runtime/VerboRuntimeProvider.tsx`, `chat-model-adapter.ts`, `thread-list-adapter.tsx`                   |
| Queue rendering and promotion          | `src/renderer/src/components/QueueSidebar.tsx`, `src/renderer/src/runtime/queue-promotion.ts`, `queue-lease.ts`           |
| File attachment actions                | `src/main/ipc/attachment-ipc.ts`, `src/main/files/file-surface.ts`, `src/renderer/src/runtime/attachment-message.ts`      |
| Model exchange diagnostics             | `src/main/runtime/model-exchange.ts`, `diagnostic-storage.ts`, `src/shared/model-exchange.ts` |
| Execution story and inspector          | `src/shared/execution-story.ts`, `src/renderer/src/components/assistant-ui/elements/story-inspector.tsx` |
| Visible test runner                    | `scripts/visual-runner.mjs`, `src/main/runner/`, `src/renderer/src/components/VisualRunner.tsx`                           |
| Theme                                  | `src/renderer/src/assets/globals.css`, `src/renderer/src/theme/`                                                          |

## Turn lifecycle: preserve these properties

1. Main admits the turn through the existing dispatcher and gate. Instructions, settings, and role context are prepared for the invocation.
2. Workflow routing chooses Conversational, Commander, or Obsidian. Read-only vault questions use conversational local lookup; note mutations use the Obsidian workflow.
3. Commander discovers and invokes registered commands. The model-facing tools are `capabilities.list`, `capabilities.search`, `capabilities.describe`, and `actions.invoke`. Registered command IDs are arguments, not additional model tool names.
4. Approvals, action attempts, receipts, workflow state, and resulting resources remain correlated with the owning turn. Model text cannot grant filesystem or executable authority.
5. Main freezes and saves the canonical final response before completing the turn and releasing queued work. Operational presentation uses evaluated evidence; internal identifiers and raw records belong in diagnostics.
6. The renderer observes the result and attaches promoted queued messages without restarting their backend work. Branch selection and queue identity must remain consistent.

The versioned workflow runner is enabled by default; `VERBO_WORKFLOW_V1=0` selects the compatibility worker. Preserve both paths when changing shared behavior.

A final-save failure holds the queue and offers **Retry saving response**. Retry only the saved result; never rerun inference or repeat effects. Reloading or leaving a chat must not replay commands. Operational regeneration should use retained evidence instead of repeating effects. Interrupted effects require reconciliation rather than automatic replay.

Command/file permissions, explicit preparation, and exact approvals remain backend authority. Vault writes cannot fall back to generic native writes to bypass the qualified Obsidian integration. Support and qualification are installation-specific; check current Alo implementation and local qualification instead of assuming every Obsidian edit/delete operation is available.

## Recent work carried in this checkout

This checkpoint includes the following implementation areas. The automated checks described here do not establish packaged or visual release acceptance.

### Vault lookup and repeated discovery

Routing and Commander guidance now distinguish command discovery from searching saved content. A vault question retains its vault target and should invoke an appropriate read/search operation. See `src/main/agents/text/decision.ts`, `commander.ts`, and the conversational workflow. The runtime also retains bounds against consecutive equivalent tool requests; do not remove those bounds to mask bad routing.

### Excess attachments and Windows Explorer actions

Recent work filtered lookup resources so broad scan inventories do not become the response's attachment set. Part of this work belongs to sibling Alo; inspect that checkout when changing query/resource behavior and rebuild the prepared bundle after owner changes.

`src/main/files/file-surface.ts` normalizes verified final Windows paths for Open and Reveal via `displayFinalPath`. Keep containment/access checks before shell operations. Recheck current existence and permission; an old receipt does not guarantee that a file still exists or remains accessible.

### Readable responses and fallback behavior

`src/main/agents/text/response-style.ts` provides optional formatting guidance while preserving required output contracts. If an internal response must be JSON, readable prose belongs in its designated response field.

`src/main/runtime/workflow-outcome.ts` excludes search excerpt records from fallback prose. A failed lookup should explain the interruption in natural language instead of dumping findings JSON. Formatting should improve the answer, not expose the underlying record format.

### Queue handoff race

The previous renderer handoff used a single pending slot and drained on `thread.runEnd`. That event could arrive before the assistant-ui snapshot became idle, leaving a queued message undisplayed. A state-only approach also exposed early-idle transitions that overlapped follow-ups and overwrote their queue leases.

The current `subscribeQueuePromotions` helper retains a FIFO, ignores duplicate promotions, preserves attachments, and waits for **both run completion and an idle client snapshot**. It reserves the next lease until its run ends. `QueueLifecycleProvider` connects this helper to actual runtime state and lifecycle events.

Verification from that implementation session:

- 28 focused tests passed across renderer queue promotion, main Controller, and turn dispatcher.
- A hidden Electron fixture with the actual React/assistant-ui provider showed the initial turn and two queued follow-ups, all with their replies in order. Duplicate promotion was ignored; leases and attachments matched the intended follow-up.
- TypeScript checks, scoped ESLint, whitespace checks, and the Electron production bundle passed.
- Detailed handoff evidence is recorded locally in `.tmp/records/2026-10-31-queued-message-handoff.md`; the fixture is under `.tmp/scratch/2026-10-31-queue-handoff/`. These ignored artifacts may not exist in a fresh clone.

This evidence applies to that change. It does not establish that every current uncommitted change or a full packaged release passes.

### Execution story, role settings and diagnostics

The execution-story UI replaces the previous trace view with one stage rail and inspector. Recorded guard links use exact tool-call identities; command inspection distinguishes submitted arguments from owner-admitted arguments. Missing or expired evidence stays explicitly unavailable.

Inference profiles are persisted configuration entries with independent thinking, temperature and context size. Built-in agent identity and tool authority remain backend contracts. The role selector includes configured profiles; custom role creation and workflow editing have no UI in this checkpoint.

Diagnostics default to redacted credentials and omitted images, with 7-day / 500-MB payload retention. Settings supports a main-owned 15-minute exact-capture lease and manual cleanup. Standard inspection and copy/export remain redacted even for exact at-rest records. Cleanup preserves conversations, compact stories, core history and active runs. Ordinary private message/note text remains sensitive local diagnostic data. SQLite file allocation can exceed the payload limit; freed pages are reusable.

## Development commands

Use the existing pnpm lockfile and documented install workflow. Standalone **Node.js 24+ on Windows** is required by current Alo preparation. The sibling Alo checkout needs its dependencies installed.

```powershell
pnpm install
pnpm alo:prepare
ollama pull qwen3.5:4b-q4_K_M
pnpm start
```

`start` runs the service-aware development launcher. Ollama is started or reused; voice starts on demand. The renderer development port is `5273`. Use Electron for application testing because an ordinary browser tab lacks `window.verbo`.

| Command                                                      | Purpose                                                                           |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| `npm run start`                                              | Run the development launcher using installed dependencies                         |
| `npm run dev`                                                | Run electron-vite directly                                                        |
| `npm run typecheck`                                          | Check main/preload and renderer TypeScript projects                               |
| `npm run test:diagnostics`                                   | One-command targeted privacy, cleanup, context, provenance and inspector/export gate |
| `npm run lint`                                               | Repository-wide ESLint                                                            |
| `npm run test -- <file> --pool=threads`                      | Focused Vitest run with the test launcher's isolated temp root                    |
| `npm run verify:quick`                                       | Deterministic integration subset with prerequisite checks and retained scorecards |
| `npm run alo:prepare`                                        | Build sibling Alo and publish its standalone bundled runtime                      |
| `npm run build`                                              | Prepare Alo, type-check, and build Verbo                                          |
| `node node_modules/electron-vite/bin/electron-vite.js build` | Bundle Verbo only; does not prepare Alo or run TypeScript checks                  |
| `npm run build:win`                                          | Full build and Windows packaging                                                  |
| `npm run runner:visual`                                      | Launch the visible runner using an existing build and prepared Alo bundle         |
| `npm run voice:start` / `npm run voice:test`                 | Launch speech / run its tests                                                     |

In the recent sandboxed session, invoking pnpm triggered unavailable Corepack network access; `npm run` could execute the existing scripts. Vitest fork workers also hung there, while `--pool=threads` worked for focused tests. These are environment observations, not instructions to replace the package manager or change the default worker policy.

`verify:quick` checks native atomic rename/junction support, the built sibling owner, and prepared-bundle agreement. It records evidence under `.tmp/records/`. Missing prerequisites mean blocked verification, not a passing check. It disables live-model gates and is not full release acceptance.

The visible runner creates an isolated world under `.tmp/scratch/`, including app data, Alo profile, fixtures, and evidence. It copies model settings from the local settings file but does not copy personal conversations, scopes, or memories. It needs an existing build, matching prepared Alo bundle, and readable source settings.

## UI and implementation conventions

- Keep one semantic palette. Tokens live in `assets/globals.css`; Mantine consumes them through `theme/mantine.ts`. Use adjacent CSS modules and `cx` from `@/lib/cx`. Do not add Tailwind.
- Read relevant skills and `.agents/local/<skill-name>.md` before applying them. Follow repository Mantine form, combobox, and custom-component conventions when those APIs are involved.
- Preserve assistant-ui marker classes, slots, runtime lifecycle semantics, message IDs, and branch relationships.
- Settings drafts and autosave state live outside individual tab views. Inactive views may unmount without losing edits. Keep modal payloads through their exit transition.
- Test interaction changes in Electron with disposable data. Types and mocks alone cannot prove queue handoff, preload behavior, scrolling, focus, or modal transitions.
- Keep prose, status notices, approvals, diagnostic traces, and attachments in their existing presentation roles. Do not expose implementation detail merely because it is available.

## Working-tree and data precautions

The save point spans runtime, agents, Alo adapters, diagnostics, runner tooling, tests, and UI in both repositories. Inspect current status and scoped changes before editing; later work may have diverged from this snapshot.

The Alo extraction document records schema 24 and a completed partition of a real v23 profile. Treat that as migration history, not permission to repeat migration. Older or foreign profiles fail closed. Preserve backups, manifests, profile boundaries, and pending-operation evidence. Never use a personal profile as a disposable test fixture.

`VERBO_ALO_NODE`, `VERBO_ALO_ENTRY`, and `VERBO_ALO_PROFILE` are an all-or-nothing set of absolute-path overrides for isolated development/testing. Normal runtime uses the prepared Node/Alo pair under `resources/alo`. After owner changes, rebuilding Verbo alone does not refresh that pair.

The catalog includes `web.search`, `web.next`, and `web.read`. Availability still depends on registration, workflow grants, settings and service readiness. `projects.cli` supports restricted inspection; its process-control tier deliberately refuses execution until a persistent, approval-gated owner is implemented.

## Save-point verification (2026-11-02)

The diagnostic gate passed 143 tests with one opt-in test skipped. Main/preload and renderer TypeScript checks passed, and the production bundle built successfully. The prepared Alo runtime was refreshed from commit `85cc451`.

Quick verification was blocked by sandbox filesystem permissions. A host retry cleared preflight but stalled without test results and was stopped; it is not a passing check. Alo's earlier process gate passed 28 tests, while its full domain baseline remains unresolved after native fixture failures. Full Verbo regression and visual acceptance remain pending.

## Suggested continuation

### Continuation checkpoint (2026-11-02)

The full deterministic suite was run serially with `npm test -- --pool=threads --maxWorkers=1 --reporter=verbose`. The initial run completed with **832 passed, 2 failed, 30 skipped**. It exposed a mismatch between Alo's exported search-tool metadata and Verbo's retrieval declaration, plus an ambiguous vault selection accepted solely from a model hint.

Alo's `src/contracts/model-tools.ts` now describes the retrieval fields its engine supports. At this checkpoint its source was based on commit `85cc451` with that uncommitted change; `npm run alo:prepare` rebuilt the owner and refreshed the prepared runtime successfully. The exact bridge declaration assertion was preserved and passed in the focused rerun.

The vault binding change removes the model-only hint shortcut for Obsidian workflows and adds alias/ID tests through folder binding. **At this checkpoint the repair was incomplete:** the full run exposed a conflicting contract that preserves a selected vault for “Save the prepared note there.” The later vault-context checkpoint below records the focused repair.

Actual isolated Electron testing also found and repaired two runner issues: async submission captured the pre-switch assistant-ui client, and receipt display was denied by the runner IPC allowlist. Submission now reacquires the current client and checks the selected empty conversation after the asynchronous readiness check. Receipt reads validate the strict request, trusted main frame and runner-owned thread, and use the async Alo bridge. Seven focused runner tests passed.

The final visible platform scenario passed with a saved completed workflow, six model calls and one verified receipt; the saved reply displayed without the earlier operation-details loading error. The disposable app was closed. This is a narrow interaction check, not comprehensive visual acceptance. Its model reply incorrectly described Win32 as “32-bit” alongside x64; the platform gate does not validate architecture wording.

Final TypeScript checks and production bundling passed. Repository lint completed with **0 errors / 4,040 warnings**. The final full suite completed with **837 passed, 2 failed, 30 skipped** across 156 files (147 passed, 2 failed, 7 skipped):

- `src/main/runtime/stage-d-contracts.test.ts`: selected-vault continuation conflicts with the new ambiguity guard.
- `src/main/runtime/fault-injection.test.ts`: expired/restarted-service web cursor case exceeded its 5-second timeout; it passed in the initial full run, and has not been retried after this failure.

Work stopped on the user's close request. Changes were uncommitted in both repositories at that checkpoint. Local evidence: `.tmp/scratch/2026-11-02-acceptance-regression.{log,json}`, `.tmp/scratch/2026-11-02-acceptance-final.{log,json}`, and `.tmp/records/2026-11-02-electron-platform-acceptance.md`. Full acceptance remains pending; the later checkpoint records the routing repair, while the web-cursor timeout still needs investigation.

### Vault context, apps repair and lightweight interactions (2026-11-02)

The selected-vault conflict is resolved under focused verification. `routeGlobalRequest` receives a vault ID only from a previously resolved workflow target on the current message branch. For Obsidian requests, “there,” “that vault,” “this vault,” and “the same vault” can use that retained selection; an explicit current vault name takes precedence. A newly supplied model hint remains insufficient for choosing among unnamed vaults. The Stage D contract now supplies the retained selection explicitly. Controller tests cover a resolved target on the current branch, a target on another branch, and an unresolved hint.

Alo's human CLI now makes `alo apps` / `alo apps list` a table of registered apps, aliases, executable paths and availability. `apps installed` retains paginated system inventory; `apps find <name>` uses the correct owner argument, and `apps discover` uses the owner discovery function. CSV/Markdown/JSON listings are supported.

`alo apps repair` prompts for each missing registered executable. A valid replacement preserves the registration ID and launch settings. Explicit blank input or `skip` removes the registration and clears project defaults/favorites/import references in the same transaction. EOF, Ctrl+C or `cancel` stop without removing unanswered entries; `--yes` never supplies an answer. Invalid paths are re-prompted, concurrent registration changes/restored paths are preserved, and `--dry` lists missing paths without writes. No personal app registrations were repaired or removed during development. See sibling Alo's README for usage.

Fresh bounded validation passed: **40 Verbo tests** (37 across routing/queue/settings and 3 controller branch-context cases) and **37 Alo CLI tests**, both Verbo TypeScript projects, scoped ESLint with zero errors, owner build/preparation, and the Verbo production bundle. The prepared Alo runtime was refreshed. Full Verbo regression and the prior web-cursor timeout were deliberately not rerun in this lighter pass.

A disposable, network-disabled Electron fixture using the actual queue provider and Settings page passed: FIFO follow-ups, duplicate suppression, foreign-thread event filtering, attachment/lease preservation, draft and save-error retention across tab unmount, one successful retry, leaving/returning to Settings, and tab arrow-key focus. Screenshots were inspected at 1200 and 640 px; the narrow Settings page had no horizontal overflow. This used DOM-driven renderer interactions and stubbed backend calls, not native keyboard input or full preload/recovery acceptance. Chat switching/reload, cancellation/restart recovery, inspector interaction and broader live-model behavior remain open.

Evidence: `.tmp/records/2026-11-02-vault-and-apps-repair.md`, `.tmp/scratch/2026-11-02-light-interactions/result.json`, its wide/narrow screenshots, and the `2026-11-02-vault-*` / `2026-11-02-alo-apps-tests.log` logs. Concurrent Alo runtime-stop changes appeared during the pass and were preserved; they are outside this task's implementation and validation claims.

### Commit checkpoint (2026-11-02)

Alo's app inventory/repair and search metadata changes are committed as `3c791af` (`Add registered app inventory and missing-executable repair`). The Verbo commit containing this note records branch-scoped vault context, visible-runner submission/receipt repairs, tests and this handoff. Unrelated Alo runtime-stop changes remain outside these commits. No push or release acceptance was requested.

The highest remaining acceptance gap is a green final regression after investigating the web-cursor timeout. Focused routing tests and the limited Electron checks passed; broader real-preload/backend lifecycle and vault interactions, independent review, response-quality semantics, discovery readiness distinctions and remaining telemetry presentation are still pending. Packaging and process control remain separate scope.

### Next checks

1. Inspect both Verbo and sibling Alo status and identify the exact task's files. Read current tests before changing ownership or lifecycle behavior.
2. Establish which source, prepared bundle, app profile, and executable the test actually uses. Stale bundles or another Electron process can make correct source changes appear ineffective.
3. Run focused deterministic tests, relevant type/lint checks, and an Electron interaction check for user-visible behavior. Use live model tests separately when routing or response quality is the concern.
4. For queue regressions, cover multiple queued sends, attachments, duplicate events, switching chats, reload, cancellation, branch edits, final-save failure, and restart recovery as appropriate to the change.
5. For vault lookups, verify actual content search, relevant resource selection, natural synthesis, failure fallback, and Open/Reveal using disposable files and configured scopes.
6. Before distribution, inspect packaging metadata and required platform resources in `electron-builder.yml` and `build/`. The README records template metadata and a missing macOS entitlement file; this handoff does not certify release readiness.

At that checkpoint, final regression, independent review, visual/interaction acceptance, broader answer semantics, discovery distinctions and remaining telemetry were still open. The continuation below records the later fixes and verification. Process control remains a separate implementation. Local `.tmp/records/` contains detailed historical evidence and original failures; those ignored files are not required to understand this handoff and may be absent in a fresh clone.

### Acceptance without desktop control (2026-11-02)

The web cursor regression now exercises restart rejection, expiry and a valid issuing-service control in separate isolated tests, preserving the default test deadline and the real registry/owner bridge. The previously unclosed in-memory fixture database is tracked for cleanup. The state-scenario evidence manifest follows the new parameterized title.

Routing now calculates one web-availability snapshot before preparing inference and reuses it for the final routing guard. Captured provider-request tests cover absent, disabled, offline and ready inputs without starting a service or dispatching a search. This fixes the previous mismatch where preparation defaulted to absent but the later guard could calculate a different state. Actual command admission and lazy service readiness still apply at dispatch.

Requested URL/link checks accept plural forms, and command-example checks normalize Windows line endings. These are bounded deliverable checks, not general semantic answer validation.

All-events now includes recorded routing and Responder dispatch/return boundaries, correlated by exact invocation ID. A captured boundary appears once when a conversational invocation supplies both a workflow step and the final reply; missing or unrelated events remain absent. Attempted Responder identity survives a rejected/failed draft and its saved controller fallback.

Welcome generation now records background queue/provider metrics in the existing bounded process-local measurement store, including rewrite requests, cancellation and provider failure. Settings are captured before queueing; provider token counts are retained only when reported. Welcome work has no fabricated thread ID. Title and welcome background measurements remain outside foreground chat context meters and per-turn stories; this pass does not add persistent background diagnostic payloads.

Final verification passed: **863 tests passed, 30 skipped, zero failed**, across 149 passing and 7 skipped files. Both TypeScript projects, scoped ESLint with zero errors, whitespace checks and the production bundle passed. Source identities remained unchanged throughout the final run, and the prepared Alo bundle matched the owner build. No Alo source was changed in this pass; its concurrent CLI changes were preserved. The first full attempt had 844 passes and one stale evidence-link failure introduced by the cursor test split; that link was corrected before this clean final run. Evidence: `.tmp/scratch/2026-11-02-window-free-final.{log,json}`, matching final identity snapshots, `.tmp/records/2026-11-02-window-free-validation.json` and `.tmp/records/2026-11-02-window-free-acceptance.md`.

No desktop windows were controlled or launched for this pass, and no live-model campaign ran. The code review here is self-review, not independent review. Broader real-preload/native desktop interaction, live response semantics (including the known Win32/x64 wording), independent review and packaged release acceptance remain open. The deterministic availability/projection checks do not certify every model's phrasing or a full visual acceptance pass.

### Hidden production Electron lifecycle acceptance (2026-11-02)

A separate hidden Electron instance now verifies the built production renderer, preload, IPC handlers, controller, SQLite and Alo bridge together. Its app/session/Alo profiles are disposable and separate from the user's instance. A local wrapper supplies scripted model HTTP responses, injects a thread-specific SQLite final-save failure, and rejects window presentation, dialogs and shell opening. It uses DOM interactions inside the hidden renderer and never sends global desktop input.

The final campaign passed **13 assertions across two Electron processes**: persisted chat switching; renderer reload; normal composer submission; switching/reload during generation with background completion and no cross-chat reply; UI cancellation followed by another send; actual final-save failure holding queued work; UI retry saving the frozen response without new inference and releasing the queued follow-up; completed-history persistence across process restart; and interrupted workflow suspension without replay. Both processes remained hidden and unfocused with no native UI attempts. The second process made zero turn-model calls. Captured renders were inspected, and both test processes exited.

Visual inspection found and fixed a recovered interruption notice incorrectly labelled Answered. Recovery now supplies explicit interruption metadata; the saved controller story is Incomplete with a warning Reply. Pending approvals retain Waiting precedence, and completed replies remain Answered. **68 focused projection/recovery tests**, both TypeScript projects, scoped ESLint and production bundling passed after this correction; the earlier full-suite result remains historical and was not rerun for this presentation change.

Local evidence: `.tmp/records/2026-11-02-hidden-production-acceptance.md`, `.tmp/scratch/2026-11-02-hidden-production-acceptance-verified.log`, and `.tmp/scratch/2026-11-02-hidden-production-acceptance/2026-11-02-world-vG4yEh/` (per-process results and screenshots). The local harness is `.tmp/scratch/2026-11-02-hidden-production-acceptance/run.mjs`; it requires an existing production build and matching prepared owner bundle.

This closes the background lifecycle checks above, not all visual or release acceptance. Native dialogs, actual Explorer Open/Reveal results, OS-level focus/keyboard behavior, broader attachment/branch/inspector interactions, live-model semantics and packaged release acceptance remain separate. Model HTTP responses were scripted; production backend and persistence were real. No personal profile or existing app/service was changed.

### Independent review follow-up (2026-11-02)

Opus independently reviewed Verbo `05de241..b91e72f` and Alo `85cc451..a21b728`. Its four findings have focused fixes: runtime stops pin all eligible process handles before terminating any target, reject missing handles and recheck names while keeping the handles until batch cleanup; app repair removes only the missing registration's project references without revalidating unrelated disabled/file-only favorites; vault routing requires a contextual destination phrase rather than bare existential/content “there”; and settling a cancelled turn's approval preserves its durable cancellation instead of applying restart wording. Only a durable restart-recovery finalization supplies the interruption marker.

Verification after the fixes: **65 Verbo tests passed** (routing, interrupted-turn recovery, execution-story honesty), **62 Alo CLI tests passed** across all five CLI suites, the standard production build (including both TypeScript projects and refreshed Alo bundle), scoped ESLint and whitespace checks passed. Process ordering/identity/error cases use synthetic targets; real termination tests stop only disposable fixture children. No PID-reuse race was forced, no machine-wide stop or desktop control ran, and no personal profile was used. The prior full-suite and hidden Electron results remain historical and were not rerun. Local review and follow-up evidence: `.tmp/records/2026-11-02-opus-focused-review.md` and `.tmp/records/2026-11-02-opus-review-fixes.md`. Other runner IPC channels outside the review range remain an optional focused ownership check; native desktop, live-model and packaged acceptance remain open.

### Further background acceptance and ownership checks (2026-11-02)

The remaining runner conversation channels now enforce session thread ownership before normal handlers read history, exchanges, live snapshots, context or queues, or retry a final save. Message appends retain the predefined-message restriction, and runner chat lists contain only session-owned conversations. Transport tests exercise the actual normal registrations followed by runner overrides, rejecting foreign threads and untrusted senders/frames while preserving owned requests and ordinary app access. The runner still uses its separate profile; these checks also enforce the in-process session boundary.

Expanded hidden production acceptance found a message-edit defect: Update was routed through the new-message queue handler, so it appended another turn instead of editing the selected message. The edit composer now uses the message-scoped composer submission primitive. The hidden check verifies sibling parent IDs, branch switching, selected-branch reload and process-restart persistence. It also verifies DOM file drop through real attachment storage and inference preparation, ID-only upload references after reload/restart, foreign-thread removal rejection, and inspector tab/navigation/close interactions. Scripted model HTTP replies remain the only model boundary; the production renderer/preload/backend/persistence are real.

Alo also fixes the review's remaining import-cleanup issue: deleting an application prunes its import reference even if another saved reference is stale, without revalidating or introducing unrelated IDs. A savepoint rolls the deletion back if cleanup fails and composes with app repair's outer transaction.

Fresh verification: **61 focused Verbo tests passed**, **64 Alo CLI tests passed**, both TypeScript projects, scoped ESLint and production bundles passed. The prepared Alo runtime was refreshed after its owner change. The final hidden campaign passed **17 assertions across two processes**; both remained hidden/unfocused with zero native UI attempts, and the restarted process made zero turn-model calls. This refreshes the earlier core lifecycle evidence and adds the interactions above. The full deterministic suite was not rerun. Evidence: `.tmp/records/2026-11-02-background-gaps-completed.md`, `.tmp/scratch/2026-11-02-expanded-hidden-summary.json` and the corresponding test/build logs.

Native dialogs/Explorer/focus and live response semantics remain open. The local model server returned connection refused; no service was started or model loaded. Release metadata changes are on hold at the user's request, recorded in `.tmp/plans/2026-11-02-release-backlog.md`; no release metadata, package publishing or personal profile was changed.

### Full regression and commit checkpoint (2026-11-02)

The full deterministic Verbo suite now passes against the combined review and background-acceptance fixes: **884 passed, 30 skipped, zero failed**, across 150 passing and 7 skipped files (157 total), in 1123.61 seconds. Alo's complete regression also passes: **28 process tests and 216 domain tests**, zero failed or skipped, plus its owner build. Heavy operations ran sequentially, with one Vitest worker and opt-in live checks disabled. Both Verbo TypeScript projects, scoped ESLint on all changed TypeScript files, and whitespace checks passed.

Before/after source identities match for both repositories, including untracked implementation files. The rebuilt Alo distribution matches Verbo's embedded bundle. The Alo fixes are committed as `7696b7d` (`Make app cleanup atomic and pin runtime stop identities`); this Verbo checkpoint includes the session-owned runner IPC checks, correct message-edit branching, conservative contextual vault binding, cancellation-preserving approval settlement and their regressions.

Local full-run evidence is `.tmp/records/2026-11-02-final-checkpoint-validation.json` and `.tmp/records/2026-11-02-full-regression-commit-checkpoint.md`, with logs and JSON reports under `.tmp/scratch/2026-11-02-final-checkpoint-*`. The earlier 17-assertion hidden production campaign remains the interaction evidence. Native Windows acceptance and live-model semantics remain separate; release metadata and packaging decisions remain on hold in the local release backlog. Nothing was published or pushed.
