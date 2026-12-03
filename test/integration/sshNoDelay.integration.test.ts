import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import net from "node:net";
import { Server, type Connection } from "ssh2";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NexusCore } from "../../src/core/nexusCore";
import type { ServerConfig } from "../../src/models/config";
import type { HostKeyVerifier } from "../../src/services/ssh/contracts";
import { createSshCredentialRuntime } from "../../src/services/ssh/sshCredentialRuntime";
import { Ssh2Connector } from "../../src/services/ssh/ssh2Connector";
import { InMemoryConfigRepository } from "../../src/storage/inMemoryConfigRepository";

// Issue #353 — per-keystroke echo lag on Cisco IOS-XE / NX-OS. The bundled
// ssh2 runs without its native crypto addon, so its pure-JS ciphers write each
// SSH packet to the socket in 2–4 pieces (ciphertext, then MAC/tag). With
// Nagle on, the MAC waits for the peer's delayed ACK of the first piece, and
// the peer cannot echo a packet it cannot verify. These tests drive every SSH
// route through the real transport stack over real TCP and check that the
// socket the login actually runs over had TCP_NODELAY switched on. Node has no
// getter for that option, so the observable is the call itself, matched by
// address to the socket that carries the session.

vi.mock("../../src/services/credentials/vscodeExternalCredentialApproval", async () => {
  const { createExternalCredentialApproval } = await import("../../src/services/credentials/externalCredentialApproval");
  return {
    createVscodeExternalCredentialApproval: () => createExternalCredentialApproval({
      isWorkspaceTrusted: () => true,
      confirm: async () => false
    })
  };
});

const hostKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "pem", type: "pkcs1" });
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

function port(server: net.Server | Server): number {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test port");
  return address.port;
}

/** Tracks every live socket of a listener so cleanup can't hang on one. */
function trackSockets(server: net.Server, sockets: Set<net.Socket>): void {
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
}

async function closeServer(server: net.Server | Server, sockets: Iterable<net.Socket | Connection>): Promise<void> {
  for (const socket of sockets) {
    if (socket instanceof net.Socket) socket.destroy();
    else socket.end();
  }
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function pipeBoth(a: net.Socket | NodeJS.ReadWriteStream, b: net.Socket): void {
  a.pipe(b).pipe(a);
  b.on("error", () => undefined);
}

/**
 * An SSH server that accepts password "pw", and — acting as a jump host —
 * forwards direct-tcpip channels to the requested port. `peerPorts` collects
 * the client-side port of every inbound TCP connection (ssh2's `info.port`).
 */
async function startSshServer(): Promise<{ port: number; peerPorts: number[] }> {
  const peers = new Set<Connection>();
  const forwards = new Set<net.Socket>();
  const peerPorts: number[] = [];
  const server = new Server({ hostKeys: [hostKey] }, (peer, info) => {
    peers.add(peer);
    peerPorts.push(info.port);
    peer.on("error", () => undefined);
    peer.on("close", () => peers.delete(peer));
    peer.on("authentication", (ctx) => {
      if (ctx.method === "password" && ctx.password === "pw") ctx.accept();
      else ctx.reject(["password"]);
    });
    peer.on("tcpip", (accept, _reject, request) => {
      const channel = accept();
      const upstream = net.connect(request.destPort, request.destIP);
      forwards.add(upstream);
      upstream.on("close", () => forwards.delete(upstream));
      pipeBoth(channel, upstream);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(async () => {
    for (const forward of forwards) forward.destroy();
    await closeServer(server, peers);
  });
  return { port: port(server), peerPorts };
}

/** A minimal HTTP CONNECT proxy (no auth). */
async function startHttpConnectProxy(): Promise<number> {
  const sockets = new Set<net.Socket>();
  const proxy = net.createServer((client) => {
    let head = "";
    const onData = (chunk: Buffer): void => {
      head += chunk.toString("latin1");
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) return;
      client.removeListener("data", onData);
      const [, authority] = head.split(" ");
      const [host, targetPort] = authority.split(":");
      const upstream = net.connect(Number(targetPort), host, () => {
        client.write("HTTP/1.1 200 Connection established\r\n\r\n");
        // Relay the server's bytes only once the client has spoken, as a real
        // network's round trip would. On loopback the server's banner can land
        // in the same read as the 200, and ProxySshFactory's handshake hands
        // the socket on with that banner unshifted into a flowing stream
        // nobody listens to yet — a separate limitation, not this test's
        // subject. ssh2 sends its own ident only once it is listening.
        upstream.on("error", () => undefined);
        client.pipe(upstream);
        client.once("data", () => upstream.pipe(client));
      });
      sockets.add(upstream);
    };
    client.on("data", onData);
    client.on("error", () => undefined);
  });
  trackSockets(proxy, sockets);
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  cleanups.push(() => closeServer(proxy, sockets));
  return port(proxy);
}

/**
 * A minimal SOCKS5 proxy (no auth, IPv4 or domain CONNECT). It holds its
 * success reply until the target has sent its first bytes (an SSH server's
 * identification line) and writes both in ONE write, so the client reads them
 * in one TCP read — the arrival `socks` mishandles (it replays the surplus to
 * a socket nobody listens to yet), which ProxySshFactory must survive.
 */
async function startSocks5Proxy(): Promise<number> {
  const sockets = new Set<net.Socket>();
  const proxy = net.createServer((client) => {
    let buffer = Buffer.alloc(0);
    let stage: "greeting" | "request" = "greeting";
    const onData = (chunk: Buffer): void => {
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
      client.removeListener("data", onData);
      client.pause();
      const host = atyp === 0x01
        ? Array.from(buffer.subarray(4, 8)).join(".")
        : buffer.subarray(5, 5 + buffer[4]).toString("latin1");
      const targetPort = buffer.readUInt16BE(4 + addrLength);
      const upstream = net.connect(targetPort, host);
      upstream.on("error", () => undefined);
      upstream.once("data", (first: Buffer) => {
        client.write(Buffer.concat([Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]), first]));
        pipeBoth(client, upstream);
      });
      sockets.add(upstream);
    };
    client.on("data", onData);
    client.on("error", () => undefined);
  });
  trackSockets(proxy, sockets);
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  cleanups.push(() => closeServer(proxy, sockets));
  return port(proxy);
}

async function createStack(servers: ServerConfig[]) {
  const core = new NexusCore(new InMemoryConfigRepository(servers));
  await core.initialize();
  const vault = {
    get: vi.fn(async (key: string) => (key.startsWith("password-") ? "pw" : undefined)),
    store: vi.fn(async () => {}),
    delete: vi.fn(async () => {})
  };
  const verify = vi.fn<HostKeyVerifier["verify"]>(async () => true);
  const runtime = createSshCredentialRuntime({
    core, vault, connector: new Ssh2Connector({ verify }),
    passwordPrompt: { prompt: vi.fn(async () => undefined) },
    inputPrompt: vi.fn(async () => undefined),
    transport: { pool: { enabled: true, idleTimeoutMs: 1_000 }, proxyTimeoutMs: 5_000, socks5HandshakeTimeoutMs: 5_000 },
    proxySecrets: undefined
  });
  cleanups.push(() => { runtime.dispose(); runtime.pool.dispose(); });
  return runtime;
}

function server(id: string, sshPort: number, overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    id, name: id, host: "127.0.0.1", port: sshPort,
    username: "user", authType: "password", isHidden: false, ...overrides
  };
}

/**
 * Every socket that received `setNoDelay(true)`. Spying on the prototype sees
 * ssh2's own sockets and the proxy factories' sockets alike — ssh2 resolves
 * `net.Socket` from this same module.
 */
function spyNoDelay(): () => net.Socket[] {
  const spy = vi.spyOn(net.Socket.prototype, "setNoDelay");
  return () => spy.mock.calls
    .map((args, index) => ({ enabled: args[0], socket: spy.mock.contexts[index] as net.Socket }))
    .filter(({ enabled }) => enabled === true)
    .map(({ socket }) => socket);
}

describe("TCP_NODELAY on SSH sockets (issue #353)", () => {
  it("is set on the socket of a direct login, which is the one the server sees", async () => {
    const ssh = await startSshServer();
    const target = server("direct", ssh.port);
    const runtime = await createStack([target]);
    const noDelaySockets = spyNoDelay();

    const connection = await runtime.proxiedFactory.connect(target);
    cleanups.push(() => connection.dispose());

    const sockets = noDelaySockets().filter((socket) => socket.remotePort === ssh.port);
    expect(sockets).toHaveLength(1);
    expect(ssh.peerPorts).toEqual([sockets[0].localPort]);
    expect(sockets[0].destroyed).toBe(false);
  });

  it("is set on the HTTP CONNECT proxy's socket the login runs over", async () => {
    const ssh = await startSshServer();
    const proxyPort = await startHttpConnectProxy();
    const target = server("via-http", ssh.port, { proxy: { type: "http", host: "127.0.0.1", port: proxyPort } });
    const runtime = await createStack([target]);
    const noDelaySockets = spyNoDelay();

    const connection = await runtime.proxiedFactory.connect(target);
    cleanups.push(() => connection.dispose());

    const sockets = noDelaySockets().filter((socket) => socket.remotePort === proxyPort);
    expect(sockets).toHaveLength(1);
    expect(sockets[0].destroyed).toBe(false);
  });

  it("is set on the SOCKS5 proxy's socket the login runs over", async () => {
    const ssh = await startSshServer();
    const proxyPort = await startSocks5Proxy();
    const target = server("via-socks", ssh.port, { proxy: { type: "socks5", host: "127.0.0.1", port: proxyPort } });
    const runtime = await createStack([target]);
    const noDelaySockets = spyNoDelay();

    const connection = await runtime.proxiedFactory.connect(target);
    cleanups.push(() => connection.dispose());

    const sockets = noDelaySockets().filter((socket) => socket.remotePort === proxyPort);
    expect(sockets).toHaveLength(1);
    expect(sockets[0].destroyed).toBe(false);
  });

  it("is set on a jump host's own socket, and the hop's forwarded channel still connects", async () => {
    const ssh = await startSshServer();
    const jump = server("jump", ssh.port);
    const target = server("behind-jump", ssh.port, { proxy: { type: "ssh", jumpHostId: "jump" } });
    const runtime = await createStack([jump, target]);
    const noDelaySockets = spyNoDelay();

    // Resolving at all proves the target's login completed over the forwarded
    // channel, which ssh2 hands no setNoDelay (it skips a stream without one).
    const connection = await runtime.proxiedFactory.connect(target);
    cleanups.push(() => connection.dispose());

    // Two logins reached the server — the jump host's over this process's own
    // TCP socket, the target's over a channel through it. Only the first is a
    // TCP socket here; the channel has no Nagle to switch off (the jump host's
    // sshd sets TCP_NODELAY on its own direct-tcpip socket to the target).
    expect(ssh.peerPorts).toHaveLength(2);
    const sockets = noDelaySockets().filter((socket) => socket.remotePort === ssh.port);
    expect(sockets).toHaveLength(1);
    expect(ssh.peerPorts[0]).toBe(sockets[0].localPort);
  });
});

describe("SOCKS5 reply arriving in one read with the SSH server's identification", () => {
  // The fixture proxy always coalesces. Before the fix the banner `socks`
  // replayed reached no listener, ssh2 met binary KEXINIT where it expected
  // "SSH-2.0-…", and the login failed instead of resolving.
  it("logs in to a target through the proxy", async () => {
    const ssh = await startSshServer();
    const proxyPort = await startSocks5Proxy();
    const target = server("via-socks", ssh.port, { proxy: { type: "socks5", host: "127.0.0.1", port: proxyPort } });
    const runtime = await createStack([target]);

    const connection = await runtime.proxiedFactory.connect(target);
    cleanups.push(() => connection.dispose());

    expect(ssh.peerPorts).toHaveLength(1);
  });

  it("logs in to a jump host through the proxy, and to the target behind it", async () => {
    const ssh = await startSshServer();
    const proxyPort = await startSocks5Proxy();
    const jump = server("jump-via-socks", ssh.port, { proxy: { type: "socks5", host: "127.0.0.1", port: proxyPort } });
    const target = server("behind-jump", ssh.port, { proxy: { type: "ssh", jumpHostId: "jump-via-socks" } });
    const runtime = await createStack([jump, target]);

    const connection = await runtime.proxiedFactory.connect(target);
    cleanups.push(() => connection.dispose());

    expect(ssh.peerPorts).toHaveLength(2);
  });
});
