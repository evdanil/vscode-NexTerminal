import { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { joinStreams } from "../../src/services/tunnel/joinStreams";

/**
 * A stream whose writes complete only when the test says so, like a channel
 * waiting for window: what it accepted is not written out yet.
 */
function heldStream(): { stream: Duplex; written: string[]; flush: () => void } {
  const written: string[] = [];
  const pending: Array<() => void> = [];
  const stream = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      written.push(chunk.toString("utf8"));
      pending.push(callback);
    }
  });
  return {
    stream,
    written,
    flush: () => {
      for (const callback of pending.splice(0)) callback();
    }
  };
}

function plainStream(): { stream: Duplex; written: string[] } {
  const written: string[] = [];
  const stream = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      written.push(chunk.toString("utf8"));
      callback();
    }
  });
  return { stream, written };
}

/**
 * Like an ssh2 channel: emitClose off, and destroy() only sends EOF and
 * CLOSE, so the stream stays readable until the server's own CLOSE (which a
 * test emits as 'close').
 */
function sshLikeChannel(): Duplex {
  const channel = new Duplex({ emitClose: false, read() {}, write: (_chunk, _encoding, callback) => callback() });
  channel.destroy = ((): Duplex => {
    channel.end();
    return channel;
  }) as Duplex["destroy"];
  return channel;
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Long enough that no test here waits it out: a destroy seen in a test is not the linger's. */
const NO_LINGER = 60_000;

describe("joinStreams", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("destroys the channel of a socket that closes without a clean end", async () => {
    const socket = plainStream();
    const channel = plainStream();
    joinStreams(socket.stream, channel.stream, { lingerMs: NO_LINGER });

    socket.stream.destroy();
    await tick();

    expect(channel.stream.destroyed).toBe(true);
  });

  it("destroys the socket of a channel that errors, though the channel emits no 'close'", async () => {
    const socket = plainStream();
    // Like an ssh2 channel, built with emitClose off.
    const channel = new Duplex({ emitClose: false, read() {}, write: (_chunk, _encoding, callback) => callback() });
    let settled = 0;
    joinStreams(socket.stream, channel, {
      lingerMs: NO_LINGER,
      onSettled: () => {
        settled += 1;
      }
    });

    channel.destroy(new Error("channel failed"));
    await tick();

    expect(socket.stream.destroyed).toBe(true);
    expect(settled).toBe(1);
  });

  it("lets the channel of a cleanly closed socket write out what it holds before destroying it", async () => {
    const socket = plainStream();
    const channel = heldStream();
    joinStreams(socket.stream, channel.stream, { lingerMs: NO_LINGER });

    socket.stream.push("last bytes");
    socket.stream.push(null);
    await tick();
    expect(channel.stream.writableEnded).toBe(true);
    socket.stream.destroy();
    await tick();

    expect(channel.written).toEqual(["last bytes"]);
    expect(channel.stream.destroyed).toBe(false);

    channel.flush();
    await tick();

    expect(channel.stream.destroyed).toBe(true);
  });

  it("destroys at once a channel that had already written everything when its socket closed cleanly", async () => {
    const socket = plainStream();
    const channel = plainStream();
    joinStreams(socket.stream, channel.stream, { lingerMs: NO_LINGER });

    socket.stream.push(null);
    await tick();
    // The channel's 'finish' is behind us: waiting for it would wait for good.
    expect(channel.stream.writableFinished).toBe(true);
    socket.stream.destroy();
    await tick();

    expect(channel.stream.destroyed).toBe(true);
  });

  it("destroys a channel that never writes out what it holds once the channel's bound runs out", async () => {
    const socket = plainStream();
    const channel = heldStream();
    joinStreams(socket.stream, channel.stream, { lingerMs: NO_LINGER, channelQuietMs: 30 });

    socket.stream.push("stuck");
    socket.stream.push(null);
    await tick();
    socket.stream.destroy();
    await tick();
    expect(channel.stream.destroyed).toBe(false);

    await sleep(60);

    expect(channel.stream.destroyed).toBe(true);
  });

  it("keeps a cleanly closed channel's socket reading, without counting, until it closes by itself", async () => {
    const socket = plainStream();
    const channel = plainStream();
    let counted = 0;
    let settled = 0;
    joinStreams(socket.stream, channel.stream, {
      lingerMs: NO_LINGER,
      onSocketData: (bytes) => {
        counted += bytes;
      },
      onSettled: () => {
        settled += 1;
      }
    });
    socket.stream.push("forwarded");
    await tick();
    expect(counted).toBe("forwarded".length);

    channel.stream.push("last reply");
    channel.stream.push(null);
    await tick();
    channel.stream.destroy();
    await tick();

    // Ended through the pipe, still open: the client may not have read it all.
    expect(socket.written).toEqual(["last reply"]);
    expect(socket.stream.writableEnded).toBe(true);
    expect(socket.stream.destroyed).toBe(false);
    // What the client sends now goes nowhere: it is read, so a TCP socket
    // closes without unread input (which would reset the connection), and not counted.
    socket.stream.push("late input");
    await tick();
    expect(socket.stream.readableLength).toBe(0);
    expect(channel.written).toEqual(["forwarded"]);
    expect(counted).toBe("forwarded".length);
    expect(settled).toBe(0);

    // The client hangs up: the socket closes by itself.
    socket.stream.push(null);
    await tick();
    await tick();

    expect(socket.stream.destroyed).toBe(true);
    expect(settled).toBe(1);
  });

  it("keeps a channel that is still writing out what it holds past its bound", async () => {
    const socket = plainStream();
    const channel = heldStream();
    joinStreams(socket.stream, channel.stream, { lingerMs: NO_LINGER, channelQuietMs: 100 });
    for (let i = 0; i < 10; i++) socket.stream.push(`chunk ${i}`);
    socket.stream.push(null);
    await tick();
    socket.stream.destroy();
    await tick();

    // One write completes every 20 ms: 200 ms in all, two bounds, never a
    // whole bound without progress.
    for (let i = 0; i < 10; i++) {
      await sleep(20);
      expect(channel.stream.destroyed).toBe(false);
      channel.flush();
    }
    await tick();

    expect(channel.written).toHaveLength(10);
    expect(channel.stream.destroyed).toBe(true);
  });

  it("holds the channel side to its own bound, not the socket's linger: window comes in steps", async () => {
    const socket = plainStream();
    const channel = heldStream();
    joinStreams(socket.stream, channel.stream, { lingerMs: 40, channelQuietMs: 300 });
    for (let i = 0; i < 4; i++) socket.stream.push(`chunk ${i}`);
    socket.stream.push(null);
    await tick();
    socket.stream.destroy();
    await tick();

    // The server grants window only every 100 ms, each time the destination
    // has taken a step's worth: well past the socket's linger every time.
    for (let i = 0; i < 4; i++) {
      await sleep(100);
      expect(channel.stream.destroyed).toBe(false);
      channel.flush();
    }
    await tick();

    expect(channel.written).toHaveLength(4);
    expect(channel.stream.destroyed).toBe(true);
  });

  it("keeps a socket that is still writing to its client past the linger, then gives up once it stalls", async () => {
    const socket = heldStream();
    const channel = plainStream();
    joinStreams(socket.stream, channel.stream, { lingerMs: 100 });
    for (let i = 0; i < 10; i++) channel.stream.push(`chunk ${i}`);
    channel.stream.push(null);
    await tick();
    channel.stream.destroy();
    await tick();

    for (let i = 0; i < 9; i++) {
      await sleep(20);
      expect(socket.stream.destroyed).toBe(false);
      socket.flush();
    }
    // The last write never completes: the client has stopped reading.
    await sleep(300);

    expect(socket.written).toHaveLength(10);
    expect(socket.stream.destroyed).toBe(true);
  });

  it("finishes with a channel it closed only once the channel closes, or the answer bound runs out", async () => {
    const socket = plainStream();
    // Like an ssh2 channel: emitClose off, so destroy() alone emits no 'close';
    // that comes with the server's own CLOSE.
    const channel = new Duplex({ emitClose: false, read() {}, write: (_chunk, _encoding, callback) => callback() });
    const events: string[] = [];
    joinStreams(socket.stream, channel, {
      lingerMs: NO_LINGER,
      channelQuietMs: NO_LINGER,
      onChannelDone: () => events.push("channel done"),
      onSettled: () => events.push("settled")
    });

    socket.stream.destroy();
    await tick();
    expect(channel.destroyed).toBe(true);
    expect(events).toEqual([]);

    channel.emit("close");
    await tick();

    expect(events).toEqual(["channel done", "settled"]);
  });

  it("gives up waiting for a closed channel's answer once the answer bound runs out", async () => {
    const socket = plainStream();
    const channel = new Duplex({ emitClose: false, read() {}, write: (_chunk, _encoding, callback) => callback() });
    let channelDone = 0;
    joinStreams(socket.stream, channel, {
      lingerMs: NO_LINGER,
      channelQuietMs: 30,
      onChannelDone: () => {
        channelDone += 1;
      }
    });

    socket.stream.destroy();
    await tick();
    expect(channelDone).toBe(0);
    await sleep(60);

    expect(channelDone).toBe(1);
  });

  it("does not count what a channel it closed still sends while it waits for the answer", async () => {
    const socket = plainStream();
    const channel = sshLikeChannel();
    let counted = 0;
    joinStreams(socket.stream, channel, {
      lingerMs: NO_LINGER,
      channelQuietMs: NO_LINGER,
      onChannelData: (bytes) => {
        counted += bytes;
      }
    });
    channel.push("reply");
    await tick();
    expect(counted).toBe("reply".length);

    socket.stream.destroy();
    await tick();
    channel.push("sent before our CLOSE reached the server");
    await tick();

    // Read, so the server's CLOSE can be seen, but going nowhere.
    expect(channel.readableLength).toBe(0);
    expect(counted).toBe("reply".length);
  });

  it("stops reading a closed channel once the answer bound runs out", async () => {
    const socket = plainStream();
    const channel = sshLikeChannel();
    joinStreams(socket.stream, channel, { lingerMs: NO_LINGER, channelQuietMs: 30 });

    socket.stream.destroy();
    await tick();
    expect(channel.readableFlowing).toBe(true);
    await sleep(60);
    channel.push("a server that never answers but keeps sending");
    await tick();

    // Left unread, so the channel grants the server no more window.
    expect(channel.isPaused()).toBe(true);
    expect(channel.readableLength).toBeGreaterThan(0);
  });

  it("clears its timers once both sides are finished with", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const socket = plainStream();
    const channel = sshLikeChannel();
    let settled = 0;
    joinStreams(socket.stream, channel, {
      onSettled: () => {
        settled += 1;
      }
    });

    socket.stream.destroy();
    await tick();
    expect(vi.getTimerCount()).toBe(1);
    channel.emit("close");
    await tick();

    expect(settled).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("finishes with a channel the server closed while its socket still drains to the client", async () => {
    const socket = heldStream();
    const channel = plainStream();
    const events: string[] = [];
    joinStreams(socket.stream, channel.stream, {
      lingerMs: NO_LINGER,
      onChannelDone: () => events.push("channel done"),
      onSettled: () => events.push("settled")
    });

    channel.stream.push("reply");
    channel.stream.push(null);
    await tick();
    channel.stream.destroy();
    await tick();

    expect(events).toEqual(["channel done"]);
    expect(socket.stream.destroyed).toBe(false);
  });

  it("does not tear down a half-closed pair: the other side may keep sending", async () => {
    const socket = plainStream();
    const channel = plainStream();
    joinStreams(socket.stream, channel.stream, { lingerMs: NO_LINGER });

    socket.stream.push(null);
    await tick();
    channel.stream.push("reply after the end");
    await tick();

    expect(socket.stream.destroyed).toBe(false);
    expect(channel.stream.destroyed).toBe(false);
    expect(socket.written).toEqual(["reply after the end"]);
  });

  it("tears both sides down on destroy() and settles once", async () => {
    const socket = plainStream();
    const channel = heldStream();
    let settled = 0;
    const pair = joinStreams(socket.stream, channel.stream, {
      lingerMs: NO_LINGER,
      onSettled: () => {
        settled += 1;
      }
    });

    pair.destroy();
    await tick();

    expect(socket.stream.destroyed).toBe(true);
    expect(channel.stream.destroyed).toBe(true);
    expect(settled).toBe(1);
  });
});
