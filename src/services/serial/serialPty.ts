import { StringDecoder } from "node:string_decoder";
import * as vscode from "vscode";
import type { SessionLogger } from "../../logging/terminalLogger";
import type { SessionTranscript } from "../../logging/sessionTranscriptLogger";
import type { TerminalOutputHighlighter, TerminalHighlighterStream } from "../terminalHighlighter";
import type { PtyOutputObserver } from "../macroAutoTrigger";
import { CLEAR_VISIBLE_SCREEN, RESET_INTERACTIVE_MODES, isTerminalGeneratedReport } from "../terminal/terminalEscapes";
import { PtyObserverHub } from "../terminal/ptyObserverHub";
import { toParityCode } from "../../utils/helpers";
import type { OpenPortParams } from "./protocol";
import { SerialOpeningDataBuffer } from "./serialOpeningDataBuffer";
import type { SerialInputState, SerialUserInput } from "./serialUserInput";

export interface SerialTransport {
  openPort(options: OpenPortParams, sessionId?: string): Promise<string>;
  writePort(sessionId: string, data: Buffer): Promise<void>;
  closePort(sessionId: string): Promise<void>;
  onDidReceiveData(listener: (sessionId: string, data: Buffer) => void): () => void;
  onDidReceiveError(listener: (sessionId: string, message: string) => void): () => void;
  onDidDisconnect(listener: (sessionId: string, reason: string) => void): () => void;
}

export type SerialPtyOptions = OpenPortParams;

export interface SerialPtyCallbacks {
  /** One reminder per dedicated-input enable cycle, for genuine native terminal input only. */
  onDedicatedInput?(): void;
  /** A late open must not register a session for a profile removed during openPort. */
  isProfileCurrent?(): boolean;
  onStartRejected?(): void;
  onStartCleanupComplete?(error?: unknown): void;
  onSessionOpened(sessionId: string): void;
  onSessionClosed(sessionId: string): void;
  onDataReceived?(sessionId: string): void;
}

export class SerialPty implements vscode.Pseudoterminal, vscode.Disposable, SerialUserInput {
  private readonly inputStateEmitter = new vscode.EventEmitter<SerialInputState>();
  private connectionEpoch = 0;
  private dedicatedInputEnabled = false;
  private dedicatedInputNotified = false;
  public readonly onDidChangeInputState: vscode.Event<SerialInputState> = this.inputStateEmitter.event;
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  private readonly closeEmitter = new vscode.EventEmitter<void>();
  private readonly nameEmitter = new vscode.EventEmitter<string>();
  private sidecarSessionId?: string;
  private openingSessionId?: string;
  private openingPort = false;
  private readonly openingData = new SerialOpeningDataBuffer();
  private dataSubscription?: () => void;
  private errorSubscription?: () => void;
  private disconnectSubscription?: () => void;
  private disposed = false;
  private disconnected = false;
  private failed = false;
  private shuttingDown = false;
  private activityIndicator = false;
  private readonly highlighterStream?: TerminalHighlighterStream;
  /**
   * Incremental UTF-8 decode of the port's output. A serial read returns
   * whatever the UART and driver have buffered, often a few bytes, so a
   * multibyte character routinely straddles two `portData` notifications;
   * decoding each Buffer on its own renders both halves as U+FFFD. The sidecar
   * forwards raw bytes (base64 per read), so this is the first point that sees
   * text. One per PTY: a Standard tab opens its port once and never
   * reconnects (a key press after a disconnect closes it), so no later stream
   * exists for a held tail to leak into. Ended at disconnect and shutdown.
   */
  private readonly outputDecoder = new StringDecoder("utf8");

  private readonly observerHub: PtyObserverHub;

  public constructor(
    private readonly transport: SerialTransport,
    private readonly options: SerialPtyOptions,
    private readonly callbacks: SerialPtyCallbacks,
    private readonly logger: SessionLogger,
    private readonly transcript?: SessionTranscript,
    private readonly highlighter?: TerminalOutputHighlighter,
    outputObserver?: PtyOutputObserver
  ) {
    this.highlighterStream =
      typeof (highlighter as { createStream?: unknown } | undefined)?.createStream === "function"
        ? highlighter?.createStream((text) => this.writeEmitter.fire(text))
        : undefined;
    this.observerHub = new PtyObserverHub(outputObserver);
  }

  public getInputState(): SerialInputState {
    const status = this.disposed ? "closed" : this.shuttingDown ? "stopped" : this.failed || this.disconnected ? "disconnected" : this.sidecarSessionId ? "connected" : "opening";
    return {
      connectionEpoch: this.connectionEpoch,
      connected: status === "connected",
      status,
      inputLocked: this.observerHub.isInputBlocked,
      dedicatedInputEnabled: this.dedicatedInputEnabled,
      path: this.options.path
    };
  }

  private fireInputState(): void {
    this.inputStateEmitter.fire(this.getInputState());
  }

  public setDedicatedInputEnabled(enabled: boolean): void {
    if (this.disposed || this.dedicatedInputEnabled === enabled) return;
    this.dedicatedInputEnabled = enabled;
    this.dedicatedInputNotified = false;
    this.fireInputState();
  }

  public async sendUserInput(data: string, expectedConnectionEpoch: number): Promise<void> {
    const state = this.getInputState();
    if (!state.connected) throw new Error(`Serial session is ${state.status}. Nothing was sent.`);
    if (state.connectionEpoch !== expectedConnectionEpoch) throw new Error("Serial connection changed. Run the send again. Nothing was sent.");
    if (state.inputLocked) throw new Error("Serial input is locked by a script. Nothing was sent.");
    // Select the transport synchronously with validation: reconnect cannot retarget this write.
    const sessionId = this.sidecarSessionId;
    if (!sessionId) throw new Error("Serial session is disconnected. Nothing was sent.");
    try {
      await this.transport.writePort(sessionId, Buffer.from(data, "utf8"));
    } catch (error) {
      // A restarted sidecar can lose this session without a disconnect event. An old
      // write must never mark a replacement connection lost, even if its ID is reused.
      if (this.connectionEpoch === expectedConnectionEpoch && this.isCurrentTransport(sessionId) &&
        error instanceof Error && error.message.includes("unknown serial session")) {
        this.handleDisconnect("Port no longer available");
      }
      throw error;
    }
    // A delayed driver acknowledgement cannot confirm delivery for a replacement connection.
    if (!this.getInputState().connected || this.connectionEpoch !== expectedConnectionEpoch) {
      throw new Error("Serial connection changed during send. Delivery could not be confirmed.");
    }
  }

  public addOutputObserver(observer: PtyOutputObserver): vscode.Disposable {
    return this.observerHub.addOutputObserver(observer);
  }

  public setInputBlocked(blocked: boolean): void {
    this.observerHub.setInputBlocked(blocked);
    if (!this.disposed) this.fireInputState();
  }

  public writeProgrammatic(data: string): void {
    if (this.disposed || this.disconnected || this.failed || !this.sidecarSessionId) return;
    void this.transport.writePort(this.sidecarSessionId, Buffer.from(data, "utf8")).catch(() => {
      /* best-effort; ConnectionLost surfaces via NexusCore.onDidChange */
    });
  }

  public resetTerminal(): void {
    if (this.disposed) return;
    this.writeEmitter.fire(CLEAR_VISIBLE_SCREEN);
  }

  public readonly onDidWrite: vscode.Event<string> = this.writeEmitter.event;
  public readonly onDidClose: vscode.Event<void> = this.closeEmitter.event;
  public readonly onDidChangeName: vscode.Event<string> = this.nameEmitter.event;

  private get baseName(): string {
    return `Nexus Serial: ${this.options.path}`;
  }

  public setActivityIndicator(active: boolean): void {
    if (this.activityIndicator === active || this.disposed || this.disconnected) {
      return;
    }
    this.activityIndicator = active;
    this.nameEmitter.fire(active ? `\u25cf ${this.baseName}` : this.baseName);
  }

  public open(): void {
    void this.start();
  }

  public close(): void {
    this.dispose();
  }

  public handleInput(data: string, source: "terminal" | "macro" = "terminal"): void {
    if (this.disposed) return;
    if (source === "terminal" && this.dedicatedInputEnabled) {
      if (!isTerminalGeneratedReport(data) && !this.dedicatedInputNotified) {
        this.dedicatedInputNotified = true;
        this.callbacks.onDedicatedInput?.();
      }
      return;
    }
    if (this.shuttingDown) {
      return;
    }
    if (this.observerHub.isInputBlocked) {
      const notice = this.observerHub.consumeLockedNotice();
      if (notice) this.writeEmitter.fire(notice);
      return;
    }
    if (this.failed || this.disconnected) {
      // Only a real key press closes the tab. An auto-trigger macro is not one:
      // it fires on a timer after the output it matched, which can be the port's
      // last output, the U+FFFD of a character the port died in, or a prompt
      // that arrived in the same tick as the disconnect. Reports the terminal
      // generates itself (focus, mouse) are not a key press either.
      if (source !== "terminal" || isTerminalGeneratedReport(data)) {
        return;
      }
      this.dispose();
      return;
    }
    if (!this.sidecarSessionId) {
      return;
    }
    void this.transport.writePort(this.sidecarSessionId, Buffer.from(data, "utf8")).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : "unknown serial write error";
      this.logger.log(`serial write failed ${message}`);
      if (message.includes("unknown serial session")) {
        this.handleDisconnect("Port no longer available");
      } else {
        this.writeEmitter.fire(`\r\n[Nexus Serial Error] ${message}\r\n`);
      }
    });
  }

  public markShuttingDown(reason: string): void {
    if (this.disposed || this.shuttingDown) {
      return;
    }
    this.shuttingDown = true;
    // As in handleDisconnect: `disconnected` before the tail, which goes out
    // before the input-state change and the interval-macro pause. The port is
    // still open here, so the flag is what keeps an observer reacting to the
    // tail from writing to it.
    this.disconnected = true;
    this.flushOutputDecoder();
    this.connectionEpoch++;
    this.fireInputState();
    if (this.disposed) return;
    this.observerHub.pauseIntervalMacros();
    this.highlighterStream?.flush();
    // Extension deactivate reaches the PTYs here — force the buffered
    // transcript tail to disk before the host goes away.
    this.transcript?.flush?.();
    this.releaseSubscriptions();
    this.activityIndicator = false;
    this.writeEmitter.fire(RESET_INTERACTIVE_MODES);
    this.nameEmitter.fire(`${this.baseName} [Disconnected]`);
    this.writeEmitter.fire(`\r\n\r\n[Nexus Serial] ${reason}\r\n`);
    this.writeEmitter.fire("[Nexus Serial] Close this terminal and reopen the serial profile to reconnect.\r\n");
    this.logger.log(`marked shutting down: ${reason}`);
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.connectionEpoch++;
    this.fireInputState();
    this.inputStateEmitter.dispose();
    // A held partial character is dropped, not flushed: dispose on a live port
    // is the user ending the session (closing the tab, Disconnect, removing the
    // profile; a lost port has already flushed), so the character was cut off
    // by that close, not by the device or the link. Recording U+FFFD in the
    // transcript would mark a fault that never happened.
    this.highlighterStream?.dispose();
    this.observerHub.disposeAll();

    const sessionId = this.releaseSubscriptions();

    if (sessionId) {
      this.callbacks.onSessionClosed(sessionId);
      void this.transport.closePort(sessionId).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "unknown serial close error";
        this.logger.log(`serial close failed ${message}`);
      });
    }

    this.transcript?.close();
    this.logger.log("serial terminal closed");
    this.logger.close();
    this.nameEmitter.dispose();
    this.closeEmitter.fire();
    this.writeEmitter.dispose();
    this.closeEmitter.dispose();
  }

  /** Clear sidecar session and event subscriptions; returns the former session ID. */
  private releaseSubscriptions(): string | undefined {
    const sessionId = this.sidecarSessionId;
    this.sidecarSessionId = undefined;
    this.openingSessionId = undefined;
    this.openingPort = false;
    this.openingData.clear();
    this.dataSubscription?.();
    this.errorSubscription?.();
    this.disconnectSubscription?.();
    this.dataSubscription = undefined;
    this.errorSubscription = undefined;
    this.disconnectSubscription = undefined;
    return sessionId;
  }

  private handleDisconnect(message: string): void {
    if (this.disposed || this.disconnected) {
      return;
    }
    // `disconnected` first, so an observer reacting to the decoder tail cannot
    // write into the lost port: writeProgrammatic checks it, and an auto-trigger
    // macro (handleInput with source "macro") is dropped rather than taken as
    // the key press that closes the tab. The tail is the port's last output, so
    // it goes out before the interval-macro pause (no output reaches observers
    // after they are paused) and before the input state change, whose
    // listeners may close the terminal synchronously.
    this.disconnected = true;
    this.flushOutputDecoder();
    this.observerHub.pauseIntervalMacros();
    this.connectionEpoch++;
    this.fireInputState();
    if (this.disposed) return;
    this.highlighterStream?.flush();
    this.transcript?.flush?.();

    const sessionId = this.releaseSubscriptions();

    this.logger.log(`serial port disconnected: ${message}`);

    if (sessionId) {
      this.callbacks.onSessionClosed(sessionId);
    }

    this.activityIndicator = false;
    this.writeEmitter.fire(RESET_INTERACTIVE_MODES);
    this.nameEmitter.fire(`${this.baseName} [Disconnected]`);
    this.writeEmitter.fire(`\r\n\r\n[Nexus Serial] Port disconnected.\r\n`);
    this.writeEmitter.fire("[Nexus Serial] Press any key to close this terminal.\r\n");
  }

  private async start(): Promise<void> {
    try {
      // The sidecar may emit portData before its openPort response reaches this PTY.
      // Pass a session ID up front so this buffer cannot collect another PTY's traffic.
      const openingSessionId = globalThis.crypto.randomUUID();
      this.openingSessionId = openingSessionId;
      this.openingPort = true;
      this.dataSubscription = this.transport.onDidReceiveData((eventSessionId, data) => {
        if (eventSessionId !== this.sidecarSessionId) {
          if (this.openingPort && eventSessionId === this.openingSessionId) {
            this.openingData.capture(eventSessionId, data);
          }
          return;
        }
        this.handleData(eventSessionId, data);
      });

      const sessionId = await this.transport.openPort(this.options, openingSessionId);
      if (this.disposed || this.shuttingDown) {
        this.openingPort = false;
        this.openingData.clear();
        await this.transport.closePort(sessionId);
        return;
      }
      if (this.callbacks.isProfileCurrent?.() === false) {
        // Bulk profile removal cannot see a port until onSessionOpened registers
        // it. Close the port here, before that callback can revive the session.
        this.dispose();
        // Cancel dependent commands before waiting for a potentially slow close.
        this.callbacks.onStartRejected?.();
        try {
          await this.transport.closePort(sessionId);
          this.callbacks.onStartCleanupComplete?.(undefined);
        } catch (error) {
          this.callbacks.onStartCleanupComplete?.(error);
        }
        return;
      }
      if (this.disposed || this.shuttingDown) {
        await this.transport.closePort(sessionId);
        return;
      }
      this.sidecarSessionId = sessionId;
      this.connectionEpoch++;
      this.callbacks.onSessionOpened(sessionId);
      if (!this.isCurrentTransport(sessionId)) return;
      this.logger.log(
        `serial connected path=${this.options.path} baud=${this.options.baudRate} parity=${this.options.parity ?? "none"} dataBits=${this.options.dataBits ?? 8} stopBits=${this.options.stopBits ?? 1} rtscts=${this.options.rtscts ? "on" : "off"}`
      );
      this.writeEmitter.fire(
        `\r\n[Nexus Serial] Connected ${this.options.path} @ ${this.options.baudRate} (${this.options.dataBits ?? 8}${toParityCode(this.options.parity)}${this.options.stopBits ?? 1})\r\n`
      );
      if (!this.isCurrentTransport(sessionId)) return;

      this.openingPort = false;
      this.openingSessionId = undefined;
      for (const data of this.openingData.takeFor(sessionId)) {
        if (!this.isCurrentTransport(sessionId)) return;
        this.handleData(sessionId, data);
      }
      if (!this.isCurrentTransport(sessionId)) return;
      this.errorSubscription = this.transport.onDidReceiveError((eventSessionId, errorMessage) => {
        if (eventSessionId !== this.sidecarSessionId) {
          return;
        }
        this.logger.log(`serial port error ${errorMessage}`);
        this.highlighterStream?.flush();
        this.writeEmitter.fire(`\r\n[Nexus Serial Error] ${errorMessage}\r\n`);
      });
      this.disconnectSubscription = this.transport.onDidDisconnect((eventSessionId, reason) => {
        if (eventSessionId !== this.sidecarSessionId) {
          return;
        }
        this.handleDisconnect(reason);
      });
      // State listeners may close the terminal synchronously; publish only after setup owns no further work.
      this.fireInputState();
    } catch (error) {
      this.releaseSubscriptions();
      const message = error instanceof Error ? error.message : "unknown serial connection error";
      this.logger.log(`serial connect failed ${message}`);
      this.writeEmitter.fire(`\r\n[Nexus Serial] Connection failed: ${message}\r\n\r\nPress any key to close.\r\n`);
      this.failed = true;
      if (!this.disposed) this.fireInputState();
    }
  }

  private isCurrentTransport(sessionId: string): boolean {
    return this.getInputState().connected && this.sidecarSessionId === sessionId;
  }

  private handleData(eventSessionId: string, data: Buffer): void {
    // A read that is only the head of a split character decodes to "": nothing
    // to show yet, and the read carrying the rest reports the activity.
    const output = this.outputDecoder.write(data);
    if (output.length === 0) {
      return;
    }
    this.emitOutput(output);
    this.callbacks.onDataReceived?.(eventSessionId);
  }

  /**
   * The single fan-out point for decoded port output: the output log, the
   * transcript, every observer (scripts, macro auto-trigger, Copy All capture)
   * and the highlighter/terminal all see the same text.
   */
  private emitOutput(output: string): void {
    this.logger.logOutput?.(`serial stdout ${JSON.stringify(output)}`);
    this.transcript?.write(output);
    this.observerHub.notifyOutput(output, this.highlighterStream, this.highlighter, (rendered) =>
      this.writeEmitter.fire(rendered)
    );
  }

  /**
   * Ends the decoder and emits what it was holding, ahead of the highlighter
   * and transcript flushes and the banner. A held tail is a character the port
   * was lost in the middle of; `end()` renders it as one U+FFFD where it
   * happened, rather than losing it without a trace. Not called for a
   * `portError` notification: the sidecar reports a port error without closing
   * the port, so the rest of the character may still arrive.
   */
  private flushOutputDecoder(): void {
    const tail = this.outputDecoder.end();
    if (tail.length > 0) {
      this.emitOutput(tail);
    }
  }

}
