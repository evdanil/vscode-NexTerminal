# AGENTS.md

## Shell commands

Always prefix shell commands with `rtk` in this repository. In command chains,
prefix each segment separately:

```bash
rtk git status && rtk npm run compile
```

Use raw commands only when debugging `rtk` itself or when explicitly requested.

## What this is

**Nexus Terminal** (`vscode-nexterminal`) — VS Code extension: SSH/telnet/serial
terminals, tunnels, SFTP, TFTP/DHCP. TypeScript strict (ES2022, CommonJS),
esbuild bundler, Vitest. Targets VS Code ^1.105 (Node 22 extension host,
`@types/node` 22); CI and the release workflows run Node 22 — use it locally
too. Packaging and publishing need it (`vsce` and `ovsx` require Node >= 22);
Node 20, past its end of life, still builds and tests.

## Commands

- `npm run compile` — type-check extension source only, with no emit.
- `npm run typecheck:test` — strict type-check of source and test files, with no emit. **No linter/formatter is configured**.
- `npm run build` — clean + type-check + all esbuild bundles + native artifact prep.
- `npm test` (coverage), `npm run test:unit`, `npm run test:integration`.
- Single test: `npx vitest run test/unit/nexusCore.test.ts`; by name: `npx vitest run -t "pattern"`.
- Integration tests run one at a time with 30s timeouts by design (real child processes/sockets) — never "fix" a timing flake with retries or skips; find the cause.
- `npm run package:vsix` fails on a fresh checkout (needs prebuilt PTY binaries for all six platforms from CI). You don't need a VSIX to develop.
- F5 (Extension Development Host) has no pre-launch build — run `npm run build` first or you get a stale `dist/`.

## Build constraint: five bundles

esbuild emits `dist/extension.js`, `dist/webExtension.js`, `dist/services/serial/serialSidecarWorker.js`, `dist/services/scripts/scriptWorker.js`, `dist/services/networkServers/networkServerDaemon.js`. A Node-only import reaching the browser graph breaks the web build. Worker/daemon bundles must not import `vscode` — the build enforces this: each out-of-host bundle carries a plugin (`scripts/buildConfigs.mjs`) that stops the build naming the importing file, held to the real configuration by `test/unit/esbuildWorkerIsolation.test.ts`.

## Never do these

- **Never put `[release]` on its own line in a commit message** — that exact line is the opt-in release trigger and publishes irreversibly to the Marketplace and Open VSX. Never write `[skip release]` (dead string, matches nothing). Two paths exist and they are not equal:
  - The **merge commit** marker is the maintainer's own route (`auto-release.yml`) — legitimate, but never added on anyone else's initiative.
  - A **branch commit** must never carry it: a squash body carries branch commit body lines verbatim, so a marker written on a branch becomes a marker on the merge and releases something nobody asked to release.
  - When you are told to cut a release, push the `v{version}` tag — `release.yml` and `publish-openvsx.yml` trigger on it directly, so the job is done without writing the marker at all. Verify first: version matches the CHANGELOG's top heading, the tag does not already exist, CI on `main` is green. The release is exactly that version, and the release notes are that one entry (`release.yml` publishes it as the GitHub Release body; it and `publish-openvsx.yml` both run `scripts/extractReleaseNotes.mjs` before publishing anything, and fail if the entry is missing, empty or only headings).
  - If your session cannot push tags (restricted agent sessions get HTTP 403 on a tag push while branch pushes work), and only when the maintainer explicitly asks for the release, use the merge-commit route instead: open a PR, and write the marker on its own line only in the squash-merge message you set at merge time, never in a branch commit. `auto-release.yml` then creates the tag and calls both publishing workflows and `recheck-open-prs.yml`. The same pre-tag checks apply.
  - After a release, confirm that each publish job (Marketplace and Open VSX) succeeded and that both listing pages show the new version — the workflow's top-level green is not enough. The next change PR then opens the next entry (see the version rule below).
  - After tagging, confirm `recheck-open-prs.yml` re-ran the `Version / changelog` gate on each open maintainer PR (it only warns on failure), and that a PR still on the released version is red until it opens the next entry. A PR merged between the tag and that re-run is not caught — check for bullets under the released heading.
- Don't bump the version per PR. Unreleased changes accumulate in **one** CHANGELOG entry headed with the **next release version** — the latest `v*` tag plus one patch, unless the maintainer chooses a minor or major bump — and `package.json` plus the two top `version` fields in `package-lock.json` always equal that heading. A change PR adds its bullets to that top entry under the right section (Added / Changed / Fixed / …); no new heading, no version change. Only the first PR after a release opens the next entry and sets all three versions to it. A docs-only or chore PR adds no bullet if nothing a user can observe changed. Outside contributors never touch the version or headings; the maintainer folds their notes into the top entry on merge. **CI enforces it** on maintainer PRs: the `Version / changelog` check fails unless the version is strictly greater than the highest `v*` tag (so a release never lands on an existing tag, which auto-release refuses with an opaque "tag already exists") and the top heading and lockfile match it; it also fails if any released entry (every tag from v2.8.58 up) differs from its own tag's text or is still the top entry. Equality with `main` is the normal case.
- Don't commit: `.claude/`, `.specify/`, `docs/plans/`, `docs/superpowers/`, `specs/` except `specs/001-scripting-support/contracts/script-api.d.ts`, `dist/`, `coverage/`, `*.vsix`, secrets or real hostnames.
- No model identifiers in commit messages, PR text, or comments — no model names, versions or ids. The plain trailer `Co-Authored-By: Claude <noreply@anthropic.com>` is the permitted attribution: it names the tool, not a model.
- Never use `NODE_TLS_REJECT_UNAUTHORIZED` — it is process-global and the extension host is shared with every other installed extension; TLS opt-outs are per source.
- Never dismiss CodeQL alerts on the maintainer's behalf.
- Don't edit published CHANGELOG entries (any entry whose `v{version}` tag exists — they ship inside installed VSIXs); corrections go in the unreleased top entry and name the claims they replace.
- No new runtime dependency without discussion first — open an issue and justify it.

## Conventions

- Conventional commit prefixes (`feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `perf:`, `chore:`, `ci:`); bodies explain the reasoning, not just the change.
- Every change PR gets `@codex review`; merge only once its verdict is on the PR's current head commit (check the review's commit, not just "clean") — never before it returns.
- Comments explain *why*, not *what*; a comment stating wrong reasoning is worse than none — update it when behavior changes.
- User-facing changes: update the matching guide under `docs/` (and its one-line summary in `README.md` only if that summary changes) and `docs/functional-documentation.md` in the same PR; add a bullet to the unreleased top CHANGELOG entry. Update what is actually wrong or missing — do not pad a file with a line that documents nothing new, and say so in review if that is your conclusion.

## Shipping a user-facing change

Every rule here exists because it was broken and shipped. Work them explicitly and record the answers in the PR, not in your head.

- **Census the surfaces, and ask the right question.** A capability is not shipped until every surface that could offer it does, or states why not. Enumerate: `package.json` `menus` (`view/item/context`, title, `commandPalette`), the row-click **Profile Actions** quick pick (`profileCommands.ts` — it reads the same `contextValue` markers the menus do), tooltips, the status bar, and the notifications the flow can dead-end in. The question is **"should this surface now offer it?"** — not "does this surface still work?". *Open Web Console shipped right-click-only because the census proved the quick pick did not break, and never asked whether it should gain the action.*
- **A refusal must name a remedy that can actually happen.** "Re-sync the source once it has an address" is a lie to a guest whose agent will never report one. If the remedy depends on a provider capability, make the message capability-aware, or state what is true and stop. Prefer an actionable notification (a button that runs the command) over prose describing a feature the reader then has to go find.
- **Verify every exclusion from a sweep.** Renaming or removing a string across the codebase, anything you decide to leave gets its reason checked against the code path — never accepted from a summary or a plausible category ("that one is the other command's message"). Then pin it: see the absence rule below. *A stale "run Refresh Lab Status" toast reached Proxmox users this way, pointing at a command the same function had already run four lines later.*
- **Reachability you create is yours.** "Pre-existing, out of scope" is a fair limit — unless your change is what made the data reachable. Rendering an unsanitized provider name into a modal that previously showed only counts is a defect you introduced, not one you inherited.
- **Prose is part of the change.** When behaviour moves, grep the prose for claims about it: README, the user guides under `docs/` (index: `docs/README.md`), `docs/functional-documentation.md`, contract doc comments, and the WHY comments at each call site. A doc asserting the opposite of the code is how the next maintainer deletes a guard believing it pointless.
- **Text from an inventory provider is untrusted.** It reaches confirmation dialogs and audit buffers. Sanitize where it *enters* a composed string (`flattenProviderText` and its neighbours in `src/models/inventory.ts`), never at the render site — a site that has to remember is a site that will forget. Never widen a character class without a test for what it must not break (ZWJ sequences, combining marks, the tag block).

## Testing standard (enforced)

> A test must fail against the specific wrong implementation it exists to prevent.

Apply the broken implementation, confirm the test goes red, restore, report the result. Unit tests mock the VS Code API and use `InMemoryConfigRepository`; integration tests spawn real processes/sockets (fixtures in `test/fixtures/`).

**Pin absences, not just behaviour.** When a string, hint or action is deliberately removed, assert it is gone (`expect(msg).not.toContain("Refresh Lab Status")`). A test that only checks the new wording passes again the day someone restores the old one — which is how the same EVE-NG hint came back twice.

## Architecture in one screen

- `extension.ts:activate()` instantiates and wires everything; `NexusCore` (`src/core/nexusCore.ts`) is the single source of truth — UI reads immutable snapshots, changes propagate via observers.
- `configMutationLock` is a **convention at the command layer, not an enforced invariant**: hold it across multi-step read-validate-write spans only; never run network I/O under it.
- Service isolation by risk: SSH in-process, scripts in worker threads, serial and the TFTP/DHCP daemon in child processes. New crash-prone or native-hosting code follows the child-process pattern.
- Storage is VS Code `globalState` via `ConfigRepository`, last-writer-wins across windows — read the doc comment atop `vscodeConfigRepository.ts` before adding a collection.
- Native Rust components: `native/local-pty` (Local Shell PTY) and `native/network-server-daemon` (TFTP/DHCP), packaged by `scripts/install*Artifacts.mjs`.

## Where the detail lives

- `CLAUDE.md` — Claude-specific workflow (imports this file); subsystem notes sit in `CLAUDE.md` files beside the code
- `docs/architecture.md` — full architecture walkthrough
- `CONTRIBUTING.md` — contribution bar and review expectations
- `docs/README.md` — index of the user guides (one per feature) and the contributor references

<!-- graft:start -->
## Graft — repo context graph

This repo is indexed in `graft/`: small linked markdown nodes that explain each
system and carry exact file:line spans, kept in sync with the code through git.

For ANY task here — understanding how something works, finding where code lives,
or scoping a change — get context from the graph before grepping or opening
source files. Reuse literal identifiers you already have (symbol, error string,
file name) as the query; ask once per distinct sub-aspect, never the same
question reworded. New to this repo?
Run `graft map` first — a token-budgeted orientation (dir clusters, hubs,
hotspots), no LLM, no key.

- Run `graft ask "<your question>" --source` → ranked nodes with the relevant
  code spans inlined (each hit's ≤8-line crux by default; `--full` for whole
  definitions when the crux isn't enough). Match the tool to the task shape:
  for understanding or editing, the top node IS the answer — cite its
  `covers:` file:line spans and edit straight from `--source`. For
  exhaustive tasks ("every occurrence / every caller of this pattern"), ranked
  results are top-N, not complete — run `graft grep "<literal>"` instead
  (exhaustive over indexed files, grouped by enclosing symbol), falling back
  to raw `grep -rn` only for unindexed files.
- `graft skeleton <file>` → every definition's signature + span, ~10× cheaper
  than reading the file; use it to skim an API surface.
- `graft callers <symbol>` gives precomputed, exact edges — who calls this.
  Add `--direction out` for what it calls, or `--depth N` to walk
  transitively for the full blast radius. For structural questions, skip
  ranking and use this directly.
- Or browse: `graft/INDEX.md` lists every node; follow the links.
- Monorepos and folders of multiple repos rank fairly across sub-projects —
  hits carry `[scope/]` labels naming which one they're from. Narrow with
  `graft ask "<task>" --in <scope>/` once you know where you're working.

If a returned span is truncated ("+N more lines"), open the file at that exact
range before finalizing. Only open source files when a node genuinely lacks a
needed detail, and then at the exact file:line the node points to — never
re-read whole files.

Every graft command refreshes the graph itself before answering, so results
already reflect uncommitted edits; no rebuild is needed after editing. On a
fresh clone, `graft build` (deterministic, no API key, $0) creates the local,
gitignored `graft/`.
<!-- graft:end -->
