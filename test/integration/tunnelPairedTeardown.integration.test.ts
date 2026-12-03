import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import net from "node:net";
import { Duplex } from "node:stream";
import { Server, type Connection, type ServerChannel } from "ssh2";
import { afterEach, describe, expect, it } from "vitest";
import type { ServerConfig, TunnelProfile } from "../../src/models/config";
import type { SshConnection, SshFactory } from "../../src/services/ssh/contracts";
import { Ssh2Connector } from "../../src/services/ssh/ssh2Connector";
import { TunnelManager } from "../../src/services/tunnel/tunnelManager";

// A tunnel client and the SSH channel carrying it must go down together, and
// without losing what either still had to deliver. The in-memory SSH fakes
// elsewhere hand out plain sockets, which is not what a real channel does when
// its peer closes (ssh2 turns CHANNEL_CLOSE into a clean end) or when it is
// destroyed (ssh2's destroy() sends EOF + CLOSE), so these tests run tunnels
// through a real ssh2 client and server.

const hostKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "pem", type: "pkcs1" });
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const MiB = 1024 * 1024;

function portOf(server: net.Server | Server): number {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test port");
  return address.port;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return true;
}

interface ChannelRecord {
  channel: ServerChannel;
  /** The server's own connection to the target, for direct-tcpip channels it forwards. */
  upstream?: net.Socket;
  /** Whether the SSH connection carrying this channel has closed. */
  peerClosed(): boolean;
}

/**
 * Whether the client has closed this channel. ssh2 marks the channel's
 * incoming side closed on the client's CLOSE; its 'close' event, by contrast,
 * waits for an 'end' that a channel nobody reads never emits.
 */
function closedByClient(record: ChannelRecord | undefined): boolean {
  return record !== undefined && incomingState(record.channel) === "closed";
}

function incomingState(channel: ServerChannel): string {
  return (channel as unknown as { incoming: { state: string } }).incoming.state;
}

interface SshServerHandle {
  port: number;
  /** Every channel the server holds, direct-tcpip and forwarded-tcpip alike, in opening order. */
  channels: ChannelRecord[];
  /** Opens a forwarded-tcpip channel on the remote forward the client requested. */
  forwardIn(): Promise<ChannelRecord>;
}

/**
 * A real ssh2 server that grants one remote forward and forwards direct-tcpip
 * channels to their target — or, with `forward: false`, accepts them and
 * never reads them, so the client runs out of window after a little over 3 MiB.
 *
 * It answers a client's CLOSE the way OpenSSH's sshd does rather than the
 * way ssh2 does (at once): only after what the channel carried has been
 * written on to the target. And when a client disconnects, it drops what it
 * has not yet written to the target, as sshd may when it exits.
 * `answerClose: false` never answers a client's CLOSE at all.
 */
async function startSshServer(options: { forward?: boolean; answerClose?: boolean } = {}): Promise<SshServerHandle> {
  const peers = new Set<Connection>();
  const channels: ChannelRecord[] = [];
  let forward: { peer: Connection; bindAddr: string; bindPort: number; peerClosed: () => boolean } | undefined;
  const server = new Server({ hostKeys: [hostKey] }, (peer) => {
    let peerClosed = false;
    peers.add(peer);
    peer.on("error", () => undefined);
    peer.on("close", () => {
      peerClosed = true;
      peers.delete(peer);
      for (const record of channels) {
        if (record.peerClosed()) record.upstream?.destroy();
      }
    });
    // ssh2 calls close() on a channel when the client's CLOSE arrives, with
    // the channel's incoming side already marked closed; a close() of the
    // server's own (a test's, or ssh2's after channel.end()) finds it open.
    const answerLikeSshd = (channel: ServerChannel, upstream?: net.Socket): void => {
      const sendClose = channel.close.bind(channel);
      channel.close = () => {
        if (incomingState(channel) !== "closed" || !peers.has(peer)) {
          sendClose();
        } else if (options.answerClose === false) {
          // Never answered.
        } else if (!upstream || upstream.destroyed || upstream.writableFinished) {
          sendClose();
        } else {
          upstream.once("finish", () => sendClose());
          upstream.once("close", () => sendClose());
        }
        return channel;
      };
    };
    peer.on("authentication", (ctx) => {
      if (ctx.method === "password" && ctx.password === "pw") ctx.accept();
      else ctx.reject(["password"]);
    });
    peer.on("tcpip", (accept, _reject, request) => {
      const channel = accept();
      channel.on("error", () => undefined);
      if (options.forward === false) {
        answerLikeSshd(channel);
        channels.push({ channel, peerClosed: () => peerClosed });
        return;
      }
      const upstream = net.connect(request.destPort, request.destIP);
      upstream.on("error", () => undefined);
      answerLikeSshd(channel, upstream);
      channels.push({ channel, upstream, peerClosed: () => peerClosed });
      // Like sshd: a closed channel aborts the target connection unless the
      // client ended it first, in which case it finishes delivering.
      channel.on("close", () => {
        if (!upstream.writableEnded) upstream.destroy();
      });
      channel.pipe(upstream).pipe(channel);
    });
    peer.on("request", (accept, reject, name, info) => {
      if (name !== "tcpip-forward" || !accept) {
        reject?.();
        return;
      }
      const request = info as { bindAddr: string; bindPort: number };
      forward = { peer, bindAddr: request.bindAddr, bindPort: request.bindPort, peerClosed: () => peerClosed };
      accept(request.bindPort);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(async () => {
    for (const record of channels) record.upstream?.destroy();
    for (const peer of peers) peer.end();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    port: portOf(server),
    channels,
    forwardIn: () => new Promise((resolve, reject) => {
      if (!forward) {
        reject(new Error("No remote forward was requested"));
        return;
      }
      forward.peer.forwardOut(forward.bindAddr, forward.bindPort, "10.0.0.1", 40000, (error, channel) => {
        if (error) {
          reject(error);
          return;
        }
        channel.on("error", () => undefined);
        const record: ChannelRecord = { channel, peerClosed: forward!.peerClosed };
        channels.push(record);
        resolve(record);
      });
    })
  };
}

async function listenTarget(onSocket: (socket: net.Socket) => void, allowHalfOpen = false): Promise<{ port: number; sockets: net.Socket[] }> {
  const sockets: net.Socket[] = [];
  const server = net.createServer({ allowHalfOpen }, (socket) => {
    sockets.push(socket);
    socket.on("error", () => undefined);
    onSocket(socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { port: portOf(server), sockets };
}

/** Echoes, and records every connection it accepts. */
function startEchoTarget(): Promise<{ port: number; sockets: net.Socket[] }> {
  return listenTarget((socket) => socket.on("data", (chunk) => socket.write(chunk)));
}

/**
 * Reads and counts, never writes, and never ends its own side. `slow` makes
 * it rest 5 ms after every chunk: a destination far slower than the tunnel,
 * that still keeps taking data.
 */
/** A target that takes everything; `restMs` after each chunk makes it slow but steady. */
async function startSinkTarget(options: { restMs?: number } = {}): Promise<{ port: number; sockets: net.Socket[]; received: () => number }> {
  let received = 0;
  const target = await listenTarget((socket) => {
    socket.on("data", (chunk: Buffer) => {
      received += chunk.length;
      if (options.restMs !== undefined) {
        socket.pause();
        setTimeout(() => socket.resume(), options.restMs);
      }
    });
  }, true);
  return { ...target, received: () => received };
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = portOf(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/**
 * Like a pool lease while a terminal holds the same connection: disposing it
 * leaves the transport, and every channel on it, open.
 */
function leaseOf(connection: SshConnection): SshConnection {
  return new Proxy(connection, {
    get(target, property) {
      if (property === "dispose") return () => undefined;
      const value = Reflect.get(target, property) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    }
  });
}

async function startTunnel(
  tunnelType: "local" | "dynamic" | "reverse",
  connectionMode: "shared" | "isolated",
  ports: { local: number; remote: number },
  options: { closeLingerMs?: number; channelQuietMs?: number; server?: SshServerHandle; leased?: boolean } = {}
): Promise<{ manager: TunnelManager; ssh: SshServerHandle; tunnelId: string }> {
  const ssh = options.server ?? await startSshServer();
  const server: ServerConfig = {
    id: "srv", name: "srv", host: "127.0.0.1", port: ssh.port, username: "user", authType: "password", isHidden: false
  };
  const profile: TunnelProfile = {
    id: "profile", name: "profile", localPort: ports.local, remoteIP: "127.0.0.1", remotePort: ports.remote,
    autoStart: false, tunnelType, connectionMode, localBindAddress: "127.0.0.1", localTargetIP: "127.0.0.1"
  };
  const connector = new Ssh2Connector({ verify: async () => true });
  const transports: SshConnection[] = [];
  const factory: SshFactory = {
    connect: async (config: ServerConfig) => {
      const connection = await connector.connect(config, { password: "pw" });
      transports.push(connection);
      return options.leased ? leaseOf(connection) : connection;
    }
  };
  cleanups.push(() => {
    for (const transport of transports) transport.dispose();
  });
  const manager = new TunnelManager(factory, factory, undefined, undefined, {
    closeLingerMs: options.closeLingerMs,
    channelQuietMs: options.channelQuietMs
  });
  const tunnel = await manager.start(profile, server, { connectionMode });
  cleanups.push(() => manager.stopAll());
  return { manager, ssh, tunnelId: tunnel.id };
}

/** How many client/channel pairs a running tunnel still holds (a private, inspected on purpose). */
function heldPairs(manager: TunnelManager, tunnelId: string): number | undefined {
  const runtimes = (manager as unknown as { activeTunnels: Map<string, { pairs: Set<unknown> }> }).activeTunnels;
  return runtimes.get(tunnelId)?.pairs.size;
}

async function connectClient(port: number, allowHalfOpen = false): Promise<net.Socket> {
  const socket = net.createConnection({ host: "127.0.0.1", port, allowHalfOpen });
  socket.on("error", () => undefined);
  await once(socket, "connect");
  cleanups.push(() => void socket.destroy());
  return socket;
}

function readExactly(socket: net.Socket, count: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < count) return;
      socket.off("data", onData);
      socket.off("close", onClose);
      socket.pause();
      if (buffer.length > count) socket.unshift(buffer.subarray(count));
      resolve(buffer.subarray(0, count));
    };
    const onClose = (): void => reject(new Error("socket closed before the expected bytes arrived"));
    socket.on("data", onData);
    socket.once("close", onClose);
    socket.resume();
  });
}

async function echo(socket: net.Socket, text: string): Promise<string> {
  socket.write(text);
  return (await readExactly(socket, Buffer.byteLength(text))).toString("utf8");
}

/** A client through the tunnel: a plain TCP client for -L, one past a SOCKS5 CONNECT for -D. */
async function openClient(
  tunnelType: "local" | "dynamic",
  localPort: number,
  targetPort: number,
  allowHalfOpen = false
): Promise<net.Socket> {
  const socket = await connectClient(localPort, allowHalfOpen);
  if (tunnelType === "local") return socket;
  socket.write(Buffer.from([0x05, 0x01, 0x00]));
  await readExactly(socket, 2);
  const request = Buffer.from([0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, 0, 0]);
  request.writeUInt16BE(targetPort, 8);
  socket.write(request);
  const reply = await readExactly(socket, 10);
  expect(reply[1]).toBe(0x00);
  return socket;
}

/**
 * Reads slowly, and keeps sending a little until the other end hangs up —
 * a client still talking when the tunnel's side of the connection closes.
 * Resolves with the bytes it read and whether the connection was reset.
 */
function chattySlowReader(socket: net.Socket): Promise<{ received: number; reset: boolean }> {
  return new Promise((resolve) => {
    let received = 0;
    let reset = false;
    const chatter = setInterval(() => {
      if (!socket.writableEnded && !socket.destroyed) socket.write(Buffer.alloc(1024, 0x63));
    }, 5);
    socket.on("data", (chunk: Buffer) => {
      received += chunk.length;
      socket.pause();
      setTimeout(() => socket.resume(), 1);
    });
    socket.on("end", () => clearInterval(chatter));
    socket.on("error", () => {
      reset = true;
    });
    socket.once("close", () => {
      clearInterval(chatter);
      resolve({ received, reset });
    });
  });
}

/** An SSH connection whose direct-tcpip channels come from `open`, for tests that need to script one. */
function fakeFactory(open: () => Duplex): SshFactory {
  const connection: SshConnection = {
    openShell: async () => new Duplex({ read() {} }),
    openDirectTcp: async () => open(),
    openSftp: async () => {
      throw new Error("not used");
    },
    exec: async () => new Duplex({ read() {} }),
    requestForwardIn: async (_bindAddr, bindPort) => bindPort,
    cancelForwardIn: async () => undefined,
    onTcpConnection: () => () => undefined,
    onClose: () => () => undefined,
    getBanner: () => undefined,
    dispose: () => undefined
  };
  return { connect: async () => connection };
}

function fakeProfile(localPort: number): TunnelProfile {
  return {
    id: "profile", name: "profile", localPort, remoteIP: "127.0.0.1", remotePort: 9, autoStart: false,
    tunnelType: "local", connectionMode: "shared", localBindAddress: "127.0.0.1"
  };
}

function fakeServer(): ServerConfig {
  return { id: "srv", name: "srv", host: "127.0.0.1", port: 22, username: "user", authType: "password", isHidden: false };
}

describe("TunnelManager paired teardown over a real SSH connection", () => {
  for (const tunnelType of ["local", "dynamic"] as const) {
    it(`closes a reset client's channel and keeps the other clients on the shared connection working (${tunnelType})`, async () => {
      const target = await startEchoTarget();
      const localPort = await freePort();
      const { ssh } = await startTunnel(tunnelType, "shared", { local: localPort, remote: target.port });
      const reset = await openClient(tunnelType, localPort, target.port);
      expect(await echo(reset, "first")).toBe("first");
      const survivor = await openClient(tunnelType, localPort, target.port);
      expect(await echo(survivor, "second")).toBe("second");
      expect(ssh.channels).toHaveLength(2);

      reset.resetAndDestroy();

      // pipe() forwards only a clean end: this channel, and the server's
      // connection to the target behind it, used to stay open until Stop.
      expect(await waitFor(() => closedByClient(ssh.channels[0]))).toBe(true);
      expect(await waitFor(() => target.sockets[0].destroyed)).toBe(true);
      expect(closedByClient(ssh.channels[1])).toBe(false);
      expect(await echo(survivor, "still here")).toBe("still here");
    });
  }

  it("closes the channel of a client that hangs up cleanly while the target keeps its side open", async () => {
    const target = await startSinkTarget();
    const localPort = await freePort();
    const { ssh } = await startTunnel("local", "shared", { local: localPort, remote: target.port });
    const client = await connectClient(localPort);
    client.end("goodbye");

    // The channel had already sent its EOF when the client's socket closed;
    // nothing else would close it while the target stays open.
    expect(await waitFor(() => closedByClient(ssh.channels[0]))).toBe(true);
    expect(await waitFor(() => target.received() === "goodbye".length)).toBe(true);
  });

  it("delivers everything the server sent before closing the channel to a client still sending", async () => {
    const target = await startSinkTarget();
    const localPort = await freePort();
    const { ssh } = await startTunnel("local", "shared", { local: localPort, remote: target.port });
    const client = await connectClient(localPort);
    const result = chattySlowReader(client);
    expect(await waitFor(() => ssh.channels.length === 1)).toBe(true);

    // ssh2 closes a server channel as soon as its data and EOF are sent.
    ssh.channels[0].channel.end(Buffer.alloc(12 * MiB, 0x61));

    // Destroying the socket once it had handed its last bytes to the kernel
    // closed it on the client's unread chatter: the OS reset the connection
    // and dropped the tail still waiting in its send buffer.
    const { received, reset } = await result;
    expect(reset).toBe(false);
    expect(received).toBe(12 * MiB);
  });

  it("delivers everything the server sent before closing the channel to a local target still sending (reverse)", async () => {
    let result: Promise<{ received: number; reset: boolean }> | undefined;
    const localTarget = await listenTarget((socket) => {
      result = chattySlowReader(socket);
    });
    const { ssh } = await startTunnel("reverse", "shared", { local: localTarget.port, remote: await freePort() });
    const forwarded = await ssh.forwardIn();
    expect(await waitFor(() => result !== undefined)).toBe(true);
    forwarded.channel.resume();

    forwarded.channel.end(Buffer.alloc(12 * MiB, 0x61));

    const { received, reset } = await result!;
    expect(reset).toBe(false);
    expect(received).toBe(12 * MiB);
  });

  it("delivers a client's whole upload before disposing its isolated connection", async () => {
    const ssh = await startSshServer({ forward: false });
    const localPort = await freePort();
    await startTunnel("local", "isolated", { local: localPort, remote: 9 }, { server: ssh });
    const client = await connectClient(localPort);
    // As in the Stop test below: the server takes a little over 3 MiB and the
    // rest waits in the channel, while the client's socket reads the FIN and closes.
    client.end(Buffer.alloc(3.5 * MiB, 0x62));
    expect(await waitFor(() => client.destroyed)).toBe(true);

    // The server catches up and the channel writes out the tail it held.
    let received = 0;
    ssh.channels[0].channel.on("data", (chunk: Buffer) => {
      received += chunk.length;
    });

    // Disposed as the client's socket closed, the isolated connection used to
    // cut off what the channel still held.
    expect(await waitFor(() => received === 3.5 * MiB)).toBe(true);
  });

  it("keeps writing a clean upload while the server grants window, though only in steps longer than the linger", async () => {
    // A channel whose writes complete only when the server grants window:
    // every 300 ms, everything waiting at once — as servers that grant in
    // large steps do. Its high-water mark lets the tunnel read the whole
    // upload and the client's FIN, so the client's socket closes long before
    // the channel is done.
    let written = 0;
    let channel: Duplex | undefined;
    const waiting: Array<() => void> = [];
    const grants = setInterval(() => {
      for (const grant of waiting.splice(0)) grant();
    }, 300);
    cleanups.push(() => clearInterval(grants));
    const writeOut = (bytes: number, callback: () => void): void => {
      waiting.push(() => {
        if (!channel?.destroyed) written += bytes;
        callback();
      });
    };
    const manager = new TunnelManager(fakeFactory(() => {
      channel = new Duplex({
        writableHighWaterMark: 8 * MiB,
        read() {},
        write: (chunk: Buffer, _encoding, callback) => writeOut(chunk.length, callback),
        writev: (chunks, callback) => writeOut(chunks.reduce((sum, { chunk }) => sum + (chunk as Buffer).length, 0), callback)
      });
      return channel;
    }), fakeFactory(() => {
      throw new Error("not used");
    }), undefined, undefined, { closeLingerMs: 100, channelQuietMs: 1_000 });
    const localPort = await freePort();
    await manager.start(fakeProfile(localPort), fakeServer(), { connectionMode: "shared" });
    cleanups.push(() => manager.stopAll());
    const client = await connectClient(localPort);

    client.end(Buffer.alloc(MiB, 0x65));
    expect(await waitFor(() => client.destroyed)).toBe(true);

    // The channel used to be held to the client's linger, and to a deadline
    // before that: what the server had not yet granted window for was
    // dropped, and the target saw a clean end.
    expect(await waitFor(() => written === MiB, 10_000)).toBe(true);
    expect(await waitFor(() => channel?.destroyed === true)).toBe(true);
  });

  it("keeps writing a clean upload to a slow but steady target, though window comes a step at a time", async () => {
    // The target takes about 2 MB/s. The ssh2 server grants window a step
    // at a time, once the target has taken it, so the channel's progress
    // arrives in gaps well past the client's linger. The upload is more
    // than the server and the loopback buffers absorb, so the channel is
    // still waiting for window when the client's socket closes.
    const target = await startSinkTarget({ restMs: 30 });
    const localPort = await freePort();
    await startTunnel("local", "shared", { local: localPort, remote: target.port }, { closeLingerMs: 300 });
    const client = await connectClient(localPort);

    client.end(Buffer.alloc(10 * MiB, 0x65));

    expect(await waitFor(() => target.received() === 10 * MiB, 20_000)).toBe(true);
  }, 30_000);

  it("keeps sending a slow client the rest past the linger while it makes progress", async () => {
    const target = await startSinkTarget();
    const localPort = await freePort();
    const { ssh } = await startTunnel("local", "shared", { local: localPort, remote: target.port }, { closeLingerMs: 300 });
    const client = await connectClient(localPort);
    let received = 0;
    client.on("data", (chunk: Buffer) => {
      received += chunk.length;
      client.pause();
      setTimeout(() => client.resume(), 20);
    });
    expect(await waitFor(() => ssh.channels.length === 1)).toBe(true);

    ssh.channels[0].channel.end(Buffer.alloc(4 * MiB, 0x66));

    // The client takes more than four lingers to read it all. Through a real
    // socket this passes with a fixed bound too: the pipe's backpressure
    // leaves at most one chunk in Node when the channel closes, and what the
    // kernel holds survives the socket's close. The joinStreams unit test is
    // the one that tells a progress bound from a fixed one; this one guards
    // the whole path against cutting a slow client off.
    expect(await waitFor(() => client.readableEnded, 20_000)).toBe(true);
    expect(received).toBe(4 * MiB);
  }, 30_000);

  it("still closes a channel that can write nothing more once its bound runs out", async () => {
    const ssh = await startSshServer({ forward: false });
    const localPort = await freePort();
    await startTunnel("local", "shared", { local: localPort, remote: 9 }, { server: ssh, channelQuietMs: 300 });
    const client = await connectClient(localPort);
    // The server takes a little over 3 MiB and then never grants more window.
    client.end(Buffer.alloc(3.5 * MiB, 0x67));
    expect(await waitFor(() => client.destroyed)).toBe(true);

    expect(await waitFor(() => closedByClient(ssh.channels[0]), 3_000)).toBe(true);
  });

  it("still closes a socket whose client takes nothing more once the linger runs out", async () => {
    // As in the Stop test below: more queued than loopback buffers hold, for
    // a client that has stopped reading.
    let channel: Duplex | undefined;
    const manager = new TunnelManager(fakeFactory(() => {
      channel = new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() });
      channel.push(Buffer.alloc(32 * MiB));
      channel.push(null);
      return channel;
    }), fakeFactory(() => {
      throw new Error("not used");
    }), undefined, undefined, { closeLingerMs: 300 });
    const localPort = await freePort();
    await manager.start(fakeProfile(localPort), fakeServer(), { connectionMode: "shared" });
    cleanups.push(() => manager.stopAll());
    const client = await connectClient(localPort);
    client.pause();
    expect(await waitFor(() => channel?.readableEnded === true)).toBe(true);
    channel?.destroy();

    await new Promise((resolve) => setTimeout(resolve, 1_500));
    let received = 0;
    client.on("data", (chunk: Buffer) => {
      received += chunk.length;
    });
    client.resume();

    // Given up on, the socket was closed with what it still held.
    expect(await waitFor(() => client.destroyed)).toBe(true);
    expect(received).toBeLessThan(32 * MiB);
  });

  it("waits for the server to answer the channel's CLOSE before disposing an isolated connection", async () => {
    const target = await startSinkTarget({ restMs: 5 });
    const localPort = await freePort();
    await startTunnel("local", "isolated", { local: localPort, remote: target.port });
    const client = await connectClient(localPort);

    client.end(Buffer.alloc(8 * MiB, 0x68));

    // Like sshd, the server still holds what the slow target has not taken
    // when the channel has written everything and closes, and drops it if the
    // client disconnects before the server's own CLOSE.
    expect(await waitFor(() => target.received() === 8 * MiB, 20_000)).toBe(true);
  }, 30_000);

  it("disposes an isolated connection whose server never answers the channel's CLOSE once the bound runs out", async () => {
    const ssh = await startSshServer({ forward: false, answerClose: false });
    const localPort = await freePort();
    await startTunnel("local", "isolated", { local: localPort, remote: 9 }, { server: ssh, channelQuietMs: 300 });
    const client = await connectClient(localPort);
    client.end("bye");
    expect(await waitFor(() => closedByClient(ssh.channels[0]))).toBe(true);

    expect(await waitFor(() => ssh.channels[0].peerClosed(), 3_000)).toBe(true);
  });

  for (const tunnelType of ["local", "dynamic"] as const) {
    for (const leaving of ["resets", "hangs up"] as const) {
      it(`disposes the isolated connection of a client that ${leaving} (${tunnelType})`, async () => {
        const target = await startEchoTarget();
        const localPort = await freePort();
        const { ssh, manager, tunnelId } = await startTunnel(tunnelType, "isolated", { local: localPort, remote: target.port });
        const client = await openClient(tunnelType, localPort, target.port);
        expect(await echo(client, "hello")).toBe("hello");
        const other = await openClient(tunnelType, localPort, target.port);
        expect(await echo(other, "other")).toBe("other");
        expect(heldPairs(manager, tunnelId)).toBe(2);

        if (leaving === "resets") client.resetAndDestroy();
        else client.end();

        expect(await waitFor(() => ssh.channels[0].peerClosed())).toBe(true);
        expect(await waitFor(() => heldPairs(manager, tunnelId) === 1)).toBe(true);
        expect(ssh.channels[1].peerClosed()).toBe(false);
        expect(await echo(other, "unaffected")).toBe("unaffected");
      });
    }
  }

  it("disposes the isolated connection once the server closes the channel, though the client has not hung up", async () => {
    const target = await startEchoTarget();
    const localPort = await freePort();
    const { ssh } = await startTunnel("local", "isolated", { local: localPort, remote: target.port });
    const client = await connectClient(localPort, true);
    expect(await echo(client, "hello")).toBe("hello");
    client.resume();

    ssh.channels[0].channel.close();

    // The socket only drains to the client now; the connection used to stay
    // open — a login, and any jump-host lease under it — until the client
    // hung up or the linger ran out.
    expect(await waitFor(() => ssh.channels[0].peerClosed(), 3_000)).toBe(true);
    expect(client.destroyed).toBe(false);
  });

  for (const [tunnelType, connectionMode] of [["local", "shared"], ["local", "isolated"], ["dynamic", "shared"]] as const) {
    it(`closes a socket whose client never hangs up after its channel closed, once the linger runs out (${tunnelType}, ${connectionMode})`, async () => {
      const target = await startEchoTarget();
      const localPort = await freePort();
      const { ssh } = await startTunnel(tunnelType, connectionMode, { local: localPort, remote: target.port }, { closeLingerMs: 200 });
      // A half-open client keeps its side open after the end it receives:
      // only the tunnel can close this socket.
      const client = await openClient(tunnelType, localPort, target.port, true);
      expect(await echo(client, "hello")).toBe("hello");
      const other = await openClient(tunnelType, localPort, target.port);
      expect(await echo(other, "other")).toBe("other");
      let ended = false;
      client.on("end", () => {
        ended = true;
      });
      client.resume();

      ssh.channels[0].channel.close();
      expect(await waitFor(() => ended)).toBe(true);

      // Once the tunnel has closed its socket, a write draws a reset. The
      // socket used to stay open for good, swallowing every write.
      expect(await waitFor(() => {
        if (!client.destroyed) client.write(".");
        return client.destroyed;
      })).toBe(true);
      expect(await echo(other, "unaffected")).toBe("unaffected");
    });
  }

  it("stops while a client is still half-open after its channel closed", async () => {
    const target = await startEchoTarget();
    const localPort = await freePort();
    const { manager, ssh, tunnelId } = await startTunnel("local", "shared", { local: localPort, remote: target.port });
    const client = await openClient("local", localPort, target.port, true);
    expect(await echo(client, "hello")).toBe("hello");
    client.resume();
    ssh.channels[0].channel.close();
    expect(await waitFor(() => client.readableEnded)).toBe(true);

    let stopped = false;
    void manager.stop(tunnelId).then(() => {
      stopped = true;
    });

    // Released when its channel closed, the socket dropped out of the
    // tunnel's tracking, and Stop waited on the listener until the client
    // hung up.
    expect(await waitFor(() => stopped)).toBe(true);
  });

  it("closes, on Stop, a channel still writing a departed client's upload on a connection another lease keeps open", async () => {
    const ssh = await startSshServer({ forward: false });
    const localPort = await freePort();
    const { manager, tunnelId } = await startTunnel("local", "shared", { local: localPort, remote: 9 }, { server: ssh, leased: true });
    const client = await connectClient(localPort);
    // The unread server channel takes a little over 3 MiB before its window
    // runs out, so the last of 3.5 MiB stays in the client's channel. Even
    // before any window adjust arrives (only the first 2 MiB sent), what the
    // channel holds stays under its 2 MiB high-water mark: the tunnel never
    // stops reading, so it reads the client's FIN and its socket closes.
    client.end(Buffer.alloc(3.5 * MiB, 0x64));
    expect(await waitFor(() => client.destroyed)).toBe(true);
    expect(closedByClient(ssh.channels[0])).toBe(false);

    await manager.stop(tunnelId);

    // Stop disposed only the lease; the channel, waiting on window that
    // never comes, stayed open on the transport.
    expect(await waitFor(() => closedByClient(ssh.channels[0]))).toBe(true);
  });

  it("closes the server's forwarded channel when the local target resets (reverse)", async () => {
    const target = await startEchoTarget();
    const { ssh } = await startTunnel("reverse", "shared", { local: target.port, remote: await freePort() });

    const forwarded = await ssh.forwardIn();
    forwarded.channel.write("ping");
    const [echoed] = (await once(forwarded.channel, "data")) as [Buffer];
    expect(echoed.toString("utf8")).toBe("ping");
    expect(target.sockets).toHaveLength(1);

    target.sockets[0].resetAndDestroy();

    expect(await waitFor(() => closedByClient(forwarded))).toBe(true);
  });

  it("keeps a socket still flushing to a client that stopped reading within Stop's reach", async () => {
    // Everything the channel delivers before its clean close is queued at
    // once, more than loopback buffers hold, so the tunnel's socket is left
    // with bytes the paused client will never take.
    let channel: Duplex | undefined;
    const factory = fakeFactory(() => {
      channel = new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() });
      channel.push(Buffer.alloc(32 * MiB));
      channel.push(null);
      return channel;
    });
    const manager = new TunnelManager(factory, factory);
    const localPort = await freePort();
    const tunnel = await manager.start(fakeProfile(localPort), fakeServer(), { connectionMode: "shared" });
    cleanups.push(() => manager.stopAll());
    const client = await connectClient(localPort);
    client.pause();
    expect(await waitFor(() => channel?.readableEnded === true)).toBe(true);
    // The channel closes cleanly; the socket stays to deliver what it holds.
    const channelClosed = once(channel!, "close");
    channel?.destroy();
    await channelClosed;

    let stopped = false;
    void manager.stop(tunnel.id).then(() => {
      stopped = true;
    });
    // Released as the channel closed, the socket used to drop out of the
    // tunnel's tracking: Stop then waited on the listener for as long as the
    // client did not read.
    expect(await waitFor(() => stopped)).toBe(true);
    client.resume();
    expect(await waitFor(() => client.destroyed)).toBe(true);
  });
});
