import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { Duplex } from "node:stream";
import type { AddressInfo, Socket as NetSocket } from "node:net";
import type { SFTPWrapper } from "ssh2";
import type { HttpConnectProxy, ServerConfig, Socks5Proxy } from "../../src/models/config";
import type { ContextAwareSshFactory, PasswordPrompt, SecretVault, SshCommandChannel, SshConnection, SshConnector } from "../../src/services/ssh/contracts";
import { SshInteractionRequiredError } from "../../src/services/ssh/contracts";
import { SilentAuthSshFactory } from "../../src/services/ssh/silentAuth";
import { proxyPasswordSecretKey } from "../../src/services/ssh/proxyPasswordKeys";

// The saved proxy password is keyed by the endpoint it was entered for.
const SOCKS_KEY = proxyPasswordSecretKey("srv-target", { type: "socks5", host: "proxy.local", port: 1080, username: "puser" });
const HTTP_KEY = proxyPasswordSecretKey("srv-target", { type: "http", host: "proxy.local", port: 3128, username: "puser" });
const HTTP_CRLF_KEY = proxyPasswordSecretKey("srv-target", { type: "http", host: "proxy.local", port: 3128, username: "attacker\r\nX-Auth: 1" });
import { ProxiedSshConnection, jumpHostCleanup, socketCleanup } from "../../src/services/ssh/proxiedSshConnection";
import { SshConnectionPool } from "../../src/services/ssh/sshConnectionPool";

const makeServer = (overrides: Partial<ServerConfig> = {}): ServerConfig => ({
  id: "srv-target",
  name: "Target",
  host: "target.example.com",
  port: 22,
  username: "root",
  authType: "password",
  isHidden: false,
  ...overrides
});

function makeFakeConnection(
  options: { closeOnDispose?: boolean } = {}
): SshConnection & { disposed: boolean; fireClose: () => void } {
  const closeListeners = new Set<() => void>();
  const conn: SshConnection & { disposed: boolean; fireClose: () => void } = {
    disposed: false,
    openShell: vi.fn(async () => ({} as Duplex)),
    openDirectTcp: vi.fn(async () => ({} as Duplex)),
    openSftp: vi.fn(async () => ({} as SFTPWrapper)),
    exec: vi.fn(async () => ({} as Duplex)),
    requestForwardIn: vi.fn(async () => 0),
    cancelForwardIn: vi.fn(async () => {}),
    onTcpConnection: vi.fn(() => () => {}),
    onClose: vi.fn((listener: () => void) => {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    }),
    getBanner: vi.fn(() => undefined),
    dispose: vi.fn(() => {
      conn.disposed = true;
      if (options.closeOnDispose !== false) {
        conn.fireClose();
      }
    }),
    fireClose: () => {
      for (const listener of [...closeListeners]) {
        listener();
      }
    }
  };
  return conn;
}

function createVault(seed?: Record<string, string>): SecretVault {
  const entries = new Map(Object.entries(seed ?? {}));
  return {
    get: vi.fn(async (key: string) => entries.get(key)),
    store: vi.fn(async (key: string, value: string) => { entries.set(key, value); }),
    delete: vi.fn(async (key: string) => { entries.delete(key); })
  };
}

function createMockHttpSocket() {
  const dataListeners = new Set<(chunk: Buffer) => void>();
  const closeListeners = new Set<() => void>();
  const endListeners = new Set<() => void>();
  const runtimeErrorListeners = new Set<(error: Error) => void>();
  let errorListener: ((error: Error) => void) | undefined;
  let timeoutListener: (() => void) | undefined;

  const socket: any = {
    write: vi.fn(),
    destroy: vi.fn(),
    setTimeout: vi.fn((_ms: number, cb?: () => void) => {
      timeoutListener = cb;
      return socket;
    }),
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      if (event === "error") {
        errorListener = handler as (error: Error) => void;
      }
      return socket;
    }),
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      if (event === "data") {
        dataListeners.add(handler as (chunk: Buffer) => void);
      } else if (event === "close") {
        closeListeners.add(handler as () => void);
      } else if (event === "end") {
        endListeners.add(handler as () => void);
      } else if (event === "error") {
        runtimeErrorListeners.add(handler as (error: Error) => void);
      }
      return socket;
    }),
    removeListener: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      if (event === "data") {
        dataListeners.delete(handler as (chunk: Buffer) => void);
      } else if (event === "close") {
        closeListeners.delete(handler as () => void);
      } else if (event === "end") {
        endListeners.delete(handler as () => void);
      } else if (event === "error") {
        runtimeErrorListeners.delete(handler as (error: Error) => void);
      }
      return socket;
    }),
    pause: vi.fn(),
    unshift: vi.fn(),
    emitData: (raw: string | Buffer) => {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      for (const listener of [...dataListeners]) {
        listener(chunk);
      }
    },
    emitError: (error: Error) => {
      if (errorListener) {
        const listener = errorListener;
        errorListener = undefined;
        listener(error);
        return;
      }
      for (const listener of [...runtimeErrorListeners]) {
        listener(error);
      }
    },
    emitClose: () => {
      for (const listener of [...closeListeners]) {
        listener();
      }
    },
    emitEnd: () => {
      for (const listener of [...endListeners]) {
        listener();
      }
    },
    emitTimeout: () => {
      timeoutListener?.();
    }
  };

  return socket;
}

function mockNetCreateConnectionWithSocket(socket: any): Promise<void> {
  return import("node:net").then((netMod) => {
    (netMod.createConnection as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (_port: number, _host: string, onConnect?: () => void) => {
        setImmediate(() => onConnect?.());
        return socket;
      }
    );
  });
}

async function waitForSocketWrite(socket: { write: { mock: { calls: unknown[][] } } }): Promise<void> {
  for (let i = 0; i < 20; i++) {
    if (socket.write.mock.calls.length > 0) {
      return;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("Timed out waiting for HTTP CONNECT request write");
}

/** Fails with "still pending" instead of letting a promise that never settles run into the test timeout. */
async function settleWithin<T>(promise: Promise<T>, ms = 2_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`still pending after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, pending]);
  } finally {
    clearTimeout(timer);
  }
}

describe("ProxiedSshConnection", () => {
  it("delegates all SshConnection methods to inner connection", async () => {
    const inner = makeFakeConnection();
    const cleanup = vi.fn();
    const proxied = new ProxiedSshConnection(inner, cleanup);

    await proxied.openShell({ term: "xterm" });
    expect(inner.openShell).toHaveBeenCalledWith({ term: "xterm" });

    await proxied.openDirectTcp("host", 80);
    expect(inner.openDirectTcp).toHaveBeenCalledWith("host", 80);

    await proxied.openSftp();
    expect(inner.openSftp).toHaveBeenCalled();

    await proxied.exec("ls");
    expect(inner.exec).toHaveBeenCalledWith("ls");

    await proxied.requestForwardIn("0.0.0.0", 8080);
    expect(inner.requestForwardIn).toHaveBeenCalledWith("0.0.0.0", 8080);

    await proxied.cancelForwardIn("0.0.0.0", 8080);
    expect(inner.cancelForwardIn).toHaveBeenCalledWith("0.0.0.0", 8080);

    const handler = () => {};
    proxied.onTcpConnection(handler as any);
    expect(inner.onTcpConnection).toHaveBeenCalled();

    const listener = vi.fn();
    proxied.onClose(listener);
    inner.fireClose();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("forwards typed command channels and their cancellation signal through a proxy", async () => {
    const inner = makeFakeConnection();
    const signal = new AbortController().signal;
    const channel: SshCommandChannel = {
      stdout: {} as NodeJS.ReadableStream,
      stderr: {} as NodeJS.ReadableStream,
      completion: Promise.resolve({ code: 0 }),
      close: vi.fn()
    };
    const execCommand = vi.fn(async function (this: SshConnection, command: string, receivedSignal?: AbortSignal) {
      expect(this).toBe(inner);
      expect(receivedSignal).toBe(signal);
      return channel;
    });
    inner.execCommand = execCommand;
    const proxied = new ProxiedSshConnection(inner, vi.fn());

    await expect(proxied.execCommand?.("containerlab inspect", signal)).resolves.toBe(channel);

    expect(execCommand).toHaveBeenCalledWith("containerlab inspect", signal);
  });

  it("does not synthesize typed command support from legacy exec", () => {
    const inner = makeFakeConnection();
    const proxied = new ProxiedSshConnection(inner, vi.fn());

    expect(proxied.execCommand).toBeUndefined();
    expect(inner.exec).not.toHaveBeenCalled();
  });

  it("dispose() cleans up inner connection and proxy resources", () => {
    const inner = makeFakeConnection();
    const cleanup = vi.fn();
    const proxied = new ProxiedSshConnection(inner, cleanup);

    proxied.dispose();

    expect(inner.dispose).toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalled();
  });

  it("emits onClose when disposing the inner connection closes it", () => {
    const inner = makeFakeConnection();
    const cleanup = vi.fn();
    const proxied = new ProxiedSshConnection(inner, cleanup);
    const listener = vi.fn();
    proxied.onClose(listener);

    proxied.dispose();
    proxied.dispose();

    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("keeps a remote bind close barrier pending until the inner transport closes", async () => {
    const inner = makeFakeConnection({ closeOnDispose: false });
    const proxied = new ProxiedSshConnection(inner, vi.fn());
    let barrierSettled = false;
    const closeBarrier = new Promise<void>((resolve) => {
      proxied.onClose(() => {
        barrierSettled = true;
        resolve();
      });
    });

    proxied.dispose();
    await Promise.resolve();
    expect(barrierSettled).toBe(false);

    inner.fireClose();
    await closeBarrier;
    expect(barrierSettled).toBe(true);
  });

  it("keeps the proxy close relay attached until the proxy transport closes", async () => {
    const inner = makeFakeConnection({ closeOnDispose: false });
    const jump = makeFakeConnection({ closeOnDispose: false });
    const proxied = new ProxiedSshConnection(inner, () => jump.dispose(), (listener) => jump.onClose(listener));
    let closed = false;
    const closeBarrier = new Promise<void>((resolve) => {
      proxied.onClose(() => {
        closed = true;
        resolve();
      });
    });

    proxied.dispose();
    await Promise.resolve();
    expect(closed).toBe(false);

    jump.fireClose();
    await closeBarrier;
    expect(closed).toBe(true);
  });

  it("jumpHostCleanup disposes the jump host connection", () => {
    const jumpConn = makeFakeConnection();
    const cleanup = jumpHostCleanup(jumpConn);
    cleanup();
    expect(jumpConn.dispose).toHaveBeenCalled();
  });

  it("socketCleanup destroys the socket", () => {
    const socket = { destroy: vi.fn() };
    const cleanup = socketCleanup(socket as any);
    cleanup();
    expect(socket.destroy).toHaveBeenCalled();
  });

  it("emits onClose when the proxy connection closes", () => {
    const inner = makeFakeConnection();
    const jump = makeFakeConnection();
    const proxied = new ProxiedSshConnection(
      inner,
      jumpHostCleanup(jump),
      (listener) => jump.onClose(listener)
    );
    const listener = vi.fn();
    proxied.onClose(listener);

    jump.fireClose();

    expect(listener).toHaveBeenCalledTimes(1);
  });
});

// Use a separate describe block for ProxySshFactory that mocks socks
vi.mock("socks", () => ({
  SocksClient: {
    createConnection: vi.fn()
  }
}));

// We need to mock net for HTTP CONNECT tests
vi.mock("node:net", () => {
  const actual = vi.importActual("node:net");
  return {
    ...actual,
    createConnection: vi.fn()
  };
});

describe("ProxySshFactory", () => {
  let authFactory: any;
  let servers: Map<string, ServerConfig>;
  let vault: SecretVault;

  beforeEach(() => {
    vi.clearAllMocks();
    servers = new Map();
    vault = createVault();

    // The real SilentAuthSshFactory calls sockFactory() before each connect attempt.
    // This minimal mock does the same so proxy tests exercise the full sockFactory path.
    authFactory = {
      promptExclusively: <T>(ask: () => Promise<T>) => ask(),
      connect: vi.fn(async (_server: ServerConfig, opts?: { sockFactory?: () => Promise<unknown> }) => {
        await opts?.sockFactory?.();
        return makeFakeConnection();
      })
    };
  });

  async function createFactory() {
    const { ProxySshFactory } = await import("../../src/services/ssh/proxySshFactory");
    return new ProxySshFactory(
      authFactory,
      (id: string) => servers.get(id),
      vault
    );
  }

  /**
   * MAJOR-3 (review) — DEFENSE IN DEPTH behind the picker filter. A server can
   * be switched to Telnet long AFTER another server named it as a jump host, so
   * the stored id outlives the picker's refusal to offer it. Without a guard
   * here the chain dereferenced the telnet server and handed it to
   * `SilentAuthSshFactory`: a vault read and a password prompt for a host that
   * has no SSH login, ending in a raw ssh2 handshake error against port 23.
   */
  describe("addressless jump host", () => {
    // ADDRESSLESS (Codex P1 review MAJOR-1) — the stale-id defense: a picker can
    // never retract a jump-host choice already saved, and a server can go
    // addressless (its device stopped) long after another named it. Selecting an
    // addressless jump host must refuse BEFORE any vault read or auth attempt.
    it("refuses an addressless jump host before any authentication is attempted (⊘ no guard reaches SilentAuthSshFactory with host \"\", prompting and handshaking against nothing)", async () => {
      servers.set("srv-addr-jump", makeServer({ id: "srv-addr-jump", name: "stopped-node", addressless: true, host: "" }));
      const target = makeServer({ id: "srv-target", proxy: { type: "ssh", jumpHostId: "srv-addr-jump" } });
      servers.set(target.id, target);
      const factory = await createFactory();

      await expect(factory.connect(target)).rejects.toThrow(/stopped-node/);
      expect(authFactory.connect).not.toHaveBeenCalled();
      expect(vault.get).not.toHaveBeenCalled();
    });
  });

  describe("telnet jump host", () => {
    // ⊘ The assertion that matters is `authFactory.connect` NOT being called:
    // an implementation that merely lets the connection fail later still
    // prompts for a credential first, which is the harm.
    it("refuses a telnet jump host before any authentication is attempted", async () => {
      servers.set("srv-telnet-jump", makeServer({ id: "srv-telnet-jump", name: "eve-console", protocol: "telnet", username: "" }));
      const target = makeServer({ id: "srv-target", proxy: { type: "ssh", jumpHostId: "srv-telnet-jump" } });
      servers.set(target.id, target);
      const factory = await createFactory();

      await expect(factory.connect(target)).rejects.toThrow(/telnet/i);
      expect(authFactory.connect).not.toHaveBeenCalled();
      expect(vault.get).not.toHaveBeenCalled();
    });

    it("names the offending jump host so the message is actionable", async () => {
      servers.set("srv-telnet-jump", makeServer({ id: "srv-telnet-jump", name: "eve-console", protocol: "telnet", username: "" }));
      const target = makeServer({ id: "srv-target", proxy: { type: "ssh", jumpHostId: "srv-telnet-jump" } });
      servers.set(target.id, target);
      const factory = await createFactory();

      await expect(factory.connect(target)).rejects.toThrow(/eve-console/);
    });

    // CONTROL — the guard must be scoped to telnet, not a blanket refusal of
    // jump hosts. Reaching the target connect at all proves the chain ran.
    it("still authenticates against an ordinary SSH jump host (control)", async () => {
      const jump = makeServer({ id: "srv-jump", name: "bastion" });
      servers.set(jump.id, jump);
      const target = makeServer({ id: "srv-target", proxy: { type: "ssh", jumpHostId: "srv-jump" } });
      servers.set(target.id, target);
      const factory = await createFactory();

      await factory.connect(target).catch(() => {
        /* the fake connection's tunnel stream is not a real Duplex; the chain
           having got that far is the assertion, not the outcome. */
      });
      expect(authFactory.connect).toHaveBeenCalledWith(jump);
    });
  });

  async function createPooledFactory() {
    const factory = await createFactory();
    const pool = new SshConnectionPool(factory, { enabled: true, idleTimeoutMs: 5000 });
    factory.setJumpHostConnectionFactory(pool);
    return { factory, pool };
  }

  it("delegates to authFactory when server has no proxy", async () => {
    const factory = await createFactory();
    const server = makeServer();
    const connection = await factory.connect(server);

    expect(authFactory.connect).toHaveBeenCalledWith(server);
    expect(connection).toBeDefined();
  });

  it("wraps a jump-host CONNECTION failure with jump-host provenance so it classifies as `proxy`, not `tcp` (PR #67 round 2)", async () => {
    const jumpServer = makeServer({ id: "srv-jump", name: "Jump Host", host: "jump.example.com" });
    const targetServer = makeServer({ proxy: { type: "ssh", jumpHostId: "srv-jump" } });
    servers.set("srv-jump", jumpServer);

    // The jump host itself is unreachable — the connect to it rejects with a RAW
    // socket error carrying no proxy/jump context.
    const jumpFailure = Object.assign(new Error("connect ECONNREFUSED 10.9.9.9:22"), { code: "ECONNREFUSED" });
    authFactory.connect = vi.fn(async (server: ServerConfig) => {
      if (server.id === "srv-jump") {
        throw jumpFailure;
      }
      return makeFakeConnection();
    });
    const factory = await createFactory();

    // Against the pre-fix code the raw ECONNREFUSED propagated verbatim (→ classifies
    // `tcp` → the SshPty altHost fallback would retry through the same dead jump host).
    const wrappedFailure = await factory.connect(targetServer).catch((error: unknown) => error);
    expect((wrappedFailure as Error).message).toMatch(/Jump host connection failed/);
    expect((wrappedFailure as Error).cause).toBe(jumpFailure);

    const { classifySshConnectionError } = await import("../../src/services/ssh/connectionDiagnostics");
    expect(
      classifySshConnectionError(
        new Error("Jump host connection failed (Jump Host): connect ECONNREFUSED 10.9.9.9:22")
      ).stage
    ).toBe("proxy");
  });

  it("threads context.onAuthMessage into authFactory.connect when server has no proxy", async () => {
    const factory = await createFactory();
    const server = makeServer();
    const onAuthMessage = vi.fn();

    await factory.connectWithContext(server, { onAuthMessage });

    expect(authFactory.connect).toHaveBeenCalledWith(server, { onAuthMessage });
  });

  it("threads onAuthMessage into both the jump-host and target authFactory.connect calls", async () => {
    const jumpServer = makeServer({ id: "srv-jump", name: "Jump Host", host: "jump.example.com" });
    const targetServer = makeServer({
      proxy: { type: "ssh", jumpHostId: "srv-jump" }
    });
    servers.set("srv-jump", jumpServer);

    const jumpConn = makeFakeConnection();
    const tunnelStream = { pause: vi.fn() } as unknown as Duplex;
    jumpConn.openDirectTcp = vi.fn(async () => tunnelStream);
    const targetConn = makeFakeConnection();

    const results = [jumpConn, targetConn];
    authFactory.connect = vi.fn(async (_server: ServerConfig, opts?: { sockFactory?: () => Promise<unknown> }) => {
      await opts?.sockFactory?.();
      return results.shift()!;
    });

    const factory = await createFactory();
    const onAuthMessage = vi.fn();
    await factory.connectWithContext(targetServer, { onAuthMessage });

    // Jump-host auth (no pool/jumpHostFactory configured) also gets the sink,
    // so MFA banners on the jump host surface too.
    expect(authFactory.connect).toHaveBeenNthCalledWith(1, jumpServer, { onAuthMessage });
    // Target auth gets it alongside the proxy sockFactory.
    expect(authFactory.connect).toHaveBeenNthCalledWith(2, targetServer, {
      sockFactory: expect.any(Function),
      route: expect.any(Function),
      onAuthMessage
    });
  });

  it("threads onAuthMessage through a pooled jump-host connection", async () => {
    const jumpServer = makeServer({ id: "srv-jump", name: "Jump Host", host: "jump.example.com" });
    const targetServer = makeServer({
      proxy: { type: "ssh", jumpHostId: "srv-jump" }
    });
    servers.set("srv-jump", jumpServer);

    const jumpConn = makeFakeConnection();
    const tunnelStream = { pause: vi.fn() } as unknown as Duplex;
    jumpConn.openDirectTcp = vi.fn(async () => tunnelStream);
    const targetConn = makeFakeConnection();

    const results = [jumpConn, targetConn];
    authFactory.connect = vi.fn(async (_server: ServerConfig, opts?: {
      sockFactory?: () => Promise<unknown>;
      onAuthMessage?: (text: string) => void;
    }) => {
      await opts?.sockFactory?.();
      if (_server.id === jumpServer.id) {
        opts?.onAuthMessage?.("Jump host banner");
      }
      return results.shift()!;
    });

    const { factory } = await createPooledFactory();
    const onAuthMessage = vi.fn();
    await factory.connectWithContext(targetServer, { onAuthMessage });

    expect(authFactory.connect).toHaveBeenNthCalledWith(1, jumpServer, {
      isActive: expect.any(Function), onAuthMessage: expect.any(Function), signal: expect.any(AbortSignal)
    });
    expect(onAuthMessage).toHaveBeenCalledWith("Jump host banner");
    expect(authFactory.connect).toHaveBeenNthCalledWith(2, targetServer, {
      sockFactory: expect.any(Function),
      route: expect.any(Function),
      onAuthMessage
    });
  });

  it("threads onAuthMessage into authFactory.connect for SOCKS5 proxy targets", async () => {
    const server = makeServer({ proxy: { type: "socks5", host: "proxy.local", port: 1080 } });
    const socket = { pause: vi.fn(), on: vi.fn(() => socket), removeListener: vi.fn(() => socket) };
    const socksMod = await import("socks");
    (socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ socket } as any);

    const factory = await createFactory();
    const onAuthMessage = vi.fn();
    await factory.connectWithContext(server, { onAuthMessage });

    expect(authFactory.connect).toHaveBeenCalledWith(server, {
      sockFactory: expect.any(Function),
      route: expect.any(Function),
      onAuthMessage
    });
    // The route is the endpoint of the very proxy object the sockFactory dials.
    const { proxyEndpointRoute } = await import("../../src/services/ssh/proxySshFactory");
    const { route } = (authFactory.connect as ReturnType<typeof vi.fn>).mock.calls[0][1] as { route: () => string };
    expect(route()).toBe(proxyEndpointRoute(server.proxy as Socks5Proxy));
  });

  it("wraps a SOCKS5 proxy-tunnel failure with proxy provenance so it classifies `proxy`, not `tcp` (PR #67 round 4)", async () => {
    const server = makeServer({ proxy: { type: "socks5", host: "proxy.local", port: 1080 } });
    const socksMod = await import("socks");
    // The proxy socket itself is refused — SocksClient surfaces a RAW errno with no
    // "proxy"/"socks" text. Against the pre-fix code this propagated verbatim, so the
    // reordered classifier (concrete errno before the broad proxy keyword) labelled it
    // `tcp` and the SshPty altHost fallback would retry through the same dead proxy.
    (socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(
      Object.assign(new Error("connect ECONNREFUSED 203.0.113.5:1080"), { code: "ECONNREFUSED" })
    );

    const factory = await createFactory();
    await expect(factory.connect(server)).rejects.toThrow(/Proxy connection failed/);

    const { classifySshConnectionError } = await import("../../src/services/ssh/connectionDiagnostics");
    expect(
      classifySshConnectionError(
        new Error("Proxy connection failed (socks5 proxy.local:1080): connect ECONNREFUSED 203.0.113.5:1080")
      ).stage
    ).toBe("proxy");
  });

  it("wraps an HTTP CONNECT proxy-tunnel failure with proxy provenance so it classifies `proxy`, not `tcp` (PR #67 round 4)", async () => {
    const server = makeServer({ proxy: { type: "http", host: "proxy.local", port: 8080 } });
    // The proxy socket errors: httpConnectHandshake rejects with
    // "HTTP CONNECT proxy error: connect ECONNREFUSED …". The reordered classifier
    // matches the concrete `econnrefused` before the broad proxy keyword, so without
    // the round-4 wrap this classifies `tcp` and the fallback would fire.
    const socket = createMockHttpSocket();
    await mockNetCreateConnectionWithSocket(socket);

    const factory = await createFactory();
    const pending = factory.connect(server);
    // Once the CONNECT request is written, emit a socket error to fail the tunnel.
    await waitForSocketWrite(socket as any);
    socket.emitError(Object.assign(new Error("connect ECONNREFUSED 203.0.113.5:8080"), { code: "ECONNREFUSED" }));

    await expect(pending).rejects.toThrow(/Proxy connection failed/);

    const { classifySshConnectionError } = await import("../../src/services/ssh/connectionDiagnostics");
    expect(
      classifySshConnectionError(
        new Error("Proxy connection failed (http proxy.local:8080): HTTP CONNECT proxy error: connect ECONNREFUSED 203.0.113.5:8080")
      ).stage
    ).toBe("proxy");
  });

  it("connects through SSH jump host", async () => {
    const jumpServer = makeServer({ id: "srv-jump", name: "Jump Host", host: "jump.example.com" });
    const targetServer = makeServer({
      proxy: { type: "ssh", jumpHostId: "srv-jump" }
    });
    servers.set("srv-jump", jumpServer);

    const jumpConn = makeFakeConnection();
    const tunnelStream = { pause: vi.fn() } as unknown as Duplex;
    jumpConn.openDirectTcp = vi.fn(async () => tunnelStream);

    const targetConn = makeFakeConnection();

    const results = [jumpConn, targetConn];
    authFactory.connect = vi.fn(async (_server: ServerConfig, opts?: { sockFactory?: () => Promise<unknown> }) => {
      await opts?.sockFactory?.();
      return results.shift()!;
    });

    const factory = await createFactory();
    const connection = await factory.connect(targetServer);

    // Should have connected to jump host first
    expect(authFactory.connect).toHaveBeenCalledWith(jumpServer);
    // Then opened a TCP tunnel (via the sockFactory the mock called)
    expect(jumpConn.openDirectTcp).toHaveBeenCalledWith("target.example.com", 22);
    // Stream should be paused to prevent banner data loss
    expect(tunnelStream.pause).toHaveBeenCalled();
    // Then connected to target with a sockFactory (not a raw sock)
    expect(authFactory.connect).toHaveBeenCalledWith(targetServer, { sockFactory: expect.any(Function), route: expect.any(Function) });
    // Result should be a ProxiedSshConnection
    expect(connection).toBeInstanceOf(ProxiedSshConnection);
  });

  it("throws when jump host server is not found", async () => {
    const targetServer = makeServer({
      proxy: { type: "ssh", jumpHostId: "nonexistent" }
    });

    const factory = await createFactory();
    await expect(factory.connect(targetServer)).rejects.toThrow("Jump host server not found");
  });

  it("throws on circular self-reference (A -> A)", async () => {
    const server = makeServer({
      id: "srv-self",
      proxy: { type: "ssh", jumpHostId: "srv-self" }
    });
    servers.set("srv-self", server);

    const factory = await createFactory();
    await expect(factory.connect(server)).rejects.toThrow("Circular proxy reference");
  });

  it("throws on circular chain (A -> B -> A)", async () => {
    const serverA = makeServer({
      id: "srv-a",
      name: "A",
      proxy: { type: "ssh", jumpHostId: "srv-b" }
    });
    const serverB = makeServer({
      id: "srv-b",
      name: "B",
      proxy: { type: "ssh", jumpHostId: "srv-a" }
    });
    servers.set("srv-a", serverA);
    servers.set("srv-b", serverB);

    const factory = await createFactory();
    await expect(factory.connect(serverA)).rejects.toThrow("Circular proxy reference");
  });

  it("supports chained jump hosts (A -> B -> C)", async () => {
    const serverC = makeServer({ id: "srv-c", name: "C", host: "c.example.com" });
    const serverB = makeServer({
      id: "srv-b",
      name: "B",
      host: "b.example.com",
      proxy: { type: "ssh", jumpHostId: "srv-c" }
    });
    const serverA = makeServer({
      id: "srv-a",
      name: "A",
      host: "a.example.com",
      proxy: { type: "ssh", jumpHostId: "srv-b" }
    });
    servers.set("srv-a", serverA);
    servers.set("srv-b", serverB);
    servers.set("srv-c", serverC);

    const connC = makeFakeConnection();
    const tunnelBC = { pause: vi.fn() } as unknown as Duplex;
    connC.openDirectTcp = vi.fn(async () => tunnelBC);

    const connB = makeFakeConnection();
    const tunnelAB = { pause: vi.fn() } as unknown as Duplex;
    connB.openDirectTcp = vi.fn(async () => tunnelAB);

    const connA = makeFakeConnection();

    // Each chained call also invokes sockFactory() to mirror real SilentAuthSshFactory
    // behaviour — guards against a regression where a code path forgets to call the factory.
    const results = [connC, connB, connA];
    authFactory.connect = vi.fn(async (_server: ServerConfig, opts?: { sockFactory?: () => Promise<unknown> }) => {
      await opts?.sockFactory?.();
      return results.shift()!;
    });

    const factory = await createFactory();
    const connection = await factory.connect(serverA);

    expect(authFactory.connect).toHaveBeenCalledTimes(3);
    expect(connection).toBeInstanceOf(ProxiedSshConnection);
  });

  it("reuses an active pooled jump host instead of re-authenticating it", async () => {
    const jumpServer = makeServer({ id: "srv-jump", name: "Jump Host", host: "jump.example.com" });
    const targetServer = makeServer({
      proxy: { type: "ssh", jumpHostId: "srv-jump" }
    });
    servers.set("srv-jump", jumpServer);

    const jumpConn = makeFakeConnection();
    const tunnelStream = { pause: vi.fn() } as unknown as Duplex;
    jumpConn.openDirectTcp = vi.fn(async () => tunnelStream);
    const targetConn = makeFakeConnection();

    const results = [jumpConn, targetConn];
    authFactory.connect = vi.fn(async (_server: ServerConfig, opts?: { sockFactory?: () => Promise<unknown> }) => {
      await opts?.sockFactory?.();
      return results.shift()!;
    });

    const { pool } = await createPooledFactory();
    const jumpLease = await pool.connect(jumpServer);
    const targetLease = await pool.connect(targetServer);

    expect(authFactory.connect).toHaveBeenCalledTimes(2);
    expect(authFactory.connect).toHaveBeenNthCalledWith(1, jumpServer, {
      isActive: expect.any(Function), onAuthMessage: expect.any(Function), signal: expect.any(AbortSignal)
    });
    expect(authFactory.connect).toHaveBeenNthCalledWith(2, targetServer, {
      sockFactory: expect.any(Function), route: expect.any(Function),
      isActive: expect.any(Function), onAuthMessage: expect.any(Function), signal: expect.any(AbortSignal)
    });
    expect(jumpConn.openDirectTcp).toHaveBeenCalledWith("target.example.com", 22);

    targetLease.dispose();
    expect(jumpConn.dispose).not.toHaveBeenCalled();
    jumpLease.dispose();
  });

  it("reuses a pooled proxied jump host in a chained setup (A -> B -> C)", async () => {
    const serverC = makeServer({ id: "srv-c", name: "C", host: "c.example.com" });
    const serverB = makeServer({
      id: "srv-b",
      name: "B",
      host: "b.example.com",
      proxy: { type: "ssh", jumpHostId: "srv-c" }
    });
    const serverA = makeServer({
      id: "srv-a",
      name: "A",
      host: "a.example.com",
      proxy: { type: "ssh", jumpHostId: "srv-b" }
    });
    servers.set("srv-a", serverA);
    servers.set("srv-b", serverB);
    servers.set("srv-c", serverC);

    const connC = makeFakeConnection();
    const tunnelBC = { pause: vi.fn() } as unknown as Duplex;
    connC.openDirectTcp = vi.fn(async () => tunnelBC);

    const connB = makeFakeConnection();
    const tunnelAB = { pause: vi.fn() } as unknown as Duplex;
    connB.openDirectTcp = vi.fn(async () => tunnelAB);

    const connA = makeFakeConnection();

    const results = [connC, connB, connA];
    authFactory.connect = vi.fn(async (_server: ServerConfig, opts?: { sockFactory?: () => Promise<unknown> }) => {
      await opts?.sockFactory?.();
      return results.shift()!;
    });

    const { pool } = await createPooledFactory();
    const leaseB = await pool.connect(serverB);
    const leaseA = await pool.connect(serverA);

    expect(authFactory.connect).toHaveBeenCalledTimes(3);
    expect(connB.openDirectTcp).toHaveBeenCalledWith("a.example.com", 22);

    leaseA.dispose();
    leaseB.dispose();
  });

  it("ProxiedSshConnection.dispose() cleans up both connections", () => {
    const inner = makeFakeConnection();
    const jump = makeFakeConnection();
    const proxied = new ProxiedSshConnection(inner, jumpHostCleanup(jump));

    proxied.dispose();

    expect(inner.dispose).toHaveBeenCalled();
    expect(jump.dispose).toHaveBeenCalled();
  });

  it("cleans up jump host if target connection fails", async () => {
    const jumpServer = makeServer({ id: "srv-jump", name: "Jump", host: "jump.example.com" });
    const targetServer = makeServer({
      proxy: { type: "ssh", jumpHostId: "srv-jump" }
    });
    servers.set("srv-jump", jumpServer);

    const jumpConn = makeFakeConnection();
    jumpConn.openDirectTcp = vi.fn(async () => ({ pause: vi.fn() } as unknown as Duplex));

    let callCount = 0;
    authFactory.connect = vi.fn(async (_server: ServerConfig, opts?: { sockFactory?: () => Promise<unknown> }) => {
      callCount++;
      if (callCount === 1) {
        return jumpConn; // jump host connection
      }
      // target connection: call sockFactory then throw auth error
      await opts?.sockFactory?.();
      throw new Error("Auth failed");
    });

    const factory = await createFactory();
    await expect(factory.connect(targetServer)).rejects.toThrow("Auth failed");
    expect(jumpConn.dispose).toHaveBeenCalled();
  });

  it("cleans up jump host if openDirectTcp fails", async () => {
    const jumpServer = makeServer({ id: "srv-jump", name: "Jump", host: "jump.example.com" });
    const targetServer = makeServer({
      proxy: { type: "ssh", jumpHostId: "srv-jump" }
    });
    servers.set("srv-jump", jumpServer);

    const jumpConn = makeFakeConnection();
    jumpConn.openDirectTcp = vi.fn(async () => { throw new Error("Connection refused"); });

    let callCount = 0;
    authFactory.connect = vi.fn(async (_server: ServerConfig, opts?: { sockFactory?: () => Promise<unknown> }) => {
      callCount++;
      if (callCount === 1) {
        return jumpConn; // jump host connection
      }
      // target connection: sockFactory calls openDirectTcp which throws
      await opts?.sockFactory?.();
      return makeFakeConnection();
    });

    const factory = await createFactory();
    await expect(factory.connect(targetServer)).rejects.toThrow("Connection refused");
    expect(jumpConn.dispose).toHaveBeenCalled();
  });

  it("throws immediately for circular chains when using pooled jump-host reuse", async () => {
    const serverA = makeServer({
      id: "srv-a",
      name: "A",
      host: "a.example.com",
      proxy: { type: "ssh", jumpHostId: "srv-b" }
    });
    const serverB = makeServer({
      id: "srv-b",
      name: "B",
      host: "b.example.com",
      proxy: { type: "ssh", jumpHostId: "srv-a" }
    });
    servers.set("srv-a", serverA);
    servers.set("srv-b", serverB);

    const { pool } = await createPooledFactory();
    await expect(pool.connect(serverA)).rejects.toThrow("Circular proxy reference");
  });

  it("does not reuse jump host connections when jump host multiplexing is disabled", async () => {
    const jumpServer = makeServer({
      id: "srv-jump",
      name: "Jump Host",
      host: "jump.example.com",
      multiplexing: false
    });
    const targetServer = makeServer({
      proxy: { type: "ssh", jumpHostId: "srv-jump" }
    });
    servers.set("srv-jump", jumpServer);

    const activeJumpConn = makeFakeConnection();
    const proxiedJumpConn = makeFakeConnection();
    const tunnelStream = { pause: vi.fn() } as unknown as Duplex;
    proxiedJumpConn.openDirectTcp = vi.fn(async () => tunnelStream);
    const targetConn = makeFakeConnection();

    const results = [activeJumpConn, proxiedJumpConn, targetConn];
    authFactory.connect = vi.fn(async (_server: ServerConfig, opts?: { sockFactory?: () => Promise<unknown> }) => {
      await opts?.sockFactory?.();
      return results.shift()!;
    });

    const { pool } = await createPooledFactory();
    const activeJumpLease = await pool.connect(jumpServer);
    const targetLease = await pool.connect(targetServer);

    expect(authFactory.connect).toHaveBeenCalledTimes(3);
    expect(authFactory.connect).toHaveBeenNthCalledWith(1, jumpServer);
    expect(authFactory.connect).toHaveBeenNthCalledWith(2, jumpServer, {
      isActive: expect.any(Function), onAuthMessage: expect.any(Function), signal: expect.any(AbortSignal)
    });
    expect(authFactory.connect).toHaveBeenNthCalledWith(3, targetServer, {
      sockFactory: expect.any(Function), route: expect.any(Function),
      isActive: expect.any(Function), onAuthMessage: expect.any(Function), signal: expect.any(AbortSignal)
    });
    expect(proxiedJumpConn.openDirectTcp).toHaveBeenCalledWith("target.example.com", 22);

    targetLease.dispose();
    activeJumpLease.dispose();
  });

  it("falls back to a standalone jump-host connection when a reused hop refuses extra channels", async () => {
    const jumpServer = makeServer({ id: "srv-jump", name: "Jump Host", host: "jump.example.com" });
    const targetServer = makeServer({
      proxy: { type: "ssh", jumpHostId: "srv-jump" }
    });
    servers.set("srv-jump", jumpServer);

    const pooledJumpConn = makeFakeConnection();
    pooledJumpConn.openDirectTcp = vi.fn(async () => {
      throw new Error("Channel open failure: Administratively prohibited");
    });

    const fallbackJumpConn = makeFakeConnection();
    const tunnelStream = { pause: vi.fn() } as unknown as Duplex;
    fallbackJumpConn.openDirectTcp = vi.fn(async () => tunnelStream);

    const targetConn = makeFakeConnection();

    // The mock must assign connections by server, not by call order, because
    // the fallback jump-host auth now happens INSIDE the sockFactory invocation
    // triggered by the targetServer call — so call order is:
    //   #1  authFactory.connect(jumpServer)        — initial pool warm-up → pooledJumpConn
    //   #2  authFactory.connect(targetServer, {sockFactory})  — target auth begins
    //         sockFactory() fires → openDirectTcp fails → fallback:
    //   #3    authFactory.connect(jumpServer)       — fallback jump auth → fallbackJumpConn
    //         sockFactory() resolves (uses fallbackJumpConn.openDirectTcp)
    //   #2  resolves with targetConn
    const connectionsByServer: Record<string, SshConnection[]> = {
      "srv-jump": [pooledJumpConn, fallbackJumpConn],
      "srv-target": [targetConn]
    };
    authFactory.connect = vi.fn(async (server: ServerConfig, opts?: { sockFactory?: () => Promise<unknown> }) => {
      await opts?.sockFactory?.();
      const queue = connectionsByServer[server.id];
      if (!queue || queue.length === 0) throw new Error(`Unexpected connect for ${server.id}`);
      return queue.shift()!;
    });

    const { pool } = await createPooledFactory();
    const jumpLease = await pool.connect(jumpServer);
    const targetLease = await pool.connect(targetServer);

    expect(authFactory.connect).toHaveBeenCalledTimes(3);
    expect(authFactory.connect).toHaveBeenCalledWith(jumpServer, {
      isActive: expect.any(Function), onAuthMessage: expect.any(Function), signal: expect.any(AbortSignal)
    });
    expect(authFactory.connect).toHaveBeenCalledWith(targetServer, {
      sockFactory: expect.any(Function), route: expect.any(Function),
      isActive: expect.any(Function), onAuthMessage: expect.any(Function), signal: expect.any(AbortSignal)
    });
    expect(fallbackJumpConn.openDirectTcp).toHaveBeenCalledWith("target.example.com", 22);

    targetLease.dispose();
    jumpLease.dispose();
  });

  it("sanitizes CRLF in HTTP CONNECT host and proxy username", async () => {
    const server = makeServer({
      host: "target.example.com\r\nX-Injected: 1",
      proxy: {
        type: "http",
        host: "proxy.local",
        port: 3128,
        username: "attacker\r\nX-Auth: 1"
      }
    });
    vault = createVault({ [HTTP_CRLF_KEY]: "pw-1" });

    const socket = createMockHttpSocket();
    await mockNetCreateConnectionWithSocket(socket);

    const factory = await createFactory();
    const promise = factory.connect(server);
    await waitForSocketWrite(socket);
    socket.emitData("HTTP/1.1 200 Connection Established\r\n\r\n");
    await promise;

    const request = String(socket.write.mock.calls[0][0]);
    expect(request).not.toContain("\r\nX-Injected: 1\r\n");
    const headerMatch = request.match(/Proxy-Authorization: Basic ([^\r\n]+)/);
    expect(headerMatch).toBeTruthy();
    const decoded = Buffer.from(headerMatch![1], "base64").toString("utf8");
    expect(decoded).not.toContain("\r");
    expect(decoded).not.toContain("\n");
  });

  it("rejects oversized HTTP CONNECT responses and destroys socket", async () => {
    const server = makeServer({
      proxy: { type: "http", host: "proxy.local", port: 3128 }
    });
    const socket = createMockHttpSocket();
    await mockNetCreateConnectionWithSocket(socket);

    const factory = await createFactory();
    const promise = factory.connect(server);
    await new Promise<void>((resolve) => setImmediate(resolve));
    socket.emitData("A".repeat(70000));

    await expect(promise).rejects.toThrow("HTTP CONNECT proxy response too large");
    expect(socket.destroy).toHaveBeenCalled();
    // authFactory.connect is called with sockFactory; the failure propagates through
    // sockFactory() when the HTTP handshake inside it fails.
    expect(authFactory.connect).toHaveBeenCalledTimes(1);
  });

  it("preserves interaction-required from a noninteractive jump hop", async () => {
    const jump = makeServer({ id: "srv-jump", name: "bastion" });
    const target = makeServer({ proxy: { type: "ssh", jumpHostId: jump.id } });
    servers.set(jump.id, jump);
    servers.set(target.id, target);
    const factory = await createFactory();
    const jumpFactory: ContextAwareSshFactory = {
      connect: vi.fn(async () => makeFakeConnection()),
      connectWithContext: vi.fn(async () => {
        throw new SshInteractionRequiredError("jump authentication requires input");
      })
    };
    factory.setJumpHostConnectionFactory(jumpFactory);

    await expect(factory.connectWithContext(target, { interaction: "noninteractive" }))
      .rejects.toMatchObject({ code: "interaction-required" });

    expect(jumpFactory.connectWithContext).toHaveBeenCalledWith(jump, expect.objectContaining({ interaction: "noninteractive" }));
    expect(authFactory.connect).not.toHaveBeenCalled();
  });

  it("carries the noninteractive policy through every nested SSH jump hop", async () => {
    const finalJump = makeServer({ id: "srv-jump-final", name: "final bastion" });
    const firstJump = makeServer({
      id: "srv-jump-first",
      name: "first bastion",
      proxy: { type: "ssh", jumpHostId: finalJump.id }
    });
    const target = makeServer({ proxy: { type: "ssh", jumpHostId: firstJump.id } });
    servers.set(finalJump.id, finalJump);
    servers.set(firstJump.id, firstJump);
    servers.set(target.id, target);
    const factory = await createFactory();
    const refusal = new SshInteractionRequiredError("final jump authentication requires input");
    const jumpContexts: Array<{ server: ServerConfig; context?: any }> = [];
    const jumpFactory: ContextAwareSshFactory = {
      connect: vi.fn(async () => makeFakeConnection()),
      connectWithContext: vi.fn(async (server: ServerConfig, context?: any) => {
        jumpContexts.push({ server, context });
        if (server.id === firstJump.id) {
          return factory.connectWithContext(server, context);
        }
        throw refusal;
      })
    };
    factory.setJumpHostConnectionFactory(jumpFactory);
    const signal = new AbortController().signal;

    await expect(factory.connectWithContext(target, { interaction: "noninteractive", signal }))
      .rejects.toBe(refusal);

    expect(jumpContexts.map(({ server }) => server.id)).toEqual([firstJump.id, finalJump.id]);
    for (const { context } of jumpContexts) {
      expect(context).toMatchObject({ interaction: "noninteractive", signal });
    }
    expect(authFactory.connect).not.toHaveBeenCalled();
  });

  it("pushes back trailing HTTP CONNECT data so SSH banner is preserved", async () => {
    const server = makeServer({
      proxy: { type: "http", host: "proxy.local", port: 3128 }
    });
    const socket = createMockHttpSocket();
    await mockNetCreateConnectionWithSocket(socket);

    const factory = await createFactory();
    const promise = factory.connect(server);
    await new Promise<void>((resolve) => setImmediate(resolve));
    socket.emitData("HTTP/1.1 200 OK\r\nProxy-Agent: test\r\n\r\nSSH-2.0-test-banner");
    await promise;

    expect(socket.pause).toHaveBeenCalledTimes(1);
    expect(socket.pause.mock.invocationCallOrder[0]).toBeLessThan(socket.unshift.mock.invocationCallOrder[0]);
    expect(socket.unshift).toHaveBeenCalledTimes(1);
    const pushed = socket.unshift.mock.calls[0][0] as Buffer;
    expect(pushed.toString()).toBe("SSH-2.0-test-banner");
  });

  it.each(["combined", "binary", "fragmented", "header-only", "large-payload"])(
    "preserves the HTTP CONNECT tunnel bytes until the consumer resumes (%s)",
    async (mode) => {
      const server = makeServer({
        proxy: { type: "http", host: "proxy.local", port: 3128 }
      });
      // A real Readable's flowing/unshift semantics, not a mock that merely
      // records calls. push() supplies the exact TCP read boundaries.
      const stream = new Duplex({
        read() {},
        write(_chunk, _encoding, callback) { callback(); }
      });
      const socket = Object.assign(stream, {
        setTimeout: vi.fn((_ms: number, callback?: () => void) => {
          if (callback) stream.once("timeout", callback);
          return stream;
        })
      });
      const write = vi.spyOn(socket, "write");
      await mockNetCreateConnectionWithSocket(socket);
      const header = Buffer.from("HTTP/1.1 200 OK\r\nProxy-Agent: test\r\n\r\n");
      const banner = Buffer.from("SSH-2.0-test-banner\r\n");
      const binary = Buffer.from([0x00, 0xff, 0x80, 0xc3, 0x28, 0xfe]);
      const trailing = mode === "header-only" ? Buffer.alloc(0)
        : mode === "combined" ? banner
        : mode === "large-payload" ? Buffer.concat([banner, Buffer.alloc(65536, 0xff)])
        : Buffer.concat([banner, binary]);
      const later = Buffer.from([0x01, 0x02, 0xff]);

      let connection: SshConnection | undefined;
      try {
        const factory = await createFactory();
        const promise = factory.connect(server);
        await waitForSocketWrite({ write });
        if (mode === "fragmented") {
          socket.push(header.subarray(0, -1));
          socket.push(Buffer.concat([header.subarray(-1), trailing]));
        } else {
          socket.push(Buffer.concat([header, trailing]));
        }
        connection = await promise;

        // Authentication may not attach its reader immediately. Any subsequent
        // data must also stay buffered until that reader explicitly resumes.
        await new Promise<void>((resolve) => setImmediate(resolve));
        socket.push(later);
        await new Promise<void>((resolve) => setImmediate(resolve));
        const paused = socket.readableFlowing === false;
        expect(socket.listenerCount("data")).toBe(0);
        expect(socket.destroyed).toBe(false);

        const received: Buffer[] = [];
        socket.on("data", (chunk: Buffer) => received.push(chunk));
        socket.resume();
        await new Promise<void>((resolve) => setImmediate(resolve));
        // Not toEqual: a 64 KiB Buffer diff takes minutes to render on failure.
        const got = Buffer.concat(received);
        const want = Buffer.concat([trailing, later]);
        expect(got.length).toBe(want.length);
        expect(got.equals(want)).toBe(true);
        expect(paused).toBe(true);
        expect(socket.setTimeout).toHaveBeenLastCalledWith(0);
        expect(socket.listenerCount("timeout")).toBe(0);

        const onClose = vi.fn();
        connection.onClose(onClose);
        connection.dispose();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(socket.destroyed).toBe(true);
        expect(onClose).toHaveBeenCalledTimes(1);
      } finally {
        connection?.dispose();
        socket.destroy();
      }
    }
  );

  // A real proxy on loopback: end, close, error and timeout arrive in the order
  // and form Node really produces them. A call-recording mock cannot show that a
  // handshake whose proxy hung up never settles — the bug these tests pin.
  describe("HTTP CONNECT handshake lifecycle over loopback TCP", () => {
    const httpServer = (): ServerConfig => makeServer({ proxy: { type: "http", host: "proxy.local", port: 3128 } });
    const okHeader = Buffer.from("HTTP/1.1 200 Connection established\r\n\r\n");
    const opened: NetSocket[] = [];
    let closeProxy: (() => Promise<void>) | undefined;

    afterEach(async () => {
      for (const socket of opened.splice(0)) {
        socket.destroy();
      }
      await closeProxy?.();
      closeProxy = undefined;
    });

    /** Starts a proxy that runs `answer` once the CONNECT request is complete; routes the factory's dial to it. */
    async function startProxy(answer: (proxySide: NetSocket) => void) {
      const realNet = await vi.importActual<typeof import("node:net")>("node:net");
      // Only the sides that received a CONNECT: the baseline socket below connects too.
      const proxySides: NetSocket[] = [];
      const clientSockets: NetSocket[] = [];
      const proxy = realNet.createServer((proxySide) => {
        opened.push(proxySide);
        proxySide.on("error", () => {});
        let request = Buffer.alloc(0);
        let answered = false;
        proxySide.on("data", (chunk: Buffer) => {
          request = Buffer.concat([request, chunk]);
          if (!answered && request.includes("\r\n\r\n")) {
            answered = true;
            proxySides.push(proxySide);
            answer(proxySide);
          }
        });
      });
      await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
      const { port } = proxy.address() as AddressInfo;
      closeProxy = () => new Promise<void>((resolve) => proxy.close(() => resolve()));
      const netMod = await import("node:net");
      (netMod.createConnection as unknown as ReturnType<typeof vi.fn>).mockImplementation(
        (_port: number, _host: string, onConnect?: () => void) => {
          const socket = realNet.createConnection(port, "127.0.0.1", onConnect);
          clientSockets.push(socket);
          opened.push(socket);
          return socket;
        }
      );
      // Listener counts of a plain connected socket: Node's own listeners, none of the handshake's.
      const plain = realNet.createConnection(port, "127.0.0.1");
      opened.push(plain);
      await new Promise<void>((resolve) => plain.once("connect", () => resolve()));
      const baseline = listenerCounts(plain);
      return { proxySides, clientSockets, baseline };
    }

    function listenerCounts(socket: NetSocket) {
      return Object.fromEntries(
        ["data", "end", "close", "error", "timeout", "newListener"].map((event) => [event, socket.listenerCount(event)])
      ) as Record<"data" | "end" | "close" | "error" | "timeout" | "newListener", number>;
    }

    it("rejects promptly when the proxy closes before sending any response", async () => {
      const { clientSockets } = await startProxy((proxySide) => proxySide.end());
      const factory = await createFactory();

      await expect(settleWithin(factory.connect(httpServer()))).rejects.toThrow(
        /HTTP CONNECT proxy closed the connection before completing its response/
      );
      expect(clientSockets[0].destroyed).toBe(true);
    });

    it("rejects promptly when the proxy closes after an incomplete 200 header", async () => {
      const { clientSockets } = await startProxy((proxySide) => proxySide.end("HTTP/1.1 200 Connection established\r\n"));
      const factory = await createFactory();

      await expect(settleWithin(factory.connect(httpServer()))).rejects.toThrow(
        /HTTP CONNECT proxy closed the connection before completing its response/
      );
      expect(clientSockets[0].destroyed).toBe(true);
    });

    it("rejects promptly when the proxy socket errors before responding", async () => {
      const { clientSockets } = await startProxy((proxySide) => proxySide.resetAndDestroy());
      const factory = await createFactory();

      await expect(settleWithin(factory.connect(httpServer()))).rejects.toThrow(/HTTP CONNECT proxy error: .*ECONNRESET/);
      expect(clientSockets[0].destroyed).toBe(true);
    });

    it("rejects and destroys the socket when the proxy never answers within the timeout", async () => {
      const { clientSockets } = await startProxy(() => {});
      const factory = await createFactory();
      // The public setter clamps to a 5 s floor; the idle timer itself is what is under test.
      (factory as unknown as { proxyTimeoutMs: number }).proxyTimeoutMs = 100;

      await expect(settleWithin(factory.connect(httpServer()))).rejects.toThrow(/HTTP CONNECT proxy handshake timed out/);
      expect(clientSockets[0].destroyed).toBe(true);
    });

    it("hands off with no handshake listeners attached, keeping the tunnel bytes and error ownership for the consumer", async () => {
      const banner = Buffer.from("SSH-2.0-test-banner\r\n");
      const later = Buffer.from([0x00, 0xff, 0x80]);
      const { proxySides, baseline } = await startProxy((proxySide) => proxySide.write(Buffer.concat([okHeader, banner])));
      let atHandoff: ReturnType<typeof listenerCounts> | undefined;
      let afterConsumerAttached: ReturnType<typeof listenerCounts> | undefined;
      let received: Buffer | undefined;
      let timerAfterHandoff: number | undefined;
      authFactory.connect = vi.fn(async (_server: ServerConfig, opts?: { sockFactory?: () => Promise<unknown> }) => {
        const socket = (await opts!.sockFactory!()) as NetSocket;
        atHandoff = listenerCounts(socket);
        timerAfterHandoff = socket.timeout;
        // What ssh2's Client.connect does: own errors, then read.
        socket.on("error", () => {});
        afterConsumerAttached = listenerCounts(socket);
        const chunks: Buffer[] = [];
        socket.on("data", (chunk: Buffer) => chunks.push(chunk));
        socket.resume();
        proxySides[0].write(later);
        const expected = Buffer.concat([banner, later]);
        await settleWithin((async () => {
          while (Buffer.concat(chunks).length < expected.length) {
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        })());
        received = Buffer.concat(chunks);
        return makeFakeConnection();
      });
      const factory = await createFactory();

      await settleWithin(factory.connect(httpServer()));

      // Only the hold (error, close, and its newListener watch) remains; no
      // parser, no handshake early-close or timeout handler, and the idle timer is off.
      expect(atHandoff).toEqual({
        ...baseline,
        error: baseline.error + 1,
        close: baseline.close + 1,
        newListener: baseline.newListener + 1
      });
      expect(timerAfterHandoff).toBe(0);
      // The hold steps aside once the consumer owns errors: later errors reach only the consumer.
      expect(afterConsumerAttached).toEqual({ ...baseline, error: baseline.error + 1 });
      expect(received).toEqual(Buffer.concat([banner, later]));
    });

    it("holds an error raised after handoff until the consumer attaches, then delivers it, never uncaught", async () => {
      const { proxySides } = await startProxy((proxySide) => proxySide.write(okHeader));
      const uncaught = vi.fn();
      process.on("uncaughtException", uncaught);
      let consumerError: NodeJS.ErrnoException | undefined;
      authFactory.connect = vi.fn(async (_server: ServerConfig, opts?: { sockFactory?: () => Promise<unknown> }) => {
        const socket = (await opts!.sockFactory!()) as NetSocket;
        // Login preparation (key file read, agent query) is still running and
        // ssh2 has attached nothing when the proxy resets the tunnel.
        proxySides[0].resetAndDestroy();
        await settleWithin((async () => {
          while (!socket.destroyed) {
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        })());
        // Let the socket's error emission run while nothing owns it.
        await new Promise<void>((resolve) => setImmediate(resolve));
        // ssh2's Client.connect now attaches its error listener to the dead socket;
        // without the held error it would wait out its whole readyTimeout.
        consumerError = await settleWithin(new Promise<Error>((resolve) => socket.once("error", resolve)), 500).catch(() => undefined);
        return makeFakeConnection();
      });
      const factory = await createFactory();

      try {
        await settleWithin(factory.connect(httpServer()));
        expect(uncaught).not.toHaveBeenCalled();
        expect(consumerError?.code).toBe("ECONNRESET");
      } finally {
        process.removeListener("uncaughtException", uncaught);
      }
    });

    it("keeps holding a held error when the first error listener is removed in the same tick", async () => {
      const { proxySides } = await startProxy((proxySide) => proxySide.write(okHeader));
      const uncaught = vi.fn();
      process.on("uncaughtException", uncaught);
      let consumerError: NodeJS.ErrnoException | undefined;
      authFactory.connect = vi.fn(async (_server: ServerConfig, opts?: { sockFactory?: () => Promise<unknown> }) => {
        const socket = (await opts!.sockFactory!()) as NetSocket;
        proxySides[0].resetAndDestroy();
        await settleWithin((async () => {
          while (!socket.destroyed) {
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        })());
        await new Promise<void>((resolve) => setImmediate(resolve));
        // A transient listener (one that `once`-waits and is cancelled, say)
        // is not the owner: the replay must not fire into an empty listener list.
        const transient = (): void => {};
        socket.on("error", transient);
        socket.removeListener("error", transient);
        await new Promise<void>((resolve) => setImmediate(resolve));
        consumerError = await settleWithin(new Promise<Error>((resolve) => socket.once("error", resolve)), 500).catch(() => undefined);
        return makeFakeConnection();
      });
      const factory = await createFactory();

      try {
        await settleWithin(factory.connect(httpServer()));
        expect(uncaught).not.toHaveBeenCalled();
        expect(consumerError?.code).toBe("ECONNRESET");
      } finally {
        process.removeListener("uncaughtException", uncaught);
      }
    });

    it("keeps guarding errors when a listener is added and removed in one tick before anything is held", async () => {
      const { proxySides } = await startProxy((proxySide) => proxySide.write(okHeader));
      const uncaught = vi.fn();
      process.on("uncaughtException", uncaught);
      let consumerError: NodeJS.ErrnoException | undefined;
      authFactory.connect = vi.fn(async (_server: ServerConfig, opts?: { sockFactory?: () => Promise<unknown> }) => {
        const socket = (await opts!.sockFactory!()) as NetSocket;
        const close = watchClose(socket);
        // Nothing is held yet: the transient listener must not end the guard.
        const transient = (): void => {};
        socket.on("error", transient);
        socket.removeListener("error", transient);
        await new Promise<void>((resolve) => setImmediate(resolve));
        proxySides[0].resetAndDestroy();
        // net emits `error` before `close`, so the reset has gone unowned by now.
        await close.wait();
        consumerError = await settleWithin(new Promise<Error>((resolve) => socket.once("error", resolve)), 500).catch(() => undefined);
        return makeFakeConnection();
      });
      const factory = await createFactory();

      try {
        await settleWithin(factory.connect(httpServer()));
        expect(uncaught).not.toHaveBeenCalled();
        expect(consumerError?.code).toBe("ECONNRESET");
      } finally {
        process.removeListener("uncaughtException", uncaught);
      }
    });

    // Watches for the `close` event itself, which is what ssh2 must have missed
    // for the hold to matter. Not `socket.closed` or `destroyed`: net sets both
    // before it emits `close`, which waits for the handle to close, so a consumer
    // attached in between still sees the close itself.
    // Call it straight after handoff, before any await, so it cannot miss the event.
    function watchClose(socket: NetSocket) {
      let emitted = false;
      const closed = new Promise<void>((resolve) => socket.once("close", () => {
        emitted = true;
        resolve();
      }));
      return { emitted: () => emitted, wait: () => settleWithin(closed) };
    }

    // With a real ssh2 Client as the consumer, attached once `ready` resolves —
    // an async gap like the key-file read in buildConnectConfig. ssh2 never sees
    // end/close that fired before it attached, so only the hold can fail it
    // before readyTimeout.
    async function attachSsh2After(socket: NetSocket, close: ReturnType<typeof watchClose>, ready: Promise<void>) {
      await ready;
      const closedBeforeAttach = close.emitted();
      const { Client } = await import("ssh2");
      const client = new Client();
      const errors: Error[] = [];
      client.on("error", (error: Error) => errors.push(error));
      const closed = new Promise<void>((resolve) => client.once("close", () => resolve()));
      const failed = new Promise<void>((resolve) => client.once("error", () => resolve()));
      client.connect({ sock: socket, username: "user", readyTimeout: 60_000 });
      return { client, errors, closed, failed, closedBeforeAttach };
    }

    it.each([
      ["in the same segment as the 200", (proxySide: NetSocket) => proxySide.end(okHeader)],
      ["30 ms after the 200", (proxySide: NetSocket) => {
        proxySide.write(okHeader);
        setTimeout(() => proxySide.end(), 30);
      }]
    ])("fails ssh2 at once when the proxy closes the tunnel cleanly %s, before ssh2 attaches", async (_label, answer) => {
      await startProxy(answer);
      let outcome: Awaited<ReturnType<typeof attachSsh2After>> | undefined;
      authFactory.connect = vi.fn(async (_server: ServerConfig, opts?: { sockFactory?: () => Promise<unknown> }) => {
        const socket = (await opts!.sockFactory!()) as NetSocket;
        // Attach only once the tunnel has closed, so the premise holds by construction.
        const close = watchClose(socket);
        outcome = await attachSsh2After(socket, close, close.wait());
        await settleWithin(outcome.failed, 1_000).catch(() => undefined);
        outcome.client.end();
        return makeFakeConnection();
      });
      const factory = await createFactory();

      await settleWithin(factory.connect(httpServer()), 3_000);

      // The premise: the tunnel really was gone before ssh2 attached.
      expect(outcome?.closedBeforeAttach).toBe(true);
      expect(outcome?.errors.map((error) => error.message)).toEqual(["The proxy closed the tunnel before SSH started"]);
    });

    it("leaves a FIN behind buffered tunnel bytes to ssh2, holding nothing", async () => {
      const banner = Buffer.from("SSH-2.0-test-banner\r\n");
      await startProxy((proxySide) => proxySide.end(Buffer.concat([okHeader, banner])));
      let outcome: Awaited<ReturnType<typeof attachSsh2After>> | undefined;
      authFactory.connect = vi.fn(async (_server: ServerConfig, opts?: { sockFactory?: () => Promise<unknown> }) => {
        const socket = (await opts!.sockFactory!()) as NetSocket;
        outcome = await attachSsh2After(socket, watchClose(socket), new Promise<void>((resolve) => setTimeout(resolve, 100)));
        await settleWithin(outcome.closed, 1_000);
        return makeFakeConnection();
      });
      const factory = await createFactory();

      await settleWithin(factory.connect(httpServer()), 3_000);

      // The buffered banner kept the paused socket open; ssh2 read it and then the
      // FIN itself, so the hold must not add its own "closed" report.
      expect(outcome?.closedBeforeAttach).toBe(false);
      expect(outcome?.errors.map((error) => error.message)).not.toContain("The proxy closed the tunnel before SSH started");
    });
  });

  it("emits onClose when an HTTP CONNECT proxy socket closes after connection", async () => {
    const server = makeServer({
      proxy: { type: "http", host: "proxy.local", port: 3128 }
    });
    const socket = createMockHttpSocket();
    await mockNetCreateConnectionWithSocket(socket);
    const targetConn = makeFakeConnection();
    // This mock must call sockFactory so the HTTP handshake fires and lastSock is set.
    authFactory.connect = vi.fn(async (_server: ServerConfig, opts?: { sockFactory?: () => Promise<unknown> }) => {
      await opts?.sockFactory?.();
      return targetConn;
    });

    const factory = await createFactory();
    const connection = await (async () => {
      const promise = factory.connect(server);
      await new Promise<void>((resolve) => setImmediate(resolve));
      socket.emitData("HTTP/1.1 200 Connection Established\r\n\r\n");
      return promise;
    })();

    const listener = vi.fn();
    connection.onClose(listener);
    socket.emitClose();

    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("passes the configured timeout to SOCKS5 proxy handshakes", async () => {
    const server = makeServer({
      proxy: { type: "socks5", host: "proxy.local", port: 1080 }
    });
    const socket = {
      pause: vi.fn(),
      on: vi.fn(() => socket),
      removeListener: vi.fn(() => socket)
    };
    const socksMod = await import("socks");
    (socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ socket } as any);

    const { ProxySshFactory } = await import("../../src/services/ssh/proxySshFactory");
    const factory = new ProxySshFactory(
      authFactory,
      (id: string) => servers.get(id),
      vault,
      42_000
    );

    await factory.connect(server);

    expect(socksMod.SocksClient.createConnection).toHaveBeenCalledWith(
      expect.objectContaining({ timeout: 42_000 })
    );
    expect(socket.pause).toHaveBeenCalled();
  });

  // Fix A (issue #48 PR-T1b / PR #62 Codex round 6) — the per-connect proxy-password
  // prompt §5.3 assumed but was never built. Before the fix, a username-bearing
  // socks5/http proxy with no stored secret sent an empty password (`?? ""`), so a
  // template-applied authenticated proxy failed to connect. These falsify that gap.
  function makeSimpleSocks5Socket() {
    const socket: any = {
      pause: vi.fn(),
      on: vi.fn(() => socket),
      removeListener: vi.fn(() => socket)
    };
    return socket;
  }

  async function createFactoryWithPrompt(
    prompt: (server: ServerConfig, proxy: any) => Promise<{ password: string; save: boolean } | undefined>
  ) {
    const { ProxySshFactory } = await import("../../src/services/ssh/proxySshFactory");
    return new ProxySshFactory(
      authFactory,
      (id: string) => servers.get(id),
      vault,
      60_000,
      prompt
    );
  }

  it.each([
    { type: "socks5" as const, host: "socks.example", port: 1080, username: "proxy-user" },
    { type: "http" as const, host: "http.example", port: 8080, username: "proxy-user" }
  ])("refuses an unsaved $type proxy password without opening its prompt", async (proxy) => {
    const target = makeServer({ id: `target-${proxy.type}`, proxy });
    servers.set(target.id, target);
    const prompt = vi.fn(async () => ({ password: "should-not-be-requested", save: false }));
    const factory = await createFactoryWithPrompt(prompt);

    await expect(factory.connectWithContext(target, { interaction: "noninteractive" }))
      .rejects.toMatchObject({ code: "interaction-required" });

    expect(prompt).not.toHaveBeenCalled();
    expect(authFactory.connect).not.toHaveBeenCalled();
  });

  it("closes an active proxy-password prompt and releases the shared queue when its last owner ends", async () => {
    const proxied = makeServer({ id: "proxied", authType: "agent", proxy: { type: "socks5", host: "proxy.local", port: 1080, username: "puser" } });
    const next = makeServer({ id: "next" });
    servers.set(proxied.id, proxied);
    servers.set(next.id, next);
    const opened: string[] = [];
    const passwordPrompt: PasswordPrompt = { prompt: vi.fn(async () => {
      opened.push("next");
      return { password: "target-pw", save: false };
    }) };
    const connector: SshConnector = { connect: vi.fn(async () => makeFakeConnection()) };
    const realAuth = new SilentAuthSshFactory(connector, vault, passwordPrompt, undefined, undefined, (id) => servers.get(id));
    let proxySignal: AbortSignal | undefined;
    const proxyPrompt = vi.fn((_server: ServerConfig, _proxy: Socks5Proxy | HttpConnectProxy, signal?: AbortSignal) => {
      opened.push("proxy");
      proxySignal = signal;
      return new Promise<{ password: string; save: boolean } | undefined>((resolve) => {
        signal?.addEventListener("abort", () => resolve(undefined), { once: true });
      });
    });
    const { ProxySshFactory } = await import("../../src/services/ssh/proxySshFactory");
    const factory = new ProxySshFactory(realAuth, (id) => servers.get(id), vault, 60_000, proxyPrompt);
    let active = true;

    const abandoned = factory.connectWithContext(proxied, { isActive: () => active });
    const abandonedFailure = abandoned.catch((error: unknown) => error);
    await vi.waitFor(() => expect(opened).toEqual(["proxy"]));
    const later = realAuth.connect(next);
    active = false;

    await vi.waitFor(() => expect(opened).toEqual(["proxy", "next"]));
    expect(proxySignal?.aborted).toBe(true);
    expect((await abandonedFailure as Error).message).toContain("connection attempt ended");
    await expect(later).resolves.toBeDefined();
  });

  it("keeps a shared proxy-password prompt open while another owner remains live", async () => {
    const proxied = makeServer({ authType: "agent", proxy: { type: "socks5", host: "proxy.local", port: 1080, username: "puser" } });
    servers.set(proxied.id, proxied);
    const connector: SshConnector = { connect: vi.fn(async () => makeFakeConnection()) };
    const realAuth = new SilentAuthSshFactory(connector, vault, { prompt: vi.fn() }, undefined, undefined, (id) => servers.get(id));
    let proxySignal: AbortSignal | undefined;
    let answer!: (value: { password: string; save: boolean }) => void;
    const proxyPrompt = vi.fn((_server: ServerConfig, _proxy: Socks5Proxy | HttpConnectProxy, signal?: AbortSignal) => {
      proxySignal = signal;
      return new Promise<{ password: string; save: boolean }>((resolve) => { answer = resolve; });
    });
    const { ProxySshFactory } = await import("../../src/services/ssh/proxySshFactory");
    const factory = new ProxySshFactory(realAuth, (id) => servers.get(id), vault, 60_000, proxyPrompt);
    const socksMod = await import("socks");
    (socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ socket: makeSimpleSocks5Socket() } as any);
    let firstActive = true;

    const first = factory.connectWithContext(proxied, { isActive: () => firstActive });
    const firstFailure = first.catch((error: unknown) => error);
    await vi.waitFor(() => expect(proxyPrompt).toHaveBeenCalledTimes(1));
    const second = factory.connectWithContext(proxied, { isActive: () => true });
    await vi.waitFor(() => {
      const shared = (factory as unknown as { sharedProxyPasswords: Map<string, { owners: unknown[] }> }).sharedProxyPasswords.get(proxied.id);
      expect(shared?.owners).toHaveLength(2);
    });
    firstActive = false;
    await new Promise<void>((resolve) => setTimeout(resolve, 120));
    expect(proxySignal?.aborted).toBe(false);

    answer({ password: "proxy-pw", save: false });
    expect((await firstFailure as Error).message).toContain("connection attempt ended");
    await expect(second).resolves.toBeDefined();
    expect(proxyPrompt).toHaveBeenCalledTimes(1);
  });

  it("waits for an open SSH password prompt before asking for a proxy password", async () => {
    const direct = makeServer({ id: "direct" });
    const proxied = makeServer({ id: "proxied", proxy: { type: "socks5", host: "proxy.local", port: 1080, username: "puser" } });
    servers.set(direct.id, direct);
    servers.set(proxied.id, proxied);
    const opened: string[] = [];
    let answerDirect!: (value: { password: string; save: boolean }) => void;
    const directPrompt: PasswordPrompt = {
      prompt: vi.fn((server: ServerConfig) => {
        if (server.id !== direct.id) return Promise.resolve({ password: "target-pw", save: false });
        opened.push("server");
        return new Promise<{ password: string; save: boolean }>((resolve) => { answerDirect = resolve; });
      })
    };
    const connector: SshConnector = { connect: vi.fn(async () => makeFakeConnection()) };
    const realAuth = new SilentAuthSshFactory(connector, vault, directPrompt, undefined, undefined, (id) => servers.get(id));
    const proxyPrompt = vi.fn(async () => {
      opened.push("proxy");
      return { password: "proxy-pw", save: false };
    });
    const { ProxySshFactory } = await import("../../src/services/ssh/proxySshFactory");
    const factory = new ProxySshFactory(realAuth, (id) => servers.get(id), vault, 60_000, proxyPrompt);
    const socksMod = await import("socks");
    (socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ socket: makeSimpleSocks5Socket() } as any);

    const first = realAuth.connect(direct);
    await vi.waitFor(() => expect(opened).toEqual(["server"]));
    const second = factory.connect(proxied);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(opened).toEqual(["server"]);

    answerDirect({ password: "server-pw", save: false });
    await Promise.all([first, second]);
    expect(opened).toEqual(["server", "proxy"]);
  });

  it("does not open a queued proxy password prompt after its server record is replaced", async () => {
    const direct = makeServer({ id: "direct" });
    const proxied = makeServer({ id: "proxied", proxy: { type: "socks5", host: "proxy.local", port: 1080, username: "puser" } });
    servers.set(direct.id, direct);
    servers.set(proxied.id, proxied);
    const opened: string[] = [];
    let answerDirect!: (value: { password: string; save: boolean }) => void;
    const directPrompt: PasswordPrompt = {
      prompt: vi.fn((server: ServerConfig) => {
        opened.push("server");
        return server.id === direct.id
          ? new Promise<{ password: string; save: boolean }>((resolve) => { answerDirect = resolve; })
          : Promise.resolve({ password: "target-pw", save: false });
      })
    };
    const connector: SshConnector = { connect: vi.fn(async () => makeFakeConnection()) };
    const realAuth = new SilentAuthSshFactory(connector, vault, directPrompt, undefined, undefined, (id) => servers.get(id));
    const proxyPrompt = vi.fn(async () => {
      opened.push("proxy");
      return { password: "proxy-pw", save: false };
    });
    const { ProxySshFactory } = await import("../../src/services/ssh/proxySshFactory");
    const factory = new ProxySshFactory(realAuth, (id) => servers.get(id), vault, 60_000, proxyPrompt);
    const socksMod = await import("socks");
    (socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ socket: makeSimpleSocks5Socket() } as any);

    const first = realAuth.connect(direct);
    await vi.waitFor(() => expect(opened).toEqual(["server"]));
    const second = factory.connect(proxied);
    const secondFailure = expect(second).rejects.toThrow("configuration changed while connecting");
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    servers.set(proxied.id, { ...proxied });

    answerDirect({ password: "server-pw", save: false });
    await first;
    await secondFailure;
    expect(opened).toEqual(["server"]);
  });

  it("does not open a queued proxy password prompt after its connection owner closes", async () => {
    const direct = makeServer({ id: "direct" });
    const proxied = makeServer({ id: "proxied", proxy: { type: "socks5", host: "proxy.local", port: 1080, username: "puser" } });
    servers.set(direct.id, direct);
    servers.set(proxied.id, proxied);
    const opened: string[] = [];
    let answerDirect!: (value: { password: string; save: boolean }) => void;
    const directPrompt: PasswordPrompt = {
      prompt: vi.fn((server: ServerConfig) => {
        if (server.id === direct.id) opened.push("server");
        return server.id === direct.id
          ? new Promise<{ password: string; save: boolean }>((resolve) => { answerDirect = resolve; })
          : Promise.resolve({ password: "target-pw", save: false });
      })
    };
    const connector: SshConnector = { connect: vi.fn(async () => makeFakeConnection()) };
    const realAuth = new SilentAuthSshFactory(connector, vault, directPrompt, undefined, undefined, (id) => servers.get(id));
    const proxyPrompt = vi.fn(async () => {
      opened.push("proxy");
      return { password: "proxy-pw", save: false };
    });
    const { ProxySshFactory } = await import("../../src/services/ssh/proxySshFactory");
    const factory = new ProxySshFactory(realAuth, (id) => servers.get(id), vault, 60_000, proxyPrompt);
    const socksMod = await import("socks");
    (socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ socket: makeSimpleSocks5Socket() } as any);
    let ownerActive = true;

    const first = realAuth.connect(direct);
    await vi.waitFor(() => expect(opened).toEqual(["server"]));
    const second = factory.connectWithContext(proxied, { isActive: () => ownerActive });
    const secondFailure = expect(second).rejects.toThrow("connection attempt ended");
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    ownerActive = false;

    answerDirect({ password: "server-pw", save: false });
    await first;
    await secondFailure;
    expect(opened).toEqual(["server"]);
    expect(proxyPrompt).not.toHaveBeenCalled();
  });

  it("prompts a replacement server separately from a stale queued proxy request", async () => {
    const direct = makeServer({ id: "direct" });
    const oldProxied = makeServer({ id: "proxied", proxy: { type: "socks5", host: "proxy.local", port: 1080, username: "puser" } });
    servers.set(direct.id, direct);
    servers.set(oldProxied.id, oldProxied);
    const opened: string[] = [];
    let answerDirect!: (value: { password: string; save: boolean }) => void;
    const directPrompt: PasswordPrompt = {
      prompt: vi.fn((server: ServerConfig) => {
        if (server.id === direct.id) opened.push("server");
        return server.id === direct.id
          ? new Promise<{ password: string; save: boolean }>((resolve) => { answerDirect = resolve; })
          : Promise.resolve({ password: "target-pw", save: false });
      })
    };
    const connector: SshConnector = { connect: vi.fn(async () => makeFakeConnection()) };
    const realAuth = new SilentAuthSshFactory(connector, vault, directPrompt, undefined, undefined, (id) => servers.get(id));
    const proxyPrompt = vi.fn(async () => {
      opened.push("proxy");
      return { password: "proxy-pw", save: false };
    });
    const { ProxySshFactory } = await import("../../src/services/ssh/proxySshFactory");
    const factory = new ProxySshFactory(realAuth, (id) => servers.get(id), vault, 60_000, proxyPrompt);
    const socksMod = await import("socks");
    (socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ socket: makeSimpleSocks5Socket() } as any);

    const first = realAuth.connect(direct);
    await vi.waitFor(() => expect(opened).toEqual(["server"]));
    const stale = factory.connect(oldProxied);
    const staleFailure = expect(stale).rejects.toThrow("configuration changed while connecting");
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const replacement = { ...oldProxied };
    servers.set(replacement.id, replacement);
    const fresh = factory.connect(replacement);

    answerDirect({ password: "server-pw", save: false });
    await first;
    await staleFailure;
    await fresh;
    expect(opened).toEqual(["server", "proxy"]);
    expect(proxyPrompt).toHaveBeenCalledWith(replacement, replacement.proxy, expect.any(AbortSignal));
  });

  it("Fix A — SOCKS5 authenticated proxy with no stored secret prompts, connects with the entered password, and stores it", async () => {
    const server = makeServer({ proxy: { type: "socks5", host: "proxy.local", port: 1080, username: "puser" } });
    // Round 8: the deferred store now re-reads the live server and stores ONLY if it
    // still names the same authenticated endpoint. Register the server so the lookup
    // returns the SAME proxy this connect used — the happy path where the store fires.
    servers.set(server.id, server);
    const socket = makeSimpleSocks5Socket();
    const socksMod = await import("socks");
    (socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ socket } as any);

    const prompt = vi.fn(async () => ({ password: "pw", save: true }));
    const factory = await createFactoryWithPrompt(prompt);
    await factory.connect(server);

    expect(prompt).toHaveBeenCalledTimes(1);
    expect(socksMod.SocksClient.createConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        proxy: expect.objectContaining({ userId: "puser", password: "pw" })
      })
    );
    expect(vault.store).toHaveBeenCalledWith(SOCKS_KEY, "pw");
  });

  it("Fix A — HTTP CONNECT authenticated proxy with no stored secret prompts, uses the entered password, and stores it", async () => {
    const server = makeServer({ proxy: { type: "http", host: "proxy.local", port: 3128, username: "puser" } });
    // Round 8: register the server so the deferred store's endpoint re-check matches.
    servers.set(server.id, server);
    const socket = createMockHttpSocket();
    await mockNetCreateConnectionWithSocket(socket);

    const prompt = vi.fn(async () => ({ password: "pw", save: true }));
    const factory = await createFactoryWithPrompt(prompt);
    const promise = factory.connect(server);
    await waitForSocketWrite(socket);
    socket.emitData("HTTP/1.1 200 Connection Established\r\n\r\n");
    await promise;

    expect(prompt).toHaveBeenCalledTimes(1);
    const request = String(socket.write.mock.calls[0][0]);
    const headerMatch = request.match(/Proxy-Authorization: Basic ([^\r\n]+)/);
    expect(headerMatch).toBeTruthy();
    const decoded = Buffer.from(headerMatch![1], "base64").toString("utf8");
    expect(decoded).toBe("puser:pw");
    expect(vault.store).toHaveBeenCalledWith(HTTP_KEY, "pw");
  });

  it("a cancelled proxy password prompt aborts before a handshake or save", async () => {
    const server = makeServer({ proxy: { type: "socks5", host: "proxy.local", port: 1080, username: "puser" } });
    const socket = makeSimpleSocks5Socket();
    const socksMod = await import("socks");
    (socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ socket } as any);

    const prompt = vi.fn(async () => undefined);
    const factory = await createFactoryWithPrompt(prompt);
    await expect(factory.connect(server)).rejects.toThrow(/proxy password entry canceled/i);

    expect(prompt).toHaveBeenCalledTimes(1);
    expect(socksMod.SocksClient.createConnection).not.toHaveBeenCalled();
    expect(vault.store).not.toHaveBeenCalled();
  });

  it("Fix A — no prompt dependency injected keeps today's empty-password behavior (backward-compatible)", async () => {
    const server = makeServer({ proxy: { type: "socks5", host: "proxy.local", port: 1080, username: "puser" } });
    const socket = makeSimpleSocks5Socket();
    const socksMod = await import("socks");
    (socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ socket } as any);

    const factory = await createFactory(); // no prompt arg
    await factory.connect(server);

    expect(socksMod.SocksClient.createConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        proxy: expect.objectContaining({ userId: "puser", password: "" })
      })
    );
    expect(vault.store).not.toHaveBeenCalled();
  });

  it("Fix A — an already-stored secret is used without prompting", async () => {
    const server = makeServer({ proxy: { type: "socks5", host: "proxy.local", port: 1080, username: "puser" } });
    vault = createVault({ [SOCKS_KEY]: "stored-pw" });
    const socket = makeSimpleSocks5Socket();
    const socksMod = await import("socks");
    (socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ socket } as any);

    const prompt = vi.fn(async () => ({ password: "pw", save: true }));
    const factory = await createFactoryWithPrompt(prompt);
    await factory.connect(server);

    expect(prompt).not.toHaveBeenCalled();
    expect(socksMod.SocksClient.createConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        proxy: expect.objectContaining({ userId: "puser", password: "stored-pw" })
      })
    );
    expect(vault.store).not.toHaveBeenCalled();
  });

  it("Fix A — a proxy without a username never prompts", async () => {
    const server = makeServer({ proxy: { type: "socks5", host: "proxy.local", port: 1080 } });
    const socket = makeSimpleSocks5Socket();
    const socksMod = await import("socks");
    (socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ socket } as any);

    const prompt = vi.fn(async () => ({ password: "pw", save: true }));
    const factory = await createFactoryWithPrompt(prompt);
    await factory.connect(server);

    expect(prompt).not.toHaveBeenCalled();
    expect(vault.store).not.toHaveBeenCalled();
  });

  // Issue #148 — isolated-mode tunnel clients connect in parallel through this
  // factory, not through the pool's single pending connect per server. VS Code
  // shows one input box at a time, so a second first-time proxy-password prompt
  // dismissed the first, whose connect then sent an empty password and failed.
  // The first-time answer is now shared per server and authenticated endpoint
  // until a connection that used it settles.
  describe("first-time proxy password shared across concurrent connects", () => {
    const authenticated = { type: "socks5" as const, host: "proxy.local", port: 1080, username: "puser" };

    async function mockSocks() {
      const socksMod = await import("socks");
      const createConnection = socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>;
      createConnection.mockImplementation(async () => ({ socket: makeSimpleSocks5Socket() }));
      return () => createConnection.mock.calls.map((call) => (call[0] as { proxy: { password?: string } }).proxy.password);
    }

    /** Lets both connects run up to their vault read and prompt before anything is answered. */
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

    it("asks once when a second connect arrives while the prompt is open, and both use the answer", async () => {
      const server = makeServer({ proxy: authenticated });
      servers.set(server.id, server);
      const sentPasswords = await mockSocks();
      const answers: Array<(value: { password: string; save: boolean }) => void> = [];
      const prompt = vi.fn(() => new Promise<{ password: string; save: boolean } | undefined>((resolve) => answers.push(resolve)));
      const factory = await createFactoryWithPrompt(prompt);

      const first = factory.connect(server);
      const second = factory.connect(server);
      await settle();
      for (const answer of answers) {
        answer({ password: "pw", save: true });
      }
      await Promise.all([first, second]);

      expect(prompt).toHaveBeenCalledTimes(1);
      expect(sentPasswords()).toEqual(["pw", "pw"]);
    });

    it("propagates one cancellation error to every connect sharing a proxy prompt", async () => {
      const server = makeServer({ name: "switch\n\u001b[31mspoof\u001b[0m\u202e", proxy: authenticated });
      servers.set(server.id, server);
      const sentPasswords = await mockSocks();
      let cancel!: (value: undefined) => void;
      const prompt = vi.fn(() => new Promise<{ password: string; save: boolean } | undefined>((resolve) => {
        cancel = resolve;
      }));
      const factory = await createFactoryWithPrompt(prompt);

      const first = factory.connect(server);
      const second = factory.connect(server);
      await vi.waitFor(() => {
        const pending = (factory as unknown as {
          sharedProxyPasswords: Map<string, { owners: unknown[] }>;
        }).sharedProxyPasswords.get(server.id);
        expect(pending?.owners).toHaveLength(2);
      });
      expect(prompt).toHaveBeenCalledTimes(1);
      cancel(undefined);
      const [firstError, secondError] = await Promise.all([
        first.catch((error: unknown) => error),
        second.catch((error: unknown) => error)
      ]);

      expect(firstError).toBeInstanceOf(Error);
      expect(firstError).toBe(secondError);
      expect((firstError as Error).message).toBe("Proxy password entry canceled");
      expect((firstError as Error).message).not.toContain(server.name);
      expect((firstError as Error).message).not.toMatch(/[\n\u001b\u202e]/);
      expect(sentPasswords()).toEqual([]);

      prompt.mockImplementationOnce(async () => ({ password: "fresh", save: false }));
      await factory.connect(server);
      expect(prompt).toHaveBeenCalledTimes(2);
      expect(sentPasswords()).toEqual(["fresh"]);
    });

    it("reuses an answer that a still-connecting connect has not stored yet", async () => {
      const server = makeServer({ proxy: authenticated });
      servers.set(server.id, server);
      const sentPasswords = await mockSocks();
      let finishLogin!: () => void;
      const loginGate = new Promise<void>((resolve) => { finishLogin = resolve; });
      authFactory.connect = vi.fn(async (_server: ServerConfig, opts?: { sockFactory?: () => Promise<unknown> }) => {
        await opts?.sockFactory?.();
        await loginGate;
        return makeFakeConnection();
      });
      const prompt = vi.fn(async () => ({ password: "pw", save: true }));
      const factory = await createFactoryWithPrompt(prompt);

      const first = factory.connect(server);
      await vi.waitFor(() => expect(sentPasswords()).toHaveLength(1));
      const second = factory.connect(server);
      await vi.waitFor(() => expect(sentPasswords()).toHaveLength(2));
      finishLogin();
      await Promise.all([first, second]);

      expect(prompt).toHaveBeenCalledTimes(1);
      expect(sentPasswords()).toEqual(["pw", "pw"]);
      expect(vault.store).toHaveBeenCalledWith(SOCKS_KEY, "pw");
    });

    it("asks again after a cancelled prompt", async () => {
      const server = makeServer({ proxy: authenticated });
      servers.set(server.id, server);
      const sentPasswords = await mockSocks();
      const prompt = vi.fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ password: "pw", save: true });
      const factory = await createFactoryWithPrompt(prompt);

      await expect(factory.connect(server)).rejects.toThrow(/proxy password entry canceled/i);
      await factory.connect(server);

      expect(prompt).toHaveBeenCalledTimes(2);
      expect(sentPasswords()).toEqual(["pw"]);
    });

    it("asks again after a connection that used the answer fails", async () => {
      // The answer may be what failed; the next client must not inherit it.
      const server = makeServer({ proxy: authenticated });
      servers.set(server.id, server);
      const sentPasswords = await mockSocks();
      authFactory.connect = vi.fn()
        .mockRejectedValueOnce(new Error("All configured authentication methods failed"))
        .mockImplementation(async (_server: ServerConfig, opts?: { sockFactory?: () => Promise<unknown> }) => {
          await opts?.sockFactory?.();
          return makeFakeConnection();
        });
      const prompt = vi.fn()
        .mockResolvedValueOnce({ password: "wrong", save: true })
        .mockResolvedValueOnce({ password: "pw", save: true });
      const factory = await createFactoryWithPrompt(prompt);

      await expect(factory.connect(server)).rejects.toThrow("authentication methods failed");
      await factory.connect(server);

      expect(prompt).toHaveBeenCalledTimes(2);
      expect(sentPasswords()).toEqual(["pw"]);
      expect(vault.store).not.toHaveBeenCalledWith(SOCKS_KEY, "wrong");
    });

    it("asks again once the stored password is gone, rather than reusing an answer already stored", async () => {
      // After a success the vault is the source of truth; a password removed
      // from it (hygiene on a template apply, a credentials edit) must be asked
      // for, not resurrected from the first-time answer.
      const server = makeServer({ proxy: authenticated });
      servers.set(server.id, server);
      const sentPasswords = await mockSocks();
      const prompt = vi.fn()
        .mockResolvedValueOnce({ password: "old", save: true })
        .mockResolvedValueOnce({ password: "new", save: true });
      const factory = await createFactoryWithPrompt(prompt);

      await factory.connect(server);
      await vault.delete(SOCKS_KEY);
      await factory.connect(server);

      expect(prompt).toHaveBeenCalledTimes(2);
      expect(sentPasswords()).toEqual(["old", "new"]);
    });

    it("never gives an answer typed for one proxy endpoint to a connect through another", async () => {
      // A template apply can repoint the server's proxy while a first-time
      // answer is still in flight; the old endpoint's password must not reach
      // the new proxy.
      const server = makeServer({ proxy: authenticated });
      const repointed = makeServer({ proxy: { ...authenticated, host: "proxy2.local" } });
      servers.set(server.id, server);
      const sentPasswords = await mockSocks();
      let finishLogin!: () => void;
      const loginGate = new Promise<void>((resolve) => { finishLogin = resolve; });
      authFactory.connect = vi.fn(async (_server: ServerConfig, opts?: { sockFactory?: () => Promise<unknown> }) => {
        await opts?.sockFactory?.();
        await loginGate;
        return makeFakeConnection();
      });
      const prompt = vi.fn(async (_server: ServerConfig, proxy: { host: string }) => ({
        password: proxy.host === "proxy2.local" ? "pw-for-proxy2" : "pw-for-proxy1",
        save: true
      }));
      const factory = await createFactoryWithPrompt(prompt);

      const first = factory.connect(server);
      await vi.waitFor(() => expect(sentPasswords()).toHaveLength(1));
      servers.set(repointed.id, repointed);
      const second = factory.connect(repointed);
      await vi.waitFor(() => expect(sentPasswords()).toHaveLength(2));
      finishLogin();
      await Promise.all([first, second]);

      expect(prompt).toHaveBeenCalledTimes(2);
      expect(sentPasswords()).toEqual(["pw-for-proxy1", "pw-for-proxy2"]);
    });
  });

  // Fix B (issue #48 PR-T1b / PR #62 Codex round 7) — the round-6 prompt stored the
  // prompted password BEFORE the handshake, so a mistyped first-time password was
  // persisted and every later connect took the `stored !== undefined` early-return
  // → the proxy was locked out. The store is now deferred to AFTER
  // `authFactory.connect` resolves, best-effort (a keychain-store failure never
  // aborts a live connection). These falsify that regression.
  it("Fix B — a wrong first-time password (connect rejects) is NOT stored, and the next connect re-prompts", async () => {
    const server = makeServer({ proxy: { type: "socks5", host: "proxy.local", port: 1080, username: "puser" } });
    // Round 8: register so the second (successful) connect's endpoint re-check matches and stores.
    servers.set(server.id, server);
    const socket = makeSimpleSocks5Socket();
    const socksMod = await import("socks");
    (socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ socket } as any);

    // First connect: proxy handshake runs but ssh auth rejects (mistyped password).
    authFactory.connect = vi.fn(async (_server: ServerConfig, opts?: { sockFactory?: () => Promise<unknown> }) => {
      await opts?.sockFactory?.();
      throw new Error("All configured authentication methods failed");
    });

    const prompt = vi.fn(async () => ({ password: "wrong", save: true }));
    const factory = await createFactoryWithPrompt(prompt);

    await expect(factory.connect(server)).rejects.toThrow("authentication methods failed");
    expect(prompt).toHaveBeenCalledTimes(1);
    // The bad password must NOT have been persisted before the handshake — otherwise
    // the vault hit would suppress every later prompt and lock the proxy out.
    expect(vault.store).not.toHaveBeenCalled();

    // Second connect: the vault is still empty, so the prompt fires again (no lockout).
    authFactory.connect = vi.fn(async (_server: ServerConfig, opts?: { sockFactory?: () => Promise<unknown> }) => {
      await opts?.sockFactory?.();
      return makeFakeConnection();
    });
    await factory.connect(server);
    expect(prompt).toHaveBeenCalledTimes(2);
    // This time the connect succeeded, so the (re-typed) password is stored after success.
    expect(vault.store).toHaveBeenCalledWith(SOCKS_KEY, "wrong");
  });

  it("Fix B — a keychain-store failure after a successful connect is swallowed; the connection is still returned", async () => {
    const server = makeServer({ proxy: { type: "socks5", host: "proxy.local", port: 1080, username: "puser" } });
    // Round 8: register so the endpoint re-check matches and the (throwing) store is attempted.
    servers.set(server.id, server);
    const socket = makeSimpleSocks5Socket();
    const socksMod = await import("socks");
    (socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ socket } as any);

    // The post-connect store throws (locked keychain). It must not abort the live connection.
    vault.store = vi.fn(async () => { throw new Error("keychain locked"); });

    const prompt = vi.fn(async () => ({ password: "pw", save: true }));
    const factory = await createFactoryWithPrompt(prompt);

    const connection = await factory.connect(server);
    expect(connection).toBeInstanceOf(ProxiedSshConnection);
    expect(vault.store).toHaveBeenCalledWith(SOCKS_KEY, "pw");
  });

  it("Fix B — a correct first-time password is stored exactly once after the connection succeeds, and the proxied connection is returned", async () => {
    const server = makeServer({ proxy: { type: "socks5", host: "proxy.local", port: 1080, username: "puser" } });
    // Round 8: register so the deferred store's endpoint re-check matches the connected proxy.
    servers.set(server.id, server);
    const socket = makeSimpleSocks5Socket();
    const socksMod = await import("socks");
    (socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ socket } as any);

    const prompt = vi.fn(async () => ({ password: "pw", save: true }));
    const factory = await createFactoryWithPrompt(prompt);

    const connection = await factory.connect(server);

    expect(connection).toBeInstanceOf(ProxiedSshConnection);
    expect(vault.store).toHaveBeenCalledTimes(1);
    expect(vault.store).toHaveBeenCalledWith(SOCKS_KEY, "pw");
  });

  // Fix C (issue #48 PR-T1b / PR #62 Codex round 8, SECURITY) — the round-7 deferred
  // store uses a server-id-only key, so a concurrent connect that read the OLD server
  // config can land its store AFTER a template apply cleared `proxy-password-{id}` and
  // published a NEW proxy endpoint — repopulating the key with a credential for an
  // endpoint the server no longer uses (the leak the pre-apply hygiene prevents,
  // recreated on the store side). The store now re-reads the live server and persists
  // ONLY IF it still names the SAME authenticated endpoint the connection used. These
  // falsify that: without the re-check the endpoint-changed case stores unconditionally.
  it("Fix C — endpoint changed under the store (live server now names a DIFFERENT authenticated proxy) does NOT store", async () => {
    const connectedProxy = { type: "socks5" as const, host: "proxy.local", port: 1080, username: "puser" };
    const server = makeServer({ proxy: connectedProxy });
    // A concurrent template apply republished the server onto a DIFFERENT authenticated
    // endpoint (new host) while this connect was mid-handshake with the old one.
    servers.set(server.id, makeServer({
      proxy: { type: "socks5", host: "new-proxy.local", port: 1080, username: "puser" }
    }));
    const socket = makeSimpleSocks5Socket();
    const socksMod = await import("socks");
    (socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ socket } as any);

    const prompt = vi.fn(async () => ({ password: "pw", save: true }));
    const factory = await createFactoryWithPrompt(prompt);
    const connection = await factory.connect(server);

    // The connect still succeeds — only the stale repopulation is suppressed.
    expect(connection).toBeInstanceOf(ProxiedSshConnection);
    expect(vault.store).not.toHaveBeenCalled();
  });

  it("Fix C — endpoint unchanged (live server still names the same authenticated proxy) stores once", async () => {
    const server = makeServer({ proxy: { type: "socks5", host: "proxy.local", port: 1080, username: "puser" } });
    servers.set(server.id, server);
    const socket = makeSimpleSocks5Socket();
    const socksMod = await import("socks");
    (socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ socket } as any);

    const prompt = vi.fn(async () => ({ password: "pw", save: true }));
    const factory = await createFactoryWithPrompt(prompt);
    await factory.connect({ ...server });

    expect(vault.store).toHaveBeenCalledTimes(1);
    expect(vault.store).toHaveBeenCalledWith(SOCKS_KEY, "pw");
  });

  it("does NOT store a proxy password after the same server id is re-added with identical values", async () => {
    const { configMutationLock } = await import("../../src/services/configMutationLock");
    const server = makeServer({ proxy: { type: "socks5", host: "proxy.local", port: 1080, username: "puser" } });
    servers.set(server.id, server);
    const socket = makeSimpleSocks5Socket();
    const socksMod = await import("socks");
    (socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ socket } as any);

    const prompt = vi.fn(async () => ({ password: "old-record-proxy-password", save: true }));
    const factory = await createFactoryWithPrompt(prompt);
    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => { releaseLock = resolve; });
    const lockDone = configMutationLock.runExclusive(() => lockHeld);
    const connectPromise = factory.connect(server);
    for (let i = 0; i < 10; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    // Re-add the same values as a new live object while the deferred store is
    // queued behind Replace's lock; endpoint-only comparison would pass.
    servers.set(server.id, { ...server });
    await vault.delete(SOCKS_KEY);
    releaseLock();
    await lockDone;
    await connectPromise;

    expect(vault.store).not.toHaveBeenCalledWith(SOCKS_KEY, "old-record-proxy-password");
  });

  it("Fix C — live server moved off an authenticated proxy (ssh) does NOT store", async () => {
    const server = makeServer({ proxy: { type: "socks5", host: "proxy.local", port: 1080, username: "puser" } });
    servers.set("srv-jump", makeServer({ id: "srv-jump", name: "Jump", host: "jump.example.com" }));
    // Live server now uses an ssh jump proxy — no authenticated endpoint to hold the secret.
    servers.set(server.id, makeServer({ proxy: { type: "ssh", jumpHostId: "srv-jump" } }));
    const socket = makeSimpleSocks5Socket();
    const socksMod = await import("socks");
    (socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ socket } as any);

    const prompt = vi.fn(async () => ({ password: "pw", save: true }));
    const factory = await createFactoryWithPrompt(prompt);
    await factory.connect(server);

    expect(vault.store).not.toHaveBeenCalled();
  });

  it("Fix C — live server has no proxy at store time does NOT store", async () => {
    const server = makeServer({ proxy: { type: "socks5", host: "proxy.local", port: 1080, username: "puser" } });
    // Live server was repointed to no proxy at all.
    servers.set(server.id, makeServer({ proxy: undefined }));
    const socket = makeSimpleSocks5Socket();
    const socksMod = await import("socks");
    (socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ socket } as any);

    const prompt = vi.fn(async () => ({ password: "pw", save: true }));
    const factory = await createFactoryWithPrompt(prompt);
    await factory.connect(server);

    expect(vault.store).not.toHaveBeenCalled();
  });

  // Fix D (issue #48 PR-T1b / PR #62 Codex round 9, SECURITY) — round 8's re-read
  // closed the ordering hole but not the ATOMICITY hole: the sync serverLookup
  // check and the async vault.store were two steps, not one critical section, so a
  // template apply's clear+publish could land in the await window between them and
  // the pending store would write the OLD credential back. The check+store now run
  // inside configMutationLock.runExclusive — the SAME lock the template apply holds.
  // This test holds that real singleton lock and asserts the store cannot run while
  // it is held (falsifies 5273fbc, where the store took no lock → fired immediately).
  it("Fix D — the endpoint re-check + store is serialized under configMutationLock (does not store while the lock is held; stores after release)", async () => {
    const { configMutationLock } = await import("../../src/services/configMutationLock");

    const server = makeServer({ proxy: { type: "socks5", host: "proxy.local", port: 1080, username: "puser" } });
    servers.set(server.id, server); // endpoint unchanged → the store WOULD fire once the lock is free
    const socket = makeSimpleSocks5Socket();
    const socksMod = await import("socks");
    (socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ socket } as any);

    const prompt = vi.fn(async () => ({ password: "pw", save: true }));
    const factory = await createFactoryWithPrompt(prompt);

    // Hold the real singleton lock via a deferred runExclusive body, mimicking an
    // in-flight template apply's clear+publish critical section.
    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => { releaseLock = resolve; });
    const lockDone = configMutationLock.runExclusive(() => lockHeld);

    // Drive the connect. authFactory.connect resolves, the deferred store is reached,
    // and it must queue behind the held lock rather than firing.
    const connectPromise = factory.connect(server);

    // Drain macrotasks (the sockFactory's setImmediate/resume gap) so the connect
    // fully reaches the post-connect store. On 5273fbc the store runs here without
    // taking any lock; with the fix it queues behind the held configMutationLock.
    for (let i = 0; i < 10; i++) {
      await new Promise<void>((r) => setImmediate(r));
    }
    expect(vault.store).not.toHaveBeenCalled(); // FAILS on 5273fbc: store ran without the lock

    // Release the apply's critical section; the store's runExclusive body now runs.
    releaseLock();
    await lockDone;
    await connectPromise;

    expect(vault.store).toHaveBeenCalledTimes(1);
    expect(vault.store).toHaveBeenCalledWith(SOCKS_KEY, "pw");
  });

  it("emits onClose when a SOCKS5 proxy socket closes after connection", async () => {
    const server = makeServer({
      proxy: { type: "socks5", host: "proxy.local", port: 1080 }
    });
    const closeListeners = new Set<() => void>();
    const endListeners = new Set<() => void>();
    const errorListeners = new Set<(error: Error) => void>();
    const socket: any = {
      pause: vi.fn(),
      on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
        if (event === "close") {
          closeListeners.add(handler as () => void);
        } else if (event === "end") {
          endListeners.add(handler as () => void);
        } else if (event === "error") {
          errorListeners.add(handler as (error: Error) => void);
        }
        return socket;
      }),
      removeListener: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
        if (event === "close") {
          closeListeners.delete(handler as () => void);
        } else if (event === "end") {
          endListeners.delete(handler as () => void);
        } else if (event === "error") {
          errorListeners.delete(handler as (error: Error) => void);
        }
        return socket;
      }),
      emitClose: () => {
        for (const listener of [...closeListeners]) {
          listener();
        }
      }
    };
    const targetConn = makeFakeConnection();
    // This mock must call sockFactory so the SOCKS5 handshake fires and lastSock is set.
    authFactory.connect = vi.fn(async (_server: ServerConfig, opts?: { sockFactory?: () => Promise<unknown> }) => {
      await opts?.sockFactory?.();
      return targetConn;
    });

    const socksMod = await import("socks");
    (socksMod.SocksClient.createConnection as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ socket } as any);

    const factory = await createFactory();
    const connection = await factory.connect(server);
    const listener = vi.fn();
    connection.onClose(listener);

    socket.emitClose();

    expect(listener).toHaveBeenCalledTimes(1);
  });
});
