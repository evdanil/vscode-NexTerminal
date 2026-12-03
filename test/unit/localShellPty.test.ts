import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLEAR_VISIBLE_SCREEN } from "../../src/services/terminal/terminalEscapes";

vi.mock("vscode", () => {
  class MockEventEmitter<T> {
    private readonly listeners: Array<(event: T) => void> = [];
    public event = (listener: (event: T) => void) => {
      this.listeners.push(listener);
      return { dispose: vi.fn() };
    };
    public fire(event: T): void {
      for (const listener of this.listeners) {
        listener(event);
      }
    }
    public dispose(): void {
      this.listeners.length = 0;
    }
  }
  return {
    EventEmitter: MockEventEmitter,
    Disposable: class {
      public constructor(private readonly fn: () => void) {}
      public dispose(): void {
        this.fn();
      }
    }
  };
});

import { LocalShellPty, type LocalPtySidecarProcess } from "../../src/services/local/localShellPty";

function encode(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

function decodeFrame(line: string): any {
  return JSON.parse(line.trim());
}

class FakeSidecar extends EventEmitter implements LocalPtySidecarProcess {
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
  public readonly stdin = new Writable({
    write: (chunk: Buffer, _encoding, done) => {
      this.stdinWrites.push(chunk.toString("utf8"));
      done();
    }
  });
  public readonly kill = vi.fn(() => true);
  public readonly stdinWrites: string[] = [];

  public emitStdout(frame: unknown): void {
    this.stdout.emit("data", Buffer.from(`${JSON.stringify(frame)}\n`, "utf8"));
  }
}

describe("LocalShellPty", () => {
  let sidecar: FakeSidecar;
  let spawnSidecar: ReturnType<typeof createSpawnSidecar>;

  function createSpawnSidecar(child: FakeSidecar) {
    return vi.fn((_path: string): LocalPtySidecarProcess => child);
  }

  beforeEach(() => {
    sidecar = new FakeSidecar();
    spawnSidecar = createSpawnSidecar(sidecar);
  });

  it("spawns the sidecar, queues startup input until ready, and forwards PTY output to observers", () => {
    const observer = { onOutput: vi.fn(), pauseIntervalMacros: vi.fn(), dispose: vi.fn() };
    const pty = new LocalShellPty({
      sidecarPath: "/ext/dist/native/local-pty/linux-x64/nexus-local-pty",
      shellPath: "/bin/bash",
      shellArgs: ["--login"],
      cwd: "/workspace",
      env: { DEV: "1" },
      terminalName: "Nexus Local Shell: Dev",
      startupCommand: "echo ready",
      spawnSidecar
    });
    const writes: string[] = [];
    pty.onDidWrite((text) => writes.push(text));
    pty.addOutputObserver(observer);

    pty.open({ rows: 24, columns: 80 });

    expect(spawnSidecar).toHaveBeenCalledWith("/ext/dist/native/local-pty/linux-x64/nexus-local-pty");
    expect(decodeFrame(sidecar.stdinWrites[0])).toMatchObject({
      type: "spawn",
      shellPath: "/bin/bash",
      shellArgs: ["--login"],
      cwd: "/workspace",
      env: { DEV: "1" },
      rows: 24,
      cols: 80
    });
    expect(sidecar.stdinWrites).toHaveLength(1);

    sidecar.emitStdout({ type: "ready" });
    expect(decodeFrame(sidecar.stdinWrites[1])).toEqual({
      type: "input",
      data: encode("echo ready\n")
    });

    sidecar.emitStdout({ type: "data", data: encode("Password: ") });

    expect(writes).toEqual(["Password: "]);
    expect(observer.onOutput).toHaveBeenCalledWith("Password: ");
  });

  it("writes highlighted sidecar data to the terminal while observers receive raw output", () => {
    let highlighterStream: { push: ReturnType<typeof vi.fn>; flush: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> };
    const highlighter = {
      apply: vi.fn((text: string) => `[apply]${text}`),
      createStream: vi.fn((emit: (text: string) => void) => {
        highlighterStream = {
          push: vi.fn((text: string) => emit(`[hl]${text}`)),
          flush: vi.fn(),
          dispose: vi.fn()
        };
        return highlighterStream;
      })
    };
    const observer = { onOutput: vi.fn(), pauseIntervalMacros: vi.fn(), dispose: vi.fn() };
    const pty = new LocalShellPty({
      sidecarPath: "/native/local-pty",
      shellPath: "/bin/bash",
      shellArgs: [],
      terminalName: "Nexus Local Shell: Bash",
      spawnSidecar,
      highlighter: highlighter as any
    });
    const writes: string[] = [];
    pty.onDidWrite((text) => writes.push(text));
    pty.addOutputObserver(observer);

    pty.open({ rows: 24, columns: 80 });
    sidecar.emitStdout({ type: "ready" });
    sidecar.emitStdout({ type: "data", data: encode("Password: ") });

    expect(highlighter.createStream).toHaveBeenCalledTimes(1);
    expect(highlighterStream!.push).toHaveBeenCalledWith("Password: ");
    expect(highlighter.apply).not.toHaveBeenCalled();
    expect(writes).toEqual(["[hl]Password: "]);
    expect(observer.onOutput).toHaveBeenCalledWith("Password: ");
  });

  it("flushes buffered highlighted output before early-exit messaging", () => {
    let buffered = "";
    let highlighterStream: { push: ReturnType<typeof vi.fn>; flush: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> };
    const highlighter = {
      createStream: vi.fn((emit: (text: string) => void) => {
        highlighterStream = {
          push: vi.fn((text: string) => {
            buffered += text;
          }),
          flush: vi.fn(() => {
            if (buffered) {
              emit(`[hl]${buffered}`);
              buffered = "";
            }
          }),
          dispose: vi.fn()
        };
        return highlighterStream;
      })
    };
    const pty = new LocalShellPty({
      sidecarPath: "/native/local-pty",
      shellPath: "/bin/bash",
      shellArgs: [],
      terminalName: "Nexus Local Shell: Bash",
      spawnSidecar,
      highlighter: highlighter as any
    });
    const writes: string[] = [];
    pty.onDidWrite((text) => writes.push(text));

    pty.open({ rows: 24, columns: 80 });
    sidecar.emitStdout({ type: "ready" });
    sidecar.emitStdout({ type: "data", data: encode("bash: bad option\n") });
    expect(writes).toEqual([]);

    sidecar.emitStdout({ type: "exit", code: 2 });

    expect(highlighterStream!.push).toHaveBeenCalledWith("bash: bad option\n");
    expect(highlighterStream!.flush).toHaveBeenCalledTimes(1);
    expect(writes[0]).toBe("[hl]bash: bad option\n");
    expect(writes.slice(1).join("")).toContain("Shell exited shortly after startup");
  });

  it("writes user and macro input through the sidecar protocol and forwards resize", () => {
    const pty = new LocalShellPty({
      sidecarPath: "/native/local-pty",
      shellPath: "/bin/zsh",
      shellArgs: [],
      terminalName: "Nexus Local Shell: Zsh",
      spawnSidecar
    });

    pty.open({ rows: 20, columns: 70 });
    sidecar.emitStdout({ type: "ready" });
    pty.handleInput("show version\r");
    pty.writeProgrammatic("macro text\n");
    pty.setDimensions({ rows: 40, columns: 120 });

    expect(decodeFrame(sidecar.stdinWrites[1])).toEqual({
      type: "input",
      data: encode("show version\r")
    });
    expect(decodeFrame(sidecar.stdinWrites[2])).toEqual({
      type: "input",
      data: encode("macro text\n")
    });
    expect(decodeFrame(sidecar.stdinWrites[3])).toEqual({
      type: "resize",
      rows: 40,
      cols: 120
    });
  });

  it("disposes observers and pauses interval macros when the shell exits", () => {
    const observer = { onOutput: vi.fn(), pauseIntervalMacros: vi.fn(), dispose: vi.fn() };
    const pty = new LocalShellPty({
      sidecarPath: "/native/local-pty",
      shellPath: "/bin/bash",
      shellArgs: [],
      terminalName: "Nexus Local Shell: Bash",
      spawnSidecar
    });
    pty.addOutputObserver(observer);

    pty.open({ rows: 24, columns: 80 });
    sidecar.emitStdout({ type: "exit", code: 0 });

    expect(observer.pauseIntervalMacros).toHaveBeenCalledOnce();
    expect(observer.dispose).toHaveBeenCalledOnce();
  });

  it("does not emit duplicate close events when protocol and process exits both arrive", () => {
    vi.useFakeTimers();
    try {
      const pty = new LocalShellPty({
        sidecarPath: "/native/local-pty",
        shellPath: "/bin/bash",
        shellArgs: [],
        terminalName: "Nexus Local Shell: Bash",
        spawnSidecar
      });
      const closes: Array<number | void> = [];
      pty.onDidClose((code) => closes.push(code));

      pty.open({ rows: 24, columns: 80 });
      sidecar.emitStdout({ type: "ready" });
      vi.advanceTimersByTime(5_001);
      sidecar.emitStdout({ type: "exit", code: 0 });
      sidecar.emit("exit", 0, null);

      expect(closes).toEqual([0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores ready frames that arrive after the shell has already exited", () => {
    const pty = new LocalShellPty({
      sidecarPath: "/native/local-pty",
      shellPath: "/bin/bash",
      shellArgs: [],
      terminalName: "Nexus Local Shell: Bash",
      startupCommand: "echo ready",
      spawnSidecar
    });

    pty.open({ rows: 24, columns: 80 });
    sidecar.emitStdout({ type: "exit", code: 0 });
    sidecar.emitStdout({ type: "ready" });

    expect(sidecar.stdinWrites).toHaveLength(1);
  });

  it("keeps the terminal open and logs details when the sidecar exits before ready", () => {
    const outputChannel = { appendLine: vi.fn() };
    const observer = { onOutput: vi.fn(), pauseIntervalMacros: vi.fn(), dispose: vi.fn() };
    const pty = new LocalShellPty({
      sidecarPath: "C:/ext/dist/native/local-pty/win32-x64/nexus-local-pty.exe",
      shellPath: "powershell.exe",
      shellArgs: [],
      terminalName: "Nexus Local Shell: PowerShell",
      outputChannel,
      spawnSidecar
    });
    const writes: string[] = [];
    const closes: Array<number | void> = [];
    pty.onDidWrite((text) => writes.push(text));
    pty.onDidClose((code) => closes.push(code));
    pty.addOutputObserver(observer);

    pty.open({ rows: 24, columns: 80 });
    sidecar.emit("exit", -1073741515, null);

    expect(closes).toEqual([]);
    expect(writes.join("")).toContain("Local Shell sidecar exited before startup completed");
    expect(writes.join("")).toContain("-1073741515");
    expect(outputChannel.appendLine).toHaveBeenCalledWith(expect.stringContaining("nexus-local-pty.exe"));
    expect(outputChannel.appendLine).toHaveBeenCalledWith(expect.stringContaining("exited before ready"));
    expect(observer.pauseIntervalMacros).toHaveBeenCalledOnce();
    expect(observer.dispose).toHaveBeenCalledOnce();
  });

  it("signals early termination even after ready and startup output so callers can unregister stale sessions", () => {
    vi.useFakeTimers();
    try {
      const pty = new LocalShellPty({
        sidecarPath: "/native/local-pty",
        shellPath: "/bin/bash",
        shellArgs: [],
        terminalName: "Nexus Local Shell: Bash",
        spawnSidecar
      });
      const early: Array<{ code: number | null }> = [];
      pty.onDidTerminateEarly((event) => early.push(event));

      pty.open({ rows: 24, columns: 80 });
      sidecar.emitStdout({ type: "ready" });
      sidecar.emitStdout({ type: "data", data: encode("bash: bad option\n") });
      sidecar.emitStdout({ type: "exit", code: 2 });

      expect(early).toEqual([{ code: 2 }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps early-termination diagnostics visible when the killed sidecar process exits afterward", () => {
    vi.useFakeTimers();
    try {
      const pty = new LocalShellPty({
        sidecarPath: "/native/local-pty",
        shellPath: "/bin/bash",
        shellArgs: [],
        terminalName: "Nexus Local Shell: Bash",
        spawnSidecar
      });
      const closes: Array<number | void> = [];
      pty.onDidClose((code) => closes.push(code));

      pty.open({ rows: 24, columns: 80 });
      sidecar.emitStdout({ type: "ready" });
      sidecar.emitStdout({ type: "exit", code: 2 });
      sidecar.emit("exit", 2, null);

      expect(closes).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("strips OSC 3008 context sequences from sidecar data before forwarding to writeEmitter", () => {
    const observer = { onOutput: vi.fn(), pauseIntervalMacros: vi.fn(), dispose: vi.fn() };
    const pty = new LocalShellPty({
      sidecarPath: "/ext/dist/native/local-pty/linux-x64/nexus-local-pty",
      shellPath: "/bin/bash",
      shellArgs: [],
      terminalName: "Nexus Local Shell: Bash",
      spawnSidecar
    });
    const writes: string[] = [];
    pty.onDidWrite((text) => writes.push(text));
    pty.addOutputObserver(observer);

    pty.open({ rows: 24, columns: 80 });
    sidecar.emitStdout({ type: "ready" });

    // Emit data with an OSC 3008 sequence (BEL-terminated)
    const osc3008 = "\x1b]3008;start=abc;user=dev;pid=1234\x07";
    sidecar.emitStdout({ type: "data", data: encode(`prompt> ${osc3008}$ `) });

    const allOutput = writes.join("");
    expect(allOutput).not.toContain("\x1b]3008;");
    expect(allOutput).toContain("prompt> ");
    expect(allOutput).toContain("$ ");

    // Observer also receives filtered output
    const observerOutput = (observer.onOutput.mock.calls as string[][]).map((c) => c[0]).join("");
    expect(observerOutput).not.toContain("\x1b]3008;");
  });

  it("does not classify exits after the startup window as early termination", () => {
    vi.useFakeTimers();
    try {
      const pty = new LocalShellPty({
        sidecarPath: "/native/local-pty",
        shellPath: "/bin/bash",
        shellArgs: [],
        terminalName: "Nexus Local Shell: Bash",
        spawnSidecar
      });
      const early = vi.fn();
      pty.onDidTerminateEarly(early);

      pty.open({ rows: 24, columns: 80 });
      sidecar.emitStdout({ type: "ready" });
      vi.advanceTimersByTime(5_001);
      sidecar.emitStdout({ type: "exit", code: 0 });

      expect(early).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  /**
   * RESET MUST STAY DISTINGUISHABLE FROM CLEAR SCROLLBACK.
   *
   * Reset fires through the local writeEmitter only and never touches the
   * TerminalCaptureBuffer; Clear Scrollback is the one command that empties
   * it. When this pty's reset also erased the scrollback ([3J) the two
   * adjacent menu entries looked identical on screen while only one of them
   * emptied the buffer — so after a Reset the screen was blank and Copy All
   * still returned the whole history.
   */
  it("resetTerminal() erases the visible screen without erasing the scrollback", () => {
    const pty = new LocalShellPty({
      sidecarPath: "/ext/dist/native/local-pty/linux-x64/nexus-local-pty",
      shellPath: "/bin/bash",
      shellArgs: [],
      terminalName: "Nexus Local Shell: Bash",
      spawnSidecar
    });
    const writes: string[] = [];
    pty.onDidWrite((text) => writes.push(text));

    pty.open({ rows: 24, columns: 80 });
    sidecar.emitStdout({ type: "ready" });
    writes.length = 0;
    pty.resetTerminal();

    expect(writes).toEqual([CLEAR_VISIBLE_SCREEN]);
    // [3J is the erase-scrollback half; its presence is exactly what made
    // Reset and Clear Scrollback indistinguishable.
    expect(writes.join("")).not.toContain("[3J");
  });

  it("resetTerminal() sends nothing to the sidecar, so the child process is untouched", () => {
    const pty = new LocalShellPty({
      sidecarPath: "/ext/dist/native/local-pty/linux-x64/nexus-local-pty",
      shellPath: "/bin/bash",
      shellArgs: [],
      terminalName: "Nexus Local Shell: Bash",
      spawnSidecar
    });
    pty.open({ rows: 24, columns: 80 });
    sidecar.emitStdout({ type: "ready" });
    const before = sidecar.stdinWrites.length;
    pty.resetTerminal();
    expect(sidecar.stdinWrites.length).toBe(before);
  });
});

/**
 * The sidecar base64-encodes each raw PTY read, and its protocol pipes are read
 * in whatever chunks the OS delivers, so neither boundary follows characters.
 * Each test names the wrong implementation it was run against and fails on.
 */
describe("LocalShellPty UTF-8 decoding across frame and pipe boundaries", () => {
  const REPLACEMENT = "\u{FFFD}";
  const EURO = Buffer.from("€", "utf8");
  const opened: LocalShellPty[] = [];

  // Each opened pty arms a 5 s startup-window timer; closing it clears that.
  afterEach(() => {
    for (const pty of opened.splice(0)) pty.close();
  });

  /** Parsed `input` frames the pty has written to the sidecar so far. */
  function inputFrames(child: FakeSidecar): unknown[] {
    return child.stdinWrites.map((line) => decodeFrame(line)).filter((frame) => frame.type === "input");
  }

  function harness(options: { highlighter?: unknown; outputChannel?: { appendLine(value: string): void } } = {}) {
    const child = new FakeSidecar();
    const observer = { onOutput: vi.fn((_text: string) => {}), pauseIntervalMacros: vi.fn(), dispose: vi.fn() };
    const pty = new LocalShellPty({
      sidecarPath: "/native/local-pty",
      shellPath: "/bin/bash",
      shellArgs: [],
      terminalName: "Nexus Local Shell: Bash",
      spawnSidecar: () => child,
      highlighter: options.highlighter as any,
      outputChannel: options.outputChannel
    });
    opened.push(pty);
    const writes: string[] = [];
    pty.onDidWrite((text) => writes.push(text));
    pty.addOutputObserver(observer);
    const observed = (): string => (observer.onOutput.mock.calls as string[][]).map(([text]) => text).join("");
    const start = (ready = true): void => {
      pty.open({ rows: 24, columns: 80 });
      if (ready) child.emitStdout({ type: "ready" });
    };
    return { child, pty, observer, writes, observed, start };
  }

  function emitBytes(child: FakeSidecar, bytes: Buffer): void {
    child.emitStdout({ type: "data", data: bytes.toString("base64") });
  }

  /**
   * Holds everything pushed until flushed, like the real stream between flush
   * periods, so a tail pushed after the flush is visibly stranded.
   */
  function bufferingHighlighter(events: string[]) {
    let buffered = "";
    return {
      createStream: (emit: (text: string) => void) => ({
        push: (text: string) => {
          events.push(`push:${text}`);
          buffered += text;
        },
        flush: () => {
          events.push("flush");
          if (buffered) {
            emit(`[hl]${buffered}`);
            buffered = "";
          }
        },
        dispose: () => undefined
      })
    };
  }

  // Kills: the original per-frame `Buffer.toString("utf8")` decode.
  it.each([
    { label: "2-byte é", char: "é" },
    { label: "3-byte €", char: "€" },
    { label: "4-byte 😀", char: "😀" }
  ])("reassembles a $label split across two data frames at every byte offset", ({ char }) => {
    const text = `a${char}b`;
    const bytes = Buffer.from(text, "utf8");
    for (let cut = 1; cut < bytes.length; cut++) {
      const h = harness();
      h.start();
      emitBytes(h.child, bytes.subarray(0, cut));
      emitBytes(h.child, bytes.subarray(cut));

      expect(h.writes.join(""), `cut at byte ${cut}`).toBe(text);
      expect(h.observed(), `cut at byte ${cut}`).toBe(text);
    }
  });

  // Kills: the per-frame decode, and dropping the early return for a frame that
  // only starts a character (observers and the terminal then get "" chunks).
  it("reassembles 2-, 3- and 4-byte characters delivered one byte per frame, without empty chunks", () => {
    const text = "é€😀 ok";
    const h = harness();
    h.start();
    for (const byte of Buffer.from(text, "utf8")) {
      emitBytes(h.child, Buffer.from([byte]));
    }

    expect(h.writes.join("")).toBe(text);
    expect(h.observed()).toBe(text);
    expect(h.writes.every((chunk) => chunk.length > 0)).toBe(true);
    expect((h.observer.onOutput.mock.calls as string[][]).every(([chunk]) => chunk.length > 0)).toBe(true);
  });

  // Kills: no flush at exit; the flush after the interval-macro pause; the flush
  // after the highlighter flush (the tail is stranded in the highlighter); and
  // the flush before `state` changes (the observer's reply reaches the shell).
  it("ends the decoder at shell exit before the macro pause and the highlighter flush, with the shell no longer writable", () => {
    vi.useFakeTimers();
    try {
      const events: string[] = [];
      const h = harness({ highlighter: bufferingHighlighter(events) });
      h.observer.onOutput.mockImplementation((text: string) => {
        events.push(`out:${text}`);
        // A macro or script answering the truncated output.
        if (text.includes(REPLACEMENT)) h.pty.writeProgrammatic("y\n");
      });
      h.observer.pauseIntervalMacros.mockImplementation(() => events.push("pause"));
      h.pty.onDidWrite((text) => events.push(`write:${text}`));
      h.pty.onDidClose((code) => events.push(`close:${code}`));

      h.start();
      vi.advanceTimersByTime(5_001);
      emitBytes(h.child, Buffer.concat([Buffer.from("ok ", "utf8"), EURO.subarray(0, 2)]));
      const stdinBeforeExit = h.child.stdinWrites.length;
      h.child.emitStdout({ type: "exit", code: 0 });

      expect(events).toEqual([
        "out:ok ",
        "push:ok ",
        `out:${REPLACEMENT}`,
        `push:${REPLACEMENT}`,
        "pause",
        "flush",
        `write:[hl]ok ${REPLACEMENT}`,
        "close:0"
      ]);
      expect(h.child.stdinWrites).toHaveLength(stdinBeforeExit);
    } finally {
      vi.useRealTimers();
    }
  });

  // Kills: no flush on these paths; a flush placed after the highlighter flush
  // (the tail is stranded behind the banner) or after the macro pause; and a
  // flush placed before `state` changes, which lets an observer's reply to the
  // tail reach a shell that is still alive (error frame, shutdown, early exit).
  it.each([
    {
      label: "an early shell exit",
      ready: true,
      end: (h: ReturnType<typeof harness>) => h.child.emitStdout({ type: "exit", code: 2 }),
      banner: "Shell exited shortly after startup"
    },
    {
      label: "an error frame",
      ready: true,
      end: (h: ReturnType<typeof harness>) => h.child.emitStdout({ type: "error", message: "boom" }),
      banner: "[Nexus Local Shell Error] boom"
    },
    {
      label: "the sidecar process failing",
      ready: true,
      end: (h: ReturnType<typeof harness>) => h.child.emit("error", new Error("pipe broke")),
      banner: "[Nexus Local Shell Error] pipe broke"
    },
    {
      // The sidecar's PTY reader thread can emit output before its ready frame.
      label: "the sidecar exiting before ready",
      ready: false,
      end: (h: ReturnType<typeof harness>) => h.child.emit("exit", 1, null),
      banner: "exited before startup completed"
    },
    {
      label: "extension shutdown",
      ready: true,
      end: (h: ReturnType<typeof harness>) => h.pty.markShuttingDown("Extension host is shutting down."),
      banner: "Extension host is shutting down."
    }
  ])("shows a sequence cut off by $label as one U+FFFD ahead of the banner and the macro pause, with the shell no longer writable", ({ ready, end, banner }) => {
    const events: string[] = [];
    const h = harness({ highlighter: bufferingHighlighter(events) });
    h.observer.onOutput.mockImplementation((text: string) => {
      events.push(`out:${text}`);
      // A macro or script answering the truncated output.
      if (text.includes(REPLACEMENT)) h.pty.writeProgrammatic("y\n");
    });
    h.observer.pauseIntervalMacros.mockImplementation(() => events.push("pause"));

    h.start(ready);
    emitBytes(h.child, Buffer.concat([Buffer.from("ok ", "utf8"), EURO.subarray(0, 2)]));
    end(h);

    expect(inputFrames(h.child)).toEqual([]);
    expect(h.observed()).toBe(`ok ${REPLACEMENT}`);
    // The tail leaves the highlighter with the output it followed, before the banner.
    expect(h.writes[0]).toBe(`[hl]ok ${REPLACEMENT}`);
    expect(h.writes.slice(1).join("")).toContain(banner);
    expect(h.writes.join("").split(REPLACEMENT)).toHaveLength(2);
    expect(events.indexOf("pause")).toBeGreaterThan(events.indexOf(`out:${REPLACEMENT}`));
  });

  // Kills: discarding the decoder at the flush instead of reusing it, which
  // silently drops the shell's last output. What this protects is that the
  // output is not LOST. Where it lands (after the exit notice) is not a
  // design choice: the sidecar holds the exit frame back for its PTY reader
  // only for a bounded wait, so output can still follow it (a background
  // process holding the PTY open, a Windows ConPTY tail later than the wait).
  it("does not lose shell output that arrives after the exit frame", () => {
    const h = harness();
    h.start();
    h.child.emitStdout({ type: "exit", code: 2 });
    emitBytes(h.child, Buffer.from("bash: zé: command not found\n", "utf8"));

    expect(h.writes.join("")).toContain("bash: zé: command not found\n");
  });

  // Kills: flushing (rather than dropping) the held bytes in dispose; and not
  // clearing the decoder there, which lets a frame still in the pipe reach the
  // disposed highlighter stream (a push re-arms its flush timers).
  it("drops a held partial character when the user closes the tab, and renders nothing after", () => {
    const events: string[] = [];
    const h = harness({ highlighter: bufferingHighlighter(events) });
    h.start();
    emitBytes(h.child, Buffer.concat([Buffer.from("ok ", "utf8"), EURO.subarray(0, 2)]));
    h.pty.close();
    const pushesAtClose = events.filter((event) => event.startsWith("push:")).length;
    emitBytes(h.child, EURO.subarray(2));
    emitBytes(h.child, Buffer.from("late", "utf8"));

    expect(h.observed()).toBe("ok ");
    expect(events.filter((event) => event.startsWith("push:"))).toHaveLength(pushesAtClose);
    expect(events.join("")).not.toContain(REPLACEMENT);
    expect(h.observer.dispose).toHaveBeenCalledOnce();
  });

  // Kills: one decoder shared by every LocalShellPty. A reopened profile or a
  // Local Server restart is a new instance, so it must never inherit bytes held
  // for another shell, live or closed.
  it("never carries bytes held for one shell into another shell's output", () => {
    const first = harness();
    first.start();
    emitBytes(first.child, EURO.subarray(0, 2));

    const second = harness();
    second.start();
    emitBytes(second.child, Buffer.from("ok", "utf8"));
    expect(second.writes).toEqual(["ok"]);

    emitBytes(first.child, EURO.subarray(2));
    expect(first.writes).toEqual(["€"]);

    emitBytes(first.child, EURO.subarray(0, 1));
    first.pty.close();
    const restarted = harness();
    restarted.start();
    emitBytes(restarted.child, Buffer.from("next", "utf8"));
    expect(restarted.writes).toEqual(["next"]);
  });

  // Kills: decoding each stdout pipe chunk on its own.
  it("keeps a non-ASCII error message intact when its frame is split across stdout reads", () => {
    const message = "failed to spawn shell /home/zoë/bin/zsh: Accès refusé €😀";
    const line = Buffer.from(`${JSON.stringify({ type: "error", message })}\n`, "utf8");
    for (let cut = 1; cut < line.length; cut++) {
      const outputChannel = { appendLine: vi.fn() };
      const h = harness({ outputChannel });
      h.start(false);
      h.child.stdout.emit("data", line.subarray(0, cut));
      h.child.stdout.emit("data", line.subarray(cut));

      expect(h.writes.join(""), `cut at byte ${cut}`).toContain(`[Nexus Local Shell Error] ${message}\r\n`);
      expect(outputChannel.appendLine).toHaveBeenCalledWith(expect.stringContaining(message));
    }
  });

  // Kills: decoding each stderr pipe chunk on its own.
  it("logs sidecar stderr intact when a character is split across reads", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const text = "thread 'main' panicked: répertoire";
      const bytes = Buffer.from(text, "utf8");
      const cut = bytes.indexOf(Buffer.from("é", "utf8")) + 1;
      const outputChannel = { appendLine: vi.fn() };
      const h = harness({ outputChannel });
      h.start();
      h.child.stderr.emit("data", bytes.subarray(0, cut));
      h.child.stderr.emit("data", bytes.subarray(cut));

      const logged = (outputChannel.appendLine.mock.calls as string[][])
        .map(([entry]) => entry)
        .filter((entry) => entry.includes("stderr: "))
        .map((entry) => entry.slice(entry.indexOf("stderr: ") + "stderr: ".length))
        .join("");
      expect(logged).toBe(text);
    } finally {
      consoleError.mockRestore();
    }
  });

  // Kills: one decoder shared by the stdout and stderr pipes. Bytes held for a
  // character split on one pipe must not be completed by the other pipe's read.
  it("keeps stdout and stderr decoding apart when reads interleave mid-character", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const message = "Accès refusé";
      const line = Buffer.from(`${JSON.stringify({ type: "error", message })}\n`, "utf8");
      const cut = line.indexOf(Buffer.from("è", "utf8")) + 1;
      const outputChannel = { appendLine: vi.fn() };
      const h = harness({ outputChannel });
      h.start(false);
      h.child.stdout.emit("data", line.subarray(0, cut));
      h.child.stderr.emit("data", Buffer.from("warning: slow pty", "utf8"));
      h.child.stdout.emit("data", line.subarray(cut));

      expect(h.writes.join("")).toContain(`[Nexus Local Shell Error] ${message}\r\n`);
      expect(outputChannel.appendLine).toHaveBeenCalledWith(expect.stringMatching(/stderr: warning: slow pty$/));
    } finally {
      consoleError.mockRestore();
    }
  });
});
