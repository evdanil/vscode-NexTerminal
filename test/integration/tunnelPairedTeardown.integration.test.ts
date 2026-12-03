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

// A tunnel client and the SSH channel carrying it must go down together. The
// in-memory SSH fakes elsewhere hand out plain sockets, which is not what a
// real channel does when its peer closes (ssh2 turns CHANNEL_CLOSE into a
// clean end) or when it is destroyed (ssh2's destroy() sends EOF + CLOSE), so
// these tests run every tunnel through a real ssh2 client and server.

const hostKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "pem", type: "pkcs1" });
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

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
  /** The server's own connection to the target, for direct-tcpip channels. */
  upstream?: net.Socket;
  closed: boolean;
}

interface SshServerHandle {
  port: number;
  /** Every channel the server holds, direct-tcpip and forwarded-tcpip alike, in opening order. */
  channels: ChannelRecord[];
  /** Opens a forwarded-tcpip channel on the remote forward the client requested. */
  forwardIn(): Promise<ChannelRecord>;
}

/** A real ssh2 server: forwards direct-tcpip channels and grants one remote forward. */
async function startSshServer(): Promise<SshServerHandle> {
  const peers = new Set<Connection>();
  const channels: ChannelRecord[] = [];
  let forward: { peer: Connection; bindAddr: string; bindPort: number } | undefined;
  const track = (channel: ServerChannel, upstream?: net.Socket): ChannelRecord => {
    const record: ChannelRecord = { channel, upstream, closed: false };
    channels.push(record);
    channel.on("close", () => {
      record.closed = true;
      upstream?.destroy();
    });
    return record;
  };
  const server = new Server({ hostKeys: [hostKey] }, (peer) => {
    peers.add(peer);
    peer.on("error", () => undefined);
    peer.on("close", () => peers.delete(peer));
    peer.on("authentication", (ctx) => {
      if (ctx.method === "password" && ctx.password === "pw") ctx.accept();
      else ctx.reject(["password"]);
    });
    peer.on("tcpip", (accept, _reject, request) => {
      const channel = accept();
      const upstream = net.connect(request.destPort, request.destIP);
      upstream.on("error", () => undefined);
      track(channel, upstream);
      channel.pipe(upstream).pipe(channel);
    });
    peer.on("request", (accept, reject, name, info) => {
      if (name !== "tcpip-forward" || !accept) {
        reject?.();
        return;
      }
      const request = info as { bindAddr: string; bindPort: number };
      forward = { peer, bindAddr: request.bindAddr, bindPort: request.bindPort };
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
        if (error) reject(error);
        else resolve(track(channel));
      });
    })
  };
}

/** Echoes, and records every connection it accepts. */
async function startEchoTarget(): Promise<{ port: number; sockets: net.Socket[] }> {
  const sockets: net.Socket[] = [];
  const server = net.createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => undefined);
    socket.on("data", (chunk) => socket.write(chunk));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { port: portOf(server), sockets };
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = portOf(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function startTunnel(
  tunnelType: "local" | "dynamic" | "reverse",
  connectionMode: "shared" | "isolated",
  ports: { local: number; remote: number }
): Promise<{ manager: TunnelManager; ssh: SshServerHandle }> {
  const ssh = await startSshServer();
  const server: ServerConfig = {
    id: "srv", name: "srv", host: "127.0.0.1", port: ssh.port, username: "user", authType: "password", isHidden: false
  };
  const profile: TunnelProfile = {
    id: "profile", name: "profile", localPort: ports.local, remoteIP: "127.0.0.1", remotePort: ports.remote,
    autoStart: false, tunnelType, connectionMode, localBindAddress: "127.0.0.1", localTargetIP: "127.0.0.1"
  };
  const connector = new Ssh2Connector({ verify: async () => true });
  const factory: SshFactory = { connect: (config: ServerConfig) => connector.connect(config, { password: "pw" }) };
  const manager = new TunnelManager(factory, factory);
  await manager.start(profile, server, { connectionMode });
  cleanups.push(() => manager.stopAll());
  return { manager, ssh };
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
      expect(await waitFor(() => ssh.channels[0].closed)).toBe(true);
      expect(await waitFor(() => target.sockets[0].destroyed)).toBe(true);
      expect(ssh.channels[1].closed).toBe(false);
      expect(await echo(survivor, "still here")).toBe("still here");
    });
  }

  for (const [tunnelType, connectionMode] of [["local", "shared"], ["local", "isolated"], ["dynamic", "shared"]] as const) {
    it(`closes the client's socket once the server closes its channel (${tunnelType}, ${connectionMode})`, async () => {
      const target = await startEchoTarget();
      const localPort = await freePort();
      const { manager, ssh } = await startTunnel(tunnelType, connectionMode, { local: localPort, remote: target.port });
      // A half-open client keeps its side open after the end it receives, as a
      // client with more to send would: only the tunnel can close this socket.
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

      // Once the tunnel has closed its socket, a write draws a reset. That
      // socket used to stay open, swallowing every write, and — no longer
      // tracked by the tunnel — kept Stop waiting on the listener.
      expect(await waitFor(() => {
        if (!client.destroyed) client.write(".");
        return client.destroyed;
      })).toBe(true);
      expect(await echo(other, "unaffected")).toBe("unaffected");
      await manager.stopAll();
    });
  }

  it("closes the server's forwarded channel when the local target resets (reverse)", async () => {
    const accepted: net.Socket[] = [];
    const localTarget = net.createServer((socket) => {
      accepted.push(socket);
      socket.on("error", () => undefined);
      socket.on("data", (chunk) => socket.write(chunk));
    });
    localTarget.listen(0, "127.0.0.1");
    await once(localTarget, "listening");
    cleanups.push(() => new Promise<void>((resolve) => {
      for (const socket of accepted) socket.destroy();
      localTarget.close(() => resolve());
    }));
    const { ssh } = await startTunnel("reverse", "shared", { local: portOf(localTarget), remote: await freePort() });

    const forwarded = await ssh.forwardIn();
    forwarded.channel.write("ping");
    const [echoed] = (await once(forwarded.channel, "data")) as [Buffer];
    expect(echoed.toString("utf8")).toBe("ping");
    expect(accepted).toHaveLength(1);

    accepted[0].resetAndDestroy();

    expect(await waitFor(() => forwarded.closed)).toBe(true);
  });

  it("keeps a socket still flushing to a client that stopped reading within Stop's reach", async () => {
    // Everything the channel delivers before its clean close is queued at
    // once, more than loopback buffers hold, so the tunnel's socket is left
    // with bytes the paused client will never take.
    let channel: Duplex | undefined;
    const connection: SshConnection = {
      openShell: async () => new Duplex({ read() {} }),
      openDirectTcp: async () => {
        channel = new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback() });
        channel.push(Buffer.alloc(32 * 1024 * 1024));
        channel.push(null);
        return channel;
      },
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
    const factory: SshFactory = { connect: async () => connection };
    const manager = new TunnelManager(factory, factory);
    const localPort = await freePort();
    const tunnel = await manager.start(
      {
        id: "profile", name: "profile", localPort, remoteIP: "127.0.0.1", remotePort: 9, autoStart: false,
        tunnelType: "local", connectionMode: "shared", localBindAddress: "127.0.0.1"
      },
      { id: "srv", name: "srv", host: "127.0.0.1", port: 22, username: "user", authType: "password", isHidden: false },
      { connectionMode: "shared" }
    );
    cleanups.push(() => manager.stopAll());
    const client = await connectClient(localPort);
    client.pause();
    expect(await waitFor(() => channel?.readableEnded === true)).toBe(true);
    // The channel closes cleanly; the socket waits to finish writing before it goes.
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
