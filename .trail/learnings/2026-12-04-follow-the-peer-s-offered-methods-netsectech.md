---
title: Follow the peer’s offered methods for saved SSH passwords
author: NetSecTech
date: 2026-12-04
branch: codex/ssh-advertised-auth-methods
id: l-05b7b022
scope: repo
status: active
src: agent
touches:
  - src/services/ssh/ssh2Connector.ts
  - src/services/ssh/silentAuth.ts
---

## Decided
Take the SSH peer’s list from the reply to the none request as the set of eligible methods. A password profile can answer a password challenge over keyboard-interactive even when the password protocol method is disabled. Keep password first when both are offered.

## Tried and ruled out
An IE3300 connection failed with an unsupported password-method message while PuTTY could sign in. The same failure was seen through extension version 2.8.316. A loopback peer advertising keyboard-interactive and closing on an unsupported request reproduced the failure with the current connector and with the 2.8.324 connector, before its TCP_NODELAY change.

## Watch out
The default ssh2 handler walks a static list. A transport close can prevent it from reaching keyboard-interactive at all. Exhausted methods only justify discarding a standalone password if that factor was actually rejected. A failed OTP, a mixed challenge without an individual verdict, or a failure after partial success must preserve the saved password.

In the code: src/services/ssh/ssh2Connector.ts and test/integration/sshPasswordAuthentication.test.ts.
