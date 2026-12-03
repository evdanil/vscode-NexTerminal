import { EventEmitter } from "node:events";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { RemoteDirectoryWatcher } from "../../src/services/sftp/remoteDirectoryWatcher";
import type { SshConnection } from "../../src/services/ssh/contracts";

type MockExecStream = EventEmitter & { destroy: ReturnType<typeof vi.fn> };

function createExecStream(): MockExecStream {
  const stream = new EventEmitter() as MockExecStream;
  stream.destroy = vi.fn();
  return stream;
}

describe("RemoteDirectoryWatcher", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("uses recursive inotify watching and emits nested directory changes", async () => {
    const watchStream = createExecStream();
    const exec = vi.fn(async (command: string) => {
      if (command === "command -v inotifywait") {
        const probeStream = createExecStream();
        setTimeout(() => probeStream.emit("close", 0), 0);
        return probeStream as unknown as Awaited<ReturnType<SshConnection["exec"]>>;
      }
      return watchStream as unknown as Awaited<ReturnType<SshConnection["exec"]>>;
    });

    const watcher = new RemoteDirectoryWatcher({ exec } as unknown as SshConnection, "srv-1");
    const listener = vi.fn();
    watcher.onDidChange(listener);

    const watchPromise = watcher.watch("/home/dev", 1_000);
    await vi.advanceTimersByTimeAsync(0);
    await watchPromise;

    expect(exec).toHaveBeenNthCalledWith(
      2,
      "inotifywait -m -r -q -e modify,create,delete,move --format '%w' '/home/dev'"
    );

    watchStream.emit("data", Buffer.from("/home/dev/subdir/\n"));
    await vi.advanceTimersByTimeAsync(500);

    expect(listener).toHaveBeenCalledWith({
      serverId: "srv-1",
      dirPath: "/home/dev/subdir",
    });
  });

  it("does not restart a stale watch after the target directory changes", async () => {
    const watchStreams = new Map<string, MockExecStream>();
    const exec = vi.fn(async (command: string) => {
      if (command === "command -v inotifywait") {
        const probeStream = createExecStream();
        setTimeout(() => probeStream.emit("close", 0), 0);
        return probeStream as unknown as Awaited<ReturnType<SshConnection["exec"]>>;
      }

      const stream = createExecStream();
      watchStreams.set(command, stream);
      return stream as unknown as Awaited<ReturnType<SshConnection["exec"]>>;
    });

    const watcher = new RemoteDirectoryWatcher({ exec } as unknown as SshConnection, "srv-1");

    const firstWatch = watcher.watch("/old/path", 1_000);
    await vi.advanceTimersByTimeAsync(0);
    await firstWatch;

    const secondWatch = watcher.watch("/new/path", 1_000);
    await vi.advanceTimersByTimeAsync(0);
    await secondWatch;

    const oldCommand = "inotifywait -m -r -q -e modify,create,delete,move --format '%w' '/old/path'";
    watchStreams.get(oldCommand)?.emit("close");

    await vi.advanceTimersByTimeAsync(5_000);

    expect(exec.mock.calls.filter(([command]) => command === oldCommand)).toHaveLength(1);
    expect(exec).toHaveBeenCalledWith(
      "inotifywait -m -r -q -e modify,create,delete,move --format '%w' '/new/path'"
    );
  });

  it("preserves unusual directory names in the watch stream", async () => {
    const watchStream = createExecStream();
    const exec = vi.fn(async (command: string) => {
      if (command === "command -v inotifywait") {
        const probeStream = createExecStream();
        setTimeout(() => probeStream.emit("close", 0), 0);
        return probeStream as unknown as Awaited<ReturnType<SshConnection["exec"]>>;
      }
      return watchStream as unknown as Awaited<ReturnType<SshConnection["exec"]>>;
    });

    const watcher = new RemoteDirectoryWatcher({ exec } as unknown as SshConnection, "srv-1");
    const listener = vi.fn();
    watcher.onDidChange(listener);

    const watchPromise = watcher.watch("/home/dev", 1_000);
    await vi.advanceTimersByTimeAsync(0);
    await watchPromise;

    // Pipe characters and other special chars are preserved in newline-delimited output
    watchStream.emit("data", Buffer.from("/home/dev/weird|name subdir/\n", "utf8"));
    await vi.advanceTimersByTimeAsync(500);

    expect(listener).toHaveBeenCalledWith({
      serverId: "srv-1",
      dirPath: "/home/dev/weird|name subdir",
    });
  });

  describe("UTF-8 directory names split across channel chunks", () => {
    function setupWatcher(): {
      streams: MockExecStream[];
      exec: ReturnType<typeof vi.fn>;
      listener: ReturnType<typeof vi.fn>;
      watcher: RemoteDirectoryWatcher;
    } {
      const streams: MockExecStream[] = [];
      const exec = vi.fn(async (command: string) => {
        if (command === "command -v inotifywait") {
          const probeStream = createExecStream();
          setTimeout(() => probeStream.emit("close", 0), 0);
          return probeStream as unknown as Awaited<ReturnType<SshConnection["exec"]>>;
        }
        const stream = createExecStream();
        streams.push(stream);
        return stream as unknown as Awaited<ReturnType<SshConnection["exec"]>>;
      });
      const watcher = new RemoteDirectoryWatcher({ exec } as unknown as SshConnection, "srv-1");
      const listener = vi.fn();
      watcher.onDidChange(listener);
      return { streams, exec, listener, watcher };
    }

    it("emits the real path when a multibyte character straddles two chunks", async () => {
      const { streams, listener, watcher } = setupWatcher();
      const watchPromise = watcher.watch("/srv", 1_000);
      await vi.advanceTimersByTimeAsync(0);
      await watchPromise;

      const bytes = Buffer.from("/srv/café/\u{1f600}/\n", "utf8");
      const eAcuteSecondByte = bytes.indexOf(0xa9);
      const emojiThirdByte = bytes.indexOf(0xf0) + 2;
      streams[0].emit("data", bytes.subarray(0, eAcuteSecondByte));
      streams[0].emit("data", bytes.subarray(eAcuteSecondByte, emojiThirdByte));
      streams[0].emit("data", bytes.subarray(emojiThirdByte));
      await vi.advanceTimersByTimeAsync(500);

      expect(listener.mock.calls.map(([event]) => event.dirPath)).toEqual(["/srv/café/\u{1f600}"]);
    });

    it("decodes a string chunk behind held bytes, so they cannot leak into the next path", async () => {
      const { streams, listener, watcher } = setupWatcher();
      const watchPromise = watcher.watch("/srv", 1_000);
      await vi.advanceTimersByTimeAsync(0);
      await watchPromise;

      // A lone lead byte, then a string chunk that does not complete it.
      streams[0].emit("data", Buffer.from("/srv/café/\n", "utf8").subarray(0, 9));
      streams[0].emit("data", "/\n");
      streams[0].emit("data", Buffer.from("/srv/next/\n", "utf8"));
      await vi.advanceTimersByTimeAsync(500);

      // The invalid byte stays in the line it arrived in; the next path is clean.
      expect(listener.mock.calls.map(([event]) => event.dirPath)).toEqual(["/srv/caf�", "/srv/next"]);
    });

    it("does not carry a partial character from a closed channel into the restarted one", async () => {
      const { streams, exec, listener, watcher } = setupWatcher();
      const watchPromise = watcher.watch("/srv", 1_000);
      await vi.advanceTimersByTimeAsync(0);
      await watchPromise;

      // The channel dies after the first byte of "é".
      streams[0].emit("data", Buffer.from("/srv/café/\n", "utf8").subarray(0, 9));
      streams[0].emit("close");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(exec).toHaveBeenCalledTimes(3);

      streams[1].emit("data", Buffer.from("/srv/next/\n", "utf8"));
      await vi.advanceTimersByTimeAsync(500);

      expect(listener.mock.calls.map(([event]) => event.dirPath)).toEqual(["/srv/next"]);
    });
  });
});
