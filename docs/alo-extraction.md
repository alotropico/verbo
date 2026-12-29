# Alo command extraction

Verbo delegates domain commands and command settings to the independent Alo CLI. Use `/capabilities` in Verbo to see the installed catalog, or `/search projects` to narrow it down. See [installing Alo](setup.md#install-alo) for a first setup. Existing Ollama tools remain `capabilities.list`, `capabilities.search`, `capabilities.describe` and `actions.invoke`.

Verbo on Windows requires standalone Node.js 24+ and a global npm installation of Alo with bridge v2, entity support and client API v1. Run `pnpm alo:verify` to test both against a disposable profile. Verbo launches `node_modules/alo/dist/cli/main.js` directly under `npm_config_prefix` or the default `%APPDATA%/npm`. It looks for `node.exe` in `%ProgramFiles%/nodejs` and then the global prefix. Switching the global release junction takes effect on the next request. Verbo builds and installers exclude Alo and its standalone Node runtime.

`VERBO_ALO_NODE`, `VERBO_ALO_ENTRY` and `VERBO_ALO_PROFILE` must be supplied together as absolute paths for isolated development and tests. Packaged Verbo rejects these overrides. The shared profile remains at `%APPDATA%/alo/alo.sqlite`.

The main process loads Alo's public `dist/client.js` from the same global release for synchronous scope matching, routing inventory, Windows path checks, image metadata and PDF text. This keeps uploaded bytes local and avoids starting a CLI per file. The type checker uses the sibling Alo source for declarations only. Release changes replace the cached helpers and routing inventory on the next call after the current synchronous batch.

The bridge supplies entity commands for the chosen destination. Verbo binds the thread's draft and forwards the exact command through its usual approvals and receipts. Alo handles web search, normalization and pagination. Verbo manages service startup, health checks and the authenticated connection.

Verbo's `verbo.sqlite` contains app, conversation, workflow, queue, voice and upload metadata. Alo owns Memory, scopes, project/application registrations, integration settings, aliases, receipts, queries and operation plans. App uploads remain in Verbo. The bridge carries only necessary trusted caller/thread/policy/correlation information; model arguments cannot supply it. Command-setting screens use RPC adapters, and workflow attempts correlate with owner receipts by ID.

## Migrating a version 23 profile

The current app schema is version 24. Opening an old or foreign profile refuses it before schema/backup writes and stops startup. An existing v23 profile needs the verified one-time partition; it is not silently upgraded at app launch.

The sibling Alo repository provides `scripts/cutover-verbo.cjs`. Supply absolute `--verbo`, `--alo` and `--backup` paths. Default mode creates a consistent DB/assets backup, staged Alo database and manifest without changing the live profile. After isolated packaged-app acceptance, `--commit` checks source rows and manifest hashes under an exclusive transaction, refuses overwrite or changed data, verifies app preservation, and partitions the command tables. Keep all backups. Old previews/query cursors expire; interrupted effects are never automatically replayed. A failed/published profile is retained for inspection.

## Migration record

Completed 2026-10-20: final packaged-app startup, cross-process settings refresh, exact file approval and unavailable-Alo behavior passed on isolated QA profiles. The real v23 profile was backed up and partitioned at 10:14:45 UTC; all preexisting app rows and references were preserved. The production package then opened the real schema-24 app/profile pair without overrides, and its live Qwen tool loop successfully discovered and invoked environment.platform. Alo now holds one Memory entry, four scopes, 35 projects, 221 retained receipts and 314 live references. The old pending operation was not resumed. Backup DB/assets, manifest and committed.json are retained in the sibling Alo `.test-profiles/cutover-ready/` directory. All earlier screenshots and QA profiles remain intact. Detailed evidence is in Alo's `docs/execution-status.md`.
