import { StringDecoder } from "node:string_decoder";
import * as vscode from "vscode";
import type { SerialDeviceHint, SerialProfile, SerialSessionStatus } from "../../models/config";
import type { SessionLogger } from "../../logging/terminalLogger";
import type { SessionTranscript } from "../../logging/sessionTranscriptLogger";
import type { TerminalOutputHighlighter, TerminalHighlighterStream } from "../terminalHighlighter";
import type { PtyOutputObserver } from "../macroAutoTrigger";
import { CLEAR_VISIBLE_SCREEN, RESET_INTERACTIVE_MODES, isTerminalGeneratedReport } from "../terminal/terminalEscapes";
import { PtyObserverHub } from "../terminal/ptyObserverHub";
import { toParityCode } from "../../utils/helpers";
import type { SerialTransport } from "./serialPty";
import { isSerialRuntimeMissingError } from "./errorMatchers";
import type { OpenPortParams, SerialPortInfo } from "./protocol";
import { SerialOpeningDataBuffer } from "./serialOpeningDataBuffer";
import type { SerialInputState, SerialUserInput } from "./serialUserInput";

const SMART_FOLLOW_POLL_MS = 2000;
const STOPPED_INPUT_HINT_INTERVAL_MS = 1000;

/** Normalize a serial port path for case-insensitive comparison on Windows. */
export function normalizePortPath(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

export interface SmartSerialTransport extends SerialTransport {
  listPorts(): Promise<SerialPortInfo[]>;
}

export interface SmartFollowPromptInput {
  profileName: string;
  preferredPath: string;
  preferredStatus: "missing" | "busy";
  hintMatches: SerialPortInfo[];
  otherCandidates: SerialPortInfo[];
  hasHint: boolean;
  reason: "initial" | "mid-session" | "poll";
}

export type SmartFollowPromptResult =
  | { kind: "connect"; port: SerialPortInfo }
  | { kind: "wait" };

export interface SmartSerialPtyCallbacks {
  /** One reminder per dedicated-input enable cycle, for genuine native terminal input only. */
  onDedicatedInput?(): void;
  onClosed(): void;
  onDataReceived?(): void;
  onTransportSessionChanged?(sessionId?: string): void;
  onResolvedPort?(path: string, deviceHint?: SerialDeviceHint): Promise<void> | void;
  onStateChanged?(status: SerialSessionStatus): void;
  /** Notification only — must NOT dispose the PTY or close the terminal. */
  onFatalError?(message: string): void;
  /** Synchronously returns paths currently held by other extension serial sessions (excluding self). */
  getBusyPaths(): Set<string>;
  /** Show a picker to the user. Lives in the command layer so the PTY has no VS Code UI dependency beyond events. */
  promptPortChoice(input: SmartFollowPromptInput): Promise<SmartFollowPromptResult>;
  /** Tells the command layer the current active path so SerialTerminalEntry.activePath can be kept in sync. */
  onActivePortChanged?(path?: string): void;
}

function mergeDeviceHint(existing: SerialDeviceHint | undefined, port: SerialPortInfo | undefined): SerialDeviceHint | undefined {
  const next: SerialDeviceHint = {
    manufacturer: port?.manufacturer ?? existing?.manufacturer,
    serialNumber: port?.serialNumber ?? existing?.serialNumber,
    vendorId: port?.vendorId ?? existing?.vendorId,
    productId: port?.productId ?? existing?.productId
  };
  return next.manufacturer || next.serialNumber || next.vendorId || next.productId ? next : undefined;
}

function matchesDeviceHint(port: SerialPortInfo, hint: SerialDeviceHint | undefined): boolean {
  if (!hint) {
    return false;
  }
  if (!hint.manufacturer && !hint.serialNumber && !hint.vendorId && !hint.productId) {
    return false;
  }
  return (
    (hint.manufacturer === undefined || port.manufacturer === hint.manufacturer) &&
    (hint.serialNumber === undefined || port.serialNumber === hint.serialNumber) &&
    (hint.vendorId === undefined || port.vendorId === hint.vendorId) &&
    (hint.productId === undefined || port.productId === hint.productId)
  );
}

export class SmartSerialPty implements vscode.Pseudoterminal, vscode.Disposable, SerialUserInput {
  private readonly inputStateEmitter = new vscode.EventEmitter<SerialInputState>();
  private connectionEpoch = 0;
  private dedicatedInputEnabled = false;
  private dedicatedInputNotified = false;
  public readonly onDidChangeInputState: vscode.Event<SerialInputState> = this.inputStateEmitter.event;
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  private readonly closeEmitter = new vscode.EventEmitter<void>();
  private readonly nameEmitter = new vscode.EventEmitter<string>();
  private transportSessionId?: string;
  private openingSessionId?: string;
  private openingPort = false;
  private readonly openingData = new SerialOpeningDataBuffer();
  private currentPath?: string;
  private preferredPath: string;
  private deviceHint?: SerialDeviceHint;
  private disposed = false;
  private waiting = false;
  private connecting = false;
  /** A picker is awaiting user input — re-entrant calls bail out so the poll timer can't open a second prompt. */
  private prompting = false;
  /** Sticky unrecoverable state. Tab stays open; polling stopped; only manual close disposes. */
  private stopped = false;
  private activityIndicator = false;
  private hasEverConnected = false;
  private lastWaitingKey?: string;
  /** Debounce key for `promptPortChoice` so we don't re-prompt every poll tick with the same candidate set. */
  private lastPromptedKey?: string;
  /** Timestamp of the last "session stopped" hint echoed in handleInput, for 1s debouncing. */
  private lastStoppedHintAt = 0;
  private pollTimer?: ReturnType<typeof setInterval>;
  private readonly highlighterStream?: TerminalHighlighterStream;
  /**
   * Incremental UTF-8 decode of the attached port's output. A serial read
   * returns whatever the UART and driver have buffered, often a few bytes, so a
   * multibyte character routinely straddles two `portData` notifications;
   * decoding each Buffer on its own renders both halves as U+FFFD. The sidecar
   * forwards raw bytes (base64 per read), so this is the first point that sees
   * text. Ended (which also clears it) when the port is lost or the extension
   * shuts down (enterStopped only runs while no port is attached, so it has
   * nothing to end), and replaced at every attach: bytes held from one device
   * must never prefix the next device's (or the same device's next) first
   * output, and the replacement makes that hold at the attach itself instead
   * of depending on every path off a port remembering to end the decoder.
   */
  private outputDecoder = new StringDecoder("utf8");
  private readonly unsubscribeData: () => void;
  private readonly unsubscribeError: () => void;
  private readonly unsubscribeDisconnect: () => void;

  private readonly observerHub: PtyObserverHub;

  public constructor(
    private readonly transport: SmartSerialTransport,
    private readonly profile: SerialProfile,
    private readonly callbacks: SmartSerialPtyCallbacks,
    private readonly logger: SessionLogger,
    private readonly transcript?: SessionTranscript,
    private readonly highlighter?: TerminalOutputHighlighter,
    outputObserver?: PtyOutputObserver
  ) {
    this.observerHub = new PtyObserverHub(outputObserver);
    this.preferredPath = profile.path;
    this.deviceHint = profile.deviceHint;
    this.highlighterStream =
      typeof (highlighter as { createStream?: unknown } | undefined)?.createStream === "function"
        ? highlighter?.createStream((text) => this.writeEmitter.fire(text))
        : undefined;
    this.unsubscribeData = this.transport.onDidReceiveData((sessionId, data) => {
      if (sessionId !== this.transportSessionId) {
        if (this.openingPort && sessionId === this.openingSessionId) {
          this.openingData.capture(sessionId, data);
        }
        return;
      }
      this.handleData(data);
    });
    this.unsubscribeError = this.transport.onDidReceiveError((sessionId, message) => {
      if (sessionId !== this.transportSessionId) {
        return;
      }
      this.logger.log(`smart serial port error ${message}`);
      this.highlighterStream?.flush();
      this.writeEmitter.fire(`\r\n[Nexus Serial Error] ${message}\r\n`);
    });
    this.unsubscribeDisconnect = this.transport.onDidDisconnect((sessionId, reason) => {
      if (sessionId !== this.transportSessionId) {
        return;
      }
      this.handleTransportDisconnect(reason);
    });
  }

  public readonly onDidWrite: vscode.Event<string> = this.writeEmitter.event;
  public readonly onDidClose: vscode.Event<void> = this.closeEmitter.event;
  public readonly onDidChangeName: vscode.Event<string> = this.nameEmitter.event;

  public getInputState(): SerialInputState {
    const status = this.disposed ? "closed" : this.stopped ? "stopped" : this.transportSessionId ? "connected" : this.waiting ? "waiting" : "opening";
    return {
      connectionEpoch: this.connectionEpoch,
      connected: status === "connected",
      status,
      inputLocked: this.observerHub.isInputBlocked,
      dedicatedInputEnabled: this.dedicatedInputEnabled,
      path: this.currentPath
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
    const sessionId = this.transportSessionId;
    if (!sessionId) throw new Error("Serial session is disconnected. Nothing was sent.");
    try {
      await this.transport.writePort(sessionId, Buffer.from(data, "utf8"));
    } catch (error) {
      // A restarted sidecar can lose this session without a disconnect event. An old
      // write must never mark a replacement connection lost, even if its ID is reused.
      if (this.connectionEpoch === expectedConnectionEpoch && this.isCurrentTransport(sessionId) &&
        error instanceof Error && error.message.includes("unknown serial session")) {
        this.handleTransportDisconnect("Port no longer available");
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
    if (this.disposed || this.stopped || !this.transportSessionId) return;
    void this.transport.writePort(this.transportSessionId, Buffer.from(data, "utf8")).catch(() => {
      /* best-effort; ConnectionLost surfaces via NexusCore.onDidChange */
    });
  }

  public resetTerminal(): void {
    if (this.disposed) return;
    this.writeEmitter.fire(CLEAR_VISIBLE_SCREEN);
  }

  private get terminalNameBase(): string {
    return `Nexus Serial: ${this.profile.name} [Smart Follow]`;
  }

  private get openPortOptions(): OpenPortParams {
    return {
      path: this.preferredPath,
      baudRate: this.profile.baudRate,
      dataBits: this.profile.dataBits,
      stopBits: this.profile.stopBits,
      parity: this.profile.parity,
      rtscts: this.profile.rtscts
    };
  }

  public setActivityIndicator(active: boolean): void {
    if (this.activityIndicator === active || this.disposed) {
      return;
    }
    this.activityIndicator = active;
    this.nameEmitter.fire(this.buildDisplayName());
  }

  public open(): void {
    this.writeBanner(`Smart Follow is active. Preferred port ${this.preferredPath}.`);
    this.nameEmitter.fire(this.buildDisplayName());
    void this.ensureConnected("initial");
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
    if (this.observerHub.isInputBlocked) {
      const notice = this.observerHub.consumeLockedNotice();
      if (notice) this.writeEmitter.fire(notice);
      return;
    }
    if (this.stopped) {
      const now = Date.now();
      if (now - this.lastStoppedHintAt >= STOPPED_INPUT_HINT_INTERVAL_MS) {
        this.lastStoppedHintAt = now;
        this.writeEmitter.fire("\r\n[Nexus Smart Follow] Session stopped. Close the terminal to exit.\r\n");
      }
      return;
    }
    const sessionId = this.transportSessionId;
    if (!sessionId) {
      return;
    }
    // The rejection settles later, when Smart Follow may already have reattached.
    const connectionEpoch = this.connectionEpoch;
    void this.transport.writePort(sessionId, Buffer.from(data, "utf8")).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : "unknown serial write error";
      // A failure of an earlier connection's write says nothing about the current
      // one: it must not detach a replacement, even one that reuses the session
      // ID, and its notice would print under the new port's output as if that
      // port had failed. Every path off the old connection already announced
      // the loss (or the user closed the tab), so the log is all it gets.
      const current = this.connectionEpoch === connectionEpoch && this.isCurrentTransport(sessionId);
      this.logger.log(`smart serial write failed ${message}${current ? "" : " (earlier connection, ignored)"}`);
      if (!current) {
        return;
      }
      if (message.includes("unknown serial session")) {
        this.handleTransportDisconnect("Port no longer available");
      } else {
        this.writeEmitter.fire(`\r\n[Nexus Serial Error] ${message}\r\n`);
      }
    });
  }

  /**
   * Mirrors most of {@link enterStopped} (sticky terminal, polling halted, state
   * cleared) but diverges intentionally: no {@link SmartSerialPtyCallbacks.onFatalError}
   * call — a modal error is noise while the extension is tearing down — and the
   * banner text is shutdown-specific. Keep these two methods in sync when the
   * sticky-stopped contract changes.
   */
  public markShuttingDown(reason: string): void {
    if (this.disposed || this.stopped) {
      return;
    }
    this.stopped = true;
    // `stopped` before the tail: the port is still open here, and the flag is
    // what keeps an observer reacting to the tail from writing to it
    // (writeProgrammatic and handleInput check it). The tail goes out before the
    // input-state change, whose listeners may close the terminal synchronously,
    // and before the interval-macro pause, as in handleTransportDisconnect.
    this.flushOutputDecoder();
    this.connectionEpoch++;
    this.fireInputState();
    if (this.disposed) return;
    this.stopPolling();
    this.observerHub.pauseIntervalMacros();
    this.highlighterStream?.flush();
    // Extension deactivate reaches the PTYs here — force the buffered
    // transcript tail to disk before the host goes away.
    this.transcript?.flush?.();
    this.waiting = false;
    this.currentPath = undefined;
    this.transportSessionId = undefined;
    this.activityIndicator = false;
    this.callbacks.onTransportSessionChanged?.(undefined);
    this.callbacks.onActivePortChanged?.(undefined);
    this.nameEmitter.fire(this.buildDisplayName());
    this.writeEmitter.fire(RESET_INTERACTIVE_MODES);
    this.writeEmitter.fire(`\r\n\r\n[Nexus Smart Follow] ${reason}\r\n`);
    this.writeEmitter.fire("[Nexus Smart Follow] Close this terminal and reopen Smart Follow to reconnect.\r\n");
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
    this.openingSessionId = undefined;
    this.openingPort = false;
    this.openingData.clear();
    // A held partial character is dropped, not flushed: dispose on an attached
    // port is the user ending the session (closing the tab, Disconnect,
    // removing the profile; a lost port has already flushed), so the character
    // was cut off by that close, not by the device or the link. Recording
    // U+FFFD in the transcript would mark a fault that never happened.
    this.stopPolling();
    this.highlighterStream?.dispose();
    this.observerHub.disposeAll();
    this.unsubscribeData();
    this.unsubscribeError();
    this.unsubscribeDisconnect();
    const sessionId = this.transportSessionId;
    this.transportSessionId = undefined;
    this.callbacks.onTransportSessionChanged?.(undefined);
    this.callbacks.onActivePortChanged?.(undefined);
    if (sessionId) {
      void this.transport.closePort(sessionId).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "unknown serial close error";
        this.logger.log(`smart serial close failed ${message}`);
      });
    }
    this.transcript?.close();
    this.logger.log("smart serial terminal closed");
    this.logger.close();
    this.nameEmitter.dispose();
    this.closeEmitter.fire();
    this.writeEmitter.dispose();
    this.closeEmitter.dispose();
    this.callbacks.onClosed();
  }

  private async ensureConnected(reason: "initial" | "poll" | "disconnect"): Promise<void> {
    if (this.disposed || this.stopped || this.connecting || this.prompting) {
      return;
    }
    this.connecting = true;
    try {
      const previousPreferredPath = this.preferredPath;

      // 1. List ports and gather state. Note: we list FIRST so we can filter busy ports
      // before attempting to open the preferred path. This avoids stepping on another
      // session that already owns the port.
      const portResult = await this.listPortsResult();
      if (this.disposed || this.stopped) {
        return;
      }
      if ("error" in portResult) {
        if (isSerialRuntimeMissingError(portResult.error)) {
          this.enterStopped(`Serial runtime missing or incompatible: ${portResult.error}`);
          return;
        }
        this.enterWaiting(
          `Unable to list serial ports: ${portResult.error}. Smart Follow will retry.`,
          `list-fail:${portResult.error}`
        );
        return;
      }
      const ports = portResult.ports;
      const busy = this.callbacks.getBusyPaths();

      const normalizedPreferred = normalizePortPath(previousPreferredPath);
      const preferred = ports.find((p) => normalizePortPath(p.path) === normalizedPreferred);
      const preferredFree = preferred !== undefined && !busy.has(normalizePortPath(preferred.path));
      let preferredStatus: "missing" | "busy" = preferred === undefined ? "missing" : "busy";

      // 2. Try preferred port if it is free.
      if (preferredFree) {
        const directOpen = await this.tryOpen(preferred!.path, preferred);
        if (this.disposed || this.stopped) {
          return;
        }
        if (directOpen.type === "connected") {
          await this.handleConnected(directOpen.path, directOpen.port, previousPreferredPath, reason);
          return;
        }
        if (isSerialRuntimeMissingError(directOpen.message)) {
          this.enterStopped(`Serial runtime missing or incompatible: ${directOpen.message}`);
          return;
        }
        // Preferred is listed but a race let another process grab it (or driver glitch).
        // Treat it as effectively busy and fall through to the candidate logic.
        this.writeBanner(
          `Preferred port ${preferred!.path} could not be opened: ${directOpen.message}. Smart Follow will look for alternatives.`
        );
        busy.add(normalizePortPath(preferred!.path));
      }

      // 3. Build candidate sets, excluding the preferred path and any busy ports.
      const isPreferredPath = (p: SerialPortInfo): boolean => normalizePortPath(p.path) === normalizedPreferred;
      const isBusy = (p: SerialPortInfo): boolean => busy.has(normalizePortPath(p.path));
      let hintMatches = this.deviceHint
        ? ports.filter((p) => !isPreferredPath(p) && !isBusy(p) && matchesDeviceHint(p, this.deviceHint))
        : [];
      const otherCandidates = ports.filter(
        (p) => !isPreferredPath(p) && !isBusy(p) && !hintMatches.includes(p)
      );

      // 4. Silent fallback when exactly one hint match exists and the preferred
      // port is truly missing. If the preferred port is busy/open-failed, the
      // user must explicitly choose the replacement device.
      if (preferredStatus === "missing" && hintMatches.length === 1) {
        const hintPort = hintMatches[0];
        const hintOpen = await this.tryOpen(hintPort.path, hintPort);
        if (this.disposed || this.stopped) {
          return;
        }
        if (hintOpen.type === "connected") {
          await this.handleConnected(
            hintOpen.path,
            hintOpen.port ?? hintPort,
            previousPreferredPath,
            reason,
            "Matched saved device metadata."
          );
          return;
        }
        if (isSerialRuntimeMissingError(hintOpen.message)) {
          this.enterStopped(`Serial runtime missing or incompatible: ${hintOpen.message}`);
          return;
        }
        this.writeBanner(
          `Hint-matched port ${hintPort.path} could not be opened: ${hintOpen.message}. Smart Follow will keep trying.`
        );
        // Drop the failed hint candidate from this round so we don't fall through
        // into a picker with no real port options. Do not re-add it to
        // otherCandidates because the failure suggests transient unavailability,
        // not a different device the user should explicitly approve.
        hintMatches = [];
      }

      const promptHintMatches =
        preferredStatus === "busy" || hintMatches.length >= 2 ? hintMatches : [];

      // 5. Nothing to offer? Wait silently.
      if (promptHintMatches.length === 0 && otherCandidates.length === 0) {
        if (preferredStatus === "missing") {
          this.enterWaiting(
            `Preferred port ${previousPreferredPath} is missing. Smart Follow is waiting for it or a safe replacement.`,
            `missing:${previousPreferredPath}`
          );
        } else {
          this.enterWaiting(
            `Preferred port ${previousPreferredPath} is busy. Smart Follow is waiting for it to free up.`,
            `busy:${previousPreferredPath}`
          );
        }
        return;
      }

      // 6. Prompt the user for an explicit choice. Debounce on candidate set.
      const candidateKey = this.buildCandidateKey(
        preferredStatus,
        promptHintMatches,
        otherCandidates
      );
      if (this.lastPromptedKey === candidateKey) {
        // Already prompted with this exact set and the user dismissed. Stay silent.
        if (preferredStatus === "missing") {
          this.enterWaiting(
            `Smart Follow is waiting (you dismissed the picker for the current port set).`,
            `waiting-after-prompt:${candidateKey}`
          );
        } else {
          this.enterWaiting(
            `Smart Follow is waiting for ${previousPreferredPath} to free up (you dismissed the picker).`,
            `waiting-after-prompt:${candidateKey}`
          );
        }
        return;
      }

      this.lastPromptedKey = candidateKey;
      this.prompting = true;
      let choice: SmartFollowPromptResult;
      try {
        choice = await this.callbacks.promptPortChoice({
          profileName: this.profile.name,
          preferredPath: previousPreferredPath,
          preferredStatus,
          hintMatches: promptHintMatches,
          otherCandidates,
          hasHint: this.deviceHint !== undefined,
          reason: reason === "poll" ? "poll" : reason === "disconnect" ? "mid-session" : "initial"
        });
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : "unknown picker error";
        this.logger.log(`smart serial picker rejected ${message}`);
        choice = { kind: "wait" };
      } finally {
        this.prompting = false;
      }

      if (this.disposed || this.stopped) {
        return;
      }
      if (choice.kind === "wait") {
        this.enterWaiting(
          `Smart Follow is waiting (picker dismissed). The picker will reappear when the available ports change.`,
          `waiting-after-prompt:${candidateKey}`
        );
        return;
      }

      // 7. User picked a port. Try it.
      const pickedOpen = await this.tryOpen(choice.port.path, choice.port);
      if (this.disposed || this.stopped) {
        return;
      }
      if (pickedOpen.type === "connected") {
        await this.handleConnected(
          pickedOpen.path,
          pickedOpen.port ?? choice.port,
          previousPreferredPath,
          reason
        );
        return;
      }
      if (isSerialRuntimeMissingError(pickedOpen.message)) {
        this.enterStopped(`Serial runtime missing or incompatible: ${pickedOpen.message}`);
        return;
      }
      this.writeBanner(
        `Could not open ${choice.port.path}: ${pickedOpen.message}. Smart Follow will keep trying.`
      );
      this.enterWaiting(
        `Open failed for ${choice.port.path}: ${pickedOpen.message}`,
        `open-fail:${choice.port.path}:${pickedOpen.message}`
      );
    } finally {
      this.connecting = false;
    }
  }

  private buildCandidateKey(
    status: "missing" | "busy",
    hintMatches: SerialPortInfo[],
    others: SerialPortInfo[]
  ): string {
    const hintKey = hintMatches.map((p) => p.path).sort().join(",");
    const otherKey = others.map((p) => p.path).sort().join(",");
    return `${status}|h:${hintKey}|o:${otherKey}`;
  }

  private async listPortsResult(): Promise<{ ports: SerialPortInfo[] } | { error: string }> {
    try {
      return { ports: await this.transport.listPorts() };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "unknown serial discovery error";
      this.logger.log(`smart serial listPorts failed ${message}`);
      return { error: message };
    }
  }

  private async tryOpen(path: string, knownPort?: SerialPortInfo): Promise<
    | { type: "connected"; path: string; port?: SerialPortInfo }
    | { type: "failed"; message: string }
  > {
    const openingSessionId = globalThis.crypto.randomUUID();
    this.openingSessionId = openingSessionId;
    this.openingPort = true;
    this.openingData.clear();
    // A reattach must start from plain modes, and the reset has to precede the
    // new device's first output (replayed opening data or live data), which may
    // itself set modes. A fresh terminal on the first connect needs no reset.
    if (this.hasEverConnected) {
      this.writeEmitter.fire(RESET_INTERACTIVE_MODES);
    }
    try {
      const sessionId = await this.transport.openPort({
        ...this.openPortOptions,
        path
      }, openingSessionId);
      if (this.disposed || this.stopped) {
        this.openingSessionId = undefined;
        this.openingPort = false;
        this.openingData.clear();
        await this.transport.closePort(sessionId);
        return { type: "failed", message: "terminal disposed" };
      }
      this.transportSessionId = sessionId;
      this.currentPath = path;
      this.connectionEpoch++;
      // A new byte stream, whether another device or the same one re-enumerated:
      // fresh before its first output, replayed or live, can be decoded.
      this.outputDecoder = new StringDecoder("utf8");
      this.openingSessionId = undefined;
      this.openingPort = false;
      this.callbacks.onTransportSessionChanged?.(sessionId);
      if (!this.isCurrentTransport(sessionId)) return { type: "failed", message: "serial connection changed" };
      // A new device is now the transport (Smart Follow reattaches inside this
      // one PTY, keeping the observers and the transcript). Drop the ANSI
      // stripper carries the lost device left behind before its replacement's
      // first output, replayed or live, can be swallowed by them.
      this.observerHub.notifyTransportReset();
      if (!this.isCurrentTransport(sessionId)) return { type: "failed", message: "serial connection changed" };
      this.transcript?.resetEscapeState?.();
      for (const data of this.openingData.takeFor(sessionId)) {
        if (!this.isCurrentTransport(sessionId)) return { type: "failed", message: "serial connection changed" };
        this.handleData(data);
      }
      if (!this.isCurrentTransport(sessionId)) return { type: "failed", message: "serial connection changed" };
      // Complete transport setup before notifying listeners that can synchronously close the owner.
      this.fireInputState();
      return { type: "connected", path, port: knownPort };
    } catch (error: unknown) {
      this.openingSessionId = undefined;
      this.openingPort = false;
      this.openingData.clear();
      const message = error instanceof Error ? error.message : "unknown serial connection error";
      this.logger.log(`smart serial open failed path=${path} ${message}`);
      return { type: "failed", message };
    }
  }

  private isCurrentTransport(sessionId: string): boolean {
    return this.getInputState().connected && this.transportSessionId === sessionId;
  }

  private handleData(data: Buffer): void {
    // A read that is only the head of a split character decodes to "": nothing
    // to show yet, and the read carrying the rest reports the activity.
    const output = this.outputDecoder.write(data);
    if (output.length === 0) {
      return;
    }
    this.emitOutput(output);
    this.callbacks.onDataReceived?.();
  }

  /**
   * The single fan-out point for decoded port output: the output log, the
   * transcript, every observer (scripts, macro auto-trigger, Copy All capture)
   * and the highlighter/terminal all see the same text.
   */
  private emitOutput(output: string): void {
    this.logger.logOutput?.(`smart serial stdout ${JSON.stringify(output)}`);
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

  private async handleConnected(
    path: string,
    port: SerialPortInfo | undefined,
    previousPreferredPath: string,
    reason: "initial" | "poll" | "disconnect",
    note?: string
  ): Promise<void> {
    const sessionId = this.transportSessionId;
    if (!sessionId || !this.isCurrentTransport(sessionId)) return;
    this.stopPolling();
    this.waiting = false;
    this.stopped = false;
    this.lastWaitingKey = undefined;
    this.lastPromptedKey = undefined;
    this.currentPath = path;
    this.preferredPath = path;
    this.deviceHint = mergeDeviceHint(this.deviceHint, port);
    const firstConnection = !this.hasEverConnected;
    this.hasEverConnected = true;
    this.nameEmitter.fire(this.buildDisplayName());
    if (!this.isCurrentTransport(sessionId)) return;
    this.callbacks.onActivePortChanged?.(path);
    if (!this.isCurrentTransport(sessionId)) return;
    try {
      await Promise.resolve(this.callbacks.onResolvedPort?.(path, this.deviceHint));
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "unknown profile update error";
      this.logger.log(`smart serial profile update failed ${message}`);
    }
    if (!this.isCurrentTransport(sessionId)) return;
    this.callbacks.onStateChanged?.("connected");
    if (!this.isCurrentTransport(sessionId)) return;

    if (path !== previousPreferredPath) {
      this.writeBanner(
        `Connected ${path} @ ${this.profile.baudRate} (${this.profile.dataBits}${toParityCode(this.profile.parity)}${this.profile.stopBits}). Preferred port updated from ${previousPreferredPath} to ${path}. ${note ?? ""}`.trim()
      );
      return;
    }

    const prefix = firstConnection && reason === "initial" ? "Connected" : "Reattached";
    this.writeBanner(
      `${prefix} ${path} @ ${this.profile.baudRate} (${this.profile.dataBits}${toParityCode(this.profile.parity)}${this.profile.stopBits}).`
    );
  }

  private handleTransportDisconnect(reason: string): void {
    if (this.disposed || this.stopped) {
      return;
    }
    // Detach first, so an observer reacting to the decoder tail cannot write
    // into the lost port (writeProgrammatic and handleInput check it). The tail
    // is the port's last output, so it goes out before the interval-macro
    // pause: no output reaches observers after they are paused.
    this.transportSessionId = undefined;
    this.flushOutputDecoder();
    this.observerHub.pauseIntervalMacros();
    this.highlighterStream?.flush();
    this.transcript?.flush?.();
    const lostPath = this.currentPath ?? this.preferredPath;
    this.logger.log(`smart serial port disconnected: ${reason}`);
    // A waiting tab must stop producing focus/mouse reports, and the next
    // (possibly different) device must not inherit this one's modes.
    this.writeEmitter.fire(RESET_INTERACTIVE_MODES);
    this.connectionEpoch++;
    this.currentPath = undefined;
    this.callbacks.onTransportSessionChanged?.(undefined);
    this.callbacks.onActivePortChanged?.(undefined);
    // Reset the picker debounce so the next ensureConnected can re-evaluate freely
    // (e.g. show the foreign-device popup if a different port appears).
    this.lastPromptedKey = undefined;
    this.enterWaiting(
      `Port ${lostPath} disconnected. Smart Follow is waiting for it or a safe replacement port to appear.`,
      `disconnect:${lostPath}:${reason}`
    );
  }

  /**
   * Sticky unrecoverable state. The terminal tab stays open with a pinned banner.
   * Polling stops. Only the user closing the tab disposes anything.
   */
  private enterStopped(message: string): void {
    if (this.disposed || this.stopped) {
      return;
    }
    this.stopped = true;
    this.connectionEpoch++;
    this.fireInputState();
    if (this.disposed) return;
    this.stopPolling();
    this.highlighterStream?.flush();
    this.transcript?.flush?.();
    this.waiting = false;
    this.currentPath = undefined;
    this.transportSessionId = undefined;
    this.logger.log(`smart serial stopped ${message}`);
    this.callbacks.onTransportSessionChanged?.(undefined);
    this.callbacks.onActivePortChanged?.(undefined);
    this.nameEmitter.fire(this.buildDisplayName());
    this.writeEmitter.fire(RESET_INTERACTIVE_MODES);
    this.writeBanner(`${message} Close this terminal to exit.`);
    this.callbacks.onStateChanged?.("waiting");
    if (this.disposed) return;
    this.callbacks.onFatalError?.(message);
    // CRITICAL: do NOT call this.dispose() — the tab must persist per user requirement.
  }

  private enterWaiting(message: string, key: string): void {
    if (this.disposed || this.stopped) {
      return;
    }
    this.waiting = true;
    this.fireInputState();
    if (this.disposed || this.stopped) return;
    this.currentPath = undefined;
    this.nameEmitter.fire(this.buildDisplayName());
    if (this.disposed || this.stopped) return;
    this.callbacks.onStateChanged?.("waiting");
    if (this.disposed || this.stopped) return;
    this.startPolling();
    if (this.lastWaitingKey === key) {
      return;
    }
    this.lastWaitingKey = key;
    this.writeBanner(message);
  }

  private startPolling(): void {
    if (this.pollTimer) {
      return;
    }
    this.pollTimer = setInterval(() => {
      void this.ensureConnected("poll");
    }, SMART_FOLLOW_POLL_MS);
  }

  private stopPolling(): void {
    if (!this.pollTimer) {
      return;
    }
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  private buildDisplayName(): string {
    const prefix = this.activityIndicator ? "\u25cf " : "";
    if (this.stopped) {
      return `${prefix}${this.terminalNameBase} [Stopped]`;
    }
    if (this.transportSessionId && this.currentPath) {
      return `${prefix}${this.terminalNameBase} [${this.currentPath}]`;
    }
    if (this.waiting) {
      return `${prefix}${this.terminalNameBase} [Waiting for port]`;
    }
    return `${prefix}${this.terminalNameBase}`;
  }

  private writeBanner(message: string): void {
    this.highlighterStream?.flush();
    this.writeEmitter.fire(`\r\n[Nexus Smart Follow] ${message}\r\n`);
  }
}
