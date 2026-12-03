import { spawn } from "node:child_process";
import * as path from "node:path";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import * as vscode from "vscode";
import type { SessionPtyHandle } from "../../models/config";
import type { PtyOutputObserver } from "../macroAutoTrigger";
import type { TerminalOutputHighlighter, TerminalHighlighterStream } from "../terminalHighlighter";
import { PtyObserverHub } from "../terminal/ptyObserverHub";
import { CLEAR_VISIBLE_SCREEN } from "../terminal/terminalEscapes";
import { OscContextFilter } from "../terminal/oscContextFilter";

const MAX_FRAME_LENGTH = 1024 * 1024;
const EARLY_TERMINATION_WINDOW_MS = 5_000;

type LocalPtyState = "idle" | "spawning" | "running" | "failed" | "exited" | "closing" | "disposed";

interface LocalPtyFrame {
  type: string;
  data?: string;
  message?: string;
  code?: number | null;
}

export interface LocalPtySidecarProcess {
  stdout: Readable;
  stderr: Readable;
  stdin: Writable;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
}

export type LocalPtySidecarSpawner = (sidecarPath: string) => LocalPtySidecarProcess;
export interface LocalShellOutputChannel {
  appendLine(value: string): void;
}

export interface LocalShellPtyOptions {
  sidecarPath: string;
  shellPath: string;
  shellArgs?: string[];
  cwd?: string;
  env?: Record<string, string | null | undefined>;
  terminalName: string;
  startupCommand?: string;
  spawnSidecar?: LocalPtySidecarSpawner;
  outputChannel?: LocalShellOutputChannel;
  highlighter?: TerminalOutputHighlighter;
}

export interface LocalShellEarlyTerminationEvent {
  code: number | null;
}

function encodeBase64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

function asBuffer(chunk: Buffer | string): Buffer {
  return typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
}

function startupCommandInput(command: string): string {
  return `${command}\n`;
}

function defaultSpawnSidecar(sidecarPath: string): LocalPtySidecarProcess {
  return spawn(sidecarPath, [], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  }) as LocalPtySidecarProcess;
}

export function localPtyPlatformKey(platform = process.platform, arch = process.arch): string | undefined {
  if (platform === "win32" && (arch === "x64" || arch === "arm64")) return `win32-${arch}`;
  if (platform === "linux" && (arch === "x64" || arch === "arm64")) return `linux-${arch}`;
  if (platform === "darwin" && (arch === "x64" || arch === "arm64")) return `darwin-${arch}`;
  return undefined;
}

export function resolveLocalPtySidecarPath(extensionPath: string): string {
  const key = localPtyPlatformKey();
  if (!key) {
    throw new Error(`Local Shell auto-trigger is not supported on ${process.platform}-${process.arch}.`);
  }
  const binary = process.platform === "win32" ? "nexus-local-pty.exe" : "nexus-local-pty";
  return path.join(extensionPath, "dist", "native", "local-pty", key, binary);
}

export class LocalShellPty implements vscode.Pseudoterminal, SessionPtyHandle {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  private readonly closeEmitter = new vscode.EventEmitter<number | void>();
  private readonly earlyTerminateEmitter = new vscode.EventEmitter<LocalShellEarlyTerminationEvent>();
  private readonly startupCompleteEmitter = new vscode.EventEmitter<void>();
  private readonly observerHub = new PtyObserverHub(undefined, false);
  private readonly oscFilter = new OscContextFilter();
  private readonly queuedInput: string[] = [];
  private readonly spawnSidecar: LocalPtySidecarSpawner;
  private readonly highlighterStream?: TerminalHighlighterStream;
  private sidecar?: LocalPtySidecarProcess;
  /**
   * Incremental UTF-8 decode of the shell's PTY output. The sidecar forwards
   * each raw PTY read (up to 8 KiB) as one base64 `data` frame, and a read ends
   * wherever the shell's write or the buffer did, without regard to character
   * boundaries, so decoding each frame on its own rendered both halves of a
   * split multibyte character as U+FFFD. One decoder per sidecar process, created in
   * open(): a LocalShellPty is opened once, so a reopened profile or a Local
   * Server restart is a new instance with its own decoder, and bytes held for
   * one shell can never prefix another's output.
   */
  private outputDecoder?: StringDecoder;
  private stdoutBuffer = "";
  private state: LocalPtyState = "idle";
  private startupWindowTimer?: ReturnType<typeof setTimeout>;
  private startupWindowActive = false;
  private startupCompleted = false;

  public readonly onDidWrite = this.writeEmitter.event;
  public readonly onDidClose = this.closeEmitter.event;
  public readonly onDidTerminateEarly = this.earlyTerminateEmitter.event;
  public readonly onDidStartupComplete = this.startupCompleteEmitter.event;

  public constructor(private readonly options: LocalShellPtyOptions) {
    this.spawnSidecar = options.spawnSidecar ?? defaultSpawnSidecar;
    this.highlighterStream =
      typeof (options.highlighter as { createStream?: unknown } | undefined)?.createStream === "function"
        ? options.highlighter?.createStream((text) => this.writeEmitter.fire(text))
        : undefined;
  }

  public open(dimensions?: vscode.TerminalDimensions): void {
    if (this.state !== "idle") return;
    this.state = "spawning";
    this.startupCompleted = false;
    this.startupWindowActive = true;
    this.startupWindowTimer = setTimeout(() => {
      this.startupWindowTimer = undefined;
      if (this.state === "running") {
        this.finishStartup();
      } else {
        this.startupWindowActive = false;
      }
    }, EARLY_TERMINATION_WINDOW_MS);
    this.log(`Starting ${this.options.terminalName}`);
    this.log(`Sidecar: ${this.options.sidecarPath}`);
    this.log(`Shell: ${this.options.shellPath}${this.options.shellArgs?.length ? ` ${this.options.shellArgs.join(" ")}` : ""}`);
    this.outputDecoder = new StringDecoder("utf8");
    // The protocol pipes get decoders of their own, separate from the PTY data
    // one and from each other: they carry different byte streams. Splitting
    // lines is safe on any read (0x0A never occurs inside a multibyte
    // sequence), but decoding each read on its own is safe only if no read ends
    // inside a character. The sidecar writes each frame whole, so that takes a
    // frame straddling a read boundary (an error frame at the end of a burst of
    // output larger than one pipe read) — rare, but then a non-ASCII error
    // message (a profile path, a localized OS error on Windows) would reach the
    // terminal and the log with U+FFFD in it. Decoding across reads makes that
    // case correct rather than merely unlikely.
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    try {
      const sidecar = this.spawnSidecar(this.options.sidecarPath);
      this.sidecar = sidecar;
      sidecar.stdout.on("data", (chunk: Buffer | string) => this.handleStdout(stdoutDecoder.write(asBuffer(chunk))));
      sidecar.stderr.on("data", (chunk: Buffer | string) => this.handleStderr(stderrDecoder.write(asBuffer(chunk))));
      sidecar.on("error", (error) => this.fail(error.message));
      sidecar.on("exit", (code) => this.handleExit(code));
      this.sendFrame({
        type: "spawn",
        shellPath: this.options.shellPath,
        shellArgs: this.options.shellArgs ?? [],
        cwd: this.options.cwd,
        env: this.options.env,
        rows: dimensions?.rows ?? 24,
        cols: dimensions?.columns ?? 80
      });
    } catch (error) {
      this.failBeforeReady(error instanceof Error ? error.message : String(error));
    }
  }

  public close(): void {
    this.dispose("closing");
  }

  public handleInput(data: string): void {
    if (this.observerHub.isInputBlocked) {
      const notice = this.observerHub.consumeLockedNotice();
      if (notice) this.writeEmitter.fire(notice);
      return;
    }
    this.writeProgrammatic(data);
  }

  public setDimensions(dimensions: vscode.TerminalDimensions): void {
    if (this.state === "disposed" || this.state === "failed") return;
    this.sendFrame({
      type: "resize",
      rows: dimensions.rows,
      cols: dimensions.columns
    });
  }

  public addOutputObserver(observer: PtyOutputObserver): vscode.Disposable {
    return this.observerHub.addOutputObserver(observer);
  }

  public setInputBlocked(blocked: boolean): void {
    this.observerHub.setInputBlocked(blocked);
  }

  public writeProgrammatic(data: string): void {
    if (this.state === "idle" || this.state === "spawning") {
      this.queuedInput.push(data);
      return;
    }
    if (this.state !== "running") return;
    this.sendInput(data);
  }

  public resetTerminal(): void {
    // Visible screen only, like every other pty here. Reset never touches the
    // TerminalCaptureBuffer, so wiping the scrollback too made Reset and Clear
    // Scrollback — adjacent entries in the same menu — look identical while
    // only one of them actually emptied the buffer: after a Reset the screen
    // was blank and Copy All still returned the whole history.
    this.writeEmitter.fire(CLEAR_VISIBLE_SCREEN);
  }

  public markShuttingDown(reason: string): void {
    if (this.state === "disposed" || this.state === "closing") return;
    this.state = "closing";
    this.flushOutputDecoder();
    this.pauseIntervalMacros();
    this.flushHighlightedOutput();
    this.writeEmitter.fire(`\r\n[Nexus Local Shell] ${reason}\r\n`);
    this.writeEmitter.fire("[Nexus Local Shell] Close this terminal and reopen the profile to reconnect.\r\n");
    this.sendFrame({ type: "kill" });
    this.sidecar?.kill();
    this.sidecar = undefined;
  }

  public waitForStartup(timeoutMs = EARLY_TERMINATION_WINDOW_MS + 500): Promise<boolean> {
    if (this.startupCompleted) return Promise.resolve(true);
    if (this.state === "failed" || this.state === "exited" || this.state === "closing" || this.state === "disposed") {
      return Promise.resolve(false);
    }

    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout>;
      const disposables: vscode.Disposable[] = [];
      const settle = (started: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        for (const disposable of disposables) disposable.dispose();
        resolve(started);
      };

      disposables.push(this.onDidStartupComplete(() => settle(true)));
      disposables.push(this.onDidTerminateEarly(() => settle(false)));
      disposables.push(this.onDidClose(() => settle(false)));
      timer = setTimeout(() => settle(false), Math.max(0, timeoutMs));
    });
  }

  private handleStdout(text: string): void {
    this.stdoutBuffer += text;
    if (this.stdoutBuffer.length > MAX_FRAME_LENGTH) {
      this.fail("Local PTY sidecar sent an oversized protocol frame.");
      return;
    }
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line) this.handleFrameLine(line);
      newline = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleFrameLine(line: string): void {
    let frame: LocalPtyFrame;
    try {
      frame = JSON.parse(line) as LocalPtyFrame;
    } catch {
      this.fail("Local PTY sidecar sent malformed JSON.");
      return;
    }

    switch (frame.type) {
      case "ready":
        if (this.state !== "spawning") return;
        this.state = "running";
        if (this.options.startupCommand) {
          this.queuedInput.unshift(startupCommandInput(this.options.startupCommand));
        }
        while (this.queuedInput.length > 0) {
          this.sendInput(this.queuedInput.shift() ?? "");
        }
        if (!this.startupWindowActive) {
          this.finishStartup();
        }
        break;
      case "data": {
        // No decoder: the tab was closed (see dispose), and nothing may render.
        const decoder = this.outputDecoder;
        if (!decoder || !frame.data) break;
        // A frame that only starts a character decodes to "": nothing to show
        // yet, so observers and the highlighter are not handed an empty chunk.
        const output = decoder.write(Buffer.from(frame.data, "base64"));
        if (output.length > 0) this.emitOutput(output);
        break;
      }
      case "exit":
        this.handleExit(typeof frame.code === "number" ? frame.code : 0);
        break;
      case "error":
        if (this.state === "spawning") {
          this.failBeforeReady(frame.message ?? "Local PTY sidecar failed before startup completed.");
        } else {
          this.fail(frame.message ?? "Local PTY sidecar failed.");
        }
        break;
      default:
        this.fail(`Local PTY sidecar sent unknown frame type "${frame.type}".`);
        break;
    }
  }

  private handleStderr(chunk: string): void {
    const text = chunk.trim();
    if (text) {
      this.log(`stderr: ${text}`);
      console.error(`[Nexus Local Shell] ${text}`);
    }
  }

  private handleExit(code: number | null): void {
    if (this.state === "disposed" || this.state === "exited" || this.state === "closing" || this.state === "failed") return;
    if (this.state === "spawning") {
      this.failBeforeReady(`Local Shell sidecar exited before startup completed. Exit code: ${code ?? "unknown"}.`);
      return;
    }
    // Early or not is decided by when the exit frame arrives, which can lag
    // the shell's actual exit by the sidecar's output drain wait: about 200 ms
    // on every Windows exit, about 1 s while a background process keeps
    // writing to the PTY, at most 5 s if this side stops reading the sidecar
    // (EXIT_OUTPUT_DRAIN in native/local-pty/src/main.rs). A shell that dies
    // just inside the EARLY_TERMINATION_WINDOW_MS window can therefore be
    // treated as a normal exit.
    if (this.startupWindowActive) {
      this.failEarlyAfterReady(code);
      return;
    }
    this.state = "exited";
    this.clearStartupWindowTimer();
    this.flushOutputDecoder();
    this.pauseIntervalMacros();
    this.flushHighlightedOutput();
    this.disposeObservers();
    this.closeEmitter.fire(code ?? undefined);
  }

  private failBeforeReady(message: string): void {
    if (this.state === "disposed" || this.state === "failed") return;
    this.state = "failed";
    this.clearStartupWindowTimer();
    this.log(`Sidecar exited before ready: ${message}`);
    this.flushOutputDecoder();
    this.flushHighlightedOutput();
    this.writeEmitter.fire(`\r\n[Nexus Local Shell Error] ${message}\r\n`);
    this.writeEmitter.fire(`[Nexus Local Shell] Sidecar: ${this.options.sidecarPath}\r\n`);
    this.writeEmitter.fire("[Nexus Local Shell] See the Nexus Local Shell output channel for startup details.\r\n");
    this.pauseIntervalMacros();
    this.disposeObservers();
    this.sidecar = undefined;
    this.earlyTerminateEmitter.fire({ code: null });
  }

  private failEarlyAfterReady(code: number | null): void {
    if (this.state === "disposed" || this.state === "failed") return;
    this.state = "failed";
    this.clearStartupWindowTimer();
    this.log(`Shell exited during startup window. Exit code: ${code ?? "unknown"}.`);
    this.flushOutputDecoder();
    this.flushHighlightedOutput();
    this.writeEmitter.fire(`\r\n[Nexus Local Shell Error] Shell exited shortly after startup. Exit code: ${code ?? "unknown"}.\r\n`);
    this.writeEmitter.fire("[Nexus Local Shell] The terminal remains open so startup output can be reviewed.\r\n");
    this.writeEmitter.fire("[Nexus Local Shell] Close this terminal and reopen the profile to retry.\r\n");
    this.pauseIntervalMacros();
    this.disposeObservers();
    this.sidecar?.kill();
    this.sidecar = undefined;
    this.earlyTerminateEmitter.fire({ code });
  }

  private fail(message: string): void {
    if (this.state === "disposed") return;
    this.state = "failed";
    this.clearStartupWindowTimer();
    this.log(`Failed: ${message}`);
    this.flushOutputDecoder();
    this.flushHighlightedOutput();
    this.writeEmitter.fire(`\r\n[Nexus Local Shell Error] ${message}\r\n`);
    this.pauseIntervalMacros();
    this.disposeObservers();
    this.closeEmitter.fire(1);
  }

  private sendInput(data: string): void {
    if (!data) return;
    this.sendFrame({ type: "input", data: encodeBase64(data) });
  }

  private sendFrame(frame: Record<string, unknown>): void {
    this.sidecar?.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  private log(message: string): void {
    this.options.outputChannel?.appendLine(`[${new Date().toISOString()}] ${message}`);
  }

  private pauseIntervalMacros(): void {
    this.observerHub.pauseIntervalMacros();
  }

  /**
   * The single fan-out point for decoded shell output: every observer (scripts,
   * macro auto-trigger, Copy All capture) and the highlighter/terminal see the
   * same text, after UTF-8 decoding and the OSC context filter.
   */
  private emitOutput(rawText: string): void {
    const filtered = this.oscFilter.filter(rawText);
    this.observerHub.notifyOutput(filtered, this.highlighterStream, this.options.highlighter, (rendered) =>
      this.writeEmitter.fire(rendered)
    );
  }

  /**
   * Emits what the decoder is holding when the shell's session ends (exit,
   * sidecar failure, extension shutdown). Every caller sets `state` first, so
   * an observer reacting to the tail cannot write into the ending shell
   * (writeProgrammatic only sends while running), and calls this before the
   * interval-macro pause and the highlighter flush: the tail is the shell's
   * last output, so no observer receives output after being paused and none of
   * it is stranded in the highlighter behind the exit banner. A held tail is a
   * sequence the shell's output stopped in the middle of; `end()` shows it as
   * one U+FFFD where it happened rather than losing it without a trace.
   *
   * `end()` also empties the decoder, which is kept rather than discarded:
   * output can still arrive after the exit frame, and a tab kept open after an
   * early exit still shows it. The sidecar holds `exit` back until its PTY
   * reader reaches EOF, but only for a bounded wait (EXIT_OUTPUT_DRAIN in
   * native/local-pty/src/main.rs): a background process holding the PTY open,
   * or on Windows a pseudoconsole that reports EOF only once it is closed, ends
   * the wait on its timeout, and output after that follows `exit`. Idempotent.
   */
  private flushOutputDecoder(): void {
    const tail = this.outputDecoder?.end() ?? "";
    if (tail.length > 0) this.emitOutput(tail);
  }

  private disposeObservers(): void {
    this.observerHub.disposeAll();
  }

  private flushHighlightedOutput(): void {
    this.highlighterStream?.flush();
  }

  private finishStartup(): void {
    if (this.startupCompleted) return;
    this.startupCompleted = true;
    this.clearStartupWindowTimer();
    this.startupCompleteEmitter.fire();
  }

  private clearStartupWindowTimer(): void {
    this.startupWindowActive = false;
    if (this.startupWindowTimer) {
      clearTimeout(this.startupWindowTimer);
      this.startupWindowTimer = undefined;
    }
  }

  private dispose(nextState: LocalPtyState): void {
    if (this.state === "disposed") return;
    this.state = nextState;
    this.clearStartupWindowTimer();
    this.pauseIntervalMacros();
    this.sendFrame({ type: "kill" });
    this.sidecar?.kill();
    this.sidecar = undefined;
    // Dropped, not flushed: dispose is the user closing the tab (an exit or
    // failure has already flushed it), so a held partial character was cut off
    // by that close, not by the shell, and there is no tab left to show it.
    // Clearing the field also stops any frame still in the pipe from rendering.
    this.outputDecoder = undefined;
    this.oscFilter.reset();
    this.highlighterStream?.dispose();
    this.disposeObservers();
    this.state = "disposed";
    this.writeEmitter.dispose();
    this.closeEmitter.dispose();
    this.earlyTerminateEmitter.dispose();
    this.startupCompleteEmitter.dispose();
  }
}
