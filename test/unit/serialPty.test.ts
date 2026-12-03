import { beforeEach, describe, expect, it, vi } from "vitest";
import { SerialPty, type SerialTransport } from "../../src/services/serial/serialPty";
import { CLEAR_VISIBLE_SCREEN, RESET_INTERACTIVE_MODES } from "../../src/services/terminal/terminalEscapes";
import { TerminalHighlighter } from "../../src/services/terminalHighlighter";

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
  }
}));

type DataListener = (sessionId: string, data: Buffer) => void;
type ErrorListener = (sessionId: string, message: string) => void;
type DisconnectListener = (sessionId: string, reason: string) => void;

function createTransport(): {
  transport: SerialTransport;
  emitData: (sessionId: string, payload: string) => void;
  emitBytes: (sessionId: string, data: Buffer) => void;
  emitError: (sessionId: string, message: string) => void;
  emitDisconnect: (sessionId: string, reason: string) => void;
  writePort: ReturnType<typeof vi.fn>;
  closePort: ReturnType<typeof vi.fn>;
  dataListenerCount: () => number;
  errorListenerCount: () => number;
  disconnectListenerCount: () => number;
} {
  const dataListeners = new Set<DataListener>();
  const errorListeners = new Set<ErrorListener>();
  const disconnectListeners = new Set<DisconnectListener>();
  const writePort = vi.fn(async () => {});
  const closePort = vi.fn(async () => {});

  const transport: SerialTransport = {
    openPort: vi.fn(async () => "session-1"),
    writePort,
    closePort,
    onDidReceiveData(listener) {
      dataListeners.add(listener);
      return () => dataListeners.delete(listener);
    },
    onDidReceiveError(listener) {
      errorListeners.add(listener);
      return () => errorListeners.delete(listener);
    },
    onDidDisconnect(listener) {
      disconnectListeners.add(listener);
      return () => disconnectListeners.delete(listener);
    }
  };

  return {
    transport,
    emitData: (sessionId, payload) => {
      for (const listener of dataListeners) {
        listener(sessionId, Buffer.from(payload, "utf8"));
      }
    },
    emitBytes: (sessionId, data) => {
      for (const listener of dataListeners) {
        listener(sessionId, data);
      }
    },
    emitError: (sessionId, message) => {
      for (const listener of errorListeners) {
        listener(sessionId, message);
      }
    },
    emitDisconnect: (sessionId, reason) => {
      for (const listener of disconnectListeners) {
        listener(sessionId, reason);
      }
    },
    writePort,
    closePort,
    dataListenerCount: () => dataListeners.size,
    errorListenerCount: () => errorListeners.size,
    disconnectListenerCount: () => disconnectListeners.size
  };
}

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("SerialPty", () => {
  it.each(["unknown serial session physical", "driver write failed"])(
    "updates Standard connection state only for a current missing-session write error: %s", async (message) => {
      const { transport, writePort } = createTransport();
      const onSessionClosed = vi.fn();
      const pty = new SerialPty(transport, { path: "COM9", baudRate: 115200 },
        { onSessionOpened() {}, onSessionClosed }, { log() {}, close() {} });
      try {
        pty.open(); await flushAsync(); pty.setDedicatedInputEnabled(true);
        const epoch = pty.getInputState().connectionEpoch;
        const states: string[] = [];
        pty.onDidChangeInputState((state) => states.push(state.status));
        const error = new Error(message);
        writePort.mockRejectedValueOnce(error);
        await expect(pty.sendUserInput("retained draft\r", epoch)).rejects.toBe(error);
        expect(writePort).toHaveBeenCalledExactlyOnceWith("session-1", Buffer.from("retained draft\r"));
        if (message.startsWith("unknown serial session")) {
          expect(pty.getInputState()).toMatchObject({ connected: false, status: "disconnected" });
          expect(pty.getInputState().connectionEpoch).not.toBe(epoch);
          expect(states).toEqual(["disconnected"]);
          expect(onSessionClosed).toHaveBeenCalledExactlyOnceWith("session-1");
          await expect(pty.sendUserInput("must not retry", pty.getInputState().connectionEpoch)).rejects.toThrow(/disconnected/i);
          expect(writePort).toHaveBeenCalledTimes(1);
        } else {
          expect(pty.getInputState()).toMatchObject({ connected: true, connectionEpoch: epoch });
          expect(states).toEqual([]); expect(onSessionClosed).not.toHaveBeenCalled();
        }
      } finally { pty.dispose(); }
    });

  it.each(["inputState", "sessionOpened", "banner", "openingData", "profileCurrent"].flatMap((trigger) =>
    ["dispose", "shutdown"].map((loss) => ({ trigger, loss }))))(
    "does not resume setup after $trigger synchronously requests $loss", async ({ trigger, loss }) => {
      const fixture = createTransport();
      const events: string[] = [];
      let stopped = false;
      let physical = "physical";
      const interrupt = (): void => {
        if (stopped) return;
        stopped = true;
        events.push("stop");
        if (loss === "dispose") pty.dispose(); else pty.markShuttingDown("shutdown");
      };
      const pty = new SerialPty(fixture.transport, { path: "COM9", baudRate: 115200 }, {
        isProfileCurrent: () => { if (trigger === "profileCurrent") interrupt(); return true; },
        onSessionOpened: () => { events.push("opened"); if (trigger === "sessionOpened") interrupt(); },
        onSessionClosed: () => { events.push("unregistered"); },
        onDataReceived: () => { events.push("data"); if (trigger === "openingData") interrupt(); }
      }, { log() {}, close() {} });
      fixture.transport.openPort = vi.fn(async (_options, openingId) => {
        if (trigger === "openingData") { physical = openingId!; fixture.emitData(physical, "buffered"); }
        return physical;
      });
      pty.onDidChangeInputState((state) => {
        events.push(state.status);
        if (state.connected && trigger === "inputState") interrupt();
      });
      pty.onDidWrite((text) => { if (trigger === "banner" && text.includes("Connected")) interrupt(); });
      pty.open(); await flushAsync();
      expect(stopped).toBe(true);
      expect(events.slice(events.indexOf("stop") + 1)).not.toContain("opened");
      expect(events.slice(events.indexOf("stop") + 1)).not.toContain("connected");
      expect(pty.getInputState().status).toBe(loss === "dispose" ? "closed" : "stopped");
      expect(fixture.dataListenerCount()).toBe(0);
      expect(fixture.errorListenerCount()).toBe(0);
      expect(fixture.disconnectListenerCount()).toBe(0);
      // Shutdown releases ownership to manager teardown; an unbound late open must close itself.
      const expectedCloses = loss === "dispose" || trigger === "profileCurrent" ? 1 : 0;
      expect(fixture.closePort).toHaveBeenCalledTimes(expectedCloses);
      if (expectedCloses) expect(fixture.closePort).toHaveBeenCalledWith(physical);
      pty.dispose();
    });

  it.each(["disconnect", "close"])("rejects a delayed acknowledgement after %s without retrying", async (loss) => {
    const { transport, writePort, emitDisconnect } = createTransport();
    const pty = new SerialPty(transport, { path: "COM9", baudRate: 115200 },
      { onSessionOpened() {}, onSessionClosed() {} }, { log() {}, close() {} });
    pty.open(); await flushAsync();
    let complete!: () => void;
    writePort.mockImplementationOnce(() => new Promise<void>((resolve) => { complete = resolve; }));
    const sending = pty.sendUserInput("pending", pty.getInputState().connectionEpoch);
    const refused = expect(sending).rejects.toThrow(/connection changed|delivery/i);
    if (loss === "disconnect") emitDisconnect("session-1", "removed"); else pty.dispose();
    complete(); await refused;
    expect(writePort).toHaveBeenCalledExactlyOnceWith("session-1", Buffer.from("pending"));
    pty.dispose();
  });

  it.each(["shutdown", "close"])("never announces a late open as connected after %s", async (loss) => {
    const { transport, writePort } = createTransport();
    let opened!: (id: string) => void;
    transport.openPort = () => new Promise<string>((resolve) => { opened = resolve; });
    const onSessionOpened = vi.fn();
    const pty = new SerialPty(transport, { path: "COM9", baudRate: 115200 },
      { onSessionOpened, onSessionClosed() {} }, { log() {}, close() {} });
    const states: string[] = []; pty.onDidChangeInputState((state) => states.push(state.status));
    pty.open();
    if (loss === "shutdown") pty.markShuttingDown("shutdown"); else pty.dispose();
    opened("late"); await flushAsync();
    expect(states).not.toContain("connected"); expect(onSessionOpened).not.toHaveBeenCalled();
    await expect(pty.sendUserInput("no", pty.getInputState().connectionEpoch)).rejects.toThrow();
    expect(writePort).not.toHaveBeenCalled(); pty.dispose();
  });

  it("guards dedicated and locked input while preserving raw and script bytes", async () => {
    const { transport, writePort, emitDisconnect } = createTransport();
    const onDedicatedInput = vi.fn();
    const pty = new SerialPty(transport, { path: "COM9", baudRate: 115200 },
      { onSessionOpened() {}, onSessionClosed() {}, onDedicatedInput }, { log() {}, close() {} });
    const states: ReturnType<typeof pty.getInputState>[] = [];
    pty.onDidChangeInputState((state) => states.push(state));
    expect(pty.getInputState().status).toBe("opening");
    pty.open();
    await flushAsync();
    const epoch = pty.getInputState().connectionEpoch;
    expect(pty.getInputState()).toMatchObject({ connected: true, dedicatedInputEnabled: false, path: "COM9" });
    pty.handleInput("x\r");
    expect(writePort).toHaveBeenCalledExactlyOnceWith("session-1", Buffer.from("x\r"));
    writePort.mockClear();
    pty.setDedicatedInputEnabled(true);
    pty.handleInput("\x1b[I");
    expect(onDedicatedInput).not.toHaveBeenCalled();
    pty.handleInput("x"); pty.handleInput("y");
    expect(onDedicatedInput).toHaveBeenCalledTimes(1);
    expect(writePort).not.toHaveBeenCalled();
    pty.handleInput("macro\r\n", "macro");
    expect(writePort).toHaveBeenCalledExactlyOnceWith("session-1", Buffer.from("macro\r\n"));
    writePort.mockClear();
    pty.setInputBlocked(true);
    pty.handleInput("x"); pty.handleInput("macro", "macro");
    await expect(pty.sendUserInput("composer", epoch)).rejects.toThrow(/lock/i);
    expect(writePort).not.toHaveBeenCalled();
    pty.writeProgrammatic("script\r");
    expect(writePort).toHaveBeenCalledExactlyOnceWith("session-1", Buffer.from("script\r"));
    writePort.mockClear();
    pty.setInputBlocked(false);
    pty.setDedicatedInputEnabled(false); pty.setDedicatedInputEnabled(true); pty.handleInput("z");
    expect(onDedicatedInput).toHaveBeenCalledTimes(2);
    emitDisconnect("session-1", "removed");
    expect(pty.getInputState().connectionEpoch).not.toBe(epoch);
    expect(pty.getInputState().status).toBe("disconnected");
    await expect(pty.sendUserInput("stale", epoch)).rejects.toThrow();
    expect(writePort).not.toHaveBeenCalled();
    expect(states.some((s) => s.inputLocked)).toBe(true);
    pty.dispose();
    expect(pty.getInputState().status).toBe("closed");
  });

  it("acknowledges only the driver result and refuses shutdown/disposal", async () => {
    const { transport, writePort } = createTransport();
    const pty = new SerialPty(transport, { path: "COM9", baudRate: 115200 },
      { onSessionOpened() {}, onSessionClosed() {} }, { log() {}, close() {} });
    await expect(pty.sendUserInput("early", 0)).rejects.toThrow();
    pty.onDidChangeInputState((state) => {
      if (state.connected) void pty.sendUserInput("ready", state.connectionEpoch);
    });
    pty.open(); await flushAsync();
    expect(writePort).toHaveBeenCalledWith("session-1", Buffer.from("ready"));
    writePort.mockClear();
    let complete!: () => void;
    writePort.mockImplementationOnce(() => new Promise<void>((resolve) => { complete = resolve; }));
    let acknowledged = false;
    const sending = pty.sendUserInput("é\r", pty.getInputState().connectionEpoch).then(() => { acknowledged = true; });
    await flushAsync();
    expect(acknowledged).toBe(false);
    expect(writePort).toHaveBeenCalledExactlyOnceWith("session-1", Buffer.from("é\r"));
    complete(); await sending;
    writePort.mockRejectedValueOnce(new Error("driver failed"));
    await expect(pty.sendUserInput("x", pty.getInputState().connectionEpoch)).rejects.toThrow("driver failed");
    writePort.mockClear();
    pty.markShuttingDown("shutdown");
    await expect(pty.sendUserInput("x", pty.getInputState().connectionEpoch)).rejects.toThrow();
    pty.dispose(); pty.setDedicatedInputEnabled(true);
    await expect(pty.sendUserInput("x", pty.getInputState().connectionEpoch)).rejects.toThrow();
    expect(writePort).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    { highlighting: false, split: false },
    { highlighting: false, split: true },
    { highlighting: true, split: false },
    { highlighting: true, split: true }
  ].flatMap((sample) => [false, true].map((dedicated) => ({ ...sample, dedicated }))))("preserves serial line endings (highlighting=$highlighting, split=$split, dedicated=$dedicated)", async ({ highlighting, split, dedicated }) => {
    const { transport, emitData } = createTransport();
    const writes: string[] = [];
    const observed: string[] = [];
    const transcript: string[] = [];
    const pty = new SerialPty(
      transport,
      { path: "COM9", baudRate: 115200 },
      { onSessionOpened() {}, onSessionClosed() {} },
      { log() {}, close() {} },
      { write: (text) => { transcript.push(text); }, close() {} },
      new TerminalHighlighter({ enabled: highlighting, rules: [{ pattern: "ERROR", color: "red" }] }),
      { onOutput: (text) => { observed.push(text); }, pauseIntervalMacros() {}, dispose() {} }
    );
    pty.onDidWrite((text) => writes.push(text));
    try {
      pty.open();
      await flushAsync();
      writes.length = 0;
      pty.setDedicatedInputEnabled(dedicated);
      await pty.sendUserInput("composer-TX\r", pty.getInputState().connectionEpoch);
      expect(transport.writePort).toHaveBeenCalledExactlyOnceWith("session-1", Buffer.from("composer-TX\r"));

      // CRLF crosses a transport boundary; the empty line and standalone CR/LF are deliberate.
      const chunks = split
        ? ["ERROR first\r", "", "\n\r", "\nsecond\r", "progress\n"]
        : ["ERROR first\r\n\r\nsecond\rprogress\n"];
      for (const chunk of chunks) emitData("session-1", chunk);
      pty.dispose();

      expect(writes.join("")).toBe(highlighting
        ? "\x1b[31mERROR\x1b[39m first\r\n\r\nsecond\rprogress\n"
        : "ERROR first\r\n\r\nsecond\rprogress\n");
      expect(observed.join("")).toBe("ERROR first\r\n\r\nsecond\rprogress\n");
      expect(transcript.join("")).toBe("ERROR first\r\n\r\nsecond\rprogress\n");
    } finally {
      pty.dispose();
    }
  });

  it("closes a port that finishes opening after its profile was removed, without registering a session", async () => {
    const { transport, dataListenerCount } = createTransport();
    let resolveOpen!: (sessionId: string) => void;
    let resolveClose!: () => void;
    transport.openPort = vi.fn(() => new Promise<string>((resolve) => { resolveOpen = resolve; }));
    transport.closePort = vi.fn(() => new Promise<void>((resolve) => { resolveClose = resolve; }));
    let profileCurrent = true;
    const callbacks = {
      isProfileCurrent: () => profileCurrent,
      onStartRejected: vi.fn(),
      onStartCleanupComplete: vi.fn(),
      onSessionOpened: vi.fn(),
      onSessionClosed: vi.fn()
    };
    const logger = { log: vi.fn(), close: vi.fn() };
    const pty = new SerialPty(transport, { path: "COM9", baudRate: 115200 }, callbacks, logger as any);
    const onDidClose = vi.fn();
    pty.onDidClose(onDidClose);

    pty.open();
    expect(dataListenerCount()).toBe(1);
    profileCurrent = false;
    resolveOpen("late-session");
    await flushAsync();

    expect(transport.closePort).toHaveBeenCalledExactlyOnceWith("late-session");
    expect(callbacks.onSessionOpened).not.toHaveBeenCalled();
    expect(callbacks.onSessionClosed).not.toHaveBeenCalled();
    // The script-start watchdog must be cleared even if sidecar close is slow.
    expect(callbacks.onStartRejected).toHaveBeenCalledTimes(1);
    expect(callbacks.onStartCleanupComplete).not.toHaveBeenCalled();
    expect(onDidClose).toHaveBeenCalledTimes(1);
    expect(dataListenerCount()).toBe(0);
    resolveClose();
    await flushAsync();
    expect(callbacks.onStartCleanupComplete).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("reports a rejected stale-port close without registering the session", async () => {
    const { transport } = createTransport();
    transport.closePort = vi.fn(async () => { throw new Error("port busy"); });
    const callbacks = {
      isProfileCurrent: () => false,
      onStartRejected: vi.fn(),
      onStartCleanupComplete: vi.fn(),
      onSessionOpened: vi.fn(),
      onSessionClosed: vi.fn()
    };
    const pty = new SerialPty(
      transport,
      { path: "COM9", baudRate: 115200 },
      callbacks,
      { log: vi.fn(), close: vi.fn() } as any
    );

    pty.open();
    await flushAsync();

    expect(callbacks.onStartRejected).toHaveBeenCalledTimes(1);
    expect(callbacks.onStartCleanupComplete).toHaveBeenCalledExactlyOnceWith(expect.any(Error));
    expect(callbacks.onSessionOpened).not.toHaveBeenCalled();
  });

  it("enters disconnected state on sidecar disconnect notification", async () => {
    const { transport, emitDisconnect, closePort } = createTransport();
    const callbacks = {
      onSessionOpened: vi.fn(),
      onSessionClosed: vi.fn()
    };
    const logger = {
      log: vi.fn(),
      close: vi.fn()
    };
    const writes: string[] = [];

    const pty = new SerialPty(
      transport,
      { path: "COM9", baudRate: 115200 },
      callbacks,
      logger as any
    );
    pty.onDidWrite((chunk) => writes.push(chunk));

    pty.open();
    await flushAsync();

    emitDisconnect("session-1", "Port closed");
    expect(callbacks.onSessionClosed).toHaveBeenCalledWith("session-1");
    expect(writes.join("")).toContain("Port disconnected");

    pty.handleInput("x");
    expect(closePort).not.toHaveBeenCalled();
  });

  it("resets terminal modes before the disconnect banner and ignores terminal-generated reports", async () => {
    const { transport, emitDisconnect } = createTransport();
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn() };
    const writes: string[] = [];
    const pty = new SerialPty(transport, { path: "COM9", baudRate: 115200 }, callbacks, { log: vi.fn(), close: vi.fn() } as any);
    pty.onDidWrite((chunk) => writes.push(chunk));
    const onDidClose = vi.fn();
    pty.onDidClose(onDidClose);
    pty.open();
    await flushAsync();

    emitDisconnect("session-1", "Port closed");
    const out = writes.join("");
    expect(out).toContain(RESET_INTERACTIVE_MODES);
    expect(out.indexOf(RESET_INTERACTIVE_MODES)).toBeLessThan(out.indexOf("Port disconnected"));
    expect(out).not.toContain("1049");

    for (const report of ["\x1b[I", "\x1b[O", "\x1b[<0;10;5M", "\x1b[<0;10;5m", "\x1b[M !!", "\x1b[0;10;5M", "\x1b[?997;1n"]) {
      pty.handleInput(report);
    }
    expect(onDidClose).not.toHaveBeenCalled();

    pty.handleInput("x");
    expect(onDidClose).toHaveBeenCalledTimes(1);
  });

  it("resets terminal modes when markShuttingDown() runs", async () => {
    const { transport } = createTransport();
    const writes: string[] = [];
    const pty = new SerialPty(transport, { path: "COM9", baudRate: 115200 }, { onSessionOpened: vi.fn(), onSessionClosed: vi.fn() }, { log: vi.fn(), close: vi.fn() } as any);
    pty.onDidWrite((chunk) => writes.push(chunk));
    pty.open();
    await flushAsync();
    pty.markShuttingDown("bye");
    expect(writes).toContain(RESET_INTERACTIVE_MODES);
  });

  it("fires onDataReceived callback when transport data arrives", async () => {
    const { transport, emitData } = createTransport();
    const onDataReceived = vi.fn();
    const callbacks = {
      onSessionOpened: vi.fn(),
      onSessionClosed: vi.fn(),
      onDataReceived
    };
    const logger = { log: vi.fn(), close: vi.fn() };

    const pty = new SerialPty(
      transport,
      { path: "COM9", baudRate: 115200 },
      callbacks,
      logger as any
    );

    pty.open();
    await flushAsync();

    emitData("session-1", "hello");
    expect(onDataReceived).toHaveBeenCalledWith("session-1");

    emitData("session-1", "world");
    expect(onDataReceived).toHaveBeenCalledTimes(2);

    pty.dispose();
  });

  it("captures data notifications delivered before the openPort response", async () => {
    const { transport, emitData } = createTransport();
    let resolveOpen: ((sessionId: string) => void) | undefined;
    let openingSessionId = "";
    transport.openPort = vi.fn(
      (...args: Parameters<SerialTransport["openPort"]>) => {
        openingSessionId = args[1] ?? "";
        return new Promise<string>((resolve) => {
          resolveOpen = resolve;
        });
      }
    );
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn() };
    const logger = { log: vi.fn(), close: vi.fn() };
    const writes: string[] = [];
    const pty = new SerialPty(transport, { path: "COM9", baudRate: 115200 }, callbacks, logger as any);
    pty.onDidWrite((chunk) => writes.push(chunk));

    pty.open();
    emitData(openingSessionId, "early output");
    resolveOpen!(openingSessionId);
    await flushAsync();

    expect(writes.join("")).toContain("early output");
    pty.dispose();
  });

  it("bounds data buffered while openPort is pending", async () => {
    const { transport, emitData } = createTransport();
    let resolveOpen: ((sessionId: string) => void) | undefined;
    let openingSessionId = "";
    transport.openPort = vi.fn(
      (...args: Parameters<SerialTransport["openPort"]>) => {
        openingSessionId = args[1] ?? "";
        return new Promise<string>((resolve) => {
          resolveOpen = resolve;
        });
      }
    );
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn() };
    const logger = { log: vi.fn(), close: vi.fn() };
    const writes: string[] = [];
    const pty = new SerialPty(transport, { path: "COM9", baudRate: 115200 }, callbacks, logger as any);
    pty.onDidWrite((chunk) => writes.push(chunk));

    pty.open();
    for (let index = 0; index < 80; index += 1) {
      emitData(openingSessionId, `chunk-${index}:` + "x".repeat(1024));
    }
    resolveOpen!(openingSessionId);
    await flushAsync();

    const earlyOutput = writes.filter((chunk) => chunk.startsWith("chunk-")).join("");
    expect(earlyOutput).toContain("chunk-79:");
    expect(earlyOutput).not.toContain("chunk-0:");
    expect(Buffer.byteLength(earlyOutput, "utf8")).toBeLessThanOrEqual(64 * 1024);
    pty.dispose();
  });

  it("does not let another session's output evict startup data while opening", async () => {
    const { transport, emitData } = createTransport();
    let resolveOpen: ((sessionId: string) => void) | undefined;
    let openingSessionId = "";
    transport.openPort = vi.fn(
      (...args: Parameters<SerialTransport["openPort"]>) => {
        openingSessionId = args[1] ?? "";
        return new Promise<string>((resolve) => {
          resolveOpen = resolve;
        });
      }
    );
    const pty = new SerialPty(
      transport,
      { path: "COM9", baudRate: 115200 },
      { onSessionOpened: vi.fn(), onSessionClosed: vi.fn() },
      { log: vi.fn(), close: vi.fn() } as any
    );
    const writes: string[] = [];
    pty.onDidWrite((chunk) => writes.push(chunk));

    pty.open();
    emitData(openingSessionId, "opening output");
    for (let index = 0; index < 80; index += 1) {
      emitData("other-session", `foreign-${index}:` + "x".repeat(1024));
    }
    resolveOpen!(openingSessionId);
    await flushAsync();

    expect(writes.join("")).toContain("opening output");
    pty.dispose();
  });

  it("releases its opening data listener when openPort fails", async () => {
    const { transport, dataListenerCount } = createTransport();
    let rejectOpen: ((error: Error) => void) | undefined;
    transport.openPort = vi.fn(
      () =>
        new Promise<string>((_resolve, reject) => {
          rejectOpen = reject;
        })
    );
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn() };
    const pty = new SerialPty(
      transport,
      { path: "COM9", baudRate: 115200 },
      callbacks,
      { log: vi.fn(), close: vi.fn() } as any
    );

    pty.open();
    expect(dataListenerCount()).toBe(1);
    rejectOpen!(new Error("port open failed"));
    await flushAsync();

    expect(dataListenerCount()).toBe(0);
    pty.dispose();
  });

  it("releases buffered opening data when disposed before openPort responds", async () => {
    const { transport, emitData, closePort, dataListenerCount } = createTransport();
    let resolveOpen: ((sessionId: string) => void) | undefined;
    let openingSessionId = "";
    transport.openPort = vi.fn(
      (...args: Parameters<SerialTransport["openPort"]>) => {
        openingSessionId = args[1] ?? "";
        return new Promise<string>((resolve) => {
          resolveOpen = resolve;
        });
      }
    );
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn() };
    const pty = new SerialPty(
      transport,
      { path: "COM9", baudRate: 115200 },
      callbacks,
      { log: vi.fn(), close: vi.fn() } as any
    );
    const writes: string[] = [];
    pty.onDidWrite((chunk) => writes.push(chunk));

    pty.open();
    expect(dataListenerCount()).toBe(1);
    emitData(openingSessionId, "must be discarded");
    pty.dispose();
    expect(dataListenerCount()).toBe(0);
    resolveOpen!(openingSessionId);
    await flushAsync();

    expect(closePort).toHaveBeenCalledWith(openingSessionId);
    expect(writes.join("")).not.toContain("must be discarded");
  });

  it("pauses interval macros when the serial session disconnects", async () => {
    const { transport, emitDisconnect } = createTransport();
    const callbacks = {
      onSessionOpened: vi.fn(),
      onSessionClosed: vi.fn()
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

    const pty = new SerialPty(
      transport,
      { path: "COM9", baudRate: 115200 },
      callbacks,
      logger as any,
      undefined,
      undefined,
      outputObserver
    );

    pty.open();
    await flushAsync();

    emitDisconnect("session-1", "Port closed");

    expect(outputObserver.pauseIntervalMacros).toHaveBeenCalledTimes(1);

    pty.dispose();
  });

  it("updates the terminal name when activity is flagged and clears it on disconnect", async () => {
    const { transport, emitDisconnect } = createTransport();
    const callbacks = {
      onSessionOpened: vi.fn(),
      onSessionClosed: vi.fn()
    };
    const logger = {
      log: vi.fn(),
      close: vi.fn()
    };
    const nameChanges: string[] = [];

    const pty = new SerialPty(
      transport,
      { path: "COM9", baudRate: 115200 },
      callbacks,
      logger as any
    );
    pty.onDidChangeName((name) => {
      nameChanges.push(name);
    });

    pty.open();
    await flushAsync();

    pty.setActivityIndicator(true);
    pty.setActivityIndicator(true);
    expect(nameChanges).toEqual(["\u25cf Nexus Serial: COM9"]);

    emitDisconnect("session-1", "Port closed");
    expect(nameChanges.at(-1)).toBe("Nexus Serial: COM9 [Disconnected]");

    pty.setActivityIndicator(true);
    expect(nameChanges.at(-1)).toBe("Nexus Serial: COM9 [Disconnected]");
  });

  it("shows serial errors without forcing disconnect", async () => {
    const { transport, emitError, writePort, closePort } = createTransport();
    const callbacks = {
      onSessionOpened: vi.fn(),
      onSessionClosed: vi.fn()
    };
    const logger = {
      log: vi.fn(),
      close: vi.fn()
    };

    const pty = new SerialPty(
      transport,
      { path: "COM9", baudRate: 115200 },
      callbacks,
      logger as any
    );

    pty.open();
    await flushAsync();

    emitError("session-1", "Parity check warning");
    expect(callbacks.onSessionClosed).not.toHaveBeenCalled();

    pty.handleInput("A");
    expect(writePort).toHaveBeenCalledTimes(1);

    pty.dispose();
    expect(closePort).toHaveBeenCalledWith("session-1");
  });

  it("flushes buffered highlighted output before disconnect messaging", async () => {
    const { transport, emitData, emitDisconnect } = createTransport();
    const callbacks = {
      onSessionOpened: vi.fn(),
      onSessionClosed: vi.fn()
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

    const pty = new SerialPty(
      transport,
      { path: "COM9", baudRate: 115200 },
      callbacks,
      logger as any,
      undefined,
      highlighter as any
    );
    pty.onDidWrite((chunk) => writes.push(chunk));

    pty.open();
    await flushAsync();

    emitData("session-1", "ERR");
    expect(highlighterStream.push).toHaveBeenCalledWith("ERR");
    expect(writes).toEqual(["\r\n[Nexus Serial] Connected COM9 @ 115200 (8N1)\r\n"]);

    emitDisconnect("session-1", "Port closed");

    expect(highlighter.createStream).toHaveBeenCalledTimes(1);
    expect(highlighterStream.flush).toHaveBeenCalledTimes(1);
    expect(writes[1]).toBe("[hl]ERR");
    expect(writes.slice(2).join("")).toContain("Port disconnected");
  });

  it("resetTerminal() emits CLEAR_VISIBLE_SCREEN via writeEmitter and does not write to the transport", () => {
    const { transport, writePort } = createTransport();
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn() };
    const logger = { log: vi.fn(), close: vi.fn() };
    const pty = new SerialPty(
      transport,
      { path: "COM9", baudRate: 115200 },
      callbacks,
      logger as any
    );
    const writes: string[] = [];
    pty.onDidWrite((s) => writes.push(s));
    pty.resetTerminal();
    expect(writes).toContain(CLEAR_VISIBLE_SCREEN);
    expect(writePort).not.toHaveBeenCalled();
  });

  it("markShuttingDown() writes a farewell banner, keeps the tab open, and locks input", async () => {
    const { transport, writePort, closePort } = createTransport();
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn() };
    const logger = { log: vi.fn(), close: vi.fn() };
    const pty = new SerialPty(
      transport,
      { path: "COM9", baudRate: 115200 },
      callbacks,
      logger as any
    );
    const writes: string[] = [];
    pty.onDidWrite((s) => writes.push(s));
    const closes: void[] = [];
    pty.onDidClose(() => closes.push());
    const nameChanges: string[] = [];
    pty.onDidChangeName((n) => nameChanges.push(n));

    pty.open();
    await flushAsync();
    writes.length = 0;

    pty.markShuttingDown("Nexus extension is shutting down. This session has been closed.");

    expect(writes.join("")).toContain("Nexus extension is shutting down");
    expect(writes.join("")).toContain("Close this terminal and reopen the serial profile to reconnect.");
    expect(nameChanges.at(-1)).toBe("Nexus Serial: COM9 [Disconnected]");
    expect(closes).toHaveLength(0);
    expect(callbacks.onSessionClosed).not.toHaveBeenCalled();

    // Input after shutdown must not dispose or write to the transport.
    pty.handleInput("x");
    expect(closes).toHaveLength(0);
    expect(writePort).not.toHaveBeenCalled();
    expect(closePort).not.toHaveBeenCalled();
  });

  it("markShuttingDown() is idempotent", async () => {
    const { transport } = createTransport();
    const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn() };
    const logger = { log: vi.fn(), close: vi.fn() };
    const pty = new SerialPty(
      transport,
      { path: "COM9", baudRate: 115200 },
      callbacks,
      logger as any
    );
    pty.open();
    await flushAsync();
    const writes: string[] = [];
    pty.onDidWrite((s) => writes.push(s));

    pty.markShuttingDown("reason");
    const firstLen = writes.length;
    pty.markShuttingDown("reason");
    expect(writes.length).toBe(firstLen);
  });

  /**
   * A serial read returns whatever the UART and driver have buffered, often a
   * few bytes, so character boundaries are never guaranteed. Decoding each
   * Buffer on its own (`data.toString()`) turns both halves of a split
   * character into U+FFFD, in the terminal and in everything else that
   * consumes the same text.
   */
  describe("UTF-8 decoding across serial reads", () => {
    const REPLACEMENT = "\ufffd";

    function setup(
      options: { makeHighlighter?: (events: string[]) => unknown; onOutput?: (text: string, pty: SerialPty) => void } = {}
    ) {
      const fixture = createTransport();
      const events: string[] = [];
      const highlighter = options.makeHighlighter?.(events);
      const observed: string[] = [];
      // Passed to the constructor, the way serialCommands wires the auto-trigger observer.
      const observer = {
        onOutput: (text: string) => {
          observed.push(text);
          events.push(`output ${JSON.stringify(text)}`);
          options.onOutput?.(text, pty);
        },
        pauseIntervalMacros: () => events.push("pause"),
        dispose: vi.fn()
      };
      const callbacks = { onSessionOpened: vi.fn(), onSessionClosed: vi.fn(), onDataReceived: vi.fn() };
      const logger = { log: vi.fn(), logOutput: vi.fn(), close: vi.fn() };
      const transcript = {
        write: vi.fn((text: string) => events.push(`transcript.write ${JSON.stringify(text)}`)),
        flush: vi.fn(() => events.push("transcript.flush")),
        close: vi.fn()
      };
      const writes: string[] = [];
      const pty: SerialPty = new SerialPty(
        fixture.transport,
        { path: "COM9", baudRate: 115200 },
        callbacks,
        logger as any,
        transcript as any,
        highlighter as any,
        observer as any
      );
      pty.onDidWrite((text) => {
        writes.push(text);
        if (text.includes(REPLACEMENT)) events.push("render U+FFFD");
        if (text.includes("Port disconnected.") || text.includes("[Nexus Serial] bye")) events.push("banner");
      });
      pty.onDidChangeInputState((state) => events.push(`state ${state.status}`));
      const transcriptText = (): string => transcript.write.mock.calls.map(([text]) => text).join("");
      const loggedText = (): string =>
        logger.logOutput.mock.calls.map(([line]) => JSON.parse(String(line).slice("serial stdout ".length)) as string).join("");
      return { ...fixture, pty, callbacks, logger, transcript, writes, observed, events, transcriptText, loggedText };
    }

    /** Buffers like the real stream: nothing renders until flush. */
    function bufferingHighlighter(events: string[]) {
      let emitHighlighted: (text: string) => void = () => {};
      let pending = "";
      const stream = {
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
      return {
        createStream: vi.fn((emit: (text: string) => void) => {
          emitHighlighted = emit;
          return stream;
        })
      };
    }

    const cases: Array<[string, string]> = [
      ["2-byte", "é"],
      ["3-byte", "€"],
      ["4-byte", "\u{1f600}"]
    ];

    for (const [label, char] of cases) {
      it(`decodes a ${label} character ("${char}") split across two reads at every byte offset`, async () => {
        const bytes = Buffer.from(`a${char}b`, "utf8");
        const charLength = Buffer.byteLength(char, "utf8");
        // Split points strictly inside the character: after "a" plus 1..n-1 of its bytes.
        for (let cut = 2; cut <= charLength; cut += 1) {
          const s = setup();
          s.pty.open();
          await flushAsync();
          s.writes.length = 0;

          s.emitBytes("session-1", bytes.subarray(0, cut));
          s.emitBytes("session-1", bytes.subarray(cut));

          for (const text of [s.writes.join(""), s.observed.join(""), s.transcriptText(), s.loggedText()]) {
            expect(text, `cut ${cut}`).toBe(`a${char}b`);
          }
          s.pty.dispose();
        }
      });

      it(`delivers a ${label} character ("${char}") fed one byte per read exactly once, with no empty deliveries`, async () => {
        const s = setup();
        s.pty.open();
        await flushAsync();
        s.writes.length = 0;

        for (const byte of Buffer.from(char, "utf8")) {
          s.emitBytes("session-1", Buffer.from([byte]));
        }

        expect(s.observed).toEqual([char]);
        expect(s.writes).toEqual([char]);
        expect(s.transcript.write.mock.calls.map(([text]) => text)).toEqual([char]);
        expect(s.loggedText()).toBe(char);
        expect(s.callbacks.onDataReceived).toHaveBeenCalledTimes(1);
        s.pty.dispose();
      });
    }

    it("decodes a character split between output buffered while the port opened and the first live read", async () => {
      const s = setup();
      let resolveOpen: ((sessionId: string) => void) | undefined;
      let openingSessionId = "";
      (s.transport.openPort as ReturnType<typeof vi.fn>).mockImplementationOnce((_options: unknown, sessionId?: string) => {
        openingSessionId = sessionId ?? "";
        return new Promise<string>((resolve) => {
          resolveOpen = resolve;
        });
      });
      s.pty.open();
      await flushAsync();

      const bytes = Buffer.from("boot€ok", "utf8");
      s.emitBytes(openingSessionId, bytes.subarray(0, 6));
      resolveOpen!(openingSessionId);
      await flushAsync();
      s.emitBytes(openingSessionId, bytes.subarray(6));

      expect(s.observed.join("")).toBe("boot€ok");
      expect(s.transcriptText()).toBe("boot€ok");
      s.pty.dispose();
    });

    it("on disconnect, a truncated character becomes one U+FFFD that reaches observers before the macro pause and the input-state change, and the highlighter and transcript before both flush, ahead of the banner", async () => {
      const s = setup({ makeHighlighter: bufferingHighlighter });
      s.pty.open();
      await flushAsync();
      s.events.length = 0;

      // The first two bytes of "€" (E2 82 AC); the port is lost before the third.
      s.emitBytes("session-1", Buffer.from("€", "utf8").subarray(0, 2));
      expect(s.events).toEqual([]);

      s.emitDisconnect("session-1", "Port closed");

      expect(s.events).toEqual([
        'transcript.write "\ufffd"',
        'output "\ufffd"',
        "pause",
        "state disconnected",
        "highlighter.flush",
        "render U+FFFD",
        "transcript.flush",
        "banner"
      ]);
      const out = s.writes.join("");
      expect(out.indexOf(REPLACEMENT)).toBeLessThan(out.indexOf(RESET_INTERACTIVE_MODES));
      expect(s.loggedText()).toBe(REPLACEMENT);
      s.pty.dispose();
    });

    it("an observer reacting to the tail cannot write to the port, on disconnect and on shutdown (where the port is still open)", async () => {
      for (const teardown of ["disconnect", "shutdown"] as const) {
        const reacted: string[] = [];
        const s = setup({
          onOutput: (text, pty) => {
            // What a prompt-matching script does on seeing output.
            if (text.includes(REPLACEMENT)) {
              reacted.push(text);
              pty.writeProgrammatic("reply\r");
            }
          }
        });
        s.pty.open();
        await flushAsync();

        s.emitBytes("session-1", Buffer.from("é", "utf8").subarray(0, 1));
        if (teardown === "disconnect") {
          s.emitDisconnect("session-1", "Port closed");
        } else {
          s.pty.markShuttingDown("bye");
        }

        expect(reacted, teardown).toEqual([REPLACEMENT]);
        expect(s.writePort, teardown).not.toHaveBeenCalled();
        s.pty.dispose();
      }
    });

    /**
     * serialCommands delivers an auto-trigger macro as handleInput(text, "macro")
     * from MacroAutoTrigger's setTimeout(0), i.e. after the output it matched.
     * In a disconnected Standard tab a key press closes the tab; a macro must not
     * count as one.
     */
    function autoTriggerOn(pattern: RegExp, fired: string[]) {
      return (text: string, pty: SerialPty): void => {
        if (!pattern.test(text)) return;
        setTimeout(() => {
          fired.push(text);
          pty.handleInput("reply\r", "macro");
        }, 0);
      };
    }

    it("an auto-trigger macro matching the U+FFFD tail of a lost port is dropped: the tab stays open until a real key press", async () => {
      const fired: string[] = [];
      const s = setup({ onOutput: autoTriggerOn(/[^\x00-\x7f]/, fired) });
      const closed = vi.fn();
      s.pty.onDidClose(closed);
      s.pty.open();
      await flushAsync();

      // Two bytes of "€", then the port is lost.
      s.emitBytes("session-1", Buffer.from("€", "utf8").subarray(0, 2));
      s.emitDisconnect("session-1", "Port closed");
      await new Promise((resolve) => setTimeout(resolve, 5));

      expect(fired).toEqual([REPLACEMENT]);
      expect(closed).not.toHaveBeenCalled();
      expect(s.closePort).not.toHaveBeenCalled();
      expect(s.writePort).not.toHaveBeenCalled();
      expect(s.pty.getInputState().status).toBe("disconnected");

      s.pty.handleInput("x");
      expect(closed).toHaveBeenCalledTimes(1);
    });

    it("an auto-trigger macro for a prompt that arrived in the same tick as the disconnect is dropped, not taken as a key press", async () => {
      const fired: string[] = [];
      const s = setup({ onOutput: autoTriggerOn(/Password:/, fired) });
      const closed = vi.fn();
      s.pty.onDidClose(closed);
      s.pty.open();
      await flushAsync();

      s.emitData("session-1", "Password: ");
      s.emitDisconnect("session-1", "Port closed");
      await new Promise((resolve) => setTimeout(resolve, 5));

      expect(fired).toEqual(["Password: "]);
      expect(closed).not.toHaveBeenCalled();
      expect(s.writePort).not.toHaveBeenCalled();
      expect(s.pty.getInputState().status).toBe("disconnected");
    });

    it("on shutdown, the held tail goes out before the input-state change, the macro pause, the transcript flush and the shutdown banner", async () => {
      const s = setup();
      s.pty.open();
      await flushAsync();
      s.events.length = 0;

      s.emitBytes("session-1", Buffer.from("\u{1f600}", "utf8").subarray(0, 3));
      expect(s.events).toEqual([]);

      s.pty.markShuttingDown("bye");

      expect(s.events).toEqual([
        'transcript.write "\ufffd"',
        'output "\ufffd"',
        "render U+FFFD",
        "state stopped",
        "pause",
        "transcript.flush",
        "banner"
      ]);
      s.pty.dispose();
    });

    it("a port error notice does not end the decoder: the rest of the character still completes it", async () => {
      const s = setup();
      s.pty.open();
      await flushAsync();
      s.writes.length = 0;

      const euro = Buffer.from("€", "utf8");
      s.emitBytes("session-1", euro.subarray(0, 1));
      s.emitError("session-1", "framing error");
      s.emitBytes("session-1", euro.subarray(1));

      expect(s.observed).toEqual(["€"]);
      expect(s.transcriptText()).toBe("€");
      expect(s.writes).toEqual(["\r\n[Nexus Serial Error] framing error\r\n", "€"]);
      s.pty.dispose();
    });

    it("closing a live tab drops a held partial character instead of recording it as U+FFFD", async () => {
      const s = setup();
      s.pty.open();
      await flushAsync();
      s.writes.length = 0;

      s.emitBytes("session-1", Buffer.from("\u{1f600}", "utf8").subarray(0, 2));
      s.pty.dispose();

      expect(s.transcript.write).not.toHaveBeenCalled();
      expect(s.logger.logOutput).not.toHaveBeenCalled();
      expect(s.observed).toEqual([]);
      expect(s.writes.join("")).not.toContain(REPLACEMENT);
      expect(s.transcript.close).toHaveBeenCalledTimes(1);
    });
  });
});
