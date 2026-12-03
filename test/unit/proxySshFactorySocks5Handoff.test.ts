import { once } from "node:events";
import net from "node:net";
import type { Duplex } from "node:stream";
import { Client, type SFTPWrapper } from "ssh2";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerConfig } from "../../src/models/config";
import type { SecretVault, SshConnection } from "../../src/services/ssh/contracts";
import { ProxySshFactory } from "../../src/services/ssh/proxySshFactory";
import type { SilentAuthSshFactory } from "../../src/services/ssh/silentAuth";

// The hand-over of an established SOCKS5 socket to ssh2, driven through the
// real `socks` library over real loopback TCP (proxySshFactory.test.ts mocks
// both `socks` and `node:net`, so it cannot see this).
//
// `socks` replays the bytes it read past its reply with a bare
// `socket.emit("data", …)` on a setImmediate and then resumes the socket. When
// the proxy's reply and the SSH server's identification arrive in one TCP read,
// that emit carries the banner, and before the fix nobody was listening: the
// consumer got the server's later binary bytes without the "SSH-2.0-…" line
// in front of them.

const REPLY = Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]);
const BANNER = Buffer.from("SSH-2.0-OpenSSH_9.6 coalesced\r\n", "latin1");
// The start of a KEXINIT packet: binary, with bytes no text decoding preserves.
const BINARY = Buffer.from([0x00, 0x00, 0x01, 0x14, 0x0a, 0x14, 0xff, 0xfe, 0x80, 0x00, 0x7f]);
const LATER = Buffer.from("later bytes after the client spoke\u0000LATER-END", "latin1");
const LATER_MARKER = Buffer.from("LATER-END", "latin1");

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

type ReplyMode =
  /** Reply, banner and binary in ONE write — the case that lost the banner. */
  | "coalesced"
  /** Reply alone; banner and binary in a separate, later write. */
  | "separate"
  /** Reply alone, then a clean FIN a little later, as a target that hangs up. */
  | "fin";

/**
 * A minimal no-auth SOCKS5 proxy that never dials anything: it answers CONNECT
 * itself and plays the target's part, so the bytes and their write boundaries
 * are exactly the test's. Once the client sends anything after the handshake
 * (ssh2 sends its own identification), it writes `LATER`. `reset()` aborts its
 * open connections with a TCP RST, as a proxy that drops a tunnel does.
 */
async function startSocks5Fixture(mode: ReplyMode): Promise<{ port: number; reset: () => void }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => undefined);
    let buffer = Buffer.alloc(0);
    let stage: "greeting" | "request" | "open" = "greeting";
    client.on("data", (chunk: Buffer) => {
      if (stage === "open") {
        client.write(LATER);
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === "greeting") {
        if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return;
        buffer = buffer.subarray(2 + buffer[1]);
        client.write(Buffer.from([0x05, 0x00]));
        stage = "request";
      }
      if (buffer.length < 5) return;
      const atyp = buffer[3];
      const addrLength = atyp === 0x01 ? 4 : atyp === 0x03 ? 1 + buffer[4] : 16;
      if (buffer.length < 4 + addrLength + 2) return;
      stage = "open";
      if (mode === "coalesced") {
        client.write(Buffer.concat([REPLY, BANNER, BINARY]));
      } else if (mode === "fin") {
        client.write(REPLY);
        // Late enough that the FIN is not read inside the take-over window.
        setTimeout(() => client.end(), 20);
      } else {
        client.write(REPLY);
        setTimeout(() => client.write(Buffer.concat([BANNER, BINARY])), 25);
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test port");
  return {
    port: address.port,
    reset: () => {
      for (const socket of sockets) socket.resetAndDestroy();
    }
  };
}

function makeFakeConnection(): SshConnection {
  return {
    openShell: vi.fn(async () => ({} as Duplex)),
    openDirectTcp: vi.fn(async () => ({} as Duplex)),
    openSftp: vi.fn(async () => ({} as SFTPWrapper)),
    exec: vi.fn(async () => ({} as Duplex)),
    requestForwardIn: vi.fn(async () => 0),
    cancelForwardIn: vi.fn(async () => {}),
    onTcpConnection: vi.fn(() => () => {}),
    onClose: vi.fn(() => () => {}),
    getBanner: vi.fn(() => undefined),
    dispose: vi.fn()
  };
}

const vault: SecretVault = {
  get: vi.fn(async () => undefined),
  store: vi.fn(async () => {}),
  delete: vi.fn(async () => {})
};

function target(proxyPort: number): ServerConfig {
  return {
    id: "srv-target",
    name: "Target",
    host: "ssh-target.invalid",
    port: 22,
    username: "root",
    authType: "password",
    isHidden: false,
    proxy: { type: "socks5", host: "127.0.0.1", port: proxyPort }
  };
}

const HANDOFF_EVENTS = ["data", "error", "end", "close", "readable", "newListener"] as const;
type ListenerCounts = Record<(typeof HANDOFF_EVENTS)[number], number>;

function listenerCounts(socket: net.Socket): ListenerCounts {
  return Object.fromEntries(HANDOFF_EVENTS.map((event) => [event, socket.listenerCount(event)])) as ListenerCounts;
}

/**
 * Stands in for SilentAuthSshFactory + ssh2: takes the socket from the
 * sockFactory, waits out an async gap (a vault read, buildConnectConfig), then
 * consumes it the way ssh2's Client.connect does — pause, attach `data`,
 * resume — and sends its own identification.
 */
function consumingAuthFactory(observed: {
  socket?: net.Socket;
  countsAtHandoff?: ListenerCounts;
  pausedAtHandoff?: boolean;
  received?: Buffer;
}): SilentAuthSshFactory {
  return {
    promptExclusively: <T>(ask: () => Promise<T>) => ask(),
    connect: vi.fn(async (_server: ServerConfig, options?: { sockFactory?: () => Promise<Duplex> }) => {
      const socket = (await options!.sockFactory!()) as net.Socket;
      observed.socket = socket;
      observed.countsAtHandoff = listenerCounts(socket);
      observed.pausedAtHandoff = socket.isPaused();
      await new Promise((resolve) => setTimeout(resolve, 60));

      const chunks: Buffer[] = [];
      const done = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no LATER-END; got ${JSON.stringify(Buffer.concat(chunks).toString("latin1"))}`)), 2_000);
        socket.pause();
        socket.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          if (Buffer.concat(chunks).includes(LATER_MARKER)) {
            clearTimeout(timer);
            resolve();
          }
        });
        socket.resume();
      });
      socket.write("SSH-2.0-nexus-test\r\n");
      await done;
      observed.received = Buffer.concat(chunks);
      socket.destroy();
      return makeFakeConnection();
    })
  } as unknown as SilentAuthSshFactory;
}

/** Records uncaught exceptions for the rest of the test. */
function captureUncaught(): unknown[] {
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown): void => {
    uncaught.push(error);
  };
  process.on("uncaughtException", onUncaught);
  cleanups.push(() => {
    process.removeListener("uncaughtException", onUncaught);
  });
  return uncaught;
}

/** Listener counts of a plain connected client socket nobody else has touched. */
async function baselineCounts(port: number): Promise<ListenerCounts> {
  const socket = net.connect(port, "127.0.0.1");
  await once(socket, "connect");
  const counts = listenerCounts(socket);
  socket.destroy();
  return counts;
}

describe("SOCKS5 hand-over to ssh2 (real socks library, loopback TCP)", () => {
  it.each(["coalesced", "separate"] as const)(
    "delivers the server's banner, binary bytes and later bytes exactly once, in order (%s reply)",
    async (mode) => {
      const { port: proxyPort } = await startSocks5Fixture(mode);
      const observed: Parameters<typeof consumingAuthFactory>[0] = {};
      const factory = new ProxySshFactory(consumingAuthFactory(observed), () => undefined, vault, 5_000);

      const connection = await factory.connect(target(proxyPort));
      cleanups.push(() => connection.dispose());

      // ⊘ Before the fix, a coalesced reply lost BANNER + BINARY and only LATER
      // arrived. Exact equality also refuses a banner delivered twice.
      expect(observed.received?.toString("latin1")).toBe(Buffer.concat([BANNER, BINARY, LATER]).toString("latin1"));
      expect(observed.received?.equals(Buffer.concat([BANNER, BINARY, LATER]))).toBe(true);
    }
  );

  it("hands the socket on paused, with no hand-over listener left on it but the error guard", async () => {
    const { port: proxyPort } = await startSocks5Fixture("coalesced");
    const baseline = await baselineCounts(proxyPort);
    const observed: Parameters<typeof consumingAuthFactory>[0] = {};
    const factory = new ProxySshFactory(consumingAuthFactory(observed), () => undefined, vault, 5_000);

    const connection = await factory.connect(target(proxyPort));
    cleanups.push(() => connection.dispose());

    // Neither the library's handlers nor the collector remain: the consumer
    // is the first `data` listener, and nothing swallows its ends. The one
    // extra `error` and `close` listener (and the `newListener` watch) are
    // holdErrorsUntilOwned, which steps aside once the consumer adds an
    // `error` listener — see the reset test.
    expect(observed.pausedAtHandoff).toBe(true);
    expect(observed.countsAtHandoff).toEqual({
      ...baseline,
      error: baseline.error + 1,
      close: baseline.close + 1,
      newListener: baseline.newListener + 1
    });
    expect(observed.countsAtHandoff?.data).toBe(0);
  });

  it("holds a reset that lands before ssh2 attaches, and hands it to ssh2's error listener", async () => {
    const fixture = await startSocks5Fixture("coalesced");
    const uncaught = captureUncaught();
    const observed: { delivered?: NodeJS.ErrnoException; countsAfterAttach?: ListenerCounts } = {};
    const authFactory = {
      promptExclusively: <T>(ask: () => Promise<T>) => ask(),
      connect: vi.fn(async (_server: ServerConfig, options?: { sockFactory?: () => Promise<Duplex> }) => {
        const socket = (await options!.sockFactory!()) as net.Socket;
        // The proxy drops the tunnel during the login's async work, before
        // anything of ssh2's listens on the socket.
        fixture.reset();
        for (let waited = 0; !socket.destroyed && waited < 2_000; waited += 5) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        await new Promise((resolve) => setImmediate(resolve));
        expect(socket.destroyed).toBe(true);

        socket.on("error", (error: NodeJS.ErrnoException) => {
          observed.delivered = error;
        });
        observed.countsAfterAttach = listenerCounts(socket);
        await new Promise((resolve) => setImmediate(resolve));
        return makeFakeConnection();
      })
    } as unknown as SilentAuthSshFactory;
    const factory = new ProxySshFactory(authFactory, () => undefined, vault, 5_000);

    const connection = await factory.connect(target(fixture.port));
    cleanups.push(() => connection.dispose());

    // ⊘ Before the guard the reset was an 'error' with no listener — an
    // uncaught exception in the shared extension host — and ssh2, attaching
    // later, never heard of it.
    expect(uncaught).toEqual([]);
    expect(observed.delivered?.code).toBe("ECONNRESET");
    // The guard has stepped aside: the consumer's listener is the only one.
    expect(observed.countsAfterAttach).toMatchObject({ error: 1, newListener: 0 });
  });

  it("keeps holding a reset when an error listener is added and removed in one tick", async () => {
    const fixture = await startSocks5Fixture("coalesced");
    const uncaught = captureUncaught();
    const observed: { delivered?: NodeJS.ErrnoException } = {};
    const authFactory = {
      promptExclusively: <T>(ask: () => Promise<T>) => ask(),
      connect: vi.fn(async (_server: ServerConfig, options?: { sockFactory?: () => Promise<Duplex> }) => {
        const socket = (await options!.sockFactory!()) as net.Socket;
        fixture.reset();
        for (let waited = 0; !socket.destroyed && waited < 2_000; waited += 5) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        await new Promise((resolve) => setImmediate(resolve));

        // A transient listener owns nothing: replaying to it would find no
        // listener by the time the replay runs.
        const transient = (): void => undefined;
        socket.on("error", transient);
        socket.removeListener("error", transient);
        await new Promise((resolve) => setImmediate(resolve));

        socket.on("error", (error: NodeJS.ErrnoException) => {
          observed.delivered = error;
        });
        await new Promise((resolve) => setImmediate(resolve));
        return makeFakeConnection();
      })
    } as unknown as SilentAuthSshFactory;
    const factory = new ProxySshFactory(authFactory, () => undefined, vault, 5_000);

    const connection = await factory.connect(target(fixture.port));
    cleanups.push(() => connection.dispose());

    // ⊘ A guard that replays without re-checking threw ECONNRESET uncaught.
    expect(uncaught).toEqual([]);
    expect(observed.delivered?.code).toBe("ECONNRESET");
  });

  it("fails a real ssh2 login promptly when the target hangs up right after the reply", async () => {
    const { port: proxyPort } = await startSocks5Fixture("fin");
    const uncaught = captureUncaught();
    const observed: { error?: Error; elapsedMs?: number } = {};
    const authFactory = {
      promptExclusively: <T>(ask: () => Promise<T>) => ask(),
      connect: vi.fn(async (_server: ServerConfig, options?: { sockFactory?: () => Promise<Duplex> }) => {
        const socket = (await options!.sockFactory!()) as net.Socket;
        // The login's async work; the FIN lands and the socket closes here.
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(socket.destroyed).toBe(true);

        const client = new Client();
        const started = Date.now();
        observed.error = await new Promise<Error>((resolve) => {
          client.once("error", resolve);
          client.once("ready", () => resolve(new Error("unexpected ready")));
          client.connect({ sock: socket, username: "root", password: "pw", readyTimeout: 3_000 });
        });
        observed.elapsedMs = Date.now() - started;
        client.end();
        return makeFakeConnection();
      })
    } as unknown as SilentAuthSshFactory;
    const factory = new ProxySshFactory(authFactory, () => undefined, vault, 5_000);

    const connection = await factory.connect(target(proxyPort));
    cleanups.push(() => connection.dispose());

    // ⊘ Without the held close, ssh2 was handed a socket that had already
    // closed and waited out its readyTimeout ("Timed out while waiting for
    // handshake").
    expect(uncaught).toEqual([]);
    expect(observed.error?.message).toBe("The proxy closed the tunnel before SSH started");
    expect(observed.elapsedMs).toBeLessThan(1_000);
  });

  describe("a tunnel that fails between the SOCKS reply and the hand-over", () => {
    /**
     * Fails the proxy socket at a fixed point inside the hand-over window:
     * `socks` pauses the socket immediately before it emits `established`, so
     * an immediate queued from that pause runs after the collector is attached
     * and before the factory takes the socket back — deterministically.
     */
    function failSocketInHandoverWindow(proxyPort: number, fail: (socket: net.Socket) => void): { socket?: net.Socket } {
      const seen: { socket?: net.Socket } = {};
      const realPause = net.Socket.prototype.pause;
      vi.spyOn(net.Socket.prototype, "pause").mockImplementation(function (this: net.Socket) {
        if (!seen.socket && this.remotePort === proxyPort) {
          seen.socket = this;
          setImmediate(() => fail(this));
        }
        return realPause.call(this);
      });
      return seen;
    }

    function rejectingAuthFactory(): SilentAuthSshFactory {
      return {
        promptExclusively: <T>(ask: () => Promise<T>) => ask(),
        connect: vi.fn(async (_server: ServerConfig, options?: { sockFactory?: () => Promise<Duplex> }) => {
          await options!.sockFactory!();
          return makeFakeConnection();
        })
      } as unknown as SilentAuthSshFactory;
    }

    it("rejects as a proxy failure when the socket errors, and leaves no listener behind", async () => {
      const { port: proxyPort } = await startSocks5Fixture("coalesced");
      const seen = failSocketInHandoverWindow(proxyPort, (socket) => socket.destroy(new Error("injected reset")));
      const factory = new ProxySshFactory(rejectingAuthFactory(), () => undefined, vault, 5_000);

      // ⊘ Before the fix the error had no listener (socks had removed its own)
      // and the factory handed on a destroyed socket.
      await expect(factory.connect(target(proxyPort))).rejects.toThrow(
        new RegExp(`^Proxy connection failed \\(socks5 127\\.0\\.0\\.1:${proxyPort}\\): injected reset$`)
      );
      expect(seen.socket?.destroyed).toBe(true);
      expect(seen.socket && listenerCounts(seen.socket)).toMatchObject({ data: 0, error: 0, readable: 0 });
    });

    it("rejects as a proxy failure when the stream ends, rather than unshifting into an ended stream", async () => {
      const { port: proxyPort } = await startSocks5Fixture("coalesced");
      // EOF inside the window, as net.Socket's own onread delivers it.
      const seen = failSocketInHandoverWindow(proxyPort, (socket) => {
        socket.push(null);
        socket.read(0);
      });
      const factory = new ProxySshFactory(rejectingAuthFactory(), () => undefined, vault, 5_000);

      // ⊘ Without the `end` watch the bytes were unshifted after `end`
      // ("stream.unshift() after end event") and a dead socket handed on.
      await expect(factory.connect(target(proxyPort))).rejects.toThrow(
        /^Proxy connection failed \(socks5 127\.0\.0\.1:\d+\): the tunnel closed before the SSH server's identification could be read$/
      );
      expect(seen.socket?.destroyed).toBe(true);
      expect(seen.socket && listenerCounts(seen.socket)).toMatchObject({ data: 0, error: 0, readable: 0 });
    });

    it("rejects as a proxy failure when the socket is destroyed, and leaves no listener behind", async () => {
      const { port: proxyPort } = await startSocks5Fixture("coalesced");
      const seen = failSocketInHandoverWindow(proxyPort, (socket) => socket.destroy());
      const factory = new ProxySshFactory(rejectingAuthFactory(), () => undefined, vault, 5_000);

      await expect(factory.connect(target(proxyPort))).rejects.toThrow(
        /^Proxy connection failed \(socks5 127\.0\.0\.1:\d+\): the tunnel closed before the SSH server's identification could be read$/
      );
      expect(seen.socket?.destroyed).toBe(true);
      const counts = seen.socket && listenerCounts(seen.socket);
      expect(counts).toMatchObject({ data: 0, error: 0, readable: 0 });
      // The `end` listener the window added is gone too: only net.Socket's
      // own remain, as on an untouched socket.
      const baseline = await baselineCounts(proxyPort);
      expect(counts?.end).toBe(baseline.end);
      expect(counts?.close).toBe(baseline.close);
    });
  });
});
