import { Duplex } from "node:stream";
import { describe, expect, it } from "vitest";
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

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Long enough that no test here waits it out: a destroy seen in a test is not the linger's. */
const NO_LINGER = 60_000;

describe("joinStreams", () => {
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

  it("destroys a channel that never writes out what it holds once the linger runs out", async () => {
    const socket = plainStream();
    const channel = heldStream();
    joinStreams(socket.stream, channel.stream, { lingerMs: 30 });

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
