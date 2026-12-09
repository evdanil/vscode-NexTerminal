---
title: "Keep root CLAUDE.md lean: architecture goes in docs, subsystem notes beside the code"
author: NetSecTech
date: 2026-12-09
branch: feat/quick-connect
cost: { minutes: 10, tokens: 208532 }
id: l-abd80717
scope: repo
status: active
src: agent
touches:
  - CLAUDE.md
  - AGENTS.md
  - CONTRIBUTING.md
  - package.json
  - docs/README.md
  - src/services/terminal/ptyObserverHub.ts
---

## Decided
Root CLAUDE.md holds only Claude-specific workflow plus rules that must be loaded in every session. The architecture walkthrough lives in a contributor doc under docs/, which human contributors are also pointed to. Notes for one subsystem live in a CLAUDE.md beside that subsystem's code, which Claude loads only when working in that folder. Why: CLAUDE.md plus the imported AGENTS.md cost ~7.6k est. tokens every session, and ~80% of CLAUDE.md was a code tour or folder-specific detail.

## Tried and ruled out
- Deleting the architecture tour outright: CONTRIBUTING.md sends human contributors to it, so it was moved rather than cut.
- .claude/rules or .claude/skills as the lazy-load destination: .claude/ is gitignored in this repo, so guidance put there stops being shared with teammates.
- Trimming AGENTS.md: it has little content you could read off the code, and Codex and opencode read it too.

## Watch out
- A "never" rule about a root file (package.json) must stay in root CLAUDE.md. A folder CLAUDE.md under src/ does not load when the root file is edited.
- Moving a section means updating every pointer to it: the "Where the detail lives" list, the architecture notes in the contribution guide, the docs index, and code comments that cite a CLAUDE.md section by name.

In the code:
- docs/architecture.md (walkthrough), listed in docs/README.md "Contributor references"; CONTRIBUTING.md "Architecture notes" links to it
- src/services/scripts/CLAUDE.md, src/services/terminal/CLAUDE.md (incl. "PTY integration", cited by src/services/terminal/ptyObserverHub.ts), src/ui/CLAUDE.md
- Root CLAUDE.md keeps the generated macro keybindings rule (npm run generate:keybindings; test/unit/packageContributions.test.ts)
- .gitignore:147 ignores .claude/
