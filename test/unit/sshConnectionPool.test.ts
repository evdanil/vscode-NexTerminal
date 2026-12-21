import { describe, expect, it, vi, beforeEach } from "vitest";
import type {
  ContextAwareSshFactory,
  SshConnectContext,
  SshCommandChannel,
  SshConnection,
  SshFactory
} from "../../src/services/ssh/contracts";
import { SshInteractionRequiredError } from "../../src/services/ssh/contracts";
import { ProxiedSshConnection } from "../../src/services/ssh/proxiedSshConnection";
import { SshConnectionPool, type PoolEvent } from "../../src/services/ssh/sshConnectionPool";
import type { ServerConfig } from "../../src/models/config";

const testServer: ServerConfig = {
  id: "srv-1",
  name: "Test Server",
  host: "example.com",
  port: 22,
  username: "dev",
  authType: "password",
  isHidden: false,
};

const testServer2: ServerConfig = {
  id: "srv-2",
  name: "Other Server",
  host: "other.com",
  port: 22,
  username: "admin",
  authType: "password",
  isHidden: false,
};

function createMockConnection(): SshConnection & { closeListeners: Set<() => void>; fireClose: () => void } {
  const closeListeners = new Set<() => void>();
  return {
    closeListeners,
    openShell: vi.fn(async () => ({} as any)),
    openDirectTcp: vi.fn(async () => ({} as any)),
    openSftp: vi.fn(async () => ({} as any)),
    exec: vi.fn(async () => ({} as any)),
    requestForwardIn: vi.fn(async () => 0),
    cancelForwardIn: vi.fn(async () => {}),
    onTcpConnection: vi.fn(() => () => {}),
    onClose: vi.fn((listener: () => void) => {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    }),
    getBanner: vi.fn(() => undefined),
    dispose: vi.fn(() => {
      for (const listener of closeListeners) {
        listener();
      }
    }),
    fireClose() {
      for (const listener of closeListeners) {
        listener();
      }
    },
  };
}

function createMockFactory(connections?: SshConnection[]): SshFactory & { connect: ReturnType<typeof vi.fn> } {
  let callIndex = 0;
  return {
    connect: vi.fn(async () => {
      if (connections && callIndex < connections.length) {
        return connections[callIndex++];
      }
      return createMockConnection();
    }),
  };
}

describe("SshConnectionPool", () => {
  let factory: ReturnType<typeof createMockFactory>;
  let pool: SshConnectionPool;

  beforeEach(() => {
    vi.useFakeTimers();
    factory = createMockFactory();
    pool = new SshConnectionPool(factory, { enabled: true, idleTimeoutMs: 5000 });
  });

  it("first connect creates underlying connection (factory called once)", async () => {
    await pool.connect(testServer);
    expect(factory.connect).toHaveBeenCalledTimes(1);
    expect(factory.connect).toHaveBeenCalledWith(testServer);
  });

  it("second connect reuses connection (factory still called once)", async () => {
    await pool.connect(testServer);
    await pool.connect(testServer);
    expect(factory.connect).toHaveBeenCalledTimes(1);
  });

  it("different servers get different connections", async () => {
    await pool.connect(testServer);
    await pool.connect(testServer2);
    expect(factory.connect).toHaveBeenCalledTimes(2);
  });

  it("lease dispose decrements refcount", async () => {
    const lease1 = await pool.connect(testServer);
    const lease2 = await pool.connect(testServer);
    lease1.dispose();
    // Connection should still be alive for lease2
    await expect(lease2.openShell()).resolves.toBeDefined();
  });

  it("idle timer starts at refcount=0, closes after timeout", async () => {
    const conn = createMockConnection();
    const f = createMockFactory([conn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    const lease = await p.connect(testServer);
    lease.dispose();

    // Not yet closed
    expect(conn.dispose).not.toHaveBeenCalled();

    vi.advanceTimersByTime(5000);

    expect(conn.dispose).toHaveBeenCalled();
  });

  it("re-acquiring during idle cancels timer", async () => {
    const conn = createMockConnection();
    const f = createMockFactory([conn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    const lease1 = await p.connect(testServer);
    lease1.dispose();

    vi.advanceTimersByTime(3000);
    // Re-acquire before timeout
    const lease2 = await p.connect(testServer);
    vi.advanceTimersByTime(5000);

    // Should NOT have closed because re-acquired
    expect(conn.dispose).not.toHaveBeenCalled();
    expect(f.connect).toHaveBeenCalledTimes(1);
    lease2.dispose();
  });

  it("connection drop notifies all lease holders via onClose", async () => {
    const conn = createMockConnection();
    const f = createMockFactory([conn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    const lease1 = await p.connect(testServer);
    const lease2 = await p.connect(testServer);

    const listener1 = vi.fn();
    const listener2 = vi.fn();
    lease1.onClose(listener1);
    lease2.onClose(listener2);

    conn.fireClose();

    expect(listener1).toHaveBeenCalled();
    expect(listener2).toHaveBeenCalled();
  });

  it("rejects a connection whose close is replayed during pool registration", async () => {
    const conn = createMockConnection();
    conn.onClose = vi.fn((listener: () => void) => {
      listener();
      return () => {};
    });
    const f = createMockFactory([conn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });
    const events: PoolEvent[] = [];
    p.onDidChange((event) => events.push(event));

    const result = await p.connect(testServer).then(
      (lease) => {
        lease.dispose();
        return "connected" as const;
      },
      () => "closed" as const
    );
    p.dispose();

    expect(result).toBe("closed");
    expect(events).not.toContainEqual({ type: "connected", serverId: testServer.id });
    expect(conn.dispose).toHaveBeenCalled();
  });

  it("concurrent connects serialize (factory called once, both callers get leases)", async () => {
    let resolveConnect: ((conn: SshConnection) => void) | undefined;
    const delayedFactory: SshFactory = {
      connect: vi.fn(() => new Promise<SshConnection>((resolve) => { resolveConnect = resolve; })),
    };
    const p = new SshConnectionPool(delayedFactory, { enabled: true, idleTimeoutMs: 5000 });

    const p1 = p.connect(testServer);
    const p2 = p.connect(testServer);

    const conn = createMockConnection();
    resolveConnect!(conn);

    const [lease1, lease2] = await Promise.all([p1, p2]);
    expect(delayedFactory.connect).toHaveBeenCalledTimes(1);
    expect(lease1).toBeDefined();
    expect(lease2).toBeDefined();
  });

  it("routes pending handshake messages to its first owner while that owner is active", async () => {
    let resolveConnect: ((conn: SshConnection) => void) | undefined;
    const capturedContexts: Array<SshConnectContext | undefined> = [];
    const delayedFactory: ContextAwareSshFactory = {
      connect: vi.fn(async () => {
        throw new Error("connect() should not be called directly by the pool — connectWithContext should be used");
      }),
      connectWithContext: vi.fn((_server: ServerConfig, context?: SshConnectContext) => {
        capturedContexts.push(context);
        return new Promise<SshConnection>((resolve) => { resolveConnect = resolve; });
      })
    };
    const p = new SshConnectionPool(delayedFactory, { enabled: true, idleTimeoutMs: 5000 });

    const firstSink = vi.fn();
    const secondSink = vi.fn();

    // Both calls race for the same server before the underlying handshake settles.
    const p1 = p.connectWithContext(testServer, { onAuthMessage: firstSink });
    const p2 = p.connectWithContext(testServer, { onAuthMessage: secondSink });
    capturedContexts[0]?.onAuthMessage?.("Banner");
    expect(firstSink).toHaveBeenCalledWith("Banner");
    expect(secondSink).not.toHaveBeenCalled();

    const conn = createMockConnection();
    resolveConnect!(conn);

    const [lease1, lease2] = await Promise.all([p1, p2]);

    // Only one underlying connect attempt is made...
    expect(delayedFactory.connectWithContext).toHaveBeenCalledTimes(1);
    // ...and the shared context sends messages to the first live owner.
    expect(capturedContexts).toHaveLength(1);
    expect(lease1).toBeDefined();
    expect(lease2).toBeDefined();
  });

  it("does not join an interactive pending handshake from a noninteractive request", async () => {
    const attempts: Array<{ context?: SshConnectContext; resolve: (connection: SshConnection) => void }> = [];
    const awareFactory: ContextAwareSshFactory = {
      connect: vi.fn(async () => { throw new Error("unexpected direct connect"); }),
      connectWithContext: vi.fn((_server: ServerConfig, context?: SshConnectContext) =>
        new Promise<SshConnection>((resolve) => attempts.push({ context, resolve }))
      )
    };
    const awarePool = new SshConnectionPool(awareFactory, { enabled: true, idleTimeoutMs: 5000 });

    const background = awarePool.connectWithContext(testServer, { interaction: "noninteractive" });
    const terminal = awarePool.connectWithContext(testServer, { interaction: "interactive" });

    expect(awareFactory.connectWithContext).toHaveBeenCalledTimes(2);
    expect(attempts.map((attempt) => attempt.context?.interaction)).toEqual(["noninteractive", "interactive"]);

    attempts[0].resolve(createMockConnection());
    attempts[1].resolve(createMockConnection());
    await Promise.all([background, terminal]);
  });

  it("keeps the shared same-policy handshake alive when its first signalled owner aborts", async () => {
    let resolveConnect!: (connection: SshConnection) => void;
    let sharedSignal: AbortSignal | undefined;
    const awareFactory: ContextAwareSshFactory = {
      connect: vi.fn(async () => { throw new Error("unexpected direct connect"); }),
      connectWithContext: vi.fn((_server: ServerConfig, context?: SshConnectContext) => {
        sharedSignal = context?.signal;
        return new Promise<SshConnection>((resolve) => { resolveConnect = resolve; });
      })
    };
    const awarePool = new SshConnectionPool(awareFactory, { enabled: true, idleTimeoutMs: 5000 });
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = awarePool.connectWithContext(testServer, {
      interaction: "noninteractive",
      signal: firstController.signal
    });
    const firstFailure = expect(first).rejects.toMatchObject({ name: "AbortError" });
    const second = awarePool.connectWithContext(testServer, {
      interaction: "noninteractive",
      signal: secondController.signal
    });

    expect(awareFactory.connectWithContext).toHaveBeenCalledTimes(1);
    expect(sharedSignal).not.toBe(firstController.signal);
    expect(sharedSignal).not.toBe(secondController.signal);

    firstController.abort();
    await firstFailure;
    expect(sharedSignal?.aborted).toBe(false);

    const connection = createMockConnection();
    resolveConnect(connection);
    const lease = await second;
    expect(connection.dispose).not.toHaveBeenCalled();
    lease.dispose();
    expect(connection.dispose).not.toHaveBeenCalled();
  });

  it("aborts a pending group only after its last owner leaves and disposes a late connection", async () => {
    let resolveConnect!: (connection: SshConnection) => void;
    let sharedSignal: AbortSignal | undefined;
    const awareFactory: ContextAwareSshFactory = {
      connect: vi.fn(async () => { throw new Error("unexpected direct connect"); }),
      connectWithContext: vi.fn((_server: ServerConfig, context?: SshConnectContext) => {
        sharedSignal = context?.signal;
        return new Promise<SshConnection>((resolve) => { resolveConnect = resolve; });
      })
    };
    const awarePool = new SshConnectionPool(awareFactory, { enabled: true, idleTimeoutMs: 5000 });
    const controller = new AbortController();
    const pending = awarePool.connectWithContext(testServer, {
      interaction: "noninteractive",
      signal: controller.signal
    });
    const failed = expect(pending).rejects.toMatchObject({ name: "AbortError" });

    expect(sharedSignal).not.toBe(controller.signal);
    controller.abort();
    expect(sharedSignal?.aborted).toBe(true);

    const lateConnection = createMockConnection();
    resolveConnect(lateConnection);
    await failed;
    expect(lateConnection.dispose).toHaveBeenCalledOnce();
  });

  it("polls pending context owners that become inactive without an abort signal", async () => {
    let resolveConnect!: (connection: SshConnection) => void;
    let sharedSignal: AbortSignal | undefined;
    const awareFactory: ContextAwareSshFactory = {
      connect: vi.fn(async () => { throw new Error("unexpected direct connect"); }),
      connectWithContext: vi.fn((_server: ServerConfig, context?: SshConnectContext) => {
        sharedSignal = context?.signal;
        return new Promise<SshConnection>((resolve) => { resolveConnect = resolve; });
      })
    };
    const awarePool = new SshConnectionPool(awareFactory, { enabled: true, idleTimeoutMs: 5000 });
    let active = true;
    const pending = awarePool.connectWithContext(testServer, { isActive: () => active });
    const failed = expect(pending).rejects.toThrow("connection attempt ended");

    active = false;
    await vi.advanceTimersByTimeAsync(50);
    await failed;
    expect(sharedSignal?.aborted).toBe(true);

    const lateConnection = createMockConnection();
    resolveConnect(lateConnection);
    await Promise.resolve();
    expect(lateConnection.dispose).toHaveBeenCalledOnce();
  });

  it("does not abort an established shared transport when its original caller later aborts", async () => {
    let sharedSignal: AbortSignal | undefined;
    const connection = createMockConnection();
    const awareFactory: ContextAwareSshFactory = {
      connect: vi.fn(async () => { throw new Error("unexpected direct connect"); }),
      connectWithContext: vi.fn((_server: ServerConfig, context?: SshConnectContext) => {
        sharedSignal = context?.signal;
        return Promise.resolve(connection);
      })
    };
    const awarePool = new SshConnectionPool(awareFactory, { enabled: true, idleTimeoutMs: 5000 });
    const controller = new AbortController();
    const lease = await awarePool.connectWithContext(testServer, {
      interaction: "noninteractive",
      signal: controller.signal
    });

    controller.abort();

    expect(sharedSignal?.aborted).toBe(false);
    await expect(lease.openShell()).resolves.toBeDefined();
    expect(connection.dispose).not.toHaveBeenCalled();
  });

  it("disposes an unclaimed entry when its only owner aborts between publish and lease", async () => {
    const firstConnection = createMockConnection();
    const freshConnection = createMockConnection();
    let connectCalls = 0;
    const awareFactory: ContextAwareSshFactory = {
      connect: vi.fn(async () => { throw new Error("unexpected direct connect"); }),
      connectWithContext: vi.fn(async () => {
        connectCalls++;
        return connectCalls === 1 ? firstConnection : freshConnection;
      })
    };
    const awarePool = new SshConnectionPool(awareFactory, { enabled: true, idleTimeoutMs: 5000 });
    const controller = new AbortController();
    awarePool.onDidChange((event) => {
      if (event.type === "connected" && connectCalls === 1) {
        controller.abort();
      }
    });

    await expect(awarePool.connectWithContext(testServer, {
      interaction: "noninteractive",
      signal: controller.signal
    })).rejects.toMatchObject({ name: "AbortError" });

    expect(firstConnection.dispose).toHaveBeenCalledOnce();
    const lease = await awarePool.connectWithContext(testServer, { interaction: "noninteractive" });
    expect(connectCalls).toBe(2);
    await expect(lease.openShell()).resolves.toBeDefined();
    expect(freshConnection.openShell).toHaveBeenCalledOnce();
  });

  it("detaches both pending policy groups on invalidate without canceling their existing owners", async () => {
    const attempts: Array<{
      context?: SshConnectContext;
      resolve: (connection: SshConnection) => void;
    }> = [];
    const awareFactory: ContextAwareSshFactory = {
      connect: vi.fn(async () => { throw new Error("unexpected direct connect"); }),
      connectWithContext: vi.fn((_server: ServerConfig, context?: SshConnectContext) =>
        new Promise<SshConnection>((resolve) => attempts.push({ context, resolve }))
      )
    };
    const awarePool = new SshConnectionPool(awareFactory, { enabled: true, idleTimeoutMs: 5000 });
    const staleInteractive = awarePool.connectWithContext(testServer, { interaction: "interactive" });
    const staleBackground = awarePool.connectWithContext(testServer, { interaction: "noninteractive" });

    awarePool.invalidate(testServer.id);

    expect(attempts).toHaveLength(2);
    expect(attempts.map(({ context }) => context?.signal?.aborted)).toEqual([false, false]);

    const freshInteractive = awarePool.connectWithContext(testServer, { interaction: "interactive" });
    const freshBackground = awarePool.connectWithContext(testServer, { interaction: "noninteractive" });
    expect(awareFactory.connectWithContext).toHaveBeenCalledTimes(4);

    const freshInteractiveConnection = createMockConnection();
    const freshBackgroundConnection = createMockConnection();
    attempts[2].resolve(freshInteractiveConnection);
    attempts[3].resolve(freshBackgroundConnection);
    const [freshInteractiveLease, freshBackgroundLease] = await Promise.all([freshInteractive, freshBackground]);

    const staleInteractiveConnection = createMockConnection();
    const staleBackgroundConnection = createMockConnection();
    attempts[0].resolve(staleInteractiveConnection);
    attempts[1].resolve(staleBackgroundConnection);
    const [staleInteractiveLease, staleBackgroundLease] = await Promise.all([staleInteractive, staleBackground]);

    const reusedInteractiveLease = await awarePool.connectWithContext(testServer, { interaction: "interactive" });
    const reusedBackgroundLease = await awarePool.connectWithContext(testServer, { interaction: "noninteractive" });
    expect(awareFactory.connectWithContext).toHaveBeenCalledTimes(4);

    staleInteractiveLease.dispose();
    staleBackgroundLease.dispose();
    expect(staleInteractiveConnection.dispose).toHaveBeenCalledOnce();
    expect(staleBackgroundConnection.dispose).toHaveBeenCalledOnce();
    freshInteractiveLease.dispose();
    freshBackgroundLease.dispose();
    reusedInteractiveLease.dispose();
    reusedBackgroundLease.dispose();
  });

  it("pool disposal aborts invalidation-detached groups and disposes late transports", async () => {
    const attempts: Array<{
      context?: SshConnectContext;
      resolve: (connection: SshConnection) => void;
    }> = [];
    const awareFactory: ContextAwareSshFactory = {
      connect: vi.fn(async () => { throw new Error("unexpected direct connect"); }),
      connectWithContext: vi.fn((_server: ServerConfig, context?: SshConnectContext) =>
        new Promise<SshConnection>((resolve) => attempts.push({ context, resolve }))
      )
    };
    const awarePool = new SshConnectionPool(awareFactory, { enabled: true, idleTimeoutMs: 5000 });
    const interactive = awarePool.connectWithContext(testServer, { interaction: "interactive" });
    const background = awarePool.connectWithContext(testServer, { interaction: "noninteractive" });
    const settled: boolean[] = [];
    const observed = [interactive, background].map((pending, index) =>
      pending.then(() => { settled[index] = true; }, () => { settled[index] = true; })
    );

    awarePool.invalidate(testServer.id);
    expect(attempts.map(({ context }) => context?.signal?.aborted)).toEqual([false, false]);
    awarePool.dispose();
    for (let i = 0; i < 12; i++) await Promise.resolve();
    const canceledBeforeLateConnects = [...settled];

    const lateInteractive = createMockConnection();
    const lateBackground = createMockConnection();
    attempts[0].resolve(lateInteractive);
    attempts[1].resolve(lateBackground);
    await Promise.all(observed);
    for (let i = 0; i < 12; i++) await Promise.resolve();

    expect(attempts.map(({ context }) => context?.signal?.aborted)).toEqual([true, true]);
    expect(canceledBeforeLateConnects).toEqual([true, true]);
    expect(lateInteractive.dispose).toHaveBeenCalledOnce();
    expect(lateBackground.dispose).toHaveBeenCalledOnce();
  });

  it.each(["interactive", "noninteractive"] as const)(
    "keeps the first published transport current when the %s group completes first",
    async (firstPolicy) => {
      const secondPolicy = firstPolicy === "interactive" ? "noninteractive" : "interactive";
      const attempts: Array<{
        interaction: string | undefined;
        resolve: (connection: SshConnection) => void;
      }> = [];
      const awareFactory: ContextAwareSshFactory = {
        connect: vi.fn(async () => { throw new Error("unexpected direct connect"); }),
        connectWithContext: vi.fn((_server: ServerConfig, context?: SshConnectContext) =>
          new Promise<SshConnection>((resolve) => attempts.push({ interaction: context?.interaction, resolve }))
        )
      };
      const awarePool = new SshConnectionPool(awareFactory, { enabled: true, idleTimeoutMs: 5000 });
      const first = awarePool.connectWithContext(testServer, { interaction: firstPolicy });
      const second = awarePool.connectWithContext(testServer, { interaction: secondPolicy });
      const firstConnection = createMockConnection();
      const secondConnection = createMockConnection();
      attempts.find((attempt) => attempt.interaction === firstPolicy)!.resolve(firstConnection);
      const firstLease = await first;
      attempts.find((attempt) => attempt.interaction === secondPolicy)!.resolve(secondConnection);
      const secondLease = await second;

      const currentLease = await awarePool.connectWithContext(testServer, { interaction: "interactive" });
      await currentLease.openShell();
      expect(firstConnection.openShell).toHaveBeenCalledOnce();
      expect(secondConnection.openShell).not.toHaveBeenCalled();

      firstLease.dispose();
      expect(firstConnection.dispose).not.toHaveBeenCalled();
      await secondLease.openShell();
      expect(secondConnection.openShell).toHaveBeenCalledOnce();

      awarePool.dispose();
      expect(firstConnection.dispose).toHaveBeenCalledOnce();
      expect(secondConnection.dispose).toHaveBeenCalledOnce();
    }
  );

  it("keeps both transports owned when policy groups settle in the same turn", async () => {
    const attempts: Array<(connection: SshConnection) => void> = [];
    const awareFactory: ContextAwareSshFactory = {
      connect: vi.fn(async () => { throw new Error("unexpected direct connect"); }),
      connectWithContext: vi.fn(() => new Promise<SshConnection>((resolve) => attempts.push(resolve)))
    };
    const awarePool = new SshConnectionPool(awareFactory, { enabled: true, idleTimeoutMs: 5000 });
    const interactive = awarePool.connectWithContext(testServer, { interaction: "interactive" });
    const background = awarePool.connectWithContext(testServer, { interaction: "noninteractive" });
    const interactiveConnection = createMockConnection();
    const backgroundConnection = createMockConnection();

    attempts[0](interactiveConnection);
    attempts[1](backgroundConnection);
    const [interactiveLease, backgroundLease] = await Promise.all([interactive, background]);
    const currentLease = await awarePool.connectWithContext(testServer, { interaction: "interactive" });
    await currentLease.openShell();
    expect(interactiveConnection.openShell).toHaveBeenCalledOnce();
    expect(backgroundConnection.openShell).not.toHaveBeenCalled();

    interactiveLease.dispose();
    await backgroundLease.openShell();
    expect(interactiveConnection.dispose).not.toHaveBeenCalled();
    expect(backgroundConnection.openShell).toHaveBeenCalledOnce();

    awarePool.dispose();
    expect(interactiveConnection.dispose).toHaveBeenCalledOnce();
    expect(backgroundConnection.dispose).toHaveBeenCalledOnce();
  });

  it("lets an idle first transport expire after the other policy group completes", async () => {
    const attempts: Array<(connection: SshConnection) => void> = [];
    const awareFactory: ContextAwareSshFactory = {
      connect: vi.fn(async () => { throw new Error("unexpected direct connect"); }),
      connectWithContext: vi.fn(() => new Promise<SshConnection>((resolve) => attempts.push(resolve)))
    };
    const awarePool = new SshConnectionPool(awareFactory, { enabled: true, idleTimeoutMs: 5000 });
    const idleFirst = awarePool.connectWithContext(testServer, { interaction: "interactive" });
    const pendingSecond = awarePool.connectWithContext(testServer, { interaction: "noninteractive" });
    const idleConnection = createMockConnection();
    const secondConnection = createMockConnection();
    attempts[0](idleConnection);
    const idleLease = await idleFirst;
    idleLease.dispose();
    expect(idleConnection.dispose).not.toHaveBeenCalled();

    attempts[1](secondConnection);
    const secondLease = await pendingSecond;
    await vi.advanceTimersByTimeAsync(5000);
    expect(idleConnection.dispose).toHaveBeenCalledOnce();
    expect(secondConnection.dispose).not.toHaveBeenCalled();
    await secondLease.openShell();

    awarePool.dispose();
    expect(secondConnection.dispose).toHaveBeenCalledOnce();
  });

  it("does not use a context-free factory for noninteractive acquisition", async () => {
    const plainFactory = createMockFactory();
    const plainPool = new SshConnectionPool(plainFactory, { enabled: true, idleTimeoutMs: 5000 });

    await expect(plainPool.connectWithContext(testServer, { interaction: "noninteractive" }))
      .rejects.toMatchObject({ code: "interaction-required" });

    expect(plainFactory.connect).not.toHaveBeenCalled();
  });

  it("exposes the typed command channel on a pooled lease without changing it", async () => {
    const channel: SshCommandChannel = {
      stdout: {} as NodeJS.ReadableStream,
      stderr: {} as NodeJS.ReadableStream,
      completion: Promise.resolve({ code: 0 }),
      close: vi.fn()
    };
    const inner = createMockConnection();
    inner.execCommand = vi.fn(async () => channel);
    const typedFactory = createMockFactory([inner]);
    const typedPool = new SshConnectionPool(typedFactory, { enabled: true, idleTimeoutMs: 5000 });
    const lease = await typedPool.connect(testServer);
    const signal = new AbortController().signal;

    await expect(lease.execCommand?.("containerlab inspect", signal)).resolves.toBe(channel);

    expect(inner.execCommand).toHaveBeenCalledWith("containerlab inspect", signal);
  });

  it("preserves noninteractive policy and cancellation when typed command fallback reconnects", async () => {
    const initial = createMockConnection();
    initial.execCommand = vi.fn(async () => {
      throw new Error("Channel open failure: administratively prohibited");
    });
    const fallbackChannel: SshCommandChannel = {
      stdout: {} as NodeJS.ReadableStream,
      stderr: {} as NodeJS.ReadableStream,
      completion: Promise.resolve({ code: 0 }),
      close: vi.fn()
    };
    const fallback = createMockConnection();
    fallback.execCommand = vi.fn(async () => fallbackChannel);
    const contexts: Array<SshConnectContext | undefined> = [];
    const connections = [initial, fallback];
    const typedFactory: ContextAwareSshFactory = {
      connect: vi.fn(async () => { throw new Error("unexpected direct connect"); }),
      connectWithContext: vi.fn((_server: ServerConfig, context?: SshConnectContext) => {
        contexts.push(context);
        return Promise.resolve(connections.shift()!);
      })
    };
    const typedPool = new SshConnectionPool(typedFactory, { enabled: true, idleTimeoutMs: 5000 });
    const signal = new AbortController().signal;
    const context = { interaction: "noninteractive" as const, signal };
    const firstLease = await typedPool.connectWithContext(testServer, context);
    const fallbackLease = await typedPool.connectWithContext(testServer, context);

    await expect(fallbackLease.execCommand?.("containerlab inspect", signal)).resolves.toBe(fallbackChannel);

    expect(typedFactory.connectWithContext).toHaveBeenCalledTimes(2);
    expect(contexts[1]).toMatchObject({ interaction: "noninteractive", signal });
    firstLease.dispose();
    fallbackLease.dispose();
  });

  it("preserves a typed interaction-required error from a command fallback", async () => {
    const initial = createMockConnection();
    initial.execCommand = vi.fn(async () => {
      throw new Error("Channel open failure: administratively prohibited");
    });
    const refusal = new SshInteractionRequiredError("fallback authentication needs input");
    const contexts: Array<SshConnectContext | undefined> = [];
    const typedFactory: ContextAwareSshFactory = {
      connect: vi.fn(async () => { throw new Error("unexpected direct connect"); }),
      connectWithContext: vi.fn((_server: ServerConfig, context?: SshConnectContext) => {
        contexts.push(context);
        return contexts.length === 1 ? Promise.resolve(initial) : Promise.reject(refusal);
      })
    };
    const typedPool = new SshConnectionPool(typedFactory, { enabled: true, idleTimeoutMs: 5000 });
    const firstLease = await typedPool.connectWithContext(testServer, { interaction: "noninteractive" });
    const fallbackLease = await typedPool.connectWithContext(testServer, { interaction: "noninteractive" });

    await expect(fallbackLease.execCommand?.("containerlab inspect"))
      .rejects.toBe(refusal);

    expect(contexts[1]).toMatchObject({ interaction: "noninteractive" });
    expect(initial.exec).not.toHaveBeenCalled();
    firstLease.dispose();
    fallbackLease.dispose();
  });

  it("closes a typed channel that opens after its caller cancels", async () => {
    let resolveChannel!: (channel: SshCommandChannel) => void;
    const inner = createMockConnection();
    inner.execCommand = vi.fn(() => new Promise<SshCommandChannel>((resolve) => { resolveChannel = resolve; }));
    const typedPool = new SshConnectionPool(createMockFactory([inner]), { enabled: true, idleTimeoutMs: 5000 });
    const lease = await typedPool.connect(testServer);
    const controller = new AbortController();
    const command = lease.execCommand!("containerlab inspect", controller.signal);
    const canceled = expect(command).rejects.toMatchObject({ name: "AbortError" });

    controller.abort();
    await canceled;

    const channel: SshCommandChannel = {
      stdout: {} as NodeJS.ReadableStream,
      stderr: {} as NodeJS.ReadableStream,
      completion: Promise.resolve({ code: null }),
      close: vi.fn()
    };
    resolveChannel(channel);
    await Promise.resolve();
    expect(channel.close).toHaveBeenCalledOnce();
    expect(inner.exec).not.toHaveBeenCalled();
    lease.dispose();
  });

  it("closes a fallback typed channel that opens after its caller cancels", async () => {
    let resolveChannel!: (channel: SshCommandChannel) => void;
    const initial = createMockConnection();
    initial.execCommand = vi.fn(async () => {
      throw new Error("Channel open failure: administratively prohibited");
    });
    const fallback = createMockConnection();
    fallback.execCommand = vi.fn(() => new Promise<SshCommandChannel>((resolve) => { resolveChannel = resolve; }));
    const contexts: Array<SshConnectContext | undefined> = [];
    const connections = [initial, fallback];
    const typedFactory: ContextAwareSshFactory = {
      connect: vi.fn(async () => { throw new Error("unexpected direct connect"); }),
      connectWithContext: vi.fn((_server: ServerConfig, context?: SshConnectContext) => {
        contexts.push(context);
        return Promise.resolve(connections.shift()!);
      })
    };
    const typedPool = new SshConnectionPool(typedFactory, { enabled: true, idleTimeoutMs: 5000 });
    const controller = new AbortController();
    const context = { interaction: "noninteractive" as const, signal: controller.signal };
    const firstLease = await typedPool.connectWithContext(testServer, context);
    const fallbackLease = await typedPool.connectWithContext(testServer, context);
    const command = fallbackLease.execCommand!("containerlab inspect", controller.signal);
    const canceled = expect(command).rejects.toMatchObject({ name: "AbortError" });

    await vi.waitFor(() => expect(resolveChannel).toBeTypeOf("function"));
    controller.abort();
    await canceled;
    const channel: SshCommandChannel = {
      stdout: {} as NodeJS.ReadableStream,
      stderr: {} as NodeJS.ReadableStream,
      completion: Promise.resolve({ code: null }),
      close: vi.fn()
    };
    resolveChannel(channel);
    await Promise.resolve();

    expect(contexts[1]).toMatchObject({ interaction: "noninteractive", signal: controller.signal });
    expect(channel.close).toHaveBeenCalledOnce();
    expect(fallback.exec).not.toHaveBeenCalled();
    firstLease.dispose();
    fallbackLease.dispose();
  });

  it("keeps noninteractive policy and closes a fallback that connects after cancellation", async () => {
    const initial = createMockConnection();
    initial.execCommand = vi.fn(async () => {
      throw new Error("Channel open failure: administratively prohibited");
    });
    let resolveFallback!: (connection: SshConnection) => void;
    const contexts: Array<SshConnectContext | undefined> = [];
    const typedFactory: ContextAwareSshFactory = {
      connect: vi.fn(async () => { throw new Error("unexpected direct connect"); }),
      connectWithContext: vi.fn((_server: ServerConfig, context?: SshConnectContext) => {
        contexts.push(context);
        return contexts.length === 1
          ? Promise.resolve(initial)
          : new Promise<SshConnection>((resolve) => { resolveFallback = resolve; });
      })
    };
    const typedPool = new SshConnectionPool(typedFactory, { enabled: true, idleTimeoutMs: 5000 });
    const controller = new AbortController();
    const context = { interaction: "noninteractive" as const, signal: controller.signal };
    const firstLease = await typedPool.connectWithContext(testServer, context);
    const fallbackLease = await typedPool.connectWithContext(testServer, context);
    const command = fallbackLease.execCommand!("containerlab inspect", controller.signal);
    const canceled = expect(command).rejects.toMatchObject({ name: "AbortError" });

    await vi.waitFor(() => expect(resolveFallback).toBeTypeOf("function"));

    controller.abort();
    await canceled;
    const lateFallback = createMockConnection();
    resolveFallback(lateFallback);
    await Promise.resolve();
    await Promise.resolve();

    expect(contexts[1]).toMatchObject({ interaction: "noninteractive", signal: controller.signal });
    expect(lateFallback.dispose).toHaveBeenCalledOnce();
    firstLease.dispose();
    fallbackLease.dispose();
  });

  it("does not use legacy exec when a typed command fallback lacks that capability", async () => {
    const initial = createMockConnection();
    initial.execCommand = vi.fn(async () => {
      throw new Error("Channel open failure: administratively prohibited");
    });
    const unsupportedFallback = createMockConnection();
    const connections = [initial, unsupportedFallback];
    const typedFactory: ContextAwareSshFactory = {
      connect: vi.fn(async () => { throw new Error("unexpected direct connect"); }),
      connectWithContext: vi.fn(async () => connections.shift()!)
    };
    const typedPool = new SshConnectionPool(typedFactory, { enabled: true, idleTimeoutMs: 5000 });
    const firstLease = await typedPool.connect(testServer);
    const fallbackLease = await typedPool.connect(testServer);

    await expect(fallbackLease.execCommand?.("containerlab inspect"))
      .rejects.toThrow(/typed command channel/i);

    expect(unsupportedFallback.exec).not.toHaveBeenCalled();
    firstLease.dispose();
    fallbackLease.dispose();
  });

  it("routes pending handshake messages to a terminal that joins a context-free owner", async () => {
    let resolveConnect!: (connection: SshConnection) => void;
    let forwardAuthMessage: ((text: string) => void) | undefined;
    const delayedFactory: ContextAwareSshFactory = {
      connect: vi.fn(async () => { throw new Error("unexpected direct connect"); }),
      connectWithContext: vi.fn((_server: ServerConfig, context?: SshConnectContext) => {
        forwardAuthMessage = context?.onAuthMessage;
        return new Promise<SshConnection>((resolve) => { resolveConnect = resolve; });
      })
    };
    const p = new SshConnectionPool(delayedFactory, { enabled: true, idleTimeoutMs: 5000 });
    const sftpOwner = p.connect(testServer);
    const terminalSink = vi.fn();
    const terminal = p.connectWithContext(testServer, { isActive: () => true, onAuthMessage: terminalSink });

    forwardAuthMessage?.("Duo option menu");
    expect(terminalSink).toHaveBeenCalledWith("Duo option menu");
    const connection = createMockConnection();
    resolveConnect(connection);
    const [sftpLease, terminalLease] = await Promise.all([sftpOwner, terminal]);
    sftpLease.dispose();
    terminalLease.dispose();
  });

  it("keeps a shared pending handshake active when its first owner closes but a joiner remains", async () => {
    let resolveConnect!: (connection: SshConnection) => void;
    let sharedIsActive: (() => boolean) | undefined;
    let forwardAuthMessage: ((text: string) => void) | undefined;
    const delayedFactory: ContextAwareSshFactory = {
      connect: vi.fn(async () => { throw new Error("unexpected direct connect"); }),
      connectWithContext: vi.fn((_server: ServerConfig, context?: SshConnectContext) => {
        sharedIsActive = context?.isActive;
        forwardAuthMessage = context?.onAuthMessage;
        return new Promise<SshConnection>((resolve) => { resolveConnect = resolve; });
      })
    };
    const p = new SshConnectionPool(delayedFactory, { enabled: true, idleTimeoutMs: 5000 });
    let firstActive = true;
    let secondActive = true;
    const firstSink = vi.fn();
    const secondSink = vi.fn();
    const first = p.connectWithContext(testServer, { isActive: () => firstActive, onAuthMessage: firstSink });
    const firstFailure = expect(first).rejects.toThrow("connection attempt ended");
    const second = p.connectWithContext(testServer, { isActive: () => secondActive, onAuthMessage: secondSink });

    firstActive = false;
    expect(sharedIsActive?.()).toBe(true);
    forwardAuthMessage?.("Duo option menu");
    expect(firstSink).not.toHaveBeenCalled();
    expect(secondSink).toHaveBeenCalledWith("Duo option menu");
    const connection = createMockConnection();
    resolveConnect(connection);
    await firstFailure;
    const lease = await second;
    expect(connection.dispose).not.toHaveBeenCalled();
    secondActive = false;
    lease.dispose();
  });

  it("force disconnect closes regardless of refcount", async () => {
    const conn = createMockConnection();
    const f = createMockFactory([conn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    await p.connect(testServer);
    await p.connect(testServer);

    p.disconnect(testServer.id);
    expect(conn.dispose).toHaveBeenCalled();
  });

  it("invalidate keeps active leases alive but prevents reuse", async () => {
    const conn1 = createMockConnection();
    const conn2 = createMockConnection();
    const f = createMockFactory([conn1, conn2]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    const lease1 = await p.connect(testServer);
    p.invalidate(testServer.id);

    expect(conn1.dispose).not.toHaveBeenCalled();

    const lease2 = await p.connect(testServer);
    expect(f.connect).toHaveBeenCalledTimes(2);

    lease2.dispose();
    expect(conn2.dispose).not.toHaveBeenCalled();

    lease1.dispose();
    expect(conn1.dispose).toHaveBeenCalled();
  });

  it("invalidate disposes idle entries immediately", async () => {
    const conn = createMockConnection();
    const f = createMockFactory([conn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    const lease = await p.connect(testServer);
    lease.dispose();

    p.invalidate(testServer.id);
    expect(conn.dispose).toHaveBeenCalled();
  });

  it("invalidate during an in-flight connect keeps the stale connection out of the pool", async () => {
    // The connection whose handshake is already running when the user saves new
    // credentials — it authenticated with the OLD ones.
    const staleConn = createMockConnection();
    const freshConn = createMockConnection();
    let resolveFirstHandshake: ((conn: SshConnection) => void) | undefined;
    let connectCalls = 0;
    const f: SshFactory = {
      connect: vi.fn(() => {
        connectCalls++;
        if (connectCalls === 1) {
          return new Promise<SshConnection>((resolve) => { resolveFirstHandshake = resolve; });
        }
        return Promise.resolve(freshConn);
      })
    };
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    const events: PoolEvent[] = [];
    p.onDidChange((event) => events.push(event));

    const inFlight = p.connect(testServer);
    // Auth profile edited + saved while the handshake is still running.
    p.invalidate(testServer.id);
    // Handshake now completes, using the superseded credentials.
    resolveFirstHandshake!(staleConn);
    const staleLease = await inFlight;
    expect(staleLease).toBeDefined();

    // The stale connection was never announced as pooled.
    expect(events).not.toContainEqual({ type: "connected", serverId: testServer.id });

    // A subsequent consumer must get a genuinely fresh handshake, not the
    // connection that was in flight across the invalidate.
    const nextLease = await p.connect(testServer);
    expect(f.connect).toHaveBeenCalledTimes(2);
    await nextLease.openShell();
    expect(freshConn.openShell).toHaveBeenCalled();
    expect(staleConn.openShell).not.toHaveBeenCalled();

    // Once its pre-invalidation lease is released the stale connection is torn
    // down rather than lingering in the pool for the idle timeout.
    staleLease.dispose();
    expect(staleConn.dispose).toHaveBeenCalled();
    expect(freshConn.dispose).not.toHaveBeenCalled();
  });

  it("a connect started after invalidate does not join the pre-invalidation handshake, and the stale one cannot clobber it", async () => {
    const staleConn = createMockConnection();
    const freshConn = createMockConnection();
    let resolveFirstHandshake: ((conn: SshConnection) => void) | undefined;
    let connectCalls = 0;
    const f: SshFactory = {
      connect: vi.fn(() => {
        connectCalls++;
        if (connectCalls === 1) {
          return new Promise<SshConnection>((resolve) => { resolveFirstHandshake = resolve; });
        }
        return Promise.resolve(freshConn);
      })
    };
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    const inFlight = p.connect(testServer);
    p.invalidate(testServer.id);

    // Arrives while the first handshake is STILL running — must not join it.
    // Asserted before the first handshake settles, so a caller that joined it
    // shows up as a missing second factory call rather than as a hang.
    const joiner = p.connect(testServer);
    expect(f.connect).toHaveBeenCalledTimes(2);

    // The pre-invalidation handshake settles last; it must not overwrite the
    // post-invalidation pooled entry.
    resolveFirstHandshake!(staleConn);
    const [joinerLease, staleLease] = await Promise.all([joiner, inFlight]);

    const laterLease = await p.connect(testServer);
    expect(f.connect).toHaveBeenCalledTimes(2); // reused the fresh entry
    await laterLease.openShell();
    expect(freshConn.openShell).toHaveBeenCalled();
    expect(staleConn.openShell).not.toHaveBeenCalled();

    staleLease.dispose();
    expect(staleConn.dispose).toHaveBeenCalled();
    expect(freshConn.dispose).not.toHaveBeenCalled();
    joinerLease.dispose();
    laterLease.dispose();
  });

  it("disabled mode bypasses pool (factory called each time)", async () => {
    const f = createMockFactory();
    const p = new SshConnectionPool(f, { enabled: false, idleTimeoutMs: 5000 });

    const lease1 = await p.connect(testServer);
    const lease2 = await p.connect(testServer);
    expect(f.connect).toHaveBeenCalledTimes(2);

    // Each lease gets its own connection
    expect(lease1).not.toBe(lease2);
  });

  it("dispose() is idempotent on PooledSshConnection", async () => {
    const conn = createMockConnection();
    const f = createMockFactory([conn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    const lease = await p.connect(testServer);
    lease.dispose();
    lease.dispose(); // second call is no-op

    // Should not have double-decremented — no idle timer double-fire, connection stays valid
    // until idle timer fires once
    vi.advanceTimersByTime(5000);
    expect(conn.dispose).toHaveBeenCalledTimes(1);
  });

  it("methods throw after dispose on PooledSshConnection", async () => {
    const lease = await pool.connect(testServer);
    lease.dispose();

    await expect(lease.openShell()).rejects.toThrow("disposed");
    await expect(lease.openDirectTcp("127.0.0.1", 80)).rejects.toThrow("disposed");
    await expect(lease.openSftp()).rejects.toThrow("disposed");
    expect(() => lease.onClose(() => {})).toThrow("disposed");
  });

  it("onClose listeners cleaned up on lease dispose (no memory leak)", async () => {
    const conn = createMockConnection();
    const f = createMockFactory([conn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    const lease = await p.connect(testServer);
    const listener = vi.fn();
    lease.onClose(listener);

    lease.dispose();

    // Fire close on underlying connection — listener should NOT be called
    // because it was unsubscribed during lease dispose
    conn.fireClose();
    expect(listener).not.toHaveBeenCalled();
  });

  it("retired proxied transport closes its bind barrier when the last lease is disposed", async () => {
    const inner = createMockConnection();
    const connection = new ProxiedSshConnection(inner, vi.fn());
    const p = new SshConnectionPool(createMockFactory([connection]), { enabled: true, idleTimeoutMs: 5000 });
    const lease = await p.connect(testServer);

    const retirement = p.retire(lease);
    expect(retirement).toBeDefined();
    let settled = false;
    void retirement?.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    lease.dispose();
    await Promise.resolve();

    expect(settled).toBe(true);
  });

  it("closes a retired transport with outstanding leases when the pool shuts down", async () => {
    const inner = createMockConnection();
    const p = new SshConnectionPool(createMockFactory([inner]), { enabled: true, idleTimeoutMs: 5000 });
    const tunnelLease = await p.connect(testServer);
    const terminalLease = await p.connect(testServer);
    const closed = p.retire(tunnelLease);
    tunnelLease.dispose();
    expect(inner.dispose).not.toHaveBeenCalled();

    p.dispose();
    expect(inner.dispose).toHaveBeenCalledOnce();
    await expect(closed).resolves.toBeUndefined();
    terminalLease.dispose();
  });

  it("retired fallback proxied transport closes its bind barrier when its lease is disposed", async () => {
    const pooledInner = createMockConnection();
    let shellCalls = 0;
    pooledInner.openShell = vi.fn(async () => {
      shellCalls++;
      if (shellCalls > 1) {
        throw new Error("Channel open failure: Administratively prohibited");
      }
      return {} as any;
    });
    const fallbackInner = createMockConnection();
    const p = new SshConnectionPool(
      createMockFactory([
        new ProxiedSshConnection(pooledInner, vi.fn()),
        new ProxiedSshConnection(fallbackInner, vi.fn())
      ]),
      { enabled: true, idleTimeoutMs: 5000 }
    );

    const pooledLease = await p.connect(testServer);
    await pooledLease.openShell();
    const fallbackLease = await p.connect(testServer);
    await fallbackLease.openShell();

    const retirement = p.retire(fallbackLease);
    expect(retirement).toBeDefined();
    let settled = false;
    void retirement?.then(() => { settled = true; });
    fallbackLease.dispose();
    await Promise.resolve();

    expect(settled).toBe(true);
    pooledLease.dispose();
  });

  it("pool.dispose() cleans up all entries, timers, rejects future connects", async () => {
    const conn = createMockConnection();
    const f = createMockFactory([conn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    await p.connect(testServer);
    p.dispose();

    expect(conn.dispose).toHaveBeenCalled();
    await expect(p.connect(testServer)).rejects.toThrow("disposed");
  });

  it("unhealthy entry is evicted — new connection created", async () => {
    const conn1 = createMockConnection();
    const conn2 = createMockConnection();
    const f = createMockFactory([conn1, conn2]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    const lease1 = await p.connect(testServer);
    // Simulate connection drop
    conn1.fireClose();

    const lease2 = await p.connect(testServer);
    expect(f.connect).toHaveBeenCalledTimes(2);

    // lease2 should work (new connection)
    await expect(lease2.openShell()).resolves.toBeDefined();

    lease1.dispose();
    lease2.dispose();
  });

  it("auth failure cleans up pending map — subsequent connect retries", async () => {
    let callCount = 0;
    const failThenSucceedFactory: SshFactory = {
      connect: vi.fn(async () => {
        callCount++;
        if (callCount === 1) {
          throw new Error("Auth failed");
        }
        return createMockConnection();
      }),
    };
    const p = new SshConnectionPool(failThenSucceedFactory, { enabled: true, idleTimeoutMs: 5000 });

    await expect(p.connect(testServer)).rejects.toThrow("Auth failed");
    // Retry should work — pending map was cleaned up
    const lease = await p.connect(testServer);
    expect(lease).toBeDefined();
    expect(failThenSucceedFactory.connect).toHaveBeenCalledTimes(2);
  });

  it("stale config scenario — disconnect evicts, fresh connect succeeds", async () => {
    const conn1 = createMockConnection();
    const conn2 = createMockConnection();
    const f = createMockFactory([conn1, conn2]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    await p.connect(testServer);
    p.disconnect(testServer.id);
    expect(conn1.dispose).toHaveBeenCalled();

    const lease = await p.connect(testServer);
    expect(f.connect).toHaveBeenCalledTimes(2);
    expect(lease).toBeDefined();
  });

  it("emits connected and disconnected events", async () => {
    const events: PoolEvent[] = [];
    const conn = createMockConnection();
    const f = createMockFactory([conn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });
    p.onDidChange((event) => events.push(event));

    await p.connect(testServer);
    expect(events).toContainEqual({ type: "connected", serverId: "srv-1" });

    p.disconnect(testServer.id);
    expect(events).toContainEqual({ type: "disconnected", serverId: "srv-1" });
  });

  // --- Per-server multiplexing toggle ---

  it("server with multiplexing: false bypasses pool even when globally enabled", async () => {
    const noMuxServer: ServerConfig = { ...testServer, multiplexing: false };
    const conn1 = createMockConnection();
    const conn2 = createMockConnection();
    const f = createMockFactory([conn1, conn2]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    const lease1 = await p.connect(noMuxServer);
    const lease2 = await p.connect(noMuxServer);
    // Each connect should call factory directly (no pooling)
    expect(f.connect).toHaveBeenCalledTimes(2);
    // Connections should be distinct raw connections, not pooled wrappers
    expect(lease1).not.toBe(lease2);
  });

  it("server with multiplexing: undefined follows global setting (pooled)", async () => {
    const f = createMockFactory();
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    await p.connect(testServer); // testServer has no multiplexing field
    await p.connect(testServer);
    expect(f.connect).toHaveBeenCalledTimes(1); // reused
  });

  it("server with multiplexing: true uses pool when globally enabled", async () => {
    const muxServer: ServerConfig = { ...testServer, multiplexing: true };
    const f = createMockFactory();
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    await p.connect(muxServer);
    await p.connect(muxServer);
    expect(f.connect).toHaveBeenCalledTimes(1); // reused
  });

  it("server with multiplexing: true overrides global disabled and still uses pool", async () => {
    const muxServer: ServerConfig = { ...testServer, multiplexing: true };
    const f = createMockFactory();
    const p = new SshConnectionPool(f, { enabled: false, idleTimeoutMs: 5000 });

    await p.connect(muxServer);
    await p.connect(muxServer);
    expect(f.connect).toHaveBeenCalledTimes(1); // reused
  });

  // --- Multiplexing fallback ---

  it("falls back to standalone connection when openShell fails on reused pooled connection", async () => {
    const pooledConn = createMockConnection();
    let shellCallCount = 0;
    pooledConn.openShell = vi.fn(async () => {
      shellCallCount++;
      if (shellCallCount > 1) {
        throw new Error("Channel open failure: Administratively prohibited");
      }
      return {} as any;
    });
    const standaloneConn = createMockConnection();
    standaloneConn.openShell = vi.fn(async () => ({ standalone: true }) as any);

    const f = createMockFactory([pooledConn, standaloneConn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    // First lease — openShell succeeds on pooled connection
    const lease1 = await p.connect(testServer);
    await lease1.openShell();

    // Second lease — openShell should fail on pooled, fallback to standalone
    const lease2 = await p.connect(testServer);
    const stream = await lease2.openShell();
    expect(stream).toEqual({ standalone: true });
    // Factory called twice: pooled + standalone fallback
    expect(f.connect).toHaveBeenCalledTimes(2);
  });

  it("fallback is not offered on fresh (non-reused) connection", async () => {
    const conn = createMockConnection();
    conn.openShell = vi.fn(async () => {
      throw new Error("Channel open failure");
    });
    const f = createMockFactory([conn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    // First and only lease — no fallback, error propagates directly
    const lease = await p.connect(testServer);
    await expect(lease.openShell()).rejects.toThrow("Channel open failure");
    // Factory called only once (no fallback attempt)
    expect(f.connect).toHaveBeenCalledTimes(1);
  });

  it("a tunnel close listener follows its lease after a channel-limit fallback", async () => {
    const pooled = createMockConnection();
    const fallback = createMockConnection();
    const pool = new SshConnectionPool(createMockFactory([pooled, fallback]), { enabled: true, idleTimeoutMs: 5000 });
    const terminal = await pool.connect(testServer);
    const tunnel = await pool.connect(testServer);
    const onClose = vi.fn();
    const removed = vi.fn();
    const unsubscribe = tunnel.onClose(onClose);
    const remove = tunnel.onClose(removed);
    remove();
    const oldHandlers = [...pooled.closeListeners];
    vi.mocked(pooled.openDirectTcp).mockRejectedValueOnce(Object.assign(new Error("Channel open failure"), { reason: 4 }));
    await tunnel.openDirectTcp("127.0.0.1", 443);
    expect(fallback.openDirectTcp).toHaveBeenCalledTimes(1);
    terminal.dispose();
    expect(pooled.dispose).toHaveBeenCalled();
    for (const handler of oldHandlers) handler();
    expect(onClose).not.toHaveBeenCalled();
    fallback.fireClose();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(removed).not.toHaveBeenCalled();
    unsubscribe();
    expect(fallback.closeListeners.size).toBe(0);
    tunnel.dispose();
    pool.dispose();
  });

  it("handles an already closed fallback that synchronously disposes the lease on subscription", async () => {
    const pooled = createMockConnection();
    const fallback = createMockConnection();
    const pool = new SshConnectionPool(createMockFactory([pooled, fallback]), { enabled: true, idleTimeoutMs: 5000 });
    const terminal = await pool.connect(testServer);
    const tunnel = await pool.connect(testServer);
    const detach = vi.fn();
    fallback.onClose = vi.fn((notify) => { notify(); return detach; });
    tunnel.onClose(() => tunnel.dispose());
    vi.mocked(pooled.openDirectTcp).mockRejectedValueOnce(Object.assign(new Error("Channel open failure"), { reason: 4 }));
    await expect(tunnel.openDirectTcp("127.0.0.1", 443)).rejects.toThrow("disposed");
    expect(detach).toHaveBeenCalledTimes(1);
    expect(fallback.dispose).toHaveBeenCalledTimes(1);
    expect(fallback.openDirectTcp).not.toHaveBeenCalled();
    expect(pooled.dispose).not.toHaveBeenCalled();
    terminal.dispose();
    expect(pooled.dispose).toHaveBeenCalledTimes(1);
    pool.dispose();
  });

  it("fallback properly cleans up: standalone disposed on lease dispose, pooled survives for other leases", async () => {
    const pooledConn = createMockConnection();
    let pooledShellCalls = 0;
    pooledConn.openShell = vi.fn(async () => {
      pooledShellCalls++;
      if (pooledShellCalls > 1) {
        throw new Error("Channel open failure: Administratively prohibited");
      }
      return {} as any;
    });
    const standaloneConn = createMockConnection();
    standaloneConn.openShell = vi.fn(async () => ({}) as any);

    const f = createMockFactory([pooledConn, standaloneConn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    // First lease opens shell successfully on pooled connection
    const lease1 = await p.connect(testServer);
    await lease1.openShell();

    // Second lease triggers fallback — soft-removes pool entry
    const lease2 = await p.connect(testServer);
    await lease2.openShell();

    // Pooled connection should NOT be disposed yet (lease1 still holds it)
    expect(pooledConn.dispose).not.toHaveBeenCalled();

    // Dispose fallback lease — standalone connection should be disposed
    lease2.dispose();
    expect(standaloneConn.dispose).toHaveBeenCalled();
    // Pooled still alive because lease1 holds it
    expect(pooledConn.dispose).not.toHaveBeenCalled();

    // Dispose last lease — now pooled connection is orphaned and should be disposed
    lease1.dispose();
    expect(pooledConn.dispose).toHaveBeenCalled();
  });

  it("does not fall back on connection-refused channel errors from reused pooled connection", async () => {
    const pooledConn = createMockConnection();
    let directTcpCalls = 0;
    pooledConn.openDirectTcp = vi.fn(async () => {
      directTcpCalls++;
      if (directTcpCalls > 1) {
        throw new Error("Channel open failure: Connection refused");
      }
      return {} as any;
    });
    const standaloneConn = createMockConnection();
    const f = createMockFactory([pooledConn, standaloneConn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    const lease1 = await p.connect(testServer);
    await lease1.openDirectTcp("127.0.0.1", 8080);

    const lease2 = await p.connect(testServer);
    await expect(lease2.openDirectTcp("127.0.0.1", 8080)).rejects.toThrow("Connection refused");
    expect(f.connect).toHaveBeenCalledTimes(1); // no fallback connection created
  });

  it("retries with fresh connection when pooled connection is stale ('Not connected')", async () => {
    const staleConn = createMockConnection();
    staleConn.openShell = vi.fn(async () => {
      throw new Error("Not connected");
    });
    const freshConn = createMockConnection();
    freshConn.openShell = vi.fn(async () => ({ fresh: true }) as any);

    const f = createMockFactory([staleConn, freshConn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    // First connect — pool creates entry, but the connection is already dead
    const lease = await p.connect(testServer);
    const stream = await lease.openShell();
    // Should have transparently retried with a fresh connection
    expect(stream).toEqual({ fresh: true });
    expect(f.connect).toHaveBeenCalledTimes(2);
  });

  it("retries with fresh connection when stale error contains additional context", async () => {
    const staleConn = createMockConnection();
    staleConn.openShell = vi.fn(async () => {
      throw new Error("Not connected to server");
    });
    const freshConn = createMockConnection();
    freshConn.openShell = vi.fn(async () => ({ fresh: true }) as any);

    const f = createMockFactory([staleConn, freshConn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    const lease = await p.connect(testServer);
    const stream = await lease.openShell();
    expect(stream).toEqual({ fresh: true });
    expect(f.connect).toHaveBeenCalledTimes(2);
  });

  it("lease disposed during an in-flight fallback releases the pool once and closes the fallback", async () => {
    const pooledConn = createMockConnection();
    let shellCalls = 0;
    pooledConn.openShell = vi.fn(async () => {
      shellCalls++;
      if (shellCalls > 1) {
        throw new Error("Channel open failure: Administratively prohibited");
      }
      return {} as any;
    });
    const standaloneConn = createMockConnection();
    let resolveStandalone!: (c: SshConnection) => void;
    const pending = new Promise<SshConnection>((resolve) => { resolveStandalone = resolve; });
    let connectCalls = 0;
    const f: SshFactory = {
      connect: vi.fn(async () => {
        connectCalls++;
        return connectCalls === 1 ? pooledConn : pending;
      }),
    };
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    const leaseB = await p.connect(testServer);
    await leaseB.openShell();
    const leaseA = await p.connect(testServer);
    const opening = leaseA.openShell();
    opening.catch(() => {});
    await vi.waitFor(() => expect(f.connect).toHaveBeenCalledTimes(2));

    leaseA.dispose();
    resolveStandalone(standaloneConn);

    await expect(opening).rejects.toThrow("Cannot use a disposed SSH connection lease");
    expect(standaloneConn.dispose).toHaveBeenCalledTimes(1);
    expect(standaloneConn.openShell).not.toHaveBeenCalled();
    // B still holds the pooled transport: A's late fallback must not release it again.
    expect(pooledConn.dispose).not.toHaveBeenCalled();

    leaseB.dispose();
    expect(pooledConn.dispose).toHaveBeenCalledTimes(1);
  });

  it("lease disposed during an in-flight stale-connection fallback closes the fallback without using it", async () => {
    const staleConn = createMockConnection();
    staleConn.openDirectTcp = vi.fn(async () => {
      throw new Error("Not connected");
    });
    const freshConn = createMockConnection();
    let resolveFresh!: (c: SshConnection) => void;
    const pending = new Promise<SshConnection>((resolve) => { resolveFresh = resolve; });
    let connectCalls = 0;
    const f: SshFactory = {
      connect: vi.fn(async () => {
        connectCalls++;
        return connectCalls === 1 ? staleConn : pending;
      }),
    };
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    const lease = await p.connect(testServer);
    const opening = lease.openDirectTcp("127.0.0.1", 80);
    opening.catch(() => {});
    await vi.waitFor(() => expect(f.connect).toHaveBeenCalledTimes(2));

    lease.dispose();
    resolveFresh(freshConn);

    await expect(opening).rejects.toThrow("Cannot use a disposed SSH connection lease");
    expect(freshConn.dispose).toHaveBeenCalledTimes(1);
    expect(freshConn.openDirectTcp).not.toHaveBeenCalled();
  });

  it("does not dial a fallback when the lease is disposed before the channel open fails", async () => {
    const pooledConn = createMockConnection();
    let rejectOpen!: (e: Error) => void;
    pooledConn.openShell = vi.fn(() => new Promise<any>((_, reject) => { rejectOpen = reject; }));
    const f = createMockFactory([pooledConn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    const lease = await p.connect(testServer);
    const opening = lease.openShell();
    opening.catch(() => {});
    lease.dispose();
    rejectOpen(new Error("Not connected"));

    await expect(opening).rejects.toThrow("Cannot use a disposed SSH connection lease");
    expect(f.connect).toHaveBeenCalledTimes(1);
  });

  it("evicts a dead transport when the lease is disposed before a stale error, so new leases get a fresh connection", async () => {
    const deadConn = createMockConnection();
    let rejectOpen!: (e: Error) => void;
    deadConn.openShell = vi.fn(() => new Promise<any>((_, reject) => { rejectOpen = reject; }));
    const freshConn = createMockConnection();
    const f = createMockFactory([deadConn, freshConn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 0 });

    const lease = await p.connect(testServer);
    const opening = lease.openShell();
    opening.catch(() => {});
    lease.dispose();
    rejectOpen(new Error("Not connected"));
    await expect(opening).rejects.toThrow("Cannot use a disposed SSH connection lease");

    const next = await p.connect(testServer);
    expect(f.connect).toHaveBeenCalledTimes(2);
    await next.openShell();
    expect(freshConn.openShell).toHaveBeenCalled();
    expect(deadConn.dispose).toHaveBeenCalled();
  });

  it("keeps a healthy pooled entry when a disposed lease's open fails with a channel-limit error", async () => {
    const pooledConn = createMockConnection();
    let rejectOpen!: (e: Error) => void;
    pooledConn.openShell = vi.fn(() => new Promise<any>((_, reject) => { rejectOpen = reject; }));
    const f = createMockFactory([pooledConn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    const keeper = await p.connect(testServer);
    const lease = await p.connect(testServer);
    const opening = lease.openShell();
    opening.catch(() => {});
    lease.dispose();
    rejectOpen(new Error("Channel open failure: Administratively prohibited"));
    await expect(opening).rejects.toThrow("Cannot use a disposed SSH connection lease");

    const next = await p.connect(testServer);
    expect(f.connect).toHaveBeenCalledTimes(1);
    expect(pooledConn.dispose).not.toHaveBeenCalled();
    keeper.dispose();
    next.dispose();
  });

  it("rejects and opens nothing when the lease is disposed right after the fallback settles", async () => {
    const pooledConn = createMockConnection();
    pooledConn.openShell = vi.fn(async () => {
      throw new Error("Not connected");
    });
    const standaloneConn = createMockConnection();
    const f = createMockFactory([pooledConn, standaloneConn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    const lease = await p.connect(testServer);
    // Releasing the pooled reference disposes the orphaned transport; disposing
    // the lease from there lands between the fallback settling and openShell resuming.
    pooledConn.dispose = vi.fn(() => lease.dispose());

    await expect(lease.openShell()).rejects.toThrow("Cannot use a disposed SSH connection lease");
    expect(standaloneConn.openShell).not.toHaveBeenCalled();
    expect(standaloneConn.dispose).toHaveBeenCalledTimes(1);
  });

  it("evicts the dead transport when a stale error follows a channel-limit error on a disposed lease", async () => {
    const deadConn = createMockConnection();
    const rejects: Array<(e: Error) => void> = [];
    deadConn.openDirectTcp = vi.fn(() => new Promise<any>((_, reject) => { rejects.push(reject); }));
    const freshConn = createMockConnection();
    const f = createMockFactory([deadConn, freshConn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 0 });

    const keeper = await p.connect(testServer); // makes the lease "reused"
    const lease = await p.connect(testServer);
    const first = lease.openDirectTcp("127.0.0.1", 1);
    const second = lease.openDirectTcp("127.0.0.1", 2);
    first.catch(() => {});
    second.catch(() => {});
    lease.dispose();
    rejects[0](new Error("Channel open failure: Administratively prohibited"));
    await expect(first).rejects.toThrow("Cannot use a disposed SSH connection lease");
    rejects[1](new Error("Not connected"));
    await expect(second).rejects.toThrow("Cannot use a disposed SSH connection lease");

    const next = await p.connect(testServer);
    expect(f.connect).toHaveBeenCalledTimes(2);
    await next.openShell();
    expect(freshConn.openShell).toHaveBeenCalled();
    keeper.dispose();
  });

  it("pool.dispose closes a transport soft-removed by fallback while another lease still holds it", async () => {
    const pooledConn = createMockConnection();
    let shellCalls = 0;
    pooledConn.openShell = vi.fn(async () => {
      shellCalls++;
      if (shellCalls > 1) throw new Error("Channel open failure: Administratively prohibited");
      return {} as any;
    });
    const standaloneConn = createMockConnection();
    const f = createMockFactory([pooledConn, standaloneConn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    const leaseB = await p.connect(testServer);
    await leaseB.openShell();
    const leaseA = await p.connect(testServer);
    await leaseA.openShell(); // falls back, soft-removing the pooled entry
    expect(pooledConn.dispose).not.toHaveBeenCalled();

    p.dispose();
    expect(pooledConn.dispose).toHaveBeenCalled();
  });

  it("pool.dispose closes a transport soft-removed by invalidate while a lease still holds it", async () => {
    const conn = createMockConnection();
    const f = createMockFactory([conn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 5000 });

    await p.connect(testServer);
    p.invalidate(testServer.id);
    expect(conn.dispose).not.toHaveBeenCalled();

    p.dispose();
    expect(conn.dispose).toHaveBeenCalled();
  });

  it("idle timeout 0 means keep alive until explicit disconnect", async () => {
    const conn = createMockConnection();
    const f = createMockFactory([conn]);
    const p = new SshConnectionPool(f, { enabled: true, idleTimeoutMs: 0 });

    const lease = await p.connect(testServer);
    lease.dispose();

    // Even after a long time, connection should not be disposed
    vi.advanceTimersByTime(10_000_000);
    expect(conn.dispose).not.toHaveBeenCalled();

    // Only explicit disconnect closes it
    p.disconnect(testServer.id);
    expect(conn.dispose).toHaveBeenCalled();
  });
});
