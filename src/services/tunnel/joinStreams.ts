import type { Duplex } from "node:stream";

/**
 * How long a socket whose channel closed cleanly may go without handing
 * anything more to the network for its client. Past it the socket is given
 * up on. Progress restarts the clock, and a socket shows it per chunk (at
 * most an SSH packet), so only a client taking almost nothing is cut off.
 */
export const DEFAULT_CLOSE_LINGER_MS = 30_000;

/**
 * How long the channel side may go without progress from the server: no
 * window granted while the channel writes out what a cleanly closed socket
 * sent, or no CLOSE in answer to ours. Both show only coarsely. The server
 * grants window in steps (1 MiB at a time with some servers), each only once
 * the destination has taken that much, and it sends its CLOSE once it has
 * written the channel's data on to the destination — up to a whole window
 * (2 MiB with OpenSSH) with nothing on the wire in between. Too short a bound
 * turns a slow destination into data loss behind a clean end; one too long
 * only holds an idle channel (in isolated mode, its connection) until the
 * bound or Stop.
 */
export const DEFAULT_CHANNEL_QUIET_MS = 120_000;

export interface JoinOptions {
  /** The socket side's bound; see `DEFAULT_CLOSE_LINGER_MS`. */
  lingerMs?: number;
  /** The channel side's bound; see `DEFAULT_CHANNEL_QUIET_MS`. */
  channelQuietMs?: number;
  /** Bytes read from the socket and forwarded to the channel; discarded input is not counted. */
  onSocketData?(bytes: number): void;
  /** Bytes read from the channel and forwarded to the socket; discarded input is not counted. */
  onChannelData?(bytes: number): void;
  /**
   * Called once, when the channel is finished with: closed by the server, or
   * closed by us and answered (or not, within `channelQuietMs`).
   * Whatever carries only this channel can go then, even while the socket
   * still drains.
   */
  onChannelDone?(): void;
  /** Called once, when both sides are finished with. */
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
 *   client still sends, and goes when the client hangs up — or once it has
 *   handed nothing more to the network for `lingerMs`.
 * - The socket closed cleanly: the pipe has already ended the channel, which
 *   is closed once it has written out what it holds (its EOF and CLOSE follow
 *   its data in order) — or once the server has granted no window for
 *   `channelQuietMs`.
 *
 * A channel we close is finished with only when the server answers with its
 * own CLOSE, or after `channelQuietMs` without one. OpenSSH answers once it
 * has written the channel's data on to the destination, and may drop what it
 * still holds if the client disconnects first, so a connection carrying only
 * this channel must outlive that answer.
 *
 * An end alone (a half-close) destroys nothing: until that side closes, the
 * other may keep sending.
 */
export function joinStreams(socket: Duplex, channel: Duplex, options: JoinOptions = {}): JoinedStreams {
  const lingerMs = options.lingerMs ?? DEFAULT_CLOSE_LINGER_MS;
  const channelQuietMs = options.channelQuietMs ?? DEFAULT_CHANNEL_QUIET_MS;
  let socketDone = false;
  let channelDone = false;
  let channelClosing = false;
  let discardSocket = false;
  let discardChannel = false;
  let settled = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const clearTimers = (): void => {
    for (const timer of timers) {
      clearTimeout(timer);
      clearInterval(timer);
    }
    timers.clear();
  };
  const maybeSettle = (): void => {
    if (socketDone && channelDone && !settled) {
      settled = true;
      clearTimers();
      options.onSettled?.();
    }
  };
  const finishSocket = (): void => {
    socketDone = true;
    maybeSettle();
  };
  const finishChannel = (): void => {
    if (channelDone) {
      return;
    }
    channelDone = true;
    options.onChannelDone?.();
    maybeSettle();
  };
  const destroySocket = (): void => {
    socket.destroy();
    finishSocket();
  };
  /** Gives up on `stream` once it has written nothing out for `quietMs`. */
  const whileWriting = (stream: Duplex, quietMs: number, isOver: () => boolean, giveUp: () => void): void => {
    let pending = stream.writableLength;
    let lastProgress = Date.now();
    const timer = setInterval(() => {
      if (isOver()) {
        clearInterval(timer);
        timers.delete(timer);
        return;
      }
      if (stream.writableLength < pending) {
        lastProgress = Date.now();
      }
      pending = stream.writableLength;
      if (Date.now() - lastProgress >= quietMs) {
        clearInterval(timer);
        timers.delete(timer);
        giveUp();
      }
    }, Math.max(1, Math.min(1_000, quietMs / 4)));
    timer.unref?.();
    timers.add(timer);
  };
  /** Closes our end of the channel and waits for the server's answer. */
  const closeChannel = (): void => {
    if (channelClosing || channelDone) {
      return;
    }
    channelClosing = true;
    // Nobody reads the channel any more. Its 'close' follows an 'end' that
    // only a flowing stream emits, so read on, discarding.
    channel.unpipe(socket);
    discardChannel = true;
    channel.resume();
    // ssh2's destroy() sends EOF and CLOSE; a plain stream closes at once.
    channel.destroy();
    const timer = setTimeout(() => {
      // Given up on: stop reading, or a server that never answers but keeps
      // sending would have its window refilled for the transport's life.
      channel.pause();
      finishChannel();
    }, channelQuietMs);
    timer.unref?.();
    timers.add(timer);
  };

  socket.on("data", (chunk: Buffer) => {
    if (!discardSocket) {
      options.onSocketData?.(chunk.length);
    }
  });
  channel.on("data", (chunk: Buffer) => {
    if (!discardChannel) {
      options.onChannelData?.(chunk.length);
    }
  });
  socket.pipe(channel);
  channel.pipe(socket);

  socket.once("close", () => {
    finishSocket();
    if (channelClosing || channelDone) {
      return;
    }
    if (!socket.readableEnded || channel.writableFinished) {
      closeChannel();
      return;
    }
    channel.once("finish", closeChannel);
    whileWriting(channel, channelQuietMs, () => channelClosing || channelDone, closeChannel);
  });
  channel.once("close", () => {
    const closedByUs = channelClosing;
    finishChannel();
    if (closedByUs || socketDone) {
      return;
    }
    if (!channel.readableEnded) {
      destroySocket();
      return;
    }
    // The pipe stopped reading the socket when the channel closed. Read on,
    // discarding, so no client input is left unread when the socket closes;
    // its own 'close' — once the client's FIN arrives — finishes it.
    socket.unpipe(channel);
    discardSocket = true;
    socket.resume();
    if (!socket.writableEnded) {
      socket.end();
    }
    whileWriting(socket, lingerMs, () => socketDone, destroySocket);
  });
  // A socket's 'close' follows its 'error' and does the teardown; listening
  // only keeps a reset from surfacing as an unhandled error. An ssh2 channel
  // is built with emitClose off, and its 'close' after an error waits for the
  // peer's CLOSE and an 'end' nobody may read, so an error is final for it.
  socket.on("error", () => undefined);
  channel.on("error", () => {
    finishChannel();
    if (!socketDone) {
      destroySocket();
    }
  });

  return {
    destroy: () => {
      if (!socketDone) {
        destroySocket();
      }
      closeChannel();
    }
  };
}
