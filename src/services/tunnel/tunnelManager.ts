import * as net from "node:net";
import { randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import type { ActiveTunnel, ResolvedTunnelConnectionMode, ServerConfig, TunnelProfile, TunnelType } from "../../models/config";
import {
  resolveTunnelLocalBindAddress,
  resolveTunnelLocalTargetIP,
  resolveTunnelRemoteBindAddress,
  resolveTunnelType
} from "../../models/config";
import { normalizeBoundedNumber } from "../../utils/helpers";
import { isFatalToSshConnection } from "../ssh/channelErrors";
import type { SshConnection, SshFactory } from "../ssh/contracts";
import { getSshNetworkRoute, networkRouteIdentity, networkRoutesOverlap, type NetworkRouteIdentity } from "../ssh/sshNetworkRoute";
import { DEFAULT_CLOSE_ANSWER_TIMEOUT_MS, DEFAULT_CLOSE_LINGER_MS, joinStreams, type JoinedStreams } from "./joinStreams";
import { handleSocks5Handshake, sendSocks5Failure, sendSocks5Success, Socks5HandshakeAbortedError } from "./socks5";

export type TunnelEvent =
  | { type: "started"; tunnel: ActiveTunnel }
  | { type: "traffic"; tunnelId: string; bytesIn: number; bytesOut: number }
  | {
      type: "stopped";
      tunnelId: string;
      tunnel: ActiveTunnel;
      retiredReverseBind?: {
        fenceId: string;
        routeIdentity: NetworkRouteIdentity;
        remotePort: number;
        settled: Promise<void>;
        allocatedPort?: Promise<number | undefined>;
      };
    }
  | { type: "error"; tunnelId?: string; message: string; error?: unknown };

type TunnelListener = (event: TunnelEvent) => unknown;

/**
 * stop() swept the tunnel while it was still connecting. start() rejects with
 * this rather than report a tunnel that no longer exists as started; the stop
 * was asked for, so callers treat it as a cancel, not a failure.
 */
export class TunnelStoppedError extends Error {
  public constructor(profileName: string) {
    super(`Tunnel ${profileName} was stopped while connecting`);
    this.name = "TunnelStoppedError";
  }
}

export class TunnelStartCancelledError extends Error {
  public constructor(profileName: string) {
    super(`Tunnel ${profileName} start was canceled`);
    this.name = "TunnelStartCancelledError";
  }
}

interface ActiveTunnelRuntime {
  active: ActiveTunnel;
  profile: TunnelProfile;
  serverConfig: ServerConfig;
  listenerServer?: net.Server;
  sockets: Set<net.Socket>;
  /** Every client joined to its channel, until both sides are gone; stop() tears them down. */
  pairs: Set<JoinedStreams>;
  sshConnections: Set<SshConnection>;
  sharedConnection?: SshConnection;
  pendingSharedConnection?: Promise<SshConnection>;
  reverseUnsubscribe?: () => void;
  reverseBindAddr?: string;
  reverseBindPort?: number;
  pendingReverseBind?: {
    routeIdentity: NetworkRouteIdentity;
    bindPort: number;
    released: Promise<void>;
    release: () => void;
    allocatedPort?: Promise<number | undefined>;
    allocate?: (port: number | undefined) => void;
  };
  isStopping: boolean;
  /** Called by stop(): a start still waiting on the server bounds that wait from then on. */
  onStop?: () => void;
}

function listen(server: net.Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function waitForConnectionClose(connection: SshConnection): Promise<void> {
  return new Promise<void>((resolve) => {
    let unsubscribe: (() => void) | undefined;
    let closed = false;
    const finish = (): void => {
      if (closed) {
        return;
      }
      closed = true;
      unsubscribe?.();
      resolve();
    };
    unsubscribe = connection.onClose(finish);
    if (closed) {
      unsubscribe?.();
    }
  });
}

interface ForwardWaitEntry {
  routeIdentity: NetworkRouteIdentity;
  bindPort: number;
  promise: Promise<void>;
}

interface ForwardWaitMatch {
  key: string;
  entry: ForwardWaitEntry;
}

/**
 * How long a start stopped mid-request waits for the server to answer that
 * request, and then to withdraw a forward it granted too late. Bounded
 * because a start's caller is waiting on it and ssh2 has no timeout for
 * either (issue #184). These two phases bound only the stopped start itself.
 * A replacement start additionally waits on the retired transport and on the
 * cross-window reverse-bind fence until refusal, withdrawal or transport
 * close; that wait has no timer (another lease can keep the transport open)
 * and ends only when the user cancels or the start is stopped.
 */
const LATE_FORWARD_CANCEL_TIMEOUT_MS = 5_000;
// Bound an unanswered ssh2 unforward request so Stop and bulk cleanup finish.
const REVERSE_STOP_CANCEL_TIMEOUT_MS = 1_000;

/** Whether `work` fulfilled within `timeoutMs`; false if it rejected or is still pending. */
async function fulfilledWithin(work: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then(
        () => true,
        () => false
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function normalizeSocks5HandshakeTimeoutMs(timeoutMs: number): number {
  return normalizeBoundedNumber(timeoutMs, 10_000, 2_000, 60_000);
}

/** One tunnel client and the SSH resources opened on its behalf. */
interface TunnelClient {
  /** The client has left, or its tunnel is stopping — nothing more should be opened for it. */
  gone(): boolean;
  /**
   * Gives the client its isolated connection, to be disposed with it. Returns
   * false, having disposed the connection already, when the client is gone.
   */
  own(connection: SshConnection): boolean;
  /**
   * Disposes the connection the client owns. Idempotent. The socket stays
   * tracked until it has actually closed.
   */
  release(): void;
  /**
   * The client is joined to its channel: from now on the channel, not the
   * socket, says when the client's connection can go. A socket can close
   * cleanly while its channel is still writing out the client's last bytes,
   * and disposing an isolated connection then would cut them off; and once
   * the channel is done, the socket still draining to the client no longer
   * needs it.
   */
  joined(): void;
}

/**
 * Watches a client from the moment it arrives, not from when its stream is up.
 * Connecting can take seconds — a jump-host hop, a password or 2FA prompt — and
 * the client can leave, or stop() destroy it, meanwhile. A 'close' that fired
 * before anyone listened is never seen again: listeners attached once the
 * stream was up missed it, and the connection that finished afterwards stayed
 * open for good, holding the pooled jump-host lease under an isolated one so
 * the bastion was never idle-evicted. Listening from arrival also keeps a
 * client's reset from surfacing as an unhandled 'error'.
 */
function trackClient(runtime: ActiveTunnelRuntime, socket: net.Socket): TunnelClient {
  let released = false;
  let joined = false;
  let owned: SshConnection | undefined;
  const gone = (): boolean => released || socket.destroyed || runtime.isStopping;
  const release = (): void => {
    if (released) {
      return;
    }
    released = true;
    if (owned) {
      runtime.sshConnections.delete(owned);
      owned.dispose();
    }
  };
  const left = (): void => {
    if (!joined) {
      release();
    }
  };
  socket.on("error", left);
  socket.on("close", left);
  // Tracked until it is actually closed, not until it is released: a socket
  // whose channel has gone may still be flushing its last bytes to the client,
  // and stop() must still be able to reach it — the listener cannot close
  // around a socket it was never told to destroy.
  socket.once("close", () => runtime.sockets.delete(socket));
  return {
    gone,
    own(connection) {
      if (gone()) {
        connection.dispose();
        release();
        return false;
      }
      owned = connection;
      runtime.sshConnections.add(connection);
      return true;
    },
    release,
    joined() {
      joined = true;
    }
  };
}

export class TunnelManager {
  private readonly listeners = new Set<TunnelListener>();
  private readonly activeTunnels = new Map<string, ActiveTunnelRuntime>();
  private readonly activeByProfile = new Map<string, string>();
  private readonly pendingStarts = new Map<string, { tunnelId: string; promise: Promise<ActiveTunnel> }>();
  private readonly reportedPromptCancellations = new WeakSet<Error>();
  /**
   * Per remote bind: tracks only the remote-forward phase, after login. A
   * stopped start may still be authenticating, but a replacement for the same
   * bind must wait for this request to settle.
   */
  private readonly forwardRequests = new Map<string, ForwardWaitEntry>();
  /** A pending cancellation or retired transport may still own a server-wide bind. */
  private readonly retiredForwardTransports = new Map<string, ForwardWaitEntry>();
  /** Only explicitly discarded candidates are quiet; a superseded transport may still be in use. */
  private readonly intentionallyDiscardedSharedConnections = new WeakSet<SshConnection>();
  private trafficTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private socks5HandshakeTimeoutMs: number;
  private readonly closeLingerMs: number;
  private readonly closeAnswerTimeoutMs: number;

  public constructor(
    // The pool, in production: `retire` takes the transport a lease rides out
    // of reuse without closing it under the leases already on it.
    private readonly sharedFactory: SshFactory & { retire?(lease: SshConnection): Promise<void> | undefined },
    private readonly isolatedFactory: SshFactory,
    socks5HandshakeTimeoutMs: number = 10_000,
    private readonly serverLookup?: (id: string) => ServerConfig | undefined,
    options: { closeLingerMs?: number; closeAnswerTimeoutMs?: number } = {}
  ) {
    this.closeLingerMs = options.closeLingerMs ?? DEFAULT_CLOSE_LINGER_MS;
    this.closeAnswerTimeoutMs = options.closeAnswerTimeoutMs ?? DEFAULT_CLOSE_ANSWER_TIMEOUT_MS;
    this.socks5HandshakeTimeoutMs = normalizeSocks5HandshakeTimeoutMs(socks5HandshakeTimeoutMs);
  }

  public updateSocks5HandshakeTimeout(timeoutMs: number): void {
    this.socks5HandshakeTimeoutMs = normalizeSocks5HandshakeTimeoutMs(timeoutMs);
  }

  public onDidChange(listener: TunnelListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public getActiveTunnelId(profileId: string): string | undefined {
    return this.activeByProfile.get(profileId);
  }

  /**
   * Undoes a failed start's registration. Only its own: a start stopped while
   * connecting fails after stop() let the profile start again, and dropping
   * that newer tunnel's mapping would hide it from start(), which would then
   * open a second tunnel for the profile.
   */
  private unregisterFailedStart(activeTunnel: ActiveTunnel): void {
    this.activeTunnels.delete(activeTunnel.id);
    if (this.activeByProfile.get(activeTunnel.profileId) === activeTunnel.id) {
      this.activeByProfile.delete(activeTunnel.profileId);
    }
  }

  public async start(
    profile: TunnelProfile,
    serverConfig: ServerConfig,
    options?: {
      connectionMode?: ResolvedTunnelConnectionMode;
      beforeReverseForward?: (routeIdentity: NetworkRouteIdentity, isStopping: () => boolean) => Promise<void>;
    }
  ): Promise<ActiveTunnel> {
    const pending = this.pendingStarts.get(profile.id);
    if (pending) {
      return pending.promise;
    }
    const existingActiveId = this.activeByProfile.get(profile.id);
    if (existingActiveId) {
      const runtime = this.activeTunnels.get(existingActiveId);
      if (runtime) {
        return runtime.active;
      }
    }

    const tunnelType = resolveTunnelType(profile);

    const activeTunnel: ActiveTunnel = {
      id: randomUUID(),
      profileId: profile.id,
      serverId: serverConfig.id,
      localPort: profile.localPort,
      remoteIP: profile.remoteIP,
      remotePort: profile.remotePort,
      startedAt: Date.now(),
      bytesIn: 0,
      bytesOut: 0,
      connectionMode: options?.connectionMode ?? "isolated",
      tunnelType,
      remoteBindAddress: profile.remoteBindAddress,
      localTargetIP: profile.localTargetIP,
      localBindAddress: profile.localBindAddress
    };

    let startPromise: Promise<ActiveTunnel>;
    switch (tunnelType) {
      case "local":
        startPromise = this.startLocal(profile, serverConfig, activeTunnel);
        break;
      case "reverse":
        startPromise = this.startReverse(profile, serverConfig, activeTunnel, options?.beforeReverseForward);
        break;
      case "dynamic":
        startPromise = this.startDynamic(profile, serverConfig, activeTunnel);
        break;
    }
    const entry = { tunnelId: activeTunnel.id, promise: startPromise };
    this.pendingStarts.set(profile.id, entry);
    try {
      return await startPromise;
    } finally {
      if (this.pendingStarts.get(profile.id) === entry) {
        this.pendingStarts.delete(profile.id);
      }
    }
  }

  public async stop(activeTunnelId: string): Promise<void> {
    const runtime = this.activeTunnels.get(activeTunnelId);
    if (!runtime) {
      return;
    }
    runtime.isStopping = true;
    runtime.onStop?.();
    if (this.pendingStarts.get(runtime.profile.id)?.tunnelId === activeTunnelId) {
      this.pendingStarts.delete(runtime.profile.id);
    }
    this.activeByProfile.delete(runtime.profile.id);
    this.activeTunnels.delete(activeTunnelId);

    let retiredReverseBind: Extract<TunnelEvent, { type: "stopped" }>["retiredReverseBind"];
    // Cancel reverse forwarding on the remote side
    if (runtime.reverseUnsubscribe) {
      runtime.reverseUnsubscribe();
    }
    const pendingBind = runtime.pendingReverseBind;
    if (pendingBind) {
      retiredReverseBind = {
        fenceId: activeTunnelId,
        routeIdentity: pendingBind.routeIdentity,
        remotePort: pendingBind.bindPort,
        settled: pendingBind.released,
        ...(pendingBind.allocatedPort ? { allocatedPort: pendingBind.allocatedPort } : {})
      };
    }
    if (runtime.reverseBindAddr !== undefined && runtime.reverseBindPort !== undefined && runtime.sharedConnection) {
      const connection = runtime.sharedConnection;
      const route = getSshNetworkRoute(connection) ?? networkRouteIdentity(runtime.serverConfig, this.serverLookup);
      let releasePendingCancel!: () => void;
      const pendingCancel = new Promise<void>((resolve) => {
        releasePendingCancel = resolve;
      });
      // Publish before awaiting ssh2: a new start must not reuse this bind
      // while its withdrawal is still queued on the pooled transport.
      this.holdRetiredForwardTransport(route, runtime.reverseBindPort, pendingCancel);
      let cancellation: Promise<void> | undefined;
      let canceled = false;
      try {
        cancellation = connection.cancelForwardIn(runtime.reverseBindAddr, runtime.reverseBindPort);
        canceled = await fulfilledWithin(cancellation, REVERSE_STOP_CANCEL_TIMEOUT_MS);
      } catch {
        // Best effort — connection may already be closed.
      }
      try {
        if (!canceled) {
          // A pooled lease can be disposed while other users keep the transport
          // alive. Retire it so a replacement cannot reuse an unresolved bind.
          const settled = this.retireForwardTransport(route, runtime.reverseBindPort, connection, cancellation);
          retiredReverseBind = {
            fenceId: activeTunnelId,
            routeIdentity: route,
            remotePort: runtime.reverseBindPort,
            settled
          };
        }
      } finally {
        releasePendingCancel();
      }
    }

    for (const pair of runtime.pairs) {
      pair.destroy();
    }
    for (const socket of runtime.sockets) {
      socket.destroy();
    }
    for (const sshConnection of runtime.sshConnections) {
      sshConnection.dispose();
    }
    runtime.sharedConnection = undefined;
    if (runtime.listenerServer) {
      await closeServer(runtime.listenerServer);
    }
    const pendingTimer = this.trafficTimers.get(activeTunnelId);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.trafficTimers.delete(activeTunnelId);
      this.emit({
        type: "traffic",
        tunnelId: activeTunnelId,
        bytesIn: runtime.active.bytesIn,
        bytesOut: runtime.active.bytesOut
      });
    }
    await this.emitAndWait({ type: "stopped", tunnelId: activeTunnelId, tunnel: runtime.active, retiredReverseBind });
  }

  public async stopAll(): Promise<void> {
    // A failed stopped listener must not let shutdown unsubscribe while a
    // sibling stop is still waiting to publish its reverse-bind fence.
    const results = await Promise.allSettled([...this.activeTunnels.keys()].map((activeId) => this.stop(activeId)));
    const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failure) {
      throw failure.reason;
    }
  }

  // ---------- Local forwarding (-L) ----------

  private async startLocal(
    profile: TunnelProfile,
    serverConfig: ServerConfig,
    activeTunnel: ActiveTunnel
  ): Promise<ActiveTunnel> {
    const listenerServer = net.createServer((socket) => {
      void this.handleLocalSocket(activeTunnel.id, socket);
    });
    listenerServer.on("error", (error) => {
      this.emit({
        type: "error",
        tunnelId: activeTunnel.id,
        message: `Tunnel ${profile.name} listener failed`,
        error
      });
    });

    await listen(listenerServer, profile.localPort, resolveTunnelLocalBindAddress(profile));
    const runtime: ActiveTunnelRuntime = {
      active: activeTunnel,
      profile,
      serverConfig,
      listenerServer,
      sockets: new Set(),
      pairs: new Set(),
      sshConnections: new Set(),
      isStopping: false
    };
    this.activeTunnels.set(activeTunnel.id, runtime);
    this.activeByProfile.set(profile.id, activeTunnel.id);

    // Eagerly establish shared SSH connection so auth (including 2FA)
    // happens at tunnel start time, not on first client connect.
    if (activeTunnel.connectionMode === "shared") {
      try {
        await this.getOrCreateSharedConnection(runtime, activeTunnel.id);
      } catch (error) {
        // Auth failed or was canceled, or stop() swept the tunnel meanwhile —
        // tear down the listener (a second close after stop() is harmless)
        this.unregisterFailedStart(activeTunnel);
        await closeServer(listenerServer);
        throw error;
      }
    }

    this.emit({ type: "started", tunnel: activeTunnel });
    return activeTunnel;
  }

  private async handleLocalSocket(activeTunnelId: string, socket: net.Socket): Promise<void> {
    const runtime = this.activeTunnels.get(activeTunnelId);
    if (!runtime) {
      socket.destroy();
      return;
    }
    runtime.sockets.add(socket);
    const client = trackClient(runtime, socket);
    let sshConnection: SshConnection | undefined;
    const useSharedConnection = runtime.active.connectionMode === "shared";
    try {
      if (useSharedConnection) {
        sshConnection = await this.getOrCreateSharedConnection(runtime, activeTunnelId);
      } else {
        sshConnection = await this.isolatedFactory.connect(runtime.serverConfig);
        if (!client.own(sshConnection)) {
          return;
        }
      }
      const remoteStream = await sshConnection.openDirectTcp(runtime.profile.remoteIP, runtime.profile.remotePort);
      if (client.gone()) {
        // Opened for a client that has already left: nothing else would close it.
        remoteStream.destroy();
        client.release();
        return;
      }

      client.joined();
      this.joinClient(runtime, activeTunnelId, socket, remoteStream, client.release);
    } catch (error) {
      // Only a dead transport justifies tearing down the shared connection. A
      // channel-open refusal means the remote could not reach THIS destination;
      // disposing on it would kill every other stream currently multiplexed on
      // the tunnel and force the next request to re-authenticate (password/2FA).
      if (
        useSharedConnection
        && sshConnection
        && runtime.sharedConnection === sshConnection
        && isFatalToSshConnection(error)
      ) {
        runtime.sharedConnection = undefined;
        runtime.sshConnections.delete(sshConnection);
        sshConnection.dispose();
      }
      // A client that already left, or a tunnel being stopped, has no one
      // waiting on this connection — and its own release may be what failed it.
      if (!client.gone() && this.shouldReportClientError(error)) {
        this.emit({
          type: "error",
          tunnelId: activeTunnelId,
          message: `Tunnel ${runtime.profile.name} failed to proxy connection`,
          error
        });
      }
      socket.destroy();
      client.release();
    }
  }

  // ---------- Reverse forwarding (-R) ----------

  private async startReverse(
    profile: TunnelProfile,
    serverConfig: ServerConfig,
    activeTunnel: ActiveTunnel,
    beforeReverseForward?: (routeIdentity: NetworkRouteIdentity, isStopping: () => boolean) => Promise<void>
  ): Promise<ActiveTunnel> {
    // Reverse tunnels always use shared mode (need a persistent SSH connection)
    activeTunnel.connectionMode = "shared";

    const runtime: ActiveTunnelRuntime = {
      active: activeTunnel,
      profile,
      serverConfig,
      sockets: new Set(),
      pairs: new Set(),
      sshConnections: new Set(),
      isStopping: false
    };
    this.activeTunnels.set(activeTunnel.id, runtime);
    this.activeByProfile.set(profile.id, activeTunnel.id);

    try {
      const bindAddr = resolveTunnelRemoteBindAddress(profile);
      const bindPort = profile.remotePort;
      // OpenSSH may widen a requested address (GatewayPorts), and wildcard
      // addresses overlap specific listeners. Keep uncertain barriers scoped
      // to overlapping SSH endpoint aliases on the same route and port; bindAddr
      // remains part of forward/cancel calls.
      const bindKey = (route: NetworkRouteIdentity, port: number): string => JSON.stringify([route, port]);
      let routeIdentity!: NetworkRouteIdentity;
      let requestKey: string | undefined;
      let requestOver: (() => void) | undefined;
      let thisRequest: ForwardWaitEntry | undefined;
      let sshConnection: SshConnection;
      let allocatedPort: number;
      try {
        while (true) {
          if (runtime.isStopping) {
            throw new TunnelStoppedError(profile.name);
          }
          const candidate = await this.getOrCreateSharedConnection(runtime, activeTunnel.id);
          if (runtime.isStopping) {
            // getOrCreateSharedConnection registered the candidate before its
            // caller resumed, so stop() already released it in this case.
            throw new TunnelStoppedError(profile.name);
          }
          // A pool entry is keyed by server ID and can outlive edits to any
          // jump host in its proxy chain. Only the candidate's captured route
          // tells us which remote bind namespace this lease can affect.
          const candidateRouteIdentity =
            getSshNetworkRoute(candidate) ?? networkRouteIdentity(runtime.serverConfig, this.serverLookup);
          if (beforeReverseForward) {
            try {
              await beforeReverseForward(candidateRouteIdentity, () => runtime.isStopping);
            } catch (error) {
              runtime.sshConnections.delete(candidate);
              if (runtime.sharedConnection === candidate) {
                runtime.sharedConnection = undefined;
              }
              candidate.dispose();
              throw error;
            }
            if (runtime.isStopping) {
              throw new TunnelStoppedError(profile.name);
            }
          }
          const candidateRequestKey = bindKey(candidateRouteIdentity, bindPort);
          const retiredTransport = this.findOverlappingForwardWait(
            this.retiredForwardTransports,
            candidateRouteIdentity,
            bindPort
          );
          if (retiredTransport) {
            // Retirement can begin while this start is authenticating. Drop
            // the candidate lease before waiting so it cannot keep the old
            // transport alive and preserve the bind conflict.
            runtime.sshConnections.delete(candidate);
            if (runtime.sharedConnection === candidate) {
              runtime.sharedConnection = undefined;
            }
            this.discardSharedConnection(candidate);
            await this.waitForForwardWait(runtime, retiredTransport.entry.promise);
            if (this.retiredForwardTransports.get(retiredTransport.key) === retiredTransport.entry) {
              this.retiredForwardTransports.delete(retiredTransport.key);
            }
            continue;
          }
          const competingRequest = this.findOverlappingForwardWait(
            this.forwardRequests,
            candidateRouteIdentity,
            bindPort
          );
          if (competingRequest) {
            // Another start can reach its forward phase while this one logs
            // in. Drop our lease before waiting so a predecessor can retire
            // its transport without leaving this start pinned to it.
            runtime.sshConnections.delete(candidate);
            if (runtime.sharedConnection === candidate) {
              runtime.sharedConnection = undefined;
            }
            this.discardSharedConnection(candidate);
            if (runtime.isStopping) {
              throw new TunnelStoppedError(profile.name);
            }
            await this.waitForForwardWait(runtime, competingRequest.entry.promise);
            if (runtime.isStopping) {
              throw new TunnelStoppedError(profile.name);
            }
            continue;
          }

          sshConnection = candidate;
          routeIdentity = candidateRouteIdentity;
          requestKey = candidateRequestKey;
          const requestPromise = new Promise<void>((resolve) => {
            requestOver = resolve;
          });
          thisRequest = {
            routeIdentity,
            bindPort,
            promise: requestPromise
          };
          this.forwardRequests.set(requestKey, thisRequest);
          break;
        }
        // The start holds the connection itself while the forward is requested,
        // out of stop()'s reach. Released under the request, a pooled lease
        // leaves the connection open for its other leases, and a forward granted
        // afterwards would stay bound on it with nothing left to withdraw it: the
        // tunnel's next start would fail as already bound until that connection
        // closed. So the forward's outcome decides what happens to it here.
        runtime.sshConnections.delete(sshConnection);
        let releasePendingBind!: () => void;
        const released = new Promise<void>((resolve) => { releasePendingBind = resolve; });
        let allocatePendingBind!: (port: number | undefined) => void;
        const allocatedPortResult = bindPort === 0
          ? new Promise<number | undefined>((resolve) => { allocatePendingBind = resolve; })
          : undefined;
        const pendingBind = {
          routeIdentity,
          bindPort,
          released,
          release: releasePendingBind,
          allocatedPort: allocatedPortResult,
          allocate: bindPort === 0 ? allocatePendingBind : undefined
        };
        runtime.pendingReverseBind = pendingBind;
        const outcome = await this.requestForward(runtime, sshConnection, bindAddr, bindPort);
        if ("abandoned" in outcome) {
          // Stopped, and the server has not answered: no telling whether it
          // will still grant the forward. Retire it from reuse and hold a
          // replacement until refusal proves no bind was acquired, or the
          // transport closes. A late port-zero grant moves the uncertain bind
          // barrier to its allocated port so another automatic allocation can proceed.
          if (bindPort === 0) {
            const settled = this.retireUnknownPortForwardTransport(routeIdentity, sshConnection, outcome.lateOutcome);
            void settled.then(pendingBind.release);
            void outcome.lateOutcome.then((late) => {
              pendingBind.allocate?.("port" in late ? late.port : undefined);
            });
          } else {
            const settled = this.retireForwardTransport(routeIdentity, bindPort, sshConnection, outcome.lateRefusal);
            void settled.then(pendingBind.release);
          }
          void outcome.lateRefusal.then(pendingBind.release);
          sshConnection.dispose();
          throw new TunnelStoppedError(profile.name);
        }
        if ("error" in outcome) {
          pendingBind.allocate?.(undefined);
          pendingBind.release();
          // Refused, or stopped meanwhile: discard this start and do not let
          // its expected close be reported as an unexpected shared-transport loss.
          if (runtime.sharedConnection === sshConnection) {
            runtime.sharedConnection = undefined;
          }
          this.discardSharedConnection(sshConnection);
          throw runtime.isStopping ? new TunnelStoppedError(profile.name) : outcome.error;
        }
        allocatedPort = outcome.port;
        if (runtime.isStopping) {
          pendingBind.allocate?.(allocatedPort);
          // Granted after stop(): withdraw it, then let the connection go, and
          // do not announce a tunnel that is gone. A withdrawal refused or not
          // answered may leave the bind on a transport other leases keep open.
          // Retire it from reuse and hold a replacement until withdrawal is
          // confirmed or the old transport closes and releases that bind.
          const cancellation = Promise.resolve().then(() => sshConnection.cancelForwardIn(bindAddr, allocatedPort));
          const withdrawn = await fulfilledWithin(cancellation, LATE_FORWARD_CANCEL_TIMEOUT_MS);
          if (!withdrawn) {
            const settled = this.retireForwardTransport(routeIdentity, allocatedPort, sshConnection, cancellation);
            void settled.then(pendingBind.release);
            void cancellation.then(pendingBind.release, () => {});
          } else {
            pendingBind.release();
          }
          sshConnection.dispose();
          throw new TunnelStoppedError(profile.name);
        }
        runtime.pendingReverseBind = undefined;
        pendingBind.release();
      } finally {
        requestOver?.();
        if (requestKey && thisRequest && this.forwardRequests.get(requestKey) === thisRequest) {
          this.forwardRequests.delete(requestKey);
        }
      }
      runtime.sshConnections.add(sshConnection);

      runtime.reverseBindAddr = bindAddr;
      runtime.reverseBindPort = allocatedPort;

      // Update the active tunnel's remotePort if the server allocated a different port
      if (allocatedPort !== bindPort && bindPort === 0) {
        activeTunnel.remotePort = allocatedPort;
      }

      // Listen for incoming TCP connections from the remote side
      const unsubscribe = sshConnection.onTcpConnection((info, accept, reject) => {
        if (info.destPort !== allocatedPort || runtime.isStopping) {
          reject();
          return;
        }
        this.handleReverseConnection(activeTunnel.id, accept, reject);
      });
      runtime.reverseUnsubscribe = unsubscribe;
    } catch (error) {
      this.unregisterFailedStart(activeTunnel);
      throw error;
    }

    this.emit({ type: "started", tunnel: activeTunnel });
    return activeTunnel;
  }

  /**
   * The forward request's outcome — or "abandoned" once stop() has come and
   * the server has still not answered within the bound. ssh2's request has no
   * timeout of its own, and a stopped start holds a lease stop() cannot reach:
   * it must not wait on the server for ever.
   */
  private async requestForward(
    runtime: ActiveTunnelRuntime,
    connection: SshConnection,
    bindAddr: string,
    bindPort: number
  ): Promise<
    | { port: number }
    | { error: unknown }
    | { abandoned: true; lateRefusal: Promise<void>; lateOutcome: Promise<{ port: number } | { error: unknown }> }
  > {
    const request = Promise.resolve()
      .then(() => connection.requestForwardIn(bindAddr, bindPort))
      .then(
        (port) => ({ port }),
        (error: unknown) => ({ error })
      );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abandoned = new Promise<"abandoned">((resolve) => {
      const startClock = (): void => {
        timer = setTimeout(() => resolve("abandoned"), LATE_FORWARD_CANCEL_TIMEOUT_MS);
      };
      if (runtime.isStopping) {
        startClock();
      } else {
        runtime.onStop = startClock;
      }
    });
    try {
      const outcome = await Promise.race([request, abandoned]);
      if (outcome !== "abandoned") {
        return outcome;
      }
      const lateRefusal = new Promise<void>((resolve) => {
        // Refusal proves no remote bind exists. A late grant or no answer
        // leaves this signal pending so the close barrier remains in force.
        void request.then((lateOutcome) => {
          if ("error" in lateOutcome) {
            resolve();
          }
        });
      });
      return {
        abandoned: true,
        lateRefusal,
        lateOutcome: request
      };
    } finally {
      runtime.onStop = undefined;
      clearTimeout(timer);
    }
  }

  private retireForwardTransport(
    routeIdentity: NetworkRouteIdentity,
    bindPort: number,
    connection: SshConnection,
    lateRelease?: Promise<unknown>
  ): Promise<void> {
    const closed = this.sharedFactory.retire?.(connection) ?? waitForConnectionClose(connection);
    // Keep the transport retired, but let proof that this bind is gone release
    // it while existing leases keep the old connection alive.
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const settled = this.holdRetiredForwardTransport(routeIdentity, bindPort, barrier);
    const release = (): void => releaseBarrier();
    void closed.then(release, () => {});
    void lateRelease?.then(release, () => {});
    return settled;
  }

  private retireUnknownPortForwardTransport(
    routeIdentity: NetworkRouteIdentity,
    connection: SshConnection,
    lateOutcome: Promise<{ port: number } | { error: unknown }>
  ): Promise<void> {
    const closed = this.sharedFactory.retire?.(connection) ?? waitForConnectionClose(connection);
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    void closed.then(settle, () => {});
    let releaseUnknownPort!: () => void;
    const unknownPortBarrier = new Promise<void>((resolve) => {
      releaseUnknownPort = resolve;
    });
    this.holdRetiredForwardTransport(routeIdentity, 0, unknownPortBarrier);
    const release = (): void => releaseUnknownPort();
    void closed.then(release, () => {});
    void lateOutcome.then((outcome) => {
      if ("error" in outcome) {
        release();
        settle();
        return;
      }
      if (outcome.port === 0) {
        return;
      }

      let releaseAllocatedPort!: () => void;
      const allocatedPortBarrier = new Promise<void>((resolve) => {
        releaseAllocatedPort = resolve;
      });
      const allocatedSettled = this.holdRetiredForwardTransport(routeIdentity, outcome.port, allocatedPortBarrier);
      void allocatedSettled.then(settle);
      void closed.then(releaseAllocatedPort, () => {});
      release();
    }, () => {});
    return settled;
  }

  private holdRetiredForwardTransport(
    routeIdentity: NetworkRouteIdentity,
    bindPort: number,
    barrier: Promise<void>
  ): Promise<void> {
    const bindKey = JSON.stringify([routeIdentity, bindPort]);
    const earlierBarrier = this.retiredForwardTransports.get(bindKey);
    const publishedBarrier: ForwardWaitEntry = earlierBarrier
      ? {
          routeIdentity,
          bindPort,
          promise: Promise.all([earlierBarrier.promise, barrier]).then(() => undefined)
        }
      : { routeIdentity, bindPort, promise: barrier };
    this.retiredForwardTransports.set(bindKey, publishedBarrier);
    void publishedBarrier.promise.then(() => {
      if (this.retiredForwardTransports.get(bindKey) === publishedBarrier) {
        this.retiredForwardTransports.delete(bindKey);
      }
    });
    return publishedBarrier.promise;
  }

  private findOverlappingForwardWait(
    entries: ReadonlyMap<string, ForwardWaitEntry>,
    routeIdentity: NetworkRouteIdentity,
    bindPort: number
  ): ForwardWaitMatch | undefined {
    for (const [key, entry] of entries) {
      if (entry.bindPort === bindPort && networkRoutesOverlap(routeIdentity, entry.routeIdentity)) {
        return { key, entry };
      }
    }
    return undefined;
  }

  private async waitForForwardWait(runtime: ActiveTunnelRuntime, pending: Promise<void>): Promise<void> {
    if (runtime.isStopping) {
      throw new TunnelStoppedError(runtime.profile.name);
    }
    let signalStop!: () => void;
    const stopped = new Promise<void>((resolve) => {
      signalStop = resolve;
    });
    runtime.onStop = signalStop;
    try {
      await Promise.race([pending, stopped]);
    } finally {
      if (runtime.onStop === signalStop) {
        runtime.onStop = undefined;
      }
    }
    if (runtime.isStopping) {
      throw new TunnelStoppedError(runtime.profile.name);
    }
  }

  private handleReverseConnection(
    activeTunnelId: string,
    accept: () => import("node:stream").Duplex,
    reject: () => void
  ): void {
    const runtime = this.activeTunnels.get(activeTunnelId);
    if (!runtime || runtime.isStopping) {
      reject();
      return;
    }

    const localTargetIP = resolveTunnelLocalTargetIP(runtime.profile);
    const localTargetPort = runtime.profile.localPort;

    let remoteStream: import("node:stream").Duplex;
    try {
      remoteStream = accept();
    } catch {
      return;
    }

    const localSocket = net.createConnection({ host: localTargetIP, port: localTargetPort });
    runtime.sockets.add(localSocket);

    localSocket.once("close", () => runtime.sockets.delete(localSocket));
    // For reverse tunnels too, SSH→local counts as "in" and local→SSH as "out".
    this.joinClient(runtime, activeTunnelId, localSocket, remoteStream);
  }

  // ---------- Dynamic SOCKS5 proxy (-D) ----------

  private async startDynamic(
    profile: TunnelProfile,
    serverConfig: ServerConfig,
    activeTunnel: ActiveTunnel
  ): Promise<ActiveTunnel> {
    const listenerServer = net.createServer((socket) => {
      void this.handleDynamicSocket(activeTunnel.id, socket);
    });
    listenerServer.on("error", (error) => {
      this.emit({
        type: "error",
        tunnelId: activeTunnel.id,
        message: `Tunnel ${profile.name} SOCKS5 listener failed`,
        error
      });
    });

    await listen(listenerServer, profile.localPort, resolveTunnelLocalBindAddress(profile));
    const runtime: ActiveTunnelRuntime = {
      active: activeTunnel,
      profile,
      serverConfig,
      listenerServer,
      sockets: new Set(),
      pairs: new Set(),
      sshConnections: new Set(),
      isStopping: false
    };
    this.activeTunnels.set(activeTunnel.id, runtime);
    this.activeByProfile.set(profile.id, activeTunnel.id);

    // Eagerly establish shared SSH connection
    if (activeTunnel.connectionMode === "shared") {
      try {
        await this.getOrCreateSharedConnection(runtime, activeTunnel.id);
      } catch (error) {
        this.unregisterFailedStart(activeTunnel);
        await closeServer(listenerServer);
        throw error;
      }
    }

    this.emit({ type: "started", tunnel: activeTunnel });
    return activeTunnel;
  }

  private async handleDynamicSocket(activeTunnelId: string, socket: net.Socket): Promise<void> {
    const runtime = this.activeTunnels.get(activeTunnelId);
    if (!runtime) {
      socket.destroy();
      return;
    }
    runtime.sockets.add(socket);
    const client = trackClient(runtime, socket);
    let sshConnection: SshConnection | undefined;
    const useSharedConnection = runtime.active.connectionMode === "shared";

    try {
      // SOCKS5 handshake to determine destination
      const target = await handleSocks5Handshake(socket, this.socks5HandshakeTimeoutMs);

      if (useSharedConnection) {
        sshConnection = await this.getOrCreateSharedConnection(runtime, activeTunnelId);
      } else {
        sshConnection = await this.isolatedFactory.connect(runtime.serverConfig);
        if (!client.own(sshConnection)) {
          return;
        }
      }

      const remoteStream = await sshConnection.openDirectTcp(target.destAddr, target.destPort);
      if (client.gone()) {
        // Opened for a client that has already left: nothing else would close it.
        remoteStream.destroy();
        client.release();
        return;
      }

      // Tell the SOCKS5 client we're connected
      sendSocks5Success(socket);

      client.joined();
      this.joinClient(runtime, activeTunnelId, socket, remoteStream, client.release);
    } catch (error) {
      if (error instanceof Socks5HandshakeAbortedError) {
        socket.destroy();
        client.release();
        return;
      }
      // Same rule as the local-forward path: one browser tab asking for an
      // unreachable host must not disconnect every other tab proxied through
      // this SOCKS5 tunnel. See `isFatalToSshConnection`.
      if (
        useSharedConnection
        && sshConnection
        && runtime.sharedConnection === sshConnection
        && isFatalToSshConnection(error)
      ) {
        runtime.sharedConnection = undefined;
        runtime.sshConnections.delete(sshConnection);
        sshConnection.dispose();
      }
      // As on the local-forward path: a client that left has no one to tell.
      if (!client.gone() && this.shouldReportClientError(error)) {
        this.emit({
          type: "error",
          tunnelId: activeTunnelId,
          message: `Tunnel ${runtime.profile.name} SOCKS5 proxy failed`,
          error
        });
        sendSocks5Failure(socket);
      }
      socket.destroy();
      client.release();
    }
  }

  // ---------- Shared helpers ----------

  /**
   * Joins a tunnel socket to its channel, counting what crosses:
   * socket→channel is "out", channel→socket "in". `onChannelDone` runs once
   * the channel is finished with (see `joinStreams`).
   */
  private joinClient(
    runtime: ActiveTunnelRuntime,
    activeTunnelId: string,
    socket: net.Socket,
    channel: Duplex,
    onChannelDone?: () => void
  ): void {
    const pair = joinStreams(socket, channel, {
      lingerMs: this.closeLingerMs,
      closeAnswerTimeoutMs: this.closeAnswerTimeoutMs,
      onSocketData: (bytes) => {
        runtime.active.bytesOut += bytes;
        this.scheduleTrafficEmit(activeTunnelId, runtime);
      },
      onChannelData: (bytes) => {
        runtime.active.bytesIn += bytes;
        this.scheduleTrafficEmit(activeTunnelId, runtime);
      },
      onChannelDone,
      onSettled: () => {
        runtime.pairs.delete(pair);
      }
    });
    runtime.pairs.add(pair);
  }

  private async getOrCreateSharedConnection(
    runtime: ActiveTunnelRuntime,
    activeTunnelId: string
  ): Promise<SshConnection> {
    if (runtime.sharedConnection) {
      return runtime.sharedConnection;
    }
    if (runtime.pendingSharedConnection) {
      return runtime.pendingSharedConnection;
    }
    const pending = this.connectShared(runtime, activeTunnelId);
    runtime.pendingSharedConnection = pending;
    try {
      return await pending;
    } finally {
      if (runtime.pendingSharedConnection === pending) runtime.pendingSharedConnection = undefined;
    }
  }

  private async connectShared(runtime: ActiveTunnelRuntime, activeTunnelId: string): Promise<SshConnection> {
    const sharedConnection = await this.sharedFactory.connect(runtime.serverConfig);
    if (runtime.isStopping) {
      // stop() swept the tunnel while this connect was in flight, so its sweep
      // could not include this connection and nothing else ever will. Kept, it
      // would stay logged in until shutdown — and, as a pooled lease, keep the
      // server's multiplexed connection from ever closing as idle.
      sharedConnection.dispose();
      throw new TunnelStoppedError(runtime.profile.name);
    }
    runtime.sharedConnection = sharedConnection;
    runtime.sshConnections.add(sharedConnection);
    // onClose replays synchronously when authentication returned an already-closed transport.
    let closedDuringSubscription = false;
    let closeHandled = false;
    // The start rejection reports this replay; avoid a duplicate manager error event.
    let subscribing = true;
    sharedConnection.onClose(() => {
      if (closeHandled) return;
      closeHandled = true;
      closedDuringSubscription = true;
      const owned = runtime.sshConnections.delete(sharedConnection);
      if (runtime.sharedConnection === sharedConnection) {
        runtime.sharedConnection = undefined;
      }
      // A pooled target can close while its lease still owns a jump-host lease.
      if (owned) sharedConnection.dispose();
      // Supersession alone does not make a close expected: another client may
      // still be using this transport. Only candidates deliberately discarded
      // before use are quiet; real transport loss remains visible.
      if (
        !subscribing
        && !this.intentionallyDiscardedSharedConnections.has(sharedConnection)
        && !runtime.isStopping
        && this.activeTunnels.has(activeTunnelId)
      ) {
        this.emit({
          type: "error",
          tunnelId: activeTunnelId,
          message: `Shared SSH connection closed for tunnel ${runtime.profile.name}`
        });
      }
    });
    subscribing = false;
    if (closedDuringSubscription) {
      throw new Error(`Shared SSH connection closed while starting tunnel ${runtime.profile.name}`);
    }
    return sharedConnection;
  }

  private shouldReportClientError(error: unknown): boolean {
    let cancellation: Error | undefined;
    const seen = new Set<Error>();
    for (let candidate = error; candidate instanceof Error && !seen.has(candidate); candidate = candidate.cause) {
      seen.add(candidate);
      if (/(?:Password entry|Passphrase entry|Keyboard-interactive authentication) canceled/i.test(candidate.message)) {
        cancellation = candidate;
      }
    }
    if (!cancellation) return true;
    if (this.reportedPromptCancellations.has(cancellation)) return false;
    this.reportedPromptCancellations.add(cancellation);
    return true;
  }

  private discardSharedConnection(connection: SshConnection): void {
    this.intentionallyDiscardedSharedConnections.add(connection);
    connection.dispose();
  }

  private scheduleTrafficEmit(tunnelId: string, runtime: ActiveTunnelRuntime): void {
    if (this.trafficTimers.has(tunnelId)) {
      return;
    }
    const timer = setTimeout(() => {
      this.trafficTimers.delete(tunnelId);
      this.emit({
        type: "traffic",
        tunnelId,
        bytesIn: runtime.active.bytesIn,
        bytesOut: runtime.active.bytesOut
      });
    }, 500);
    this.trafficTimers.set(tunnelId, timer);
  }

  private emit(event: TunnelEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private async emitAndWait(event: TunnelEvent): Promise<void> {
    for (const listener of [...this.listeners]) {
      await listener(event);
    }
  }
}
