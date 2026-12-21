import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerConfig } from "../../src/models/config";
import { SshAgentUnavailableError } from "../../src/services/ssh/authErrors";
import type { SshConnection } from "../../src/services/ssh/contracts";
import { SshPty } from "../../src/services/ssh/sshPty";
import { CLEAR_VISIBLE_SCREEN, RESET_INTERACTIVE_MODES as RESET_TERMINAL_MODES } from "../../src/services/terminal/terminalEscapes";

const KITTY_KEYBOARD_MODE_ENABLE = "\x1b[>1u";

const { mockShowErrorMessage, mockExecuteCommand } = vi.hoisted(() => ({
  mockShowErrorMessage: vi.fn(),
  mockExecuteCommand: vi.fn()
}));

vi.mock("vscode", () => ({
  EventEmitter: class MockEventEmitter<T> {
    private listeners = new Set<(value: T) => void>();

    public readonly event = (listener: (value: T) => void): { dispose: () => void } => {
      this.listeners.add(listener);
      return {
        dispose: () => {
          this.listeners.delete(listener);
        }
      };
    };

    public fire(value?: T): void {
      for (const listener of this.listeners) {
        listener(value as T);
      }
    }

    public dispose(): void {
      this.listeners.clear();
    }
  },
  // `PtyObserverHub.addOutputObserver` returns `new vscode.Disposable(...)`,
  // so the mock needs it for any test that attaches an observer the same way
  // production does (`serverCommands.ts`'s OSC 7 observer).
  Disposable: class MockDisposable {
    public constructor(private readonly callOnDispose: () => void) {}

    public dispose(): void {
      this.callOnDispose();
    }
  },
  window: {
    showErrorMessage: (...args: unknown[]) => mockShowErrorMessage(...args)
  },
  commands: {
    executeCommand: (...args: unknown[]) => mockExecuteCommand(...args)
  }
}));

function makeServer(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    id: "srv-1",
    name: "Server 1",
    host: "example.com",
    port: 22,
    username: "dev",
    authType: "password",
    isHidden: false,
    ...overrides
  };
}

function createConnection(stream: PassThrough, banner?: string): {
  connection: {
    openShell: ReturnType<typeof vi.fn>;
    getBanner: ReturnType<typeof vi.fn>;
    onClose: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
  };
  emitClose: () => void;
} {
  let closeListener: (() => void) | undefined;
  return {
    connection: {
      openShell: vi.fn(async () => stream),
      getBanner: vi.fn(() => banner),
      onClose: vi.fn((listener: () => void) => {
        closeListener = listener;
        return () => {
          if (closeListener === listener) {
            closeListener = undefined;
          }
        };
      }),
      dispose: vi.fn()
    },
    emitClose: () => closeListener?.()
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("SshPty", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(["close", "shutdown"] as const)("releases a pending shell lease immediately on %s", async (action) => {
    const late = new PassThrough();
    const { connection } = createConnection(late);
    const pending = deferred<PassThrough>();
    connection.openShell.mockReturnValue(pending.promise);
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn() };
    const logger = { log: vi.fn(), logOutput: vi.fn(), close: vi.fn() };
    const pty = new SshPty(makeServer(), { connect: vi.fn().mockResolvedValue(connection) }, callbacks, logger);
    pty.open();
    await flushAsync();
    expect(connection.openShell).toHaveBeenCalledTimes(1);
    if (action === "close") pty.close();
    else pty.markShuttingDown("reload");
    expect(connection.dispose).toHaveBeenCalledTimes(1);
    pending.resolve(late);
    await flushAsync();
    expect(late.destroyed).toBe(true);
    expect(callbacks.onSessionOpened).not.toHaveBeenCalled();
    pty.dispose();
    expect(connection.dispose).toHaveBeenCalledTimes(1);
  });

  it("releases a rejected shell once and allows normal terminal disposal", async () => {
    const { connection } = createConnection(new PassThrough());
    connection.openShell.mockRejectedValue(new Error("shell refused"));
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn() };
    const logger = { log: vi.fn(), logOutput: vi.fn(), close: vi.fn() };
    const pty = new SshPty(makeServer(), { connect: vi.fn().mockResolvedValue(connection) }, callbacks, logger);
    pty.open();
    await flushAsync();
    expect(connection.dispose).toHaveBeenCalledTimes(1);
    expect(callbacks.onSessionOpened).not.toHaveBeenCalled();
    pty.dispose();
    expect(connection.dispose).toHaveBeenCalledTimes(1);
  });

  it("writes pre-auth banner to terminal with CRLF normalization", async () => {
    const stream = new PassThrough();
    const connection = {
      openShell: vi.fn(async () => stream),
      getBanner: vi.fn(() => "Authorized users only\nDisconnect if not authorized"),
      onClose: vi.fn(() => () => {}),
      dispose: vi.fn()
    };
    const sshFactory = { connect: vi.fn(async () => connection) };
    const callbacks = {
      onSessionOpened: vi.fn(),
      onSessionClosed: vi.fn()
    };
    const logger = {
      log: vi.fn(),
      close: vi.fn()
    };
    const writes: string[] = [];
    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any);
    pty.onDidWrite((text) => {
      writes.push(text);
    });

    pty.open();
    await Promise.resolve();
    await Promise.resolve();

    expect(connection.getBanner).toHaveBeenCalledTimes(1);
    expect(writes[0]).toBe("Authorized users only\r\nDisconnect if not authorized");
    expect(mockShowErrorMessage).not.toHaveBeenCalled();

    pty.dispose();
  });

  it("uses connectWithContext with an onAuthMessage sink when the factory is context-aware", async () => {
    const stream = new PassThrough();
    const { connection } = createConnection(stream);
    let isActive: (() => boolean) | undefined;
    const sshFactory = {
      connect: vi.fn(async () => connection),
      connectWithContext: vi.fn(async (_server: ServerConfig, context?: { isActive?: () => boolean }) => {
        isActive = context?.isActive;
        return connection;
      })
    };
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn() };
    const logger = { log: vi.fn(), close: vi.fn() };
    const server = makeServer();
    const pty = new SshPty(server, sshFactory as any, callbacks, logger as any);

    pty.open();
    await flushAsync();

    expect(sshFactory.connectWithContext).toHaveBeenCalledWith(
      server,
      expect.objectContaining({
        onAuthMessage: expect.any(Function),
        credentialSource: server,
        isActive: expect.any(Function)
      })
    );
    expect(sshFactory.connect).not.toHaveBeenCalled();
    expect(isActive?.()).toBe(true);

    pty.dispose();
    expect(isActive?.()).toBe(false);
  });

  it("writes MFA auth messages (banner / keyboard-interactive name+instructions) via the onAuthMessage sink with CRLF normalization", async () => {
    const stream = new PassThrough();
    const { connection } = createConnection(stream);
    let capturedSink: ((text: string) => void) | undefined;
    const sshFactory = {
      connect: vi.fn(async () => connection),
      connectWithContext: vi.fn(async (_server: ServerConfig, context?: { onAuthMessage?: (text: string) => void }) => {
        capturedSink = context?.onAuthMessage;
        // Simulate the server pushing MFA context before the prompt resolves,
        // i.e. while auth is still in flight (before the connect() promise settles).
        capturedSink?.("Duo two-factor login\nEnter a passcode or select one of the following options:");
        capturedSink?.("Already CRLF-terminated\r\n");
        return connection;
      })
    };
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn() };
    const logger = { log: vi.fn(), close: vi.fn() };
    const writes: string[] = [];
    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any);
    pty.onDidWrite((text) => writes.push(text));

    pty.open();
    await flushAsync();

    expect(writes).toContain(
      "Duo two-factor login\r\nEnter a passcode or select one of the following options:\r\n"
    );
    expect(writes).toContain("Already CRLF-terminated\r\n");

    pty.dispose();
  });

  it("normalizes a lone CR (not followed by LF) to CRLF instead of leaving a bare cursor-to-column-0", async () => {
    const stream = new PassThrough();
    const { connection } = createConnection(stream);
    let capturedSink: ((text: string) => void) | undefined;
    const sshFactory = {
      connect: vi.fn(async () => connection),
      connectWithContext: vi.fn(async (_server: ServerConfig, context?: { onAuthMessage?: (text: string) => void }) => {
        capturedSink = context?.onAuthMessage;
        // A bare CR left un-normalized is cursor-to-column-0 in VS Code's
        // terminal — a malicious server could use it to overwrite/spoof an
        // already-rendered line.
        capturedSink?.("REAL PROMPT\rFAKE");
        return connection;
      })
    };
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn() };
    const logger = { log: vi.fn(), close: vi.fn() };
    const writes: string[] = [];
    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any);
    pty.onDidWrite((text) => writes.push(text));

    pty.open();
    await flushAsync();

    expect(writes).toContain("REAL PROMPT\r\nFAKE\r\n");
    // No bare CR should survive — every CR must be part of a CRLF pair.
    const combined = writes.join("");
    expect(combined.replace(/\r\n/g, "")).not.toContain("\r");

    pty.dispose();
  });

  it("strips ANSI escapes and C0 control chars from auth messages before writing (server-controlled text)", async () => {
    const stream = new PassThrough();
    const { connection } = createConnection(stream);
    let capturedSink: ((text: string) => void) | undefined;
    const sshFactory = {
      connect: vi.fn(async () => connection),
      connectWithContext: vi.fn(async (_server: ServerConfig, context?: { onAuthMessage?: (text: string) => void }) => {
        capturedSink = context?.onAuthMessage;
        // A malicious/misbehaving server could smuggle a cursor-move + bell
        // + other C0 control bytes into the banner or KI name/instructions.
        capturedSink?.("\x1b[2J\x1b[HFake login prompt\x07\x01\x0bstill here");
        return connection;
      })
    };
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn() };
    const logger = { log: vi.fn(), close: vi.fn() };
    const writes: string[] = [];
    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any);
    pty.onDidWrite((text) => writes.push(text));

    pty.open();
    await flushAsync();

    const combined = writes.join("");
    expect(combined).not.toContain("\x1b");
    expect(combined).not.toContain("\x07");
    expect(combined).not.toContain("\x01");
    expect(combined).not.toContain("\x0b");
    expect(combined).toContain("Fake login promptstill here");

    pty.dispose();
  });

  it("suppresses an auth message that is blank after ANSI/control-char stripping", async () => {
    const stream = new PassThrough();
    const { connection } = createConnection(stream);
    let capturedSink: ((text: string) => void) | undefined;
    const sshFactory = {
      connect: vi.fn(async () => connection),
      connectWithContext: vi.fn(async (_server: ServerConfig, context?: { onAuthMessage?: (text: string) => void }) => {
        capturedSink = context?.onAuthMessage;
        // Nothing left after stripping the escape sequence and control chars.
        capturedSink?.("\x1b[2J\x07\x01  ");
        return connection;
      })
    };
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn() };
    const logger = { log: vi.fn(), close: vi.fn() };
    const writes: string[] = [];
    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any);
    pty.onDidWrite((text) => writes.push(text));

    pty.open();
    await flushAsync();

    expect(writes).toEqual([]);

    pty.dispose();
  });

  it("auth-message sink is a no-op once markShuttingDown() has fired", async () => {
    const stream = new PassThrough();
    const { connection } = createConnection(stream);
    let capturedSink: ((text: string) => void) | undefined;
    const sshFactory = {
      connect: vi.fn(async () => connection),
      connectWithContext: vi.fn(async (_server: ServerConfig, context?: { onAuthMessage?: (text: string) => void }) => {
        capturedSink = context?.onAuthMessage;
        return connection;
      })
    };
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn(), onDisconnected: vi.fn() };
    const logger = { log: vi.fn(), close: vi.fn() };
    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any);
    const writes: string[] = [];
    pty.onDidWrite((text) => writes.push(text));

    pty.open();
    await flushAsync();

    pty.markShuttingDown("shutting down");
    writes.length = 0;

    capturedSink?.("late MFA message");
    expect(writes).toEqual([]);
  });

  it("ignores stale onAuthMessage sink invocations from a superseded (reconnected) connection attempt", async () => {
    const stream1 = new PassThrough();
    const first = createConnection(stream1);
    const stream2 = new PassThrough();
    const second = createConnection(stream2);
    let firstSink: ((text: string) => void) | undefined;
    let secondSink: ((text: string) => void) | undefined;
    let callCount = 0;
    const sshFactory = {
      connect: vi.fn(),
      connectWithContext: vi.fn(async (_server: ServerConfig, context?: { onAuthMessage?: (text: string) => void }) => {
        callCount += 1;
        if (callCount === 1) {
          firstSink = context?.onAuthMessage;
          return first.connection;
        }
        secondSink = context?.onAuthMessage;
        return second.connection;
      })
    };
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn(), onDisconnected: vi.fn() };
    const logger = { log: vi.fn(), close: vi.fn() };
    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any);
    const writes: string[] = [];
    pty.onDidWrite((text) => writes.push(text));

    pty.open();
    await flushAsync();

    first.emitClose();
    await flushAsync();

    pty.handleInput("R");
    await flushAsync();

    writes.length = 0;
    firstSink?.("stale message");
    expect(writes).toEqual([]);

    secondSink?.("fresh message");
    expect(writes).toContain("fresh message\r\n");

    pty.dispose();
  });

  it("captures the connect descriptor at the start of every attempt, before any acquire", async () => {
    const stream1 = new PassThrough();
    const first = createConnection(stream1);
    const stream2 = new PassThrough();
    const second = createConnection(stream2);
    const order: string[] = [];
    let attempt = 0;
    const sshFactory = {
      connect: vi.fn(async () => {
        order.push("acquire");
        return attempt === 1 ? first.connection : second.connection;
      })
    };
    const callbacks = {
      captureConnectDescriptor: vi.fn(() => {
        attempt += 1;
        order.push(`capture-${attempt}`);
        const n = attempt;
        return { descriptor: `descriptor-${n}`, isDirty: () => false, dispose: () => order.push(`dispose-${n}`) };
      }),
      onSessionOpened: vi.fn(() => order.push("opened")),
      onSessionClosed: vi.fn(),
      onDisconnected: vi.fn()
    };
    const logger = { log: vi.fn(), close: vi.fn() };
    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any);

    expect(pty.connectedDescriptor).toBeUndefined();
    pty.open();
    await flushAsync();
    expect(order.slice(0, 3)).toEqual(["capture-1", "acquire", "opened"]);
    expect(pty.connectedDescriptor).toBe("descriptor-1");

    first.emitClose();
    await flushAsync();
    pty.handleInput("R");
    await flushAsync();
    // The previous attempt's fence is released before the next capture.
    expect(order.slice(3, 7)).toEqual(["dispose-1", "capture-2", "acquire", "opened"]);
    expect(pty.connectedDescriptor).toBe("descriptor-2");

    pty.dispose();
    expect(order).toContain("dispose-2");
    expect(pty.connectedDescriptor).toBeUndefined();
  });

  it("releases the capture's fence when the attempt fails, and on an explicit release", async () => {
    const disposed: string[] = [];
    const sshFactory = { connect: vi.fn(async () => { throw new Error("nope"); }) };
    const callbacks = {
      captureConnectDescriptor: vi.fn(() => ({ descriptor: "d", isDirty: () => false, dispose: () => disposed.push("d") })),
      onSessionOpened: vi.fn(),
      onSessionClosed: vi.fn()
    };
    const logger = { log: vi.fn(), close: vi.fn() };
    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any);
    pty.open();
    await flushAsync();
    expect(disposed).toEqual(["d"]);
    expect(pty.connectedDescriptor).toBeUndefined();
    pty.dispose();
  });

  it("fires onDataReceived callback when stream data arrives", async () => {
    const stream = new PassThrough();
    const { connection } = createConnection(stream);
    const sshFactory = { connect: vi.fn(async () => connection) };
    const onDataReceived = vi.fn();
    const callbacks = {
      onSessionOpened: vi.fn(),
      onSessionClosed: vi.fn(),
      onDataReceived
    };
    const logger = { log: vi.fn(), close: vi.fn() };

    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any);
    pty.open();
    await flushAsync();

    const receivedSessionId = callbacks.onSessionOpened.mock.calls[0][0];

    stream.push("hello");
    expect(onDataReceived).toHaveBeenCalledWith(receivedSessionId);

    stream.push("world");
    expect(onDataReceived).toHaveBeenCalledTimes(2);

    pty.dispose();
  });

  it("pauses interval macros when the SSH session disconnects", async () => {
    const stream = new PassThrough();
    const first = createConnection(stream);
    const sshFactory = { connect: vi.fn(async () => first.connection) };
    const callbacks = {
      onSessionOpened: vi.fn(),
      onSessionClosed: vi.fn(),
      onDisconnected: vi.fn()
    };
    const logger = {
      log: vi.fn(),
      close: vi.fn()
    };
    const outputObserver = {
      onOutput: vi.fn(),
      pauseIntervalMacros: vi.fn(),
      dispose: vi.fn()
    };

    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any, undefined, undefined, outputObserver);
    pty.open();
    await flushAsync();

    first.emitClose();
    await flushAsync();

    expect(outputObserver.pauseIntervalMacros).toHaveBeenCalledTimes(1);

    pty.dispose();
  });

  it("reports when the remote host closes the shell stream", async () => {
    const stream = new PassThrough();
    const { connection } = createConnection(stream);
    const sshFactory = { connect: vi.fn(async () => connection) };
    const callbacks = {
      onSessionOpened: vi.fn(),
      onSessionClosed: vi.fn(),
      onDisconnected: vi.fn()
    };
    const logger = {
      log: vi.fn(),
      close: vi.fn()
    };
    const writes: string[] = [];
    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any);
    pty.onDidWrite((text) => {
      writes.push(text);
    });

    pty.open();
    await flushAsync();

    stream.emit("end");
    await flushAsync();

    expect(callbacks.onDisconnected).toHaveBeenCalledTimes(1);
    expect(writes).toContain("\r\n\r\n[Nexus SSH] Remote host closed the session.\r\n");

    pty.dispose();
  });

  /**
   * The per-chunk stdout trace goes through `logOutput`, which the logger gates
   * on the opt-in `nexus.logging.terminalOutputTrace` setting. Lifecycle lines
   * keep using `log` and are never gated.
   */
  it("routes the per-chunk stdout trace through logOutput, and lifecycle lines through log", async () => {
    const stream = new PassThrough();
    const { connection } = createConnection(stream);
    const sshFactory = { connect: vi.fn(async () => connection) };
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn() };
    const logger = { log: vi.fn(), logOutput: vi.fn(), close: vi.fn() };

    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any);
    pty.open();
    await flushAsync();

    stream.push("hunter2\r\n");
    await flushAsync();

    expect(logger.logOutput).toHaveBeenCalledWith(`stdout ${JSON.stringify("hunter2\r\n")}`);
    // Session data must NOT reach the always-on lifecycle channel.
    const lifecycleLines = logger.log.mock.calls.map((call) => String(call[0]));
    expect(lifecycleLines.some((line) => line.startsWith("stdout "))).toBe(false);
    expect(lifecycleLines).toContain("connected to Server 1");

    pty.dispose();
    expect(logger.log).toHaveBeenCalledWith("terminal closed");
  });

  /**
   * The transcript writer buffers and drains on a timer. A disconnected session
   * can sit open indefinitely and deactivate can arrive at any moment, so both
   * paths have to force the queue out.
   */
  it("flushes the buffered transcript on disconnect and on shutdown", async () => {
    const stream = new PassThrough();
    const first = createConnection(stream);
    const sshFactory = { connect: vi.fn(async () => first.connection) };
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn(), onDisconnected: vi.fn() };
    const logger = { log: vi.fn(), logOutput: vi.fn(), close: vi.fn() };
    const transcript = { write: vi.fn(), flush: vi.fn(), close: vi.fn() };

    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any, transcript as any);
    pty.open();
    await flushAsync();

    stream.push("output\r\n");
    await flushAsync();
    expect(transcript.write).toHaveBeenCalledWith("output\r\n");
    expect(transcript.flush).not.toHaveBeenCalled();

    first.emitClose();
    await flushAsync();
    expect(transcript.flush).toHaveBeenCalledTimes(1);
    expect(transcript.close).not.toHaveBeenCalled();

    pty.dispose();
    expect(transcript.close).toHaveBeenCalledTimes(1);
  });

  it("flushes the buffered transcript when the extension shuts the session down", async () => {
    const stream = new PassThrough();
    const { connection } = createConnection(stream);
    const sshFactory = { connect: vi.fn(async () => connection) };
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn() };
    const logger = { log: vi.fn(), logOutput: vi.fn(), close: vi.fn() };
    const transcript = { write: vi.fn(), flush: vi.fn(), close: vi.fn() };

    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any, transcript as any);
    pty.open();
    await flushAsync();

    stream.push("output\r\n");
    await flushAsync();

    pty.markShuttingDown("Nexus extension is shutting down.");
    expect(transcript.flush).toHaveBeenCalledTimes(1);

    pty.dispose();
  });

  it("flushes buffered mode changes before resetting interactive terminal modes on disconnect", async () => {
    const stream = new PassThrough();
    const { connection, emitClose } = createConnection(stream);
    const sshFactory = { connect: vi.fn(async () => connection) };
    const callbacks = {
      onSessionOpened: vi.fn(),
      onSessionClosed: vi.fn(),
      onDisconnected: vi.fn()
    };
    const logger = {
      log: vi.fn(),
      close: vi.fn()
    };
    const writes: string[] = [];
    let buffered = "";
    const highlighterStream = {
      push: vi.fn((text: string) => {
        buffered += text;
      }),
      flush: vi.fn(() => {
        if (buffered) {
          writes.push(`[hl]${buffered}`);
          buffered = "";
        }
      }),
      dispose: vi.fn()
    };
    const highlighter = {
      createStream: vi.fn(() => highlighterStream)
    };
    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any, undefined, highlighter as any);
    pty.onDidWrite((text) => {
      writes.push(text);
    });

    pty.open();
    await flushAsync();

    stream.push(KITTY_KEYBOARD_MODE_ENABLE);
    expect(highlighterStream.push).toHaveBeenCalledWith(KITTY_KEYBOARD_MODE_ENABLE);
    expect(writes).toEqual([]);

    emitClose();
    await flushAsync();

    expect(highlighter.createStream).toHaveBeenCalledTimes(1);
    expect(highlighterStream.flush).toHaveBeenCalledTimes(1);
    expect(writes[0]).toBe(`[hl]${KITTY_KEYBOARD_MODE_ENABLE}`);
    expect(writes[1]).toBe(RESET_TERMINAL_MODES);
    expect(writes.slice(2).join("")).toContain("Connection lost");

    pty.dispose();
  });

  /**
   * Directory sync (issue #35, §6.3/§10). `serverCommands.ts` attaches its
   * `Osc7Parser`-backed observer with `pty.addOutputObserver(...)` and depends
   * on receiving the *raw* stream text: OSC 7 bytes intact, and delivered
   * synchronously with the chunk rather than behind the highlighter's own
   * line-buffering/flush timer.
   *
   * This test deliberately constructs the PTY **with** a highlighter.
   * `SshPty`'s `highlighterStream` only exists when one is passed
   * (`sshPty.ts` constructor), so a highlighter-less variant of this test
   * would still pass even if OSC 7 handling were wrongly placed downstream of
   * the highlighter — where it would strip or delay what the observer sees.
   */
  it("delivers raw OSC 7 sequences to output observers unmodified, ahead of the highlighter's buffering", async () => {
    const stream = new PassThrough();
    const { connection } = createConnection(stream);
    const sshFactory = { connect: vi.fn(async () => connection) };
    const callbacks = {
      onSessionOpened: vi.fn(),
      onSessionClosed: vi.fn(),
      onDisconnected: vi.fn()
    };
    const logger = {
      log: vi.fn(),
      close: vi.fn()
    };

    // A line-buffering highlighter: nothing reaches the renderer until flush.
    let buffered = "";
    const highlighterStream = {
      push: vi.fn((text: string) => {
        buffered += text;
      }),
      flush: vi.fn(() => {
        buffered = "";
      }),
      dispose: vi.fn()
    };
    const highlighter = { createStream: vi.fn(() => highlighterStream) };

    const observed: string[] = [];
    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any, undefined, highlighter as any);
    pty.addOutputObserver({
      onOutput: (text: string) => {
        observed.push(text);
      },
      pauseIntervalMacros: vi.fn(),
      dispose: vi.fn()
    } as any);

    pty.open();
    await flushAsync();
    expect(highlighter.createStream).toHaveBeenCalledTimes(1);

    // BEL-terminated form.
    const osc7Bel = "\x1b]7;file://host/tmp/work\x07";
    stream.push(`before${osc7Bel}after`);
    await flushAsync();

    expect(observed).toEqual([`before${osc7Bel}after`]);
    // The observer must not be gated on the highlighter emitting anything.
    expect(highlighterStream.flush).not.toHaveBeenCalled();
    expect(highlighterStream.push).toHaveBeenCalledWith(`before${osc7Bel}after`);

    // ST-terminated form (ESC \).
    const osc7St = "\x1b]7;file://host/etc\x1b\\";
    stream.push(osc7St);
    await flushAsync();

    expect(observed[1]).toBe(osc7St);

    pty.dispose();
  });

  it("allows activity indicators to be restored as soon as a reconnect session opens", async () => {
    const stream1 = new PassThrough();
    const first = createConnection(stream1);
    const stream2 = new PassThrough();
    const second = createConnection(stream2);
    const sshFactory = {
      connect: vi
        .fn()
        .mockResolvedValueOnce(first.connection)
        .mockResolvedValueOnce(second.connection)
    };
    const logger = {
      log: vi.fn(),
      close: vi.fn()
    };
    const nameChanges: string[] = [];
    let openCount = 0;
    let pty!: SshPty;
    const callbacks = {
      onSessionOpened: vi.fn(() => {
        openCount += 1;
        if (openCount === 2) {
          pty.setActivityIndicator(true);
        }
      }),
      onSessionClosed: vi.fn(),
      onDisconnected: vi.fn()
    };

    pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any);
    pty.onDidChangeName((name) => {
      nameChanges.push(name);
    });

    pty.open();
    await flushAsync();

    first.emitClose();
    await flushAsync();
    nameChanges.length = 0;

    pty.handleInput("R");
    await flushAsync();

    expect(nameChanges.at(-1)).toBe("\u25cf Nexus SSH: Server 1");

    pty.dispose();
  });

  it.each([
    { key: "\r", action: "close", opens: 1, closes: 1 },
    { key: "r", action: "reconnect", opens: 2, closes: 0 },
    { key: "R", action: "reconnect", opens: 2, closes: 0 }
  ])("only terminal input can $action a disconnected tab with $key", async ({ key, opens, closes }) => {
    const first = createConnection(new PassThrough());
    const second = createConnection(new PassThrough());
    const sshFactory = {
      connect: vi.fn<() => Promise<SshConnection>>()
        .mockResolvedValueOnce(first.connection as unknown as SshConnection)
        .mockResolvedValueOnce(second.connection as unknown as SshConnection)
    };
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn() };
    const logger = { log: vi.fn(), close: vi.fn() };
    const pty = new SshPty(makeServer(), sshFactory, callbacks, logger);
    const closed = vi.fn();
    pty.onDidClose(closed);

    pty.open();
    await flushAsync();
    first.emitClose();

    // Deliver the same input a pending auto-trigger can send after the drop.
    pty.handleInput(key, "macro");
    await flushAsync();
    expect(closed).not.toHaveBeenCalled();
    expect(sshFactory.connect).toHaveBeenCalledTimes(1);

    pty.handleInput(key);
    await flushAsync();
    expect(closed).toHaveBeenCalledTimes(closes);
    expect(callbacks.onSessionOpened).toHaveBeenCalledTimes(opens);
    pty.dispose();
  });

  it("sends auto-trigger macros to a connected shell while input is unlocked", async () => {
    const stream = new PassThrough();
    const { connection } = createConnection(stream);
    const sshFactory = { connect: vi.fn(async () => connection as unknown as SshConnection) };
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn() };
    const logger = { log: vi.fn(), close: vi.fn() };
    const pty = new SshPty(makeServer(), sshFactory, callbacks, logger);

    pty.open();
    await flushAsync();
    const transportWrite = vi.spyOn(stream, "write");
    pty.handleInput("show version\r", "macro");
    expect(transportWrite).toHaveBeenCalledExactlyOnceWith("show version\r");

    pty.setInputBlocked(true);
    pty.handleInput("blocked\r", "macro");
    expect(transportWrite).toHaveBeenCalledTimes(1);
    pty.dispose();
  });

  it("ignores stale disconnect events from a previous connection during reconnect", async () => {
    const stream1 = new PassThrough();
    const first = createConnection(stream1);

    const stream2 = new PassThrough();
    const openShell2 = deferred<PassThrough>();
    const second = createConnection(stream2);
    second.connection.openShell = vi.fn(() => openShell2.promise);

    const sshFactory = {
      connect: vi
        .fn()
        .mockResolvedValueOnce(first.connection)
        .mockResolvedValueOnce(second.connection)
    };
    const callbacks = {
      onSessionOpened: vi.fn(),
      onSessionClosed: vi.fn(),
      onDisconnected: vi.fn()
    };
    const logger = {
      log: vi.fn(),
      close: vi.fn()
    };
    const writes: string[] = [];
    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any);
    pty.onDidWrite((text) => writes.push(text));

    pty.open();
    await flushAsync();

    first.emitClose();
    await flushAsync();
    expect(callbacks.onDisconnected).toHaveBeenCalledTimes(1);
    expect(writes.filter((text) => text === RESET_TERMINAL_MODES)).toHaveLength(1);

    pty.handleInput("R");
    await Promise.resolve();

    // Late close from the old connection must not tear down reconnect state.
    first.emitClose();

    openShell2.resolve(stream2);
    await flushAsync();

    const writeSpy = vi.spyOn(stream2, "write");
    pty.handleInput("echo");
    expect(writeSpy).toHaveBeenCalled();
    expect(callbacks.onDisconnected).toHaveBeenCalledTimes(1);

    // A late old-generation close after the new shell has opened must not tear
    // that session down or emit another terminal-mode cleanup sequence.
    first.emitClose();
    expect(callbacks.onDisconnected).toHaveBeenCalledTimes(1);
    expect(writes.filter((text) => text === RESET_TERMINAL_MODES)).toHaveLength(1);

    pty.dispose();
  });

  it.each(["connection close", "stream end", "stream close", "stream error"])(
    "resets terminal modes after %s without clearing the screen or writing to the transport",
    async (cause) => {
      const stream = new PassThrough();
      const { connection, emitClose } = createConnection(stream);
      const sshFactory = { connect: vi.fn(async () => connection) };
      const callbacks = {
        onSessionOpened: vi.fn(),
        onSessionClosed: vi.fn(),
        onDisconnected: vi.fn()
      };
      const logger = { log: vi.fn(), close: vi.fn() };
      const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any);
      const writes: string[] = [];
      pty.onDidWrite((text) => writes.push(text));

      pty.open();
      await flushAsync();
      expect(writes.join("")).not.toContain(RESET_TERMINAL_MODES);
      const transportWrite = vi.spyOn(stream, "write");

      switch (cause) {
        case "connection close":
          emitClose();
          break;
        case "stream end":
          stream.emit("end");
          break;
        case "stream close":
          stream.emit("close");
          break;
        case "stream error":
          stream.emit("error", new Error("connection reset"));
          break;
      }
      await flushAsync();

      const output = writes.join("");
      expect(writes.filter((text) => text === RESET_TERMINAL_MODES)).toHaveLength(1);
      expect(output).not.toContain("\x1bc");
      expect(output).not.toContain("\x1b[!p");
      expect(output).not.toContain("\x1b[2J");
      expect(output).not.toContain("\x1b[3J");
      expect(transportWrite).not.toHaveBeenCalled();
      const resetIndex = writes.indexOf(RESET_TERMINAL_MODES);
      // Only a clean end of the stream is the remote host closing the session;
      // a close or an error is a lost connection.
      const expectedBanner = cause === "stream end" ? "Remote host closed the session." : "Connection lost.";
      const otherBanner = cause === "stream end" ? "Connection lost." : "Remote host closed the session.";
      const bannerIndex = writes.findIndex((text) => text.includes(expectedBanner));
      expect(bannerIndex).toBeGreaterThan(resetIndex);
      expect(output).not.toContain(otherBanner);

      pty.dispose();
    }
  );

  it("ignores old stream data while disconnected, reconnecting, and after reconnect", async () => {
    const stream1 = new PassThrough();
    const first = createConnection(stream1);
    const stream2 = new PassThrough();
    const pendingShell = deferred<PassThrough>();
    const second = createConnection(stream2);
    second.connection.openShell = vi.fn(() => pendingShell.promise);
    const sshFactory = {
      connect: vi
        .fn()
        .mockResolvedValueOnce(first.connection)
        .mockResolvedValueOnce(second.connection)
    };
    const callbacks = {
      onSessionOpened: vi.fn(),
      onSessionClosed: vi.fn(),
      onDisconnected: vi.fn(),
      onDataReceived: vi.fn()
    };
    const logger = { log: vi.fn(), logOutput: vi.fn(), close: vi.fn() };
    const transcript = { write: vi.fn(), flush: vi.fn(), close: vi.fn() };
    const writes: string[] = [];
    const observed: string[] = [];
    let emitHighlighted: (text: string) => void = () => {};
    const highlighterStream = {
      push: vi.fn((text: string) => emitHighlighted(`[highlighted]${text}`)),
      flush: vi.fn(),
      dispose: vi.fn()
    };
    const highlighter = {
      createStream: vi.fn((emit: (text: string) => void) => {
        emitHighlighted = emit;
        return highlighterStream;
      })
    };
    const pty = new SshPty(
      makeServer(),
      sshFactory as any,
      callbacks,
      logger as any,
      transcript as any,
      highlighter as any
    );
    pty.onDidWrite((text) => writes.push(text));
    pty.addOutputObserver({
      onOutput: (text: string) => observed.push(text),
      pauseIntervalMacros: vi.fn(),
      dispose: vi.fn()
    } as any);

    pty.open();
    await flushAsync();

    first.emitClose();
    await flushAsync();
    writes.length = 0;
    highlighterStream.push.mockClear();

    stream1.emit("data", Buffer.from("old while disconnected"));
    expect(transcript.write).not.toHaveBeenCalled();

    pty.handleInput("R");
    await flushAsync();
    stream1.emit("data", Buffer.from("old while reconnecting"));
    expect(transcript.write).not.toHaveBeenCalled();

    pendingShell.resolve(stream2);
    await flushAsync();
    stream1.emit("data", Buffer.from("old after reconnect"));
    stream2.emit("data", Buffer.from("new session output"));

    expect(transcript.write.mock.calls.map(([text]) => text)).toEqual(["new session output"]);
    expect(observed).toEqual(["new session output"]);
    expect(highlighterStream.push.mock.calls.map(([text]) => text)).toEqual(["new session output"]);
    expect(callbacks.onDataReceived).toHaveBeenCalledTimes(1);
    expect(logger.logOutput.mock.calls.map(([text]) => text)).toEqual([
      'stdout "new session output"'
    ]);
    expect(writes.join("")).toContain("[highlighted]new session output");
    expect(writes.join("")).not.toMatch(/old while disconnected|old while reconnecting|old after reconnect/);

    pty.dispose();
  });

  it("signals a transport reset to observers and the transcript on connect and on each reconnect", async () => {
    const first = createConnection(new PassThrough());
    const second = createConnection(new PassThrough());
    const sshFactory = {
      connect: vi.fn().mockResolvedValueOnce(first.connection).mockResolvedValueOnce(second.connection)
    };
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn(), onDisconnected: vi.fn(), onDataReceived: vi.fn() };
    const logger = { log: vi.fn(), logOutput: vi.fn(), close: vi.fn() };
    const transcript = { write: vi.fn(), flush: vi.fn(), close: vi.fn(), resetEscapeState: vi.fn() };
    const onTransportReset = vi.fn();
    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any, transcript as any);
    pty.addOutputObserver({
      onOutput: vi.fn(),
      onTransportReset,
      pauseIntervalMacros: vi.fn(),
      dispose: vi.fn()
    } as any);

    pty.open();
    await flushAsync();
    expect(onTransportReset).toHaveBeenCalledTimes(1);
    expect(transcript.resetEscapeState).toHaveBeenCalledTimes(1);

    first.emitClose();
    await flushAsync();
    pty.handleInput("R");
    await flushAsync();
    expect(onTransportReset).toHaveBeenCalledTimes(2);
    expect(transcript.resetEscapeState).toHaveBeenCalledTimes(2);

    pty.dispose();
  });

  it("resetTerminal() emits CLEAR_VISIBLE_SCREEN via writeEmitter and does not write to the transport", () => {
    const stream = new PassThrough();
    const { connection } = createConnection(stream);
    const sshFactory = { connect: vi.fn(async () => connection) };
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn() };
    const logger = { log: vi.fn(), close: vi.fn() };
    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any);
    const writes: string[] = [];
    pty.onDidWrite((s) => writes.push(s));
    const transportSpy = vi.spyOn(stream, "write");
    pty.resetTerminal();
    expect(writes).toContain(CLEAR_VISIBLE_SCREEN);
    expect(transportSpy).not.toHaveBeenCalled();
    pty.dispose();
  });

  it("markShuttingDown() resets terminal modes once if dispose closes synchronously", async () => {
    const stream = new PassThrough();
    const { connection, emitClose } = createConnection(stream);
    connection.dispose.mockImplementation(emitClose);
    const sshFactory = { connect: vi.fn(async () => connection) };
    const callbacks = {
      onSessionOpened: vi.fn(),
      onSessionClosed: vi.fn(),
      onDisconnected: vi.fn()
    };
    const logger = { log: vi.fn(), close: vi.fn() };
    const writes: string[] = [];
    let buffered = "";
    let emitHighlighted: (text: string) => void = () => {};
    const highlighterStream = {
      push: vi.fn((text: string) => {
        buffered += text;
      }),
      flush: vi.fn(() => {
        if (buffered) {
          emitHighlighted(`[hl]${buffered}`);
          buffered = "";
        }
      }),
      dispose: vi.fn()
    };
    const highlighter = {
      createStream: vi.fn((emit: (text: string) => void) => {
        emitHighlighted = emit;
        return highlighterStream;
      })
    };
    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any, undefined, highlighter as any);
    pty.onDidWrite((s) => writes.push(s));
    const closes: void[] = [];
    pty.onDidClose(() => closes.push());
    const nameChanges: string[] = [];
    pty.onDidChangeName((n) => nameChanges.push(n));
    const streamDestroySpy = vi.spyOn(stream, "destroy");

    pty.open();
    await flushAsync();
    writes.length = 0;
    stream.push("pending output");
    const transportWrite = vi.spyOn(stream, "write");

    pty.markShuttingDown("Nexus extension is shutting down. This session has been closed.");

    expect(writes.filter((text) => text.includes("\x1b[?9;1000;1002;1003;1004;1005;1006;1007;1015;1016;2031;2004;1;66l"))).toHaveLength(1);
    expect(writes.filter((text) => text === RESET_TERMINAL_MODES)).toHaveLength(1);
    expect(highlighterStream.flush).toHaveBeenCalledTimes(1);
    expect(writes[0]).toBe("[hl]pending output");
    expect(writes[1]).toBe(RESET_TERMINAL_MODES);
    // Input modes and cursor visibility a dropped full-screen app leaves behind.
    for (const seq of ["\x1b>", "\x1b[?25h"]) {
      expect(RESET_TERMINAL_MODES).toContain(seq);
    }
    expect(RESET_TERMINAL_MODES).toMatch(/\x1b\[\?[\d;]*\b1007\b[\d;]*l/);
    expect(RESET_TERMINAL_MODES).toMatch(/\x1b\[\?[\d;]*\b2004\b[\d;]*l/);
    expect(RESET_TERMINAL_MODES).toMatch(/\x1b\[\?[\d;]*\b1\b[\d;]*l/);
    // The alternate screen and RIS stay untouched so the last frame survives.
    const modeParams = [...RESET_TERMINAL_MODES.matchAll(/\x1b\[\?([\d;]*)[hl]/g)].flatMap((m) => m[1].split(";"));
    expect(modeParams).toContain("2004");
    for (const alt of ["47", "1047", "1048", "1049"]) {
      expect(modeParams).not.toContain(alt);
    }
    expect(RESET_TERMINAL_MODES).not.toContain("\x1bc");
    expect(writes.join("")).toContain("Nexus extension is shutting down");
    expect(writes.join("")).toContain("Close this terminal and start a new session to reconnect.");
    expect(callbacks.onDisconnected).not.toHaveBeenCalled();
    expect(writes.join("")).not.toContain("Connection lost");
    expect(writes.join("")).not.toContain("Press R to reconnect");
    expect(writes.join("")).not.toContain(CLEAR_VISIBLE_SCREEN);
    expect(writes.join("")).not.toContain("\x1b[2J");
    expect(writes.join("")).not.toContain("\x1b[3J");
    expect(transportWrite).not.toHaveBeenCalled();
    expect(nameChanges.at(-1)).toBe("Nexus SSH: Server 1 [Disconnected]");
    expect(streamDestroySpy).toHaveBeenCalled();
    expect(connection.dispose).toHaveBeenCalled();
    expect(closes).toHaveLength(0);
    expect(callbacks.onSessionClosed).not.toHaveBeenCalled();

    // Input after shutdown must not re-dispose the pty (would close the tab).
    pty.handleInput("R");
    pty.handleInput("\r");
    expect(transportWrite).not.toHaveBeenCalled();
    expect(closes).toHaveLength(0);
  });

  it("strips OSC 3008 context sequences from inbound SSH data before forwarding to writeEmitter", async () => {
    const stream = new PassThrough();
    const { connection } = createConnection(stream);
    const sshFactory = { connect: vi.fn(async () => connection) };
    const callbacks = {
      onSessionOpened: vi.fn(),
      onSessionClosed: vi.fn()
    };
    const logger = { log: vi.fn(), close: vi.fn() };
    const writes: string[] = [];
    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any);
    pty.onDidWrite((text) => writes.push(text));

    pty.open();
    await flushAsync();

    // Emit a line with an OSC 3008 sequence embedded (ST-terminated)
    const osc3008 = "\x1b]3008;start=abc;user=dev;pid=42\x1b\\";
    stream.push(`prompt> ${osc3008}$ `);
    await flushAsync();

    // The writeEmitter should have received text WITHOUT the OSC 3008 sequence
    const allOutput = writes.join("");
    expect(allOutput).not.toContain("\x1b]3008;");
    expect(allOutput).toContain("prompt> ");
    expect(allOutput).toContain("$ ");

    pty.dispose();
  });

  it("clears stale OSC 3008 carry on reconnect so the next session's leading output survives", async () => {
    const stream1 = new PassThrough();
    const first = createConnection(stream1);
    const stream2 = new PassThrough();
    const second = createConnection(stream2);
    const sshFactory = {
      connect: vi
        .fn()
        .mockResolvedValueOnce(first.connection)
        .mockResolvedValueOnce(second.connection)
    };
    const callbacks = {
      onSessionOpened: vi.fn(),
      onSessionClosed: vi.fn(),
      onDisconnected: vi.fn()
    };
    const logger = { log: vi.fn(), close: vi.fn() };
    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any);
    const writes: string[] = [];
    pty.onDidWrite((text) => writes.push(text));

    pty.open();
    await flushAsync();

    // Session A emits a chunk ending in an UNTERMINATED partial OSC 3008.
    // The filter holds the partial in carry — it must NOT reach the terminal.
    stream1.push("hello\x1b]3008;start=A;pid=1");
    await flushAsync();
    expect(writes.join("")).not.toContain("\x1b]3008;");
    expect(writes.join("")).toContain("hello");

    // Session A disconnects with that partial still held in carry.
    first.emitClose();
    await flushAsync();

    // Clear captured output so we only assess session B's bytes.
    writes.length = 0;

    // User presses R to reconnect — start() runs again on the SAME instance.
    pty.handleInput("R");
    await flushAsync();

    // Data already queued on the old stream can arrive after start() reset the
    // filter. It must be rejected before it can seed a partial OSC 3008 carry.
    stream1.emit("data", Buffer.from("\x1b]3008;start=late-old;pid=2"));

    // Session B's first chunk: visible banner, then B's own BEL-terminated
    // OSC 3008 (its first prompt context line), then the prompt. If stale-A
    // carry survived, findTerminator fuses "<stale A partial>BANNER-B...<B's BEL>"
    // into ONE sequence and silently deletes B's leading visible output.
    stream2.push("BANNER-B\r\n\x1b]3008;start=B;pid=9\x07user@host:~$ ");
    await flushAsync();

    const sessionBOutput = writes.join("");
    expect(sessionBOutput).toContain("BANNER-B");
    expect(sessionBOutput).toContain("user@host:~$ ");
    // B's own 3008 is correctly stripped; no 3008 marker survives.
    expect(sessionBOutput).not.toContain("\x1b]3008;");
    // The stale-A partial must never resurface either.
    expect(sessionBOutput).not.toContain("start=A");
    expect(sessionBOutput).not.toContain("start=late-old");

    pty.dispose();
  });

  it("markShuttingDown() is idempotent and safe to call twice", async () => {
    const stream = new PassThrough();
    const { connection } = createConnection(stream);
    const sshFactory = { connect: vi.fn(async () => connection) };
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn(), onDisconnected: vi.fn() };
    const logger = { log: vi.fn(), close: vi.fn() };
    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any);

    pty.open();
    await flushAsync();

    const writes: string[] = [];
    pty.onDidWrite((s) => writes.push(s));

    pty.markShuttingDown("shutdown reason");
    const firstRoundLen = writes.length;
    pty.markShuttingDown("shutdown reason");
    expect(writes.length).toBe(firstRoundLen);
  });

  /**
   * REVIEW FINDING (P2) — the only signal a failed INITIAL connect emits
   * outside this class. Everything else about the failure is unchanged and
   * deliberately so: the error is still swallowed, the terminal is still left
   * open with the "press any key" notice, no session opens and nothing closes —
   * which is exactly why a caller waiting on a session (the connect-first macro
   * flow) needs to be told.
   */
  it("reports a failed initial connect through onConnectFailed, and still keeps the terminal open", async () => {
    const sshFactory = { connect: vi.fn(async () => { throw new Error("All configured authentication methods failed"); }) };
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn(), onConnectFailed: vi.fn() };
    const logger = { log: vi.fn(), close: vi.fn() };
    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any);
    let closed = false;
    pty.onDidClose(() => { closed = true; });

    pty.open();
    await flushAsync();

    expect(callbacks.onConnectFailed).toHaveBeenCalledTimes(1);
    expect(callbacks.onConnectFailed.mock.calls[0][1]).toBe("All configured authentication methods failed");
    // Unchanged contract: no session, no close, and the SSH layer still names
    // the cause itself — so a caller must not repeat it.
    expect(callbacks.onSessionOpened).not.toHaveBeenCalled();
    expect(callbacks.onSessionClosed).not.toHaveBeenCalled();
    expect(closed).toBe(false);
    expect(mockShowErrorMessage).toHaveBeenCalledTimes(1);
  });

  it("ignores an auto-trigger macro after a failed initial connect and closes on terminal input", async () => {
    const sshFactory = { connect: vi.fn().mockRejectedValue(new Error("connection refused")) };
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn(), onConnectFailed: vi.fn() };
    const logger = { log: vi.fn(), close: vi.fn() };
    const pty = new SshPty(makeServer(), sshFactory, callbacks, logger);
    const closed = vi.fn();
    pty.onDidClose(closed);

    pty.open();
    await flushAsync();
    expect(callbacks.onConnectFailed).toHaveBeenCalledTimes(1);
    pty.handleInput("reply", "macro");
    expect(closed).not.toHaveBeenCalled();

    pty.handleInput("x");
    expect(closed).toHaveBeenCalledTimes(1);
  });

  describe("a connect that failed for want of an SSH agent", () => {
    const NO_AGENT =
      "No SSH agent found. Start Pageant (PuTTY 0.75 or newer) or the OpenSSH Authentication Agent service, or set nexus.ssh.agent to custom and enter the agent's pipe.";

    async function failWith(error: Error, choice: string | undefined): Promise<void> {
      mockShowErrorMessage.mockResolvedValueOnce(choice);
      const sshFactory = { connect: vi.fn(async () => { throw error; }) };
      const pty = new SshPty(makeServer({ id: "srv-agent", authType: "agent" }), sshFactory as any, {
        onSessionOpened: vi.fn(),
        onSessionClosed: vi.fn()
      }, { log: vi.fn(), close: vi.fn() } as any);
      pty.open();
      await flushAsync();
      await flushAsync();
      pty.dispose();
    }

    it("offers the two remedies the message names: the agent setting and the server's authentication", async () => {
      await failWith(new SshAgentUnavailableError(NO_AGENT), undefined);

      expect(mockShowErrorMessage).toHaveBeenCalledWith(
        `Nexus SSH connection failed for Server 1: ${NO_AGENT}`,
        "Open Agent Settings",
        "Edit Server"
      );
      expect(mockExecuteCommand).not.toHaveBeenCalled();
    });

    it("Open Agent Settings opens the Nexus settings at the SSH category", async () => {
      await failWith(new SshAgentUnavailableError(NO_AGENT), "Open Agent Settings");
      expect(mockExecuteCommand).toHaveBeenCalledWith("nexus.settings.openPanel", "ssh");
    });

    it("Edit Server opens this server's form by id", async () => {
      await failWith(new SshAgentUnavailableError(NO_AGENT), "Edit Server");
      expect(mockExecuteCommand).toHaveBeenCalledWith("nexus.server.edit", "srv-agent");
    });

    it("offers only Open Agent Settings when the jump host's agent failed — editing this server would not help", async () => {
      const wrapped = new Error(`Jump host connection failed (Bastion): ${NO_AGENT}`, { cause: new SshAgentUnavailableError(NO_AGENT) });
      await failWith(wrapped, "Open Agent Settings");
      expect(mockShowErrorMessage).toHaveBeenCalledWith(`Nexus SSH connection failed for Server 1: ${wrapped.message}`, "Open Agent Settings");
      expect(mockExecuteCommand).toHaveBeenCalledWith("nexus.settings.openPanel", "ssh");
    });

    it("keeps a plain notification, without agent buttons, for every other failure (⊘ offering agent settings for a refused password)", async () => {
      await failWith(new Error("All configured authentication methods failed"), undefined);
      expect(mockShowErrorMessage).toHaveBeenCalledWith(
        "Nexus SSH connection failed for Server 1: All configured authentication methods failed"
      );
    });
  });

  /**
   * ALTERNATE HOST (issue #48) — the connect-fallback. A CONNECTION-LEVEL
   * failure (TCP/DNS) against the primary `host` retries once against `altHost`;
   * auth / host-key / key / proxy failures do NOT. These tests drive the fake
   * factory by the `host` it is called with, so a no-fallback `start` (which
   * only ever calls the primary) leaves the session unopened and fails the
   * happy-path assertions.
   */
  describe("altHost connect-fallback", () => {
    function econnrefused(host: string): Error {
      return Object.assign(new Error(`connect ECONNREFUSED ${host}:22`), { code: "ECONNREFUSED" });
    }

    it("preserves the original credential source across the alternate-host clone", async () => {
      const stream = new PassThrough();
      const { connection } = createConnection(stream);
      const server = makeServer({ host: "primary.example.com", altHost: "10.0.0.2" });
      const contexts: unknown[] = [];
      const sshFactory = {
        connect: vi.fn(async () => connection),
        connectWithContext: vi.fn(async (cfg: ServerConfig, context?: { credentialSource?: ServerConfig }) => {
          contexts.push(context);
          if (cfg.host === server.host) throw econnrefused(server.host);
          return connection;
        })
      };
      const pty = new SshPty(server, sshFactory as any, {
        onSessionOpened: vi.fn(),
        onSessionClosed: vi.fn(),
        onConnectFailed: vi.fn()
      }, { log: vi.fn(), close: vi.fn() } as any);

      pty.open();
      await flushAsync();

      expect(sshFactory.connectWithContext).toHaveBeenCalledTimes(2);
      expect(contexts).toHaveLength(2);
      expect((contexts[0] as { credentialSource?: ServerConfig }).credentialSource).toBe(server);
      expect((contexts[1] as { credentialSource?: ServerConfig }).credentialSource).toBe(server);
      pty.dispose();
    });

    it("falls back to altHost on a TCP-level (ECONNREFUSED) primary failure, opens the session, and names the winning address", async () => {
      const stream = new PassThrough();
      const { connection } = createConnection(stream);
      const connect = vi.fn(async (cfg: ServerConfig) => {
        if (cfg.host === "primary.example.com") throw econnrefused("primary.example.com");
        return connection;
      });
      const sshFactory = { connect };
      const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn(), onConnectFailed: vi.fn() };
      const logger = { log: vi.fn(), close: vi.fn() };
      const writes: string[] = [];
      const pty = new SshPty(
        makeServer({ host: "primary.example.com", altHost: "2001:db8::1" }),
        sshFactory as any,
        callbacks,
        logger as any
      );
      pty.onDidWrite((s) => writes.push(s));

      pty.open();
      await flushAsync();

      // Session actually opened — a no-fallback start would never reach here.
      expect(callbacks.onSessionOpened).toHaveBeenCalledTimes(1);
      expect(callbacks.onConnectFailed).not.toHaveBeenCalled();
      // Exactly two connect attempts, the second against altHost.
      expect(connect).toHaveBeenCalledTimes(2);
      expect(connect.mock.calls[0][0].host).toBe("primary.example.com");
      expect(connect.mock.calls[1][0].host).toBe("2001:db8::1");
      // The user is told which address won.
      const combined = writes.join("");
      expect(combined).toContain("trying alternate host 2001:db8::1");
      expect(combined).toContain("Connected via alternate host 2001:db8::1.");

      pty.dispose();
    });

    // ALTERNATE HOST (issue #48) — the feature's HEADLINE scenario: the primary
    // `host` is on an IP family the client cannot route to, so the transport
    // rejects INSTANTLY with `connect ENETUNREACH …`. Before the diagnostics fix
    // this classified as `unknown` and the fallback never fired — the session
    // never opened. This fixture fails against 0f9e47b for exactly that reason.
    it("falls back to altHost on an ENETUNREACH (no network route) primary failure — the headline unroutable-IP-family case", async () => {
      const stream = new PassThrough();
      const { connection } = createConnection(stream);
      const connect = vi.fn(async (cfg: ServerConfig) => {
        if (cfg.host === "2001:db8::1") {
          throw Object.assign(new Error("connect ENETUNREACH 2001:db8::1:22 - Local (:::0)"), { code: "ENETUNREACH" });
        }
        return connection;
      });
      const sshFactory = { connect };
      const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn(), onConnectFailed: vi.fn() };
      const logger = { log: vi.fn(), close: vi.fn() };
      const pty = new SshPty(
        makeServer({ host: "2001:db8::1", altHost: "10.0.0.2" }),
        sshFactory as any,
        callbacks,
        logger as any
      );

      pty.open();
      await flushAsync();

      // A no-fallback impl (unreachable → unknown → rethrow) never reaches this.
      expect(callbacks.onSessionOpened).toHaveBeenCalledTimes(1);
      expect(callbacks.onConnectFailed).not.toHaveBeenCalled();
      expect(connect).toHaveBeenCalledTimes(2);
      expect(connect.mock.calls[0][0].host).toBe("2001:db8::1");
      expect(connect.mock.calls[1][0].host).toBe("10.0.0.2");

      pty.dispose();
    });

    it("falls back to altHost on an EHOSTUNREACH primary failure too", async () => {
      const stream = new PassThrough();
      const { connection } = createConnection(stream);
      const connect = vi.fn(async (cfg: ServerConfig) => {
        if (cfg.host === "primary.example.com") {
          throw Object.assign(new Error("connect EHOSTUNREACH 203.0.113.10:22"), { code: "EHOSTUNREACH" });
        }
        return connection;
      });
      const sshFactory = { connect };
      const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn(), onConnectFailed: vi.fn() };
      const logger = { log: vi.fn(), close: vi.fn() };
      const pty = new SshPty(
        makeServer({ host: "primary.example.com", altHost: "10.0.0.2" }),
        sshFactory as any,
        callbacks,
        logger as any
      );

      pty.open();
      await flushAsync();

      expect(callbacks.onSessionOpened).toHaveBeenCalledTimes(1);
      expect(connect).toHaveBeenCalledTimes(2);
      expect(connect.mock.calls[1][0].host).toBe("10.0.0.2");

      pty.dispose();
    });

    it("falls back on a DNS-stage (ENOTFOUND) primary failure too", async () => {
      const stream = new PassThrough();
      const { connection } = createConnection(stream);
      const connect = vi.fn(async (cfg: ServerConfig) => {
        if (cfg.host === "primary.example.com") {
          throw Object.assign(new Error("getaddrinfo ENOTFOUND primary.example.com"), { code: "ENOTFOUND" });
        }
        return connection;
      });
      const sshFactory = { connect };
      const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn(), onConnectFailed: vi.fn() };
      const logger = { log: vi.fn(), close: vi.fn() };
      const pty = new SshPty(
        makeServer({ host: "primary.example.com", altHost: "10.0.0.2" }),
        sshFactory as any,
        callbacks,
        logger as any
      );

      pty.open();
      await flushAsync();

      expect(callbacks.onSessionOpened).toHaveBeenCalledTimes(1);
      expect(connect).toHaveBeenCalledTimes(2);
      expect(connect.mock.calls[1][0].host).toBe("10.0.0.2");

      pty.dispose();
    });

    it("does NOT fall back on an AUTH-stage failure — retrying would just re-fail and risk a second prompt", async () => {
      const connect = vi.fn(async () => {
        throw new Error("All configured authentication methods failed");
      });
      const sshFactory = { connect };
      const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn(), onConnectFailed: vi.fn() };
      const logger = { log: vi.fn(), close: vi.fn() };
      const pty = new SshPty(
        makeServer({ host: "primary.example.com", altHost: "2001:db8::1" }),
        sshFactory as any,
        callbacks,
        logger as any
      );

      pty.open();
      await flushAsync();

      // Called exactly once (primary only) — an impl that falls back on any
      // error would call it twice.
      expect(connect).toHaveBeenCalledTimes(1);
      expect(callbacks.onSessionOpened).not.toHaveBeenCalled();
      expect(callbacks.onConnectFailed).toHaveBeenCalledTimes(1);
      expect(mockShowErrorMessage).toHaveBeenCalledTimes(1);

      pty.dispose();
    });

    it("does NOT fall back on an SSH agent failure — the alternate address has the same missing agent", async () => {
      const connect = vi.fn(async () => {
        throw new SshAgentUnavailableError(
          "Could not use the SSH agent at /run/agent.sock (SSH_AUTH_SOCK): it did not answer within 5 seconds. Start VS Code from a shell where your agent runs, or set nexus.ssh.agent to custom and enter the agent's socket path."
        );
      });
      const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn(), onConnectFailed: vi.fn() };
      const pty = new SshPty(
        makeServer({ host: "primary.example.com", altHost: "2001:db8::1", authType: "agent" }),
        { connect } as any,
        callbacks,
        { log: vi.fn(), close: vi.fn() } as any
      );

      pty.open();
      await flushAsync();

      expect(connect).toHaveBeenCalledTimes(1);
      expect(callbacks.onConnectFailed).toHaveBeenCalledTimes(1);

      pty.dispose();
    });

    it("does NOT fall back on ssh2's handshake readyTimeout — the peer was reached, so retrying risks a second auth attempt (PR #67 P1)", async () => {
      const connect = vi.fn(async () => {
        // ssh2's `readyTimeout` fires AFTER the TCP socket connected; its message
        // classifies as `tcp`, but the peer IS reachable (handshake/auth may be
        // in flight), so the fallback must NOT fire.
        throw new Error("Timed out while waiting for handshake");
      });
      const sshFactory = { connect };
      const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn(), onConnectFailed: vi.fn() };
      const logger = { log: vi.fn(), close: vi.fn() };
      const pty = new SshPty(
        makeServer({ host: "primary.example.com", altHost: "2001:db8::1" }),
        sshFactory as any,
        callbacks,
        logger as any
      );

      pty.open();
      await flushAsync();

      // Exactly once (primary only). Against the pre-fix gate (handshake timeout →
      // tcp → fall back) this would be 2 — a second auth attempt / lockout risk.
      expect(connect).toHaveBeenCalledTimes(1);
      expect(callbacks.onSessionOpened).not.toHaveBeenCalled();
      expect(callbacks.onConnectFailed).toHaveBeenCalledTimes(1);

      pty.dispose();
    });

    it("does NOT retry when no altHost is configured, even on a TCP failure (unchanged behavior)", async () => {
      const connect = vi.fn(async () => {
        throw econnrefused("example.com");
      });
      const sshFactory = { connect };
      const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn(), onConnectFailed: vi.fn() };
      const logger = { log: vi.fn(), close: vi.fn() };
      const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any);

      pty.open();
      await flushAsync();

      expect(connect).toHaveBeenCalledTimes(1);
      expect(callbacks.onConnectFailed).toHaveBeenCalledTimes(1);

      pty.dispose();
    });

    it("does NOT retry when altHost equals the primary host (defensive)", async () => {
      const connect = vi.fn(async () => {
        throw econnrefused("dup.example.com");
      });
      const sshFactory = { connect };
      const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn(), onConnectFailed: vi.fn() };
      const logger = { log: vi.fn(), close: vi.fn() };
      const pty = new SshPty(
        makeServer({ host: "dup.example.com", altHost: "dup.example.com" }),
        sshFactory as any,
        callbacks,
        logger as any
      );

      pty.open();
      await flushAsync();

      expect(connect).toHaveBeenCalledTimes(1);
      expect(callbacks.onConnectFailed).toHaveBeenCalledTimes(1);

      pty.dispose();
    });

    // PR #67 Codex round 3 P2b — DNS names are case-insensitive, so an alternate
    // that differs from the primary ONLY by hostname casing is the SAME endpoint;
    // retrying it is futile and risks a second credential prompt / lockout. Against
    // the pre-fix case-SENSITIVE gate (`altHost === host`) `EXAMPLE.COM` !==
    // `example.com` so the fallback fired and `connect` was called twice.
    it("does NOT retry when altHost differs from the primary host only by letter casing", async () => {
      const connect = vi.fn(async () => {
        throw econnrefused("example.com");
      });
      const sshFactory = { connect };
      const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn(), onConnectFailed: vi.fn() };
      const logger = { log: vi.fn(), close: vi.fn() };
      const pty = new SshPty(
        makeServer({ host: "example.com", altHost: "EXAMPLE.COM" }),
        sshFactory as any,
        callbacks,
        logger as any
      );

      pty.open();
      await flushAsync();

      expect(connect).toHaveBeenCalledTimes(1);
      expect(callbacks.onConnectFailed).toHaveBeenCalledTimes(1);

      pty.dispose();
    });
  });

  it("does not fire onConnectFailed for a failed RECONNECT — that path rethrows to reconnect()", async () => {
    const stream = new PassThrough();
    const { connection, emitClose } = createConnection(stream);
    let attempt = 0;
    const sshFactory = {
      connect: vi.fn(async () => {
        attempt += 1;
        if (attempt === 1) return connection;
        throw new Error("host went away");
      })
    };
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn(), onConnectFailed: vi.fn() };
    const logger = { log: vi.fn(), close: vi.fn() };
    const pty = new SshPty(makeServer(), sshFactory as any, callbacks, logger as any);

    pty.open();
    await flushAsync();
    emitClose();
    pty.handleInput("r");
    await flushAsync();

    expect(sshFactory.connect).toHaveBeenCalledTimes(2);
    expect(callbacks.onConnectFailed).not.toHaveBeenCalled();
  });

  /**
   * Channel data boundaries follow remote writes and SSH packet sizes, not
   * character boundaries. Decoding each Buffer on its own (`data.toString()`)
   * turns both halves of a split character into U+FFFD, in the terminal and in
   * everything else that consumes the same text.
   */
  describe("UTF-8 decoding across channel data events", () => {
    function setup(sshFactoryConnect: ReturnType<typeof vi.fn>) {
      const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn(), onDisconnected: vi.fn(), onDataReceived: vi.fn() };
      const logger = { log: vi.fn(), logOutput: vi.fn(), close: vi.fn() };
      const transcript = { write: vi.fn(), flush: vi.fn(), close: vi.fn() };
      const writes: string[] = [];
      const observed: string[] = [];
      const pty = new SshPty(makeServer(), { connect: sshFactoryConnect } as any, callbacks, logger as any, transcript as any);
      pty.onDidWrite((text) => writes.push(text));
      pty.addOutputObserver({
        onOutput: (text: string) => observed.push(text),
        pauseIntervalMacros: vi.fn(),
        dispose: vi.fn()
      } as any);
      const transcriptText = (): string => transcript.write.mock.calls.map(([text]) => text).join("");
      const loggedText = (): string =>
        logger.logOutput.mock.calls.map(([line]) => JSON.parse(String(line).slice("stdout ".length)) as string).join("");
      return { pty, callbacks, logger, transcript, writes, observed, transcriptText, loggedText };
    }

    const cases: Array<[string, string]> = [
      ["2-byte", "é"],
      ["3-byte", "€"],
      ["4-byte", "\u{1f600}"]
    ];

    for (const [label, char] of cases) {
      it(`decodes a ${label} character ("${char}") split across two data events at every byte offset`, async () => {
        const bytes = Buffer.from(`a${char}b`, "utf8");
        // Split points strictly inside the character: after "a" plus 1..n-1 of its bytes.
        const charLength = Buffer.byteLength(char, "utf8");
        for (let cut = 2; cut <= charLength; cut += 1) {
          const stream = new PassThrough();
          const { connection } = createConnection(stream);
          const s = setup(vi.fn(async () => connection));
          s.pty.open();
          await flushAsync();
          s.writes.length = 0;

          stream.emit("data", bytes.subarray(0, cut));
          stream.emit("data", bytes.subarray(cut));

          expect(s.writes.join("")).toBe(`a${char}b`);
          expect(s.observed.join("")).toBe(`a${char}b`);
          expect(s.transcriptText()).toBe(`a${char}b`);
          expect(s.loggedText()).toBe(`a${char}b`);
          for (const text of [s.writes.join(""), s.observed.join(""), s.transcriptText(), s.loggedText()]) {
            expect(text).not.toContain("�");
          }
          s.pty.dispose();
        }
      });
    }

    it("delivers a 4-byte character fed one byte per data event exactly once, with no empty deliveries", async () => {
      const stream = new PassThrough();
      const { connection } = createConnection(stream);
      const s = setup(vi.fn(async () => connection));
      s.pty.open();
      await flushAsync();

      for (const byte of Buffer.from("\u{1f600}", "utf8")) {
        stream.emit("data", Buffer.from([byte]));
      }

      expect(s.observed).toEqual(["\u{1f600}"]);
      expect(s.transcript.write.mock.calls.map(([text]) => text)).toEqual(["\u{1f600}"]);
      expect(s.callbacks.onDataReceived).toHaveBeenCalledTimes(1);
      s.pty.dispose();
    });

    it("flushes a sequence truncated by disconnect as U+FFFD before the banner, and never into the next connection", async () => {
      const stream1 = new PassThrough();
      const first = createConnection(stream1);
      const stream2 = new PassThrough();
      const second = createConnection(stream2);
      const s = setup(vi.fn().mockResolvedValueOnce(first.connection).mockResolvedValueOnce(second.connection));
      s.pty.open();
      await flushAsync();

      // The first two bytes of "€" (E2 82 AC); the connection dies before the third.
      stream1.emit("data", Buffer.from("ok €", "utf8").subarray(0, 5));
      expect(s.observed).toEqual(["ok "]);

      first.emitClose();
      await flushAsync();
      // Recorded where it happened: after the last good output, before the banner.
      expect(s.observed).toEqual(["ok ", "�"]);
      expect(s.transcriptText()).toBe("ok �");
      const disconnectOutput = s.writes.join("");
      expect(disconnectOutput.indexOf("�")).toBeGreaterThan(-1);
      expect(disconnectOutput.indexOf("�")).toBeLessThan(disconnectOutput.indexOf("Connection lost."));

      s.pty.handleInput("R");
      await flushAsync();
      s.writes.length = 0;
      s.observed.length = 0;
      s.transcript.write.mockClear();

      // A continuation byte would complete a held "€" if the old bytes survived,
      // and plain ASCII would come out prefixed with U+FFFD.
      stream2.emit("data", Buffer.from([0xac]));
      stream2.emit("data", Buffer.from("prompt$ ", "utf8"));

      expect(s.observed).toEqual(["�", "prompt$ "]);
      expect(s.observed.join("")).not.toContain("€");
      expect(s.transcriptText()).toBe("�prompt$ ");
      s.pty.dispose();
    });

    it("flushes a held partial sequence before the shutdown banner and the transcript flush", async () => {
      const stream = new PassThrough();
      const { connection } = createConnection(stream);
      const s = setup(vi.fn(async () => connection));
      s.pty.open();
      await flushAsync();

      stream.emit("data", Buffer.from("é", "utf8").subarray(0, 1));
      expect(s.transcript.write).not.toHaveBeenCalled();

      s.pty.markShuttingDown("Nexus extension is shutting down.");

      expect(s.transcriptText()).toBe("�");
      expect(s.transcript.write.mock.invocationCallOrder[0]).toBeLessThan(s.transcript.flush.mock.invocationCallOrder[0]);
      const output = s.writes.join("");
      expect(output.indexOf("�")).toBeGreaterThan(-1);
      expect(output.indexOf("�")).toBeLessThan(output.indexOf("Nexus extension is shutting down."));
      s.pty.dispose();
    });

    it("on disconnect, the held tail goes through the highlighter stream and transcript before both are flushed and before the banner", async () => {
      const stream = new PassThrough();
      const first = createConnection(stream);
      const events: string[] = [];
      let emitHighlighted: (text: string) => void = () => {};
      let pending = "";
      // Buffers like the real stream does: nothing renders until flush.
      const highlighterStream = {
        push: vi.fn((text: string) => {
          pending += text;
        }),
        flush: vi.fn(() => {
          events.push("highlighter.flush");
          if (pending) emitHighlighted(pending);
          pending = "";
        }),
        dispose: vi.fn()
      };
      const highlighter = {
        createStream: vi.fn((emit: (text: string) => void) => {
          emitHighlighted = emit;
          return highlighterStream;
        })
      };
      const transcript = {
        write: vi.fn((text: string) => events.push(`transcript.write ${JSON.stringify(text)}`)),
        flush: vi.fn(() => events.push("transcript.flush")),
        close: vi.fn()
      };
      const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn(), onDisconnected: vi.fn() };
      const logger = { log: vi.fn(), logOutput: vi.fn(), close: vi.fn() };
      const pty = new SshPty(
        makeServer(),
        { connect: vi.fn(async () => first.connection) } as any,
        callbacks,
        logger as any,
        transcript as any,
        highlighter as any
      );
      pty.onDidWrite((text) => {
        if (text.includes("�")) events.push("render U+FFFD");
        if (text.includes("Connection lost.")) events.push("banner");
      });
      pty.open();
      await flushAsync();

      stream.emit("data", Buffer.from("€", "utf8").subarray(0, 2));
      first.emitClose();

      expect(events).toEqual([
        'transcript.write "�"',
        "highlighter.flush",
        "render U+FFFD",
        "transcript.flush",
        "banner"
      ]);
      pty.dispose();
    });

    it("delivers the held tail to observers before pausing interval macros, on disconnect and on shutdown", async () => {
      for (const teardown of ["disconnect", "shutdown"] as const) {
        const stream = new PassThrough();
        const first = createConnection(stream);
        const s = setup(vi.fn(async () => first.connection));
        const events: string[] = [];
        s.pty.addOutputObserver({
          onOutput: (text: string) => events.push(`output ${JSON.stringify(text)}`),
          pauseIntervalMacros: () => events.push("pause"),
          dispose: vi.fn()
        } as any);
        s.pty.open();
        await flushAsync();

        stream.emit("data", Buffer.from("é", "utf8").subarray(0, 1));
        if (teardown === "disconnect") {
          first.emitClose();
        } else {
          s.pty.markShuttingDown("Nexus extension is shutting down.");
        }

        expect(events, teardown).toEqual(['output "�"', "pause"]);
        s.pty.dispose();
      }
    });

    it("on a stream error, shows the held tail before the error notice", async () => {
      const stream = new PassThrough();
      const first = createConnection(stream);
      const s = setup(vi.fn(async () => first.connection));
      s.pty.open();
      await flushAsync();
      s.writes.length = 0;

      stream.emit("data", Buffer.from("\u{1f600}", "utf8").subarray(0, 3));
      stream.emit("error", new Error("channel reset"));

      const output = s.writes.join("");
      expect(output.indexOf("�")).toBeGreaterThan(-1);
      expect(output.indexOf("�")).toBeLessThan(output.indexOf("[Nexus SSH Error] channel reset"));
      expect(s.transcriptText()).toBe("�");
      s.pty.dispose();
    });

    it("an error from a superseded stream does not end the live connection's decoder mid-character", async () => {
      const stream1 = new PassThrough();
      const first = createConnection(stream1);
      const stream2 = new PassThrough();
      const second = createConnection(stream2);
      const s = setup(vi.fn().mockResolvedValueOnce(first.connection).mockResolvedValueOnce(second.connection));
      s.pty.open();
      await flushAsync();
      first.emitClose();
      await flushAsync();
      s.pty.handleInput("R");
      await flushAsync();
      s.observed.length = 0;
      s.transcript.write.mockClear();

      const euro = Buffer.from("€", "utf8");
      stream2.emit("data", euro.subarray(0, 2));
      stream1.emit("error", new Error("late error from the old channel"));
      stream2.emit("data", euro.subarray(2));

      expect(s.observed).toEqual(["€"]);
      expect(s.transcriptText()).toBe("€");
      s.pty.dispose();
    });

    it("an observer reacting to the held tail cannot write into the dying channel, on close and on a stream error", async () => {
      for (const teardown of ["close", "error"] as const) {
        const stream = new PassThrough();
        const first = createConnection(stream);
        const s = setup(vi.fn(async () => first.connection));
        const events: string[] = [];
        s.pty.addOutputObserver({
          onOutput: (text: string) => {
            events.push(`output ${JSON.stringify(text)}`);
            // What a prompt-matching script or macro does on seeing output.
            if (text.includes("�")) s.pty.writeProgrammatic("reply\r");
          },
          pauseIntervalMacros: () => events.push("pause"),
          dispose: vi.fn()
        } as any);
        s.pty.onDidWrite((text) => {
          if (text.includes("[Nexus SSH Error]")) events.push("error notice");
        });
        s.pty.open();
        await flushAsync();
        const channelWrite = vi.spyOn(stream, "write");

        stream.emit("data", Buffer.from("€", "utf8").subarray(0, 2));
        if (teardown === "close") {
          first.emitClose();
        } else {
          stream.emit("error", new Error("channel reset"));
        }

        expect(channelWrite, teardown).not.toHaveBeenCalled();
        expect(events, teardown).toEqual(
          teardown === "close" ? ['output "�"', "pause"] : ['output "�"', "pause", "error notice"]
        );
        s.pty.dispose();
      }
    });

    it("a string chunk after a held Buffer head is decoded behind those bytes, not ahead of them", async () => {
      const stream = new PassThrough();
      const { connection } = createConnection(stream);
      const s = setup(vi.fn(async () => connection));
      s.pty.open();
      await flushAsync();

      stream.emit("data", Buffer.from([0xc3]));
      stream.emit("data", "x");

      // The held byte is not completed by "x", so it is invalid where it stands.
      expect(s.observed).toEqual(["�x"]);
      expect(s.transcriptText()).toBe("�x");
      s.pty.dispose();
    });

    it("closing a live tab drops a held partial sequence instead of recording it as U+FFFD", async () => {
      const stream = new PassThrough();
      const { connection } = createConnection(stream);
      const s = setup(vi.fn(async () => connection));
      s.pty.open();
      await flushAsync();
      s.writes.length = 0;

      stream.emit("data", Buffer.from("\u{1f600}", "utf8").subarray(0, 2));
      s.pty.dispose();

      expect(s.transcript.write).not.toHaveBeenCalled();
      expect(s.logger.logOutput).not.toHaveBeenCalled();
      expect(s.observed).toEqual([]);
      expect(s.writes.join("")).not.toContain("�");
      expect(s.transcript.close).toHaveBeenCalledTimes(1);
    });

    it("a live stream error shows its notice after the pending highlighted output and tail, before the mode reset and the Connection lost banner", async () => {
      const stream = new PassThrough();
      const first = createConnection(stream);
      let emitHighlighted: (text: string) => void = () => {};
      let pending = "";
      // Buffers like the real stream does: nothing renders until flush.
      const highlighterStream = {
        push: vi.fn((text: string) => {
          pending += text;
        }),
        flush: vi.fn(() => {
          if (pending) emitHighlighted(`[highlighted]${pending}`);
          pending = "";
        }),
        dispose: vi.fn()
      };
      const highlighter = {
        createStream: vi.fn((emit: (text: string) => void) => {
          emitHighlighted = emit;
          return highlighterStream;
        })
      };
      const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn(), onDisconnected: vi.fn() };
      const logger = { log: vi.fn(), logOutput: vi.fn(), close: vi.fn() };
      const writes: string[] = [];
      const pty = new SshPty(
        makeServer(),
        { connect: vi.fn(async () => first.connection) } as any,
        callbacks,
        logger as any,
        undefined,
        highlighter as any
      );
      pty.onDidWrite((text) => writes.push(text));
      pty.open();
      await flushAsync();
      writes.length = 0;

      stream.emit("data", Buffer.from("router# €", "utf8").subarray(0, 10));
      stream.emit("error", new Error("channel reset"));

      const at = (predicate: (text: string) => boolean): number => writes.findIndex(predicate);
      const output = at((text) => text === "[highlighted]router# �");
      const notice = at((text) => text === "\r\n[Nexus SSH Error] channel reset\r\n");
      const reset = at((text) => text === RESET_TERMINAL_MODES);
      const banner = at((text) => text.includes("Connection lost."));
      const prompt = at((text) => text.includes("Press R to reconnect"));
      expect(output).toBeGreaterThan(-1);
      expect(notice).toBeGreaterThan(output);
      expect(reset).toBeGreaterThan(notice);
      expect(banner).toBeGreaterThan(reset);
      expect(prompt).toBeGreaterThan(banner);
      expect(writes.filter((text) => text.includes("[Nexus SSH Error]"))).toHaveLength(1);
      expect(writes.join("")).not.toContain("Remote host closed the session.");
      pty.dispose();
    });

    it("an error from a torn-down or superseded stream still prints its notice, without tearing down the live session", async () => {
      const stream1 = new PassThrough();
      const first = createConnection(stream1);
      const stream2 = new PassThrough();
      const second = createConnection(stream2);
      const s = setup(vi.fn().mockResolvedValueOnce(first.connection).mockResolvedValueOnce(second.connection));
      s.pty.open();
      await flushAsync();

      // Torn down: the close ran first, the error arrives after it.
      first.emitClose();
      await flushAsync();
      s.writes.length = 0;
      stream1.emit("error", new Error("error after close"));
      expect(s.writes).toEqual(["\r\n[Nexus SSH Error] error after close\r\n"]);

      // Superseded: the old stream errors once the reconnect is live.
      s.pty.handleInput("R");
      await flushAsync();
      s.writes.length = 0;
      stream1.emit("error", new Error("late error from the old channel"));
      expect(s.writes).toEqual(["\r\n[Nexus SSH Error] late error from the old channel\r\n"]);
      expect(s.callbacks.onDisconnected).toHaveBeenCalledTimes(1);
      stream2.emit("data", Buffer.from("still live\r\n", "utf8"));
      expect(s.writes.join("")).toContain("still live");
      s.pty.dispose();
    });

    it("starts a reconnected session with clean output after a partial sequence was held at disconnect", async () => {
      const stream1 = new PassThrough();
      const first = createConnection(stream1);
      const stream2 = new PassThrough();
      const second = createConnection(stream2);
      const s = setup(vi.fn().mockResolvedValueOnce(first.connection).mockResolvedValueOnce(second.connection));
      s.pty.open();
      await flushAsync();

      // Head of a 4-byte emoji, then the connection drops.
      stream1.emit("data", Buffer.from("\u{1f600}", "utf8").subarray(0, 3));
      first.emitClose();
      await flushAsync();
      s.pty.handleInput("R");
      await flushAsync();
      s.observed.length = 0;
      s.transcript.write.mockClear();
      s.logger.logOutput.mockClear();

      stream2.emit("data", Buffer.from("café $ ", "utf8"));

      expect(s.observed).toEqual(["café $ "]);
      expect(s.transcriptText()).toBe("café $ ");
      expect(s.loggedText()).toBe("café $ ");
      s.pty.dispose();
    });
  });
});
