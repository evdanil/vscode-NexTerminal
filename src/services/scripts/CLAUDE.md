# Scripts subsystem (`src/services/scripts/`)

- `scriptRuntimeManager.ts` — main-thread orchestrator. Holds `Map<sessionId, RunningScript>`, dispatches RPC from worker, manages lifecycle (starting → running → completed/stopped/failed/connection-lost → cleanup).
- `scriptWorker.ts` — bundled separately to `dist/services/scripts/scriptWorker.js`. Loads user `.js` source via the `AsyncFunction` constructor and exposes the script API (`waitFor` / `expect` / `sendLine` / `poll` / `prompt` / etc.) as globals that post RPCs back to the main thread. MUST NOT import `vscode` (see the build constraint in AGENTS.md — the build rejects such an import).
- `scriptOutputBuffer.ts` — rolling 64 KiB string buffer with forward-only cursor; ANSI stripped at write time via `createAnsiRegex()`.
- `scriptHeader.ts` — JSDoc header parser (`@nexus-script`, `@name`, `@description`, `@target-type`, `@target-profile`, `@default-timeout`, `@lock-input`, `@allow-macros`).
- `scriptTarget.ts` — session picker. Filters by `@target-type`, auto-selects on `@target-profile` match.
- `scriptMacroFilter.ts` — per-session policy that gates macro firing during a script run.
- `scriptTypesGenerator.ts` — writes `nexus-scripts.d.ts` + `jsconfig.json` into the workspace's scripts directory when a script is run (the `.d.ts` is rewritten only when its version marker changes; `jsconfig.json` only when it is missing or an unedited pre-2.8.3 copy, so user edits survive) so IntelliSense/hovers work.
- `assets/` — bundled `nexus-scripts.d.ts` + `jsconfig.json` copied by the esbuild step into `dist/services/scripts/assets/`.
- UI surfaces: `src/ui/scriptTreeProvider.ts` (Scripts sidebar entry), `src/ui/scriptCodeLensProvider.ts` (inline ▶ Run / ◼ Stop), status bar item in `extension.ts:activate()`. Output Channel: `"Nexus Scripts"`.
- Macro coordination: `MacroAutoTrigger` has `pushFilter(sessionId, filter)` / `bindObserverToSession(obs, id)` / `createObserver(..., sessionId?)` so scripts can suspend macros on their session without touching unrelated sessions.
- PTY integration (the `SessionPtyHandle` contract a script drives): see `src/services/terminal/CLAUDE.md`.
- Settings: `nexus.scripts.path`, `nexus.scripts.defaultTimeoutSeconds`, `nexus.scripts.macroPolicy`, `nexus.scripts.maxReadSizeMb`, `nexus.scripts.maxRuntimeSeconds` (legacy fallback `nexus.scripts.maxRuntimeMs`) — all read once when a run starts (the runtime cap into the watchdog timer in `extension.ts`, the rest into that run's `RunningScript`); changes do not apply to in-flight runs.
