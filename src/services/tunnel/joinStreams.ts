import type { Duplex } from "node:stream";

/**
 * How long one side of a pair may outlive the other's clean close: time for
 * a TCP client to read what is left and hang up, or for an SSH channel to
 * write out what it holds. Past it the side is destroyed regardless.
 */
export const DEFAULT_CLOSE_LINGER_MS = 30_000;

export interface JoinOptions {
  lingerMs?: number;
  /** Bytes read from the socket and forwarded to the channel; discarded input is not counted. */
  onSocketData?(bytes: number): void;
  /** Bytes read from the channel and forwarded to the socket. */
  onChannelData?(bytes: number): void;
  /** Called once, when both sides are closed or destroyed. */
  onSettled?(): void;
}

export interface JoinedStreams {
  /** Tears both sides down at once (Stop). */
  destroy(): void;
}

/**
 * Pipes a tunnel's TCP socket and the SSH channel carrying it into each
 * other, and takes the pair down together.
 *
 * `pipe()` alone forwards only a clean end. A client that resets, or a stream
 * that errors, leaves its partner open: on a shared tunnel the channel of a
 * reset client stayed open on the pooled connection until the tunnel
 * stopped, and a socket whose channel had closed stayed half-open.
 *
 * A side that errors, or closes without a clean end, is abrupt: its partner
 * goes at once, as nothing it holds can still be delivered. A clean close is
 * handled per side, because a TCP socket and an SSH channel lose data
 * differently:
 *
 * - The channel closed cleanly: the pipe has already ended the socket, which
 *   must still deliver what it holds. Destroying it would close it with the
 *   client's unread input in the kernel, and the OS then answers with a reset
 *   that throws away the unsent tail too ('finish' only means the bytes
 *   reached the kernel). So the socket keeps reading, discarding what the
 *   client still sends, and goes when the client hangs up.
 * - The socket closed cleanly: the pipe has already ended the channel. Its
 *   EOF and CLOSE travel in order behind its data, so the channel is
 *   destroyed as soon as it has written out what it holds.
 *
 * Either wait is bounded by `lingerMs`. An end alone (a half-close) destroys
 * nothing: until that side closes, the other may keep sending.
 */
export function joinStreams(socket: Duplex, channel: Duplex, options: JoinOptions = {}): JoinedStreams {
  const lingerMs = options.lingerMs ?? DEFAULT_CLOSE_LINGER_MS;
  const done = new Set<Duplex>();
  let discarding = false;
  let linger: ReturnType<typeof setTimeout> | undefined;
  let settled = false;

  const markDone = (stream: Duplex): void => {
    done.add(stream);
    if (done.size === 2 && !settled) {
      settled = true;
      clearTimeout(linger);
      options.onSettled?.();
    }
  };
  // An ssh2 channel we destroyed may never emit 'close' (it waits for an
  // 'end' nobody reads), so destroying a side is what marks it done.
  const destroy = (stream: Duplex): void => {
    stream.destroy();
    markDone(stream);
  };
  const lingerThenDestroy = (stream: Duplex): void => {
    linger = setTimeout(() => destroy(stream), lingerMs);
    linger.unref?.();
  };

  socket.on("data", (chunk: Buffer) => {
    if (!discarding) {
      options.onSocketData?.(chunk.length);
    }
  });
  channel.on("data", (chunk: Buffer) => options.onChannelData?.(chunk.length));
  socket.pipe(channel);
  channel.pipe(socket);

  socket.once("close", () => {
    markDone(socket);
    if (done.has(channel)) {
      return;
    }
    if (!socket.readableEnded || channel.writableFinished) {
      destroy(channel);
      return;
    }
    channel.once("finish", () => destroy(channel));
    lingerThenDestroy(channel);
  });
  channel.once("close", () => {
    markDone(channel);
    if (done.has(socket)) {
      return;
    }
    if (!channel.readableEnded) {
      destroy(socket);
      return;
    }
    // The pipe stopped reading the socket when the channel closed. Read on,
    // discarding, so no client input is left unread when the socket closes;
    // its own 'close' — once the client's FIN arrives — marks it done.
    socket.unpipe(channel);
    discarding = true;
    socket.resume();
    if (!socket.writableEnded) {
      socket.end();
    }
    lingerThenDestroy(socket);
  });
  // A socket's 'close' follows its 'error' and does the teardown; listening
  // only keeps a reset from surfacing as an unhandled error. An ssh2 channel
  // is built with emitClose off, and its 'close' after an error waits for the
  // peer's CLOSE and an 'end' nobody may read, so an error is final for it.
  socket.on("error", () => undefined);
  channel.on("error", () => {
    markDone(channel);
    destroy(socket);
  });

  return {
    destroy: () => {
      destroy(socket);
      destroy(channel);
    }
  };
}
