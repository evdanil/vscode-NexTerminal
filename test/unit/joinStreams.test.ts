import { Duplex } from "node:stream";
import { describe, expect, it } from "vitest";
import { joinStreams } from "../../src/services/tunnel/joinStreams";

/**
 * A stream whose writes complete only when the test says so, like a socket
 * whose client is slow to read: what it accepted is still on its way.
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

describe("joinStreams", () => {
  it("destroys the partner of a stream that closes without a clean end", async () => {
    const a = plainStream();
    const b = plainStream();
    joinStreams(a.stream, b.stream);

    a.stream.destroy();
    await tick();

    expect(b.stream.destroyed).toBe(true);
  });

  it("destroys the partner of a stream that errors, in either direction", async () => {
    const a = plainStream();
    const b = plainStream();
    joinStreams(a.stream, b.stream);

    b.stream.destroy(new Error("ECONNRESET"));
    await tick();

    expect(a.stream.destroyed).toBe(true);
  });

  it("lets the partner of a cleanly closed stream deliver what it holds before destroying it", async () => {
    const closing = plainStream();
    const partner = heldStream();
    joinStreams(closing.stream, partner.stream);

    closing.stream.push("last bytes");
    closing.stream.push(null);
    await tick();
    // The clean end reached the partner through the pipe; now the side closes for good.
    expect(partner.stream.writableEnded).toBe(true);
    closing.stream.destroy();
    await tick();

    expect(partner.written).toEqual(["last bytes"]);
    expect(partner.stream.destroyed).toBe(false);

    partner.flush();
    await tick();

    expect(partner.stream.destroyed).toBe(true);
  });

  it("does not tear down a half-closed pair: the other side may keep sending", async () => {
    const a = plainStream();
    const b = plainStream();
    joinStreams(a.stream, b.stream);

    a.stream.push(null);
    await tick();
    b.stream.push("reply after the end");
    await tick();

    expect(a.stream.destroyed).toBe(false);
    expect(b.stream.destroyed).toBe(false);
    expect(a.written).toEqual(["reply after the end"]);
  });
});
