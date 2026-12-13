# Architecture

How Nexus Terminal is put together. The rules every change must follow (isolation by risk, `configMutationLock`, cross-window storage) are summarised in [AGENTS.md](../AGENTS.md); notes for individual subsystems live in `CLAUDE.md` files beside the code (`src/services/scripts/`, `src/services/terminal/`, `src/ui/`).

Layered architecture with observer-driven state synchronization:

```
extension.ts (command wiring + DI)
    ↓
NexusCore (src/core/nexusCore.ts) — single source of truth
    ↓ emits changes via onDidChange()
UI Layer ← snapshots → Tree/Webview providers refresh
    ↓
Service Layer — SSH (in-process), Serial (out-of-process sidecar), Tunnels
    ↓
Storage Layer — ConfigRepository interface (VS Code globalState or in-memory for tests)
```

## Key wiring: `extension.ts:activate()`
All services are instantiated and wired in the `activate()` function; the SSH transport layers (innermost first: credentials → proxy → pool) and the `TunnelManager` on top of them are composed by `createSshTransportStack` (`src/services/ssh/sshTransportStack.ts`). NexusCore observers propagate state changes to UI providers. Service event emitters (TunnelManager, SerialSidecarManager) feed back into NexusCore to register/unregister active sessions.

## Core state: `NexusCore`

<details>
<summary>Watch · Trace a profile save through NexusCore</summary>

![Saving Edge Router writes the server list to globalState. NexusCore then sends observers the snapshot that refreshes the Hub.](demos/architecture.gif)

</details>

Observer pattern hub. Holds servers, tunnel profiles, serial profiles, and all active sessions/tunnels in memory. Persists config changes through `ConfigRepository`. UI consumers call `getSnapshot()` for immutable state views.

## Service isolation model
- **SSH terminals** (`SshPty`): connect through the stack composed by `createSshTransportStack` (`src/services/ssh/sshTransportStack.ts`), called in this order: `SshConnectionPool` (multiplexing) → `ProxySshFactory` (the server's jump host / SOCKS5 / HTTP CONNECT proxy) → `SilentAuthSshFactory` (credentials) → `Ssh2Connector`. With multiplexing on for a server, its terminals, SFTP and shared-mode tunnels lease one pooled connection; with it off (the server's own toggle, which overrides the global `nexus.ssh.multiplexing.enabled`), each gets its own. A jump-host hop always goes through the pool, so it is shared unless multiplexing is off for the jump host.
- **Tunnels** (`TunnelManager`): Local TCP listener forwards to remote via SSH. Two modes: `shared` (one pool lease per tunnel, carrying all its clients) or `isolated` (a new connection per client from `ProxySshFactory`, never the pool — so it still honours the server's proxy, and its jump-host hop goes through the pool)
- **Serial** (`SerialSidecarManager`): Spawns `serialSidecarWorker.js` child process. Communicates via JSON-RPC over stdio. Native `serialport` module runs outside extension host for crash isolation
- **Scripts** (`ScriptRuntimeManager`): Each running script lives in its own `node:worker_threads` Worker (separate V8 isolate, same process). IPC is structured-clone `postMessage` with a pending-Promise map keyed by monotonic request id. Workers are killed via `worker.terminate()` — preempts tight JS loops at V8 safe points in single-digit ms. Three isolation tiers: in-process (SSH), worker-thread (Scripts — cheap, fast-kill), child-process (Serial — crash-isolates native addons)

## Auth flow: `SilentAuthSshFactory`
Tries saved password from `VscodeSecretVault` → falls back to `VscodePasswordPrompt` → optionally saves to vault. On auth failure, invalidates cached password and re-prompts. Concurrent logins needing the same unsaved password (same endpoint, through the same live jump connection or proxy endpoint) or passphrase (same key file) share one prompt and its answer until one of them settles (`promptShared`).

## Storage
`ConfigRepository` interface with two implementations:
- `VscodeConfigRepository` — production, uses `globalState` with one `nexus.*` key per collection (`nexus.servers`, `nexus.tunnels`, `nexus.serialProfiles`, … — the constants atop `vscodeConfigRepository.ts`)
- `InMemoryConfigRepository` — tests

Passwords stored separately via VS Code `SecretStorage` with key pattern `password-{serverId}`. A SOCKS5/HTTP proxy password is keyed by proxy *endpoint* (`proxy-password-{serverId}-{endpointHash}`, `src/services/ssh/proxyPasswordKeys.ts`), so a password entered for one proxy can never be read while the server points at another; the old per-server `proxy-password-{serverId}` key is migrated at activation. Cross-window writes to one secret key are last-writer-wins, like `globalState` (SecretStorage has no compare-and-swap; this window orders its own writes per key in `KeySerializedSecretVault`): the worst case is a re-prompt, never a password sent to a different endpoint.

Cross-window writes: `globalState` is shared across VS Code windows, last-writer-wins, no compare-and-swap — and every `save*` persists the whole collection list, so a save from one window can overwrite another window's edit to the same collection. `VscodeConfigRepository` keeps both the actual Memento cache object and an immutable JSON snapshot as its per-key baseline; when the cache object is replaced by a foreign writer and the stored value differs from both the baseline and the pending save, it warns through `onConcurrentOverwrite`. The hook reports storage divergence, not who caused it; the write still proceeds, so the loss is surfaced rather than prevented (prevention isn't possible at the Memento layer). Full semantics and residual gaps are in the doc comment atop `vscodeConfigRepository.ts`.

## UI components
- **NexusTreeProvider**: Connectivity Hub sidebar (view id `nexusCommandCenter`) — servers, serial profiles, local shells, local servers, folders and sessions. Supports drag-and-drop of tunnel profiles onto servers and of profiles or folders between folders
- **TunnelTreeProvider**: Port Forwarding — tunnel profiles with live traffic counters

## Data models (`src/models/config.ts`)
`ServerConfig`, `TunnelProfile`, `SerialProfile` — persisted configs
`ActiveSession`, `ActiveTunnel`, `ActiveSerialSession` — runtime state tracked by NexusCore

## Web extension (`webExtension.ts`)
Graceful degradation — registers stub commands that warn "Nexus runtime features are unavailable in the web extension host. Use desktop VS Code." — an intentional MVP gap.
