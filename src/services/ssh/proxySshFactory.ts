import * as net from "node:net";
import type { Duplex } from "node:stream";
import { SocksClient } from "socks";
import type { ServerConfig, ProxyConfig, Socks5Proxy, HttpConnectProxy } from "../../models/config";
import { normalizeBoundedNumber } from "../../utils/helpers";
import type {
  ContextAwareSshFactory,
  SecretVault,
  SshConnectContext,
  SshConnection,
  SshInteractionPolicy
} from "./contracts";
import { SshInteractionRequiredError } from "./contracts";
import { ProxiedSshConnection, jumpHostCleanup, socketCleanup, socketCloseRelay } from "./proxiedSshConnection";
import { underlyingConnection } from "./sshConnectionPool";
import { getSshNetworkRoute, networkEndpointIdentity, networkRouteIdentity, rememberSshNetworkRoute } from "./sshNetworkRoute";
import type { SilentAuthSshFactory } from "./silentAuth";
import { promptUntilOwnersInactive, proxyPasswordSecretKey } from "./silentAuth";
import { isSameAuthenticatedEndpoint } from "../inventory/proxySecretHygiene";
import { configMutationLock } from "../configMutationLock";
import { addresslessUnavailableMessage, telnetUnsupportedMessage } from "../../utils/protocolGuards";
import { AuthNotJudgedError } from "./authErrors";
import { CredentialProviderError } from "../credentials/credentialProviderError";

const MAX_HTTP_RESPONSE_SIZE = 65536; // 64KB — more than enough for CONNECT headers

/**
 * Per-connect proxy-password prompt (design doc §5.3; §11 OQ2). §5.3 said a
 * template's authenticated socks5/http proxy "gets the existing per-connect
 * password prompt behavior" — but that prompt was assumed-but-never-built:
 * `connectViaSocks5` / `connectViaHttpConnect` only did `vault.get` and sent
 * `proxyPassword ?? ""`, so after a template applied an authenticated proxy
 * (templates carry no secret, and a proxy change leaves that endpoint's saved
 * password behind) the connection sent an empty password and failed. This
 * OPTIONAL dependency realizes that prompt: when present it is fired only for a
 * username-bearing proxy whose vault lookup returned nothing, at the SAME await
 * point the `vault.get` already happens (preserving the socket/banner IPC
 * ordering) — and once for concurrent connects to the same server and endpoint,
 * which share the answer (`sharedProxyPasswords`). Absent ⇒ exactly the prior behavior (backward-compatible). On a
 * saved success the password is stored under `proxyPasswordSecretKey(id, proxy)`,
 * the key of the endpoint it was entered for (proxyPasswordKeys.ts), so it is
 * one-time; a server that later points at a different proxy simply finds no
 * saved password for it → re-prompt next connect, exactly §5.3. The signal
 * aborts an open dialog when every connection sharing it has ended.
 */
export type ProxyPasswordPrompt = (
  server: ServerConfig,
  proxy: Socks5Proxy | HttpConnectProxy,
  signal: AbortSignal
) => Promise<{ password: string; save: boolean } | undefined>;

/**
 * Resolution of the per-connect proxy password. `password` is fed to the
 * handshake exactly as before. `storeOnSuccess`, when present, is a deferred
 * best-effort persist descriptor: the caller stores it ONLY after
 * `authFactory.connect` resolves (proxy handshake + ssh auth both succeeded),
 * so a mistyped first-time password is never persisted (which would otherwise
 * lock the proxy out of every later connect via the `stored !== undefined`
 * early-return).
 */
interface ResolvedProxyPassword {
  password: string | undefined;
  storeOnSuccess?: { key: string; value: string };
  /** Called once the connection that used a prompted password has succeeded or failed. */
  settle?: () => void;
}

/** A first-time proxy password being asked for, or answered and not yet settled. */
interface SharedProxyPasswordAnswer {
  proxy: Socks5Proxy | HttpConnectProxy;
  credentialRecord?: ServerConfig | null;
  credentialEndpointSignature?: string;
  owners: Array<(() => boolean) | undefined>;
  answer: Promise<{ password: string; save: boolean } | undefined>;
  cancellationError?: Error;
}

/**
 * The route a login through a SOCKS5 or HTTP proxy takes, for
 * `SilentAuthSshFactory` to share a typed password only between logins on the
 * same route (issue #177): the endpoint of the exact proxy config the
 * connection's sockFactory dials, never a fresh lookup.
 */
export function proxyEndpointRoute(proxy: Socks5Proxy | HttpConnectProxy): string {
  return JSON.stringify([proxy.type, proxy.host, proxy.port, proxy.username ?? ""]);
}

const transportIds = new WeakMap<SshConnection, number>();
let lastTransportId = 0;

/**
 * The route a login through a jump host takes: the jump connection its socket
 * is actually opened through — the pooled transport, shared by every lease on
 * it — rather than the jump host's configuration. A configuration can change
 * before the pool lets go of the connection made with the old one (NexusCore
 * updates its servers before the change reaches the pool), and a hop's login
 * may come from an auth profile. The connection embodies its own route —
 * address, login and every hop beyond — so logins share an answer only while
 * they tunnel through the same one; a replacement, after an edit, a sync or a
 * dropped connection, is a new route.
 */
function jumpConnectionRoute(jumpConnection: SshConnection): string {
  const transport = underlyingConnection(jumpConnection);
  let id = transportIds.get(transport);
  if (id === undefined) {
    id = ++lastTransportId;
    transportIds.set(transport, id);
  }
  return `ssh:${id}`;
}

/**
 * Hands an established SOCKS socket on PAUSED, with every byte the target has
 * sent so far still queued in it in arrival order, so ssh2 reads the server's
 * identification line first.
 *
 * `socks` (2.8.7, and upstream still) ends its handshake by pausing the socket
 * and resolving `createConnection`; then, on a setImmediate it queued while
 * emitting `established`, it replays whatever it read past the SOCKS reply as a
 * bare `socket.emit("data", surplus)` and calls `socket.resume()`. When the
 * proxy's reply and the target's banner arrive in ONE TCP read — a fast or
 * nearby proxy, or one that writes them together — that surplus IS the banner,
 * and nothing listens yet: ssh2 attaches its listeners only after an async gap
 * (vault reads, `buildConnectConfig`). The emit goes nowhere and the resume
 * flushes anything else already buffered to no one; ssh2 then meets binary
 * KEXINIT where it expects "SSH-2.0-…" and the login dies as "Timed out while
 * waiting for handshake". Re-pausing after the resume (the old fix) only stopped
 * LATER bytes from flowing away.
 *
 * So a collector listens from the moment `createConnection` resolves. This runs
 * in that promise's continuation, a microtask, which Node runs before the check
 * phase where the library's setImmediate fires. The library paused the socket
 * before resolving, and adding a `data` listener to a paused stream does not
 * start it flowing; the library's own emit and resume feed the collector. One
 * setImmediate later — queued after the library's, and Node runs immediates in
 * order — the socket is paused again, the collector removed, and what it took
 * is put back at the FRONT of the stream with `unshift`, ahead of anything that
 * arrived since. ssh2's `connect` pauses the socket, attaches `data` and resumes,
 * so it reads the requeued bytes first. Where the library has no surplus to
 * replay, the collector takes only what the resume flushed — bytes that are
 * then in the stream once, not twice.
 *
 * The library has also removed its own `error` listener by now, so the window
 * watches errors and the stream's end too. A tunnel that errors, ends or is
 * destroyed DURING THIS WINDOW rejects as a proxy-stage failure (the same
 * marker as a failed SOCKS handshake, so no alternate-host retry runs through
 * the same proxy) rather than being handed on dead — and an ended stream could
 * not take the requeued bytes anyway (`unshift` after `end` is an error).
 * Every listener added here is removed before this returns or throws. After
 * the window, `holdErrorsUntilOwned` takes over: an error, or a close, before
 * ssh2 listens is held and replayed to ssh2's own `error` listener — the raw
 * socket error, or "The proxy closed the tunnel before SSH started".
 */
async function takeOverEstablishedSocksSocket(socket: net.Socket, label: string): Promise<void> {
  const received: Buffer[] = [];
  let failure: string | undefined;
  const closedEarly = "the tunnel closed before the SSH server's identification could be read";
  const onData = (chunk: Buffer): void => {
    received.push(chunk);
  };
  const onError = (error: Error): void => {
    failure ??= error.message;
  };
  const onEnd = (): void => {
    failure ??= closedEarly;
  };
  socket.on("data", onData);
  socket.on("error", onError);
  // No `close` listener: a net.Socket emits `close` from its handle's close
  // callback, which libuv runs after the check phase this window ends in. A
  // socket destroyed without an error is caught by the `destroyed` test below.
  socket.on("end", onEnd);
  await new Promise<void>((resolve) => setImmediate(resolve));
  socket.pause();
  socket.removeListener("data", onData);
  socket.removeListener("error", onError);
  socket.removeListener("end", onEnd);
  if (failure === undefined && socket.destroyed) failure = closedEarly;

  if (failure !== undefined) {
    socket.destroy();
    throw new Error(`Proxy connection failed (${label}): ${failure}`);
  }
  if (received.length > 0) {
    socket.unshift(received.length === 1 ? received[0] : Buffer.concat(received));
  }
}

function normalizeProxyTimeoutMs(timeoutMs: number): number {
  return normalizeBoundedNumber(timeoutMs, 60_000, 5_000, 300_000);
}

/**
 * Owns a handed-off tunnel socket's `error` events until its consumer attaches
 * its own listener.
 *
 * The login does async work between receiving the socket and ssh2's
 * `Client.connect` attaching listeners (reading a key file, querying an agent,
 * re-checking the credential record). An `error` in that window — a proxy reset
 * — with no listener attached is thrown as an uncaught exception in the shared
 * extension host. Simply swallowing it is no better: the socket is then already
 * closed, and ssh2, handed a dead socket, waits out its whole `readyTimeout`
 * before reporting a handshake timeout. So the first error is held and
 * re-emitted to the first `error` listener that is added — the consumer — and
 * this hold steps aside, so every later error reaches the consumer directly.
 *
 * A clean close in that window strands ssh2 the same way. The socket is paused,
 * but with nothing buffered a FIN still ends it, and it auto-destroys before
 * ssh2 is listening for `end` or `close`. A `close` before ownership is
 * therefore held as an error too. It cannot hide bytes ssh2 would have read: a
 * paused socket with buffered data does not end, so it does not close.
 */
function holdErrorsUntilOwned(socket: net.Socket): void {
  let unowned: Error | undefined;
  const hold = (error: Error): void => {
    unowned ??= error;
  };
  const holdClose = (): void => {
    unowned ??= new Error("The proxy closed the tunnel before SSH started");
  };
  function arm(): void {
    socket.on("error", hold);
    socket.on("close", holdClose);
    // Last, so arming itself is not seen as the consumer's listener.
    socket.on("newListener", onNewListener);
  }
  function onNewListener(event: string | symbol): void {
    if (event !== "error") {
      return;
    }
    socket.removeListener("error", hold);
    socket.removeListener("close", holdClose);
    socket.removeListener("newListener", onNewListener);
    // Deferred: `newListener` fires before the consumer's listener is added,
    // and ssh2 attaches its close/end listeners in the same call.
    process.nextTick(() => {
      // A listener added and removed within the tick owns nothing, whether or
      // not anything is held yet: re-arm (keeping what is held) rather than
      // leave the socket unguarded or emit into no listeners, which throws.
      // ssh2 never removes its listener, so this cannot re-arm once it owns.
      if (socket.listenerCount("error") === 0) {
        arm();
        return;
      }
      if (unowned) {
        socket.emit("error", unowned);
      }
    });
  }
  arm();
}

export class ProxySshFactory implements ContextAwareSshFactory {
  private proxyTimeoutMs: number;
  private jumpHostFactory?: ContextAwareSshFactory;
  /**
   * Per server: the first-time proxy password shared by every connect that
   * arrives before one that used it settles. Pooled consumers never race here —
   * the pool joins them onto one pending connect — but isolated-mode tunnel
   * clients each connect on their own, in parallel. VS Code shows one input box
   * at a time, so a second prompt dismissed the first, and that connect went on
   * with an empty password and failed.
   */
  private readonly sharedProxyPasswords = new Map<string, SharedProxyPasswordAnswer>();

  public constructor(
    private readonly authFactory: SilentAuthSshFactory,
    private readonly serverLookup: (id: string) => ServerConfig | undefined,
    private readonly vault: SecretVault,
    proxyTimeoutMs: number = 60_000,
    // OPTIONAL — see `ProxyPasswordPrompt`. Absent ⇒ today's `?? ""` behavior
    // unchanged (backward-compatible; existing constructions and tests keep
    // working). Only the socks5/http (password-bearing) paths consult it.
    private readonly promptProxyPassword?: ProxyPasswordPrompt
  ) {
    this.proxyTimeoutMs = normalizeProxyTimeoutMs(proxyTimeoutMs);
  }

  public updateProxyTimeout(timeoutMs: number): void {
    this.proxyTimeoutMs = normalizeProxyTimeoutMs(timeoutMs);
  }

  public setJumpHostConnectionFactory(factory: ContextAwareSshFactory): void {
    this.jumpHostFactory = factory;
  }

  public connect(server: ServerConfig): Promise<SshConnection> {
    return this.connectWithContext(server);
  }

  public async connectWithContext(
    server: ServerConfig,
    context?: SshConnectContext
  ): Promise<SshConnection> {
    // `server` may be a host-only alternate-address clone. Capture identity
    // from the live source record at the start and derive its endpoint
    // signature from the original config. SilentAuth checks both before using
    // credentials and before persisting them, so a replacement during any
    // jump-host or alternate-address await cannot inherit this attempt's auth.
    const credentialSource = context?.credentialSource ?? server;
    const credentialRecord = this.serverLookup(credentialSource.id) ?? null;
    const credentialEndpointSignature = this.authFactory.getCredentialEndpointSignature?.(credentialSource, this.serverLookup);
    const hasCredentialGuard = typeof this.authFactory.getCredentialEndpointSignature === "function";
    const interaction = context?.interaction ?? "interactive";
    const signal = context?.signal;
    const isActive = context?.isActive || signal
      ? () => !signal?.aborted && context?.isActive?.() !== false
      : undefined;
    if (!server.proxy) {
      let connection: SshConnection;
      if (!context?.onAuthMessage && !isActive && !context?.interaction && !signal && !hasCredentialGuard) {
        connection = await this.authFactory.connect(server);
      } else {
        connection = await this.authFactory.connect(server, {
          ...(context?.onAuthMessage && { onAuthMessage: context.onAuthMessage }),
          ...(isActive && { isActive }),
          ...(credentialEndpointSignature !== undefined && { credentialEndpointSignature }),
          ...(hasCredentialGuard && { credentialRecord }),
          ...(context?.interaction && { interaction }),
          ...(signal && { signal })
        });
      }
      rememberSshNetworkRoute(
        connection,
        networkRouteIdentity(server, this.serverLookup, new Set<string>(), credentialSource)
      );
      return connection;
    }
    const connection = await this.connectViaProxy(
      server,
      server.proxy,
      context?.proxyVisited ?? new Set<string>(),
      context?.onAuthMessage,
      credentialEndpointSignature,
      credentialRecord,
      credentialSource,
      isActive,
      interaction,
      signal
    );
    if (server.proxy.type !== "ssh") {
      rememberSshNetworkRoute(
        connection,
        networkRouteIdentity(server, this.serverLookup, new Set<string>(), credentialSource)
      );
    }
    return connection;
  }

  private async connectViaProxy(
    server: ServerConfig,
    proxy: ProxyConfig,
    visited: ReadonlySet<string>,
    onAuthMessage?: (text: string) => void,
    credentialEndpointSignature?: string,
    credentialRecord?: ServerConfig | null,
    routeSource: ServerConfig = server,
    isActive?: () => boolean,
    interaction: SshInteractionPolicy = "interactive",
    signal?: AbortSignal
  ): Promise<SshConnection> {
    switch (proxy.type) {
      case "ssh":
        return this.connectViaSshJump(
          server,
          proxy.jumpHostId,
          visited,
          onAuthMessage,
          credentialEndpointSignature,
          credentialRecord,
          routeSource,
          isActive,
          interaction,
          signal
        );
      case "socks5":
        return this.connectViaSocks5(server, proxy, onAuthMessage, credentialEndpointSignature, credentialRecord, isActive, interaction, signal);
      case "http":
        return this.connectViaHttpConnect(server, proxy, onAuthMessage, credentialEndpointSignature, credentialRecord, isActive, interaction, signal);
    }
  }

  private async connectViaSshJump(
    target: ServerConfig,
    jumpHostId: string,
    visited: ReadonlySet<string>,
    onAuthMessage?: (text: string) => void,
    credentialEndpointSignature?: string,
    credentialRecord?: ServerConfig | null,
    routeSource: ServerConfig = target,
    isActive?: () => boolean,
    interaction: SshInteractionPolicy = "interactive",
    signal?: AbortSignal
  ): Promise<SshConnection> {
    const nextVisited = this.addToVisited(visited, target);
    const jumpServer = this.serverLookup(jumpHostId);
    if (!jumpServer) {
      throw new Error(`Jump host server not found (id: ${jumpHostId})`);
    }

    // TELNET (Phase 0, MAJOR-3) — a jump host must speak SSH. The form no longer
    // OFFERS a telnet server here, but the stored id outlives that: a server can
    // be switched to Telnet long after another server named it, and no picker
    // can retract a choice already saved. Without this the chain handed the
    // telnet server to `SilentAuthSshFactory` — a vault read and a password
    // prompt for a host that has no SSH login — and then failed with a raw ssh2
    // handshake error against port 23. Refused BEFORE `connectToJumpHost`, so
    // no credential is ever read or requested.
    const jumpUnsupported = telnetUnsupportedMessage(jumpServer, "Use as an SSH jump host");
    if (jumpUnsupported) {
      throw new Error(jumpUnsupported);
    }
    // ADDRESSLESS (Codex P1 review MAJOR-1) — the same stale-id hazard: a server
    // named as a jump host can go addressless (its device stopped) long after
    // the choice was saved, and no picker can retract a stored id. Refused here,
    // BEFORE `connectToJumpHost`, so no vault read or password prompt happens for
    // a host with no address to connect to.
    const jumpAddressless = addresslessUnavailableMessage(jumpServer);
    if (jumpAddressless) {
      throw new Error(jumpAddressless);
    }

    this.assertNoCircularProxyChain(jumpServer, nextVisited);
    // ALTERNATE HOST (issue #48, PR #67 Codex round 2) — tag a jump-host CONNECTION
    // failure with jump-host provenance so `classifySshConnectionError` labels it
    // `proxy` instead of the raw `tcp`/`dns` of the underlying socket error. The SSH
    // terminal's alternate-host fallback (`SshPty`) excludes the `proxy` stage, so it
    // will NOT retry the target's `altHost` through a jump host that is itself
    // unreachable — both attempts would traverse the same failed hop, wasting a retry
    // and, for unsaved credentials, repeating the pre-connect prompt. A failure that
    // reaches the TARGET transport (below, through an established tunnel) keeps its own
    // `tcp`/`dns` stage and still triggers the fallback, which correctly re-dials the
    // target's alternate address VIA the (working) jump host.
    let jumpConnection: SshConnection;
    try {
      jumpConnection = await this.connectToJumpHost(jumpServer, nextVisited, onAuthMessage, isActive, interaction, signal);
    } catch (error) {
      // Resolver cancellation is controlled; do not replace it with an arbitrary
      // caller reason or turn provider failures into target transport failures.
      if (error instanceof CredentialProviderError) throw error;
      if (error instanceof SshInteractionRequiredError || signal?.aborted) {
        throw signal?.reason ?? error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Jump host connection failed (${jumpServer.name}): ${detail}`, { cause: error });
    }

    // Each auth attempt gets its own TCP tunnel through the jump host.
    const sockFactory = async (): Promise<Duplex> => {
      const s = await jumpConnection.openDirectTcp(target.host, target.port);
      // Pause the tunnel stream to prevent the target's SSH banner from being
      // lost during the async gap before ssh2 attaches its data listeners
      // (vault password lookup, buildConnectConfig, etc.).
      // (A SOCKS5 socket needs more: see takeOverEstablishedSocksSocket.)
      s.pause();
      return s;
    };

    let targetConnection: SshConnection;
    try {
      targetConnection = await this.authFactory.connect(target, {
        sockFactory,
        route: () => jumpConnectionRoute(jumpConnection),
        ...(onAuthMessage && { onAuthMessage }),
        ...(isActive && { isActive }),
        ...(credentialEndpointSignature !== undefined && { credentialEndpointSignature }),
        ...(typeof this.authFactory.getCredentialEndpointSignature === "function" && { credentialRecord }),
        ...(interaction !== "interactive" && { interaction }),
        ...(signal && { signal })
      });
    } catch (error) {
      jumpConnection.dispose();
      throw error;
    }

    const proxiedConnection = new ProxiedSshConnection(
      targetConnection,
      jumpHostCleanup(jumpConnection),
      (listener) => jumpConnection.onClose(listener)
    );
    // The jump connection may be a pooled lease and may have fallen back while
    // opening the target's direct-TCP channel. Snapshot its active route only
    // after the target authentication has successfully opened that channel.
    const jumpRoute = getSshNetworkRoute(jumpConnection) ?? networkRouteIdentity(jumpServer, this.serverLookup);
    rememberSshNetworkRoute(proxiedConnection, {
      kind: "ssh",
      endpoint: networkEndpointIdentity(target, routeSource),
      jump: jumpRoute
    });
    return proxiedConnection;
  }

  private async connectViaSocks5(
    target: ServerConfig,
    proxy: Socks5Proxy,
    onAuthMessage?: (text: string) => void,
    credentialEndpointSignature?: string,
    credentialRecord?: ServerConfig | null,
    isActive?: () => boolean,
    interaction: SshInteractionPolicy = "interactive",
    signal?: AbortSignal
  ): Promise<SshConnection> {
    const resolved = await this.resolveProxyPassword(target, proxy, credentialEndpointSignature, credentialRecord, isActive, interaction, signal);
    const proxyPassword = resolved.password;

    // Track the most recently opened socket so the ProxiedSshConnection wrapper
    // can relay close events from whichever socket backed the successful attempt.
    let lastSock: net.Socket | undefined;

    const sockFactory = async (): Promise<net.Socket> => {
      let socket: net.Socket;
      try {
        ({ socket } = await SocksClient.createConnection({
          proxy: {
            host: proxy.host,
            port: proxy.port,
            type: 5,
            ...(proxy.username && {
              userId: proxy.username,
              password: proxyPassword ?? ""
            })
          },
          command: "connect",
          destination: {
            host: target.host,
            port: target.port
          },
          timeout: this.proxyTimeoutMs
        }));
      } catch (error) {
        // ALTERNATE HOST (issue #48, PR #67 Codex round 4) — a failure ESTABLISHING the
        // SOCKS proxy tunnel (proxy unreachable/refused, or the proxy cannot reach the
        // target) is a PROXY-stage failure, not a target `tcp`/`dns` one. SocksClient
        // surfaces raw `ECONNREFUSED`/`ETIMEDOUT` with no "proxy"/"socks" text, which the
        // reordered `classifySshConnectionError` (concrete errno BEFORE the broad proxy
        // keyword — round 3 P2a) would otherwise label `tcp`, causing `SshPty` to retry
        // the target's `altHost` through the SAME failed proxy (futile, and repeats the
        // proxy/password prompt). Tag it with the structured "Proxy connection failed"
        // marker so it classifies `proxy` (fallback excluded), mirroring the jump-host
        // wrap in connectViaSshJump. Target SSH-handshake failures happen AFTER this
        // sockFactory resolves and keep their own true stage.
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`Proxy connection failed (socks5 ${proxy.host}:${proxy.port}): ${detail}`);
      }

      await takeOverEstablishedSocksSocket(socket, `socks5 ${proxy.host}:${proxy.port}`);
      // `socks` removed its own `error` listener when its handshake ended, and
      // ssh2 attaches one only after the login's async work.
      holdErrorsUntilOwned(socket);

      lastSock = socket;
      return socket;
    };

    const connection = await this.authenticateThroughProxy(
      target,
      proxy,
      resolved,
      sockFactory,
      onAuthMessage,
      credentialEndpointSignature,
      credentialRecord,
      isActive,
      interaction,
      signal
    );
    // lastSock is guaranteed to be defined here: a successful authFactory.connect
    // means sockFactory was called and resolved at least once.
    return new ProxiedSshConnection(connection, socketCleanup(lastSock!), socketCloseRelay(lastSock!));
  }

  private async connectViaHttpConnect(
    target: ServerConfig,
    proxy: HttpConnectProxy,
    onAuthMessage?: (text: string) => void,
    credentialEndpointSignature?: string,
    credentialRecord?: ServerConfig | null,
    isActive?: () => boolean,
    interaction: SshInteractionPolicy = "interactive",
    signal?: AbortSignal
  ): Promise<SshConnection> {
    const resolved = await this.resolveProxyPassword(target, proxy, credentialEndpointSignature, credentialRecord, isActive, interaction, signal);
    const proxyPassword = resolved.password;

    // Track the most recently opened socket so the ProxiedSshConnection wrapper
    // can relay close events from whichever socket backed the successful attempt.
    let lastSock: net.Socket | undefined;

    const sockFactory = async (): Promise<net.Socket> => {
      let socket: net.Socket;
      try {
        socket = await this.httpConnectHandshake(
          proxy.host,
          proxy.port,
          target.host,
          target.port,
          proxy.username,
          proxyPassword
        );
      } catch (error) {
        // ALTERNATE HOST (issue #48, PR #67 Codex round 4) — see the SOCKS wrap in
        // connectViaSocks5. `httpConnectHandshake` rejects with "HTTP CONNECT proxy
        // error: connect ECONNREFUSED …" when the proxy socket is unreachable; the
        // reordered classifier matches that concrete `econnrefused` BEFORE the broad
        // proxy keyword and would label it `tcp`, wrongly triggering the target
        // `altHost` retry through the same dead proxy. Tag proxy-tunnel-establishment
        // failures with the structured "Proxy connection failed" marker so they
        // classify `proxy` (fallback excluded). Target SSH-handshake failures happen
        // after this resolves and are unaffected.
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`Proxy connection failed (http ${proxy.host}:${proxy.port}): ${detail}`);
      }
      lastSock = socket;
      return socket;
    };

    const connection = await this.authenticateThroughProxy(
      target,
      proxy,
      resolved,
      sockFactory,
      onAuthMessage,
      credentialEndpointSignature,
      credentialRecord,
      isActive,
      interaction,
      signal
    );
    // lastSock is guaranteed to be defined here: a successful authFactory.connect
    // means sockFactory was called and resolved at least once.
    return new ProxiedSshConnection(connection, socketCleanup(lastSock!), socketCloseRelay(lastSock!));
  }

  private async authenticateThroughProxy(
    target: ServerConfig,
    proxy: Socks5Proxy | HttpConnectProxy,
    resolved: ResolvedProxyPassword,
    sockFactory: () => Promise<Duplex>,
    onAuthMessage?: (text: string) => void,
    credentialEndpointSignature?: string,
    credentialRecord?: ServerConfig | null,
    isActive?: () => boolean,
    interaction: SshInteractionPolicy = "interactive",
    signal?: AbortSignal
  ): Promise<SshConnection> {
    let connection: SshConnection;
    try {
      connection = await this.authFactory.connect(target, {
        sockFactory,
        route: () => proxyEndpointRoute(proxy),
        ...(onAuthMessage && { onAuthMessage }),
        ...(isActive && { isActive }),
        ...(credentialEndpointSignature !== undefined && { credentialEndpointSignature }),
        ...(typeof this.authFactory.getCredentialEndpointSignature === "function" && { credentialRecord }),
        ...(interaction !== "interactive" && { interaction }),
        ...(signal && { signal })
      });
    } catch (error) {
      // The shared answer may be what failed: the next connect asks afresh.
      resolved.settle?.();
      throw error;
    }
    // The connection succeeded (proxy handshake + ssh auth). Now persist a freshly
    // prompted, save-flagged password — deferred to here so a mistyped first-time
    // secret is never stored before the handshake, and kept OUT of the timing-
    // sensitive sockFactory (setImmediate/resume banner-loss path). Best-effort: a
    // keychain-store failure must not abort an already-established connection.
    if (resolved.storeOnSuccess) {
      await this.persistProxyPasswordIfEndpointUnchanged(target, proxy, credentialRecord ?? undefined, resolved.storeOnSuccess);
    }
    // Settled only after the store, so a connect arriving in between still finds
    // the answer. From here the vault is the source of truth: a password removed
    // from it later is asked for again, not revived from this answer.
    resolved.settle?.();
    return connection;
  }

  /**
   * Stores a first-time proxy password after the connection it authenticated has
   * succeeded, but only if the server STILL names the same authenticated endpoint
   * this connection actually used.
   *
   * The password is keyed by endpoint (`proxyPasswordSecretKey(id, proxy)`,
   * proxyPasswordKeys.ts), so a password can never be read for, or sent to, a
   * different endpoint: this guard is NOT a cross-endpoint safety measure. What it
   * prevents is re-creating a credential for an endpoint the server has since moved
   * AWAY from (an edit or a template apply published a new proxy while this
   * connect was in flight). Storing then would leave an orphaned secret under a key
   * no record uses, which nothing would ever read or delete. So: re-read the live
   * server and store ONLY IF its proxy is still the SAME authenticated endpoint
   * (`isSameAuthenticatedEndpoint`); a live proxy that is undefined, a different
   * endpoint or type, or ssh/none means skip. `connectionProxy` is password-bearing
   * socks5/http (only a username-bearing proxy reaches the prompt/store path), so
   * the comparison is like-for-like. Best-effort: a lookup miss or a keychain-store
   * failure must never abort an already-established connection.
   *
   * The re-read, the check and the store run as ONE critical section under
   * `configMutationLock`, the lock every config writer that publishes a proxy
   * (manual and sync template apply) holds, so no publish can land between the
   * check and the store. `configMutationLock` is not re-entrant, but the connect
   * path is otherwise lock-free (this runs after `authFactory.connect` resolved),
   * so taking it here cannot deadlock. The accepted cost is that a first-time
   * proxy-authenticated connection's password store briefly waits for an in-flight
   * config mutation before the connection object is returned; rare (only the first
   * prompt for a server's proxy) and short.
   */
  private async persistProxyPasswordIfEndpointUnchanged(
    target: ServerConfig,
    connectionProxy: Socks5Proxy | HttpConnectProxy,
    expectedRecord: ServerConfig | undefined,
    storeOnSuccess: { key: string; value: string }
  ): Promise<void> {
    try {
      // Atomic w.r.t. the template apply's clear+publish (which holds the same lock):
      // re-read + endpoint check + store are one critical section, so no apply can
      // interleave between the check passing and the store completing.
      await configMutationLock.runExclusive(async () => {
        const live = this.serverLookup(target.id);
        if (live && live === expectedRecord && isSameAuthenticatedEndpoint(live.proxy, connectionProxy)) {
          await this.vault.store(storeOnSuccess.key, storeOnSuccess.value);
        }
      });
    } catch {
      /* best-effort — a keychain-store failure must not abort an established connection */
    }
  }

  /**
   * Resolve the proxy password at the SAME await point the connect paths used to
   * call `vault.get` (do NOT move — it preserves the documented socket/banner IPC
   * ordering). Realizes the §5.3 per-connect prompt that was assumed-but-unbuilt:
   * a username-bearing proxy whose vault lookup returns nothing consults the
   * optional prompt (when wired). A saved success is NOT stored here — it is
   * returned as a `storeOnSuccess` descriptor and persisted by the caller ONLY
   * after `authFactory.connect` resolves (deferred, post-connect, best-effort),
   * so a mistyped first-time password is never persisted before the handshake
   * (which would lock the proxy out of every later connect). A cancelled prompt
   * aborts every connect sharing it before the proxy handshake. Only an absent
   * prompt dependency or a proxy without a username keeps the old empty-password
   * fallback (`undefined` → `?? ""` downstream).
   */
  private async resolveProxyPassword(
    target: ServerConfig,
    proxy: Socks5Proxy | HttpConnectProxy,
    credentialEndpointSignature?: string,
    credentialRecord?: ServerConfig | null,
    isActive?: () => boolean,
    interaction: SshInteractionPolicy = "interactive",
    signal?: AbortSignal
  ): Promise<ResolvedProxyPassword> {
    if (signal?.aborted || isActive?.() === false) {
      throw signal?.reason ?? new AuthNotJudgedError("SSH connection attempt ended before authentication completed");
    }
    if (!proxy.username) {
      return { password: undefined };
    }
    const stored = await this.vault.get(proxyPasswordSecretKey(target.id, proxy));
    if (signal?.aborted || isActive?.() === false) {
      throw signal?.reason ?? new AuthNotJudgedError("SSH connection attempt ended before authentication completed");
    }
    if (stored !== undefined) {
      return { password: stored };
    }
    if (interaction === "noninteractive") {
      throw new SshInteractionRequiredError("SSH proxy authentication requires a saved password.");
    }
    if (!this.promptProxyPassword) {
      return { password: undefined };
    }
    const shared = this.shareProxyPasswordPrompt(
      target, proxy, this.promptProxyPassword, credentialEndpointSignature, credentialRecord, isActive
    );
    let result: { password: string; save: boolean } | undefined;
    try {
      result = await shared.answer;
    } finally {
      // Cancelled (or the prompt threw): nothing to share, so the next connect asks again.
      if (!result) {
        this.forgetSharedProxyPassword(target.id, shared);
      }
    }
    if (!result) {
      // Server names from inventory can contain control text, and SSH PTYs print
      // this error directly. The terminal already identifies the connection.
      shared.cancellationError ??= new Error("Proxy password entry canceled");
      throw shared.cancellationError;
    }
    if (isActive?.() === false) {
      if (shared.owners.every((owner) => owner?.() === false)) {
        this.forgetSharedProxyPassword(target.id, shared);
      }
      throw new AuthNotJudgedError("SSH connection attempt ended before authentication completed");
    }
    return {
      password: result.password,
      ...(result.save && {
        storeOnSuccess: { key: proxyPasswordSecretKey(target.id, proxy), value: result.password }
      }),
      settle: () => this.forgetSharedProxyPassword(target.id, shared)
    };
  }

  private shareProxyPasswordPrompt(
    target: ServerConfig,
    proxy: Socks5Proxy | HttpConnectProxy,
    prompt: ProxyPasswordPrompt,
    credentialEndpointSignature?: string,
    credentialRecord?: ServerConfig | null,
    isActive?: () => boolean
  ): SharedProxyPasswordAnswer {
    const existing = this.sharedProxyPasswords.get(target.id);
    // Shared only for the same live server record and authenticated endpoint:
    // an edit or template apply can replace the record while a prompt waits.
    if (
      existing &&
      existing.credentialRecord === credentialRecord &&
      existing.credentialEndpointSignature === credentialEndpointSignature &&
      isSameAuthenticatedEndpoint(existing.proxy, proxy)
    ) {
      existing.owners.push(isActive);
      return existing;
    }
    const owners: Array<(() => boolean) | undefined> = [isActive];
    const shared: SharedProxyPasswordAnswer = {
      proxy,
      credentialRecord,
      credentialEndpointSignature,
      owners,
      answer: this.authFactory.promptExclusively(() => promptUntilOwnersInactive((signal) => {
        if (owners.every((owner) => owner?.() === false)) {
          throw new AuthNotJudgedError("SSH connection attempt ended before its prompt opened");
        }
        if (credentialEndpointSignature !== undefined) {
          const live = this.serverLookup(target.id);
          if (
            !live ||
            live !== credentialRecord ||
            this.authFactory.getCredentialEndpointSignature(live, this.serverLookup) !== credentialEndpointSignature
          ) {
            throw new Error("The server configuration changed while connecting; the credential was not sent. Connect again.");
          }
        }
        return prompt(target, proxy, signal);
      }, () => owners))
    };
    this.sharedProxyPasswords.set(target.id, shared);
    return shared;
  }

  private forgetSharedProxyPassword(serverId: string, shared: SharedProxyPasswordAnswer): void {
    // Only our own entry: a newer one for a repointed proxy may have replaced it.
    if (this.sharedProxyPasswords.get(serverId) === shared) {
      this.sharedProxyPasswords.delete(serverId);
    }
  }

  private addToVisited(visited: ReadonlySet<string>, server: ServerConfig): Set<string> {
    if (visited.has(server.id)) {
      throw new Error(`Circular proxy reference detected: ${server.name} (${server.id})`);
    }
    const next = new Set(visited);
    next.add(server.id);
    return next;
  }

  private assertNoCircularProxyChain(server: ServerConfig, visited: ReadonlySet<string>): void {
    const chainVisited = new Set(visited);
    let current = server;

    while (true) {
      if (chainVisited.has(current.id)) {
        throw new Error(
          `Circular proxy reference detected: ${current.name} (${current.id}) is already in the proxy chain`
        );
      }
      chainVisited.add(current.id);

      if (!current.proxy || current.proxy.type !== "ssh") {
        return;
      }

      const jumpServer = this.serverLookup(current.proxy.jumpHostId);
      if (!jumpServer) {
        throw new Error(`Jump host server not found (id: ${current.proxy.jumpHostId})`);
      }
      current = jumpServer;
    }
  }

  private connectToJumpHost(
    jumpServer: ServerConfig,
    visited: ReadonlySet<string>,
    onAuthMessage?: (text: string) => void,
    isActive?: () => boolean,
    interaction: SshInteractionPolicy = "interactive",
    signal?: AbortSignal
  ): Promise<SshConnection> {
    if (this.jumpHostFactory) {
      return this.jumpHostFactory.connectWithContext(jumpServer, {
        proxyVisited: visited,
        ...(onAuthMessage && { onAuthMessage }),
        ...(isActive && { isActive }),
        ...(interaction !== "interactive" && { interaction }),
        ...(signal && { signal })
      });
    }
    if (jumpServer.proxy) {
      return this.connectWithContext(jumpServer, {
        proxyVisited: visited,
        ...(onAuthMessage && { onAuthMessage }),
        ...(isActive && { isActive }),
        ...(interaction !== "interactive" && { interaction }),
        ...(signal && { signal })
      });
    }
    return onAuthMessage || isActive || interaction !== "interactive" || signal
      ? this.authFactory.connect(jumpServer, {
          ...(onAuthMessage && { onAuthMessage }),
          ...(isActive && { isActive }),
          ...(interaction !== "interactive" && { interaction }),
          ...(signal && { signal })
        })
      : this.authFactory.connect(jumpServer);
  }

  private httpConnectHandshake(
    proxyHost: string,
    proxyPort: number,
    targetHost: string,
    targetPort: number,
    username?: string,
    password?: string
  ): Promise<net.Socket> {
    // Strip CR/LF to prevent HTTP header injection
    const safeHost = targetHost.replace(/[\r\n]/g, "");
    let request = `CONNECT ${safeHost}:${targetPort} HTTP/1.1\r\nHost: ${safeHost}:${targetPort}\r\n`;
    if (username) {
      const safeUser = username.replace(/[\r\n]/g, "");
      const credentials = Buffer.from(`${safeUser}:${password ?? ""}`).toString("base64");
      request += `Proxy-Authorization: Basic ${credentials}\r\n`;
    }
    request += "\r\n";

    return new Promise((resolve, reject) => {
      // One settlement, whichever event ends the handshake first. Each listener
      // attached below registers its removal here, so failure and handoff
      // detach exactly the same set. The connect callback needs no entry: it
      // has fired before any response can arrive, and a destroyed socket never
      // connects.
      let settled = false;
      const detachers: Array<() => void> = [];

      const socket = net.createConnection(proxyPort, proxyHost, () => {
        socket.write(request);
      });

      const detachHandshake = (): void => {
        socket.setTimeout(0);
        for (const detach of detachers.splice(0)) {
          detach();
        }
      };

      const fail = (error: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        detachHandshake();
        socket.destroy();
        reject(error);
      };

      const handOff = (trailing: Buffer): void => {
        settled = true;
        // Stop flowing before removing the parser: otherwise unshifted bytes
        // (or a later read) can be discarded before ssh2 takes over.
        socket.pause();
        detachHandshake();
        if (trailing.length > 0) {
          socket.unshift(trailing);
        }
        holdErrorsUntilOwned(socket);
        resolve(socket);
      };

      let responseData = Buffer.alloc(0);
      const onData = (chunk: Buffer): void => {
        responseData = Buffer.concat([responseData, chunk]);

        const headerEnd = responseData.indexOf("\r\n\r\n");
        const headerSize = headerEnd === -1 ? responseData.length : headerEnd + 4;
        if (headerSize > MAX_HTTP_RESPONSE_SIZE) {
          fail(new Error("HTTP CONNECT proxy response too large"));
          return;
        }

        if (headerEnd === -1) {
          return; // Headers not complete yet
        }

        const statusLine = responseData.subarray(0, responseData.indexOf("\r\n")).toString("latin1");
        const statusCode = parseInt(statusLine.split(" ")[1], 10);
        if (statusCode !== 200) {
          fail(new Error(`HTTP CONNECT proxy returned status ${statusCode}: ${statusLine}`));
          return;
        }
        // Return the raw tunnel bytes, without a lossy text round trip.
        handOff(responseData.subarray(headerEnd + 4));
      };
      // A proxy that hangs up before a complete header sends nothing more, and
      // the idle timer cannot rescue it: a closed socket's timer is cleared. So
      // without these the handshake, and the login waiting on it, never settles.
      const onClosedEarly = (): void => {
        fail(new Error("HTTP CONNECT proxy closed the connection before completing its response"));
      };
      const onError = (error: Error): void => {
        fail(new Error(`HTTP CONNECT proxy error: ${error.message}`));
      };
      const onTimeout = (): void => {
        fail(new Error("HTTP CONNECT proxy handshake timed out"));
      };

      socket.on("data", onData);
      detachers.push(() => socket.removeListener("data", onData));
      socket.on("end", onClosedEarly);
      detachers.push(() => socket.removeListener("end", onClosedEarly));
      socket.on("close", onClosedEarly);
      detachers.push(() => socket.removeListener("close", onClosedEarly));
      socket.on("error", onError);
      detachers.push(() => socket.removeListener("error", onError));
      socket.setTimeout(this.proxyTimeoutMs, onTimeout);
      detachers.push(() => socket.removeListener("timeout", onTimeout));
    });
  }
}
