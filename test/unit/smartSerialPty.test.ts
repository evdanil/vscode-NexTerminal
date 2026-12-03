import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SmartSerialPty,
  type SmartFollowPromptInput,
  type SmartFollowPromptResult,
  type SmartSerialPtyCallbacks,
  type SmartSerialTransport
} from "../../src/services/serial/smartSerialPty";
import { ScriptOutputBuffer } from "../../src/services/scripts/scriptOutputBuffer";
import { outputBufferObserver } from "../../src/services/scripts/sessionOutputCapture";
import type { SerialProfile } from "../../src/models/config";
import type { OpenPortParams, SerialPortInfo } from "../../src/services/serial/protocol";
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

function makeProfile(overrides: Partial<SerialProfile> = {}): SerialProfile {
  return {
    id: "sp1",
    name: "Cisco Console",
    path: "COM5",
    baudRate: 115200,
    dataBits: 8,
    stopBits: 1,
    parity: "none",
    rtscts: false,
    mode: "smartFollow",
    ...overrides
  };
}

function createTransport(options: {
  listPorts: () => Promise<SerialPortInfo[]>;
  openPort: (params: OpenPortParams, sessionId?: string) => Promise<string>;
}): {
  transport: SmartSerialTransport;
  openPort: ReturnType<typeof vi.fn>;
  closePort: ReturnType<typeof vi.fn>;
  emitData: (sessionId: string, payload: string) => void;
  emitBytes: (sessionId: string, data: Buffer) => void;
  emitError: (sessionId: string, message: string) => void;
  emitDisconnect: (sessionId: string, reason: string) => void;
  dataListenerCount: () => number;
} {
  const dataListeners = new Set<DataListener>();
  const errorListeners = new Set<ErrorListener>();
  const disconnectListeners = new Set<DisconnectListener>();
  const openPort = vi.fn(options.openPort);
  const closePort = vi.fn(async () => {});

  const transport: SmartSerialTransport = {
    listPorts: vi.fn(options.listPorts),
    openPort,
    writePort: vi.fn(async () => {}),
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
    openPort,
    closePort,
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
    dataListenerCount: () => dataListeners.size
  };
}

interface TestHarness {
  callbacks: SmartSerialPtyCallbacks;
  spies: {
    onClosed: ReturnType<typeof vi.fn>;
    onTransportSessionChanged: ReturnType<typeof vi.fn>;
    onResolvedPort: ReturnType<typeof vi.fn>;
    onStateChanged: ReturnType<typeof vi.fn>;
    onFatalError: ReturnType<typeof vi.fn>;
    getBusyPaths: ReturnType<typeof vi.fn>;
    promptPortChoice: ReturnType<typeof vi.fn>;
    onActivePortChanged: ReturnType<typeof vi.fn>;
  };
  busyPaths: Set<string>;
  pickerScript: SmartFollowPromptResult[];
  pickerInputs: SmartFollowPromptInput[];
}

function makeCallbacks(
  opts: { busyPaths?: Set<string>; pickerScript?: SmartFollowPromptResult[] } = {}
): TestHarness {
  const busyPaths = opts.busyPaths ?? new Set<string>();
  const pickerScript = opts.pickerScript ?? [];
  const pickerInputs: SmartFollowPromptInput[] = [];

  const onClosed = vi.fn();
  const onTransportSessionChanged = vi.fn();
  const onResolvedPort = vi.fn();
  const onStateChanged = vi.fn();
  const onFatalError = vi.fn();
  const onActivePortChanged = vi.fn();
  const getBusyPaths = vi.fn(() => new Set(busyPaths));
  const promptPortChoice = vi.fn(async (input: SmartFollowPromptInput) => {
    pickerInputs.push(input);
    if (pickerScript.length === 0) {
      return { kind: "wait" } as SmartFollowPromptResult;
    }
    return pickerScript.shift()!;
  });

  const callbacks: SmartSerialPtyCallbacks = {
    onClosed,
    onTransportSessionChanged,
    onResolvedPort,
    onStateChanged,
    onFatalError,
    getBusyPaths,
    promptPortChoice,
    onActivePortChanged
  };

  return {
    callbacks,
    spies: {
      onClosed,
      onTransportSessionChanged,
      onResolvedPort,
      onStateChanged,
      onFatalError,
      getBusyPaths,
      promptPortChoice,
      onActivePortChanged
    },
    busyPaths,
    pickerScript,
    pickerInputs
  };
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve();
  }
}

const noopLogger = () => ({ log: vi.fn(), close: vi.fn() }) as any;

describe("SmartSerialPty", () => {
  it("resumes Smart Follow after a guarded missing-session failure without retrying the payload", async () => {
    vi.useFakeTimers();
    let connection = 0;
    const { transport, openPort } = createTransport({ listPorts: async () => [{ path: "COM5" }], openPort: async () => `physical-${++connection}` });
    const { callbacks, spies } = makeCallbacks();
    const pty = new SmartSerialPty(transport, makeProfile(), callbacks, noopLogger());
    try {
      pty.open(); await flushAsync(); pty.setDedicatedInputEnabled(true);
      const epoch = pty.getInputState().connectionEpoch;
      const states: string[] = [];
      pty.onDidChangeInputState((state) => states.push(state.status));
      const error = new Error("unknown serial session physical-1");
      vi.mocked(transport.writePort).mockRejectedValueOnce(error);
      await expect(pty.sendUserInput("retained draft\r", epoch)).rejects.toBe(error);
      expect(pty.getInputState()).toMatchObject({ connected: false, status: "waiting" });
      expect(states).toEqual(["waiting"]);
      expect(spies.onTransportSessionChanged).toHaveBeenLastCalledWith(undefined);
      expect(spies.onStateChanged).toHaveBeenLastCalledWith("waiting");
      expect(pty.getInputState().connectionEpoch).not.toBe(epoch);
      expect(transport.writePort).toHaveBeenCalledExactlyOnceWith("physical-1", Buffer.from("retained draft\r"));
      await expect(pty.sendUserInput("waiting", pty.getInputState().connectionEpoch)).rejects.toThrow(/waiting/i);
      await vi.advanceTimersByTimeAsync(2000); await flushAsync();
      expect(openPort).toHaveBeenCalledTimes(2);
      expect(pty.getInputState()).toMatchObject({ connected: true, dedicatedInputEnabled: true });
      expect(transport.writePort).toHaveBeenCalledTimes(1);
      await expect(pty.sendUserInput("stale draft", epoch)).rejects.toThrow(/connection changed/i);
      await pty.sendUserInput("reviewed send\r", pty.getInputState().connectionEpoch);
      expect(transport.writePort).toHaveBeenLastCalledWith("physical-2", Buffer.from("reviewed send\r"));
      expect(transport.writePort).toHaveBeenCalledTimes(2);
    } finally { pty.dispose(); }
  });

  it("does not disconnect a replacement generation when an old guarded write rejects for the same session ID", async () => {
    vi.useFakeTimers();
    const { transport, openPort, emitDisconnect } = createTransport({ listPorts: async () => [{ path: "COM5" }], openPort: async () => "physical" });
    const pty = new SmartSerialPty(transport, makeProfile(), makeCallbacks().callbacks, noopLogger());
    try {
      pty.open(); await flushAsync();
      let rejectWrite!: (error: Error) => void;
      vi.mocked(transport.writePort).mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectWrite = reject; }));
      const pending = pty.sendUserInput("old payload", pty.getInputState().connectionEpoch);
      const oldError = new Error("unknown serial session physical");
      const refused = expect(pending).rejects.toBe(oldError);
      emitDisconnect("physical", "worker restarted");
      await vi.advanceTimersByTimeAsync(2000); await flushAsync();
      expect(openPort).toHaveBeenCalledTimes(2);
      const replacement = pty.getInputState();
      expect(replacement.connected).toBe(true);
      const changes = vi.fn(); pty.onDidChangeInputState(changes);
      rejectWrite(oldError); await refused;
      expect(pty.getInputState()).toEqual(replacement);
      expect(changes).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect(transport.writePort).toHaveBeenCalledExactlyOnceWith("physical", Buffer.from("old payload"));
      await pty.sendUserInput("new payload", replacement.connectionEpoch);
      expect(transport.writePort).toHaveBeenLastCalledWith("physical", Buffer.from("new payload"));
    } finally { pty.dispose(); }
  });

  it.each(["inputState", "transportChanged", "name", "activePort", "resolvedPort", "stateChanged", "openingData"].flatMap((trigger) =>
    ["dispose", "shutdown"].map((loss) => ({ trigger, loss }))))(
    "does not restore Smart Follow registration after $trigger requests $loss", async ({ trigger, loss }) => {
      const events: string[] = [];
      let stopped = false;
      let physical = "physical";
      const fixture = createTransport({ listPorts: async () => [{ path: "COM5" }], openPort: async () => "physical" });
      const interrupt = (): void => {
        if (stopped) return;
        stopped = true;
        events.push("stop");
        if (loss === "dispose") pty.dispose(); else pty.markShuttingDown("shutdown");
      };
      const { callbacks } = makeCallbacks();
      callbacks.onTransportSessionChanged = (id) => { if (id) { events.push("transport"); if (trigger === "transportChanged") interrupt(); } };
      callbacks.onActivePortChanged = (path) => { if (path) { events.push("path"); if (trigger === "activePort") interrupt(); } };
      callbacks.onResolvedPort = () => { events.push("resolved"); if (trigger === "resolvedPort") interrupt(); };
      callbacks.onStateChanged = (state) => { events.push(`registered:${state}`); if (trigger === "stateChanged") interrupt(); };
      callbacks.onClosed = () => { events.push("unregistered"); };
      callbacks.onDataReceived = () => { events.push("data"); if (trigger === "openingData") interrupt(); };
      const pty = new SmartSerialPty(fixture.transport, makeProfile(), callbacks, noopLogger());
      fixture.transport.openPort = vi.fn(async (_options, openingId) => {
        if (trigger === "openingData") { physical = openingId!; fixture.emitData(physical, "buffered"); }
        return physical;
      });
      pty.onDidChangeInputState((state) => {
        events.push(state.status);
        if (state.connected && trigger === "inputState") interrupt();
      });
      pty.onDidChangeName(() => { if (trigger === "name" && pty.getInputState().connected) interrupt(); });
      pty.open(); await flushAsync();
      expect(stopped).toBe(true);
      const afterStop = events.slice(events.indexOf("stop") + 1);
      for (const positive of ["transport", "path", "resolved", "registered:connected", "registered:waiting", "connected"]) expect(afterStop).not.toContain(positive);
      expect(pty.getInputState().status).toBe(loss === "dispose" ? "closed" : "stopped");
      expect(fixture.closePort).toHaveBeenCalledTimes(loss === "dispose" ? 1 : 0);
      if (loss === "dispose") expect(fixture.closePort).toHaveBeenCalledWith(physical);
      pty.dispose();
    });

  it("does not register a waiting session or restart polling after a waiting listener disposes it", async () => {
    vi.useFakeTimers();
    const { transport } = createTransport({ listPorts: async () => [], openPort: async () => "physical" });
    const { callbacks, spies } = makeCallbacks();
    const pty = new SmartSerialPty(transport, makeProfile(), callbacks, noopLogger());
    pty.onDidChangeInputState((state) => { if (state.status === "waiting") pty.dispose(); });
    pty.open(); await flushAsync();
    expect(spies.onClosed).toHaveBeenCalledOnce();
    expect(spies.onStateChanged).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(pty.getInputState().status).toBe("closed");
  });

  it("does not publish stopped-session callbacks after a stopped listener disposes it", async () => {
    const { transport, closePort } = createTransport({
      listPorts: async () => { throw new Error("serialport module not installed"); },
      openPort: async () => "physical"
    });
    const { callbacks, spies } = makeCallbacks();
    const pty = new SmartSerialPty(transport, makeProfile(), callbacks, noopLogger());
    pty.onDidChangeInputState((state) => { if (state.status === "stopped") pty.dispose(); });
    pty.open(); await flushAsync();
    expect(spies.onClosed).toHaveBeenCalledOnce();
    expect(spies.onStateChanged).not.toHaveBeenCalled();
    expect(spies.onFatalError).not.toHaveBeenCalled();
    expect(closePort).not.toHaveBeenCalled();
    expect(pty.getInputState().status).toBe("closed");
  });

  it("rejects acknowledgement after reconnecting to the same port without retrying", async () => {
    vi.useFakeTimers();
    let next = 0;
    const { transport, emitDisconnect } = createTransport({ listPorts: async () => [{ path: "COM5" }], openPort: async () => `physical-${++next}` });
    const pty = new SmartSerialPty(transport, makeProfile(), makeCallbacks().callbacks, noopLogger());
    pty.open(); await flushAsync();
    let complete!: () => void;
    vi.mocked(transport.writePort).mockImplementationOnce(() => new Promise<void>((resolve) => { complete = resolve; }));
    const sending = pty.sendUserInput("pending", pty.getInputState().connectionEpoch);
    const refused = expect(sending).rejects.toThrow(/connection changed|delivery/i);
    emitDisconnect("physical-1", "removed"); await vi.advanceTimersByTimeAsync(2000); await flushAsync();
    expect(pty.getInputState().connected).toBe(true);
    complete(); await refused;
    expect(transport.writePort).toHaveBeenCalledExactlyOnceWith("physical-1", Buffer.from("pending"));
    pty.dispose();
  });

  describe("terminal input write failures (#367)", () => {
    const STALE_MESSAGES = ["unknown serial session physical-1", "driver write failed"];

    // A keystroke's write to a port that is then lost settles after Smart Follow
    // has reattached. The reattach may reuse the session ID (the transport
    // contract does not forbid it), so the ID alone cannot tell old from new.
    it.each([
      { ids: "a new session ID", reattachId: "physical-2" },
      { ids: "the same session ID", reattachId: "physical-1" }
    ].flatMap((sample) => STALE_MESSAGES.map((message) => ({ ...sample, message }))))(
      "a late $message from a write to the lost port leaves the reattachment on $ids untouched", async ({ reattachId, message }) => {
        vi.useFakeTimers();
        const ids = ["physical-1", reattachId];
        const { transport, openPort, emitDisconnect } = createTransport({ listPorts: async () => [{ path: "COM5" }], openPort: async () => ids.shift()! });
        const { callbacks, spies } = makeCallbacks();
        const logger = noopLogger();
        const pty = new SmartSerialPty(transport, makeProfile(), callbacks, logger);
        try {
          pty.open(); await flushAsync();
          let rejectWrite!: (error: Error) => void;
          vi.mocked(transport.writePort).mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectWrite = reject; }));
          pty.handleInput("show version\r");
          emitDisconnect("physical-1", "unplugged");
          await vi.advanceTimersByTimeAsync(2000); await flushAsync();
          expect(openPort).toHaveBeenCalledTimes(2);
          const reattached = pty.getInputState();
          expect(reattached).toMatchObject({ connected: true, status: "connected", path: "COM5" });
          const writes: string[] = [];
          pty.onDidWrite((text) => writes.push(text));
          const changes = vi.fn(); pty.onDidChangeInputState(changes);
          spies.onTransportSessionChanged.mockClear(); spies.onStateChanged.mockClear();

          rejectWrite(new Error(message)); await flushAsync();

          expect(pty.getInputState()).toEqual(reattached);
          expect(changes).not.toHaveBeenCalled();
          expect(spies.onTransportSessionChanged).not.toHaveBeenCalled();
          expect(spies.onStateChanged).not.toHaveBeenCalled();
          expect(vi.getTimerCount()).toBe(0);
          expect(writes).toEqual([]);
          expect(logger.log).toHaveBeenCalledWith(`smart serial write failed ${message} (earlier connection, ignored)`);
          pty.handleInput("x");
          expect(transport.writePort).toHaveBeenLastCalledWith(reattachId, Buffer.from("x"));
        } finally { pty.dispose(); }
      });

    // The same late failure can also settle before any reattach, while Smart
    // Follow is still waiting for the port: the loss is already announced, and
    // the failure must not announce it again or report an error against it.
    it.each(STALE_MESSAGES)(
      "a late %s from a write to the lost port leaves Smart Follow waiting as it was", async (message) => {
        vi.useFakeTimers();
        let ports: SerialPortInfo[] = [{ path: "COM5" }];
        const { transport, openPort, emitDisconnect } = createTransport({ listPorts: async () => ports, openPort: async () => "physical-1" });
        const { callbacks, spies } = makeCallbacks();
        const logger = noopLogger();
        const pty = new SmartSerialPty(transport, makeProfile(), callbacks, logger);
        try {
          pty.open(); await flushAsync();
          let rejectWrite!: (error: Error) => void;
          vi.mocked(transport.writePort).mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectWrite = reject; }));
          pty.handleInput("show version\r");
          ports = [];
          emitDisconnect("physical-1", "unplugged");
          await flushAsync();
          const waiting = pty.getInputState();
          expect(waiting).toMatchObject({ connected: false, status: "waiting" });
          const writes: string[] = [];
          pty.onDidWrite((text) => writes.push(text));
          const changes = vi.fn(); pty.onDidChangeInputState(changes);
          spies.onTransportSessionChanged.mockClear(); spies.onStateChanged.mockClear();

          rejectWrite(new Error(message)); await flushAsync();

          expect(pty.getInputState()).toEqual(waiting);
          expect(changes).not.toHaveBeenCalled();
          expect(spies.onTransportSessionChanged).not.toHaveBeenCalled();
          expect(spies.onStateChanged).not.toHaveBeenCalled();
          expect(writes).toEqual([]);
          expect(logger.log).toHaveBeenCalledWith(`smart serial write failed ${message} (earlier connection, ignored)`);
          expect(openPort).toHaveBeenCalledTimes(1);
        } finally { pty.dispose(); }
      });

    it("a missing session on the current connection still detaches it and waits for the port", async () => {
      vi.useFakeTimers();
      let next = 0;
      const { transport, openPort } = createTransport({ listPorts: async () => [{ path: "COM5" }], openPort: async () => `physical-${++next}` });
      const { callbacks, spies } = makeCallbacks();
      const logger = noopLogger();
      const pty = new SmartSerialPty(transport, makeProfile(), callbacks, logger);
      try {
        pty.open(); await flushAsync();
        const epoch = pty.getInputState().connectionEpoch;
        const writes: string[] = [];
        pty.onDidWrite((text) => writes.push(text));
        vi.mocked(transport.writePort).mockRejectedValueOnce(new Error("unknown serial session physical-1"));
        pty.handleInput("x"); await flushAsync();
        expect(logger.log).toHaveBeenCalledWith("smart serial write failed unknown serial session physical-1");
        expect(logger.log).not.toHaveBeenCalledWith(expect.stringContaining("earlier connection"));
        expect(pty.getInputState()).toMatchObject({ connected: false, status: "waiting" });
        expect(pty.getInputState().connectionEpoch).not.toBe(epoch);
        expect(spies.onTransportSessionChanged).toHaveBeenLastCalledWith(undefined);
        expect(writes.join("")).toContain("Port COM5 disconnected");
        expect(writes.join("")).not.toContain("[Nexus Serial Error]");
        await vi.advanceTimersByTimeAsync(2000); await flushAsync();
        expect(openPort).toHaveBeenCalledTimes(2);
        expect(pty.getInputState()).toMatchObject({ connected: true, status: "connected" });
      } finally { pty.dispose(); }
    });

    it("any other write error on the current connection shows its notice and keeps the port", async () => {
      const { transport } = createTransport({ listPorts: async () => [{ path: "COM5" }], openPort: async () => "physical-1" });
      const logger = noopLogger();
      const pty = new SmartSerialPty(transport, makeProfile(), makeCallbacks().callbacks, logger);
      try {
        pty.open(); await flushAsync();
        const connected = pty.getInputState();
        const writes: string[] = [];
        pty.onDidWrite((text) => writes.push(text));
        vi.mocked(transport.writePort).mockRejectedValueOnce(new Error("driver write failed"));
        pty.handleInput("x"); await flushAsync();
        expect(logger.log).toHaveBeenCalledWith("smart serial write failed driver write failed");
        expect(logger.log).not.toHaveBeenCalledWith(expect.stringContaining("earlier connection"));
        expect(writes).toEqual(["\r\n[Nexus Serial Error] driver write failed\r\n"]);
        expect(pty.getInputState()).toEqual(connected);
      } finally { pty.dispose(); }
    });
  });

  it("announces connection only with a live transport and cannot revive disposed profile-resolution work", async () => {
    const { transport } = createTransport({ listPorts: async () => [{ path: "COM5" }], openPort: async () => "physical" });
    const { callbacks, spies } = makeCallbacks();
    let resolved!: () => void;
    callbacks.onResolvedPort = () => new Promise<void>((resolve) => { resolved = resolve; });
    const pty = new SmartSerialPty(transport, makeProfile(), callbacks, noopLogger());
    const states: string[] = [];
    pty.onDidChangeInputState((state) => {
      states.push(state.status);
      if (state.connected) void pty.sendUserInput("ready", state.connectionEpoch);
    });
    pty.open(); await flushAsync();
    expect(transport.writePort).toHaveBeenCalledExactlyOnceWith("physical", Buffer.from("ready"));
    pty.dispose(); const closedAt = states.length;
    resolved(); await flushAsync();
    expect(states.slice(closedAt)).not.toContain("connected");
    expect(spies.onStateChanged).not.toHaveBeenCalledWith("connected");
    expect(pty.getInputState().status).toBe("closed");
  });

  it("guards composer/native/macro input and invalidates epochs across the same port", async () => {
    vi.useFakeTimers();
    let next = 0;
    const { transport, emitDisconnect } = createTransport({ listPorts: async () => [{ path: "COM5" }], openPort: async () => `session-${++next}` });
    const { callbacks } = makeCallbacks();
    const onDedicatedInput = vi.fn();
    callbacks.onDedicatedInput = onDedicatedInput;
    const pty = new SmartSerialPty(transport, makeProfile(), callbacks, noopLogger());
    const states: ReturnType<typeof pty.getInputState>[] = [];
    pty.onDidChangeInputState((state) => { states.push(state); });
    pty.open(); await flushAsync();
    const epoch = pty.getInputState().connectionEpoch;
    expect(pty.getInputState()).toMatchObject({ connected: true, status: "connected", path: "COM5", dedicatedInputEnabled: false });
    pty.handleInput("x\r");
    expect(transport.writePort).toHaveBeenCalledExactlyOnceWith("session-1", Buffer.from("x\r"));
    vi.mocked(transport.writePort).mockClear();
    pty.setDedicatedInputEnabled(true);
    pty.handleInput("\x1b[I"); expect(onDedicatedInput).not.toHaveBeenCalled();
    pty.handleInput("x"); pty.handleInput("y");
    expect(onDedicatedInput).toHaveBeenCalledTimes(1);
    expect(transport.writePort).not.toHaveBeenCalled();
    pty.handleInput("macro\r\n", "macro");
    expect(transport.writePort).toHaveBeenCalledExactlyOnceWith("session-1", Buffer.from("macro\r\n"));
    vi.mocked(transport.writePort).mockClear();
    pty.setInputBlocked(true);
    pty.handleInput("x"); pty.handleInput("macro", "macro");
    await expect(pty.sendUserInput("composer", epoch)).rejects.toThrow(/lock/i);
    expect(transport.writePort).not.toHaveBeenCalled();
    pty.writeProgrammatic("script");
    expect(transport.writePort).toHaveBeenCalledExactlyOnceWith("session-1", Buffer.from("script"));
    vi.mocked(transport.writePort).mockClear();
    pty.setInputBlocked(false);
    emitDisconnect("session-1", "unplug");
    expect(pty.getInputState().status).toBe("waiting");
    await expect(pty.sendUserInput("waiting", pty.getInputState().connectionEpoch)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(2000); await flushAsync();
    expect(pty.getInputState().connected).toBe(true);
    expect(pty.getInputState().connectionEpoch).not.toBe(epoch);
    await expect(pty.sendUserInput("stale", epoch)).rejects.toThrow();
    expect(transport.writePort).not.toHaveBeenCalled();
    let complete!: () => void;
    vi.mocked(transport.writePort).mockImplementationOnce(() => new Promise<void>((resolve) => { complete = resolve; }));
    let acknowledged = false;
    const sending = pty.sendUserInput("ack", pty.getInputState().connectionEpoch).then(() => { acknowledged = true; });
    await flushAsync(); expect(acknowledged).toBe(false);
    complete(); await sending;
    vi.mocked(transport.writePort).mockRejectedValueOnce(new Error("driver failed"));
    await expect(pty.sendUserInput("fail", pty.getInputState().connectionEpoch)).rejects.toThrow("driver failed");
    vi.mocked(transport.writePort).mockClear();
    pty.markShuttingDown("shutdown");
    expect(pty.getInputState().status).toBe("stopped");
    await expect(pty.sendUserInput("stopped", pty.getInputState().connectionEpoch)).rejects.toThrow();
    pty.dispose();
    expect(pty.getInputState().status).toBe("closed");
    await expect(pty.sendUserInput("closed", pty.getInputState().connectionEpoch)).rejects.toThrow();
    expect(transport.writePort).not.toHaveBeenCalled();
    expect(states.some((state) => state.inputLocked)).toBe(true);
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    { highlighting: false, split: false },
    { highlighting: false, split: true },
    { highlighting: true, split: false },
    { highlighting: true, split: true }
  ].flatMap((sample) => [false, true].map((dedicated) => ({ ...sample, dedicated }))))("preserves serial line endings (highlighting=$highlighting, split=$split, dedicated=$dedicated)", async ({ highlighting, split, dedicated }) => {
    const { transport, emitData } = createTransport({
      listPorts: async () => [{ path: "COM5", serialNumber: "ABC123" }],
      openPort: async () => "session-1"
    });
    const writes: string[] = [];
    const observed: string[] = [];
    const transcript: string[] = [];
    const pty = new SmartSerialPty(
      transport,
      makeProfile(),
      makeCallbacks().callbacks,
      noopLogger(),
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

  it("connects silently when the preferred port is present and not busy", async () => {
    const { transport, openPort } = createTransport({
      listPorts: async () => [{ path: "COM5", serialNumber: "ABC123" }],
      openPort: async () => "session-1"
    });
    const harness = makeCallbacks();

    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
    pty.open();
    await flushAsync();

    expect(openPort).toHaveBeenCalledTimes(1);
    expect(openPort).toHaveBeenCalledWith(expect.objectContaining({ path: "COM5" }), expect.any(String));
    expect(harness.spies.promptPortChoice).not.toHaveBeenCalled();
    expect(harness.spies.onActivePortChanged).toHaveBeenLastCalledWith("COM5");
    expect(harness.spies.onStateChanged).toHaveBeenCalledWith("connected");

    pty.dispose();
  });

  it("captures data notifications delivered before the openPort response", async () => {
    let resolveOpen: ((sessionId: string) => void) | undefined;
    let openingSessionId = "";
    const { transport, openPort, emitData } = createTransport({
      listPorts: async () => [{ path: "COM5" }],
      openPort: (_params, sessionId) => {
        openingSessionId = sessionId ?? "";
        return new Promise<string>((resolve) => {
          resolveOpen = resolve;
        });
      }
    });
    const harness = makeCallbacks();
    const writes: string[] = [];
    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
    pty.onDidWrite((chunk) => writes.push(chunk));

    pty.open();
    await flushAsync();
    expect(openPort).toHaveBeenCalledTimes(1);

    emitData(openingSessionId, "early output");
    resolveOpen!(openingSessionId);
    await flushAsync();

    expect(writes.join("")).toContain("early output");
    pty.dispose();
  });

  it("bounds data buffered while openPort is pending", async () => {
    let resolveOpen: ((sessionId: string) => void) | undefined;
    let openingSessionId = "";
    const { transport, openPort, emitData } = createTransport({
      listPorts: async () => [{ path: "COM5" }],
      openPort: (_params, sessionId) => {
        openingSessionId = sessionId ?? "";
        return new Promise<string>((resolve) => {
          resolveOpen = resolve;
        });
      }
    });
    const harness = makeCallbacks();
    const writes: string[] = [];
    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
    pty.onDidWrite((chunk) => writes.push(chunk));

    pty.open();
    await flushAsync();
    expect(openPort).toHaveBeenCalledTimes(1);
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
    let resolveOpen: ((sessionId: string) => void) | undefined;
    let openingSessionId = "";
    const { transport, openPort, emitData } = createTransport({
      listPorts: async () => [{ path: "COM5" }],
      openPort: (_params, sessionId) => {
        openingSessionId = sessionId ?? "";
        return new Promise<string>((resolve) => {
          resolveOpen = resolve;
        });
      }
    });
    const harness = makeCallbacks();
    const writes: string[] = [];
    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
    pty.onDidWrite((chunk) => writes.push(chunk));

    pty.open();
    await flushAsync();
    expect(openPort).toHaveBeenCalledTimes(1);
    emitData(openingSessionId, "opening output");
    for (let index = 0; index < 80; index += 1) {
      emitData("other-session", `foreign-${index}:` + "x".repeat(1024));
    }
    resolveOpen!(openingSessionId);
    await flushAsync();

    expect(writes.join("")).toContain("opening output");
    pty.dispose();
  });

  it("releases its opening data subscription when disposed before openPort responds", async () => {
    let resolveOpen: ((sessionId: string) => void) | undefined;
    let openingSessionId = "";
    const { transport, closePort, emitData, openPort, dataListenerCount } = createTransport({
      listPorts: async () => [{ path: "COM5" }],
      openPort: (_params, sessionId) => {
        openingSessionId = sessionId ?? "";
        return new Promise<string>((resolve) => {
          resolveOpen = resolve;
        });
      }
    });
    const harness = makeCallbacks();
    const writes: string[] = [];
    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
    pty.onDidWrite((chunk) => writes.push(chunk));

    pty.open();
    await flushAsync();
    expect(openPort).toHaveBeenCalledTimes(1);
    expect(dataListenerCount()).toBe(1);
    emitData(openingSessionId, "must be discarded");
    pty.dispose();
    expect(dataListenerCount()).toBe(0);
    resolveOpen!(openingSessionId);
    await flushAsync();

    expect(closePort).toHaveBeenCalledWith(openingSessionId);
    expect(writes.join("")).not.toContain("must be discarded");
  });

  it("prompts a picker when a single non-hint port is available and connects on user selection", async () => {
    const com9: SerialPortInfo = { path: "COM9", vendorId: "1111", productId: "2222", serialNumber: "ABC123" };
    const { transport, openPort } = createTransport({
      listPorts: async () => [com9],
      openPort: async (params) => {
        if (params.path === "COM5") {
          throw new Error("Port COM5 not found. Check that the device is connected and the port name is correct.");
        }
        return "session-1";
      }
    });
    const harness = makeCallbacks({ pickerScript: [{ kind: "connect", port: com9 }] });
    const writes: string[] = [];

    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
    pty.onDidWrite((chunk) => writes.push(chunk));

    pty.open();
    await flushAsync();

    expect(harness.spies.promptPortChoice).toHaveBeenCalledTimes(1);
    expect(harness.pickerInputs[0]).toMatchObject({
      preferredPath: "COM5",
      preferredStatus: "missing",
      hasHint: false,
      hintMatches: [],
      otherCandidates: [com9],
      reason: "initial"
    });
    expect(openPort).toHaveBeenCalledWith(expect.objectContaining({ path: "COM9" }), expect.any(String));
    expect(harness.spies.onActivePortChanged).toHaveBeenLastCalledWith("COM9");
    expect(harness.spies.onResolvedPort).toHaveBeenCalledWith("COM9", expect.objectContaining({ serialNumber: "ABC123" }));
    expect(writes.join("")).toContain("Preferred port updated from COM5 to COM9");

    pty.dispose();
  });

  it("silently reattaches to a hint-matching port without prompting", async () => {
    vi.useFakeTimers();
    let currentPorts: SerialPortInfo[] = [{ path: "COM5", serialNumber: "ABC123" }];
    let opens = 0;
    const { transport, emitDisconnect, openPort } = createTransport({
      listPorts: async () => currentPorts,
      openPort: async (params) => {
        opens += 1;
        if (opens === 1 && params.path === "COM5") {
          return "session-1";
        }
        if (params.path === "COM5") {
          throw new Error("Port COM5 not found. Check that the device is connected and the port name is correct.");
        }
        return "session-2";
      }
    });
    const harness = makeCallbacks();
    const writes: string[] = [];

    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
    pty.onDidWrite((chunk) => writes.push(chunk));

    pty.open();
    await flushAsync();

    emitDisconnect("session-1", "Port closed");
    expect(writes.join("")).toContain("waiting for it or a safe replacement");

    currentPorts = [{ path: "COM9", serialNumber: "ABC123" }];
    await vi.advanceTimersByTimeAsync(2000);
    await flushAsync();

    expect(openPort).toHaveBeenNthCalledWith(2, expect.objectContaining({ path: "COM9" }), expect.any(String));
    expect(harness.spies.promptPortChoice).not.toHaveBeenCalled();
    expect(harness.spies.onTransportSessionChanged).toHaveBeenLastCalledWith("session-2");
    expect(writes.join("")).toContain("Preferred port updated from COM5 to COM9");

    pty.dispose();
  });

  it("resets terminal modes on disconnect and again before the reattach banner", async () => {
    vi.useFakeTimers();
    let opens = 0;
    const { transport, emitDisconnect } = createTransport({
      listPorts: async () => [{ path: "COM5", serialNumber: "ABC123" }],
      openPort: async () => `session-${++opens}`
    });
    const harness = makeCallbacks();
    const writes: string[] = [];
    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
    pty.onDidWrite((chunk) => writes.push(chunk));
    pty.open();
    await flushAsync();
    writes.length = 0;

    emitDisconnect("session-1", "Port closed");
    const afterDisconnect = writes.join("");
    expect(afterDisconnect).toContain(RESET_INTERACTIVE_MODES);
    expect(afterDisconnect.indexOf(RESET_INTERACTIVE_MODES)).toBeLessThan(afterDisconnect.indexOf("waiting for it"));
    expect(afterDisconnect).not.toContain("1049");

    writes.length = 0;
    await vi.advanceTimersByTimeAsync(2000);
    await flushAsync();
    const afterReattach = writes.join("");
    expect(afterReattach).toContain("Reattached");
    expect(afterReattach.indexOf(RESET_INTERACTIVE_MODES)).toBeGreaterThanOrEqual(0);
    expect(afterReattach.indexOf(RESET_INTERACTIVE_MODES)).toBeLessThan(afterReattach.indexOf("Reattached"));
    pty.dispose();
  });

  it("resets before the reattached device's first output, replayed or live, and not on the first connect", async () => {
    vi.useFakeTimers();
    let opens = 0;
    let emit: ((id: string, payload: string) => void) | undefined;
    const t = createTransport({
      listPorts: async () => [{ path: "COM5", serialNumber: "ABC123" }],
      openPort: async (_params, sessionId) => {
        opens += 1;
        if (opens === 2) {
          // Output that arrives while the port is still opening.
          emit!(sessionId ?? "", "\x1b[?1000h");
        }
        return sessionId ?? `session-${opens}`;
      }
    });
    emit = t.emitData;
    const writes: string[] = [];
    const pty = new SmartSerialPty(t.transport, makeProfile(), makeCallbacks().callbacks, noopLogger());
    pty.onDidWrite((chunk) => writes.push(chunk));
    pty.open();
    await flushAsync();
    expect(writes.join("")).not.toContain(RESET_INTERACTIVE_MODES);

    t.emitDisconnect((t.transport.openPort as ReturnType<typeof vi.fn>).mock.calls[0][1], "Port closed");
    writes.length = 0;
    await vi.advanceTimersByTimeAsync(2000);
    await flushAsync();
    const out = writes.join("");
    expect(out).toContain("\x1b[?1000h");
    expect(RESET_INTERACTIVE_MODES).toMatch(/\?[\d;]*\b1007\b[\d;]*l/);
    expect(out.indexOf(RESET_INTERACTIVE_MODES)).toBeGreaterThanOrEqual(0);
    expect(out.indexOf(RESET_INTERACTIVE_MODES)).toBeLessThan(out.indexOf("\x1b[?1000h"));
    pty.dispose();
  });

  it("a reattach drops the ANSI carries of the lost device before the replacement's replayed output", async () => {
    vi.useFakeTimers();
    let opens = 0;
    let emit: ((id: string, payload: string) => void) | undefined;
    const t = createTransport({
      listPorts: async () => [{ path: "COM5", serialNumber: "ABC123" }],
      openPort: async (_params, sessionId) => {
        opens += 1;
        if (opens === 2) {
          emit!(sessionId ?? "", "Password: "); // buffered while the port opens
        }
        return sessionId ?? `session-${opens}`;
      }
    });
    emit = t.emitData;
    const events: string[] = [];
    const transcript = {
      write: vi.fn((text: string) => events.push(`write:${text}`)),
      resetEscapeState: vi.fn(() => events.push("transcript-reset")),
      flush: vi.fn(),
      close: vi.fn()
    };
    const buffer = new ScriptOutputBuffer();
    const observer = {
      ...outputBufferObserver(buffer),
      onOutput: (text: string) => {
        events.push(`observe:${text}`);
        buffer.append(text);
      },
      onTransportReset: () => {
        events.push("observer-reset");
        buffer.resetEscapeState();
      }
    };
    const pty = new SmartSerialPty(
      t.transport,
      makeProfile(),
      makeCallbacks().callbacks,
      noopLogger(),
      transcript as never,
      undefined,
      observer
    );
    pty.open();
    await flushAsync();

    t.emitData((t.transport.openPort as ReturnType<typeof vi.fn>).mock.calls[0][1], "ok\x1bPunterminated payload");
    t.emitDisconnect((t.transport.openPort as ReturnType<typeof vi.fn>).mock.calls[0][1], "Port closed");
    events.length = 0;
    await vi.advanceTimersByTimeAsync(2000);
    await flushAsync();

    expect(events.indexOf("observer-reset")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("transcript-reset")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("observer-reset")).toBeLessThan(events.indexOf("observe:Password: "));
    expect(events.indexOf("transcript-reset")).toBeLessThan(events.indexOf("write:Password: "));
    expect(buffer.tail(40)).toBe("okPassword: ");
    pty.dispose();
  });

  it("markShuttingDown() resets terminal modes", async () => {
    vi.useFakeTimers();
    const { transport } = createTransport({
      listPorts: async () => [{ path: "COM5", serialNumber: "ABC123" }],
      openPort: async () => "session-1"
    });
    const pty = new SmartSerialPty(transport, makeProfile(), makeCallbacks().callbacks, noopLogger());
    const writes: string[] = [];
    pty.onDidWrite((s) => writes.push(s));
    pty.open();
    await flushAsync();
    writes.length = 0;
    pty.markShuttingDown("bye");
    expect(writes).toContain(RESET_INTERACTIVE_MODES);
  });

  it("prompts the picker when multiple fallback ports are available and stays silent on the next poll", async () => {
    vi.useFakeTimers();
    const ports: SerialPortInfo[] = [
      { path: "COM7", manufacturer: "FTDI" },
      { path: "COM8", manufacturer: "Prolific" }
    ];
    const { transport } = createTransport({
      listPorts: async () => ports,
      openPort: async () => {
        throw new Error("Port COM5 not found. Check that the device is connected and the port name is correct.");
      }
    });
    const harness = makeCallbacks();

    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
    pty.open();
    await flushAsync();

    expect(harness.spies.promptPortChoice).toHaveBeenCalledTimes(1);
    expect(harness.pickerInputs[0]).toMatchObject({
      otherCandidates: expect.arrayContaining([
        expect.objectContaining({ path: "COM7" }),
        expect.objectContaining({ path: "COM8" })
      ])
    });

    // Two more poll ticks with the same candidate set should not re-prompt.
    await vi.advanceTimersByTimeAsync(2000);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(2000);
    await flushAsync();
    expect(harness.spies.promptPortChoice).toHaveBeenCalledTimes(1);

    pty.dispose();
  });

  it("enters sticky stopped state when serial runtime is missing and keeps the tab open", async () => {
    vi.useFakeTimers();
    const { transport, openPort } = createTransport({
      listPorts: async () => {
        throw new Error("Cannot find module 'serialport'");
      },
      openPort: async () => "session-1"
    });
    const harness = makeCallbacks();
    const writes: string[] = [];
    const closes: number[] = [];

    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
    pty.onDidWrite((chunk) => writes.push(chunk));
    pty.onDidClose(() => closes.push(1));

    pty.open();
    await flushAsync();

    expect(openPort).not.toHaveBeenCalled(); // listPorts failed first → no open attempt
    expect(harness.spies.onClosed).not.toHaveBeenCalled();
    expect(closes).toHaveLength(0);
    expect(harness.spies.onFatalError).toHaveBeenCalledWith(expect.stringContaining("Serial runtime missing or incompatible"));
    expect(harness.spies.onActivePortChanged).toHaveBeenLastCalledWith(undefined);
    expect(writes.join("")).toContain("Serial runtime missing or incompatible");
    expect(writes.join("")).toContain("Close this terminal to exit");

    // Stopped state should not retry — advance the poll timer twice and assert no further work.
    const listCallsAfter = (transport.listPorts as ReturnType<typeof vi.fn>).mock.calls.length;
    await vi.advanceTimersByTimeAsync(2000);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(2000);
    await flushAsync();
    expect((transport.listPorts as ReturnType<typeof vi.fn>).mock.calls.length).toBe(listCallsAfter);
    expect(harness.spies.onClosed).not.toHaveBeenCalled();

    pty.dispose();
    expect(harness.spies.onClosed).toHaveBeenCalledTimes(1);
  });

  it("filters busy ports out of candidates and waits silently when none remain", async () => {
    const com7: SerialPortInfo = { path: "COM7" };
    const { transport } = createTransport({
      listPorts: async () => [com7],
      openPort: async () => {
        throw new Error("Port COM5 not found. Check that the device is connected and the port name is correct.");
      }
    });
    const harness = makeCallbacks({ busyPaths: new Set(["COM7"]) });

    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
    pty.open();
    await flushAsync();

    expect(harness.spies.promptPortChoice).not.toHaveBeenCalled();
    expect(harness.spies.getBusyPaths).toHaveBeenCalled();

    pty.dispose();
  });

  it("excludes busy ports from the picker and shows only free candidates", async () => {
    const com7: SerialPortInfo = { path: "COM7" };
    const com9: SerialPortInfo = { path: "COM9", manufacturer: "FTDI" };
    const { transport } = createTransport({
      listPorts: async () => [com7, com9],
      openPort: async () => {
        throw new Error("Port COM5 not found.");
      }
    });
    const harness = makeCallbacks({ busyPaths: new Set(["COM7"]) });

    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
    pty.open();
    await flushAsync();

    expect(harness.spies.promptPortChoice).toHaveBeenCalledTimes(1);
    const input = harness.pickerInputs[0];
    expect(input.otherCandidates.map((p) => p.path)).toEqual(["COM9"]);
    expect(input.otherCandidates.map((p) => p.path)).not.toContain("COM7");

    pty.dispose();
  });

  it("prompts immediately when the preferred port exists but is busy", async () => {
    const { transport } = createTransport({
      listPorts: async () => [
        { path: "COM5" },
        { path: "COM9", manufacturer: "FTDI" }
      ],
      openPort: async () => "should-not-be-called"
    });
    const harness = makeCallbacks({ busyPaths: new Set(["COM5"]) });

    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
    pty.open();
    await flushAsync();

    expect(harness.spies.promptPortChoice).toHaveBeenCalledTimes(1);
    expect(harness.pickerInputs[0].preferredStatus).toBe("busy");
    expect(harness.pickerInputs[0].otherCandidates.map((p) => p.path)).toEqual(["COM9"]);

    pty.dispose();
  });

  it("prompts instead of silently reconnecting when the preferred port is busy and only one hint match exists", async () => {
    const com9: SerialPortInfo = { path: "COM9", serialNumber: "ABC123" };
    const { transport, openPort } = createTransport({
      listPorts: async () => [
        { path: "COM5", serialNumber: "ABC123" },
        com9
      ],
      openPort: async () => "session-1"
    });
    const harness = makeCallbacks({ busyPaths: new Set(["COM5"]) });
    const profile = makeProfile({ deviceHint: { serialNumber: "ABC123" } });

    const pty = new SmartSerialPty(transport, profile, harness.callbacks, noopLogger());
    pty.open();
    await flushAsync();

    expect(harness.spies.promptPortChoice).toHaveBeenCalledTimes(1);
    expect(harness.pickerInputs[0]).toMatchObject({
      preferredStatus: "busy",
      hintMatches: [com9],
      otherCandidates: []
    });
    expect(openPort).not.toHaveBeenCalled();

    pty.dispose();
  });

  it("silently picks the lone hint match on initial connect when preferred is missing", async () => {
    const com9: SerialPortInfo = { path: "COM9", serialNumber: "ABC123" };
    const { transport, openPort } = createTransport({
      listPorts: async () => [com9],
      openPort: async (params) => {
        if (params.path === "COM5") {
          throw new Error("Port COM5 not found.");
        }
        return "session-1";
      }
    });
    const harness = makeCallbacks();
    const profile = makeProfile({ deviceHint: { serialNumber: "ABC123" } });

    const pty = new SmartSerialPty(transport, profile, harness.callbacks, noopLogger());
    pty.open();
    await flushAsync();

    expect(harness.spies.promptPortChoice).not.toHaveBeenCalled();
    expect(openPort).toHaveBeenCalledWith(expect.objectContaining({ path: "COM9" }), expect.any(String));
    expect(harness.spies.onActivePortChanged).toHaveBeenLastCalledWith("COM9");

    pty.dispose();
  });

  it("waits after a lone hint match fails to open instead of prompting with no choices", async () => {
    const com9: SerialPortInfo = { path: "COM9", serialNumber: "ABC123" };
    const { transport, openPort } = createTransport({
      listPorts: async () => [com9],
      openPort: async () => {
        throw new Error("Opening COM9: Access denied");
      }
    });
    const harness = makeCallbacks();
    const writes: string[] = [];
    const profile = makeProfile({ deviceHint: { serialNumber: "ABC123" } });

    const pty = new SmartSerialPty(transport, profile, harness.callbacks, noopLogger());
    pty.onDidWrite((chunk) => writes.push(chunk));
    pty.open();
    await flushAsync();

    expect(openPort).toHaveBeenCalledTimes(1);
    expect(openPort).toHaveBeenCalledWith(expect.objectContaining({ path: "COM9" }), expect.any(String));
    expect(harness.spies.promptPortChoice).not.toHaveBeenCalled();
    expect(harness.spies.onStateChanged).toHaveBeenCalledWith("waiting");
    expect(writes.join("")).toContain("Hint-matched port COM9 could not be opened");
    expect(writes.join("")).toContain("Preferred port COM5 is missing. Smart Follow is waiting");

    pty.dispose();
  });

  it("triggers the picker mid-session when a foreign device appears on a new port", async () => {
    vi.useFakeTimers();
    let currentPorts: SerialPortInfo[] = [{ path: "COM5", serialNumber: "ABC123" }];
    const { transport, emitDisconnect } = createTransport({
      listPorts: async () => currentPorts,
      openPort: async (params) => {
        if (params.path === "COM5") return "session-1";
        return "session-2";
      }
    });
    const harness = makeCallbacks();

    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
    pty.open();
    await flushAsync();

    // Connected on COM5; deviceHint now contains serialNumber=ABC123
    expect(harness.spies.onActivePortChanged).toHaveBeenLastCalledWith("COM5");

    // Unplug original device, plug in a different one on COM9
    currentPorts = [];
    emitDisconnect("session-1", "Port closed");
    await flushAsync();

    currentPorts = [{ path: "COM9", manufacturer: "Prolific", serialNumber: "DIFFERENT" }];
    await vi.advanceTimersByTimeAsync(2000);
    await flushAsync();

    expect(harness.spies.promptPortChoice).toHaveBeenCalledTimes(1);
    const input = harness.pickerInputs[0];
    expect(input.hasHint).toBe(true);
    expect(input.hintMatches).toHaveLength(0);
    expect(input.otherCandidates.map((p) => p.path)).toEqual(["COM9"]);

    pty.dispose();
  });

  it("does not re-prompt the picker on subsequent polls with the same candidate set", async () => {
    vi.useFakeTimers();
    const { transport } = createTransport({
      listPorts: async () => [{ path: "COM7" }, { path: "COM8" }],
      openPort: async () => {
        throw new Error("Port COM5 not found.");
      }
    });
    const harness = makeCallbacks(); // pickerScript empty → defaults to {kind: "wait"}

    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
    pty.open();
    await flushAsync();

    expect(harness.spies.promptPortChoice).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 3; i += 1) {
      await vi.advanceTimersByTimeAsync(2000);
      await flushAsync();
    }
    expect(harness.spies.promptPortChoice).toHaveBeenCalledTimes(1);

    pty.dispose();
  });

  it("re-prompts the picker when the candidate set changes", async () => {
    vi.useFakeTimers();
    let currentPorts: SerialPortInfo[] = [{ path: "COM7" }];
    const { transport } = createTransport({
      listPorts: async () => currentPorts,
      openPort: async () => {
        throw new Error("Port COM5 not found.");
      }
    });
    const harness = makeCallbacks();

    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
    pty.open();
    await flushAsync();

    expect(harness.spies.promptPortChoice).toHaveBeenCalledTimes(1);

    // New port appears
    currentPorts = [{ path: "COM7" }, { path: "COM8" }];
    await vi.advanceTimersByTimeAsync(2000);
    await flushAsync();

    expect(harness.spies.promptPortChoice).toHaveBeenCalledTimes(2);

    pty.dispose();
  });

  it("enters waiting (not stopped) when preferred port open fails with an access denied error", async () => {
    vi.useFakeTimers();
    const { transport, openPort } = createTransport({
      listPorts: async () => [{ path: "COM5" }],
      openPort: async () => {
        throw new Error("Opening COM5: Access denied");
      }
    });
    const harness = makeCallbacks();
    const closes: number[] = [];
    const writes: string[] = [];

    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
    pty.onDidWrite((chunk) => writes.push(chunk));
    pty.onDidClose(() => closes.push(1));

    pty.open();
    await flushAsync();

    expect(closes).toHaveLength(0);
    expect(harness.spies.onClosed).not.toHaveBeenCalled();
    expect(harness.spies.onFatalError).not.toHaveBeenCalled();
    expect(harness.spies.onStateChanged).toHaveBeenCalledWith("waiting");
    expect(writes.join("")).toContain("could not be opened");
    expect(openPort).toHaveBeenCalledTimes(1);

    pty.dispose();
  });

  it("keeps the tab open after a disconnect (no dispose, no closeEmitter fire)", async () => {
    const { transport, emitDisconnect } = createTransport({
      listPorts: async () => [{ path: "COM5" }],
      openPort: async () => "session-1"
    });
    const harness = makeCallbacks();
    const closes: number[] = [];

    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
    pty.onDidClose(() => closes.push(1));

    pty.open();
    await flushAsync();

    emitDisconnect("session-1", "Port closed");
    await flushAsync();

    expect(closes).toHaveLength(0);
    expect(harness.spies.onClosed).not.toHaveBeenCalled();
    expect(harness.spies.onActivePortChanged).toHaveBeenLastCalledWith(undefined);

    pty.dispose();
  });

  it("does not re-prompt immediately after a user-picked port fails to open", async () => {
    vi.useFakeTimers();
    const com9: SerialPortInfo = { path: "COM9" };
    let opens = 0;
    const { transport } = createTransport({
      listPorts: async () => [com9],
      openPort: async (params) => {
        opens += 1;
        if (params.path === "COM9") {
          throw new Error("Opening COM9: Access denied");
        }
        throw new Error("unexpected open: " + params.path);
      }
    });
    const harness = makeCallbacks({ pickerScript: [{ kind: "connect", port: com9 }] });

    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
    pty.open();
    await flushAsync();

    // Picker shown once; user picked COM9; one open attempt that failed.
    expect(harness.spies.promptPortChoice).toHaveBeenCalledTimes(1);
    expect(opens).toBe(1);

    // Next poll: same candidate set → debounce kicks in, no new prompt or open.
    await vi.advanceTimersByTimeAsync(2000);
    await flushAsync();
    expect(harness.spies.promptPortChoice).toHaveBeenCalledTimes(1);
    expect(opens).toBe(1);

    pty.dispose();
  });

  it("disposes only when the user manually closes the terminal", async () => {
    const { transport } = createTransport({
      listPorts: async () => [{ path: "COM5" }],
      openPort: async () => "session-1"
    });
    const harness = makeCallbacks();
    const closes: number[] = [];

    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
    pty.onDidClose(() => closes.push(1));

    pty.open();
    await flushAsync();
    expect(harness.spies.onClosed).not.toHaveBeenCalled();

    pty.close();
    expect(closes).toHaveLength(1);
    expect(harness.spies.onClosed).toHaveBeenCalledTimes(1);
  });

  it("fires onActivePortChanged on connect, disconnect, and stopped", async () => {
    vi.useFakeTimers();
    let raiseRuntimeMissing = false;
    const { transport, emitDisconnect } = createTransport({
      listPorts: async () => {
        if (raiseRuntimeMissing) {
          throw new Error("Cannot find module 'serialport'");
        }
        return [{ path: "COM5" }];
      },
      openPort: async () => "session-1"
    });
    const harness = makeCallbacks();

    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
    pty.open();
    await flushAsync();

    expect(harness.spies.onActivePortChanged).toHaveBeenCalledWith("COM5");

    emitDisconnect("session-1", "Port closed");
    await flushAsync();
    expect(harness.spies.onActivePortChanged).toHaveBeenLastCalledWith(undefined);

    // Now make listPorts fail with runtime-missing on the next poll, which
    // should drive the PTY into the sticky stopped state.
    raiseRuntimeMissing = true;
    await vi.advanceTimersByTimeAsync(2000);
    await flushAsync();

    expect(harness.spies.onActivePortChanged).toHaveBeenLastCalledWith(undefined);
    expect(harness.spies.onFatalError).toHaveBeenCalledWith(
      expect.stringContaining("Serial runtime missing or incompatible")
    );

    pty.dispose();
  });

  it("resetTerminal() emits CLEAR_VISIBLE_SCREEN via writeEmitter", () => {
    const { transport } = createTransport({
      listPorts: async () => [{ path: "COM5" }],
      openPort: async () => "session-1"
    });
    const harness = makeCallbacks();
    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
    const writes: string[] = [];
    pty.onDidWrite((s) => writes.push(s));
    pty.resetTerminal();
    expect(writes).toContain(CLEAR_VISIBLE_SCREEN);
    pty.dispose();
  });

  it("markShuttingDown() keeps the tab open, stops polling, and suppresses onFatalError", async () => {
    vi.useFakeTimers();
    const { transport } = createTransport({
      listPorts: async () => [{ path: "COM5", serialNumber: "ABC123" }],
      openPort: async () => "session-1"
    });
    const harness = makeCallbacks();
    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
    const writes: string[] = [];
    pty.onDidWrite((s) => writes.push(s));
    const closes: void[] = [];
    pty.onDidClose(() => closes.push());

    pty.open();
    await flushAsync();
    writes.length = 0;

    pty.markShuttingDown("Nexus extension is shutting down. This session has been closed.");

    expect(writes.join("")).toContain("Nexus extension is shutting down");
    expect(writes.join("")).toContain("Close this terminal and reopen Smart Follow to reconnect.");
    expect(closes).toHaveLength(0);
    expect(harness.spies.onFatalError).not.toHaveBeenCalled();
    expect(harness.spies.onTransportSessionChanged).toHaveBeenLastCalledWith(undefined);
    expect(harness.spies.onActivePortChanged).toHaveBeenLastCalledWith(undefined);

    // Polling must be halted — no further listPorts calls after shutdown.
    const listCountBefore = (transport.listPorts as ReturnType<typeof vi.fn>).mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect((transport.listPorts as ReturnType<typeof vi.fn>).mock.calls.length).toBe(listCountBefore);
  });

  it("markShuttingDown() is idempotent", async () => {
    const { transport } = createTransport({
      listPorts: async () => [{ path: "COM5" }],
      openPort: async () => "session-1"
    });
    const harness = makeCallbacks();
    const pty = new SmartSerialPty(transport, makeProfile(), harness.callbacks, noopLogger());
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
   * character into U+FFFD. Smart Follow also attaches to a new byte stream on
   * every reattach, and no byte held from the lost one may reach it.
   */
  describe("UTF-8 decoding across serial reads", () => {
    const REPLACEMENT = "\ufffd";

    function setup(
      options: {
        makeHighlighter?: (events: string[]) => unknown;
        onOutput?: (text: string, pty: SmartSerialPty) => void;
        openPort?: (params: OpenPortParams, sessionId?: string) => Promise<string>;
      } = {}
    ) {
      let opens = 0;
      const fixture = createTransport({
        listPorts: async () => [{ path: "COM5", serialNumber: "ABC123" }],
        openPort: options.openPort ?? (async () => `session-${++opens}`)
      });
      const events: string[] = [];
      const harness = makeCallbacks();
      const onDataReceived = vi.fn();
      harness.callbacks.onDataReceived = onDataReceived;
      const logger = { log: vi.fn(), logOutput: vi.fn(), close: vi.fn() };
      const transcript = {
        write: vi.fn((text: string) => events.push(`transcript.write ${JSON.stringify(text)}`)),
        flush: vi.fn(() => events.push("transcript.flush")),
        resetEscapeState: vi.fn(),
        close: vi.fn()
      };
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
      const writes: string[] = [];
      const pty: SmartSerialPty = new SmartSerialPty(
        fixture.transport,
        makeProfile(),
        harness.callbacks,
        logger as any,
        transcript as any,
        options.makeHighlighter?.(events) as any,
        observer as any
      );
      pty.onDidWrite((text) => {
        writes.push(text);
        if (text.includes(REPLACEMENT)) events.push("render U+FFFD");
        if (text.includes("disconnected. Smart Follow is waiting") || text.includes("[Nexus Smart Follow] bye")) {
          events.push("banner");
        }
      });
      pty.onDidChangeInputState((state) => events.push(`state ${state.status}`));
      const transcriptText = (): string => transcript.write.mock.calls.map(([text]) => text).join("");
      const loggedText = (): string =>
        logger.logOutput.mock.calls
          .map(([line]) => JSON.parse(String(line).slice("smart serial stdout ".length)) as string)
          .join("");
      const clearOutput = (): void => {
        writes.length = 0;
        observed.length = 0;
        events.length = 0;
        transcript.write.mockClear();
        logger.logOutput.mockClear();
      };
      return { ...fixture, pty, onDataReceived, logger, transcript, writes, observed, events, transcriptText, loggedText, clearOutput };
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
          s.clearOutput();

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
        s.clearOutput();

        for (const byte of Buffer.from(char, "utf8")) {
          s.emitBytes("session-1", Buffer.from([byte]));
        }

        expect(s.observed).toEqual([char]);
        expect(s.writes).toEqual([char]);
        expect(s.transcript.write.mock.calls.map(([text]) => text)).toEqual([char]);
        expect(s.loggedText()).toBe(char);
        expect(s.onDataReceived).toHaveBeenCalledTimes(1);
        s.pty.dispose();
      });
    }

    it("when the port is lost mid-character, one U+FFFD reaches observers before the macro pause and the highlighter and transcript before both flush, ahead of the waiting state and the banner", async () => {
      const s = setup({ makeHighlighter: bufferingHighlighter });
      s.pty.open();
      await flushAsync();
      s.clearOutput();

      // The first two bytes of "€" (E2 82 AC); the device is unplugged before the third.
      s.emitBytes("session-1", Buffer.from("€", "utf8").subarray(0, 2));
      expect(s.events).toEqual([]);

      s.emitDisconnect("session-1", "Port closed");

      expect(s.events).toEqual([
        'transcript.write "\ufffd"',
        'output "\ufffd"',
        "pause",
        "highlighter.flush",
        "render U+FFFD",
        "transcript.flush",
        "state waiting",
        // writeBanner flushes the (now empty) highlighter before every banner.
        "highlighter.flush",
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
        expect(s.transport.writePort, teardown).not.toHaveBeenCalled();
        s.pty.dispose();
      }
    });

    it("a reattached port starts with a clean decoder: a held partial from the lost port neither completes nor prefixes its output", async () => {
      vi.useFakeTimers();
      const s = setup();
      s.pty.open();
      await flushAsync();

      s.emitBytes("session-1", Buffer.from("ok €", "utf8").subarray(0, 5));
      s.emitDisconnect("session-1", "Port closed");
      await vi.advanceTimersByTimeAsync(2000);
      await flushAsync();
      expect(s.writes.join("")).toContain("Reattached COM5");
      s.clearOutput();

      // A continuation byte would complete the held "€" if the old bytes survived,
      // and plain ASCII would come out prefixed with U+FFFD.
      s.emitBytes("session-2", Buffer.from([0xac]));
      s.emitBytes("session-2", Buffer.from("prompt> ", "utf8"));

      expect(s.observed).toEqual([REPLACEMENT, "prompt> "]);
      expect(s.observed.join("")).not.toContain("€");
      expect(s.transcriptText()).toBe(`${REPLACEMENT}prompt> `);
      s.pty.dispose();
    });

    it("the reattached port's decoder is fresh before its buffered opening output is replayed", async () => {
      vi.useFakeTimers();
      let opens = 0;
      let emitBytes: ((sessionId: string, data: Buffer) => void) | undefined;
      const s = setup({
        openPort: async (_params, sessionId) => {
          opens += 1;
          if (opens === 2) {
            // The replacement's first read lands while its port is still opening:
            // the head of "é", whose second byte arrives live after the replay.
            emitBytes!(sessionId ?? "", Buffer.from("é", "utf8").subarray(0, 1));
          }
          return sessionId ?? `session-${opens}`;
        }
      });
      emitBytes = s.emitBytes;
      s.pty.open();
      await flushAsync();
      const firstSession = (s.transport.openPort as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;

      // The lost port also dies holding the head of a character.
      s.emitBytes(firstSession, Buffer.from("\u{1f600}", "utf8").subarray(0, 2));
      s.emitDisconnect(firstSession, "Port closed");
      s.clearOutput();
      await vi.advanceTimersByTimeAsync(2000);
      await flushAsync();
      const secondSession = (s.transport.openPort as ReturnType<typeof vi.fn>).mock.calls[1][1] as string;
      expect(s.observed).toEqual([]);

      s.emitBytes(secondSession, Buffer.from("é", "utf8").subarray(1));

      expect(s.observed).toEqual(["é"]);
      expect(s.transcriptText()).toBe("é");
      s.pty.dispose();
    });

    it("on shutdown, the held tail goes out before the input-state change, the macro pause, the transcript flush and the shutdown banner", async () => {
      const s = setup();
      s.pty.open();
      await flushAsync();
      s.clearOutput();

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
      s.clearOutput();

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
      s.clearOutput();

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
