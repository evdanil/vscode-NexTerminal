# CLAUDE.md

@AGENTS.md

The import above carries the shared rules — commands, build constraints, commit/release traps, testing standard, and an architecture summary. This file holds the Claude-specific workflow. The architecture walkthrough is in `docs/architecture.md`; subsystem notes sit in `CLAUDE.md` files beside the code (`src/services/scripts/`, `src/services/terminal/`, `src/ui/`) and load when you work in those folders.

## Claude Code specifics

- **Coding delegation:** Delegate implementation work (fixes, features, refactors) to an Opus-based expert sub-agent (`Agent` tool with `model: "opus"`) unless the user explicitly requests otherwise. Research, planning, and code-review agents may use their default models.
- Feature development uses git worktrees in the `.worktrees/` directory for isolation from the main working tree.

## Generated macro keybindings (`scripts/generateKeybindings.mjs`)

- Macro keybindings are **generated**: `npm run generate:keybindings` prints all 216 `nexus.macro.runBinding` entries (108 `terminalFocus` entries, then 108 send-box twins); the two `nexus.macro.run` (Alt+S) entries are hand-written beside them. Never hand-edit the generated block — `test/unit/packageContributions.test.ts` fails if `package.json` differs from the generator's output, and the generator's binding grammar must match `src/macroBindings.ts`.
