import { findCredentialProviderError } from "../credentials/credentialProviderError";
import { showExternalCredentialError } from "../credentials/externalCredentialUi";
import { randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import * as vscode from "vscode";
import type { ServerConfig } from "../../models/config";
import type { StartFence } from "./startFenceWatcher";
import type { SessionLogger } from "../../logging/terminalLogger";
import type { SessionTranscript } from "../../logging/sessionTranscriptLogger";
import type { SshConnection, SshFactory } from "./contracts";
import { hasContextAwareConnect } from "./contracts";
import { classifySshConnectionError } from "./connectionDiagnostics";
import { findSshAgentUnavailable } from "./authErrors";
import { OPEN_AGENT_SETTINGS, openAgentSettings } from "./sshAgentSettings";
import type { TerminalOutputHighlighter, TerminalHighlighterStream } from "../terminalHighlighter";
import type { PtyOutputObserver } from "../macroAutoTrigger";
import { CLEAR_VISIBLE_SCREEN, RESET_INTERACTIVE_MODES } from "../terminal/terminalEscapes";
import { PtyObserverHub } from "../terminal/ptyObserverHub";
import { OscContextFilter } from "../terminal/oscContextFilter";
import { createAnsiRegex } from "../../utils/ansi";

// Pre-auth server messages (USERAUTH_BANNER, keyboard-interactive
// name/instructions) are attacker-controlled text rendered before any trust
// decision has been made. Strip ANSI escapes and C0 control chars (except
// \n, \r, \t) the same way TerminalCaptureBuffer does on ingest, so a
// malicious banner can't manipulate terminal state or spoof the prompt.
const AUTH_MESSAGE_ANSI_RE = createAnsiRegex();
const AUTH_MESSAGE_CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

const EDIT_SERVER = "Edit Server";

export interface SshPtyCallbacks {
  onSessionOpened(sessionId: string): void;
  onSessionClosed(sessionId: string): void;
  onDisconnected?(sessionId: string): void;
  onDataReceived?(sessionId: string): void;
  /**
   * REVIEW FINDING (P2) — the INITIAL connect attempt failed (auth refused,
   * host unreachable, proxy error). Optional and purely additive: the
   * failure leaves the terminal open holding the "Press any key to close"
   * notice. Return true if the callback provides the failure notification.
   * The watcher needs this signal because no session is ever registered, the
   * pty is not disposed, and `closeEmitter` never fires, so a caller waiting on
   * "a session for this server appeared" has nothing else to observe and sits
   * out its whole watchdog (see `connectAndAwaitSessionTerminal`,
   * commands/serverMacroCommands.ts).
   *
   * Fires at most once per pty, and NEVER for a failed *reconnect* — that path
   * rethrows to `reconnect()` above, which owns its own reporting.
   */
  onConnectFailed?(sessionId: string, message: string): boolean | void;
  /**
   * Captures the effective connection descriptor (see models/startDescriptors)
   * for THIS connect attempt. Called at the very start of every attempt, the
   * initial connect and each R reconnect, before any pool or factory acquire,
   * and the result is exposed as `connectedDescriptor`. A change that lands
   * after the capture makes the captured value differ from a live rebuild, so a
   * caller comparing the two fails safe; a change that lands before it has
   * already invalidated the pool entries, so the acquire builds afresh.
   */
  captureConnectDescriptor?(): StartFence;
}

export class SshPty implements vscode.Pseudoterminal, vscode.Disposable {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  private readonly closeEmitter = new vscode.EventEmitter<void>();
  private readonly nameEmitter = new vscode.EventEmitter<string>();
  private readonly sessionId = randomUUID();
  private stream?: Duplex;
  private connection?: SshConnection;
  private pendingShell?: SshConnection;
  private disposed = false;
  private disconnected = false;
  private reconnecting = false;
  private connectFailed = false;
  private shuttingDown = false;
  private lastDimensions?: vscode.TerminalDimensions;
  private connectionGeneration = 0;
  private connectFence?: StartFence;
  private activityIndicator = false;
  private readonly highlighterStream?: TerminalHighlighterStream;

  private readonly observerHub: PtyObserverHub;
  private readonly oscFilter = new OscContextFilter();
  /**
   * Incremental UTF-8 decode of the live shell channel. SSH frames its own
   * packets, but channel data boundaries follow the remote writes, the packet
   * size and the window, never character boundaries, so a multibyte character
   * can straddle two `data` events; decoding each Buffer on its own renders
   * both halves as U+FFFD. One decoder per connection, created when the shell
   * opens and ended at disconnect, so bytes held from a dead connection can
   * never prefix the next connection's first output.
   */
  private outputDecoder?: StringDecoder;

  public constructor(
    private readonly serverConfig: ServerConfig,
    private readonly sshFactory: SshFactory,
    private readonly callbacks: SshPtyCallbacks,
    private readonly logger: SessionLogger,
    private readonly transcript?: SessionTranscript,
    private readonly highlighter?: TerminalOutputHighlighter,
    outputObserver?: PtyOutputObserver,
    private readonly terminalType: string = "xterm-256color"
  ) {
    this.highlighterStream =
      typeof (highlighter as { createStream?: unknown } | undefined)?.createStream === "function"
        ? highlighter?.createStream((text) => this.writeEmitter.fire(text))
        : undefined;
    this.observerHub = new PtyObserverHub(outputObserver);
  }

  public addOutputObserver(observer: PtyOutputObserver): vscode.Disposable {
    return this.observerHub.addOutputObserver(observer);
  }

  public setInputBlocked(blocked: boolean): void {
    this.observerHub.setInputBlocked(blocked);
  }

  public writeProgrammatic(data: string): void {
    if (this.disposed || this.disconnected || this.connectFailed) return;
    this.stream?.write(data);
  }

  public resetTerminal(): void {
    if (this.disposed) return;
    this.writeEmitter.fire(CLEAR_VISIBLE_SCREEN);
  }

  public readonly onDidWrite: vscode.Event<string> = this.writeEmitter.event;
  public readonly onDidClose: vscode.Event<void> = this.closeEmitter.event;
  public readonly onDidChangeName: vscode.Event<string> = this.nameEmitter.event;

  private get baseName(): string {
    return `Nexus SSH: ${this.serverConfig.name}`;
  }

  public setActivityIndicator(active: boolean): void {
    if (this.activityIndicator === active || this.disposed || this.disconnected) {
      return;
    }
    this.activityIndicator = active;
    this.nameEmitter.fire(active ? `\u25cf ${this.baseName}` : this.baseName);
  }

  public open(initialDimensions?: vscode.TerminalDimensions): void {
    this.lastDimensions = initialDimensions;
    void this.start(initialDimensions);
  }

  public close(): void {
    this.dispose();
  }

  /** Typing, pastes, and manually run macros all arrive through VS Code's terminal input. */
  public handleInput(data: string, source: "terminal" | "macro" = "terminal"): void {
    if (this.shuttingDown) {
      return;
    }
    if (this.observerHub.isInputBlocked) {
      const notice = this.observerHub.consumeLockedNotice();
      if (notice) this.writeEmitter.fire(notice);
      return;
    }
    // A trigger can fire after the connection that produced its match has
    // closed. Preserve the tab so the user can read the notice and scrollback.
    if (source === "macro" && (this.connectFailed || this.disconnected)) {
      return;
    }
    if (this.connectFailed) {
      this.dispose();
      return;
    }
    if (this.disconnected) {
      if (this.reconnecting) {
        return;
      }
      if (data === "r" || data === "R") {
        void this.reconnect();
      } else if (data === "\r") {
        this.dispose();
      }
      return;
    }
    this.stream?.write(data);
  }

  public setDimensions(dimensions: vscode.TerminalDimensions): void {
    this.lastDimensions = dimensions;
    const channel = this.stream as { setWindow?: (rows: number, cols: number, height: number, width: number) => void };
    channel?.setWindow?.(dimensions.rows, dimensions.columns, 0, 0);
  }

  private releasePendingShell(): void {
    const pending = this.pendingShell;
    this.pendingShell = undefined;
    pending?.dispose();
  }

  public markShuttingDown(reason: string): void {
    if (this.disposed || this.shuttingDown) {
      return;
    }
    this.shuttingDown = true;
    // Fence synchronous close callbacks during teardown from entering the
    // reconnectable-disconnect path.
    this.disconnected = true;
    this.releasePendingShell();
    this.releaseConnectFence();
    // Before the pause: see handleDisconnect.
    this.flushOutputDecoder();
    this.observerHub.pauseIntervalMacros();
    this.highlighterStream?.flush();
    // Extension deactivate reaches the PTYs here. The transcript writer is
    // buffered, so anything still queued has to be forced out now.
    this.transcript?.flush?.();
    this.stream?.destroy();
    this.connection?.dispose();
    this.stream = undefined;
    this.connection = undefined;
    this.writeEmitter.fire(RESET_INTERACTIVE_MODES);
    this.activityIndicator = false;
    this.nameEmitter.fire(`${this.baseName} [Disconnected]`);
    this.writeEmitter.fire(`\r\n\r\n[Nexus SSH] ${reason}\r\n`);
    this.writeEmitter.fire("[Nexus SSH] Close this terminal and start a new session to reconnect.\r\n");
    this.logger.log(`marked shutting down: ${reason}`);
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.releaseConnectFence();
    this.releasePendingShell();
    this.oscFilter.reset();
    // Dropped, not flushed: dispose is the tab closing on a live session (a
    // disconnect has already flushed and cleared it), so the character was cut
    // off by the user's own close, not by the connection. Recording U+FFFD in
    // the transcript would mark a transport fault that never happened.
    this.outputDecoder = undefined;
    this.highlighterStream?.dispose();
    this.stream?.destroy();
    this.connection?.dispose();
    this.observerHub.disposeAll();
    this.transcript?.close();
    this.logger.log("terminal closed");
    this.logger.close();
    this.nameEmitter.dispose();
    this.writeEmitter.dispose();
    this.closeEmitter.fire();
    this.closeEmitter.dispose();
    this.callbacks.onSessionClosed(this.sessionId);
  }

  private handleDisconnect(
    generation: number,
    reason: "lost" | "remote-closed" = "lost",
    errorMessage?: string
  ): void {
    if (this.disposed || this.disconnected || generation !== this.connectionGeneration) {
      return;
    }
    // Close, end and error all arrive here. `disconnected` first, so an
    // observer reacting to the decoder tail cannot write into the dying channel
    // (writeProgrammatic checks it). The tail is the connection's last output,
    // so it goes out before the interval-macro pause: no output reaches
    // observers after they have been paused.
    this.disconnected = true;
    this.flushOutputDecoder();
    this.observerHub.pauseIntervalMacros();
    this.highlighterStream?.flush();
    if (errorMessage !== undefined) {
      this.writeEmitter.fire(`\r\n[Nexus SSH Error] ${errorMessage}\r\n`);
    }
    // The session can sit disconnected indefinitely (or be reconnected), so the
    // buffered transcript tail must reach disk at the moment of disconnect.
    this.transcript?.flush?.();
    this.stream?.destroy();
    this.connection?.dispose();
    this.stream = undefined;
    this.connection = undefined;
    this.writeEmitter.fire(RESET_INTERACTIVE_MODES);
    this.logger.log(
      reason === "remote-closed"
        ? "remote host closed the session - entering disconnected state"
        : "connection lost - entering disconnected state"
    );

    if (this.callbacks.onDisconnected) {
      this.callbacks.onDisconnected(this.sessionId);
    } else {
      this.callbacks.onSessionClosed(this.sessionId);
    }

    this.activityIndicator = false;
    this.nameEmitter.fire(`${this.baseName} [Disconnected]`);
    if (reason === "remote-closed") {
      this.writeEmitter.fire("\r\n\r\n[Nexus SSH] Remote host closed the session.\r\n");
    } else {
      this.writeEmitter.fire("\r\n\r\n[Nexus SSH] Connection lost.\r\n");
    }
    this.writeEmitter.fire("[Nexus SSH] Press R to reconnect, Enter to close.\r\n");
  }

  private async reconnect(): Promise<void> {
    if (this.disposed || this.shuttingDown || this.reconnecting) {
      return;
    }
    this.reconnecting = true;
    this.nameEmitter.fire(this.baseName);
    this.writeEmitter.fire("\r\n[Nexus SSH] Reconnecting...\r\n");
    this.logger.log("reconnecting");

    try {
      await this.start(this.lastDimensions);
      this.reconnecting = false;
    } catch {
      this.reconnecting = false;
      if (!this.disposed && !this.shuttingDown) {
        this.disconnected = true;
        this.nameEmitter.fire(`${this.baseName} [Disconnected]`);
        this.writeEmitter.fire("[Nexus SSH] Press R to reconnect, Enter to close.\r\n");
      }
    }
  }

  /** The descriptor captured at the start of the latest connect attempt, or undefined if no capture was supplied. */
  public get connectedDescriptor(): string | undefined {
    return this.connectFence?.descriptor;
  }

  /** True once a mutation moved the captured connection away from the live one at any point since the capture. */
  public get connectFenceDirty(): boolean {
    return this.connectFence?.isDirty() ?? true;
  }

  /** Stops watching (nothing stays subscribed): call once the capture has been consumed. */
  public releaseConnectFence(): void {
    this.connectFence?.dispose();
    this.connectFence = undefined;
  }

  private async start(dimensions?: vscode.TerminalDimensions): Promise<void> {
    const generation = ++this.connectionGeneration;
    this.releasePendingShell();
    // Before ANY acquire (see SshPtyCallbacks.captureConnectDescriptor).
    this.releaseConnectFence();
    this.connectFence = this.callbacks.captureConnectDescriptor?.();
    // Clear any OSC-3008 carry held from a previous session so a partial
    // sequence stranded by a disconnect cannot prepend to this session's first
    // chunk. No-op on first connect; idempotent with the dispose() reset.
    this.oscFilter.reset();
    // Same for the ANSI stripper carries held by observers and the transcript:
    // the hub and the transcript outlive the connection.
    this.observerHub.notifyTransportReset();
    this.transcript?.resetEscapeState?.();
    let connection: SshConnection | undefined;
    // Relays live auth messages (USERAUTH_BANNER, keyboard-interactive
    // name/instructions — e.g. Duo's option menu) to the terminal while the
    // MFA popup is showing, instead of only the post-ready banner flush
    // below. Guarded against firing after dispose/shutdown or once a newer
    // connection attempt (reconnect) has superseded this one.
    const onAuthMessage = (text: string): void => {
      if (this.disposed || this.shuttingDown || generation !== this.connectionGeneration) {
        return;
      }
      AUTH_MESSAGE_ANSI_RE.lastIndex = 0;
      AUTH_MESSAGE_CONTROL_CHAR_RE.lastIndex = 0;
      const sanitized = text.replace(AUTH_MESSAGE_ANSI_RE, "").replace(AUTH_MESSAGE_CONTROL_CHAR_RE, "");
      if (!sanitized.trim()) {
        return;
      }
      // Normalize every CR variant (CRLF and lone CR) to LF first, then LF to
      // CRLF. A lone CR left un-normalized is bare carriage-return, which
      // VS Code's terminal treats as cursor-to-column-0 — server-controlled
      // pre-auth text could otherwise overwrite/spoof an already-rendered
      // line despite the ANSI/control-char stripping above.
      let normalized = sanitized.replace(/\r\n?/g, "\n").replace(/\n/g, "\r\n");
      if (!normalized.endsWith("\r\n")) {
        normalized += "\r\n";
      }
      this.writeEmitter.fire(normalized);
    };
    // ALTERNATE HOST (issue #48) — did the connection that actually opened come
    // from the alternate address? Set only when the fallback below is taken and
    // succeeds, so the confirmation banner names the winning address and only
    // then. `undefined` = primary won (the ordinary case, no banner).
    let connectedViaAltHost: string | undefined;
    try {
      // ALTERNATE HOST (issue #48) — try the primary `host`, then fall back once
      // to `altHost` on a CONNECTION-LEVEL failure only. Wrapped INSIDE the
      // existing try so a fallback attempt that also fails flows to the same
      // catch below as any other connect failure — the terminal is left open on
      // the "press any key" notice and `onConnectFailed` fires exactly once.
      const connectOnce = (cfg: ServerConfig): Promise<SshConnection> =>
        hasContextAwareConnect(this.sshFactory)
          ? this.sshFactory.connectWithContext(cfg, {
            onAuthMessage,
            credentialSource: this.serverConfig,
            isActive: () => !this.disposed && !this.shuttingDown && generation === this.connectionGeneration
          })
          : this.sshFactory.connect(cfg);

      // Blank / whitespace reads as "no alternate host", matching the form's
      // empty → undefined normalization and validation's tolerance of "".
      const altHost =
        typeof this.serverConfig.altHost === "string" && this.serverConfig.altHost.trim() !== ""
          ? this.serverConfig.altHost.trim()
          : undefined;

      try {
        connection = await connectOnce(this.serverConfig);
      } catch (primaryError) {
        // Fall back ONLY for a TCP/DNS-stage failure — unreachable, refused,
        // timed out, name-resolution failure. Auth / host-key / key / proxy
        // failures are NOT connection-level: the alternate address would just
        // re-fail the same way, and re-attempting could cost a second
        // credential prompt or trip a lockout, so those rethrow unchanged.
        const stage = classifySshConnectionError(primaryError).stage;
        // ssh2's `readyTimeout` ("Timed out while waiting for handshake") fires AFTER
        // the TCP socket has connected — the peer is reachable and the handshake/auth
        // may already be in flight (slow MFA / keyboard-interactive), so the alternate
        // address would not help and a retry could cost a second auth attempt or trip
        // a lockout. Only a PRE-connection timeout ("connect ETIMEDOUT") is a genuine
        // transport failure worth falling back on. Both currently classify as `tcp`,
        // so exclude the handshake timeout explicitly (PR #67 Codex round 1, P1).
        const primaryMessage = primaryError instanceof Error ? primaryError.message.toLowerCase() : "";
        const isHandshakeTimeout = primaryMessage.includes("timed out while waiting for handshake");
        const isConnectionLevel = (stage === "tcp" || stage === "dns") && !isHandshakeTimeout;
        // Hostname comparison is case-insensitive (PR #67 Codex round 3 P2b): DNS
        // names are case-insensitive, so an alternate that differs from the primary
        // only by casing (`example.com` vs `EXAMPLE.COM`) is the SAME endpoint and a
        // retry would be futile — risking a second credential prompt / lockout. Both
        // sides are trimmed + lower-cased before the equality check.
        const primaryHostNormalized =
          typeof this.serverConfig.host === "string" ? this.serverConfig.host.trim().toLowerCase() : "";
        const altHostIsPrimary = altHost !== undefined && altHost.toLowerCase() === primaryHostNormalized;
        if (
          !isConnectionLevel ||
          altHost === undefined ||
          altHostIsPrimary ||
          this.disposed ||
          this.shuttingDown ||
          generation !== this.connectionGeneration
        ) {
          // Auth/host-key/key/proxy, no alt configured, alt equals primary, or
          // this attempt was torn down/superseded → existing failure path.
          throw primaryError;
        }
        this.logger.log(`primary host unreachable (${stage}); trying altHost ${altHost}`);
        this.writeEmitter.fire(
          `\r\n[Nexus SSH] ${this.serverConfig.host} unreachable — trying alternate host ${altHost}…\r\n`
        );
        // KNOWN v1 LIMITATION — double prompt. For a password-auth server with
        // NO saved password, `SilentAuthSshFactory` prompts for the password
        // BEFORE the transport connects, so a primary TCP failure followed by
        // this altHost retry can prompt for the same password twice. Accepted
        // for v1: the fleet norm is saved-credential and key/agent servers,
        // which never hit it. The deferred fix is to centralize the fallback in
        // `SilentAuthSshFactory` (which would also cover tunnels and jump-hosts).
        connection = await connectOnce({ ...this.serverConfig, host: altHost });
        connectedViaAltHost = altHost;
      }
      if (this.disposed || this.shuttingDown || generation !== this.connectionGeneration) {
        connection.dispose();
        return;
      }

      // Authentication has finished, but the server can stall while opening
      // a PTY. Closing this tab must release its lease even if no reply arrives.
      this.pendingShell = connection;
      const stream = await connection.openShell({
        term: this.terminalType,
        rows: dimensions?.rows,
        cols: dimensions?.columns
      });
      if (this.disposed || this.shuttingDown || generation !== this.connectionGeneration) {
        stream.destroy();
        return;
      }
      this.pendingShell = undefined;
      this.connection = connection;
      this.stream = stream;
      this.disconnected = false;
      // Fresh per connection (see `outputDecoder`). The data handler keeps its
      // own reference; its generation guard already drops a superseded stream's
      // events, so no other connection's bytes ever reach this decoder.
      const decoder = new StringDecoder("utf8");
      this.outputDecoder = decoder;

      this.callbacks.onSessionOpened(this.sessionId);
      this.logger.log(`connected to ${this.serverConfig.name}`);

      // ALTERNATE HOST (issue #48) — surface WHICH address won, but only when the
      // fallback was actually taken (the primary-wins path is silent, unchanged).
      if (connectedViaAltHost !== undefined) {
        this.logger.log(`connected via alternate host ${connectedViaAltHost}`);
        this.writeEmitter.fire(`[Nexus SSH] Connected via alternate host ${connectedViaAltHost}.\r\n`);
      }

      const banner = connection.getBanner();
      if (banner) {
        const normalized = banner.replace(/\r?\n/g, "\r\n");
        this.writeEmitter.fire(normalized);
      }

      connection.onClose(() => this.handleDisconnect(generation));
      stream.on("data", (data: Buffer | string) => {
        if (this.disposed || this.disconnected || generation !== this.connectionGeneration) {
          return;
        }
        // A chunk that is only the head of a split character decodes to "":
        // nothing to show yet, and the chunk carrying the rest reports activity.
        // A string chunk (only if something set an encoding on the channel)
        // still goes through the decoder, so it cannot overtake held bytes.
        const rawText = decoder.write(typeof data === "string" ? Buffer.from(data, "utf8") : data);
        if (rawText.length === 0) {
          return;
        }
        this.emitOutput(rawText);
        this.callbacks.onDataReceived?.(this.sessionId);
      });
      stream.on("end", () => this.handleDisconnect(generation, "remote-closed"));
      stream.on("close", () => this.handleDisconnect(generation));
      stream.on("error", (error: Error) => {
        this.logger.log(`error ${error.message}`);
        if (this.disposed || this.disconnected || generation !== this.connectionGeneration) {
          // Already torn down, or a superseded stream: there is no teardown to
          // run, and this stream's decoder is not the live one, so ending it
          // could corrupt the current connection mid-character. Only the notice.
          this.highlighterStream?.flush();
          this.writeEmitter.fire(`\r\n[Nexus SSH Error] ${error.message}\r\n`);
          return;
        }
        // The live connection failed: the same teardown as a close, so the
        // decoder tail is emitted with `disconnected` already set and before
        // the pause, and the notice follows the tail.
        this.handleDisconnect(generation, "lost", error.message);
      });
    } catch (error) {
      // A superseded attempt no longer owns either the lease or the fence.
      if (generation !== this.connectionGeneration) return;
      this.releaseConnectFence();
      this.releasePendingShell();
      if (this.disposed || this.shuttingDown) {
        return;
      }
      const providerError = findCredentialProviderError(error);
      const message = providerError?.message ?? (error instanceof Error ? error.message : "unknown SSH error");
      this.logger.log(`connect failed ${message}`);
      if (this.reconnecting) {
        this.writeEmitter.fire(`[Nexus SSH] Reconnection failed: ${message}\r\n`);
        throw error;
      }
      this.connectFailed = true;
      this.writeEmitter.fire(`\r\n[Nexus SSH] Connection failed: ${message}\r\n`);
      this.writeEmitter.fire("\r\n[Nexus SSH] Press any key to close this terminal.\r\n");
      if (this.callbacks.onConnectFailed?.(this.sessionId, message) === true) return;
      const notice = `Nexus SSH connection failed for ${this.serverConfig.name}: ${message}`;
      if (providerError) {
        void showExternalCredentialError(providerError, this.serverConfig.id);
      } else if (classifySshConnectionError(error).stage === "agent") {
        void this.offerAgentRemedies(notice, [OPEN_AGENT_SETTINGS, EDIT_SERVER]);
      } else if (findSshAgentUnavailable(error)) {
        // The jump host's agent failed: editing this server would not help.
        void this.offerAgentRemedies(notice, [OPEN_AGENT_SETTINGS]);
      } else {
        void vscode.window.showErrorMessage(notice);
      }
    }
  }

  /**
   * The single fan-out point for decoded shell output: the output log, the
   * transcript, every observer (scripts, macro auto-trigger, Copy All capture)
   * and the highlighter/terminal all see the same text, after UTF-8 decoding
   * and the OSC context filter.
   */
  private emitOutput(rawText: string): void {
    const text = this.oscFilter.filter(rawText);
    this.logger.logOutput?.(`stdout ${JSON.stringify(text)}`);
    this.transcript?.write(text);
    this.observerHub.notifyOutput(text, this.highlighterStream, this.highlighter, (rendered) =>
      this.writeEmitter.fire(rendered)
    );
  }

  /**
   * Ends the connection's decoder and emits what it was holding, ahead of the
   * disconnect banner and the highlighter/transcript flushes. A held tail is a
   * sequence the connection died in the middle of. `end()` renders it as
   * U+FFFD, so the terminal, the transcript and a waiting script all record
   * that output was cut short rather than losing it without a trace; that is
   * also what the old per-chunk decode showed for the same bytes. What it must
   * never do is survive into the next connection, and clearing the field here
   * guarantees that. Idempotent across the error/end/close events of one
   * teardown.
   */
  private flushOutputDecoder(): void {
    const decoder = this.outputDecoder;
    this.outputDecoder = undefined;
    const tail = decoder?.end() ?? "";
    if (tail.length > 0) {
      this.emitOutput(tail);
    }
  }

  /**
   * An agent failure's message already says what to do — start the agent,
   * pick another in the agent setting, or give this server another
   * authentication method. The buttons take the user to the last two.
   */
  private async offerAgentRemedies(notice: string, actions: string[]): Promise<void> {
    const choice = await vscode.window.showErrorMessage(notice, ...actions);
    if (choice === OPEN_AGENT_SETTINGS) {
      await openAgentSettings();
    } else if (choice === EDIT_SERVER) {
      await vscode.commands.executeCommand("nexus.server.edit", this.serverConfig.id);
    }
  }
}
