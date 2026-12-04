import { CredentialProviderError } from "../../src/services/credentials/credentialProviderError";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import * as vscode from "vscode";
import type { CommandContext } from "../../src/commands/types";
import {
  registerServerCommands,
  pickServer,
  connectServer,
  authProfileCredentialMirror,
  formValuesToServer,
  formValuesToProxy,
  preserveLinkedServerCredentials,
  serverAuthProfileRejection,
  syncProxyPasswordSecret,
  teardownServerRuntime
} from "../../src/commands/serverCommands";
import type { StoredAuthProfile, AuthProfile, ServerConfig, TunnelProfile } from "../../src/models/config";
import { authProfileOwnershipSignature } from "../../src/models/config";
import { FolderTreeItem, ServerTreeItem } from "../../src/ui/nexusTreeProvider";
import { readFile } from "node:fs/promises";
import { defaultSshDir, deployPublicKeyToRemote, findLocalKeyPairs, generateKeyPair } from "../../src/services/ssh/deploySshKey";
import { SilentAuthSshFactory, passphraseSecretKey, passwordSecretKey, legacyProxyPasswordSecretKey } from "../../src/services/ssh/silentAuth";
import { currentProxyPasswordSecretKey, proxyPasswordSecretKey } from "../../src/services/ssh/proxyPasswordKeys";
import { HighlightProfileService } from "../../src/services/terminal/highlightProfileService";
import { SshPty } from "../../src/services/ssh/sshPty";
import { SshAgentUnavailableError } from "../../src/services/ssh/authErrors";
import { TelnetPty } from "../../src/services/telnet/telnetPty";
import { AsyncMutex, configMutationLock } from "../../src/services/configMutationLock";
import { validateServerConfig } from "../../src/utils/validation";
import { computeSyncPlan } from "../../src/services/inventory/syncEngine";
import { NexusCore } from "../../src/core/nexusCore";
import { handleTunnelStopped, TunnelRegistrySync } from "../../src/services/tunnel/tunnelRegistrySync";
import { InMemoryTunnelRegistryStore } from "../../src/storage/inMemoryTunnelRegistryStore";
import { InMemoryConfigRepository } from "../../src/storage/inMemoryConfigRepository";
import type { CommandContext as CmdCtx } from "../../src/commands/types";
import { registerProfileCommands } from "../../src/commands/profileCommands";
import { createSessionTranscript } from "../../src/logging/sessionTranscriptLogger";
import { openForm } from "../helpers/formScriptHarness";
import { serverFormDefinition } from "../../src/ui/formDefinitions";
import type { FormDefinition } from "../../src/ui/formTypes";

const registeredCommands = new Map<string, (...args: unknown[]) => unknown>();
const mockShowWarningMessage = vi.fn();
const mockShowErrorMessage = vi.fn();

vi.mock("node:fs/promises", () => ({
  readFile: vi.fn()
}));

vi.mock("../../src/services/ssh/deploySshKey", () => ({
  defaultSshDir: vi.fn(() => "/home/user/.ssh"),
  findLocalKeyPairs: vi.fn(async () => []),
  generateKeyPair: vi.fn(async () => ({
    publicKeyPath: "/home/user/.ssh/id_ed25519.pub",
    privateKeyPath: "/home/user/.ssh/id_ed25519"
  })),
  deployPublicKeyToRemote: vi.fn(async () => ({ alreadyDeployed: false }))
}));

const mockStartTunnel = vi.fn(async (..._args: unknown[]) => {});
vi.mock("../../src/commands/tunnelCommands", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/commands/tunnelCommands")>()),
  startTunnel: (...args: unknown[]) => mockStartTunnel(...args),
  resolveTunnelConnectionMode: vi.fn(async () => "shared")
}));

const mockAddOutputObserver = vi.fn((_observer: unknown) => ({ dispose: vi.fn() }));

vi.mock("../../src/services/ssh/sshPty", () => ({
  SshPty: vi.fn(function () { return { addOutputObserver: mockAddOutputObserver, releaseConnectFence: vi.fn() }; })
}));

vi.mock("../../src/services/telnet/telnetPty", () => ({
  TelnetPty: vi.fn(function () { return { addOutputObserver: mockAddOutputObserver }; })
}));

vi.mock("../../src/logging/sessionTranscriptLogger", () => ({
  createSessionTranscript: vi.fn(() => undefined)
}));

vi.mock("../../src/services/scripts/scriptPicker", () => ({
  pickScriptFromWorkspace: vi.fn(async () => ({ fsPath: "/workspace/.nexus/scripts/task.js" }))
}));

const mockWebviewFormPanelOpen = vi.fn();

vi.mock("../../src/ui/webviewFormPanel", () => ({
  WebviewFormPanel: {
    open: (...args: unknown[]) => mockWebviewFormPanelOpen(...args)
  }
}));

vi.mock("vscode", () => ({
  commands: {
    registerCommand: vi.fn((id: string, handler: (...args: unknown[]) => unknown) => {
      registeredCommands.set(id, handler);
      return { dispose: vi.fn() };
    }),
    executeCommand: vi.fn()
  },
  window: {
    showWarningMessage: (...args: unknown[]) => mockShowWarningMessage(...args),
    showQuickPick: vi.fn(),
    showInformationMessage: vi.fn(),
    showErrorMessage: (...args: unknown[]) => mockShowErrorMessage(...args),
    showInputBox: vi.fn(),
    showOpenDialog: vi.fn(),
    withProgress: vi.fn(),
    createTerminal: vi.fn(() => ({ show: vi.fn(), dispose: vi.fn() })),
    activeTerminal: undefined as unknown
  },
  env: {
    clipboard: {
      writeText: vi.fn()
    }
  },
  workspace: {
    getConfiguration: vi.fn(() => ({
      get: vi.fn(() => true)
    }))
  },
  Uri: {
    file: (path: string) => ({ fsPath: path, scheme: "file" })
  },
  ProgressLocation: { Notification: 15 },
  TerminalLocation: { Editor: 2, Panel: 1 },
  TreeItem: class {
    public id?: string;
    public tooltip?: string;
    public description?: string;
    public contextValue?: string;
    public iconPath?: unknown;
    public constructor(
      public readonly label: string,
      public readonly collapsibleState?: number
    ) {}
  },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  ThemeIcon: class {
    public constructor(
      public readonly id: string,
      public readonly color?: unknown
    ) {}
  },
  ThemeColor: class {
    public constructor(public readonly id: string) {}
  },
  EventEmitter: class {
    public readonly event = vi.fn();
    public fire = vi.fn();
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

describe("session transcript timestamp configuration", () => {
  it.each(["ssh", "telnet"] as const)("passes transcript formats and rotation to %s transcripts", async (protocol) => {
    const config = vi.mocked(vscode.workspace.getConfiguration);
    const previous = config.getMockImplementation()!;
    try {
      for (const [setting, expected, endings, expectedEndings] of [["local", "local", "preserve", "preserve"], ["utc", "utc", "lf", "lf"], ["off", "off", "lf", "lf"], [undefined, "local", undefined, "preserve"], ["invalid", "local", "invalid", "preserve"]]) {
        vi.clearAllMocks();
        config.mockReturnValue({ get: (key: string, fallback: unknown) => key === "sessionTranscriptTimestamps" ? setting : key === "sessionTranscriptLineEndings" ? endings : key === "sessionLogPathTemplate" ? "%G/%S/%P.log" : fallback } as any);
        vi.mocked(vscode.window.withProgress as any).mockImplementation(async (_options: unknown, task: () => Promise<unknown>) => task());
        const server = makeServer({ protocol });
        const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
        const rotation = { maxFileSizeBytes: 12345, maxRotatedFiles: 2 };
        (ctx.loggerFactory as any).getRotationOptions = () => rotation;
        await connectServer(ctx, server.id);
        expect(createSessionTranscript).toHaveBeenCalledWith("", server.name, true, { ...rotation, timestampMode: expected, lineEndingMode: expectedEndings, pathTemplate: "%G/%S/%P.log", pathContext: { host: server.host, port: server.port, group: server.group } });
      }
    } finally {
      config.mockImplementation(previous);
    }
  });
});

describe("connectServer — server removed while progress is pending", () => {
  it("does not open a picker when a selected profile disappears before connection", async () => {
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [makeServer()] });
    vi.mocked(vscode.window.showQuickPick).mockClear();
    await expect(connectServer(ctx, "deleted", { noPickerFallback: true })).rejects.toThrow(/no longer exists/i);
    expect(vscode.window.showQuickPick).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(["ssh", "telnet"] as const)("does not open a stale %s terminal after a same-id Replace", async (protocol) => {
    const server = makeServer({ protocol });
    const { ctx, removeServer, addOrUpdateServer } = setupHarness({
      profiles: [], activeTunnels: [], servers: [server]
    });
    const onConnectFailed = vi.fn();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(vscode.window.withProgress as any).mockImplementation(
      async (_options: unknown, task: () => Promise<unknown>) => {
        await pending;
        return task();
      }
    );

    const run = connectServer(ctx, server.id, { onConnectFailed });
    await removeServer(server.id);
    await addOrUpdateServer({ ...server, host: "replacement.example" });
    release();
    await run;

    expect(SshPty).not.toHaveBeenCalled();
    expect(TelnetPty).not.toHaveBeenCalled();
    expect(vscode.window.createTerminal).not.toHaveBeenCalled();
    expect(onConnectFailed).toHaveBeenCalledTimes(1);
  });
});

describe("connectServer — auto-trigger macros", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ⊘ #366: the observer wrote macros with no source, so TelnetPty took a macro
  // that fired after the device hung up as the key press that closes the tab.
  it("delivers an auto-trigger macro to the Telnet pty as a macro, not a key press", async () => {
    vi.mocked(vscode.window.withProgress as any).mockImplementation(
      async (_options: unknown, task: () => Promise<unknown>) => task()
    );
    const server = makeServer({ protocol: "telnet" });
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    let send!: (text: string) => void;
    vi.mocked(ctx.macroAutoTrigger.createObserver).mockImplementation((write: (text: string) => void) => {
      send = write;
      return {} as never;
    });
    const handleInput = vi.fn();
    vi.mocked(TelnetPty).mockImplementationOnce(function () {
      return { addOutputObserver: mockAddOutputObserver, handleInput } as never;
    });

    await connectServer(ctx, server.id);
    send("show ver\r");

    expect(handleInput).toHaveBeenCalledExactlyOnceWith("show ver\r", "macro");
  });

  it("tags the SSH observer's auto-trigger output before delivering it to the pty", async () => {
    vi.mocked(vscode.window.withProgress).mockImplementation(async (_options, task) =>
      task({ report: vi.fn() }, { isCancellationRequested: false, onCancellationRequested: vi.fn() })
    );
    const server = makeServer({ protocol: "ssh" });
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    const createObserver = vi.mocked(ctx.macroAutoTrigger.createObserver);
    const handleInput = vi.fn();
    vi.mocked(SshPty).mockImplementationOnce(function () {
      return { addOutputObserver: mockAddOutputObserver, handleInput } as unknown as SshPty;
    });

    await connectServer(ctx, server.id);
    const [[send]] = createObserver.mock.calls;
    send("\r");

    expect(handleInput).toHaveBeenCalledExactlyOnceWith("\r", "macro");
  });
});

describe("connectServer — equal-content replacement while progress is pending", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function holdProgress(): () => void {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(vscode.window.withProgress as any).mockImplementation(
      async (_options: unknown, task: () => Promise<unknown>) => {
        await pending;
        return task();
      }
    );
    return release;
  }

  it.each(["ssh", "telnet"] as const)("still opens the %s terminal after an equal-content save", async (protocol) => {
    const server = makeServer({ protocol });
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    const release = holdProgress();

    const run = connectServer(ctx, server.id);
    await addOrUpdateServer({ ...server });
    release();
    await run;

    expect(vscode.window.createTerminal).toHaveBeenCalled();
    expect(mockShowWarningMessage).not.toHaveBeenCalled();
  });

  it.each(["ssh", "telnet"] as const)("cancels a %s connect on a real change with a visible Retry, even without onConnectFailed", async (protocol) => {
    const server = makeServer({ protocol });
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    const release = holdProgress();
    mockShowWarningMessage.mockResolvedValueOnce("Retry");

    const run = connectServer(ctx, server.id);
    await addOrUpdateServer({ ...server, host: "changed.example" });
    release();
    await run;
    await flushPromises();

    expect(vscode.window.createTerminal).not.toHaveBeenCalled();
    expect(mockShowWarningMessage).toHaveBeenCalledWith(expect.stringContaining("changed while the connection was starting"), "Retry");
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith("nexus.server.connect", "srv-1");
  });

  it("does not cancel for a folder rename or a notes-style edit that leaves the connection alone", async () => {
    const server = makeServer();
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    const release = holdProgress();

    const run = connectServer(ctx, server.id);
    await addOrUpdateServer({ ...server, group: "Renamed", isHidden: true });
    release();
    await run;

    expect(vscode.window.createTerminal).toHaveBeenCalled();
    expect(mockShowWarningMessage).not.toHaveBeenCalled();
  });

  it("Retry re-runs the originating command when the caller supplies retryCommand", async () => {
    const server = makeServer();
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    const release = holdProgress();
    mockShowWarningMessage.mockResolvedValueOnce("Retry");

    const run = connectServer(ctx, server.id, { retryCommand: "nexus.server.runWithScript" });
    await addOrUpdateServer({ ...server, port: 2222 });
    release();
    await run;
    await flushPromises();

    expect(vscode.commands.executeCommand).toHaveBeenCalledWith("nexus.server.runWithScript", "srv-1");
    expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("nexus.server.connect", "srv-1");
  });

  it("flattens a hostile server name (newline, bidi control) in the cancellation warning and onConnectFailed text", async () => {
    const hostile = "evil\nSpoof: click here\u202Etxt";
    const server = makeServer({ name: hostile });
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    const release = holdProgress();
    const onConnectFailed = vi.fn();

    const run = connectServer(ctx, server.id, { onConnectFailed });
    await addOrUpdateServer({ ...server, host: "changed.example" });
    release();
    await run;

    for (const text of [String(mockShowWarningMessage.mock.calls[0][0]), String(onConnectFailed.mock.calls[0][0])]) {
      expect(text).not.toMatch(/[\n\u202E]/);
      expect(text).toContain("evil Spoof: click here");
    }
  });

  it("does not cancel a pending telnet connect when its auth profile link is cleared", async () => {
    const server = makeServer({ protocol: "telnet", authProfileId: "ap1" });
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    const release = holdProgress();

    const run = connectServer(ctx, server.id);
    // What removeAuthProfile's sweep does to a linked server.
    await addOrUpdateServer({ ...server, authProfileId: undefined });
    release();
    await run;

    expect(vscode.window.createTerminal).toHaveBeenCalled();
    expect(mockShowWarningMessage).not.toHaveBeenCalled();
  });

  it("offers no Retry and says what to re-run when retryCommand is null", async () => {
    const server = makeServer();
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    const release = holdProgress();

    const run = connectServer(ctx, server.id, { retryCommand: null });
    await addOrUpdateServer({ ...server, port: 2222 });
    release();
    await run;
    await flushPromises();

    expect(mockShowWarningMessage).toHaveBeenCalledTimes(1);
    expect(mockShowWarningMessage.mock.calls[0]).toHaveLength(1);
    expect(String(mockShowWarningMessage.mock.calls[0][0])).toContain("Run the original command again");
    expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
  });

  it("compares multiplexing against the pool's captured default, not the live setting", async () => {
    const server = makeServer();
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    // The pool captured "off" at activation; the live setting has since been
    // toggled on (it needs a reload, so the pool is still running with off).
    (ctx.sshPool as { multiplexingDefault?: boolean }).multiplexingDefault = false;
    vi.mocked(vscode.workspace.getConfiguration as any).mockReturnValue({ get: vi.fn(() => true) });
    const release = holdProgress();

    const run = connectServer(ctx, server.id);
    await addOrUpdateServer({ ...server, multiplexing: true });
    release();
    await run;

    expect(vscode.window.createTerminal).not.toHaveBeenCalled();
    expect(mockShowWarningMessage).toHaveBeenCalled();
  });

  it("does not run Retry when the server was removed between the warning and the click", async () => {
    const server = makeServer({ name: "gone\nname" });
    const { ctx, addOrUpdateServer, removeServer } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    const release = holdProgress();
    let click!: (value: string) => void;
    mockShowWarningMessage.mockReturnValueOnce(new Promise((resolve) => { click = resolve; }));

    const run = connectServer(ctx, server.id, { retryCommand: "nexus.server.runWithScript" });
    await addOrUpdateServer({ ...server, port: 2222 });
    release();
    await run;
    await removeServer(server.id);
    click("Retry");
    await flushPromises();

    expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("nexus.server.runWithScript", "srv-1");
    expect(mockShowWarningMessage).toHaveBeenLastCalledWith(expect.stringContaining("was removed. The connection was not retried"));
    expect(String(mockShowWarningMessage.mock.calls.at(-1)![0])).not.toContain("\n");
  });

  it("shows a removal message without Retry when the server is gone", async () => {
    const server = makeServer();
    const { ctx, removeServer } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    const release = holdProgress();

    const run = connectServer(ctx, server.id);
    await removeServer(server.id);
    release();
    await run;

    expect(mockShowWarningMessage).toHaveBeenCalledWith(expect.stringContaining("was removed while the connection was starting"));
    expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("nexus.server.connect", "srv-1");
  });
});

describe("connectServer — auto-start sweep compares the connect attempt's captured descriptor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(vscode.window.withProgress as any).mockImplementation(
      async (_options: unknown, task: () => Promise<unknown>) => task()
    );
  });

  type Cb = ReturnType<typeof latestSshCallbacks> & {
    captureConnectDescriptor(): { descriptor: string; isDirty(): boolean; dispose(): void };
  };

  async function connected(options: { servers?: ServerConfig[]; authProfiles?: AuthProfile[]; target?: Partial<ServerConfig> } = {}) {
    const server = makeServer(options.target);
    const tunnel = makeTunnel({ autoStart: true, defaultServerId: "srv-1" });
    const harness = setupHarness({
      profiles: [tunnel], activeTunnels: [], servers: [server, ...(options.servers ?? [])], authProfiles: options.authProfiles
    });
    await connectServer(harness.ctx, server.id);
    const callbacks = latestSshCallbacks() as Cb;
    const pty = vi.mocked(SshPty).mock.results.at(-1)!.value as Record<string, unknown>;
    /** What SshPty.start does at the top of every connect attempt, before any acquire. */
    const startAttempt = (): void => {
      (pty.releaseConnectFence as (() => void) | undefined)?.();
      const fence = callbacks.captureConnectDescriptor();
      Object.defineProperties(pty, {
        connectedDescriptor: { get: () => fence.descriptor, configurable: true },
        connectFenceDirty: { get: () => fence.isDirty(), configurable: true },
        releaseConnectFence: { value: () => fence.dispose(), configurable: true }
      });
    };
    return { ...harness, server, callbacks, pty, startAttempt };
  }

  async function open(callbacks: Cb): Promise<void> {
    callbacks.onSessionOpened("session-1");
    await flushPromises();
  }

  function expectOneWarning(): void {
    expect(mockStartTunnel).not.toHaveBeenCalled();
    expect(mockShowWarningMessage).toHaveBeenCalledTimes(1);
    const message = String(mockShowWarningMessage.mock.calls[0][0]);
    expect(message).toContain("connection settings changed since this session opened");
    expect(message).toContain("Close and reopen the terminal");
    expect(message).not.toContain("\n");
    expect(mockShowWarningMessage.mock.calls[0]).toHaveLength(1);
  }

  it("normal path: starts the tunnel on the session's server", async () => {
    const { callbacks, server, startAttempt } = await connected();
    startAttempt();
    await open(callbacks);

    expect(mockStartTunnel).toHaveBeenCalledTimes(1);
    expect(mockStartTunnel.mock.calls[0][4]).toMatchObject({ id: server.id, host: server.host });
    expect(mockShowWarningMessage).not.toHaveBeenCalled();
  });

  it("a rename before or after the attempt never blocks auto-start", async () => {
    const { callbacks, server, addOrUpdateServer, startAttempt } = await connected();
    await addOrUpdateServer({ ...server, name: "Renamed", group: "Other" });
    startAttempt();
    await open(callbacks);
    expect(mockStartTunnel).toHaveBeenCalledTimes(1);
    expect(mockShowWarningMessage).not.toHaveBeenCalled();
  });

  it("a profile edited BEFORE the attempt is captured: capture and live agree, tunnels start", async () => {
    const { callbacks, harnessProfile, startAttempt } = await withProfile();
    await harnessProfile({ username: "root" });
    startAttempt();
    await open(callbacks);
    expect(mockStartTunnel).toHaveBeenCalledTimes(1);
    expect(mockShowWarningMessage).not.toHaveBeenCalled();
  });

  async function withProfile() {
    const c = await connected({
      target: { authProfileId: "ap1" },
      authProfiles: [{ id: "ap1", name: "AP", username: "ops", authType: "password" }]
    });
    return {
      ...c,
      harnessProfile: (patch: Partial<StoredAuthProfile>) =>
        c.addOrUpdateAuthProfile({ id: "ap1", name: "AP", username: "ops", authType: "password", ...patch })
    };
  }

  it("a linked profile edited between capture and session open (initial connect): nothing starts, one warning", async () => {
    const { callbacks, harnessProfile, startAttempt } = await withProfile();
    startAttempt();
    await harnessProfile({ username: "root" });
    await open(callbacks);
    expectOneWarning();
  });

  it("a jump host's host edited between capture and session open: nothing starts, one warning", async () => {
    const jump = makeServer({ id: "jump", name: "Jump", host: "jump.example" });
    const { callbacks, addOrUpdateServer, startAttempt } = await connected({
      servers: [jump], target: { proxy: { type: "ssh", jumpHostId: "jump" } }
    });
    startAttempt();
    await addOrUpdateServer({ ...jump, host: "jump2.example" });
    await open(callbacks);
    expectOneWarning();
  });

  it("a jump host removed between capture and session open: nothing starts, one warning (captured holds the hop, live says missing)", async () => {
    const jump = makeServer({ id: "jump", name: "Jump", host: "jump.example" });
    const { callbacks, removeServer, startAttempt } = await connected({
      servers: [jump], target: { proxy: { type: "ssh", jumpHostId: "jump" } }
    });
    startAttempt();
    await removeServer("jump");
    await open(callbacks);
    expectOneWarning();
  });

  it("a jump host's host changed A -> B -> A between capture and open still warns (the fence latched at B)", async () => {
    const jump = makeServer({ id: "jump", name: "Jump", host: "jump.example" });
    const { callbacks, addOrUpdateServer, startAttempt } = await connected({
      servers: [jump], target: { proxy: { type: "ssh", jumpHostId: "jump" } }
    });
    startAttempt();
    await addOrUpdateServer({ ...jump, host: "jump2.example" });
    await addOrUpdateServer({ ...jump, host: "jump.example" });
    await open(callbacks);
    expectOneWarning();
  });

  it("a linked profile changed A -> B -> A between capture and open still warns", async () => {
    const { callbacks, harnessProfile, startAttempt } = await withProfile();
    startAttempt();
    await harnessProfile({ username: "root" });
    await harnessProfile({ username: "ops" });
    await open(callbacks);
    expectOneWarning();
  });

  it("raw-only changes the connect never reads do not cancel auto-start", async () => {
    const { callbacks, server, addOrUpdateServer, startAttempt } = await connected();
    startAttempt();
    // multiplexing omitted -> explicit true (the pool default) and an unused key path on a password server
    await addOrUpdateServer({ ...server, multiplexing: true });
    await addOrUpdateServer({ ...server, multiplexing: true, keyPath: "/unused" });
    await open(callbacks);
    expect(mockStartTunnel).toHaveBeenCalledTimes(1);
    expect(mockShowWarningMessage).not.toHaveBeenCalled();
  });

  it("the attempt's fence stops watching once the sweep ran; the connect fence stops once its check ran", async () => {
    const { ctx, callbacks, startAttempt } = await connected();
    const active = () => (ctx.core as unknown as { onDidMutateConnectionConfig: { mock: { results: Array<{ value: () => void }> } } });
    void active;
    // connect fence: created and disposed within connectServer's progress callback -> nothing left subscribed
    expect(mutationListenerCount(ctx)).toBe(0);
    startAttempt();
    expect(mutationListenerCount(ctx)).toBe(1);
    await open(callbacks);
    expect(mutationListenerCount(ctx)).toBe(0);
  });

  it("R reconnect: a profile edited after the reconnect's capture warns; before it, tunnels start", async () => {
    const first = await withProfile();
    first.startAttempt();
    await open(first.callbacks);
    expect(mockStartTunnel).toHaveBeenCalledTimes(1);
    mockStartTunnel.mockClear();

    // Reconnect 1: edit lands before the attempt captures, so it agrees.
    await first.harnessProfile({ username: "root" });
    first.startAttempt();
    await open(first.callbacks);
    expect(mockStartTunnel).toHaveBeenCalledTimes(1);
    mockStartTunnel.mockClear();
    mockShowWarningMessage.mockClear();

    // Reconnect 2: edit lands after the capture.
    first.startAttempt();
    await first.harnessProfile({ username: "admin" });
    await open(first.callbacks);
    expectOneWarning();
  });

  it("R reconnect after a host edit made before the attempt: SshPty reconnects with its constructor-captured server (old host), so nothing starts on the new host", async () => {
    const { callbacks, server, addOrUpdateServer, startAttempt } = await connected();
    await addOrUpdateServer({ ...server, host: "new.example" });
    startAttempt();
    await open(callbacks);
    expectOneWarning();
  });

  it("a host edit between capture and open warns with the name flattened", async () => {
    const { callbacks, server, addOrUpdateServer, startAttempt } = await connected({ target: { name: "evil\nname" } });
    startAttempt();
    await addOrUpdateServer({ ...server, host: "new.example" });
    await open(callbacks);
    expectOneWarning();
  });

  it("fails safe when the pty never captured a descriptor", async () => {
    const { callbacks } = await connected();
    await open(callbacks);
    expectOneWarning();
  });
});

function mutationListenerCount(ctx: CommandContext): number {
  return (ctx.core as unknown as { __mutationListenerCount(): number }).__mutationListenerCount();
}

function makeTunnel(overrides: Partial<TunnelProfile> = {}): TunnelProfile {
  return {
    id: "t1",
    name: "Tunnel 1",
    localPort: 8080,
    remoteIP: "127.0.0.1",
    remotePort: 80,
    autoStart: false,
    ...overrides
  };
}

function makeAuthProfile(overrides: Partial<StoredAuthProfile> = {}): StoredAuthProfile {
  return {
    id: "ap1",
    name: "Prod Auth",
    username: "root",
    authType: "password",
    ...overrides
  };
}

interface Harness {
  ctx: CommandContext;
  stopTunnel: ReturnType<typeof vi.fn>;
  disconnectPool: ReturnType<typeof vi.fn>;
  removeServer: Mock<(serverId: string) => Promise<void>>;
  addOrUpdateServer: Mock<(server: ServerConfig) => Promise<void>>;
  addOrUpdateAuthProfile: Mock<(profile: AuthProfile) => Promise<void>>;
  terminalDispose: ReturnType<typeof vi.fn>;
  secretDelete: Mock<(key: string) => Promise<void>>;
  secretStore: Mock<(key: string, value: string) => Promise<void>>;
}

function setupHarness(options: {
  activeTunnels: Array<{ id: string; profileId: string; serverId: string }>;
  profiles: TunnelProfile[];
  servers?: ServerConfig[];
  authProfiles?: AuthProfile[];
  confirmRemove?: boolean;
  initialSecrets?: Record<string, string>;
}): Harness {
  let snapshot = {
    servers: options.servers ?? [makeServer()],
    tunnels: options.profiles,
    serialProfiles: [],
    activeSessions: [] as Array<{ id: string; serverId: string; terminalName: string; startedAt: number; pty?: unknown }>,
    activeSerialSessions: [],
    activeTunnels: options.activeTunnels.map((t) => ({
      id: t.id,
      profileId: t.profileId,
      serverId: t.serverId
    })),
    remoteTunnels: [],
    explicitGroups: [],
    localShellProfiles: [] as Array<{ group?: string }>,
    authProfiles: options.authProfiles ?? [],
    activitySessionIds: new Set(),
    focusedSessionId: undefined
  };

  const stopTunnel = vi.fn(async (activeTunnelId: string) => {
    snapshot = {
      ...snapshot,
      activeTunnels: snapshot.activeTunnels.filter((t) => t.id !== activeTunnelId)
    };
  });
  const disconnectPool = vi.fn();
  const removeServer = vi.fn(async (serverId: string) => {
    const prevServer = snapshot.servers.find((item) => item.id === serverId);
    snapshot = {
      ...snapshot,
      servers: snapshot.servers.filter((item) => item.id !== serverId)
    };
    emitMutation({ kind: "server", id: serverId, prev: prevServer, next: undefined });
  });
  const addOrUpdateServer = vi.fn(async (server: ServerConfig) => {
    // Mirrors NexusCore.addOrUpdateServer's single-owner enforcement for
    // openFileExplorerOnFirstConnect (see src/core/nexusCore.ts): enabling
    // the flag on this server clears it from whichever other server
    // currently holds it. Kept in sync with production so displaced-owner
    // rollback tests actually exercise a real displacement instead of a
    // mock that never clears anyone.
    const prevRecord = snapshot.servers.find((item) => item.id === server.id);
    let servers = snapshot.servers;
    if (server.openFileExplorerOnFirstConnect) {
      servers = servers.map((existing) =>
        existing.id !== server.id && existing.openFileExplorerOnFirstConnect
          ? { ...existing, openFileExplorerOnFirstConnect: undefined }
          : existing
      );
    }
    snapshot = {
      ...snapshot,
      servers: [...servers.filter((item) => item.id !== server.id), server]
    };
    emitMutation({ kind: "server", id: server.id, prev: prevRecord, next: server });
  });
  const addOrUpdateAuthProfile = vi.fn(async (profile: AuthProfile) => {
    const prevProfile = snapshot.authProfiles.find((item) => item.id === profile.id);
    snapshot = {
      ...snapshot,
      authProfiles: [...snapshot.authProfiles.filter((item) => item.id !== profile.id), profile]
    };
    emitMutation({ kind: "authProfile", id: profile.id, prev: prevProfile, next: profile });
  });
  const secrets = new Map(Object.entries(options.initialSecrets ?? {}));
  const secretDelete = vi.fn(async (key: string) => {
    secrets.delete(key);
  });
  const secretStore = vi.fn(async (key: string, value: string) => {
    secrets.set(key, value);
  });

  const terminalDispose = vi.fn();
  const terminalsByServer = new Map<string, Set<{ dispose: () => void }>>();
  terminalsByServer.set("srv-1", new Set([{ dispose: terminalDispose }]));
  const changeListeners: Array<(nextSnapshot: typeof snapshot) => void> = [];
  const emitChange = () => {
    for (const listener of changeListeners) {
      listener(snapshot);
    }
  };

  const mutationListeners = new Set<(m: unknown) => void>();
  const emitMutation = (m: unknown) => { for (const l of [...mutationListeners]) l(m); };
  const core = {
    __mutationListenerCount: () => mutationListeners.size,
    runServerBatch: vi.fn(async (operation: () => Promise<unknown>) => operation()),
    onDidMutateConnectionConfig: vi.fn((listener: (m: unknown) => void) => {
      mutationListeners.add(listener);
      return () => { mutationListeners.delete(listener); };
    }),
    getServer: vi.fn((id: string) => snapshot.servers.find((s) => s.id === id)),
    getAuthProfile: vi.fn((id: string) => snapshot.authProfiles.find((p) => p.id === id)),
    getTunnel: vi.fn((id: string) => snapshot.tunnels.find((t) => t.id === id)),
    getSnapshot: vi.fn(() => snapshot),
    isServerConnected: vi.fn(() => false),
    registerSession: vi.fn((session: { id: string; serverId: string; terminalName: string; startedAt: number; pty?: unknown }) => {
      snapshot = {
        ...snapshot,
        activeSessions: [...snapshot.activeSessions.filter((item) => item.id !== session.id), session]
      };
      emitChange();
    }),
    unregisterSession: vi.fn((sessionId: string) => {
      snapshot = {
        ...snapshot,
        activeSessions: snapshot.activeSessions.filter((item) => item.id !== sessionId)
      };
      emitChange();
    }),
    markSessionActivity: vi.fn(),
    setFocusedSession: vi.fn(),
    onDidChange: vi.fn((listener: (nextSnapshot: typeof snapshot) => void) => {
      changeListeners.push(listener);
      return () => {
        const index = changeListeners.indexOf(listener);
        if (index >= 0) {
          changeListeners.splice(index, 1);
        }
      };
    }),
    removeServer,
    addOrUpdateServer,
    addOrUpdateAuthProfile
  };

  const ctx: CommandContext = {
    core: core as any,
    tunnelManager: { stop: stopTunnel } as any,
    serialSidecar: {} as any,
    sshFactory: {} as any,
    sshPool: { disconnect: disconnectPool } as any,
    loggerFactory: { create: vi.fn() } as any,
    sessionLogDir: "",
    terminalsByServer: terminalsByServer as any,
    sessionTerminals: new Map(),
    serialTerminals: new Map(),
    localShellTerminals: new Map(),
    localServerTerminals: new Map(),
    highlighter: {} as any,
    macroAutoTrigger: {
      createObserver: vi.fn(() => ({})),
      bindObserverToSession: vi.fn()
    } as any,
    sftpService: {
      connect: vi.fn(async () => {}),
      realpath: vi.fn(async () => "/home/dev")
    } as any,
    fileExplorerProvider: {
      getActiveServerId: vi.fn(() => undefined),
      setActiveServer: vi.fn()
    } as any,
    secretVault: {
      get: vi.fn(async (key: string) => secrets.get(key)),
      store: secretStore,
      delete: secretDelete
    },
    registrySync: undefined,
    activityIndicators: new Map(),
    globalStoragePath: "/workspace/global",
    extensionPath: "/workspace/extension",
    globalState: {} as any
  };

  mockShowWarningMessage.mockResolvedValue(options.confirmRemove === false ? undefined : "Remove");

  return {
    ctx,
    stopTunnel,
    disconnectPool,
    removeServer,
    addOrUpdateServer,
    addOrUpdateAuthProfile,
    terminalDispose,
    secretDelete,
    secretStore
  };
}

function latestSshCallbacks(): { onSessionOpened(sessionId: string): void } {
  const calls = vi.mocked(SshPty).mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  return calls[calls.length - 1][2] as unknown as { onSessionOpened(sessionId: string): void };
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("server disconnect with tunnel autoStop", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registeredCommands.clear();
    (vscode.window as any).activeTerminal = undefined;
  });

  it("routes Add SSH Server to a dedicated SSH add form", async () => {
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [] });

    registerServerCommands(ctx);
    const addCmd = registeredCommands.get("nexus.server.add");
    expect(addCmd).toBeDefined();

    await addCmd!();

    expect(vscode.commands.executeCommand).toHaveBeenCalledWith("nexus.profile.add", {
      addMode: "ssh",
      profileType: "ssh"
    });
  });

  it("a registry write failing inside the stopped listener neither rejects stop() nor skips the pool disconnect (pins unregisterTunnelAfterStop in handleTunnelStopped)", async () => {
    const profile = makeTunnel({ id: "tp-1", autoStop: false });
    const { ctx, stopTunnel, disconnectPool } = setupHarness({
      servers: [],
      profiles: [profile],
      activeTunnels: [{ id: "at-1", profileId: "tp-1", serverId: "srv-1" }]
    });
    const store = new InMemoryTunnelRegistryStore();
    vi.spyOn(store, "getEntries").mockRejectedValue(new Error("storage down"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const registrySync = new TunnelRegistrySync(store, ctx.core, "w1");
    // Mirrors TunnelManager.stop(): the stopped listener is awaited.
    stopTunnel.mockImplementation(async (id: string) => {
      await handleTunnelStopped({ getSnapshot: () => ctx.core.getSnapshot(), unregisterTunnel: () => {} }, registrySync, {
        tunnelId: id,
        tunnel: ctx.core.getSnapshot().activeTunnels[0]
      });
    });

    await expect(teardownServerRuntime(ctx, "srv-1")).resolves.toBeUndefined();

    expect(disconnectPool).toHaveBeenCalledWith("srv-1");
    log.mockRestore();
  });

  it("(FINDING 5 — removal-teardown review) teardownServerRuntime tears down a server's runtime state by id alone even after its record no longer exists in NexusCore — it never falls back to an interactive server picker (kills a core.getServer dependency that would otherwise prompt the user)", async () => {
    const profile = makeTunnel({ id: "tp-1", autoStop: false });
    const { ctx, stopTunnel, disconnectPool, terminalDispose } = setupHarness({
      servers: [], // the record is already gone — mirrors removeSource's REORDER (apply first, teardown only the removed ids after)
      profiles: [profile],
      activeTunnels: [{ id: "at-1", profileId: "tp-1", serverId: "srv-1" }]
    });

    await teardownServerRuntime(ctx, "srv-1");

    // Terminal disposed, the tunnel stopped (even with autoStop: false —
    // unlike disconnectServer's own partial stop, teardown always stops
    // everything routed through the server), and the pooled SSH connection
    // disconnected — all purely by serverId, none of it requiring the
    // server record to still exist.
    expect(terminalDispose).toHaveBeenCalled();
    expect(stopTunnel).toHaveBeenCalledWith("at-1");
    expect(disconnectPool).toHaveBeenCalledWith("srv-1");

    // If FINDING 5's fix were reverted (teardownServerRuntime delegates to
    // disconnectServer, whose string-arg branch resolves the server via
    // core.getServer(id) and falls back to an interactive pickServer/
    // showQuickPick prompt when that's undefined — exactly the state a
    // record that's already been removed leaves it in), this call would
    // have popped an interactive picker instead of just tearing down.
    expect(vscode.window.showQuickPick).not.toHaveBeenCalled();
  });

  it("(P2 — mid-teardown-recheck review) shouldAbort flipped true WHILE the tunnel-stop await is still pending stops teardown before sshPool.disconnect (kills an unguarded post-await disconnect)", async () => {
    const profile = makeTunnel({ id: "tp-1", autoStop: false });
    const { ctx, stopTunnel, disconnectPool, terminalDispose } = setupHarness({
      servers: [makeServer()],
      profiles: [profile],
      activeTunnels: [{ id: "at-1", profileId: "tp-1", serverId: "srv-1" }]
    });

    // Controllable tunnel-stop promise: teardownServerRuntime's internal
    // Promise.all(tunnelManager.stop(...)) stays pending until resolveStop()
    // is called, giving us a window to flip `aborted` to true WHILE that
    // await is in flight — simulating a replacement server materializing
    // (with its own fresh pooled connection) during exactly that window.
    let resolveStop!: () => void;
    stopTunnel.mockImplementation(() => new Promise<void>((resolve) => { resolveStop = resolve; }));

    let aborted = false;
    const teardownPromise = teardownServerRuntime(ctx, "srv-1", () => aborted);

    // Let the synchronous prefix of teardownServerRuntime run: terminal
    // disposal already happened, and stop() has been invoked (kicking off
    // the pending Promise.all) but not yet resolved.
    await Promise.resolve();
    expect(terminalDispose).toHaveBeenCalled();
    expect(stopTunnel).toHaveBeenCalledWith("at-1");
    expect(disconnectPool).not.toHaveBeenCalled();

    aborted = true;
    resolveStop();
    await teardownPromise;

    // If shouldAbort were only checked before the first await (or not at
    // all), disconnectPool would still fire here once the tunnel-stop
    // promise resolves. The recheck immediately after that await must catch
    // the flip and skip the final disposal step.
    expect(disconnectPool).not.toHaveBeenCalled();
  });

  it("(P2 — mid-teardown-recheck review) shouldAbort false throughout still runs the full teardown, including sshPool.disconnect (unchanged behavior)", async () => {
    const profile = makeTunnel({ id: "tp-1", autoStop: false });
    const { ctx, stopTunnel, disconnectPool, terminalDispose } = setupHarness({
      servers: [makeServer()],
      profiles: [profile],
      activeTunnels: [{ id: "at-1", profileId: "tp-1", serverId: "srv-1" }]
    });

    await teardownServerRuntime(ctx, "srv-1", () => false);

    expect(terminalDispose).toHaveBeenCalled();
    expect(stopTunnel).toHaveBeenCalledWith("at-1");
    expect(disconnectPool).toHaveBeenCalledWith("srv-1");
  });

  it("keeps pool connection when autoStop=false tunnel remains active", async () => {
    const autoStopProfile = makeTunnel({ id: "tp-stop", autoStop: true });
    const keepProfile = makeTunnel({ id: "tp-keep", autoStop: false });
    const { ctx, stopTunnel, disconnectPool } = setupHarness({
      profiles: [autoStopProfile, keepProfile],
      activeTunnels: [
        { id: "at-stop", profileId: "tp-stop", serverId: "srv-1" },
        { id: "at-keep", profileId: "tp-keep", serverId: "srv-1" }
      ]
    });

    registerServerCommands(ctx);
    const disconnectCmd = registeredCommands.get("nexus.server.disconnect");
    expect(disconnectCmd).toBeDefined();

    await disconnectCmd!("srv-1");

    expect(stopTunnel).toHaveBeenCalledTimes(1);
    expect(stopTunnel).toHaveBeenCalledWith("at-stop");
    expect(disconnectPool).not.toHaveBeenCalled();
  });

  it("disconnects pool when no active tunnels remain after stopping auto-stop tunnels", async () => {
    const autoStopProfile = makeTunnel({ id: "tp-stop", autoStop: true });
    const { ctx, stopTunnel, disconnectPool } = setupHarness({
      profiles: [autoStopProfile],
      activeTunnels: [{ id: "at-stop", profileId: "tp-stop", serverId: "srv-1" }]
    });

    registerServerCommands(ctx);
    const disconnectCmd = registeredCommands.get("nexus.server.disconnect");
    expect(disconnectCmd).toBeDefined();

    await disconnectCmd!("srv-1");

    expect(stopTunnel).toHaveBeenCalledTimes(1);
    expect(disconnectPool).toHaveBeenCalledTimes(1);
    expect(disconnectPool).toHaveBeenCalledWith("srv-1");
  });

  it("remove command deletes the endpoint-keyed proxy password of the removed server's own proxy, plus the legacy key", async () => {
    const proxy = { type: "socks5" as const, host: "proxy.example.com", port: 1080, username: "pu" };
    const { ctx, secretDelete } = setupHarness({
      profiles: [], activeTunnels: [], servers: [makeServer({ proxy })]
    });
    registerServerCommands(ctx);

    await registeredCommands.get("nexus.server.remove")!("srv-1");

    expect(secretDelete).toHaveBeenCalledWith(proxyPasswordSecretKey("srv-1", proxy));
    expect(secretDelete).toHaveBeenCalledWith(legacyProxyPasswordSecretKey("srv-1"));
  });

  it("remove command stops all remaining tunnels, disconnects pool, and disposes terminals via teardownServerRuntime", async () => {
    const autoStopProfile = makeTunnel({ id: "tp-stop", autoStop: true });
    const keepProfile = makeTunnel({ id: "tp-keep", autoStop: false });
    const { ctx, stopTunnel, disconnectPool, removeServer, secretDelete, terminalDispose } = setupHarness({
      profiles: [autoStopProfile, keepProfile],
      activeTunnels: [
        { id: "at-stop", profileId: "tp-stop", serverId: "srv-1" },
        { id: "at-keep", profileId: "tp-keep", serverId: "srv-1" }
      ]
    });

    registerServerCommands(ctx);
    const removeCmd = registeredCommands.get("nexus.server.remove");
    expect(removeCmd).toBeDefined();

    await removeCmd!("srv-1");

    // Terminal disposal is now covered by teardownServerRuntime rather than
    // the old disconnectServer() call — assert it still happens so the
    // replacement doesn't silently drop terminal cleanup on remove.
    expect(terminalDispose).toHaveBeenCalled();
    expect(stopTunnel).toHaveBeenCalledTimes(2);
    expect(stopTunnel).toHaveBeenCalledWith("at-stop");
    expect(stopTunnel).toHaveBeenCalledWith("at-keep");
    expect(disconnectPool).toHaveBeenCalledTimes(1);
    expect(disconnectPool).toHaveBeenCalledWith("srv-1");
    expect(secretDelete).toHaveBeenCalledWith(passwordSecretKey("srv-1"));
    expect(secretDelete).toHaveBeenCalledWith(passphraseSecretKey("srv-1"));
    expect(secretDelete).toHaveBeenCalledWith(legacyProxyPasswordSecretKey("srv-1"));
    expect(removeServer).toHaveBeenCalledWith("srv-1");
  });

  it("(#84 P1) rename re-reads the LIVE record under the lock and applies only the name — a console-port heal that lands while the input box is open is NOT reverted (⊘ committing the form-captured snapshot clobbers the healed port with the stale one)", async () => {
    // The record the user's context-menu click captured — a telnet node at its
    // pre-heal console port.
    const captured = makeServer({ name: "old-name", host: "10.0.0.9", port: 32769, protocol: "telnet" });
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers: [captured] });
    registerServerCommands(ctx);

    // While the rename input box is open, a background status-refresh heals the
    // console port on the LIVE record (a fresh object replaces the map entry).
    (vscode.window.showInputBox as unknown as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      await ctx.core.addOrUpdateServer({ ...captured, port: 32800, origin: { sourceId: "s", externalId: "e", syncedAt: 2, syncedHost: "10.0.0.9", syncedPort: 32800 } });
      return "new-name";
    });

    // The rename is submitted with the STALE captured snapshot (ServerTreeItem
    // returns arg.server verbatim), exactly as the context-menu path does.
    await registeredCommands.get("nexus.server.rename")!(new ServerTreeItem(captured, false));

    // The heal survives, and only the name changed.
    const live = ctx.core.getServer("srv-1");
    expect(live?.name).toBe("new-name");
    expect(live?.port).toBe(32800);
    expect(live?.origin?.syncedPort).toBe(32800);
    // The last write must have been the merge of the LIVE record + name, never the
    // form-captured 32769 snapshot.
    const lastWrite = addOrUpdateServer.mock.calls.at(-1)?.[0] as ServerConfig;
    expect(lastWrite.port).toBe(32800);
    expect(lastWrite.name).toBe("new-name");
  });

  it("(#84 P2-1) rename bails when a CONCURRENT rename changed the name to a DIFFERENT value while the input box was open — it does not overwrite the newer rename with this stale prompt (⊘ checking only `live.name === trimmedName` lets a stale 'C' clobber a concurrent 'B')", async () => {
    const captured = makeServer({ name: "A", host: "10.0.0.9", port: 32769 });
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [captured] });
    registerServerCommands(ctx);

    // While THIS rename's input box is open (renaming A -> C), another rename
    // lands first and changes the live record to "B".
    (vscode.window.showInputBox as unknown as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      await ctx.core.addOrUpdateServer({ ...captured, name: "B" });
      return "C";
    });

    await registeredCommands.get("nexus.server.rename")!(new ServerTreeItem(captured, false));

    // The concurrent "B" survives — the stale "A -> C" prompt is discarded because
    // the live name no longer matches the captured "A".
    expect(ctx.core.getServer("srv-1")?.name).toBe("B");
  });

  it("(P1, remove-lock-picker-fallback fix) remove command re-checks server presence inside the lock and bails out with an info message — never falls through to an interactive picker or performs any teardown/vault/removal work — when the record was deleted while the confirmation modal or the lock wait was pending", async () => {
    const { ctx, stopTunnel, disconnectPool, removeServer, secretDelete, terminalDispose } = setupHarness({
      profiles: [],
      activeTunnels: []
    });

    registerServerCommands(ctx);
    const removeCmd = registeredCommands.get("nexus.server.remove");
    expect(removeCmd).toBeDefined();

    // Simulate the record having been removed (e.g. by a concurrent
    // inventory sync or another remove) sometime between the initial
    // arg-resolution / confirmation modal and this call's lock acquisition:
    // the FIRST core.getServer lookup (arg resolution, before the
    // confirmation modal) still finds the record, but by the time the
    // locked span's presence re-check runs (the second lookup), the record
    // is gone.
    let getServerCalls = 0;
    (ctx.core.getServer as ReturnType<typeof vi.fn>).mockImplementation((id: string) => {
      getServerCalls++;
      return getServerCalls === 1 && id === "srv-1" ? makeServer() : undefined;
    });

    await removeCmd!("srv-1");

    // If the fix under test were reverted (the span went straight to
    // disconnectServer/teardown without re-checking presence), this would
    // still call ctx.sshPool.disconnect / stopTunnel / secretDelete /
    // removeServer and — for the real disconnectServer implementation —
    // fall through to an interactive pickServer prompt while still holding
    // configMutationLock. None of that may happen here.
    expect(terminalDispose).not.toHaveBeenCalled();
    expect(stopTunnel).not.toHaveBeenCalled();
    expect(disconnectPool).not.toHaveBeenCalled();
    expect(secretDelete).not.toHaveBeenCalled();
    expect(removeServer).not.toHaveBeenCalled();
    expect(vscode.window.showQuickPick).not.toHaveBeenCalled();
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      expect.stringContaining("already removed")
    );
  });

  it("(presence-only revalidation fix) remove command's in-lock re-check compares the CURRENT record structurally against the confirmed one — a replace-mode import that recreated a DIFFERENT server under the same id while the confirm modal/lock wait was pending aborts with a distinct message and performs no teardown/vault-delete/removeServer, instead of tearing down the impostor record", async () => {
    const { ctx, stopTunnel, disconnectPool, removeServer, secretDelete, terminalDispose } = setupHarness({
      profiles: [],
      activeTunnels: []
    });

    registerServerCommands(ctx);
    const removeCmd = registeredCommands.get("nexus.server.remove");
    expect(removeCmd).toBeDefined();

    // First core.getServer lookup (arg resolution, before the confirmation
    // modal) returns the record the user actually confirmed removing. By
    // the time the locked span's re-check runs (the second lookup), a
    // replace-mode import — or any other writer that got ahead of this flow
    // in the lock queue — has recreated a DIFFERENT server under the SAME
    // preserved id (same id, different host). A presence-only check (`if
    // (!ctx.core.getServer(server.id))`) would see this as "still there"
    // and barrel ahead into tearing down/deleting credentials for/removing
    // the wrong record.
    const confirmedRecord = makeServer();
    const impostorRecord = makeServer({ host: "attacker.example.com" });
    let getServerCalls = 0;
    (ctx.core.getServer as ReturnType<typeof vi.fn>).mockImplementation((id: string) => {
      getServerCalls++;
      if (id !== "srv-1") {
        return undefined;
      }
      return getServerCalls === 1 ? confirmedRecord : impostorRecord;
    });

    await removeCmd!("srv-1");

    // If the fix under test were reverted back to the presence-only check,
    // this would proceed straight through teardownServerRuntime, all three
    // secretVault.delete calls, and core.removeServer — tearing down and
    // deleting credentials for a server the user never confirmed removing.
    // None of that may happen here.
    expect(terminalDispose).not.toHaveBeenCalled();
    expect(stopTunnel).not.toHaveBeenCalled();
    expect(disconnectPool).not.toHaveBeenCalled();
    expect(secretDelete).not.toHaveBeenCalled();
    expect(removeServer).not.toHaveBeenCalled();
    expect(vscode.window.showQuickPick).not.toHaveBeenCalled();
    // Distinct from the already-removed message — the record is present,
    // just no longer the one the user confirmed.
    // Exact string, not a substring: this refusal is copy the reviewer graded
    // against its siblings, and a `stringContaining` would pass against the
    // pre-fix wording that omitted the outcome and the next step's object.
    expect(mockShowWarningMessage).toHaveBeenCalledWith(
      'Server "Server 1" changed while the confirmation was open — nothing was removed. ' +
        "Remove it again to review the current details."
    );
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalledWith(
      expect.stringContaining("already removed")
    );
  });

  it("(presence-only revalidation fix) remove command's in-lock re-check finds the record structurally identical to the confirmed one and proceeds with the normal teardown/vault-delete/removeServer sequence", async () => {
    const { ctx, stopTunnel, disconnectPool, removeServer, secretDelete, terminalDispose } = setupHarness({
      profiles: [],
      activeTunnels: []
    });

    registerServerCommands(ctx);
    const removeCmd = registeredCommands.get("nexus.server.remove");
    expect(removeCmd).toBeDefined();

    // Both lookups return structurally-equal (but distinct object) records —
    // e.g. a snapshot rebuild that didn't actually change this server. The
    // structural revalidation must treat this as "still the confirmed
    // record" and let the removal proceed, exactly like before the fix.
    let getServerCalls = 0;
    (ctx.core.getServer as ReturnType<typeof vi.fn>).mockImplementation((id: string) => {
      getServerCalls++;
      if (id !== "srv-1") {
        return undefined;
      }
      return getServerCalls === 1 ? makeServer() : makeServer();
    });

    await removeCmd!("srv-1");

    expect(terminalDispose).toHaveBeenCalled();
    expect(disconnectPool).toHaveBeenCalledWith("srv-1");
    expect(secretDelete).toHaveBeenCalledWith(passwordSecretKey("srv-1"));
    expect(secretDelete).toHaveBeenCalledWith(passphraseSecretKey("srv-1"));
    expect(secretDelete).toHaveBeenCalledWith(legacyProxyPasswordSecretKey("srv-1"));
    expect(removeServer).toHaveBeenCalledWith("srv-1");
    // Substring on the NEGATIVE side on purpose: an exact string here would go
    // green again the moment the refusal is reworded, which is the one thing
    // this assertion must not do. "nothing was removed" is the phrase that makes
    // it a refusal at all.
    expect(mockShowWarningMessage).not.toHaveBeenCalledWith(
      expect.stringContaining("nothing was removed")
    );
  });

  it("(shared-live-reference fix) remove command's in-lock structural revalidation catches an IN-PLACE mutation of the live record (e.g. a folder rename rewriting server.group) made while the confirmation modal was pending — comparing against the live `server` reference would trivially 'match' any mutation applied to that same object, so this aborts with the changed-since-confirmed message and performs no teardown/vault-delete/removeServer", async () => {
    const { ctx, stopTunnel, disconnectPool, removeServer, secretDelete, terminalDispose } = setupHarness({
      profiles: [],
      activeTunnels: []
    });

    registerServerCommands(ctx);
    const removeCmd = registeredCommands.get("nexus.server.remove");
    expect(removeCmd).toBeDefined();

    // The harness's default core.getServer does snapshot.servers.find(...) —
    // both the initial arg-resolution lookup and the in-lock re-check
    // lookup return the SAME live object reference from snapshot.servers,
    // exactly like production's NexusCore.getServer (Map#get returns the
    // map's own object, never a copy). Simulate a concurrent
    // nexus.group.rename mutating server.group ON THAT OBJECT while the
    // confirmation modal is pending, by hooking the mock modal's resolution.
    mockShowWarningMessage.mockImplementationOnce(async () => {
      const live = ctx.core.getServer("srv-1");
      if (!live) throw new Error("Expected live server");
      live.group = "renamed-folder";
      return "Remove";
    });

    await removeCmd!("srv-1");

    // If the fix under test were reverted to comparing against the live
    // `server` reference instead of a snapshot captured before the mutation,
    // `currentRecord` and `server` would be the SAME mutated object by the
    // time the in-lock check runs — serverConfigsEqual would trivially
    // report "equal" and the removal would proceed despite the change. With
    // the detached pre-modal snapshot, the mutation is caught and nothing
    // below may run.
    expect(terminalDispose).not.toHaveBeenCalled();
    expect(stopTunnel).not.toHaveBeenCalled();
    expect(disconnectPool).not.toHaveBeenCalled();
    expect(secretDelete).not.toHaveBeenCalled();
    expect(removeServer).not.toHaveBeenCalled();
    // Exact string, not a substring: this refusal is copy the reviewer graded
    // against its siblings, and a `stringContaining` would pass against the
    // pre-fix wording that omitted the outcome and the next step's object.
    expect(mockShowWarningMessage).toHaveBeenCalledWith(
      'Server "Server 1" changed while the confirmation was open — nothing was removed. ' +
        "Remove it again to review the current details."
    );
  });

  it("clears File Explorer auto-open on duplicated server profiles", async () => {
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ openFileExplorerOnFirstConnect: true })]
    });

    registerServerCommands(ctx);
    const duplicateCmd = registeredCommands.get("nexus.server.duplicate");
    expect(duplicateCmd).toBeDefined();

    await duplicateCmd!("srv-1");

    expect(addOrUpdateServer).toHaveBeenCalledWith(expect.objectContaining({
      name: "Server 1 (copy)",
      openFileExplorerOnFirstConnect: undefined
    }));
  });

  it("F6 — duplicating a synced server strips origin (a spread-copy would keep it and collide with the original on the next sync)", async () => {
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ origin: { sourceId: "source-1", externalId: "device:1", syncedAt: 1000 } })]
    });

    registerServerCommands(ctx);
    const duplicateCmd = registeredCommands.get("nexus.server.duplicate");
    expect(duplicateCmd).toBeDefined();

    await duplicateCmd!("srv-1");

    const copy = addOrUpdateServer.mock.calls[0][0];
    expect(copy.origin).toBeUndefined();
  });

  it("(ADOPT 1) duplicating a KEPT server strips formerlySynced from the copy while the original keeps its own (kills the spread-copy that inherits the marker and gives one device two adoption candidates)", async () => {
    const marker = {
      sourceId: "netbox-1",
      sourceName: "NetBox Prod",
      providerId: "netbox",
      externalId: "device:42",
      detachedAt: 1000
    };
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      // No `origin` — this is exactly a Remove Source → Keep Servers record:
      // unowned, but carrying the marker that makes it adoptable.
      servers: [makeServer({ formerlySynced: marker })]
    });

    registerServerCommands(ctx);
    const duplicateCmd = registeredCommands.get("nexus.server.duplicate");
    expect(duplicateCmd).toBeDefined();

    await duplicateCmd!("srv-1");

    const copy = addOrUpdateServer.mock.calls[0][0] as ServerConfig;
    // The kill check. `{ ...server, ..., origin: undefined }` — the pre-fix
    // expression — carries `formerlySynced` straight through, and because a
    // spread copy also keeps host and port, the copy satisfies the endpoint
    // corroboration too. A re-added NetBox source then finds TWO eligible
    // records for device:42 and, per the ambiguity rule in syncEngine.ts,
    // adopts NEITHER — so the duplicate silently costs the ORIGINAL the
    // adoption it was kept for.
    expect(copy.formerlySynced).toBeUndefined();
    expect(copy.id).not.toBe("srv-1");
    // ...and the fix must take the marker off the COPY only. Blanket-clearing
    // the marker (e.g. writing it back onto `server` too) would make the
    // original unadoptable, which is the opposite failure.
    expect(ctx.core.getServer("srv-1")?.formerlySynced).toEqual(marker);
  });

  // P2-1 (Fable) — duplicating spreads the record and strips `origin`, so an
  // addressless placeholder would become a MANUAL addressless record: an invariant
  // violation (addressless exists only for synced placeholders), which no sync will
  // ever upgrade (no origin). ⊘ Minting the copy leaves that record in the store.
  it("P2-1 — refuses to duplicate an addressless placeholder with a message, writing nothing", async () => {
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ addressless: true, host: "", port: 0, origin: { sourceId: "s", externalId: "e", syncedAt: 1 } })]
    });
    registerServerCommands(ctx);

    await registeredCommands.get("nexus.server.duplicate")!("srv-1");

    expect(addOrUpdateServer).not.toHaveBeenCalled();
    const message = vi.mocked(vscode.window.showInformationMessage as any).mock.calls
      .map((call: unknown[]) => String(call[0]))
      .find((text: string) => text.includes("can't be duplicated"));
    expect(message).toContain("can't be duplicated");
    expect(message).toContain("edit its Host, Port and connection settings");
    expect(message).not.toMatch(/will get one|next syncs/i);
  });

  it("P2-1 control — still duplicates an ORDINARY addressed server (⊘ an over-broad guard would block normal duplication)", async () => {
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers: [makeServer()] });
    registerServerCommands(ctx);

    await registeredCommands.get("nexus.server.duplicate")!("srv-1");

    expect(addOrUpdateServer).toHaveBeenCalledWith(expect.objectContaining({ name: "Server 1 (copy)" }));
  });

  it("group disconnect applies only to direct-folder servers and skips hidden ones", async () => {
    const { ctx, disconnectPool } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [
        makeServer({ id: "s-root", group: "Prod" }),
        makeServer({ id: "s-child", group: "Prod/API" }),
        makeServer({ id: "s-hidden", group: "Prod/Secret", isHidden: true }),
        makeServer({ id: "s-other", group: "Staging" })
      ]
    });

    registerServerCommands(ctx);
    const groupDisconnectCmd = registeredCommands.get("nexus.group.disconnect");
    expect(groupDisconnectCmd).toBeDefined();

    await groupDisconnectCmd!(new FolderTreeItem("Prod", "Prod"));

    expect(disconnectPool).toHaveBeenCalledTimes(1);
    expect(disconnectPool).toHaveBeenCalledWith("s-root");
    expect(disconnectPool).not.toHaveBeenCalledWith("s-child");
    expect(disconnectPool).not.toHaveBeenCalledWith("s-hidden");
    expect(disconnectPool).not.toHaveBeenCalledWith("s-other");
  });
});

describe("server test connection command", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registeredCommands.clear();
    (vscode.window as any).activeTerminal = undefined;
    vi.mocked(vscode.window.withProgress as any).mockImplementation(async (_options: unknown, task: () => Promise<unknown>) => task());
  });

  it("offers external-profile repair when Test Connection cannot retrieve credentials", async () => {
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [] });
    ctx.sshFactory.connect = vi.fn(async () => { throw new CredentialProviderError("unconfigured"); });
    mockShowErrorMessage.mockResolvedValueOnce("Manage Auth Profiles");
    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.testConnection")!("srv-1");
    expect(mockShowErrorMessage).toHaveBeenCalledWith(new CredentialProviderError("unconfigured").message, "Manage Auth Profiles");
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith("nexus.authProfile.manage");
  });

  it("connects, disposes the probe connection, and reports success", async () => {
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [] });
    const connection = { dispose: vi.fn() };
    (ctx.sshFactory as any).connect = vi.fn(async () => connection);

    registerServerCommands(ctx);
    const testCmd = registeredCommands.get("nexus.server.testConnection");
    expect(testCmd).toBeDefined();

    await testCmd!("srv-1");

    expect(vscode.window.withProgress).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Testing connection to Server 1..." }),
      expect.any(Function)
    );
    expect((ctx.sshFactory as any).connect).toHaveBeenCalledWith(expect.objectContaining({ id: "srv-1" }));
    expect(connection.dispose).toHaveBeenCalledTimes(1);
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith("Connection test succeeded for Server 1.");
  });

  it("shows classified failure details and copies sanitized diagnostics on request", async () => {
    const { ctx } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ name: "Prod", host: "prod.example.com", port: 2222 })]
    });
    (ctx.sshFactory as any).connect = vi.fn(async () => {
      throw new Error("All configured authentication methods failed for password hunter2");
    });
    mockShowErrorMessage.mockResolvedValueOnce("Copy Details");

    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.testConnection")!("srv-1");

    expect(mockShowErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining("Authentication failed"),
      "Copy Details"
    );
    expect(vscode.env.clipboard.writeText).toHaveBeenCalledTimes(1);
    const copied = vi.mocked(vscode.env.clipboard.writeText).mock.calls[0][0];
    expect(copied).toContain("Server: Prod");
    expect(copied).toContain("Host: prod.example.com");
    expect(copied).toContain("Port: 2222");
    expect(copied).toContain("Stage: auth");
    expect(copied).toContain("Authentication failed");
    expect(copied).not.toContain("hunter2");
    expect(copied).not.toContain("password hunter2");
  });

  describe("an SSH agent failure", () => {
    const NO_AGENT =
      "No SSH agent found. Start Pageant (PuTTY 0.75 or newer) or the OpenSSH Authentication Agent service, or set nexus.ssh.agent to custom and enter the agent's pipe.";

    async function testAgentServer(choice: string | undefined): Promise<void> {
      const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [makeServer({ authType: "agent" })] });
      (ctx.sshFactory as any).connect = vi.fn(async () => {
        throw new SshAgentUnavailableError(NO_AGENT);
      });
      mockShowErrorMessage.mockResolvedValueOnce(choice);
      registerServerCommands(ctx);
      await registeredCommands.get("nexus.server.testConnection")!("srv-1");
    }

    it("shows the agent's own remedy and offers Open Agent Settings beside Copy Details", async () => {
      await testAgentServer(undefined);
      expect(mockShowErrorMessage).toHaveBeenCalledWith(`SSH agent could not be used: ${NO_AGENT}`, "Open Agent Settings", "Copy Details");
    });

    it("Open Agent Settings opens the Nexus settings at the SSH category, and copies nothing", async () => {
      await testAgentServer("Open Agent Settings");
      expect(vscode.commands.executeCommand).toHaveBeenCalledWith("nexus.settings.openPanel", "ssh");
      expect(vscode.env.clipboard.writeText).not.toHaveBeenCalled();
    });

    it("a jump host's agent failure stays a proxy failure but shows the agent's remedy and offers Open Agent Settings", async () => {
      const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [makeServer()] });
      (ctx.sshFactory as any).connect = vi.fn(async () => {
        throw new Error(`Jump host connection failed (Bastion): ${NO_AGENT}`, { cause: new SshAgentUnavailableError(NO_AGENT) });
      });
      mockShowErrorMessage.mockResolvedValueOnce(undefined);
      registerServerCommands(ctx);
      await registeredCommands.get("nexus.server.testConnection")!("srv-1");
      expect(mockShowErrorMessage).toHaveBeenCalledWith(
        `Proxy connection failed: The jump host's SSH agent could not be used. ${NO_AGENT}`,
        "Open Agent Settings",
        "Copy Details"
      );
    });

    it("Copy Details still copies, naming the agent stage", async () => {
      await testAgentServer("Copy Details");
      expect(vi.mocked(vscode.env.clipboard.writeText).mock.calls[0][0]).toContain("Stage: agent");
      expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("nexus.settings.openPanel", "ssh");
    });
  });

  it("falls back to a server QuickPick when no server tree item is supplied", async () => {
    const { ctx } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [
        makeServer({ id: "srv-a", name: "Alpha", host: "alpha.example.com" }),
        makeServer({ id: "srv-b", name: "Beta", host: "beta.example.com" })
      ]
    });
    const connection = { dispose: vi.fn() };
    (ctx.sshFactory as any).connect = vi.fn(async () => connection);
    vi.mocked(vscode.window.showQuickPick as any).mockResolvedValueOnce({
      label: "Beta",
      server: makeServer({ id: "srv-b", name: "Beta", host: "beta.example.com" })
    });

    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.testConnection")!();

    expect(vscode.window.showQuickPick).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ label: "Beta" })]),
      expect.objectContaining({ title: "Select Nexus Server" })
    );
    expect((ctx.sshFactory as any).connect).toHaveBeenCalledWith(expect.objectContaining({ id: "srv-b" }));
    expect(connection.dispose).toHaveBeenCalledTimes(1);
  });

  it("offers the server QuickPick in natural (numeric) name order", async () => {
    const { ctx } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [
        makeServer({ id: "srv-10", name: "A10", host: "a10.example.com" }),
        makeServer({ id: "srv-2", name: "A2", host: "a2.example.com" }),
        makeServer({ id: "srv-1", name: "A1", host: "a1.example.com" })
      ]
    });

    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.testConnection")!();

    const items = vi.mocked(vscode.window.showQuickPick as any).mock.calls[0][0];
    expect(items.map((item: { label: string }) => item.label)).toEqual(["A1", "A2", "A10"]);
  });
});

describe("formValuesToProxy", () => {
  it("returns undefined for proxyType=none", () => {
    expect(formValuesToProxy({ proxyType: "none" })).toBeUndefined();
  });

  it("returns undefined when proxyType is missing", () => {
    expect(formValuesToProxy({})).toBeUndefined();
  });

  it("parses SSH jump host proxy", () => {
    const result = formValuesToProxy({
      proxyType: "ssh",
      proxyJumpHostId: "srv-jump-123"
    });
    expect(result).toEqual({ type: "ssh", jumpHostId: "srv-jump-123" });
  });

  it("returns undefined for SSH proxy without jump host", () => {
    expect(formValuesToProxy({ proxyType: "ssh", proxyJumpHostId: "" })).toBeUndefined();
  });

  it("parses SOCKS5 proxy", () => {
    const result = formValuesToProxy({
      proxyType: "socks5",
      proxySocks5Host: "proxy.example.com",
      proxySocks5Port: 1080,
      proxySocks5Username: "user1"
    });
    expect(result).toEqual({ type: "socks5", host: "proxy.example.com", port: 1080, username: "user1" });
  });

  it("omits SOCKS5 username when empty", () => {
    const result = formValuesToProxy({
      proxyType: "socks5",
      proxySocks5Host: "proxy.example.com",
      proxySocks5Port: 1080,
      proxySocks5Username: ""
    });
    expect(result).toEqual({ type: "socks5", host: "proxy.example.com", port: 1080 });
  });

  it("parses HTTP CONNECT proxy", () => {
    const result = formValuesToProxy({
      proxyType: "http",
      proxyHttpHost: "corporate-proxy.com",
      proxyHttpPort: 3128,
      proxyHttpUsername: "admin"
    });
    expect(result).toEqual({ type: "http", host: "corporate-proxy.com", port: 3128, username: "admin" });
  });

  it("returns undefined for HTTP proxy without host", () => {
    expect(formValuesToProxy({ proxyType: "http", proxyHttpHost: "", proxyHttpPort: 3128 })).toBeUndefined();
  });

  it("returns undefined for SOCKS5 proxy with invalid port", () => {
    expect(formValuesToProxy({
      proxyType: "socks5",
      proxySocks5Host: "proxy.example.com",
      proxySocks5Port: 0
    })).toBeUndefined();
    expect(formValuesToProxy({
      proxyType: "socks5",
      proxySocks5Host: "proxy.example.com",
      proxySocks5Port: 70000
    })).toBeUndefined();
    expect(formValuesToProxy({
      proxyType: "socks5",
      proxySocks5Host: "proxy.example.com",
      proxySocks5Port: 1080.5
    })).toBeUndefined();
  });

  it("returns undefined for HTTP proxy with invalid port", () => {
    expect(formValuesToProxy({
      proxyType: "http",
      proxyHttpHost: "proxy.example.com",
      proxyHttpPort: 0
    })).toBeUndefined();
    expect(formValuesToProxy({
      proxyType: "http",
      proxyHttpHost: "proxy.example.com",
      proxyHttpPort: 70000
    })).toBeUndefined();
  });
});

describe("formValuesToServer — highlight profile", () => {
  it("round-trips tri-state and missing selections for both network protocols", () => {
    for (const protocol of ["ssh", "telnet"]) {
      const values = { name: "Device", host: "example.test", username: "user", protocol, altHost: "alternate.test" };
      expect(formValuesToServer({ ...values, highlightProfileId: "__none__" })?.highlightProfileId).toBeNull();
      expect(formValuesToServer({ ...values, highlightProfileId: "" }, "id", false, false, "saved")?.highlightProfileId).toBeUndefined();
      expect(formValuesToServer({ ...values, highlightProfileId: "profile:deleted" })?.highlightProfileId).toBe("deleted");
      expect(formValuesToServer(values, "id", false, false, "saved")).toMatchObject({ highlightProfileId: "saved", altHost: "alternate.test" });
    }
  });

  it("server edit preserves the live highlight selection when an older form omits it", async () => {
    vi.clearAllMocks();
    registeredCommands.clear();
    mockWebviewFormPanelOpen.mockReturnValue({ dispose: vi.fn(), onDidDispose: vi.fn() });
    const server = makeServer({ protocol: "telnet", highlightProfileId: "old" });
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.edit")!(server.id);
    const options = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as {
      onSubmit: (values: Record<string, unknown>) => Promise<void>;
    };
    await ctx.core.addOrUpdateServer({ ...server, highlightProfileId: "live" });
    await options.onSubmit({ name: server.name, host: server.host, port: server.port, protocol: "telnet" });
    expect(ctx.core.getServer(server.id)?.highlightProfileId).toBe("live");
    await options.onSubmit({ name: server.name, host: server.host, port: server.port, protocol: "telnet", highlightProfileId: "" });
    expect(ctx.core.getServer(server.id)?.highlightProfileId).toBeUndefined();
  });

  it.each([
    ["cisco", "cisco"],
    ["cisco", "junos"],
    [null, null]
  ] as const)("releases template ownership of %j when the device chooses %j", async (previous, selected) => {
    vi.clearAllMocks();
    registeredCommands.clear();
    mockWebviewFormPanelOpen.mockReturnValue({ dispose: vi.fn(), onDidDispose: vi.fn() });
    const server = makeServer({ protocol: "telnet", highlightProfileId: "manual",
      origin: { sourceId: "src", externalId: "d", syncedAt: 1, templated: { highlightProfileId: previous, logSession: false } }
    });
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.edit")!(server.id);
    const options = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as {
      onSubmit: (values: Record<string, unknown>) => Promise<void>;
    };
    await options.onSubmit({ name: server.name, host: server.host, port: server.port, protocol: "telnet",
      highlightProfileId: selected === null ? "__none__" : `profile:${selected}`
    });
    const saved = ctx.core.getServer(server.id);
    expect(saved?.highlightProfileId).toBe(selected);
    expect(saved?.origin?.templated).toEqual({ logSession: false });
  });

  it("keeps an inventory sync’s newer highlight choice when the open editor submits an unchanged selection", async () => {
    vi.clearAllMocks();
    registeredCommands.clear();
    mockWebviewFormPanelOpen.mockReturnValue({ dispose: vi.fn(), onDidDispose: vi.fn() });
    const server = makeServer({ protocol: "telnet", highlightProfileId: "cisco",
      origin: { sourceId: "src", externalId: "d", syncedAt: 1, templated: { highlightProfileId: "cisco" } }
    });
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.edit")!(server.id);
    const options = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as {
      onSubmit: (values: Record<string, unknown>) => Promise<void>;
    };
    await ctx.core.addOrUpdateServer({
      ...server, highlightProfileId: "junos", origin: { ...server.origin!, templated: { highlightProfileId: "junos" } }
    });
    await options.onSubmit({ name: "New name", host: server.host, port: server.port, protocol: "telnet", highlightProfileId: "profile:cisco" });
    expect(ctx.core.getServer(server.id)).toMatchObject({
      name: "New name", highlightProfileId: "junos", origin: { templated: { highlightProfileId: "junos" } }
    });
  });
});

describe("formValuesToServer — BMC fields (issue #48 PR-B)", () => {
  const base = { name: "Test", host: "example.com", port: 22, username: "root", authType: "password" };

  it("stores a chosen IPMI auth profile and treats a blank select as no link", () => {
    expect(formValuesToServer({ ...base, ipmiAuthProfileId: "ap-bmc" })!.ipmiAuthProfileId).toBe("ap-bmc");
    // Never an empty-string id: `""` would satisfy a truthiness check somewhere
    // downstream and then resolve to no profile.
    expect(formValuesToServer({ ...base, ipmiAuthProfileId: "" })!.ipmiAuthProfileId).toBeUndefined();
    expect(formValuesToServer(base)!.ipmiAuthProfileId).toBeUndefined();
  });

  it("persists bmcWebProtocol ONLY for http — absent already means https", () => {
    expect(formValuesToServer({ ...base, bmcWebProtocol: "http" })!.bmcWebProtocol).toBe("http");
    // Writing "https" explicitly would put a member on every server record that
    // no build before this one understands, for no change in behaviour.
    expect(formValuesToServer({ ...base, bmcWebProtocol: "https" })!.bmcWebProtocol).toBeUndefined();
    expect(formValuesToServer(base)!.bmcWebProtocol).toBeUndefined();
  });
});

describe("formValuesToServer — primary host", () => {
  it("trims surrounding whitespace from Host on save", () => {
    const saved = formValuesToServer({
      name: "Test",
      host: "  10.0.0.9  ",
      port: 22,
      username: "root",
      authType: "password"
    });

    expect(saved?.host).toBe("10.0.0.9");
  });
});

describe("formValuesToServer — altHost (issue #48)", () => {
  const base = { name: "Test", host: "example.com", port: 22, username: "root", authType: "password" };

  it("stores a trimmed altHost and treats blank/whitespace as none", () => {
    expect(formValuesToServer({ ...base, altHost: "2001:db8::1" })!.altHost).toBe("2001:db8::1");
    expect(formValuesToServer({ ...base, altHost: "  2001:db8::1  " })!.altHost).toBe("2001:db8::1");
    // Blank / all-whitespace must canonicalize to undefined, or it would read as
    // "set" here and as "not set" in the connect-fallback (which trims first).
    expect(formValuesToServer({ ...base, altHost: "" })!.altHost).toBeUndefined();
    expect(formValuesToServer({ ...base, altHost: "   " })!.altHost).toBeUndefined();
    expect(formValuesToServer(base)!.altHost).toBeUndefined();
  });
});

describe("formValuesToServer with proxy", () => {
  it("includes proxy config in server when present", () => {
    const server = formValuesToServer({
      name: "Test",
      host: "example.com",
      port: 22,
      username: "root",
      authType: "password",
      proxyType: "socks5",
      proxySocks5Host: "proxy.local",
      proxySocks5Port: 1080
    });
    expect(server).toBeDefined();
    expect(server!.proxy).toEqual({ type: "socks5", host: "proxy.local", port: 1080 });
  });

  it("omits proxy when proxyType is none", () => {
    const server = formValuesToServer({
      name: "Test",
      host: "example.com",
      port: 22,
      username: "root",
      authType: "password",
      proxyType: "none"
    });
    expect(server).toBeDefined();
    expect(server!.proxy).toBeUndefined();
  });
});

describe("formValuesToServer authProfileId", () => {
  it("includes authProfileId when set", () => {
    const server = formValuesToServer({
      name: "Test",
      host: "example.com",
      port: 22,
      username: "root",
      authType: "password",
      authProfileId: "ap-123"
    });
    expect(server).toBeDefined();
    expect(server!.authProfileId).toBe("ap-123");
  });

  it("omits authProfileId when empty string", () => {
    const server = formValuesToServer({
      name: "Test",
      host: "example.com",
      port: 22,
      username: "root",
      authType: "password",
      authProfileId: ""
    });
    expect(server).toBeDefined();
    expect(server!.authProfileId).toBeUndefined();
  });

  it("omits authProfileId when not provided", () => {
    const server = formValuesToServer({
      name: "Test",
      host: "example.com",
      port: 22,
      username: "root",
      authType: "password"
    });
    expect(server).toBeDefined();
    expect(server!.authProfileId).toBeUndefined();
  });
});

describe("formValuesToServer File Explorer auto-open", () => {
  it("maps enabled File Explorer auto-open from form values", () => {
    const server = formValuesToServer({
      name: "Test",
      host: "example.com",
      port: 22,
      username: "root",
      authType: "password",
      openFileExplorerOnFirstConnect: true
    });

    expect(server).toBeDefined();
    expect(server!.openFileExplorerOnFirstConnect).toBe(true);
  });

  it("omits File Explorer auto-open when unchecked", () => {
    const server = formValuesToServer({
      name: "Test",
      host: "example.com",
      port: 22,
      username: "root",
      authType: "password",
      openFileExplorerOnFirstConnect: false
    });

    expect(server).toBeDefined();
    expect(server!.openFileExplorerOnFirstConnect).toBeUndefined();
  });
});

describe("preserveLinkedServerCredentials", () => {
  const fullProfile: AuthProfile = {
    id: "ap-123",
    name: "Production",
    username: "profile-user",
    authType: "password"
  };

  it("preserves existing local credentials when auth profile is linked", () => {
    const existing = makeServer({
      username: "stored-user",
      authType: "key",
      keyPath: "/stored/key"
    });
    const next = makeServer({
      username: "profile-user",
      authType: "password",
      authProfileId: "ap-123"
    });
    // keyPath is preserved here because THIS profile supplies one — see the
    // key-profile-without-a-key case below for the other half of the rule.
    expect(
      preserveLinkedServerCredentials(existing, next, { ...fullProfile, authType: "key", keyPath: "/profile/key" })
    ).toEqual(
      expect.objectContaining({
        username: "stored-user",
        authType: "key",
        keyPath: "/stored/key",
        authProfileId: "ap-123"
      })
    );
  });

  it("leaves standalone servers unchanged", () => {
    const existing = makeServer({ username: "stored-user", authType: "key", keyPath: "/stored/key" });
    const next = makeServer({ username: "edited-user", authType: "password" });
    expect(preserveLinkedServerCredentials(existing, next, undefined)).toEqual(next);
  });

  // REVIEW FINDING (P2) — kills restoring every credential whenever a link
  // exists. The form unlocks exactly the fields the profile does not supply, so
  // restoring those discards the edit the user was invited to make. Each
  // fixture below is built so the wrong implementation VISIBLY differs: the
  // submitted value never equals the stored one.
  it("keeps an edited username under a profile whose own username is blank (kills restoring username unconditionally: the form unlocks that field because the profile fills nothing there, and the old save handed the stored value straight back)", () => {
    const blank: AuthProfile = { id: "ap-blank", name: "Imported", username: "   ", authType: "password" };
    const existing = makeServer({ username: "stored-user", authType: "password" });
    const next = makeServer({ username: "edited-user", authType: "password", authProfileId: "ap-blank" });

    expect(preserveLinkedServerCredentials(existing, next, blank).username).toBe("edited-user");
  });

  it("keeps an edited key path under a key profile that carries none, while still restoring the username and auth type it does supply (kills restoring keyPath unconditionally)", () => {
    const keyless: AuthProfile = { id: "ap-key", name: "Shared Key", username: "profile-user", authType: "key" };
    const existing = makeServer({ username: "stored-user", authType: "password", keyPath: undefined });
    const next = makeServer({
      username: "profile-user",
      authType: "key",
      keyPath: "/home/me/.ssh/edited",
      authProfileId: "ap-key"
    });

    expect(preserveLinkedServerCredentials(existing, next, keyless)).toEqual(
      expect.objectContaining({
        username: "stored-user",
        authType: "password",
        keyPath: "/home/me/.ssh/edited"
      })
    );
  });

  it("keeps every submitted value when the linked id resolves to no profile (kills restoring on the strength of the id alone: with nothing to mirror from, the form opened those fields unlocked and prefilled from the record, so what comes back is the user's own edit)", () => {
    const existing = makeServer({ username: "stored-user", authType: "password", keyPath: "/stored/key" });
    const next = makeServer({
      username: "edited-user",
      authType: "key",
      keyPath: "/edited/key",
      authProfileId: "ap-deleted"
    });

    expect(preserveLinkedServerCredentials(existing, next, undefined)).toEqual(next);
  });

  // REVIEW FINDING (P1) — the MIRROR IMAGE of the two cases above, and the
  // reason ownership alone cannot decide this. A profile that owns no keyPath
  // may still be the reason the key field is missing from the submission: it
  // owns `authType`, the form renders that type, and the Private Key File
  // control only exists for `key`. "The profile does not own it" and "the user
  // answered for it" are different questions.
  it("keeps the server's own key path when the linked profile HIDES the Private Key File control (kills restoring only the fields the profile owns: a password profile owns no keyPath, so a submission that could not carry one erased the file the server still needs)", () => {
    const existing = makeServer({ username: "stored-user", authType: "key", keyPath: "/stored/key" });
    // What the form submits under a password profile: its auth type, locked;
    // no keyPath at all, because updateVisibility disables what it hides and
    // the submit loop skips every disabled control.
    const next = makeServer({
      username: "profile-user",
      authType: "password",
      keyPath: undefined,
      authProfileId: fullProfile.id
    });

    expect(preserveLinkedServerCredentials(existing, next, fullProfile)).toEqual(
      expect.objectContaining({ username: "stored-user", authType: "key", keyPath: "/stored/key" })
    );
  });

  it("keeps it under an agent profile too (kills fixing only the profile type the report named)", () => {
    const agent: AuthProfile = { id: "ap-agent", name: "Bastion", username: "agent-user", authType: "agent" };
    const existing = makeServer({ authType: "key", keyPath: "/stored/key" });
    const next = makeServer({ authType: "agent", keyPath: undefined, authProfileId: agent.id });

    expect(preserveLinkedServerCredentials(existing, next, agent).keyPath).toBe("/stored/key");
  });

  it("clears a key path the user cleared in a control the form DID show (kills preserving the stored value whenever the profile owns no keyPath: under a key profile that carries none the field is on screen and empty means empty)", () => {
    const keyless: AuthProfile = { id: "ap-key", name: "Shared Key", username: "profile-user", authType: "key" };
    const existing = makeServer({ authType: "key", keyPath: "/stored/key" });
    const next = makeServer({ authType: "key", keyPath: undefined, authProfileId: keyless.id });

    expect(preserveLinkedServerCredentials(existing, next, keyless).keyPath).toBeUndefined();
  });
});

/**
 * REVIEW FINDING (P1) — the server form's copy of the guard the inventory
 * source form has always had (`inventoryAuthProfileRejection`). A form can sit
 * open indefinitely while auth profile add/edit/delete run as ordinary
 * commands, and `preserveLinkedServerCredentials` decides which submitted
 * credentials are user input by reading the LIVE profile — so a profile that
 * moved under an open form makes that decision about a form nobody rendered.
 */
describe("serverAuthProfileRejection", () => {
  const profile = makeAuthProfile({ id: "ap1", authType: "key", keyPath: "/profile/key" });
  const rendered = { id: "ap1", signature: authProfileOwnershipSignature(profile) };

  it("accepts a submission whose profile is exactly what the form rendered", () => {
    expect(serverAuthProfileRejection("ap1", rendered, profile)).toBeUndefined();
  });

  it("accepts a submission carrying no link at all — every field on screen was the user's own", () => {
    expect(serverAuthProfileRejection(undefined, rendered, undefined)).toBeUndefined();
  });

  it("refuses an id that no longer resolves (kills saving a deleted profile's id back onto the server, together with the credentials it had mirrored into fields that have since unlocked)", () => {
    expect(serverAuthProfileRejection("ap1", rendered, undefined)).toContain("no longer exists");
  });

  it("refuses a profile that has since LOST its key file, naming it (kills comparing the id alone: that profile now owns no keyPath, so the path it had mirrored into a locked field would be written onto the server as the server's own)", () => {
    const stripped = makeAuthProfile({ id: "ap1", authType: "key", keyPath: undefined });
    expect(serverAuthProfileRejection("ap1", rendered, stripped)).toContain(stripped.name);
  });

  it("refuses a profile that has since GAINED one (kills checking only the direction that overwrites: this one silently discards the key path the user typed into a field the form had unlocked)", () => {
    const keyless = makeAuthProfile({ id: "ap1", authType: "key", keyPath: undefined });
    const renderedKeyless = { id: "ap1", signature: authProfileOwnershipSignature(keyless) };
    expect(serverAuthProfileRejection("ap1", renderedKeyless, profile)).toContain(profile.name);
  });

  it("refuses a submission naming a profile this form never showed credentials for — a Save clicked before the mirror answered", () => {
    expect(serverAuthProfileRejection("ap1", { id: "ap-other", signature: "x" }, profile)).toContain(profile.name);
    expect(serverAuthProfileRejection("ap1", undefined, profile)).toContain(profile.name);
  });

  it("accepts a changed username or key path VALUE (kills rejecting on the whole profile: a linked server stores neither, so nothing this submission writes depends on them, and refusing would fail saves that are correct)", () => {
    const moved = makeAuthProfile({ id: "ap1", username: "someone-else", authType: "key", keyPath: "/rotated/key" });
    expect(serverAuthProfileRejection("ap1", rendered, moved)).toBeUndefined();
  });
});

/**
 * REVIEW FINDING (P2) — the third layer. The mirror payload IS the webview's
 * ownership record (formHtml's `filledKeysFromValues` rebuilds
 * `profileFilledKeys` from it), so a payload carrying a key the profile does
 * not supply is what locks a field the save then refuses to keep. It must
 * carry exactly `authProfileOwnedCredentials`.
 */
describe("authProfileCredentialMirror", () => {
  it("sends every key a profile supplies", () => {
    const profile: AuthProfile = { id: "ap", name: "Key", username: "root", authType: "key", keyPath: "/keys/id" };
    expect(authProfileCredentialMirror(profile)).toEqual({
      username: "root",
      authType: "key",
      keyPath: "/keys/id"
    });
  });

  it("omits a whitespace-only username (kills sending profile.username unfiltered, which overwrites the username the user typed with whitespace and then locks the field holding it)", () => {
    const profile: AuthProfile = { id: "ap", name: "Imported", username: "   ", authType: "password" };
    expect(authProfileCredentialMirror(profile)).toEqual({ authType: "password" });
  });

  it("omits keyPath for a key profile that carries none (kills sending an empty string, which locks the control the user needs to supply one)", () => {
    const profile: AuthProfile = { id: "ap", name: "Shared Key", username: "root", authType: "key", keyPath: "  " };
    expect(authProfileCredentialMirror(profile)).toEqual({ username: "root", authType: "key" });
  });

  it("answers `undefined` — WebviewFormPanel's 'no answer' — for an id that resolves to nothing", () => {
    expect(authProfileCredentialMirror(undefined)).toBeUndefined();
  });

  it("is what the server edit form actually posts back (kills a form left wired to its own inline payload)", async () => {
    vi.clearAllMocks();
    registeredCommands.clear();
    mockWebviewFormPanelOpen.mockReset();
    mockWebviewFormPanelOpen.mockReturnValue({ dispose: vi.fn(), onDidDispose: vi.fn() });
    const blank: AuthProfile = { id: "ap-blank", name: "Imported", username: "   ", authType: "password" };
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], authProfiles: [blank] });

    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.edit")!("srv-1");
    const options = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as {
      onAutofill: (key: string, value: string) => Promise<Record<string, string> | undefined>;
    };

    expect(await options.onAutofill("authProfileId", "ap-blank")).toEqual({ authType: "password" });
    expect(await options.onAutofill("authProfileId", "no-such-profile")).toBeUndefined();
  });
});

/**
 * The webview posts the form's WHOLE current value snapshot with every
 * `autofill` message (`FormMessage`'s optional `values`, forwarded as the third
 * argument by `WebviewFormPanel`). The server edit form has password inputs on
 * it — the SOCKS5 and HTTP proxy passwords — so that snapshot carries whatever
 * is typed into them, saved or not.
 *
 * That is safe only because this form's handler answers from the chosen auth
 * profile id and never looks at the snapshot, and nothing in the type system
 * says so: the parameter is optional, so a future handler can start reading it
 * with no compile error. This pins the arity that makes the claim true. Change
 * the handler to `async (_key, value, values) => …` and the first expectation
 * goes red; have it echo anything out of the snapshot and the last one does.
 *
 * The arity check does not catch a handler reaching for `arguments` or a rest
 * parameter. That is deliberate — those are conspicuous in review in a way an
 * innocuous-looking third parameter is not.
 */
describe("server edit form autofill — the values snapshot is never read (password-bearing form)", () => {
  it("takes only (key, value), and answers identically with or without a snapshot carrying typed passwords", async () => {
    vi.clearAllMocks();
    registeredCommands.clear();
    mockWebviewFormPanelOpen.mockReset();
    mockWebviewFormPanelOpen.mockReturnValue({ dispose: vi.fn(), onDidDispose: vi.fn() });
    const profile: AuthProfile = { id: "ap-1", name: "Prod", username: "root", authType: "password" };
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], authProfiles: [profile] });

    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.edit")!("srv-1");
    const options = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as {
      onAutofill: (...args: unknown[]) => Promise<Record<string, string> | undefined>;
    };

    expect(
      options.onAutofill.length,
      "the server edit form's onAutofill declared a third parameter — see the values safety note in formTypes.ts"
    ).toBe(2);

    const typedSecrets = {
      proxySocks5Password: "leak-sentinel-socks5",
      proxyHttpPassword: "leak-sentinel-http",
      username: "typed-by-hand"
    };
    const withSnapshot = await options.onAutofill("authProfileId", "ap-1", typedSecrets);
    const withoutSnapshot = await options.onAutofill("authProfileId", "ap-1");

    expect(withSnapshot).toEqual({ username: "root", authType: "password" });
    expect(withSnapshot).toEqual(withoutSnapshot);
    expect(JSON.stringify(withSnapshot)).not.toContain("leak-sentinel");
  });
});

describe("formValuesToServer group normalization", () => {
  it("normalizes valid group values", () => {
    const server = formValuesToServer({
      name: "Test",
      host: "example.com",
      port: 22,
      username: "root",
      authType: "password",
      group: "  Prod / US-East  "
    });
    expect(server).toBeDefined();
    expect(server!.group).toBe("Prod/US-East");
  });

  it("rejects invalid non-empty group values", () => {
    const server = formValuesToServer({
      name: "Test",
      host: "example.com",
      port: 22,
      username: "root",
      authType: "password",
      group: "/"
    });
    expect(server).toBeUndefined();
  });
});

const NEW_ENDPOINT_KEY = proxyPasswordSecretKey("srv-1", { type: "socks5", host: "new-proxy.example.com", port: 1080, username: "proxyuser" });
const LOCK_TEST_PRIOR_PROXY = { type: "socks5" as const, host: "old-proxy.example.com", port: 1080, username: "proxyuser" };

describe("syncProxyPasswordSecret", () => {
  // Stored per endpoint (type + host + port + user name); see proxyPasswordKeys.ts.
  const socksKey = proxyPasswordSecretKey("srv-1", { type: "socks5", host: "proxy.example.com", port: 1080, username: "user1" });
  const httpKey = proxyPasswordSecretKey("srv-1", { type: "http", host: "proxy.example.com", port: 3128, username: "user1" });

  it("stores SOCKS5 proxy password under that endpoint's key when username is set and password provided", async () => {
    const { ctx, secretStore } = setupHarness({ profiles: [], activeTunnels: [] });
    await syncProxyPasswordSecret(ctx, "srv-1", {
      proxyType: "socks5",
      proxySocks5Host: "proxy.example.com",
      proxySocks5Port: 1080,
      proxySocks5Username: "user1",
      proxySocks5Password: "secret-socks5"
    });
    expect(secretStore).toHaveBeenCalledWith(socksKey, "secret-socks5");
    // Never the legacy per-server key.
    expect(secretStore).not.toHaveBeenCalledWith(legacyProxyPasswordSecretKey("srv-1"), expect.anything());
  });

  it("stores HTTP proxy password under that endpoint's key when username is set and password provided", async () => {
    const { ctx, secretStore } = setupHarness({ profiles: [], activeTunnels: [] });
    await syncProxyPasswordSecret(ctx, "srv-1", {
      proxyType: "http",
      proxyHttpHost: "proxy.example.com",
      proxyHttpPort: 3128,
      proxyHttpUsername: "user1",
      proxyHttpPassword: "secret-http"
    });
    expect(secretStore).toHaveBeenCalledWith(httpKey, "secret-http");
  });

  it("a new endpoint's password never lands under the old endpoint's key", async () => {
    const { ctx, secretStore } = setupHarness({ profiles: [], activeTunnels: [] });
    await syncProxyPasswordSecret(ctx, "srv-1", {
      proxyType: "socks5", proxySocks5Host: "other-proxy.example.com", proxySocks5Port: 1080,
      proxySocks5Username: "user1", proxySocks5Password: "pw-b"
    });
    expect(secretStore).toHaveBeenCalledTimes(1);
    expect(secretStore).not.toHaveBeenCalledWith(socksKey, expect.anything());
  });

  it("deletes that endpoint's proxy password when its username is removed", async () => {
    const { ctx, secretDelete } = setupHarness({ profiles: [], activeTunnels: [] });
    await syncProxyPasswordSecret(ctx, "srv-1", {
      proxyType: "socks5",
      proxySocks5Host: "proxy.example.com",
      proxySocks5Port: 1080,
      proxySocks5Username: "",
      proxySocks5Password: ""
    });
    expect(secretDelete).toHaveBeenCalledWith(
      proxyPasswordSecretKey("srv-1", { type: "socks5", host: "proxy.example.com", port: 1080 })
    );
  });

  it("touches nothing when the proxy is disabled: the endpoint the server left is cleaned up after persistence", async () => {
    const { ctx, secretDelete, secretStore } = setupHarness({ profiles: [], activeTunnels: [] });
    await syncProxyPasswordSecret(ctx, "srv-1", { proxyType: "none" });
    expect(secretDelete).not.toHaveBeenCalled();
    expect(secretStore).not.toHaveBeenCalled();
  });

  it("keeps existing secret when password field is blank", async () => {
    const { ctx, secretDelete, secretStore } = setupHarness({ profiles: [], activeTunnels: [] });
    await syncProxyPasswordSecret(ctx, "srv-1", {
      proxyType: "http",
      proxyHttpUsername: "user1",
      proxyHttpPassword: ""
    });
    expect(secretStore).not.toHaveBeenCalled();
    expect(secretDelete).not.toHaveBeenCalled();
  });
});

describe("deploy key command", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registeredCommands.clear();
    (vscode.window as any).activeTerminal = undefined;
    vi.mocked(findLocalKeyPairs).mockReset();
    vi.mocked(generateKeyPair).mockReset();
    vi.mocked(deployPublicKeyToRemote).mockReset();
    vi.mocked(readFile).mockReset();
    vi.mocked(vscode.window.showQuickPick as any).mockReset();
    vi.mocked(vscode.window.showInformationMessage as any).mockReset();
    vi.mocked(vscode.window.showInputBox as any).mockReset();
    vi.mocked(defaultSshDir).mockReturnValue("/home/user/.ssh");
    vi.mocked(findLocalKeyPairs).mockResolvedValue([]);
    vi.mocked(generateKeyPair).mockResolvedValue({
      publicKeyPath: "/home/user/.ssh/id_ed25519.pub",
      privateKeyPath: "/home/user/.ssh/id_ed25519"
    });
    vi.mocked(deployPublicKeyToRemote).mockResolvedValue({ alreadyDeployed: false });
    vi.mocked(vscode.window.withProgress as any).mockImplementation(async (_options: unknown, task: () => Promise<unknown>) => task());
  });

  it.each(["external", "missing"])("refuses %s credentials before key filesystem and SSH side effects", async (kind) => {
    const profile: AuthProfile = { id: "ap", name: "Program", authType: "external", external: { version: 1, method: "password" } };
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers: [makeServer({ authProfileId: "ap", username: "dormant" })], authProfiles: kind === "external" ? [profile] : [] });
    const connect = vi.fn(); (ctx.sshFactory as any).connect = connect;
    registerServerCommands(ctx); await registeredCommands.get("nexus.server.deployKey")!("srv-1");
    expect(findLocalKeyPairs).not.toHaveBeenCalled(); expect(readFile).not.toHaveBeenCalled(); expect(generateKeyPair).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled(); expect(deployPublicKeyToRemote).not.toHaveBeenCalled(); expect(addOrUpdateServer).not.toHaveBeenCalled();
  });

  it.each(["existing", "generate"])("rechecks the source after the key picker before %s key side effects", async (selection) => {
    const profile = makeAuthProfile({ id: "ap", authType: "password", username: "stored" });
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers: [makeServer({ authProfileId: "ap" })], authProfiles: [profile] });
    const connect = vi.fn(); (ctx.sshFactory as any).connect = connect;
    const keyPair = { name: "id_ed25519", publicKeyPath: "/keys/id.pub", privateKeyPath: "/keys/id" };
    vi.mocked(findLocalKeyPairs).mockResolvedValue([keyPair]);
    vi.mocked(vscode.window.showQuickPick as any).mockImplementationOnce(async () => {
      await ctx.core.addOrUpdateAuthProfile({ id: "ap", name: "Program", authType: "external", external: { version: 1, method: "password" } });
      return selection === "generate" ? { generate: true } : { keyPair };
    });
    registerServerCommands(ctx); await registeredCommands.get("nexus.server.deployKey")!("srv-1");
    expect(readFile).not.toHaveBeenCalled(); expect(generateKeyPair).not.toHaveBeenCalled(); expect(connect).not.toHaveBeenCalled();
    expect(addOrUpdateServer).not.toHaveBeenCalled(); expect(deployPublicKeyToRemote).not.toHaveBeenCalled();
  });

  it("rechecks after conversion confirmation before creating a key auth profile", async () => {
    const profile = makeAuthProfile({ id: "ap", authType: "password", username: "stored" });
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers: [makeServer({ authProfileId: "ap" })], authProfiles: [profile] });
    (ctx.sshFactory as any).connect = vi.fn(async () => ({ dispose: vi.fn() }));
    vi.mocked(vscode.window.showQuickPick as any).mockResolvedValueOnce({ keyPair: { name: "key", publicKeyPath: "/keys/id.pub", privateKeyPath: "/keys/id" } });
    vi.mocked(readFile).mockResolvedValue("ssh-ed25519 AAAA");
    vi.mocked(vscode.window.showInformationMessage as any).mockImplementationOnce(async () => {
      await ctx.core.addOrUpdateAuthProfile({ id: "ap", name: "Program", authType: "external", external: { version: 1, method: "password" } });
      return "Use key auth profile";
    });
    const before = ctx.core.getSnapshot().authProfiles.length;
    registerServerCommands(ctx); await registeredCommands.get("nexus.server.deployKey")!("srv-1");
    expect(addOrUpdateServer).not.toHaveBeenCalled(); expect(ctx.core.getSnapshot().authProfiles).toHaveLength(before);
    expect(vscode.window.showInputBox).not.toHaveBeenCalled();
  });

  it.each(["external", "deleted", "username", "keyPath"])("refuses a destination key profile changed to %s while its picker is open", async (change) => {
    const destination = makeAuthProfile({ id: "destination", authType: "key", username: "stored-user", keyPath: "/keys/id" });
    let liveDestination: AuthProfile | undefined = destination;
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers: [makeServer({ username: "stored-user" })], authProfiles: [destination] });
    vi.mocked(ctx.core.getAuthProfile).mockImplementation((id) => id === destination.id ? liveDestination : undefined);
    (ctx.sshFactory as any).connect = vi.fn(async () => ({ dispose: vi.fn() }));
    vi.mocked(readFile).mockResolvedValue("ssh-ed25519 AAAA");
    vi.mocked(vscode.window.showInformationMessage as any).mockResolvedValueOnce("Use key auth profile");
    vi.mocked(vscode.window.showQuickPick as any)
      .mockResolvedValueOnce({ keyPair: { name: "id", publicKeyPath: "/keys/id.pub", privateKeyPath: "/keys/id" } })
      .mockImplementationOnce(async () => {
        liveDestination = change === "deleted" ? undefined : change === "external"
          ? { id: destination.id, name: "Program", authType: "external", external: { version: 1, method: "password" } }
          : { ...destination, ...(change === "username" ? { username: "other-account" } : { keyPath: "/other/key" }) };
        return { profile: destination };
      });
    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.deployKey")!("srv-1");
    expect(addOrUpdateServer).not.toHaveBeenCalled();
    expect(ctx.core.addOrUpdateAuthProfile).not.toHaveBeenCalled();
    expect(ctx.core.getServer("srv-1")?.authProfileId).toBeUndefined();
    expect(mockShowWarningMessage).toHaveBeenCalledWith(expect.stringContaining("selected key auth profile changed"));
  });

  it("deploys selected key and converts a linked password-profile server to standalone key auth", async () => {
    const passwordProfile = makeAuthProfile({ id: "ap-pass", username: "profile-user", authType: "password" });
    const { ctx, addOrUpdateServer, secretDelete } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ username: "stored-user", authProfileId: "ap-pass" })],
      authProfiles: [passwordProfile]
    });
    const connection = { dispose: vi.fn() };
    (ctx.sshFactory as any).connect = vi.fn(async () => connection);

    vi.mocked(findLocalKeyPairs).mockResolvedValue([
      {
        name: "id_ed25519",
        publicKeyPath: "/home/user/.ssh/id_ed25519.pub",
        privateKeyPath: "/home/user/.ssh/id_ed25519"
      }
    ]);
    vi.mocked(vscode.window.showQuickPick as any).mockResolvedValueOnce({
      label: "id_ed25519",
      keyPair: {
        name: "id_ed25519",
        publicKeyPath: "/home/user/.ssh/id_ed25519.pub",
        privateKeyPath: "/home/user/.ssh/id_ed25519"
      }
    });
    vi.mocked(readFile).mockResolvedValueOnce("ssh-ed25519 AAAA user@example");
    vi.mocked(deployPublicKeyToRemote).mockResolvedValueOnce({ alreadyDeployed: false });
    vi.mocked(vscode.window.showInformationMessage as any).mockResolvedValueOnce("Use standalone key");

    registerServerCommands(ctx);
    const deployCmd = registeredCommands.get("nexus.server.deployKey");
    expect(deployCmd).toBeDefined();

    await deployCmd!("srv-1");

    expect((ctx.sshFactory as any).connect).toHaveBeenCalledWith(expect.objectContaining({ id: "srv-1" }));
    expect(deployPublicKeyToRemote).toHaveBeenCalledWith(connection, "ssh-ed25519 AAAA user@example");
    expect(addOrUpdateServer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "srv-1",
        username: "profile-user",
        authProfileId: undefined,
        authType: "key",
        keyPath: "/home/user/.ssh/id_ed25519"
      })
    );
    expect(secretDelete).not.toHaveBeenCalledWith(passwordSecretKey("srv-1"));
    expect(connection.dispose).toHaveBeenCalledTimes(1);
  });

  // REVIEW FINDING (P2) — the deploy flow's own reader of a linked profile's
  // username. `profile.username ?? server.username` treated whitespace as a
  // usable value, so the converted record was written with a username
  // validateServerConfig rejects: a server that vanishes at the next load.
  it("converts on the server's own username when the linked profile supplies only whitespace (kills `?? server.username` reading a blank profile username as usable)", async () => {
    const blankProfile = makeAuthProfile({ id: "ap-blank", username: "   ", authType: "password" });
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ username: "stored-user", authProfileId: "ap-blank" })],
      authProfiles: [blankProfile]
    });
    (ctx.sshFactory as any).connect = vi.fn(async () => ({ dispose: vi.fn() }));

    vi.mocked(findLocalKeyPairs).mockResolvedValue([
      { name: "id_ed25519", publicKeyPath: "/home/user/.ssh/id_ed25519.pub", privateKeyPath: "/home/user/.ssh/id_ed25519" }
    ]);
    vi.mocked(vscode.window.showQuickPick as any).mockResolvedValueOnce({
      label: "id_ed25519",
      keyPair: { name: "id_ed25519", publicKeyPath: "/home/user/.ssh/id_ed25519.pub", privateKeyPath: "/home/user/.ssh/id_ed25519" }
    });
    vi.mocked(readFile).mockResolvedValueOnce("ssh-ed25519 AAAA user@example");
    vi.mocked(deployPublicKeyToRemote).mockResolvedValueOnce({ alreadyDeployed: false });
    vi.mocked(vscode.window.showInformationMessage as any).mockResolvedValueOnce("Use standalone key");

    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.deployKey")!("srv-1");

    expect(addOrUpdateServer).toHaveBeenCalledWith(
      expect.objectContaining({ id: "srv-1", username: "stored-user", authType: "key" })
    );
  });

  it("offers to remove a stale server password secret after converting a profile-linked password server", async () => {
    const passwordProfile = makeAuthProfile({ id: "ap-pass", username: "profile-user", authType: "password" });
    const { ctx, addOrUpdateServer, secretDelete } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ username: "stored-user", authProfileId: "ap-pass" })],
      authProfiles: [passwordProfile],
      initialSecrets: { [passwordSecretKey("srv-1")]: "stale-server-secret" }
    });
    const connection = { dispose: vi.fn() };
    (ctx.sshFactory as any).connect = vi.fn(async () => connection);

    vi.mocked(findLocalKeyPairs).mockResolvedValue([
      {
        name: "id_ed25519",
        publicKeyPath: "/home/user/.ssh/id_ed25519.pub",
        privateKeyPath: "/home/user/.ssh/id_ed25519"
      }
    ]);
    vi.mocked(vscode.window.showQuickPick as any).mockResolvedValueOnce({
      label: "id_ed25519",
      keyPair: {
        name: "id_ed25519",
        publicKeyPath: "/home/user/.ssh/id_ed25519.pub",
        privateKeyPath: "/home/user/.ssh/id_ed25519"
      }
    });
    vi.mocked(readFile).mockResolvedValueOnce("ssh-ed25519 AAAA user@example");
    vi.mocked(deployPublicKeyToRemote).mockResolvedValueOnce({ alreadyDeployed: false });
    vi.mocked(vscode.window.showInformationMessage as any)
      .mockResolvedValueOnce("Use standalone key")
      .mockResolvedValueOnce("Remove stored password");

    registerServerCommands(ctx);
    const deployCmd = registeredCommands.get("nexus.server.deployKey");
    expect(deployCmd).toBeDefined();

    await deployCmd!("srv-1");

    expect(addOrUpdateServer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "srv-1",
        username: "profile-user",
        authProfileId: undefined,
        authType: "key",
        keyPath: "/home/user/.ssh/id_ed25519"
      })
    );
    expect(secretDelete).toHaveBeenCalledWith(passwordSecretKey("srv-1"));
  });

  it("links the server to a selected matching key auth profile", async () => {
    const passwordProfile = makeAuthProfile({ id: "ap-pass", username: "profile-user", authType: "password" });
    const keyProfile = makeAuthProfile({
      id: "ap-key",
      name: "Shared Deploy Key",
      username: "profile-user",
      authType: "key",
      keyPath: "/home/user/.ssh/id_ed25519"
    });
    const { ctx, addOrUpdateServer, secretDelete } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ username: "stored-user", authProfileId: "ap-pass" })],
      authProfiles: [passwordProfile, keyProfile]
    });
    const connection = { dispose: vi.fn() };
    (ctx.sshFactory as any).connect = vi.fn(async () => connection);

    vi.mocked(findLocalKeyPairs).mockResolvedValue([
      {
        name: "id_ed25519",
        publicKeyPath: "/home/user/.ssh/id_ed25519.pub",
        privateKeyPath: "/home/user/.ssh/id_ed25519"
      }
    ]);
    vi.mocked(vscode.window.showQuickPick as any)
      .mockResolvedValueOnce({
        label: "id_ed25519",
        keyPair: {
          name: "id_ed25519",
          publicKeyPath: "/home/user/.ssh/id_ed25519.pub",
          privateKeyPath: "/home/user/.ssh/id_ed25519"
        }
      })
      .mockResolvedValueOnce({ label: "Shared Deploy Key — key — profile-user — id_ed25519", profile: keyProfile });
    vi.mocked(readFile).mockResolvedValueOnce("ssh-ed25519 AAAA user@example");
    vi.mocked(deployPublicKeyToRemote).mockResolvedValueOnce({ alreadyDeployed: false });
    vi.mocked(vscode.window.showInformationMessage as any).mockResolvedValueOnce("Use key auth profile");

    registerServerCommands(ctx);
    const deployCmd = registeredCommands.get("nexus.server.deployKey");
    expect(deployCmd).toBeDefined();

    await deployCmd!("srv-1");

    expect(addOrUpdateServer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "srv-1",
        username: "profile-user",
        authProfileId: "ap-key",
        authType: "key",
        keyPath: "/home/user/.ssh/id_ed25519"
      })
    );
    expect(secretDelete).not.toHaveBeenCalledWith(passwordSecretKey("srv-1"));
  });

  it("matches existing key auth profiles even when the key path uses different slash styles", async () => {
    const passwordProfile = makeAuthProfile({ id: "ap-pass", username: "profile-user", authType: "password" });
    const keyProfile = makeAuthProfile({
      id: "ap-key",
      name: "Shared Deploy Key",
      username: "profile-user",
      authType: "key",
      keyPath: "\\home\\user\\.ssh\\id_ed25519"
    });
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ username: "stored-user", authProfileId: "ap-pass" })],
      authProfiles: [passwordProfile, keyProfile]
    });
    const connection = { dispose: vi.fn() };
    (ctx.sshFactory as any).connect = vi.fn(async () => connection);

    vi.mocked(findLocalKeyPairs).mockResolvedValue([
      {
        name: "id_ed25519",
        publicKeyPath: "/home/user/.ssh/id_ed25519.pub",
        privateKeyPath: "/home/user/.ssh/id_ed25519"
      }
    ]);
    vi.mocked(vscode.window.showQuickPick as any)
      .mockResolvedValueOnce({
        label: "id_ed25519",
        keyPair: {
          name: "id_ed25519",
          publicKeyPath: "/home/user/.ssh/id_ed25519.pub",
          privateKeyPath: "/home/user/.ssh/id_ed25519"
        }
      })
      .mockResolvedValueOnce({ label: "Shared Deploy Key — key — profile-user — id_ed25519", profile: keyProfile });
    vi.mocked(readFile).mockResolvedValueOnce("ssh-ed25519 AAAA user@example");
    vi.mocked(deployPublicKeyToRemote).mockResolvedValueOnce({ alreadyDeployed: false });
    vi.mocked(vscode.window.showInformationMessage as any).mockResolvedValueOnce("Use key auth profile");

    registerServerCommands(ctx);
    const deployCmd = registeredCommands.get("nexus.server.deployKey");
    expect(deployCmd).toBeDefined();

    await deployCmd!("srv-1");

    expect(addOrUpdateServer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "srv-1",
        authProfileId: "ap-key",
        authType: "key",
        keyPath: "/home/user/.ssh/id_ed25519"
      })
    );
  });

  // REVIEW FINDING (P3) — the candidate side of the same ownership rule
  // `resolveEffectiveUsername` uses. A raw `profile.username === username`
  // compared an untrimmed stored value against a trimmed derived one, so the
  // existing profile for this account and this key was not offered and the flow
  // asked the user to name a duplicate that connects identically (the connect
  // path trims too). `showInputBox` is mocked with a name here on purpose: it
  // lets the broken path complete, so the duplicate it creates is what fails the
  // assertions rather than an aborted command.
  it("offers an existing key profile whose stored username is padded, instead of prompting for a duplicate (kills comparing candidate usernames raw)", async () => {
    const keyProfile = makeAuthProfile({
      id: "ap-key",
      name: "Shared Deploy Key",
      username: "deploy-user ",
      authType: "key",
      keyPath: "/home/user/.ssh/id_ed25519"
    });
    const { ctx, addOrUpdateServer, addOrUpdateAuthProfile } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ username: "deploy-user", authType: "password" })],
      authProfiles: [keyProfile]
    });
    (ctx.sshFactory as any).connect = vi.fn(async () => ({ dispose: vi.fn() }));

    vi.mocked(findLocalKeyPairs).mockResolvedValue([
      { name: "id_ed25519", publicKeyPath: "/home/user/.ssh/id_ed25519.pub", privateKeyPath: "/home/user/.ssh/id_ed25519" }
    ]);
    vi.mocked(vscode.window.showQuickPick as any)
      .mockResolvedValueOnce({
        label: "id_ed25519",
        keyPair: { name: "id_ed25519", publicKeyPath: "/home/user/.ssh/id_ed25519.pub", privateKeyPath: "/home/user/.ssh/id_ed25519" }
      })
      .mockResolvedValueOnce({ label: "Shared Deploy Key — key — deploy-user  — id_ed25519", profile: keyProfile });
    // Only the broken path reaches this: the name prompt for a NEW profile.
    vi.mocked(vscode.window.showInputBox as any).mockResolvedValueOnce("Duplicate Profile");
    vi.mocked(readFile).mockResolvedValueOnce("ssh-ed25519 AAAA user@example");
    vi.mocked(deployPublicKeyToRemote).mockResolvedValueOnce({ alreadyDeployed: false });
    vi.mocked(vscode.window.showInformationMessage as any).mockResolvedValueOnce("Use key auth profile");

    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.deployKey")!("srv-1");

    // The existing profile was offered and reused — no second profile for the same
    // account and the same key, and no name prompt for one.
    expect(addOrUpdateAuthProfile).not.toHaveBeenCalled();
    expect(vscode.window.showInputBox).not.toHaveBeenCalled();
    expect(addOrUpdateServer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "srv-1",
        username: "deploy-user",
        authProfileId: "ap-key",
        authType: "key",
        keyPath: "/home/user/.ssh/id_ed25519"
      })
    );
  });

  // The half of the ownership rule that deliberately does NOT carry over:
  // `resolveEffectiveUsername`'s `?? server.username` fallback. There the server
  // is the other half of an already-chosen pairing; here there is no such half,
  // and a profile that owns no username supplies none. The wrong implementation
  // this kills is `owned.username ?? username`, which matches every account and
  // would offer this known-broken record as the reusable profile for the key.
  it("does not offer a key profile whose stored username is whitespace-only (kills falling back to the target username on the candidate side)", async () => {
    const blankProfile = makeAuthProfile({
      id: "ap-blank",
      name: "Blank Username Key",
      username: "   ",
      authType: "key",
      keyPath: "/home/user/.ssh/id_ed25519"
    });
    const { ctx, addOrUpdateServer, addOrUpdateAuthProfile } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ username: "deploy-user", authType: "password" })],
      authProfiles: [blankProfile]
    });
    (ctx.sshFactory as any).connect = vi.fn(async () => ({ dispose: vi.fn() }));

    vi.mocked(findLocalKeyPairs).mockResolvedValue([
      { name: "id_ed25519", publicKeyPath: "/home/user/.ssh/id_ed25519.pub", privateKeyPath: "/home/user/.ssh/id_ed25519" }
    ]);
    vi.mocked(vscode.window.showQuickPick as any)
      .mockResolvedValueOnce({
        label: "id_ed25519",
        keyPair: { name: "id_ed25519", publicKeyPath: "/home/user/.ssh/id_ed25519.pub", privateKeyPath: "/home/user/.ssh/id_ed25519" }
      })
      // Only a matching implementation reaches this — and would link the blank profile.
      .mockResolvedValueOnce({ label: "Blank Username Key —    — id_ed25519", profile: blankProfile });
    vi.mocked(vscode.window.showInputBox as any).mockResolvedValueOnce("New Deploy Key Profile");
    vi.mocked(readFile).mockResolvedValueOnce("ssh-ed25519 AAAA user@example");
    vi.mocked(deployPublicKeyToRemote).mockResolvedValueOnce({ alreadyDeployed: false });
    vi.mocked(vscode.window.showInformationMessage as any).mockResolvedValueOnce("Use key auth profile");

    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.deployKey")!("srv-1");

    expect(addOrUpdateAuthProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "New Deploy Key Profile",
        username: "deploy-user",
        authType: "key",
        keyPath: "/home/user/.ssh/id_ed25519"
      })
    );
    const createdProfile = addOrUpdateAuthProfile.mock.calls[0][0];
    expect(createdProfile.id).not.toBe("ap-blank");
    expect(addOrUpdateServer).toHaveBeenCalledWith(
      expect.objectContaining({ id: "srv-1", username: "deploy-user", authProfileId: createdProfile.id })
    );
  });

  it("creates a new key auth profile, links it, and offers to remove stored standalone password", async () => {
    const { ctx, addOrUpdateServer, addOrUpdateAuthProfile, secretDelete } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ username: "deploy-user", authType: "password" })],
      initialSecrets: { [passwordSecretKey("srv-1")]: "stored-password" }
    });
    const connection = { dispose: vi.fn() };
    (ctx.sshFactory as any).connect = vi.fn(async () => connection);

    vi.mocked(findLocalKeyPairs).mockResolvedValue([
      {
        name: "id_ed25519",
        publicKeyPath: "/home/user/.ssh/id_ed25519.pub",
        privateKeyPath: "/home/user/.ssh/id_ed25519"
      }
    ]);
    vi.mocked(vscode.window.showQuickPick as any).mockResolvedValueOnce({
      label: "id_ed25519",
      keyPair: {
        name: "id_ed25519",
        publicKeyPath: "/home/user/.ssh/id_ed25519.pub",
        privateKeyPath: "/home/user/.ssh/id_ed25519"
      }
    });
    vi.mocked(vscode.window.showInputBox as any).mockImplementationOnce(async (options: any) => {
      expect(options.value).toBe("deploy-user — id_ed25519");
      return "Deploy Key Profile";
    });
    vi.mocked(readFile).mockResolvedValueOnce("ssh-ed25519 AAAA user@example");
    vi.mocked(deployPublicKeyToRemote).mockResolvedValueOnce({ alreadyDeployed: false });
    vi.mocked(vscode.window.showInformationMessage as any)
      .mockResolvedValueOnce("Use key auth profile")
      .mockResolvedValueOnce("Remove stored password");

    registerServerCommands(ctx);
    const deployCmd = registeredCommands.get("nexus.server.deployKey");
    expect(deployCmd).toBeDefined();

    await deployCmd!("srv-1");

    expect(addOrUpdateAuthProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Deploy Key Profile",
        username: "deploy-user",
        authType: "key",
        keyPath: "/home/user/.ssh/id_ed25519"
      })
    );
    const createdProfile = addOrUpdateAuthProfile.mock.calls[0][0];
    expect(addOrUpdateServer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "srv-1",
        username: "deploy-user",
        authProfileId: createdProfile.id,
        authType: "key",
        keyPath: "/home/user/.ssh/id_ed25519"
      })
    );
    expect(secretDelete).toHaveBeenCalledWith(passwordSecretKey("srv-1"));
  });

  it("still offers conversion choices when the public key is already deployed", async () => {
    const keyProfile = makeAuthProfile({
      id: "ap-key",
      name: "Existing Key",
      username: "deploy-user",
      authType: "key",
      keyPath: "/home/user/.ssh/id_ed25519"
    });
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ username: "deploy-user", authType: "password" })],
      authProfiles: [keyProfile]
    });
    const connection = { dispose: vi.fn() };
    (ctx.sshFactory as any).connect = vi.fn(async () => connection);

    vi.mocked(findLocalKeyPairs).mockResolvedValue([
      {
        name: "id_ed25519",
        publicKeyPath: "/home/user/.ssh/id_ed25519.pub",
        privateKeyPath: "/home/user/.ssh/id_ed25519"
      }
    ]);
    vi.mocked(vscode.window.showQuickPick as any)
      .mockResolvedValueOnce({
        label: "id_ed25519",
        keyPair: {
          name: "id_ed25519",
          publicKeyPath: "/home/user/.ssh/id_ed25519.pub",
          privateKeyPath: "/home/user/.ssh/id_ed25519"
        }
      })
      .mockResolvedValueOnce({ label: "Existing Key — key — deploy-user — id_ed25519", profile: keyProfile });
    vi.mocked(readFile).mockResolvedValueOnce("ssh-ed25519 AAAA user@example");
    vi.mocked(deployPublicKeyToRemote).mockResolvedValueOnce({ alreadyDeployed: true });
    vi.mocked(vscode.window.showInformationMessage as any)
      .mockResolvedValueOnce("Use key auth profile")
      .mockResolvedValueOnce(undefined);

    registerServerCommands(ctx);
    const deployCmd = registeredCommands.get("nexus.server.deployKey");
    expect(deployCmd).toBeDefined();

    await deployCmd!("srv-1");

    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      "Public key is already deployed on Server 1. Choose how to use it for future connections.",
      "Use standalone key",
      "Use key auth profile"
    );
    expect(addOrUpdateServer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "srv-1",
        authProfileId: "ap-key",
        authType: "key",
        keyPath: "/home/user/.ssh/id_ed25519"
      })
    );
  });

  it("validates generated key name and uses generated private key path", async () => {
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [] });
    const connection = { dispose: vi.fn() };
    (ctx.sshFactory as any).connect = vi.fn(async () => connection);

    vi.mocked(findLocalKeyPairs).mockResolvedValue([]);
    vi.mocked(vscode.window.showQuickPick as any)
      .mockResolvedValueOnce({ label: "$(add) Generate new ed25519 key", generate: true })
      .mockResolvedValueOnce({ label: "No passphrase", passphrase: "" });
    vi.mocked(vscode.window.showInputBox as any).mockImplementationOnce(async (options: any) => {
      expect(options.validateInput("..")).toContain("cannot");
      expect(options.validateInput("bad/name")).toContain("only contain");
      return "id_custom";
    });
    vi.mocked(generateKeyPair).mockResolvedValueOnce({
      publicKeyPath: "/home/user/.ssh/id_custom.pub",
      privateKeyPath: "/home/user/.ssh/id_custom"
    });
    vi.mocked(readFile)
      .mockResolvedValueOnce("exists")
      .mockResolvedValueOnce("ssh-ed25519 AAAA id_custom");
    vi.mocked(deployPublicKeyToRemote).mockResolvedValueOnce({ alreadyDeployed: false });
    vi.mocked(vscode.window.showInformationMessage as any).mockResolvedValueOnce("Use standalone key");

    registerServerCommands(ctx);
    const deployCmd = registeredCommands.get("nexus.server.deployKey");
    expect(deployCmd).toBeDefined();

    await deployCmd!("srv-1");

    expect(generateKeyPair).toHaveBeenCalledWith({
      sshDir: "/home/user/.ssh",
      name: "id_custom",
      passphrase: ""
    });
    expect(addOrUpdateServer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "srv-1",
        authType: "key",
        keyPath: "/home/user/.ssh/id_custom"
      })
    );
  });
});

describe("SSH terminal tab visual differentiation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registeredCommands.clear();
    (vscode.window as any).activeTerminal = undefined;
    vi.mocked(vscode.window.withProgress as any).mockImplementation(
      async (_options: unknown, task: () => Promise<unknown>) => task()
    );
  });

  it("creates SSH terminal with server icon and cyan color", async () => {
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [] });
    (ctx as any).macroAutoTrigger = { createObserver: vi.fn(() => ({})), bindObserverToSession: vi.fn() };
    (ctx as any).activityIndicators = new Map();
    ctx.core.registerSession = vi.fn();

    registerServerCommands(ctx);
    const connectCmd = registeredCommands.get("nexus.server.connect");
    expect(connectCmd).toBeDefined();

    await connectCmd!("srv-1");

    expect(vscode.window.createTerminal).toHaveBeenCalledWith(
      expect.objectContaining({
        iconPath: expect.objectContaining({ id: "server" }),
        color: expect.objectContaining({ id: "terminal.ansiCyan" })
      })
    );
  });
});

describe("SSH File Explorer auto-open on manual connect", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registeredCommands.clear();
    (vscode.window as any).activeTerminal = undefined;
    vi.mocked(vscode.window.withProgress as any).mockImplementation(
      async (_options: unknown, task: () => Promise<unknown>) => task()
    );
  });

  it("opens the File Explorer once after the first successful normal Connect session", async () => {
    const server = makeServer({ openFileExplorerOnFirstConnect: true });
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    vi.mocked(ctx.fileExplorerProvider.getActiveServerId as any).mockReturnValue("other-server");

    registerServerCommands(ctx);
    const connectCmd = registeredCommands.get("nexus.server.connect");
    expect(connectCmd).toBeDefined();

    await connectCmd!("srv-1");
    const callbacks = latestSshCallbacks();
    callbacks.onSessionOpened("session-1");
    callbacks.onSessionOpened("session-2");
    await flushPromises();

    expect(ctx.sftpService.connect).toHaveBeenCalledTimes(1);
    expect(ctx.sftpService.connect).toHaveBeenCalledWith(server);
    expect(ctx.sftpService.realpath).toHaveBeenCalledWith("srv-1", ".");
    expect(ctx.fileExplorerProvider.setActiveServer).toHaveBeenCalledWith(server, "/home/dev");
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith("nexusFileExplorer.focus");
  });

  it("does not open the File Explorer when the profile is not enabled", async () => {
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [makeServer()] });
    vi.mocked(ctx.fileExplorerProvider.getActiveServerId as any).mockReturnValue("other-server");

    registerServerCommands(ctx);
    const connectCmd = registeredCommands.get("nexus.server.connect");
    await connectCmd!("srv-1");
    latestSshCallbacks().onSessionOpened("session-1");
    await flushPromises();

    expect(ctx.sftpService.connect).not.toHaveBeenCalled();
    expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("nexusFileExplorer.focus");
  });

  it("does not reopen the File Explorer when it already targets the same server", async () => {
    const { ctx } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ openFileExplorerOnFirstConnect: true })]
    });
    vi.mocked(ctx.fileExplorerProvider.getActiveServerId as any).mockReturnValue("srv-1");

    registerServerCommands(ctx);
    const connectCmd = registeredCommands.get("nexus.server.connect");
    await connectCmd!("srv-1");
    latestSshCallbacks().onSessionOpened("session-1");
    await flushPromises();

    expect(ctx.sftpService.connect).not.toHaveBeenCalled();
    expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("nexusFileExplorer.focus");
  });

  it("does not open the File Explorer for Connect and Run Script", async () => {
    const { ctx } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ openFileExplorerOnFirstConnect: true })]
    });
    ctx.scriptRuntimeManager = { runScript: vi.fn(async () => {}) } as any;
    vi.mocked(ctx.fileExplorerProvider.getActiveServerId as any).mockReturnValue("other-server");

    registerServerCommands(ctx);
    const runWithScriptCmd = registeredCommands.get("nexus.server.runWithScript");
    expect(runWithScriptCmd).toBeDefined();

    await runWithScriptCmd!("srv-1");
    latestSshCallbacks().onSessionOpened("script-session-1");
    await flushPromises();

    expect(ctx.sftpService.connect).not.toHaveBeenCalled();
    expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("nexusFileExplorer.focus");
    expect(ctx.scriptRuntimeManager!.runScript).toHaveBeenCalledWith(
      expect.objectContaining({ fsPath: "/workspace/.nexus/scripts/task.js" }),
      "script-session-1",
      expect.objectContaining({ subscription: expect.anything() })
    );
  });

  it("does not open the File Explorer for group Connect", async () => {
    const { ctx } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [
        makeServer({
          id: "srv-1",
          group: "Prod",
          openFileExplorerOnFirstConnect: true
        })
      ]
    });
    vi.mocked(ctx.fileExplorerProvider.getActiveServerId as any).mockReturnValue("other-server");

    registerServerCommands(ctx);
    const groupConnectCmd = registeredCommands.get("nexus.group.connect");
    expect(groupConnectCmd).toBeDefined();

    await groupConnectCmd!(new FolderTreeItem("Prod", "Prod"));
    latestSshCallbacks().onSessionOpened("group-session-1");
    await flushPromises();

    expect(ctx.sftpService.connect).not.toHaveBeenCalled();
    expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("nexusFileExplorer.focus");
  });

  it("connects every selected server when Connect is invoked from the tree", async () => {
    const servers = [makeServer({ id: "one", host: "one.example" }), makeServer({ id: "two", host: "two.example" })];
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers });
    registerServerCommands(ctx);
    const items = servers.map((server) => new ServerTreeItem(server, false));

    await registeredCommands.get("nexus.server.connect")!(items[0], items);
    await flushPromises();

    expect(SshPty).toHaveBeenCalledTimes(2);
  });

  it("refuses a mixed selection rather than connecting only its server", async () => {
    const server = makeServer({ id: "one" });
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    registerServerCommands(ctx);
    const row = new ServerTreeItem(server, false);

    await registeredCommands.get("nexus.server.connect")!(row, [row, new FolderTreeItem("Other", "Other")]);

    expect(SshPty).not.toHaveBeenCalled();
    expect(mockShowWarningMessage).toHaveBeenCalledWith(expect.stringContaining("Select only network device profiles"));
  });

  it("bulk edits an explicitly selected field without changing either identity or untouched settings", async () => {
    const servers = [
      makeServer({ id: "one", name: "First", host: "one.example", port: 22, username: "alice" }),
      makeServer({ id: "two", name: "Second", host: "two.example", port: 23, username: "bob" })
    ];
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));

    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const [formId, definition, handlers] = mockWebviewFormPanelOpen.mock.calls.at(-1) as [string, any, { onSubmit: (v: any) => Promise<void> }];
    expect(formId).toMatch(/^server-bulk-edit-/);
    expect(definition.fields.find((field: any) => field.key === "name").readOnly).toBe(true);
    expect(definition.fields.find((field: any) => field.key === "host").readOnly).toBe(true);
    expect(definition.fields.find((field: any) => field.key === "name").value).toBe("(Multiple values)");
    expect(definition.fields.find((field: any) => field.key === "host").value).toBe("(Multiple values)");
    await handlers.onSubmit({ __bulk_apply_port: true, port: 2222 });

    expect(addOrUpdateServer).toHaveBeenCalledTimes(2);
    expect(addOrUpdateServer.mock.calls.map(([server]) => server)).toEqual([
      { ...servers[0], port: 2222 },
      { ...servers[1], port: 2222 }
    ]);
  });

  it("submits a bulk edit through the rendered form while keeping identity read-only", async () => {
    const servers = [makeServer({ id: "one", name: "First", host: "one.example" }), makeServer({ id: "two", name: "Second", host: "two.example" })];
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const [, definition, handlers] = mockWebviewFormPanelOpen.mock.calls.at(-1)! as [string, any, { onSubmit: (v: any) => Promise<void> }];
    const form = openForm(definition);
    expect(() => form.type("name", "Wrong")).toThrow(/read-only/);
    expect(() => form.type("host", "wrong.example")).toThrow(/read-only/);
    form.toggle("__bulk_apply_port", true);
    form.type("port", "2222");
    await handlers.onSubmit(form.submit());
    expect(addOrUpdateServer.mock.calls.map(([server]) => server)).toEqual(servers.map((server) => ({ ...server, port: 2222 })));
  });

  it("offers every network profile field in the bulk editor", async () => {
    const origin = { sourceId: "src", externalId: "device", syncedAt: 1 };
    const servers = [makeServer({ id: "one", origin }), makeServer({ id: "two", origin: { ...origin, externalId: "other" } })];
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const definition = mockWebviewFormPanelOpen.mock.calls.at(-1)![1] as FormDefinition;
    const singleFields = serverFormDefinition(servers[0], [], true, [], [], true).fields;
    const keys = (fields: FormDefinition["fields"]) => fields.filter((field) => "key" in field).map((field) => (field as { key: string }).key);
    expect(keys(definition.fields)).toEqual(expect.arrayContaining(keys(singleFields)));
  });

  it("does not offer inline auth profile creation in the bulk editor", async () => {
    const servers = [makeServer({ id: "one" }), makeServer({ id: "two" })];
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const definition = mockWebviewFormPanelOpen.mock.calls.at(-1)![1] as FormDefinition;
    for (const key of ["authProfileId", "ipmiAuthProfileId"]) {
      const field = definition.fields.find((entry) => "key" in entry && entry.key === key);
      expect(field?.type).toBe("select");
      if (field?.type !== "select") throw new Error("Missing auth selector");
      expect(field.options.some((option) => option.value.startsWith("__create__"))).toBe(false);
    }
  });

  it("explains that automatic file explorer opening can only be disabled in bulk", async () => {
    const servers = [makeServer({ id: "one" }), makeServer({ id: "two" })];
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const definition = mockWebviewFormPanelOpen.mock.calls.at(-1)![1] as FormDefinition;
    const field = definition.fields.find((entry) => "key" in entry && entry.key === "openFileExplorerOnFirstConnect");
    expect(field && "hint" in field && field.hint).toMatch(/only.*disable.*bulk/i);
  });

  it("does not reuse a bulk editor for a different selection", async () => {
    const servers = [makeServer({ id: "one" }), makeServer({ id: "two" }), makeServer({ id: "three" })];
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], [rows[0], rows[1]]);
    const firstId = mockWebviewFormPanelOpen.mock.calls.at(-1)![0];
    await registeredCommands.get("nexus.server.edit")!(rows[1], [rows[1], rows[2]]);
    expect(mockWebviewFormPanelOpen.mock.calls.at(-1)![0]).not.toBe(firstId);
  });

  it("applies several explicitly selected settings and retains each profile's other values", async () => {
    const servers = [
      makeServer({ id: "one", name: "First", host: "one.example", username: "alice", logSession: false, legacyAlgorithms: false }),
      makeServer({ id: "two", name: "Second", host: "two.example", username: "bob", logSession: true, legacyAlgorithms: false })
    ];
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const [, definition, handlers] = mockWebviewFormPanelOpen.mock.calls.at(-1)! as [string, any, { onSubmit: (v: any) => Promise<void> }];
    expect(definition.fields.find((field: any) => field.key === "legacyAlgorithms").visibleWhen).toEqual({ field: "__bulk_apply_legacyAlgorithms", value: "true" });
    await handlers.onSubmit({ __bulk_apply_logSession: true, logSession: false, __bulk_apply_legacyAlgorithms: true, legacyAlgorithms: true });

    expect(addOrUpdateServer.mock.calls.map(([server]) => server)).toEqual([
      { ...servers[0], logSession: false, legacyAlgorithms: true },
      { ...servers[1], logSession: false, legacyAlgorithms: true }
    ]);
  });

  it("restores every selected profile if saving a bulk edit fails partway through", async () => {
    const servers = [makeServer({ id: "one", name: "First" }), makeServer({ id: "two", name: "Second" })];
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers });
    const persist = addOrUpdateServer.getMockImplementation()!;
    addOrUpdateServer.mockImplementationOnce(persist).mockImplementationOnce(async (server) => {
      await persist(server);
      throw new Error("disk failure");
    });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const handlers = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as { onSubmit: (v: any) => Promise<void> };

    await expect(handlers.onSubmit({ __bulk_apply_port: true, port: 2222 })).rejects.toThrow("disk failure");
    expect(ctx.core.getServer("one")).toEqual(servers[0]);
    expect(ctx.core.getServer("two")).toEqual(servers[1]);
  });

  it("preserves an in-place concurrent edit when rolling back a failed batch", async () => {
    const servers = [makeServer({ id: "one" }), makeServer({ id: "two" })];
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers });
    const persist = addOrUpdateServer.getMockImplementation()!;
    addOrUpdateServer.mockImplementationOnce(async (server) => {
      await persist(server);
      server.group = "Changed concurrently";
    }).mockRejectedValueOnce(new Error("disk failure"));
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const handlers = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as { onSubmit: (v: any) => Promise<void> };
    await expect(handlers.onSubmit({ __bulk_apply_port: true, port: 2222 })).rejects.toThrow("disk failure");
    expect(ctx.core.getServer("one")).toEqual({ ...servers[0], group: "Changed concurrently" });
  });

  it("rejects a stale bulk edit if a selected profile changes while the form is open", async () => {
    const servers = [makeServer({ id: "one", name: "First" }), makeServer({ id: "two", name: "Second" })];
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const handlers = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as { onSubmit: (v: any) => Promise<void> };
    await ctx.core.addOrUpdateServer({ ...servers[1], port: 8022 });
    addOrUpdateServer.mockClear();

    await expect(handlers.onSubmit({ __bulk_apply_port: true, port: 2222 })).rejects.toThrow(/changed/i);
    expect(addOrUpdateServer).not.toHaveBeenCalled();
    expect(ctx.core.getServer("two")?.port).toBe(8022);
  });

  it("does not overwrite a selected profile changed during an earlier bulk write", async () => {
    const servers = [makeServer({ id: "one", name: "First" }), makeServer({ id: "two", name: "Second" })];
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers });
    const persist = addOrUpdateServer.getMockImplementation()!;
    addOrUpdateServer.mockImplementationOnce(async (server) => {
      await persist(server);
      await persist({ ...servers[1], username: "new-user" });
    });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const handlers = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as { onSubmit: (v: any) => Promise<void> };

    await expect(handlers.onSubmit({ __bulk_apply_port: true, port: 2222 })).rejects.toThrow(/changed/i);
    expect(ctx.core.getServer("one")).toEqual(servers[0]);
    expect(ctx.core.getServer("two")).toEqual({ ...servers[1], username: "new-user" });
  });

  it("applies folder and management settings to each selected profile", async () => {
    const servers = [makeServer({ id: "one", name: "First", host: "one.example" }), makeServer({ id: "two", name: "Second", host: "two.example" })];
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const handlers = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as { onSubmit: (v: any) => Promise<void> };
    await handlers.onSubmit({ __bulk_apply_group: true, group: "Lab", __bulk_apply_ipmiHost: true, ipmiHost: "bmc.example", __bulk_apply_bmcWebProtocol: true, bmcWebProtocol: "http" });

    expect(addOrUpdateServer.mock.calls.map(([server]) => server)).toEqual(servers.map((server) => ({ ...server, group: "Lab", ipmiHost: "bmc.example", bmcWebProtocol: "http" })));
  });

  it("can disable highlighting for every selected profile", async () => {
    const origin = { sourceId: "src", externalId: "d", syncedAt: 1, templated: { highlightProfileId: null, logSession: false } };
    const servers = [makeServer({ id: "one", highlightProfileId: null, origin }), makeServer({ id: "two" })];
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const handlers = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as { onSubmit: (v: any) => Promise<void> };
    await handlers.onSubmit({ __bulk_apply_highlightProfileId: true, highlightProfileId: "__none__" });
    expect(addOrUpdateServer.mock.calls.map(([server]) => server)).toEqual([
      { ...servers[0], highlightProfileId: null, origin: { ...origin, templated: { logSession: false } } },
      { ...servers[1], highlightProfileId: null }
    ]);
  });

  it("does not silently assign the exclusive auto-open option to only one selected profile", async () => {
    const servers = [makeServer({ id: "one" }), makeServer({ id: "two" })];
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const handlers = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as { onSubmit: (v: any) => Promise<void> };
    await expect(handlers.onSubmit({ __bulk_apply_openFileExplorerOnFirstConnect: true, openFileExplorerOnFirstConnect: true })).rejects.toThrow(/only one/i);
    expect(addOrUpdateServer).not.toHaveBeenCalled();
  });

  it("changes usernames on selected profiles while preserving their other credentials", async () => {
    const servers = [makeServer({ id: "one", username: "alice" }), makeServer({ id: "two", username: "bob", authType: "key", keyPath: "/tmp/key" })];
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const handlers = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as { onSubmit: (v: any) => Promise<void> };
    await handlers.onSubmit({ __bulk_apply_username: true, username: "operator" });
    expect(addOrUpdateServer.mock.calls.map(([server]) => server)).toEqual(servers.map((server) => ({ ...server, username: "operator" })));
  });

  it("refuses a username edit if any selected profile gets its username from an auth profile", async () => {
    const servers = [makeServer({ id: "one" }), makeServer({ id: "two", authProfileId: "ap1" })];
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers, authProfiles: [makeAuthProfile()] });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const handlers = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as { onSubmit: (v: any) => Promise<void> };
    await expect(handlers.onSubmit({ __bulk_apply_username: true, username: "operator" })).rejects.toThrow(/auth profile/i);
    expect(addOrUpdateServer).not.toHaveBeenCalled();
  });

  it("applies transport and authentication settings without resetting each profile's other values", async () => {
    const servers = [makeServer({ id: "one", username: "alice" }), makeServer({ id: "two", username: "bob", port: 2222 })];
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const handlers = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as { onSubmit: (v: any) => Promise<void> };
    await handlers.onSubmit({ __bulk_apply_authType: true, authType: "key", __bulk_apply_keyPath: true, keyPath: "/tmp/key" });
    expect(addOrUpdateServer.mock.calls.map(([server]) => server)).toEqual(servers.map((server) => ({ ...server, authType: "key", keyPath: "/tmp/key" })));
  });

  it("rejects a transport change that would make any profile invalid before writing any profile", async () => {
    const servers = [makeServer({ id: "one", protocol: "telnet", username: "alice" }), makeServer({ id: "two", protocol: "telnet", username: "" })];
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const handlers = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as { onSubmit: (v: any) => Promise<void> };
    await expect(handlers.onSubmit({ __bulk_apply_protocol: true, protocol: "ssh" })).rejects.toThrow(/invalid/i);
    expect(addOrUpdateServer).not.toHaveBeenCalled();
  });

  it("links an auth profile without replacing stored usernames or keys", async () => {
    const servers = [makeServer({ id: "one", username: "alice" }), makeServer({ id: "two", username: "bob", keyPath: "/tmp/key" })];
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers, authProfiles: [makeAuthProfile()] });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const handlers = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as { onSubmit: (v: any) => Promise<void> };
    await handlers.onSubmit({ __bulk_apply_authProfileId: true, authProfileId: "ap1" });
    expect(addOrUpdateServer.mock.calls.map(([server]) => server)).toEqual(servers.map((server) => ({ ...server, authProfileId: "ap1" })));
  });

  it("refuses to write a username at the same time as linking an auth profile that owns it", async () => {
    const servers = [makeServer({ id: "one" }), makeServer({ id: "two" })];
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers, authProfiles: [makeAuthProfile()] });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const handlers = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as { onSubmit: (v: any) => Promise<void> };
    await expect(handlers.onSubmit({ __bulk_apply_authProfileId: true, authProfileId: "ap1", __bulk_apply_username: true, username: "operator" })).rejects.toThrow(/auth profile/i);
    expect(addOrUpdateServer).not.toHaveBeenCalled();
  });

  it("refuses a gateway that would point one of the selected servers to itself", async () => {
    const servers = [makeServer({ id: "one" }), makeServer({ id: "two" })];
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const handlers = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as { onSubmit: (v: any) => Promise<void> };
    await expect(handlers.onSubmit({ __bulk_apply_ipmiGatewayServerId: true, ipmiGatewayServerId: "two" })).rejects.toThrow(/itself/i);
    expect(addOrUpdateServer).not.toHaveBeenCalled();
  });

  it.each([{ protocol: "telnet" as const }, { addressless: true }])("refuses an unavailable gateway at save time: %j", async (change) => {
    const servers = [makeServer({ id: "one" }), makeServer({ id: "two" }), makeServer({ id: "gateway" })];
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers });
    registerServerCommands(ctx);
    const rows = servers.slice(0, 2).map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const handlers = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as { onSubmit: (v: any) => Promise<void> };
    Object.assign(servers[2], change);
    await expect(handlers.onSubmit({ __bulk_apply_ipmiGatewayServerId: true, ipmiGatewayServerId: "gateway" })).rejects.toThrow(/gateway.*unavailable/i);
    expect(addOrUpdateServer).not.toHaveBeenCalled();
  });

  it("applies proxy settings and saves a separate endpoint secret for each selected server", async () => {
    const servers = [makeServer({ id: "one" }), makeServer({ id: "two" })];
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const handlers = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as { onSubmit: (v: any) => Promise<void> };
    const proxy = { type: "socks5" as const, host: "proxy.example", port: 1080, username: "operator" };
    await handlers.onSubmit({ __bulk_apply_proxyType: true, proxyType: "socks5", proxySocks5Host: proxy.host, proxySocks5Port: proxy.port, proxySocks5Username: proxy.username, proxySocks5Password: "secret" });

    expect(addOrUpdateServer.mock.calls.map(([server]) => server)).toEqual(servers.map((server) => ({ ...server, proxy })));
    for (const server of servers) expect(ctx.secretVault!.store).toHaveBeenCalledWith(proxyPasswordSecretKey(server.id, proxy), "secret");
  });

  it("submits proxy details from the bulk form only after the proxy change is selected", async () => {
    const servers = [makeServer({ id: "one" }), makeServer({ id: "two" })];
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const [, definition, handlers] = mockWebviewFormPanelOpen.mock.calls.at(-1)! as [string, FormDefinition, { onSubmit: (v: any) => Promise<void> }];
    const form = openForm(definition);
    expect(() => form.type("proxySocks5Host", "proxy.example")).toThrow(/disabled/);
    form.toggle("__bulk_apply_proxyType", true);
    form.choose("proxyType", "socks5");
    form.type("proxySocks5Host", "proxy.example");
    form.type("proxySocks5Port", "1080");
    form.type("proxySocks5Username", "operator");
    form.type("proxySocks5Password", "secret");
    form.toggle("__bulk_apply_proxyType", false);
    expect(() => form.type("proxySocks5Host", "other.example")).toThrow(/disabled/);
    form.toggle("__bulk_apply_proxyType", true);
    await handlers.onSubmit(form.submit());
    expect(addOrUpdateServer).toHaveBeenCalledTimes(2);
    expect(ctx.secretVault!.store).toHaveBeenCalledTimes(2);
  });

  it("refuses a proxy password without a username instead of silently discarding it", async () => {
    const servers = [makeServer({ id: "one" }), makeServer({ id: "two" })];
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const handlers = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as { onSubmit: (v: any) => Promise<void> };
    await expect(handlers.onSubmit({ __bulk_apply_proxyType: true, proxyType: "socks5", proxySocks5Host: "proxy.example", proxySocks5Port: 1080, proxySocks5Username: "", proxySocks5Password: "secret" })).rejects.toThrow(/username/i);
    expect(addOrUpdateServer).not.toHaveBeenCalled();
    expect(ctx.secretVault!.store).not.toHaveBeenCalled();
  });

  it("honors the automatic inventory route choice when clearing proxies in bulk", async () => {
    const servers = ["one", "two"].map((id) => makeServer({ id, origin: { sourceId: "src", externalId: id, syncedAt: 1, proxyOptOut: true }, proxy: { type: "socks5", host: "proxy.example", port: 1080 } }));
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const [, definition, handlers] = mockWebviewFormPanelOpen.mock.calls.at(-1)! as [string, any, { onSubmit: (v: any) => Promise<void> }];
    expect(definition.fields.some((field: any) => field.key === "inventoryProxyRouteChoice")).toBe(true);
    await handlers.onSubmit({ __bulk_apply_proxyType: true, proxyType: "none", inventoryProxyRouteChoice: "automatic" });
    for (const [server] of addOrUpdateServer.mock.calls) {
      expect(server.proxy).toBeUndefined();
      expect(server.origin?.proxyOptOut).toBeUndefined();
    }
    expect(addOrUpdateServer).toHaveBeenCalledTimes(2);
  });

  it("restores prior endpoint secrets and profiles if a bulk proxy secret write fails", async () => {
    const servers = [makeServer({ id: "one" }), makeServer({ id: "two" })];
    const proxy = { type: "socks5" as const, host: "proxy.example", port: 1080, username: "operator" };
    const firstKey = proxyPasswordSecretKey("one", proxy);
    const secondKey = proxyPasswordSecretKey("two", proxy);
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers, initialSecrets: { [firstKey]: "old-one", [secondKey]: "old-two" } });
    const store = vi.mocked(ctx.secretVault!.store);
    const originalStore = store.getMockImplementation()!;
    store.mockImplementationOnce(originalStore).mockImplementationOnce(async (key, value) => {
      await originalStore(key, value);
      throw new Error("vault failure");
    });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const handlers = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as { onSubmit: (v: any) => Promise<void> };
    await expect(handlers.onSubmit({ __bulk_apply_proxyType: true, proxyType: "socks5", proxySocks5Host: proxy.host, proxySocks5Port: proxy.port, proxySocks5Username: proxy.username, proxySocks5Password: "new" })).rejects.toThrow("vault failure");

    expect(ctx.core.getServer("one")).toEqual(servers[0]);
    expect(ctx.core.getServer("two")).toEqual(servers[1]);
    expect(await ctx.secretVault!.get(firstKey)).toBe("old-one");
    expect(await ctx.secretVault!.get(secondKey)).toBe("old-two");
  });

  it("does not touch proxy secrets if persisting the first profile fails", async () => {
    const servers = [makeServer({ id: "one" }), makeServer({ id: "two" })];
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers });
    addOrUpdateServer.mockRejectedValueOnce(new Error("disk failure"));
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const handlers = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as { onSubmit: (v: any) => Promise<void> };
    await expect(handlers.onSubmit({ __bulk_apply_proxyType: true, proxyType: "socks5", proxySocks5Host: "proxy.example", proxySocks5Port: 1080, proxySocks5Username: "operator", proxySocks5Password: "new" })).rejects.toThrow("disk failure");
    expect(ctx.secretVault!.store).not.toHaveBeenCalled();
    expect(ctx.secretVault!.delete).not.toHaveBeenCalled();
  });

  it("does not restore an untouched proxy password when a later profile save fails", async () => {
    const servers = [makeServer({ id: "one" }), makeServer({ id: "two" })];
    const proxy = { type: "socks5" as const, host: "proxy.example", port: 1080, username: "operator" };
    const key = proxyPasswordSecretKey("one", proxy);
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers, initialSecrets: { [key]: "old" } });
    const persist = addOrUpdateServer.getMockImplementation()!;
    addOrUpdateServer.mockImplementationOnce(persist).mockRejectedValueOnce(new Error("disk failure"));
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const handlers = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as { onSubmit: (v: any) => Promise<void> };
    await expect(handlers.onSubmit({ __bulk_apply_proxyType: true, proxyType: "socks5", proxySocks5Host: proxy.host, proxySocks5Port: proxy.port, proxySocks5Username: proxy.username, proxySocks5Password: "" })).rejects.toThrow("disk failure");
    expect(ctx.secretVault!.store).not.toHaveBeenCalled();
    expect(ctx.secretVault!.delete).not.toHaveBeenCalled();
    expect(await ctx.secretVault!.get(key)).toBe("old");
  });

  it("does not restore a proxy secret for a profile removed during a failed save", async () => {
    const servers = [makeServer({ id: "one" }), makeServer({ id: "two" })];
    const proxy = { type: "socks5" as const, host: "proxy.example", port: 1080, username: "operator" };
    const key = proxyPasswordSecretKey("one", proxy);
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers, initialSecrets: { [key]: "old" } });
    vi.mocked(ctx.secretVault!.store).mockImplementationOnce(async () => {
      await ctx.core.removeServer("one");
      throw new Error("vault failure");
    });
    mockWebviewFormPanelOpen.mockReturnValue({ onDidDispose: vi.fn() });
    registerServerCommands(ctx);
    const rows = servers.map((server) => new ServerTreeItem(server, false));
    await registeredCommands.get("nexus.server.edit")!(rows[0], rows);
    const handlers = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as { onSubmit: (v: any) => Promise<void> };
    await expect(handlers.onSubmit({ __bulk_apply_proxyType: true, proxyType: "socks5", proxySocks5Host: proxy.host, proxySocks5Port: proxy.port, proxySocks5Username: proxy.username, proxySocks5Password: "new" })).rejects.toThrow("vault failure");
    expect(ctx.core.getServer("one")).toBeUndefined();
    expect(await ctx.secretVault!.get(key)).toBeUndefined();
  });

  // P3-3 (Fable) — group connect swept every node through connectServer, which pops
  // the addressless info message per node — a popup storm on an EVE lab folder
  // (mostly stopped, the documented common case). Skip addressless nodes and show
  // ONE aggregate message. ⊘ Sweeping them builds no pty but fires one toast each.
  it("P3-3 — group connect skips addressless nodes and shows one aggregate message, not one toast per stopped node", async () => {
    const origin = { sourceId: "s", externalId: "e", syncedAt: 1 };
    const { ctx } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [
        makeServer({ id: "a1", name: "stopped-1", group: "Lab", addressless: true, host: "", port: 0, origin }),
        makeServer({ id: "a2", name: "stopped-2", group: "Lab", addressless: true, host: "", port: 0, origin }),
        makeServer({ id: "s1", name: "live", group: "Lab", host: "10.0.0.1" })
      ]
    });
    registerServerCommands(ctx);

    await registeredCommands.get("nexus.group.connect")!(new FolderTreeItem("Lab", "Lab"));
    await flushPromises();

    // Exactly one addressless message — the aggregate — never one per stopped node.
    const infoMsgs = vi.mocked(vscode.window.showInformationMessage as any).mock.calls
      .map((c: unknown[]) => String(c[0]))
      .filter((m: string) => /no console address/i.test(m));
    expect(infoMsgs).toHaveLength(1);
    expect(infoMsgs[0]).toContain("2 servers have no console address and were skipped");
    expect(infoMsgs[0]).toContain("edit its profile's Host, Port and connection settings");
    expect(infoMsgs[0]).toContain("Re-sync the source if it later reports an address");
    expect(infoMsgs[0]).not.toMatch(/will connect|assigns an address|no console address yet/i);
    // Only the live server built a pty.
    expect(SshPty).toHaveBeenCalledTimes(1);
  });

  it("keeps the SSH session registered when automatic File Explorer browse fails", async () => {
    const { ctx } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ openFileExplorerOnFirstConnect: true })]
    });
    vi.mocked(ctx.fileExplorerProvider.getActiveServerId as any).mockReturnValue("other-server");
    vi.mocked(ctx.sftpService.connect as any).mockRejectedValue(new Error("sftp unavailable"));

    registerServerCommands(ctx);
    const connectCmd = registeredCommands.get("nexus.server.connect");
    await connectCmd!("srv-1");
    latestSshCallbacks().onSessionOpened("session-1");
    await flushPromises();

    expect(ctx.core.registerSession).toHaveBeenCalledWith(expect.objectContaining({
      id: "session-1",
      serverId: "srv-1"
    }));
    expect(mockShowErrorMessage).toHaveBeenCalledWith("Failed to browse files on Server 1: sftp unavailable");
  });
});

describe("directory sync (issue #35) — OSC 7 observer + lifecycle holes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registeredCommands.clear();
    (vscode.window as any).activeTerminal = undefined;
    vi.mocked(vscode.window.withProgress as any).mockImplementation(
      async (_options: unknown, task: () => Promise<unknown>) => task()
    );
  });

  function latestFullCallbacks(): {
    onSessionOpened(sessionId: string): void;
    onSessionClosed(sessionId: string): void;
    onDisconnected?(sessionId: string): void;
  } {
    const calls = vi.mocked(SshPty).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    return calls[calls.length - 1][2] as unknown as {
      onSessionOpened(sessionId: string): void;
      onSessionClosed(sessionId: string): void;
      onDisconnected?(sessionId: string): void;
    };
  }

  it("attaches exactly one OSC 7 observer per connect, bound to the session id once it opens", async () => {
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [] });
    const report = vi.fn();
    (ctx as any).cwdTracker = { report };
    (ctx as any).cwdLastOutputAt = new Map<string, number>();

    registerServerCommands(ctx);
    const connectCmd = registeredCommands.get("nexus.server.connect");
    await connectCmd!("srv-1");

    expect(mockAddOutputObserver).toHaveBeenCalledTimes(1);
    const observer = mockAddOutputObserver.mock.calls[0][0] as {
      onOutput(text: string): void;
      dispose(): void;
    };

    // Output arriving before the session id is bound must not throw and must
    // not report — there is no session key to report against yet (§5.2/§5.4g).
    observer.onOutput("\x1b]7;file://host/tmp\x07");
    expect(report).not.toHaveBeenCalled();
    expect((ctx as any).cwdLastOutputAt.size).toBe(0);

    latestFullCallbacks().onSessionOpened("session-1");

    observer.onOutput("\x1b]7;file://host/var/log\x07");
    expect(report).toHaveBeenCalledWith("session-1", "srv-1", "/var/log", "osc7", "host", expect.any(Number));
    expect((ctx as any).cwdLastOutputAt.get("session-1")).toEqual(expect.any(Number));
  });

  it("records lastOutputAt on every chunk even when the chunk carries no OSC 7 match", async () => {
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [] });
    (ctx as any).cwdTracker = { report: vi.fn() };
    (ctx as any).cwdLastOutputAt = new Map<string, number>();

    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.connect")!("srv-1");
    const observer = mockAddOutputObserver.mock.calls[0][0] as { onOutput(text: string): void };
    latestFullCallbacks().onSessionOpened("session-1");

    observer.onOutput("plain prompt output, no escape sequence\r\n");

    expect((ctx as any).cwdLastOutputAt.get("session-1")).toEqual(expect.any(Number));
  });

  it("disposes the observer's parser on session teardown so a stranded partial sequence cannot leak into later output", async () => {
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [] });
    const report = vi.fn();
    (ctx as any).cwdTracker = { report };
    (ctx as any).cwdLastOutputAt = new Map<string, number>();

    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.connect")!("srv-1");
    const observer = mockAddOutputObserver.mock.calls[0][0] as {
      onOutput(text: string): void;
      dispose(): void;
    };
    latestFullCallbacks().onSessionOpened("session-1");

    // Feed a partial OSC 7 sequence (held in the parser's internal carry).
    observer.onOutput("\x1b]7;file://host/tm");
    observer.dispose();
    report.mockClear();

    // Completing the old partial after dispose must NOT produce a match —
    // dispose() resets the parser's carry buffer.
    observer.onOutput("p\x07");
    expect(report).not.toHaveBeenCalled();
  });

  it("re-asserts focus on session open when the session's terminal is the active VS Code terminal (§5.4 hole a)", async () => {
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [] });

    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.connect")!("srv-1");
    const createdTerminal = vi.mocked(vscode.window.createTerminal).mock.results[0].value;
    (vscode.window as any).activeTerminal = createdTerminal;

    latestFullCallbacks().onSessionOpened("session-1");

    expect(ctx.core.setFocusedSession).toHaveBeenCalledWith("session-1");
  });

  it("does not force focus on session open when another terminal is the active VS Code terminal", async () => {
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [] });
    (vscode.window as any).activeTerminal = { show: vi.fn(), dispose: vi.fn() }; // some other terminal

    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.connect")!("srv-1");
    latestFullCallbacks().onSessionOpened("session-1");

    expect(ctx.core.setFocusedSession).not.toHaveBeenCalled();
  });

  it("re-asserts focus again on reconnect (same sessionId, terminal re-opens while its tab is active)", async () => {
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [] });

    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.connect")!("srv-1");
    const createdTerminal = vi.mocked(vscode.window.createTerminal).mock.results[0].value;
    (vscode.window as any).activeTerminal = createdTerminal;

    const callbacks = latestFullCallbacks();
    callbacks.onSessionOpened("session-1"); // first connect
    callbacks.onDisconnected?.("session-1"); // connection lost
    (ctx.core.setFocusedSession as any).mockClear();
    callbacks.onSessionOpened("session-1"); // reconnect: same sessionId, terminal never lost VS Code focus

    expect(ctx.core.setFocusedSession).toHaveBeenCalledWith("session-1");
  });

  it("calls coordinator.onSessionEnded on disconnect, clearing directory-sync state for the session (§5.4 hole b)", async () => {
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [] });
    const onSessionEnded = vi.fn();
    (ctx as any).cwdSyncCoordinator = { onSessionEnded };
    (ctx as any).cwdLastOutputAt = new Map<string, number>([["session-1", 123]]);

    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.connect")!("srv-1");
    const callbacks = latestFullCallbacks();
    callbacks.onSessionOpened("session-1");

    callbacks.onDisconnected?.("session-1");

    expect(onSessionEnded).toHaveBeenCalledWith("session-1");
    expect((ctx as any).cwdLastOutputAt.has("session-1")).toBe(false);
  });

  it("also calls coordinator.onSessionEnded on a direct session close (no prior disconnect)", async () => {
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [] });
    const onSessionEnded = vi.fn();
    (ctx as any).cwdSyncCoordinator = { onSessionEnded };

    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.connect")!("srv-1");
    const callbacks = latestFullCallbacks();
    callbacks.onSessionOpened("session-1");

    callbacks.onSessionClosed("session-1");

    expect(onSessionEnded).toHaveBeenCalledWith("session-1");
  });

  it("tolerates a missing cwdTracker/cwdSyncCoordinator (e.g. web extension fallback)", async () => {
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [] });
    // cwdTracker / cwdSyncCoordinator left unset (optional fields)

    registerServerCommands(ctx);
    await expect(registeredCommands.get("nexus.server.connect")!("srv-1")).resolves.toBeUndefined();
    const observer = mockAddOutputObserver.mock.calls[0][0] as { onOutput(text: string): void };
    const callbacks = latestFullCallbacks();

    expect(() => {
      callbacks.onSessionOpened("session-1");
      observer.onOutput("\x1b]7;file://host/var/log\x07");
      callbacks.onDisconnected?.("session-1");
    }).not.toThrow();
  });
});

/**
 * REVIEW FINDING (P1) — both halves of the fix measured where they matter: the
 * PERSISTED RECORD. Every defect in this family is the form and the save path
 * disagreeing, so an assertion about what the webview shows passes while the
 * bug is fully intact.
 */
describe("nexus.server.edit — the auth profile a submission was composed against (P1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registeredCommands.clear();
    mockWebviewFormPanelOpen.mockReset();
    mockWebviewFormPanelOpen.mockReturnValue({ dispose: vi.fn(), onDidDispose: vi.fn() });
  });

  interface EditPanel {
    onSubmit: (v: Record<string, unknown>) => Promise<void>;
    onAutofill: (key: string, value: string) => Promise<Record<string, string> | undefined>;
  }

  async function openEdit(ctx: CommandContext): Promise<EditPanel> {
    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.edit")!("srv-1");
    expect(mockWebviewFormPanelOpen).toHaveBeenCalled();
    return mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as EditPanel;
  }

  const KEYED = makeAuthProfile({ id: "ap1", name: "Datacenter key", authType: "key", keyPath: "/profile/key" });
  const KEYLESS = makeAuthProfile({ id: "ap1", name: "Datacenter key", authType: "key", keyPath: undefined });
  const PASSWORD = makeAuthProfile({ id: "ap1", name: "Lab password", authType: "password" });

  /** A rename, submitted exactly as the form composes it under a linked
   *  profile: the mirrored values in the locked fields, and nothing at all for
   *  a control the profile's auth type hid. */
  function renameUnder(profile: AuthProfile, keyPath?: string): Record<string, unknown> {
    return {
      name: "Renamed Server",
      host: "example.com",
      port: 22,
      username: profile.username,
      authType: profile.authType,
      ...(keyPath !== undefined ? { keyPath } : {}),
      authProfileId: profile.id
    };
  }

  it("keeps the server's own key file through an unrelated rename under a profile that hides the control (kills restoring only the fields the profile owns — measured on the record, where a webview assertion would have said the form looked right)", async () => {
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ authType: "key", keyPath: "/stored/key", username: "stored-user", authProfileId: "ap1" })],
      authProfiles: [PASSWORD]
    });

    const panel = await openEdit(ctx);
    await panel.onSubmit(renameUnder(PASSWORD));

    const saved = addOrUpdateServer.mock.calls.at(-1)![0] as ServerConfig;
    expect(saved.name).toBe("Renamed Server");
    expect(saved.keyPath).toBe("/stored/key");
    expect(saved.authType).toBe("key");
    expect(saved.username).toBe("stored-user");
  });

  it("refuses the save when the linked profile was deleted while the form sat open (kills trusting the form's own id: the dangling link is written back and the deleted profile's mirrored username is adopted as the server's own)", async () => {
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ username: "stored-user", authProfileId: "ap1" })],
      authProfiles: [PASSWORD]
    });

    const panel = await openEdit(ctx);
    // The deletion lands while the panel is open. NexusCore.removeAuthProfile
    // strips the link off the live record too — the open form is the only place
    // the id still exists.
    vi.mocked(ctx.core.getAuthProfile).mockReturnValue(undefined);

    await expect(panel.onSubmit(renameUnder(PASSWORD))).rejects.toThrow(/no longer exists/);
    expect(addOrUpdateServer).not.toHaveBeenCalled();
  });

  it("refuses it when the profile LOST its key file after the form mirrored one (kills comparing the id alone: that path is locked on screen as the profile's, and the save would store it on the server as its own)", async () => {
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ authType: "agent", keyPath: undefined, authProfileId: "ap1" })],
      authProfiles: [KEYED]
    });

    const panel = await openEdit(ctx);
    vi.mocked(ctx.core.getAuthProfile).mockReturnValue(KEYLESS);

    // The form still submits the key path it mirrored from the profile.
    await expect(panel.onSubmit(renameUnder(KEYED, "/profile/key"))).rejects.toThrow(/Datacenter key/);
    expect(addOrUpdateServer).not.toHaveBeenCalled();
  });

  it("refuses it when the profile GAINED one after the form left the field to the user (kills guarding only the direction that overwrites: this one silently discards the key path the user typed)", async () => {
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ authType: "password", keyPath: undefined, authProfileId: "ap1" })],
      authProfiles: [KEYLESS]
    });

    const panel = await openEdit(ctx);
    vi.mocked(ctx.core.getAuthProfile).mockReturnValue(KEYED);

    await expect(panel.onSubmit(renameUnder(KEYLESS, "/typed/by/hand"))).rejects.toThrow(/Datacenter key/);
    expect(addOrUpdateServer).not.toHaveBeenCalled();
  });

  it("still saves when the profile only changed VALUES (kills rejecting on the whole profile — a rotated key path or a renamed account changes nothing a linked server stores)", async () => {
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ authType: "agent", authProfileId: "ap1" })],
      authProfiles: [KEYED]
    });

    const panel = await openEdit(ctx);
    vi.mocked(ctx.core.getAuthProfile).mockReturnValue({ ...KEYED, keyPath: "/rotated/key", username: "someone-else" });

    await panel.onSubmit(renameUnder(KEYED, "/profile/key"));
    expect(addOrUpdateServer).toHaveBeenCalledTimes(1);
  });

  it("follows the profile the form switched to, so a save after picking another one is not refused (kills stamping the rendered profile once at form open and never again)", async () => {
    const other = makeAuthProfile({ id: "ap2", name: "Other", authType: "password" });
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ authProfileId: "ap1" })],
      authProfiles: [KEYED, other]
    });

    const panel = await openEdit(ctx);
    // The select's round trip, which is where the form is handed the new
    // profile's credentials in the first place.
    expect(await panel.onAutofill("authProfileId", "ap2")).toEqual({ username: other.username, authType: "password" });

    await panel.onSubmit(renameUnder(other));
    expect(addOrUpdateServer).toHaveBeenCalledTimes(1);
    expect((addOrUpdateServer.mock.calls.at(-1)![0] as ServerConfig).authProfileId).toBe("ap2");
  });

  it("refuses a save that names a profile the form was never handed credentials for (kills accepting whatever id the submission carries: a Save clicked before the select's round trip answered is decided against a profile nobody has seen)", async () => {
    const other = makeAuthProfile({ id: "ap2", name: "Other", authType: "password" });
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ authProfileId: "ap1" })],
      authProfiles: [KEYED, other]
    });

    const panel = await openEdit(ctx);
    await expect(panel.onSubmit(renameUnder(other))).rejects.toThrow(/Other/);
    expect(addOrUpdateServer).not.toHaveBeenCalled();
  });
});

/**
 * REVIEW FINDING (P2) — the BMC-login twin of the SSH dangling-link guard,
 * `ipmiAuthProfileId` (issue #48). Existence-only: the IPMI link mirrors no
 * credentials into the form, so a vanished profile is the only hazard and the
 * measure is the PERSISTED RECORD (getServer), never the webview.
 */
describe("nexus.server.edit — a dangling IPMI auth profile link (P2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registeredCommands.clear();
    mockWebviewFormPanelOpen.mockReset();
    mockWebviewFormPanelOpen.mockReturnValue({ dispose: vi.fn(), onDidDispose: vi.fn() });
  });

  interface EditPanel {
    onSubmit: (v: Record<string, unknown>) => Promise<void>;
  }

  async function openEdit(ctx: CommandContext): Promise<EditPanel> {
    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.edit")!("srv-1");
    expect(mockWebviewFormPanelOpen).toHaveBeenCalled();
    return mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as EditPanel;
  }

  /** The submitted form for a rename that also carries an IPMI auth profile
   *  selection. No SSH `authProfileId`, so only the IPMI guard is in play. */
  function renameWithIpmi(ipmiAuthProfileId?: string): Record<string, unknown> {
    return {
      name: "Renamed Server",
      host: "example.com",
      port: 22,
      username: "dev",
      authType: "password",
      ...(ipmiAuthProfileId !== undefined ? { ipmiAuthProfileId } : {})
    };
  }

  const BMC = makeAuthProfile({ id: "p-ipmi", name: "BMC login" });

  it("refuses the save when the linked IPMI profile was deleted while the form sat open, and leaves the OLD ipmiAuthProfileId on the record (kills copying the stale select value onto the server — a dangling id that ${profile.ipmiUsername}/Connect BMC can no longer resolve)", async () => {
    // The server already carries a VALID IPMI link ("p-old"); the user picks a
    // different profile ("p-ipmi") in the open form and deletes it before saving.
    const OLD = makeAuthProfile({ id: "p-old", name: "Old BMC" });
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ ipmiAuthProfileId: "p-old" })],
      authProfiles: [OLD]
    });

    const panel = await openEdit(ctx);
    // "p-ipmi" resolves to nothing (never in authProfiles / removed while open).
    await expect(panel.onSubmit(renameWithIpmi("p-ipmi"))).rejects.toThrow(/IPMI auth profile no longer exists/);

    // The kill: without the guard the write lands and the record keeps the
    // dangling "p-ipmi". The old, still-valid link must survive untouched.
    expect(addOrUpdateServer).not.toHaveBeenCalled();
    expect(ctx.core.getServer("srv-1")!.ipmiAuthProfileId).toBe("p-old");
  });

  it("still saves when the linked IPMI profile exists (kills an over-broad reject that blocks a legitimate BMC link)", async () => {
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer()],
      authProfiles: [BMC]
    });

    const panel = await openEdit(ctx);
    await panel.onSubmit(renameWithIpmi("p-ipmi"));

    expect(addOrUpdateServer).toHaveBeenCalledTimes(1);
    expect((addOrUpdateServer.mock.calls.at(-1)![0] as ServerConfig).ipmiAuthProfileId).toBe("p-ipmi");
  });

  it("still saves when there is no IPMI link at all — (None) (kills rejecting the empty case)", async () => {
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer()],
      authProfiles: []
    });

    const panel = await openEdit(ctx);
    await panel.onSubmit(renameWithIpmi());

    expect(addOrUpdateServer).toHaveBeenCalledTimes(1);
    expect((addOrUpdateServer.mock.calls.at(-1)![0] as ServerConfig).ipmiAuthProfileId).toBeUndefined();
  });
});

/**
 * REVIEW FINDING (P2, issue #48 PR-C, PR #65 Codex round 9) — the gateway link's
 * copy of the dangling-reference guard: an `ipmiGatewayServerId` that names a
 * server deleted while the edit form sat open must be DROPPED to undefined at
 * Save (a silent drop, not a reject), never persisted as a dangling id. The
 * measure is the record handed to addOrUpdateServer.
 */
describe("nexus.server.edit — a dangling IPMI gateway reference (P2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registeredCommands.clear();
    mockWebviewFormPanelOpen.mockReset();
    mockWebviewFormPanelOpen.mockReturnValue({ dispose: vi.fn(), onDidDispose: vi.fn() });
  });

  interface EditPanel {
    onSubmit: (v: Record<string, unknown>) => Promise<void>;
  }

  async function openEdit(ctx: CommandContext): Promise<EditPanel> {
    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.edit")!("srv-1");
    expect(mockWebviewFormPanelOpen).toHaveBeenCalled();
    return mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as EditPanel;
  }

  /** A rename that also carries an IPMI gateway selection. */
  function renameWithGateway(ipmiGatewayServerId?: string): Record<string, unknown> {
    return {
      name: "Renamed Server",
      host: "example.com",
      port: 22,
      username: "dev",
      authType: "password",
      ...(ipmiGatewayServerId !== undefined ? { ipmiGatewayServerId } : {})
    };
  }

  it("drops a submitted ipmiGatewayServerId that names no live server (kills copying the stale select value onto the record — a dangling id resolveIpmiGatewayServer silently degrades to run-locally)", async () => {
    // Only srv-1 is live; the gateway the form still names ("gone") was deleted
    // while the form sat open, so the submission carries a dangling id.
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer()]
    });

    const panel = await openEdit(ctx);
    await panel.onSubmit(renameWithGateway("gone"));

    // The kill: c46abc8 persists "gone" verbatim. The guard drops it to undefined.
    expect(addOrUpdateServer).toHaveBeenCalledTimes(1);
    expect((addOrUpdateServer.mock.calls.at(-1)![0] as ServerConfig).ipmiGatewayServerId).toBeUndefined();
  });

  it("preserves a submitted ipmiGatewayServerId that names a live server (kills an over-broad drop that clears a legitimate gateway)", async () => {
    const gateway = makeServer({ id: "gw-1", name: "Gateway" });
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer(), gateway]
    });

    const panel = await openEdit(ctx);
    await panel.onSubmit(renameWithGateway("gw-1"));

    expect(addOrUpdateServer).toHaveBeenCalledTimes(1);
    expect((addOrUpdateServer.mock.calls.at(-1)![0] as ServerConfig).ipmiGatewayServerId).toBe("gw-1");
  });

  it("leaves an unset gateway undefined — (None) (kills a guard that invents a value for the empty case)", async () => {
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer()]
    });

    const panel = await openEdit(ctx);
    await panel.onSubmit(renameWithGateway());

    expect(addOrUpdateServer).toHaveBeenCalledTimes(1);
    expect((addOrUpdateServer.mock.calls.at(-1)![0] as ServerConfig).ipmiGatewayServerId).toBeUndefined();
  });
});

describe("nexus.server.edit — origin preservation (P1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registeredCommands.clear();
    mockWebviewFormPanelOpen.mockReset();
    mockWebviewFormPanelOpen.mockReturnValue({ dispose: vi.fn(), onDidDispose: vi.fn() });
  });

  async function submitEdit(
    ctx: CommandContext,
    values: Record<string, unknown>
  ): Promise<void> {
    registerServerCommands(ctx);
    const editCmd = registeredCommands.get("nexus.server.edit");
    expect(editCmd).toBeDefined();

    await editCmd!("srv-1");

    expect(mockWebviewFormPanelOpen).toHaveBeenCalled();
    const call = mockWebviewFormPanelOpen.mock.calls.at(-1)!;
    const options = call[2] as { onSubmit: (v: Record<string, unknown>) => Promise<void> };
    await options.onSubmit(values);
  }

  it("keeps the existing server's origin verbatim when editing a synced server, even though other fields change", async () => {
    const origin = { sourceId: "netbox-1", externalId: "device:42", syncedAt: 1000 };
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ origin })]
    });

    await submitEdit(ctx, {
      name: "Renamed Server", // edited field, different from "Server 1"
      host: "example.com",
      port: 22,
      username: "dev",
      authType: "password"
    });

    expect(addOrUpdateServer).toHaveBeenCalledTimes(1);
    const saved = addOrUpdateServer.mock.calls[0][0] as ServerConfig;
    expect(saved.name).toBe("Renamed Server");
    // This is the assertion that kills the reconstruction-drops-origin bug:
    // formValuesToServer's rebuilt object has no `origin` field at all, so a
    // wrong implementation that saves it verbatim would produce `undefined`
    // here rather than the exact original origin object.
    expect(saved.origin).toEqual(origin);
  });

  it("Keep Direct clears route ownership and the legacy proxy receipt when a managed server is explicitly cleared", async () => {
    const origin = {
      sourceId: "netbox-1",
      externalId: "device:42",
      syncedAt: 1000,
      proxyOwnership: { owner: "template" as const, value: { type: "socks5" as const, host: "proxy", port: 1080 } },
      templated: { proxy: { type: "socks5" as const, host: "proxy", port: 1080 } }
    };
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({
        proxy: { type: "socks5", host: "proxy", port: 1080 },
        origin
      })]
    });

    await submitEdit(ctx, {
      name: "Server 1",
      host: "example.com",
      port: 22,
      username: "dev",
      authType: "password",
      proxyType: "none",
      inventoryProxyRouteChoice: "direct"
    });

    const saved = addOrUpdateServer.mock.calls.at(-1)![0] as ServerConfig;
    expect(saved.proxy).toBeUndefined();
    expect(saved.origin).toEqual({
      sourceId: "netbox-1",
      externalId: "device:42",
      syncedAt: 1000,
      proxyOptOut: true
    });
  });

  it("an Automatic save with an already-Direct owned route preserves the route receipt", async () => {
    const origin = {
      sourceId: "netbox-1",
      externalId: "device:42",
      syncedAt: 1000,
      proxyOwnership: { owner: "template" as const, value: null }
    };
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ origin })]
    });

    await submitEdit(ctx, {
      name: "Renamed Server",
      host: "example.com",
      port: 22,
      username: "dev",
      authType: "password",
      proxyType: "none",
      inventoryProxyRouteChoice: "automatic"
    });

    const saved = addOrUpdateServer.mock.calls.at(-1)![0] as ServerConfig;
    expect(saved.origin?.proxyOwnership).toEqual({ owner: "template", value: null });
    expect(saved.origin?.proxyOptOut).toBeUndefined();
  });

  it("Automatic clears a manual Direct opt-out without inventing a route owner", async () => {
    const origin = {
      sourceId: "netbox-1",
      externalId: "device:42",
      syncedAt: 1000,
      proxyOptOut: true as const
    };
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ origin })]
    });

    await submitEdit(ctx, {
      name: "Renamed Server",
      host: "example.com",
      port: 22,
      username: "dev",
      authType: "password",
      proxyType: "none",
      inventoryProxyRouteChoice: "automatic"
    });

    const saved = addOrUpdateServer.mock.calls.at(-1)![0] as ServerConfig;
    expect(saved.origin?.proxyOptOut).toBeUndefined();
    expect(saved.origin?.proxyOwnership).toBeUndefined();
  });

  it("a saved Keep Direct choice survives successive source-default SSH syncs", async () => {
    const source = {
      id: "netbox-1",
      providerId: "netbox",
      name: "NetBox",
      targetFolder: "DC",
      prunePolicy: "orphan" as const,
      defaultUsername: "dev",
      config: {},
      secretFieldIds: []
    };
    const tree = {
      contractVersion: 1 as const,
      devices: [{ externalId: "device:42", name: "Server 1", endpoints: [{ kind: "ssh" as const, host: "example.com", port: 22 }] }]
    };
    const initial = computeSyncPlan({
      source,
      tree,
      currentServers: [],
      now: 1000,
      sourceDefaultRoute: { kind: "direct" }
    }).adds[0];
    expect(initial.origin?.proxyOwnership).toEqual({ owner: "source-default", value: null });

    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [initial]
    });
    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.edit")!(initial.id);
    const panel = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as {
      onSubmit: (values: Record<string, unknown>) => Promise<void>;
    };
    await panel.onSubmit({
      name: initial.name,
      host: initial.host,
      port: initial.port,
      username: initial.username,
      authType: initial.authType,
      proxyType: "none",
      inventoryProxyRouteChoice: "direct"
    });
    const saved = addOrUpdateServer.mock.calls.at(-1)![0] as ServerConfig;
    expect(saved.proxy).toBeUndefined();
    expect(saved.origin?.proxyOptOut).toBe(true);
    expect(saved.origin?.proxyOwnership).toBeUndefined();

    const labHost = makeServer({ id: "lab-host", name: "Lab Host", host: "lab.example.test", username: "lab", authType: "agent" });
    const sourceSshRoute = { kind: "ssh" as const, jumpHostId: labHost.id };
    const sync = (current: ServerConfig, now: number) =>
      computeSyncPlan({
        source,
        tree,
        currentServers: [current, labHost],
        now,
        sourceDefaultRoute: sourceSshRoute
      });
    const first = sync(saved, 2000);
    expect(first.warnings.join("\n")).not.toMatch(/invalid or missing SSH host/i);
    const afterFirst = first.updates.find((update) => update.after.id === saved.id)?.after;
    expect(afterFirst).toBeDefined();
    expect(afterFirst?.proxy).toBeUndefined();
    expect(afterFirst?.origin?.proxyOptOut).toBe(true);
    expect(afterFirst?.origin?.proxyOwnership).toBeUndefined();

    const second = sync(afterFirst!, 3000);
    const afterSecond = second.updates.find((update) => update.after.id === saved.id)?.after ?? afterFirst;
    expect(afterSecond?.proxy).toBeUndefined();
    expect(afterSecond?.origin?.proxyOptOut).toBe(true);
    expect(afterSecond?.origin?.proxyOwnership).toBeUndefined();
  });

  it("leaves origin undefined when editing a manually-added (never synced) server", async () => {
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer()] // no origin
    });

    await submitEdit(ctx, {
      name: "Renamed Server",
      host: "example.com",
      port: 22,
      username: "dev",
      authType: "password"
    });

    const saved = addOrUpdateServer.mock.calls[0][0] as ServerConfig;
    expect(saved.origin).toBeUndefined();
  });

  it("does NOT resurrect origin from the form-open snapshot when Remove Source → Keep Servers stripped the live record's origin while the form was open (kills reattaching existing.origin instead of sourcing from the live record)", async () => {
    const origin = { sourceId: "netbox-1", externalId: "device:42", syncedAt: 1000 };
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ origin })]
    });

    registerServerCommands(ctx);
    const editCmd = registeredCommands.get("nexus.server.edit");
    expect(editCmd).toBeDefined();

    // Open the edit form. `existing` is captured here, WITH origin — this
    // is the form-open snapshot a wrong implementation would reattach from.
    await editCmd!("srv-1");
    expect(mockWebviewFormPanelOpen).toHaveBeenCalled();
    const call = mockWebviewFormPanelOpen.mock.calls.at(-1)!;
    const options = call[2] as { onSubmit: (v: Record<string, unknown>) => Promise<void> };

    // Simulate Remove Source → Keep Servers landing on the LIVE record
    // while the form is still open: the source is gone, so the live server
    // loses its ownership marker, but the record itself survives.
    const liveWithoutOrigin: ServerConfig = { ...makeServer({ origin }), origin: undefined };
    await ctx.core.addOrUpdateServer(liveWithoutOrigin);
    addOrUpdateServer.mockClear(); // only count the edit's own write below

    // Submit the still-open edit form.
    await options.onSubmit({
      name: "Renamed Server",
      host: "example.com",
      port: 22,
      username: "dev",
      authType: "password"
    });

    expect(addOrUpdateServer).toHaveBeenCalledTimes(1);
    const saved = addOrUpdateServer.mock.calls[0][0] as ServerConfig;
    expect(saved.name).toBe("Renamed Server");
    // Kill check: sourcing origin from `existing` (the form-open snapshot,
    // which still has `origin` set) instead of the live record would leave
    // this equal to `origin` — resurrecting the dead source's ownership
    // marker onto a record it no longer owns. The fix sources from the LIVE
    // record captured inside the mutation lock, which has no origin.
    expect(saved.origin).toBeUndefined();
  });
});

/**
 * ADOPT 1 — `formerlySynced` preservation across a server edit, the marker's
 * copy of the `origin` rule directly above and broken in exactly the same way:
 * `formValuesToServer` rebuilds the record from form values, and the form has
 * no field for the marker, so without a deliberate restore every save wipes it.
 *
 * Each test asserts on the record that was actually STORED
 * (`ctx.core.getServer("srv-1")`, read after the save returns), not on the
 * value handed to the form or held in webview state — a marker that survives
 * in the form's snapshot while the persisted record loses it is precisely the
 * bug, so an assertion that never reaches the store would pass against it.
 */
describe("nexus.server.edit — formerlySynced preservation (ADOPT 1)", () => {
  const MARKER = {
    sourceId: "netbox-1",
    sourceName: "NetBox Prod",
    providerId: "netbox",
    externalId: "device:42",
    detachedAt: 1000
  };

  beforeEach(() => {
    vi.clearAllMocks();
    registeredCommands.clear();
    mockWebviewFormPanelOpen.mockReset();
    mockWebviewFormPanelOpen.mockReturnValue({ dispose: vi.fn(), onDidDispose: vi.fn() });
  });

  async function openEditForm(ctx: CommandContext): Promise<(v: Record<string, unknown>) => Promise<void>> {
    registerServerCommands(ctx);
    const editCmd = registeredCommands.get("nexus.server.edit");
    expect(editCmd).toBeDefined();
    await editCmd!("srv-1");
    expect(mockWebviewFormPanelOpen).toHaveBeenCalled();
    const call = mockWebviewFormPanelOpen.mock.calls.at(-1)!;
    return (call[2] as { onSubmit: (v: Record<string, unknown>) => Promise<void> }).onSubmit;
  }

  const RENAME = {
    name: "Renamed Server",
    host: "example.com",
    port: 22,
    username: "dev",
    authType: "password"
  };

  it("a rename of a KEPT server leaves the marker on the PERSISTED record (kills the reconstruction that silently destroys it — the exact flow this feature exists to serve)", async () => {
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ formerlySynced: MARKER })]
    });

    const onSubmit = await openEditForm(ctx);
    await onSubmit(RENAME);

    expect(addOrUpdateServer).toHaveBeenCalledTimes(1);
    // Read back what was STORED, not what was submitted.
    const stored = ctx.core.getServer("srv-1");
    expect(stored?.name).toBe("Renamed Server");
    // The kill check. `formValuesToServer`'s rebuilt object has no
    // `formerlySynced` key at all, so without the restore this is `undefined`
    // — and the server has permanently stopped being adoptable, with nothing
    // anywhere reporting the loss. Renaming a server you kept is the single
    // most likely thing to do to it before re-adding the source.
    expect(stored?.formerlySynced).toEqual(MARKER);
    // Host and port are the endpoint corroboration adoption also needs; a
    // rename must not disturb them either.
    expect(stored?.host).toBe("example.com");
    expect(stored?.port).toBe(22);
  });

  it("leaves formerlySynced undefined when editing a hand-made server that never carried a marker (kills a 'restore' that invents one)", async () => {
    const { ctx } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer()] // no origin, no marker — a manual server
    });

    const onSubmit = await openEditForm(ctx);
    await onSubmit(RENAME);

    const stored = ctx.core.getServer("srv-1");
    expect(stored?.formerlySynced).toBeUndefined();
    // Not merely absent-valued — absent. The governing rule is that a marker
    // is the whole eligibility test, so the key must not appear at all on a
    // record the user made by hand.
    expect(stored !== undefined && "formerlySynced" in stored).toBe(false);
  });

  it("picks up a marker the LIVE record gained while the form sat open (Remove Source → Keep Servers mid-edit) — kills sourcing it from the form-open snapshot, which has none", async () => {
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      // Form opens on a server that is still OWNED: origin set, no marker.
      servers: [makeServer({ origin: { sourceId: "netbox-1", externalId: "device:42", syncedAt: 1000 } })]
    });

    const onSubmit = await openEditForm(ctx);

    // Remove Source → Keep Servers lands on the live record while the form is
    // open: ownership goes, the marker arrives.
    await ctx.core.addOrUpdateServer({ ...makeServer({ formerlySynced: MARKER }), origin: undefined });
    addOrUpdateServer.mockClear();

    await onSubmit(RENAME);

    const stored = ctx.core.getServer("srv-1");
    // Sourcing the marker from `existing` (the form-open snapshot, which has
    // none) leaves this undefined and throws away a marker the user earned
    // seconds ago. Only the LIVE read inside the mutation lock has it.
    expect(stored?.formerlySynced).toEqual(MARKER);
    // ...and the dead source's ownership must not come back with the edit.
    expect(stored?.origin).toBeUndefined();
    expect(stored?.name).toBe("Renamed Server");
  });

  it("does NOT resurrect a marker the LIVE record shed when a sync adopted the server mid-edit (kills reattaching existing.formerlySynced, which would leave the record carrying BOTH an origin and a stale marker)", async () => {
    const adoptedOrigin = { sourceId: "netbox-2", externalId: "device:42", syncedAt: 5000 };
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      // Form opens on a KEPT server: marker present, no origin.
      servers: [makeServer({ formerlySynced: MARKER })]
    });

    const onSubmit = await openEditForm(ctx);

    // A re-added source syncs and ADOPTS this record while the form is open:
    // it trades the marker for real ownership (see syncEngine's adoption
    // branch, which writes `formerlySynced: undefined` alongside the origin).
    await ctx.core.addOrUpdateServer({
      ...makeServer({ origin: adoptedOrigin }),
      formerlySynced: undefined
    });
    addOrUpdateServer.mockClear();

    await onSubmit(RENAME);

    const stored = ctx.core.getServer("srv-1");
    // The kill check: reattaching from `existing` puts the consumed marker
    // back, producing a record with an `origin` AND a marker — inert by the
    // engine's `origin === undefined` clause, but a false claim about the
    // record's history that the UI will happily show.
    expect(stored?.formerlySynced).toBeUndefined();
    // The adoption's ownership survives the edit (the P1 origin rule).
    expect(stored?.origin).toEqual(adoptedOrigin);
  });
});

/**
 * REVIEW FINDING (P2) — the END-TO-END consequence of the shared ownership
 * rule, across the two layers that used to disagree about it. Each test drives
 * the real Edit form's onSubmit, reads back the record that was actually
 * persisted, and then hands THAT record to the real SilentAuthSshFactory with
 * the same profile the save saw. Both findings on this branch existed because
 * a fix was verified at one layer while another still disagreed, so neither
 * leg is asserted on its own here.
 */
describe("nexus.server.edit → connect — a profile owns only what it supplies", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registeredCommands.clear();
    mockWebviewFormPanelOpen.mockReset();
    mockWebviewFormPanelOpen.mockReturnValue({ dispose: vi.fn(), onDidDispose: vi.fn() });
  });

  async function submitEdit(ctx: CommandContext, values: Record<string, unknown>): Promise<void> {
    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.edit")!("srv-1");
    const call = mockWebviewFormPanelOpen.mock.calls.at(-1)!;
    const options = call[2] as { onSubmit: (v: Record<string, unknown>) => Promise<void> };
    await options.onSubmit(values);
  }

  /** Resolves `server` the way a real connection would, and reports the
   *  ServerConfig the SSH connector was actually handed. */
  async function resolveForConnect(server: ServerConfig, profiles: AuthProfile[]): Promise<ServerConfig> {
    const connection = {
      openShell: vi.fn(), openDirectTcp: vi.fn(), openSftp: vi.fn(), exec: vi.fn(),
      requestForwardIn: vi.fn(), cancelForwardIn: vi.fn(),
      onTcpConnection: vi.fn().mockReturnValue(() => {}), onClose: vi.fn().mockReturnValue(() => {}),
      getBanner: vi.fn().mockReturnValue(undefined), dispose: vi.fn()
    };
    const connector = { connect: vi.fn(async (_server: ServerConfig) => connection) };
    const vault = { get: vi.fn(async () => undefined), store: vi.fn(async () => {}), delete: vi.fn(async () => {}) };
    const prompt = { prompt: vi.fn(async () => ({ password: "typed", save: false })) };
    const factory = new SilentAuthSshFactory(
      connector as never,
      vault as never,
      prompt as never,
      undefined,
      (id: string) => profiles.find((p) => p.id === id)
    );
    await factory.connect(server);
    return connector.connect.mock.calls[0][0];
  }

  it("saves AND then connects with the username you typed under a profile whose own username is blank (kills the save reverting it, and kills the connect overwriting it with the profile's whitespace)", async () => {
    // Reachable only through an imported backup — validateAuthProfile checks
    // length, not content, while the profile editor trims and refuses blanks.
    const blank: AuthProfile = { id: "ap-blank", name: "Imported", username: "   ", authType: "password" };
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      authProfiles: [blank],
      servers: [makeServer({ username: "stored-user", authType: "password", authProfileId: "ap-blank" })]
    });

    // The form leaves Username editable for this profile (it fills nothing
    // there), so this is a legitimate edit, not a mirror echo.
    await submitEdit(ctx, {
      name: "Server 1",
      host: "example.com",
      port: 22,
      username: "edited-user",
      authType: "password",
      authProfileId: "ap-blank"
    });

    const saved = addOrUpdateServer.mock.calls.at(-1)![0] as ServerConfig;
    expect(saved.username).toBe("edited-user");
    expect(saved.authProfileId).toBe("ap-blank");

    // ...and the connection uses it, rather than the profile's whitespace.
    const resolved = await resolveForConnect(saved, [blank]);
    expect(resolved.username).toBe("edited-user");
  });

  it("saves AND then connects with the key path you chose under a key profile that carries none, while the auth type the profile does supply still comes from the profile", async () => {
    const keyless: AuthProfile = { id: "ap-key", name: "Shared Key", username: "keyuser", authType: "key" };
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      authProfiles: [keyless],
      // The server's own stored auth type is password — so a connect config
      // that reads "key" can only have come from the profile, and a stored
      // record that reads "key" would mean the mirror echo leaked into the
      // record.
      servers: [makeServer({ username: "stored-user", authType: "password", authProfileId: "ap-key" })]
    });

    await submitEdit(ctx, {
      name: "Server 1",
      host: "example.com",
      port: 22,
      username: "keyuser", // read-only echo of the profile's username
      authType: "key", // read-only echo of the profile's auth type
      keyPath: "/home/me/.ssh/chosen", // editable: this profile has no key path
      authProfileId: "ap-key"
    });

    const saved = addOrUpdateServer.mock.calls.at(-1)![0] as ServerConfig;
    expect(saved.keyPath).toBe("/home/me/.ssh/chosen");
    // The two keys the profile DOES supply keep the server's own stored values
    // underneath the link, so unlinking later restores what it always had.
    expect(saved.username).toBe("stored-user");
    expect(saved.authType).toBe("password");

    const resolved = await resolveForConnect(saved, [keyless]);
    expect(resolved.keyPath).toBe("/home/me/.ssh/chosen");
    expect(resolved.username).toBe("keyuser");
    expect(resolved.authType).toBe("key");
  });
});

describe("nexus.server.edit — record+secret mutation locking (FINDING 2, P2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registeredCommands.clear();
    mockWebviewFormPanelOpen.mockReset();
    mockWebviewFormPanelOpen.mockReturnValue({ dispose: vi.fn(), onDidDispose: vi.fn() });
  });

  async function submitEdit(
    ctx: CommandContext,
    values: Record<string, unknown>
  ): Promise<void> {
    registerServerCommands(ctx);
    const editCmd = registeredCommands.get("nexus.server.edit");
    expect(editCmd).toBeDefined();

    await editCmd!("srv-1");

    expect(mockWebviewFormPanelOpen).toHaveBeenCalled();
    const call = mockWebviewFormPanelOpen.mock.calls.at(-1)!;
    const options = call[2] as { onSubmit: (v: Record<string, unknown>) => Promise<void> };
    await options.onSubmit(values);
  }

  function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  it("queues nexus.server.edit's record+proxy-secret mutation behind an in-flight locked backup capture, so the captured server record and its proxy password are a consistent pre-edit pair (kills the unlocked torn pair: new proxy config paired with the old proxy password, or the reverse)", async () => {
    const { ctx, addOrUpdateServer, secretStore } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ proxy: LOCK_TEST_PRIOR_PROXY })],
      initialSecrets: { [proxyPasswordSecretKey("srv-1", LOCK_TEST_PRIOR_PROXY)]: "old-proxy-pw" }
    });

    // Same call-ordering spy as test/unit/configMutationLockRace.test.ts —
    // logs when each acquirer's body actually starts/finishes RUNNING
    // (not merely when it's called) while still delegating to the real
    // AsyncMutex, so this exercises the genuine production lock, not a
    // test double.
    const events: string[] = [];
    const labels = ["capture", "edit"];
    let nextLabel = 0;
    const realRunExclusive = AsyncMutex.prototype.runExclusive;
    vi.spyOn(configMutationLock, "runExclusive").mockImplementation(function (
      this: AsyncMutex,
      fn: () => Promise<unknown>
    ) {
      const label = labels[nextLabel] ?? `call-${nextLabel}`;
      nextLabel++;
      return realRunExclusive.call(this, async () => {
        events.push(`${label}:start`);
        try {
          return await fn();
        } finally {
          events.push(`${label}:end`);
        }
      });
    } as typeof configMutationLock.runExclusive);

    // Stand-in for captureBackupStateForExport's own locked span (see
    // configCommands.ts): takes a fresh server snapshot immediately on
    // acquiring the lock, THEN reads that server's proxy-password secret —
    // gated here so the test controls exactly when the read happens.
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const capturePromise = configMutationLock.runExclusive(async () => {
      const server = ctx.core.getServer("srv-1")!;
      await gate;
      // The pre-edit record's proxy endpoint decides which saved password belongs to it.
      const proxyPw = await ctx.secretVault!.get(currentProxyPasswordSecretKey(server)!);
      return { server, proxyPw };
    });

    await delay(10);
    expect(events).toEqual(["capture:start"]);

    // Start a full nexus.server.edit submit — new proxy config AND a
    // rotated proxy password — while the capture is still mid-flight
    // (blocked on the gate).
    const editPromise = submitEdit(ctx, {
      name: "Server 1",
      host: "example.com",
      port: 22,
      username: "dev",
      authType: "password",
      proxyType: "socks5",
      proxySocks5Host: "proxy.example.com",
      proxySocks5Port: 1080,
      proxySocks5Username: "proxyuser",
      proxySocks5Password: "new-proxy-pw"
    });

    // Give the edit's UI-free onSubmit body time to reach its own
    // configMutationLock.runExclusive call — it must queue there, not run
    // its record+secret writes ahead of the still-in-flight capture.
    await delay(10);
    expect(events).toEqual(["capture:start"]);
    expect(addOrUpdateServer).not.toHaveBeenCalled();
    expect(secretStore).not.toHaveBeenCalled();

    // Release the capture's gated read — its critical section can now
    // finish and hand the lock to the queued edit.
    releaseGate();
    const captured = await capturePromise;
    await editPromise;

    expect(events).toEqual(["capture:start", "capture:end", "edit:start", "edit:end"]);

    // The captured pair is CONSISTENT: the server record captured is the
    // PRE-edit one (no proxy config yet), and the secret captured alongside
    // it is that SAME pre-edit generation's password ("old-proxy-pw") —
    // never the pre-edit record paired with the rotated password. If
    // FINDING 2's fix were reverted (addOrUpdateServer + syncProxyPasswordSecret
    // run unlocked, back-to-back, outside configMutationLock), the edit
    // would run to completion immediately after being invoked — well
    // before the capture's gate is ever released — so by the time the
    // gate opens and the capture finally reads the vault, it would read
    // back "new-proxy-pw" instead: a torn pair this assertion catches.
    expect(captured.server.proxy).toEqual(LOCK_TEST_PRIOR_PROXY);
    expect(captured.proxyPw).toBe("old-proxy-pw");

    // The edit itself was never blocked forever — once the lock freed up
    // it proceeded and took effect: record and secret both reflect the
    // new generation.
    const saved = addOrUpdateServer.mock.calls[0][0] as ServerConfig;
    expect(saved.proxy).toEqual({ type: "socks5", host: "proxy.example.com", port: 1080, username: "proxyuser" });
    // Stored under the NEW endpoint's key; the old endpoint's key is untouched here.
    expect(secretStore).toHaveBeenCalledWith(
      proxyPasswordSecretKey("srv-1", { type: "socks5", host: "proxy.example.com", port: 1080, username: "proxyuser" }),
      "new-proxy-pw"
    );
  });

  it("restores the prior server record and the prior proxy-secret value when syncProxyPasswordSecret rejects after addOrUpdateServer already committed the new record, and surfaces the failure (kills committed-record-with-old-secret leftover)", async () => {
    const priorProxy = { type: "socks5" as const, host: "old-proxy.example.com", port: 1080, username: "proxyuser" };
    const { ctx, addOrUpdateServer, secretStore } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ proxy: priorProxy })],
      initialSecrets: {
        // A password previously saved for the endpoint this edit switches TO (the key the save writes),
        // and the one saved for the endpoint it leaves, which the edit must never touch.
        [NEW_ENDPOINT_KEY]: "old-proxy-pw",
        [proxyPasswordSecretKey("srv-1", { type: "socks5", host: "old-proxy.example.com", port: 1080, username: "proxyuser" })]: "prior-endpoint-pw"
      }
    });

    // syncProxyPasswordSecret's store call for the NEW proxy password fails —
    // e.g. the OS keychain rejected the write. Only the first store call
    // (the failing one) is intercepted; the rollback's restoring store call
    // just after uses the harness's normal (succeeding) behavior.
    secretStore.mockRejectedValueOnce(new Error("keychain unavailable"));

    await expect(
      submitEdit(ctx, {
        name: "Server 1",
        host: "example.com",
        port: 22,
        username: "dev",
        authType: "password",
        proxyType: "socks5",
        proxySocks5Host: "new-proxy.example.com", // proxy host CHANGED
        proxySocks5Port: 1080,
        proxySocks5Username: "proxyuser",
        proxySocks5Password: "new-proxy-pw"
      })
    ).rejects.toThrow(/changes were not saved/i);

    // Kill check: a wrong implementation that only surfaces the failure
    // without restoring would leave the NEW record (new-proxy.example.com)
    // committed in core — this assertion fails against that implementation
    // because the surviving record's proxy host would read "new-proxy.example.com"
    // instead of the prior "old-proxy.example.com".
    expect(addOrUpdateServer).toHaveBeenCalledTimes(2);
    const finalRecord = ctx.core.getServer("srv-1");
    expect(finalRecord?.proxy).toEqual(priorProxy);

    // Kill check: a wrong implementation that restores the record but never
    // restores the vault would leave the rotated "new-proxy-pw" behind (the
    // failed store call notwithstanding, a partial-write vault could still
    // have latched it) or leave the key deleted — either way this would not
    // read back the prior "old-proxy-pw".
    const finalSecret = await ctx.secretVault!.get(NEW_ENDPOINT_KEY);
    expect(finalSecret).toBe("old-proxy-pw");
    // The endpoint the edit was leaving is never touched, so a rollback finds its own password.
    expect(await ctx.secretVault!.get(proxyPasswordSecretKey("srv-1", priorProxy))).toBe("prior-endpoint-pw");
  });

  it("(FINDING 1, P2) restores the LIVE record committed between form-open and lock acquisition, not the stale form-open snapshot, when the secret write then fails", async () => {
    const { ctx, secretStore } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer()],
      initialSecrets: {}
    });

    registerServerCommands(ctx);
    const editCmd = registeredCommands.get("nexus.server.edit");
    expect(editCmd).toBeDefined();

    // Open the edit form — this synchronously captures `existing` as
    // today's "Server 1" / "example.com" record.
    await editCmd!("srv-1");
    expect(mockWebviewFormPanelOpen).toHaveBeenCalled();
    const call = mockWebviewFormPanelOpen.mock.calls.at(-1)!;
    const options = call[2] as { onSubmit: (v: Record<string, unknown>) => Promise<void> };

    // Simulate a DIFFERENT edit committing while this form is still open —
    // e.g. another submission, or an inventory sync — landing between
    // form-open and this submission reaching the lock.
    const intervening = makeServer({ name: "Intervening Name", host: "intervening.example.com" });
    await ctx.core.addOrUpdateServer(intervening);

    // Now the proxy-secret write for THIS (stale) submission fails.
    secretStore.mockRejectedValueOnce(new Error("keychain unavailable"));

    await expect(
      options.onSubmit({
        name: "Server 1",
        host: "example.com",
        port: 22,
        username: "dev",
        authType: "password",
        proxyType: "socks5",
        proxySocks5Host: "new-proxy.example.com",
        proxySocks5Port: 1080,
        proxySocks5Username: "proxyuser",
        proxySocks5Password: "new-proxy-pw"
      })
    ).rejects.toThrow(/changes were not saved/i);

    // Kill check: the original implementation captured `priorRecord =
    // existing` (the form-open snapshot) instead of reading
    // ctx.core.getServer(existing.id) inside the lock. Against that
    // implementation, the rollback would restore "Server 1" /
    // "example.com" here, silently erasing the intervening edit. This
    // assertion only passes when the rollback restored the INTERVENING
    // live record instead.
    const finalRecord = ctx.core.getServer("srv-1");
    expect(finalRecord?.name).toBe("Intervening Name");
    expect(finalRecord?.host).toBe("intervening.example.com");
  });

  it("(FINDING 1, P2) removes the record it just created rather than resurrecting the form-open snapshot, when the live record was deleted between form-open and lock acquisition", async () => {
    const { ctx, removeServer, secretStore } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer()],
      initialSecrets: {}
    });

    registerServerCommands(ctx);
    const editCmd = registeredCommands.get("nexus.server.edit");
    expect(editCmd).toBeDefined();

    await editCmd!("srv-1");
    expect(mockWebviewFormPanelOpen).toHaveBeenCalled();
    const call = mockWebviewFormPanelOpen.mock.calls.at(-1)!;
    const options = call[2] as { onSubmit: (v: Record<string, unknown>) => Promise<void> };

    // `existing` has already been captured (as "Server 1") synchronously
    // inside editCmd, above. Simulate the record being deleted by
    // something else before this submission reaches the lock: the very
    // next ctx.core.getServer call — the live-record read taken inside
    // the lock, right before this generation's write — returns undefined,
    // as if a concurrent nexus.server.remove had already run.
    vi.mocked(ctx.core.getServer).mockReturnValueOnce(undefined);

    secretStore.mockRejectedValueOnce(new Error("keychain unavailable"));

    await expect(
      options.onSubmit({
        name: "Server 1",
        host: "example.com",
        port: 22,
        username: "dev",
        authType: "password",
        proxyType: "socks5",
        proxySocks5Host: "new-proxy.example.com",
        proxySocks5Port: 1080,
        proxySocks5Username: "proxyuser",
        proxySocks5Password: "new-proxy-pw"
      })
    ).rejects.toThrow(/changes were not saved/i);

    // Kill check: the original implementation would unconditionally call
    // addOrUpdateServer(priorRecord) where priorRecord is the form-open
    // `existing` snapshot — resurrecting "Server 1" even though it was
    // deleted mid-flight, and never calling removeServer at all. This
    // assertion fails against that implementation.
    expect(removeServer).toHaveBeenCalledWith("srv-1");
    const finalRecord = ctx.core.getServer("srv-1");
    expect(finalRecord).toBeUndefined();
  });

  it("(FINDING 2, P2) merges a concurrent rename onto the pre-submission record instead of leaving the whole rejected submission live, when that rename commits while the proxy-secret write is still pending (kills skip-whole-record: the failed edit's new proxy endpoint must NOT survive)", async () => {
    const { ctx, secretStore } = setupHarness({
      profiles: [],
      activeTunnels: [],
      // No proxy configured pre-edit — this is the value the merge must
      // fall back to for the (untouched-by-the-concurrent-rename) proxy
      // field once this submission's own write is rejected.
      servers: [makeServer({ host: "example.com" })],
      initialSecrets: {}
    });

    registerServerCommands(ctx);
    const editCmd = registeredCommands.get("nexus.server.edit");
    expect(editCmd).toBeDefined();

    await editCmd!("srv-1");
    expect(mockWebviewFormPanelOpen).toHaveBeenCalled();
    const call = mockWebviewFormPanelOpen.mock.calls.at(-1)!;
    const options = call[2] as { onSubmit: (v: Record<string, unknown>) => Promise<void> };

    // Gate the secret write so a concurrent, unlocked command (simulating
    // nexus.server.rename, which does not take configMutationLock) can
    // commit its own addOrUpdateServer call for this SAME server id
    // between this submission's addOrUpdateServer(updated) and the
    // rejection reaching the rollback's catch block.
    let rejectSecretWrite!: (err: unknown) => void;
    secretStore.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectSecretWrite = reject; })
    );

    const submitPromise = options.onSubmit({
      name: "Server 1",
      // A new host, distinct from the pre-edit "example.com", so a
      // successful merge (falling back to liveRecord for fields the
      // concurrent rename never touched) is distinguishable from a
      // skip-whole-record implementation (which would leave this
      // rejected submission's new host live).
      host: "rejected-edit-host.example.com",
      port: 22,
      username: "dev",
      authType: "password",
      proxyType: "socks5",
      proxySocks5Host: "new-proxy.example.com",
      proxySocks5Port: 1080,
      proxySocks5Username: "proxyuser",
      proxySocks5Password: "new-proxy-pw"
    });

    // Let onSubmit's own addOrUpdateServer(updated) land and its
    // syncProxyPasswordSecret call reach the gated secret write.
    await delay(10);

    // Simulate nexus.server.rename committing while the secret write is
    // still pending — an unlocked addOrUpdateServer call for the same id
    // that only touches `name`, leaving this (about-to-be-rejected)
    // submission's host/proxy fields as they were.
    const renamed = { ...ctx.core.getServer("srv-1")!, name: "Renamed By Concurrent Command" };
    await ctx.core.addOrUpdateServer(renamed);

    rejectSecretWrite(new Error("keychain unavailable"));

    await expect(submitPromise).rejects.toThrow(/changes were not saved/i);

    // Kill check 1 (skip-whole-record): a pre-FINDING-2 implementation
    // detects the divergence (name changed) and skips the record entirely,
    // leaving THIS rejected submission's host and proxy live even though
    // its proxy secret write just failed and was rolled back — a
    // mismatched pair (new proxy endpoint, old/rolled-back secret). The
    // merge must instead fall both fields back to the pre-submission
    // liveRecord, since the concurrent rename never touched them.
    const finalRecord = ctx.core.getServer("srv-1");
    expect(finalRecord?.host).toBe("example.com");
    expect(finalRecord?.proxy).toBeUndefined();

    // Kill check 2 (wholesale restore): a pre-FINDING-1/2 implementation
    // that unconditionally restores `liveRecord` on any secret-write
    // failure would erase the concurrent rename outright. The merge must
    // keep the concurrently-changed field (name) live.
    expect(finalRecord?.name).toBe("Renamed By Concurrent Command");
  });

  it("(FINDING 1, P2) captures the written snapshot BEFORE addOrUpdateServer's own persist is issued, so an in-place mutation landing DURING that pending save is not silently baked into the comparison snapshot (kills the post-await clone: a rename committed mid-persist would otherwise be wiped by a wrongful full restore)", async () => {
    const { ctx, addOrUpdateServer, secretStore } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ host: "example.com" })],
      initialSecrets: {}
    });

    registerServerCommands(ctx);
    const editCmd = registeredCommands.get("nexus.server.edit");
    expect(editCmd).toBeDefined();

    await editCmd!("srv-1");
    expect(mockWebviewFormPanelOpen).toHaveBeenCalled();
    const call = mockWebviewFormPanelOpen.mock.calls.at(-1)!;
    const options = call[2] as { onSubmit: (v: Record<string, unknown>) => Promise<void> };

    // Gate addOrUpdateServer's OWN internal persist — mirrors the real
    // NexusCore.addOrUpdateServer, which installs `updated` into the live
    // servers map SYNCHRONOUSLY (this.servers.set(next.id, next)) and only
    // THEN awaits repository.saveServers(...). While that save is still
    // pending, a concurrent in-place mutator (e.g. _renameFolderPath
    // rewriting `.group`, or here a rename touching `.name`) can land on
    // the very same object reference this submission just installed —
    // before serverCommands.ts ever regains control from
    // `await ctx.core.addOrUpdateServer(updated)`.
    const realInstall = addOrUpdateServer.getMockImplementation()!;
    let resolveAdd!: () => void;
    let installedRecord: ServerConfig | undefined;
    addOrUpdateServer.mockImplementationOnce((server: ServerConfig) => {
      // Run the harness's real (synchronous) install so ctx.core.getServer
      // genuinely reflects `server` as live from this point on — mirrors
      // `this.servers.set(next.id, next)` running synchronously before the
      // real addOrUpdateServer awaits repository.saveServers(...). Only the
      // PROMISE this mock returns to serverCommands.ts is deferred, standing
      // in for that still-pending repository write.
      void realInstall(server);
      installedRecord = server;
      return new Promise<void>((resolve) => {
        resolveAdd = resolve;
      });
    });

    const submitPromise = options.onSubmit({
      name: "Server 1",
      host: "example.com",
      port: 22,
      username: "dev",
      authType: "password",
      proxyType: "socks5",
      proxySocks5Host: "new-proxy.example.com",
      proxySocks5Port: 1080,
      proxySocks5Username: "proxyuser",
      proxySocks5Password: "new-proxy-pw"
    });

    // Let onSubmit reach `await ctx.core.addOrUpdateServer(updated)` — the
    // gated mock above installs the record and then blocks, standing in
    // for the still-pending repository.saveServers(...) call.
    await delay(10);
    expect(installedRecord).toBeDefined();

    // Simulate a concurrent in-place rename landing on the very object this
    // submission just installed, WHILE addOrUpdateServer's own persist is
    // still pending — i.e. before serverCommands.ts has captured anything
    // at all about this generation.
    installedRecord!.name = "Renamed Mid-Persist";

    // Arm the proxy-secret write to fail once addOrUpdateServer resumes,
    // then let addOrUpdateServer's pending persist resolve.
    secretStore.mockRejectedValueOnce(new Error("keychain unavailable"));
    resolveAdd();

    await expect(submitPromise).rejects.toThrow(/changes were not saved/i);

    // Kill check: a post-await snapshot (`cloneServerConfig(updated)` taken
    // AFTER `await ctx.core.addOrUpdateServer(updated)` resolves) would
    // clone the object AFTER the in-place mutation above already landed on
    // it — its `.name` already reads "Renamed Mid-Persist" at clone time.
    // That clone then trivially matches the (identically mutated) live
    // record, so the rollback wrongly concludes "nothing concurrent
    // touched it since this submission's write" and fully restores the
    // PRE-edit liveRecord — silently erasing the rename. Capturing the
    // snapshot BEFORE addOrUpdateServer is ever called means it reflects
    // only what this submission itself set out to write, so the mutation
    // is correctly detected as a divergence and the rename survives
    // (merged in per FINDING 2, keeping this rejected submission's other
    // fields off the live record).
    const finalRecord = ctx.core.getServer("srv-1");
    expect(finalRecord?.name).toBe("Renamed Mid-Persist");
    // And FINDING 2's merge correctly discarded this now-rejected
    // submission's proxy write for the field the mutation never touched.
    expect(finalRecord?.proxy).toBeUndefined();
  });

  it("(P2, edit-rollback reference-sharing review) leaves a concurrent IN-PLACE mutation of the live record intact when the submission enabled openFileExplorerOnFirstConnect — comparing against a live shared reference would trivially 'match' any mutation applied to it (kills the shared-reference comparison: reverted to `serverConfigsEqual(currentRecord, updated)`, this test fails)", async () => {
    const { ctx, secretStore } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ group: "orig-group" })],
      initialSecrets: {}
    });

    registerServerCommands(ctx);
    const editCmd = registeredCommands.get("nexus.server.edit");
    expect(editCmd).toBeDefined();

    await editCmd!("srv-1");
    expect(mockWebviewFormPanelOpen).toHaveBeenCalled();
    const call = mockWebviewFormPanelOpen.mock.calls.at(-1)!;
    const options = call[2] as { onSubmit: (v: Record<string, unknown>) => Promise<void> };

    // Gate the proxy-secret write so a concurrent in-place mutation can
    // land on the live record while it's still pending.
    let rejectSecretWrite!: (err: unknown) => void;
    secretStore.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectSecretWrite = reject; })
    );

    const submitPromise = options.onSubmit({
      name: "Server 1",
      host: "example.com",
      port: 22,
      username: "dev",
      authType: "password",
      // Enabling this flag is what makes NexusCore.addOrUpdateServer store
      // the submitted `updated` object BY REFERENCE (its `next = server`
      // branch, see src/core/nexusCore.ts) — the harness's addOrUpdateServer
      // mock mirrors that by pushing the exact `server` argument into the
      // snapshot array. Required to reproduce the shared-reference hazard.
      openFileExplorerOnFirstConnect: true,
      proxyType: "socks5",
      proxySocks5Host: "new-proxy.example.com",
      proxySocks5Port: 1080,
      proxySocks5Username: "proxyuser",
      proxySocks5Password: "new-proxy-pw"
    });

    // Let onSubmit's own addOrUpdateServer(updated) land — `updated` is now
    // the exact object sitting in the (mock) servers map — and let
    // syncProxyPasswordSecret reach the gated write.
    await delay(10);

    // Simulate a concurrent in-place mutation of the LIVE record — exactly
    // what NexusCore._renameFolderPath does in production: it rewrites
    // `.group` on whatever object is already sitting in the servers map,
    // without replacing the object reference (see
    // src/core/nexusCore.ts:_renameFolderPath). Because addOrUpdateServer
    // stored `updated` itself (not a clone) when the flag is enabled, this
    // mutates the SAME object the onSubmit closure still holds as `updated`.
    const live = ctx.core.getServer("srv-1")!;
    live.group = "renamed-group";

    rejectSecretWrite(new Error("keychain unavailable"));

    await expect(submitPromise).rejects.toThrow(/changes were not saved/i);

    // Kill check: against a reverted implementation that compares
    // `serverConfigsEqual(currentRecord, updated)` — instead of a detached
    // snapshot captured right after the persist — `currentRecord` and
    // `updated` are literally the SAME object here, so the in-place
    // mutation above changed both comparands identically and the equality
    // check trivially holds no matter what changed. The rollback would then
    // wrongly conclude "still owned by this submission" and restore the
    // PRE-edit liveRecord (group: "orig-group"), silently erasing the
    // concurrent rename. This assertion only passes when the rollback
    // compared against a DETACHED snapshot instead and correctly left the
    // concurrently-renamed record alone.
    const finalRecord = ctx.core.getServer("srv-1");
    expect(finalRecord?.group).toBe("renamed-group");
  });

  it("(FINDING 1, P2) still restores the prior record when nothing concurrent touched it (no-concurrent-change case stays green)", async () => {
    const { ctx, secretStore } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer()],
      initialSecrets: {}
    });

    secretStore.mockRejectedValueOnce(new Error("keychain unavailable"));

    await expect(
      submitEdit(ctx, {
        name: "Server 1",
        host: "example.com",
        port: 22,
        username: "dev",
        authType: "password",
        proxyType: "socks5",
        proxySocks5Host: "new-proxy.example.com",
        proxySocks5Port: 1080,
        proxySocks5Username: "proxyuser",
        proxySocks5Password: "new-proxy-pw"
      })
    ).rejects.toThrow(/changes were not saved/i);

    const finalRecord = ctx.core.getServer("srv-1");
    expect(finalRecord?.host).toBe("example.com");
    expect(finalRecord?.proxy).toBeUndefined();
  });

  it("(FINDINGS 2+3, P2) restores the displaced owner's auto-open flag when enabling it elsewhere is rolled back after a failed secret write (kills owner-left-cleared)", async () => {
    const serverA = makeServer({ id: "srv-1", name: "Server A" });
    const serverB = makeServer({ id: "srv-2", name: "Server B", openFileExplorerOnFirstConnect: true });
    const { ctx, secretStore } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [serverA, serverB],
      initialSecrets: {}
    });

    secretStore.mockRejectedValueOnce(new Error("keychain unavailable"));

    await expect(
      submitEdit(ctx, {
        name: "Server A",
        host: "example.com",
        port: 22,
        username: "dev",
        authType: "password",
        openFileExplorerOnFirstConnect: true,
        proxyType: "socks5",
        proxySocks5Host: "new-proxy.example.com",
        proxySocks5Port: 1080,
        proxySocks5Username: "proxyuser",
        proxySocks5Password: "new-proxy-pw"
      })
    ).rejects.toThrow(/changes were not saved/i);

    // Kill check: without capturing/restoring the displaced owner, B stays
    // cleared here — addOrUpdateServer(updated for A) clears B's flag as a
    // side effect of enforcing single ownership, and the rollback (before
    // this fix) only ever restored A's own prior record, never touching B.
    // This assertion fails against that implementation because B's flag
    // would read undefined instead of true.
    const finalA = ctx.core.getServer("srv-1");
    const finalB = ctx.core.getServer("srv-2");
    expect(finalB?.openFileExplorerOnFirstConnect).toBe(true);
    // A is back to its own prior (pre-submission) state: it never owned
    // the flag before this failed submission tried to claim it.
    expect(finalA?.openFileExplorerOnFirstConnect).toBeUndefined();
  });

  it("(FINDINGS 2+3, P2 — sanity) a successful edit that enables the flag leaves the previous owner cleared, as intended (unchanged existing behavior)", async () => {
    const serverA = makeServer({ id: "srv-1", name: "Server A" });
    const serverB = makeServer({ id: "srv-2", name: "Server B", openFileExplorerOnFirstConnect: true });
    const { ctx } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [serverA, serverB],
      initialSecrets: {}
    });

    await submitEdit(ctx, {
      name: "Server A",
      host: "example.com",
      port: 22,
      username: "dev",
      authType: "password",
      openFileExplorerOnFirstConnect: true
    });

    const finalA = ctx.core.getServer("srv-1");
    const finalB = ctx.core.getServer("srv-2");
    expect(finalA?.openFileExplorerOnFirstConnect).toBe(true);
    expect(finalB?.openFileExplorerOnFirstConnect).toBeUndefined();
  });

  it("(FINDING 1, P2) a rename committed while the pre-write proxy-secret vault.get is still pending survives as the rollback's merge baseline, instead of the rollback restoring the stale pre-rename record (kills baseline-before-vault-read)", async () => {
    const { ctx, secretStore } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ host: "example.com" })],
      initialSecrets: {}
    });

    registerServerCommands(ctx);
    const editCmd = registeredCommands.get("nexus.server.edit");
    expect(editCmd).toBeDefined();

    await editCmd!("srv-1");
    expect(mockWebviewFormPanelOpen).toHaveBeenCalled();
    const call = mockWebviewFormPanelOpen.mock.calls.at(-1)!;
    const options = call[2] as { onSubmit: (v: Record<string, unknown>) => Promise<void> };

    // Gate the pre-write proxy-secret vault.get (the priorSecretValue
    // capture) so a concurrent rename can commit while it's still pending —
    // exactly the window FINDING 1 closes by moving liveRecord's capture to
    // AFTER this await instead of before it.
    let resolveGet!: (value: string | undefined) => void;
    ctx.secretVault!.get = vi.fn(
      () => new Promise<string | undefined>((resolve) => { resolveGet = resolve; })
    );

    const submitPromise = options.onSubmit({
      name: "Server 1",
      host: "example.com",
      port: 22,
      username: "dev",
      authType: "password",
      proxyType: "socks5",
      proxySocks5Host: "new-proxy.example.com",
      proxySocks5Port: 1080,
      proxySocks5Username: "proxyuser",
      proxySocks5Password: "new-proxy-pw"
    });

    // Let onSubmit's body reach the gated vault.get and block there.
    await delay(10);
    expect(ctx.secretVault!.get).toHaveBeenCalled();

    // Simulate nexus.server.rename committing while THIS vault.get is still
    // pending — it doesn't take configMutationLock (see the FINDING 1
    // comment at the call site), so it can land here.
    const renamed = { ...ctx.core.getServer("srv-1")!, name: "Renamed Mid-Vault-Read" };
    await ctx.core.addOrUpdateServer(renamed);

    // Now let the gated vault.get resolve and arm the secret write to fail,
    // forcing the rollback to run.
    secretStore.mockRejectedValueOnce(new Error("keychain unavailable"));
    resolveGet(undefined);

    await expect(submitPromise).rejects.toThrow(/changes were not saved/i);

    // Kill check: against the pre-fix ordering (liveRecord captured BEFORE
    // the vault.get await), liveRecord would have snapshotted "Server 1" —
    // the name still on screen before the rename landed — and the rollback
    // would restore that stale name here instead. This assertion only
    // passes when liveRecord was captured AFTER the vault-read settled, so
    // it already reflects the concurrent rename.
    const finalRecord = ctx.core.getServer("srv-1");
    expect(finalRecord?.name).toBe("Renamed Mid-Vault-Read");
  });

  it("(FINDING 2, P2) renaming the displaced owner while the proxy-secret write is still pending still restores its auto-open flag, merged onto the concurrent rename rather than skipped outright (kills all-or-nothing displaced-owner restore)", async () => {
    const serverA = makeServer({ id: "srv-1", name: "Server A" });
    const serverB = makeServer({ id: "srv-2", name: "Server B", host: "b.example.com", openFileExplorerOnFirstConnect: true });
    const { ctx, secretStore } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [serverA, serverB],
      initialSecrets: {}
    });

    registerServerCommands(ctx);
    const editCmd = registeredCommands.get("nexus.server.edit");
    expect(editCmd).toBeDefined();

    await editCmd!("srv-1");
    expect(mockWebviewFormPanelOpen).toHaveBeenCalled();
    const call = mockWebviewFormPanelOpen.mock.calls.at(-1)!;
    const options = call[2] as { onSubmit: (v: Record<string, unknown>) => Promise<void> };

    // Gate the proxy-secret write so a concurrent rename of the displaced
    // owner (B) can commit while it's still pending.
    let rejectSecretWrite!: (err: unknown) => void;
    secretStore.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectSecretWrite = reject; })
    );

    const submitPromise = options.onSubmit({
      name: "Server A",
      host: "example.com",
      port: 22,
      username: "dev",
      authType: "password",
      openFileExplorerOnFirstConnect: true,
      proxyType: "socks5",
      proxySocks5Host: "new-proxy.example.com",
      proxySocks5Port: 1080,
      proxySocks5Username: "proxyuser",
      proxySocks5Password: "new-proxy-pw"
    });

    // Let addOrUpdateServer(A) land — displacing B's flag — and let
    // syncProxyPasswordSecret reach the gated write.
    await delay(10);

    // Simulate nexus.server.rename committing against B (the displaced
    // owner) while the secret write is still pending — it doesn't take
    // configMutationLock.
    const renamedB = { ...ctx.core.getServer("srv-2")!, name: "Renamed B" };
    await ctx.core.addOrUpdateServer(renamedB);

    rejectSecretWrite(new Error("keychain unavailable"));

    await expect(submitPromise).rejects.toThrow(/changes were not saved/i);

    // Kill check: a whole-record-equality (all-or-nothing) implementation
    // detects the name divergence and skips restoring B's flag entirely —
    // B's flag would read undefined instead of true. The fix restores ONLY
    // the flag onto B's CURRENT (renamed) record instead.
    const finalB = ctx.core.getServer("srv-2");
    expect(finalB?.name).toBe("Renamed B");
    expect(finalB?.openFileExplorerOnFirstConnect).toBe(true);
  });

  it("(FINDING 1, P2) the displaced owner's EXACT-MATCH (unchanged) restore path also skips when another server concurrently claimed the flag while the secret write was still pending (kills exact-match-path blind restore)", async () => {
    const serverA = makeServer({ id: "srv-1", name: "Server A" });
    const serverB = makeServer({ id: "srv-2", name: "Server B", openFileExplorerOnFirstConnect: true });
    const serverC = makeServer({ id: "srv-3", name: "Server C", host: "c.example.com" });
    const { ctx, secretStore } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [serverA, serverB, serverC],
      initialSecrets: {}
    });

    registerServerCommands(ctx);
    const editCmd = registeredCommands.get("nexus.server.edit");
    expect(editCmd).toBeDefined();

    await editCmd!("srv-1");
    expect(mockWebviewFormPanelOpen).toHaveBeenCalled();
    const call = mockWebviewFormPanelOpen.mock.calls.at(-1)!;
    const options = call[2] as { onSubmit: (v: Record<string, unknown>) => Promise<void> };

    // Gate the proxy-secret write so a concurrent command can enable the
    // flag on a THIRD server (C) while it's still pending. B (the displaced
    // owner) itself is never touched — its live record stays byte-for-byte
    // what addOrUpdateServer(A) left it, so the rollback's equality check
    // takes the EXACT-MATCH branch, not the divergent/merge branch.
    let rejectSecretWrite!: (err: unknown) => void;
    secretStore.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectSecretWrite = reject; })
    );

    const submitPromise = options.onSubmit({
      name: "Server A",
      host: "example.com",
      port: 22,
      username: "dev",
      authType: "password",
      openFileExplorerOnFirstConnect: true,
      proxyType: "socks5",
      proxySocks5Host: "new-proxy.example.com",
      proxySocks5Port: 1080,
      proxySocks5Username: "proxyuser",
      proxySocks5Password: "new-proxy-pw"
    });

    // Let addOrUpdateServer(A) land — displacing B's flag — and let
    // syncProxyPasswordSecret reach the gated write.
    await delay(10);

    // Simulate a concurrent command (e.g. another edit) enabling the flag
    // on C while this submission's secret write is still pending — it
    // doesn't take configMutationLock either. Single-owner enforcement in
    // addOrUpdateServer only clears whoever CURRENTLY holds the flag (no
    // one, at this point — B was already cleared), so this cleanly hands
    // the flag to C without touching B.
    await ctx.core.addOrUpdateServer({ ...ctx.core.getServer("srv-3")!, openFileExplorerOnFirstConnect: true });

    rejectSecretWrite(new Error("keychain unavailable"));

    await expect(submitPromise).rejects.toThrow(/changes were not saved/i);

    // Kill check: the pre-fix exact-match branch restores B's flag
    // UNCONDITIONALLY (its currentFlagOwner check only ever guarded the
    // divergent/else branch) — that call would itself clear C's flag via
    // addOrUpdateServer's single-owner enforcement, leaving C cleared and B
    // wrongly restored. The fix hoists the currentFlagOwner check so it
    // guards the exact-match branch too: C, the CURRENT flag owner, keeps
    // it, and B's restore is skipped entirely.
    const finalB = ctx.core.getServer("srv-2");
    const finalC = ctx.core.getServer("srv-3");
    expect(finalC?.openFileExplorerOnFirstConnect).toBe(true);
    expect(finalB?.openFileExplorerOnFirstConnect).toBeUndefined();
  });

  it("runs the editor's record + proxy-secret transaction inside one server batch, so housekeeping settles only after any rollback", async () => {
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [makeServer()], initialSecrets: {} });
    registerServerCommands(ctx);
    const editCmd = registeredCommands.get("nexus.server.edit");
    await editCmd!("srv-1");
    const options = mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as { onSubmit: (v: Record<string, unknown>) => Promise<void> };
    await options.onSubmit({ name: "Server 1", host: "example.com", port: 22, username: "dev", authType: "password" });
    expect((ctx.core as unknown as { runServerBatch: ReturnType<typeof vi.fn> }).runServerBatch).toHaveBeenCalledTimes(1);
  });

  it("(FINDING 3, P2) a server removed concurrently while the proxy-secret restore is pending stays removed, and the vault ends up with no proxy-secret key for its id, instead of an unconditional restore recreating an orphaned secret (kills unconditional restore)", async () => {
    const priorProxy = { type: "socks5" as const, host: "old-proxy.example.com", port: 1080, username: "proxyuser" };
    const { ctx, secretStore } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ proxy: priorProxy })],
      initialSecrets: {
        // A password previously saved for the endpoint this edit switches TO (the key the save writes),
        // and the one saved for the endpoint it leaves, which the edit must never touch.
        [NEW_ENDPOINT_KEY]: "old-proxy-pw",
        [proxyPasswordSecretKey("srv-1", { type: "socks5", host: "old-proxy.example.com", port: 1080, username: "proxyuser" })]: "prior-endpoint-pw"
      }
    });

    registerServerCommands(ctx);
    const editCmd = registeredCommands.get("nexus.server.edit");
    expect(editCmd).toBeDefined();

    await editCmd!("srv-1");
    expect(mockWebviewFormPanelOpen).toHaveBeenCalled();
    const call = mockWebviewFormPanelOpen.mock.calls.at(-1)!;
    const options = call[2] as { onSubmit: (v: Record<string, unknown>) => Promise<void> };

    // Gate the proxy-secret write so a concurrent nexus.server.remove can
    // land against this same server id while it's still pending.
    let rejectSecretWrite!: (err: unknown) => void;
    secretStore.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectSecretWrite = reject; })
    );

    const submitPromise = options.onSubmit({
      name: "Server 1",
      host: "example.com",
      port: 22,
      username: "dev",
      authType: "password",
      proxyType: "socks5",
      proxySocks5Host: "new-proxy.example.com",
      proxySocks5Port: 1080,
      proxySocks5Username: "proxyuser",
      proxySocks5Password: "new-proxy-pw"
    });

    // Let addOrUpdateServer(updated) land and syncProxyPasswordSecret reach
    // the gated write.
    await delay(10);

    // Simulate nexus.server.remove committing against this SAME server id
    // while the secret write is still pending — it doesn't take
    // configMutationLock either.
    await ctx.core.removeServer("srv-1");

    rejectSecretWrite(new Error("keychain unavailable"));

    await expect(submitPromise).rejects.toThrow(/changes were not saved/i);

    // The record-rollback path correctly leaves the concurrently-deleted
    // server deleted (existing, pre-FINDING-3 behavior).
    expect(ctx.core.getServer("srv-1")).toBeUndefined();

    // Kill check: an unconditional secret restore would still `store` the
    // prior "old-proxy-pw" here, recreating an orphaned vault key for an id
    // that no longer has a record (nexus.server.remove already deleted this
    // key). This assertion fails against that implementation because the
    // vault would read back "old-proxy-pw" instead of undefined.
    const finalSecret = await ctx.secretVault!.get(NEW_ENDPOINT_KEY);
    expect(finalSecret).toBeUndefined();
  });

  it("(FINDING 2, P2) nexus.server.remove's mutation phase queues behind an in-flight nexus.server.edit rollback holding configMutationLock, so remove's teardown/vault-deletes/removeServer are observed strictly after the rollback completes (kills unserialized remove-vs-edit-rollback interleaving)", async () => {
    const { ctx, secretStore, secretDelete, removeServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer()],
      initialSecrets: {}
    });

    registerServerCommands(ctx);
    const editCmd = registeredCommands.get("nexus.server.edit");
    const removeCmd = registeredCommands.get("nexus.server.remove");
    expect(editCmd).toBeDefined();
    expect(removeCmd).toBeDefined();

    await editCmd!("srv-1");
    expect(mockWebviewFormPanelOpen).toHaveBeenCalled();
    const call = mockWebviewFormPanelOpen.mock.calls.at(-1)!;
    const options = call[2] as { onSubmit: (v: Record<string, unknown>) => Promise<void> };

    // Same call-ordering spy as the other locking tests in this describe
    // block — logs when each acquirer's body actually starts/finishes
    // RUNNING against the REAL shared mutex.
    const events: string[] = [];
    const labels = ["edit", "remove"];
    let nextLabel = 0;
    const realRunExclusive = AsyncMutex.prototype.runExclusive;
    vi.spyOn(configMutationLock, "runExclusive").mockImplementation(function (
      this: AsyncMutex,
      fn: () => Promise<unknown>
    ) {
      const label = labels[nextLabel] ?? `call-${nextLabel}`;
      nextLabel++;
      return realRunExclusive.call(this, async () => {
        events.push(`${label}:start`);
        try {
          return await fn();
        } finally {
          events.push(`${label}:end`);
        }
      });
    } as typeof configMutationLock.runExclusive);

    // Gate the proxy-secret write so the edit's locked span (record write +
    // secret sync attempt + rollback, all one runExclusive call) stays open
    // long enough to start a concurrent remove while it's still mid-flight.
    let rejectSecretWrite!: (err: unknown) => void;
    secretStore.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectSecretWrite = reject; })
    );

    const editPromise = options.onSubmit({
      name: "Server 1",
      host: "example.com",
      port: 22,
      username: "dev",
      authType: "password",
      proxyType: "socks5",
      proxySocks5Host: "new-proxy.example.com",
      proxySocks5Port: 1080,
      proxySocks5Username: "proxyuser",
      proxySocks5Password: "new-proxy-pw"
    });

    await delay(10);
    expect(events).toEqual(["edit:start"]);

    // Invoke nexus.server.remove now — its own arg-resolution and
    // confirmation modal (stubbed to resolve "Remove" by setupHarness) both
    // resolve OUTSIDE the locked span, but its mutation phase must queue on
    // the SAME configMutationLock the edit rollback is still holding.
    //
    // Pass a ServerTreeItem carrying the PRE-edit record (what the user's
    // context-menu click actually captured, matching toServerFromArg's
    // ServerTreeItem branch which uses arg.server verbatim instead of a
    // live core.getServer lookup) rather than the bare id string. A bare id
    // string would re-resolve via core.getServer AT THIS CALL, which by now
    // already reflects the edit's in-flight (soon to be rolled back) proxy
    // write — an artifact of this test's own orchestration, not something a
    // real click could observe, and exactly the kind of divergence the
    // in-lock structural revalidation (this file's presence-only-revalidation
    // fix tests) is designed to catch. Anchoring on the tree item's
    // pre-edit snapshot keeps this test's actual subject — lock ordering —
    // isolated from that unrelated guard.
    const removePromise = removeCmd!(new ServerTreeItem(makeServer(), false));

    await delay(10);
    expect(events).toEqual(["edit:start"]);
    expect(removeServer).not.toHaveBeenCalled();
    expect(secretDelete).not.toHaveBeenCalled();

    // Release the edit's gated write as a rejection — its rollback runs
    // (still inside the SAME "edit" runExclusive call) and the whole edit
    // call then throws.
    rejectSecretWrite(new Error("keychain unavailable"));

    await expect(editPromise).rejects.toThrow(/changes were not saved/i);
    await removePromise;

    // Kill check: a lock-free (or independently-locked but unserialized)
    // remove would let "remove:start" appear before "edit:end" — e.g.
    // interleaving its own vault.delete calls with the still-in-flight
    // rollback's vault.store, which is exactly the torn-write race this
    // fix closes (remove's key deletion landing before the rollback's
    // store, then the store landing after, leaving an orphaned key). This
    // assertion only passes when remove's mutation phase waited for the
    // rollback's ENTIRE locked span to finish first.
    expect(events).toEqual(["edit:start", "edit:end", "remove:start", "remove:end"]);
    expect(removeServer).toHaveBeenCalledWith("srv-1");
    expect(secretDelete).toHaveBeenCalledWith(passwordSecretKey("srv-1"));
    expect(secretDelete).toHaveBeenCalledWith(passphraseSecretKey("srv-1"));
    expect(secretDelete).toHaveBeenCalledWith(legacyProxyPasswordSecretKey("srv-1"));
  });

  it("(FINDING 2, P2) the edit rollback's post-store presence re-check deletes the just-restored proxy-secret key when the record vanishes between the store landing and the re-check (kills a missing belt-and-braces post-store check)", async () => {
    const priorProxy = { type: "socks5" as const, host: "old-proxy.example.com", port: 1080, username: "proxyuser" };
    const { ctx, secretStore, secretDelete } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ proxy: priorProxy })],
      initialSecrets: {
        // A password previously saved for the endpoint this edit switches TO (the key the save writes),
        // and the one saved for the endpoint it leaves, which the edit must never touch.
        [NEW_ENDPOINT_KEY]: "old-proxy-pw",
        [proxyPasswordSecretKey("srv-1", { type: "socks5", host: "old-proxy.example.com", port: 1080, username: "proxyuser" })]: "prior-endpoint-pw"
      }
    });

    registerServerCommands(ctx);
    const editCmd = registeredCommands.get("nexus.server.edit");
    expect(editCmd).toBeDefined();

    await editCmd!("srv-1");
    expect(mockWebviewFormPanelOpen).toHaveBeenCalled();
    const call = mockWebviewFormPanelOpen.mock.calls.at(-1)!;
    const options = call[2] as { onSubmit: (v: Record<string, unknown>) => Promise<void> };

    // Capture the harness's persistent default `store` implementation
    // (sets the value into the backing secrets map) BEFORE queuing any
    // once-implementations below — getMockImplementation() returns the
    // FRONT of the once-queue when one is pending, not the persistent
    // default, so this must run first or it would capture the rejection
    // implementation instead.
    const defaultStoreImpl = secretStore.getMockImplementation()!;
    // First store call: the submission's OWN proxy-secret write, which must
    // fail to drive the rollback.
    secretStore.mockRejectedValueOnce(new Error("keychain unavailable"));
    // Second store call: the rollback's restore of the prior proxy
    // password. Let it actually land (mirrors production), THEN simulate a
    // future lock-free deleter slipping the record's removal in during
    // exactly this same write window — belt-and-braces is the only thing
    // standing between this and an orphaned vault key, since
    // configMutationLock only serializes callers that actually take it.
    secretStore.mockImplementationOnce(async (key: string, value: string) => {
      await defaultStoreImpl(key, value);
      await ctx.core.removeServer("srv-1");
    });

    await expect(
      options.onSubmit({
        name: "Server 1",
        host: "example.com",
        port: 22,
        username: "dev",
        authType: "password",
        proxyType: "socks5",
        proxySocks5Host: "new-proxy.example.com",
        proxySocks5Port: 1080,
        proxySocks5Username: "proxyuser",
        proxySocks5Password: "new-proxy-pw"
      })
    ).rejects.toThrow(/changes were not saved/i);

    // The record-rollback logic ran first and (correctly, per its own
    // pre-existing behavior) restored the record — recordStillPresentAfterRollback
    // was true and the store branch ran — but the simulated concurrent
    // deleter then removed it DURING that store call.
    expect(ctx.core.getServer("srv-1")).toBeUndefined();

    // Kill check: without the post-store presence re-check, the rollback
    // would consider its job done the moment `store` resolved, leaving
    // "old-proxy-pw" sitting in the vault under this id even though the
    // record it belongs to no longer exists — an orphaned key. The fix
    // re-checks presence immediately after the store settles and
    // best-effort deletes the key it just wrote when the record is gone.
    expect(secretDelete).toHaveBeenCalledWith(NEW_ENDPOINT_KEY);
    const finalSecret = await ctx.secretVault!.get(NEW_ENDPOINT_KEY);
    expect(finalSecret).toBeUndefined();
  });
});

/**
 * ADDRESSLESS (Codex P1 on #82) — a synced placeholder with no console address
 * (a stopped EVE node). Connecting must show a friendly "start it and re-sync"
 * message and do NOTHING else — no vault read, no prompt, no transport.
 */
/**
 * ADDRESSLESS (Codex review P2) — the picker-exclusion filter in
 * `sshInfrastructureCandidates` only works if the adapters that build
 * `ServerListEntry` carry the `addressless` flag. This exercises the REAL edit
 * adapter (serverCommands → serverFormDefinition), not a hand-built entry, so a
 * future adapter that forgets the flag is caught end to end.
 */
describe("addressless servers are not offered as SSH infrastructure (end-to-end via the real edit adapter)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registeredCommands.clear();
    mockWebviewFormPanelOpen.mockReset();
    mockWebviewFormPanelOpen.mockReturnValue({ dispose: vi.fn(), onDidDispose: vi.fn() });
  });

  it("omits an addressless server from the Jump Host and IPMI Gateway pickers, while an ordinary SSH server still appears (⊘ the adapter drops `addressless`, so the filter never sees it and the placeholder is offered as infrastructure)", async () => {
    const edited = makeServer({ id: "srv-1", name: "prod" });
    const bastion = makeServer({ id: "srv-ssh", name: "bastion" });
    const placeholder = makeServer({ id: "srv-addr", name: "stopped-node", host: "", port: 0, addressless: true, origin: { sourceId: "s", externalId: "e", syncedAt: 1 } });
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [edited, bastion, placeholder] });
    registerServerCommands(ctx);

    await registeredCommands.get("nexus.server.edit")!("srv-1");
    const definition = mockWebviewFormPanelOpen.mock.calls.at(-1)![1] as { fields: Array<{ key?: string; options?: { value: string }[] }> };
    const optionValues = (key: string): string[] => {
      const field = definition.fields.find((f) => f.key === key);
      return field?.options?.map((o) => o.value) ?? [];
    };

    for (const key of ["proxyJumpHostId", "ipmiGatewayServerId"]) {
      expect(optionValues(key), key).toContain("srv-ssh");
      expect(optionValues(key), key).not.toContain("srv-addr");
    }
  });
});

/**
 * ADDRESSLESS (Codex P2-a) — an addressless placeholder (host "", addressless:true)
 * must be EDITABLE so the user can configure its OOB fields (IPMI auth profile, BMC
 * protocol) without inventing a console host. The edit path must recognize and
 * preserve `addressless` on save; typing a real host gives it an address and
 * clears the flag. Measured on the PERSISTED record — the whole failure mode is
 * the form and the save path disagreeing.
 */
describe("nexus.server.edit — addressless placeholder is editable (P2-a)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registeredCommands.clear();
    mockWebviewFormPanelOpen.mockReset();
    mockWebviewFormPanelOpen.mockReturnValue({ dispose: vi.fn(), onDidDispose: vi.fn() });
  });

  async function openEdit(ctx: CommandContext): Promise<{ onSubmit: (v: Record<string, unknown>) => Promise<void> }> {
    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.edit")!("srv-1");
    expect(mockWebviewFormPanelOpen).toHaveBeenCalled();
    return mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as { onSubmit: (v: Record<string, unknown>) => Promise<void> };
  }

  // The submission the webview composes for an addressless server: Host is left
  // empty (the placeholder has no console address), only OOB fields differ.
  function addresslessSubmit(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      name: "stopped-node",
      host: "",
      port: 0,
      protocol: "ssh",
      username: "admin",
      authType: "agent",
      ...overrides
    };
  }

  const placeholder = () =>
    makeServer({ id: "srv-1", name: "stopped-node", host: "", port: 0, username: "admin", authType: "agent", addressless: true, origin: { sourceId: "s", externalId: "e", syncedAt: 1 } });

  it("saves an edit to an addressless server, KEEPING addressless + empty host while applying the new IPMI auth profile (⊘ Host-required / formValuesToServer returning undefined aborts the save so the OOB fields can never be set)", async () => {
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [placeholder()],
      authProfiles: [makeAuthProfile({ id: "ap-bmc", username: "bmc" })]
    });

    const panel = await openEdit(ctx);
    await panel.onSubmit(addresslessSubmit({ ipmiAuthProfileId: "ap-bmc" }));

    const saved = addOrUpdateServer.mock.calls.at(-1)![0] as ServerConfig;
    expect(saved.addressless).toBe(true);
    expect(saved.host).toBe("");
    expect(saved.ipmiAuthProfileId).toBe("ap-bmc");
    // The persisted record must survive its own reload.
    expect(validateServerConfig(saved)).toBe(true);
  });

  it("CLEARS addressless when the user types a real host into an addressless profile — it becomes a normal addressed server (⊘ preserving addressless regardless of host freezes the placeholder even after the user gives it an address)", async () => {
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [placeholder()],
      authProfiles: []
    });

    const panel = await openEdit(ctx);
    await panel.onSubmit(addresslessSubmit({ host: "10.0.0.5", port: 22 }));

    const saved = addOrUpdateServer.mock.calls.at(-1)![0] as ServerConfig;
    expect(saved.addressless ?? false).toBe(false);
    expect(saved.host).toBe("10.0.0.5");
    expect(saved.port).toBe(22);
  });

  // What a hand-typed address on a placeholder is FOR the sync: since the
  // syncedHost/syncedPort stamps (task #29) the sync keeps it — a still-
  // consoleless device no longer blanks it (`blanksAddress` is false for a hand
  // value), and a device that later reports its own address does not replace it
  // either (`syncOwnsHost` answers no unless the two are equal). The save-time
  // notice discloses THAT hand-off, which is the one consequence a user cannot
  // see: the server will not start following its source when the device gets an
  // address. It used to promise a revert the sync no longer performs (#153).
  // ⊘ Restoring the old "will revert it to a placeholder" text tells the user to
  // expect the opposite of what the next sync does; ⊘ deleting the notice
  // leaves the stop-following consequence undisclosed. It is an ownership
  // disclosure, not a warning — nothing is lost — so it is an information
  // message; ⊘ leaving it a warning dresses a hand-off up as a hazard.
  //
  // It PRESCRIBES NOTHING (PR #171 review). Whether the source will ever
  // report an address for this device is unknowable here — an EVE-NG
  // HTML5/VNC-only node never will, and nothing on the record says which kind
  // of placeholder it was — so "set it to exactly the host and port the source
  // reports" was an instruction some users can never carry out. What it states
  // instead holds for every device: a status refresh never touches a hand
  // value (`healSyncedConsolePorts` heals owned values only, and skips an equal
  // one without stamping it), and only an INVENTORY SYNC that finds the source
  // reporting a value exactly takes that component back, per component
  // (`syncOwnsHost`/`syncOwnsPort`, row 5a). ⊘ Restoring the instruction fails
  // the absence pin; ⊘ saying a refresh hands it back fails the sync-only pin.
  it("#153 — typing a host into an addressless placeholder says syncs and refreshes leave it as set, that only an inventory sync takes a value back, and prescribes nothing (⊘ a revert promise; ⊘ an instruction the source may never make possible)", async () => {
    const { ctx } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [placeholder()],
      authProfiles: []
    });

    const panel = await openEdit(ctx);
    await panel.onSubmit(addresslessSubmit({ host: "10.0.0.5", port: 22 }));

    const notices = vi
      .mocked(vscode.window.showInformationMessage)
      .mock.calls.map((call) => String(call[0]))
      .filter((text) => text.includes("console address by hand"));
    expect(mockShowWarningMessage).not.toHaveBeenCalledWith(expect.stringContaining("console address by hand"));
    expect(notices).toHaveLength(1);
    const [notice] = notices;
    expect(notice).toContain('"stopped-node"');
    expect(notice).toMatch(/syncs and status refreshes leave it as you set it/i);
    // The one exception, stated as the rule it is, and attributed to the only
    // path that performs it.
    const takeover = notice.split(/(?<=\.)\s+/).find((sentence) => /takes over/i.test(sentence)) ?? "";
    expect(takeover).toMatch(/only once an inventory sync finds it reporting that exact value/i);
    expect(takeover).not.toMatch(/refresh/i);
    // No instruction the user may be unable to follow.
    expect(notice).not.toMatch(/set it to/i);
    expect(notice).not.toMatch(/revert/i);
    expect(notice).not.toContain("placeholder unless");
  });

  // #170 — the notice points at where the source's address will appear, and
  // limits the promise to the endpoint the sync reads. If that endpoint belongs
  // to another transport, setting the retained transport's address would not
  // hand it back to the sync.
  it("#170 — the notice only promises a warning when the sync reads this server's protocol, telnet or SSH (⊘ no pointer leaves the remedy undiscoverable; ⊘ an unconditional promise is false when the sync reads another transport)", async () => {
    const noticeFor = async (submit: Record<string, unknown>): Promise<string> => {
      vi.mocked(vscode.window.showInformationMessage).mockClear();
      const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [placeholder()], authProfiles: [] });
      const panel = await openEdit(ctx);
      await panel.onSubmit(addresslessSubmit(submit));
      const notices = vi
        .mocked(vscode.window.showInformationMessage)
        .mock.calls.map((call) => String(call[0]))
        .filter((text) => text.includes("console address by hand"));
      expect(notices).toHaveLength(1);
      return notices[0];
    };

    const ssh = await noticeFor({ host: "10.0.0.5", port: 22 });
    expect(ssh).toContain("The sync's warnings name a different address only when it reads an endpoint for this server's protocol (SSH); a different address from the other transport is not named because setting it would not hand the field back.");
    expect(ssh).not.toContain("If an inventory sync finds it reporting a different SSH address, the sync's warnings name it.");
    registeredCommands.clear();
    const telnet = await noticeFor({ host: "10.0.0.5", port: 23, protocol: "telnet" });
    expect(telnet).toContain("The sync's warnings name a different address only when it reads an endpoint for this server's protocol (telnet); a different address from the other transport is not named because setting it would not hand the field back.");
    expect(telnet).not.toContain("If an inventory sync finds it reporting a different telnet address, the sync's warnings name it.");
    expect(telnet).not.toContain("SSH");
  });

  // #170 (Codex P2 on #202) — the notice's last sentence promises that a sync
  // reporting a different address names it. The warning stays quiet for a value
  // equal to the record's stamp, so a placeholder that still carried stamps (a
  // hand-edited backup can: validation admits the shape) would keep them through
  // the edit and a device reporting the OLD stamped address would be silent — the
  // promise broken. The save drops both address stamps when it turns a
  // placeholder into an addressed server, so the typed address is unstamped and
  // any different address the device reports is news.
  it("#170 — typing a host onto a placeholder that carried address stamps drops both, so a sync reporting the old stamped address names it (⊘ keeping the live origin verbatim leaves the promised warning silent; ⊘ clearing only syncedHost leaves the port half silent)", async () => {
    const stamped = makeServer({
      ...placeholder(),
      origin: { sourceId: "s", externalId: "e", syncedAt: 1, syncedHost: "10.0.0.1", syncedPort: 2200 }
    });
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers: [stamped], authProfiles: [] });

    const panel = await openEdit(ctx);
    await panel.onSubmit(addresslessSubmit({ host: "10.0.0.5", port: 22 }));

    const saved = addOrUpdateServer.mock.calls.at(-1)![0] as ServerConfig;
    expect(saved.host).toBe("10.0.0.5");
    expect(saved.origin?.sourceId).toBe("s");
    expect(saved.origin?.externalId).toBe("e");
    expect(saved.origin).not.toHaveProperty("syncedHost");
    expect(saved.origin).not.toHaveProperty("syncedPort");
    // The live record the form was opened on is not mutated by the save.
    expect(stamped.origin?.syncedHost).toBe("10.0.0.1");

    // The next sync: the device reports exactly the address the stale stamps held.
    const plan = computeSyncPlan({
      source: { id: "s", providerId: "netbox", name: "NetBox", targetFolder: "NetBox", prunePolicy: "orphan", config: {}, secretFieldIds: [], defaultUsername: "" },
      tree: { contractVersion: 1, devices: [{ externalId: "e", name: "stopped-node", endpoints: [{ kind: "ssh", host: "10.0.0.1", port: 2200 }] }] },
      currentServers: [saved],
      now: 2000
    });
    expect(plan.warnings.filter((w) => w.includes("kept your"))).toEqual([
      '"stopped-node": kept your host 10.0.0.5 and port 22; the source now reports host 10.0.0.1 and port 2200 — set the host and port to those to let the source manage them.'
    ]);
  });

  // #170 (Codex P2 on #202, second) — the notice names the protocol whose address
  // the sync will report, so the protocol stamp has to go with the address stamps.
  // A hand-edited backup can leave a telnet placeholder with
  // `syncedProtocol: "telnet"`; kept through the edit, it reads as sync-owned, a
  // device that offers SSH moves the next sync onto its SSH endpoint, and the
  // warning names an SSH address for a server that stays on telnet — while the
  // notice promised a different TELNET address would be named.
  it("#170 — typing a telnet address onto a telnet placeholder that carried a telnet protocol stamp drops it too, so a sync on a dual-stack device names the telnet address the notice promised (⊘ dropping only the host and port stamps names the device's SSH address instead)", async () => {
    const stamped = makeServer({
      ...placeholder(),
      protocol: "telnet",
      origin: {
        sourceId: "s",
        externalId: "e",
        syncedAt: 1,
        syncedInstanceKey: "https://lab.example.test",
        syncedUsername: "admin",
        syncedProtocol: "telnet",
        syncedHost: "10.0.0.1",
        syncedPort: 2300
      }
    });
    const { ctx, addOrUpdateServer } = setupHarness({ profiles: [], activeTunnels: [], servers: [stamped], authProfiles: [] });

    const panel = await openEdit(ctx);
    await panel.onSubmit(addresslessSubmit({ host: "10.0.0.5", port: 23, protocol: "telnet" }));

    const saved = addOrUpdateServer.mock.calls.at(-1)![0] as ServerConfig;
    expect(saved.protocol).toBe("telnet");
    expect(saved.origin).not.toHaveProperty("syncedProtocol");
    // Only the stamps that pick or describe the endpoint go. The username stamp
    // records who wrote the username — it picks no endpoint, and the auth
    // retro-apply rule reads it — and identity stays with it.
    expect(saved.origin).toEqual({ sourceId: "s", externalId: "e", syncedAt: 1, syncedInstanceKey: "https://lab.example.test", syncedUsername: "admin" });

    const source = { id: "s", providerId: "eve-ng", name: "Lab", targetFolder: "Lab", prunePolicy: "orphan" as const, config: {}, secretFieldIds: [], defaultUsername: "" };
    const dualStack = computeSyncPlan({
      source,
      tree: {
        contractVersion: 1,
        devices: [{ externalId: "e", name: "stopped-node", endpoints: [{ kind: "ssh", host: "10.0.0.9", port: 22 }, { kind: "telnet", host: "10.0.0.7", port: 2323 }] }]
      },
      currentServers: [saved],
      now: 2000
    });
    expect(dualStack.warnings.filter((w) => w.includes("kept your"))).toEqual([
      '"stopped-node": kept your host 10.0.0.5 and port 23; the source now reports host 10.0.0.7 and port 2323 — set the host and port to those to let the source manage them.'
    ]);
    for (const u of dualStack.updates) {
      expect(u.after.protocol).toBe("telnet");
    }

    // A device that offers SSH only has no telnet address to report, so nothing
    // is named — never an SSH address for a server that stays on telnet.
    const sshOnly = computeSyncPlan({
      source,
      tree: { contractVersion: 1, devices: [{ externalId: "e", name: "stopped-node", endpoints: [{ kind: "ssh", host: "10.0.0.9", port: 22 }] }] },
      currentServers: [saved],
      now: 2000
    });
    expect(sshOnly.warnings.filter((w) => w.includes("kept your"))).toEqual([]);
  });

  it("P2-3 control — editing an addressless placeholder WITHOUT giving it a host shows no hand-typed-address notice (⊘ a notice on every placeholder edit is noise)", async () => {
    const { ctx } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [placeholder()],
      authProfiles: [makeAuthProfile({ id: "ap-bmc", username: "bmc" })]
    });

    const panel = await openEdit(ctx);
    await panel.onSubmit(addresslessSubmit({ ipmiAuthProfileId: "ap-bmc" }));

    expect(mockShowWarningMessage).not.toHaveBeenCalledWith(expect.stringContaining("console address by hand"));
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalledWith(expect.stringContaining("console address by hand"));
  });
});

describe("addressless connect guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registeredCommands.clear();
    (vscode.window as any).activeTerminal = undefined;
    vi.mocked(vscode.window.withProgress as any).mockImplementation(
      async (_options: unknown, task: () => Promise<unknown>) => task()
    );
  });

  it("refuses to connect an addressless server with a friendly message and builds NEITHER an SshPty NOR a TelnetPty (⊘ no guard reaches SshPty with host \"\", prompting and handshaking against nothing)", async () => {
    const server = makeServer({ addressless: true, host: "", port: 0 });
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    (ctx.sshFactory as any).connect = vi.fn();
    registerServerCommands(ctx);

    await registeredCommands.get("nexus.server.connect")!("srv-1");

    expect(SshPty).not.toHaveBeenCalled();
    expect(TelnetPty).not.toHaveBeenCalled();
    expect((ctx.sshFactory as any).connect).not.toHaveBeenCalled();
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      expect.stringContaining("no console address")
    );
  });

  it("refuses Test Connection against an addressless server without touching the SSH factory (⊘ an SSH-only feature slips through to a raw empty-host failure)", async () => {
    const server = makeServer({ addressless: true, host: "", port: 0 });
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    (ctx.sshFactory as any).connect = vi.fn();
    registerServerCommands(ctx);

    await registeredCommands.get("nexus.server.testConnection")!("srv-1");

    expect((ctx.sshFactory as any).connect).not.toHaveBeenCalled();
    expect(mockShowWarningMessage).toHaveBeenCalledWith(expect.stringContaining("no console address"));
  });

  // REVIEW FINDING (P2) — a watchdog wrapper (Run Macro on Server / Connect and
  // Run Script) arms a 90s timer, then calls connectServer and waits for its
  // onConnectFailed signal (or a session). The addressless early-return showed the
  // friendly message but never fired that signal, so the wrapper had nothing to
  // settle on and sat out the full watchdog before showing a MISLEADING timeout.
  // ⊘ Drop the onConnectFailed call from the early-return and the caller is left
  // awaiting a signal that never comes.
  it("fires onConnectFailed when refusing an addressless server, so a watchdog wrapper settles at once instead of hanging 90s", async () => {
    const server = makeServer({ addressless: true, host: "", port: 0 });
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    const onConnectFailed = vi.fn();

    await connectServer(ctx, "srv-1", { onConnectFailed });

    expect(onConnectFailed).toHaveBeenCalledTimes(1);
    expect(onConnectFailed).toHaveBeenCalledWith(expect.stringContaining("no console address"));
  });

  // The script wrapper (nexus.server.runWithScript → connectAndRunScript) does not
  // await connectServer's result the way the macro wrapper does; it arms its own
  // 90s timer and fires the script when a session appears. On an addressless
  // target no session ever appears, so without an onConnectFailed hook the timer
  // waits out the full 90s and shows "the script did not start within 90s".
  // ⊘ Leave the wrapper's onConnectFailed unwired (or connectServer not firing it)
  // and the misleading timeout warning fires after the watchdog elapses.
  it("cancels the connect-and-run-script watchdog immediately on an addressless target, never the misleading 90s timeout", async () => {
    const server = makeServer({ addressless: true, host: "", port: 0 });
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    ctx.scriptRuntimeManager = { runScript: vi.fn(async () => {}) } as any;
    registerServerCommands(ctx);

    vi.useFakeTimers();
    try {
      await registeredCommands.get("nexus.server.runWithScript")!("srv-1");
      // Run out the entire watchdog: a live timer would fire its warning here.
      await vi.advanceTimersByTimeAsync(90_000);

      expect(mockShowWarningMessage).not.toHaveBeenCalledWith(expect.stringContaining("did not start within"));
      expect(ctx.scriptRuntimeManager!.runScript).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("telnet connect path", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registeredCommands.clear();
    (vscode.window as any).activeTerminal = undefined;
    vi.mocked(vscode.window.withProgress as any).mockImplementation(
      async (_options: unknown, task: () => Promise<unknown>) => task()
    );
  });

  function connectTelnet(overrides: Partial<ServerConfig> = {}) {
    const server = makeServer({ protocol: "telnet", username: "", port: 2001, ...overrides });
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    registerServerCommands(ctx);
    return { ctx, server, run: () => registeredCommands.get("nexus.server.connect")!("srv-1") };
  }

  it.each(["ssh", "telnet"] as const)("passes the selected profile to the %s terminal", async (protocol) => {
    const server = makeServer({ protocol, highlightProfileId: "blue" });
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    const service = new HighlightProfileService(() => ({ enabled: true, legacy: false, defaultProfileId: "red", profiles: [
      { id: "red", name: "Red", rules: [{ pattern: "ERROR", color: "red" }] },
      { id: "blue", name: "Blue", rules: [{ pattern: "WARN", color: "blue" }] }
    ] }));
    const registry = { register: vi.fn((..._args: unknown[]) => {}) };
    ctx.highlightProfileService = service;
    ctx.terminalRegistry = registry as never;
    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.connect")!(server.id);
    const handle = registry.register.mock.calls[0][2] as unknown as ReturnType<HighlightProfileService["createSession"]>;
    const passed = protocol === "ssh"
      ? vi.mocked(SshPty).mock.calls[0][5]
      : vi.mocked(TelnetPty).mock.calls[0][3]?.highlighter;
    expect(passed).toBe(handle);
    expect(handle.apply("ERROR WARN")).toBe("ERROR \x1b[34mWARN\x1b[39m");
    service.updateSavedSelections({ servers: [{ id: server.id, highlightProfileId: "red" }], serialProfiles: [], localShellProfiles: [], localServers: [] });
    expect(handle.apply("ERROR WARN")).toBe("\x1b[31mERROR\x1b[39m WARN");
    handle.dispose();
  });

  // ⊘ THE POINT OF THE BRANCH. A connect path that still built an SshPty for a
  // telnet server would prompt for a password, touch the vault, and then hand
  // an SSH handshake to a port that speaks telnet.
  it("builds a TelnetPty and never an SshPty", async () => {
    const { run } = connectTelnet();
    await run();

    expect(TelnetPty).toHaveBeenCalledTimes(1);
    expect(SshPty).not.toHaveBeenCalled();
  });

  it("still builds an SshPty for an ordinary server", async () => {
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [makeServer()] });
    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.connect")!("srv-1");

    expect(SshPty).toHaveBeenCalledTimes(1);
    expect(TelnetPty).not.toHaveBeenCalled();
  });

  it("names the terminal 'Nexus Telnet: {name}' and registers it with the terminal registry", async () => {
    const registry = { register: vi.fn() };
    const server = makeServer({ protocol: "telnet", username: "" });
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    (ctx as any).terminalRegistry = registry;
    registerServerCommands(ctx);

    await registeredCommands.get("nexus.server.connect")!("srv-1");

    expect(vscode.window.createTerminal).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Nexus Telnet: Server 1" })
    );
    expect(registry.register).toHaveBeenCalledTimes(1);
  });

  // ⊘ P1-B (Codex) — the session records the transport it actually opened with,
  // so a later edit to the server's Protocol cannot reclassify a terminal that
  // is already connected. Without the stamp the classifier falls back to live
  // config, which is precisely the bug.
  it("stamps the session with the transport it opened on", async () => {
    const { ctx, run } = connectTelnet();
    await run();

    const callbacks = vi.mocked(TelnetPty).mock.calls[0][1] as unknown as {
      onSessionOpened(sessionId: string): void;
    };
    callbacks.onSessionOpened("telnet-session-1");

    expect(ctx.core.registerSession).toHaveBeenCalledWith(
      expect.objectContaining({ protocol: "telnet" })
    );
  });

  it("registers an ActiveSession under the telnet terminal name so scripts can target it", async () => {
    const { ctx, run } = connectTelnet();
    await run();

    const callbacks = vi.mocked(TelnetPty).mock.calls[0][1] as unknown as {
      onSessionOpened(sessionId: string): void;
    };
    callbacks.onSessionOpened("telnet-session-1");

    expect(ctx.core.registerSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "telnet-session-1",
        serverId: "srv-1",
        terminalName: "Nexus Telnet: Server 1"
      })
    );
  });

  // #166 — runScript reads the script file before it could watch the output
  // itself, and a Telnet device prints its login prompt the moment the
  // connection is up. Connect and Run Script… keeps the output from the
  // registration on, and hands it to the run.
  it("Connect and Run Script… hands the run what the device printed as the session registered (#166)", async () => {
    // ⊘ runScript(uri, id) alone: the "Username:" below lands before the run
    // watches, and the Wait for prompt then send template stops with "No
    // login prompt arrived" under the very launch it names as the remedy.
    // ⊘ keeping it from after an await: the prompt is printed in the same
    // tick as the registration.
    const server = makeServer({ protocol: "telnet", username: "", port: 2001 });
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    ctx.scriptRuntimeManager = { runScript: vi.fn(async () => undefined) } as any;
    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.runWithScript")!("srv-1");

    const callbacks = vi.mocked(TelnetPty).mock.calls[0][1] as unknown as {
      onSessionOpened(sessionId: string): void;
    };
    const attachedBefore = mockAddOutputObserver.mock.calls.length;
    callbacks.onSessionOpened("telnet-session-1");
    for (const [observer] of mockAddOutputObserver.mock.calls.slice(attachedBefore)) {
      (observer as { onOutput(text: string): void }).onOutput("\r\n\r\nUser Access Verification\r\n\r\nUsername: ");
    }

    const [, sessionId, capture] = vi.mocked(ctx.scriptRuntimeManager!.runScript).mock.calls[0] as unknown as [
      unknown,
      string,
      { buffer: { scan(p: RegExp): { text: string } | null } } | undefined
    ];
    expect(sessionId).toBe("telnet-session-1");
    expect(capture?.buffer.scan(/(?:login|username|password):\s*$/i)?.text).toBe("Username: ");
  });

  it("a plain Connect keeps no output for a script (#166)", async () => {
    // ⊘ capturing at every session's registration: each session would carry
    // a 64 KiB buffer, and a later Quick Run could open on stale output —
    // only Connect and Run Script… starts a run at the session's start.
    const { run } = connectTelnet();
    await run();
    const callbacks = vi.mocked(TelnetPty).mock.calls[0][1] as unknown as {
      onSessionOpened(sessionId: string): void;
    };
    callbacks.onSessionOpened("telnet-session-1");
    expect(mockAddOutputObserver).not.toHaveBeenCalled();
  });

  it("passes the server's host and port through to the pty", async () => {
    const { run } = connectTelnet({ host: "192.0.2.9", port: 5001 });
    await run();

    expect(vi.mocked(TelnetPty).mock.calls[0][0]).toEqual(
      expect.objectContaining({ host: "192.0.2.9", port: 5001, protocol: "telnet" })
    );
  });
});

describe("SSH connect path — session protocol stamp (P1-B)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registeredCommands.clear();
    (vscode.window as any).activeTerminal = undefined;
    vi.mocked(vscode.window.withProgress as any).mockImplementation(
      async (_options: unknown, task: () => Promise<unknown>) => task()
    );
  });

  it("stamps an SSH session with ssh, so flipping the profile later cannot reclassify it", async () => {
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [makeServer()] });
    ctx.core.registerSession = vi.fn();
    registerServerCommands(ctx);

    await registeredCommands.get("nexus.server.connect")!("srv-1");
    latestSshCallbacks().onSessionOpened("session-1");

    expect(ctx.core.registerSession).toHaveBeenCalledWith(expect.objectContaining({ protocol: "ssh" }));
  });
});

describe("SSH-only commands against a telnet server", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registeredCommands.clear();
    vi.mocked(vscode.window.withProgress as any).mockImplementation(
      async (_options: unknown, task: () => Promise<unknown>) => task()
    );
  });

  // ⊘ Unguarded, this reached `sftpService.connect`, which opens an SSH
  // connection to a telnet port and surfaces a raw handshake error several
  // seconds later — naming a port that is answering perfectly well.
  it("refuses Test Connection with a clear message instead of an SSH handshake error", async () => {
    const server = makeServer({ protocol: "telnet", username: "" });
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [server] });
    registerServerCommands(ctx);

    await registeredCommands.get("nexus.server.testConnection")!("srv-1");

    expect(mockShowWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining("not available for telnet servers")
    );
  });
});

/**
 * MAJOR-4 (review) — switching an existing server to Telnet must not DESTROY
 * its SSH configuration.
 *
 * The mechanism: a field hidden by `visibleWhen` is DISABLED by the webview,
 * a disabled control submits nothing, and `formValuesToServer` maps a missing
 * key to `undefined`. So a Protocol=Telnet save of an SSH server silently wiped
 * username, key file, alternate host, auth-profile link, proxy, multiplexing,
 * legacy algorithms and the File Explorer flag, and reset authType to
 * `password`. `preserveLinkedServerCredentials` cannot help — it returns `next`
 * untouched when `!next.authProfileId`, and the auth-profile select is one of
 * the hidden controls.
 *
 * The record must keep its SSH config DORMANT, exactly like the vault entry
 * that survives beside it.
 */
describe("nexus.server.edit — flipping protocol must not destroy the other protocol's config", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registeredCommands.clear();
    mockWebviewFormPanelOpen.mockReset();
    mockWebviewFormPanelOpen.mockReturnValue({ dispose: vi.fn(), onDidDispose: vi.fn() });
  });

  interface EditPanel {
    onSubmit: (v: Record<string, unknown>) => Promise<void>;
  }

  async function openEdit(ctx: CommandContext): Promise<EditPanel> {
    registerServerCommands(ctx);
    await registeredCommands.get("nexus.server.edit")!("srv-1");
    return mockWebviewFormPanelOpen.mock.calls.at(-1)![2] as EditPanel;
  }

  /** A fully-configured SSH server — every field the flip used to erase. */
  const CONFIGURED = makeServer({
    username: "netadmin",
    authType: "key",
    keyPath: "/keys/id_ed25519",
    altHost: "2001:db8::1",
    authProfileId: "ap1",
    proxy: { type: "socks5", host: "proxy.example.com", port: 1080, username: "puser" },
    multiplexing: false,
    legacyAlgorithms: true,
    openFileExplorerOnFirstConnect: true
  });

  /**
   * Exactly what the webview posts for a Protocol=Telnet save: the protocol,
   * the three fields that stay visible, and NOTHING for any disabled control.
   */
  const TELNET_SUBMISSION = {
    name: "Server 1",
    host: "example.com",
    port: 2001,
    protocol: "telnet"
  };

  // ⊘ The whole finding in one assertion set. Every field listed here was
  // measured lost on the pre-fix code; a fixture that left any of them at its
  // default would not have shown the loss.
  it("keeps every SSH-only field when the server is switched to Telnet", async () => {
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [CONFIGURED],
      authProfiles: [makeAuthProfile({ id: "ap1", name: "Lab", authType: "password" })]
    });

    const panel = await openEdit(ctx);
    await panel.onSubmit(TELNET_SUBMISSION);

    const saved = addOrUpdateServer.mock.calls.at(-1)![0] as ServerConfig;
    // The edit itself landed…
    expect(saved.protocol).toBe("telnet");
    expect(saved.port).toBe(2001);
    // …and nothing else was collateral.
    expect(saved.username).toBe("netadmin");
    expect(saved.authType).toBe("key");
    expect(saved.keyPath).toBe("/keys/id_ed25519");
    expect(saved.altHost).toBe("2001:db8::1");
    expect(saved.authProfileId).toBe("ap1");
    expect(saved.proxy).toEqual({ type: "socks5", host: "proxy.example.com", port: 1080, username: "puser" });
    expect(saved.multiplexing).toBe(false);
    expect(saved.legacyAlgorithms).toBe(true);
    expect(saved.openFileExplorerOnFirstConnect).toBe(true);
  });

  // ⊘ THE ROUND TRIP the finding names: a user who flips to Telnet and back
  // must not have to rebuild the profile from memory. Discriminating because
  // the second save re-submits the SSH fields the form re-rendered FROM THE
  // PRESERVED RECORD — if the first save dropped them, the form has nothing to
  // render and the second submission carries the losses forward.
  it("survives a flip to Telnet and back to SSH with nothing lost", async () => {
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [CONFIGURED],
      authProfiles: [makeAuthProfile({ id: "ap1", name: "Lab", authType: "password" })]
    });

    await (await openEdit(ctx)).onSubmit(TELNET_SUBMISSION);
    const afterFlip = addOrUpdateServer.mock.calls.at(-1)![0] as ServerConfig;

    // Re-open: the form is seeded from the stored record, so the SSH controls
    // render the preserved values and submit them back.
    registeredCommands.clear();
    const panel = await openEdit(ctx);
    await panel.onSubmit({
      name: "Server 1",
      host: "example.com",
      port: 22,
      protocol: "ssh",
      username: afterFlip.username,
      authType: afterFlip.authType,
      keyPath: afterFlip.keyPath,
      altHost: afterFlip.altHost,
      authProfileId: afterFlip.authProfileId,
      proxyType: "socks5",
      proxySocks5Host: afterFlip.proxy?.type === "socks5" ? afterFlip.proxy.host : "",
      proxySocks5Port: afterFlip.proxy?.type === "socks5" ? afterFlip.proxy.port : 0,
      proxySocks5Username: afterFlip.proxy?.type === "socks5" ? afterFlip.proxy.username : "",
      multiplexing: afterFlip.multiplexing,
      legacyAlgorithms: afterFlip.legacyAlgorithms,
      openFileExplorerOnFirstConnect: afterFlip.openFileExplorerOnFirstConnect
    });

    const restored = addOrUpdateServer.mock.calls.at(-1)![0] as ServerConfig;
    expect(restored.protocol).toBeUndefined();
    expect(restored.username).toBe("netadmin");
    expect(restored.authType).toBe("key");
    expect(restored.keyPath).toBe("/keys/id_ed25519");
    expect(restored.altHost).toBe("2001:db8::1");
    expect(restored.authProfileId).toBe("ap1");
    expect(restored.proxy).toEqual({ type: "socks5", host: "proxy.example.com", port: 1080, username: "puser" });
    expect(restored.multiplexing).toBe(false);
    expect(restored.legacyAlgorithms).toBe(true);
    expect(restored.openFileExplorerOnFirstConnect).toBe(true);
  });

  // ⊘ Scoped to the flip: an SSH save must still be able to CLEAR these fields.
  // A blanket "always merge from existing" would make the key file, the
  // alternate host and the proxy unclearable forever.
  it("still lets an SSH save clear the fields the user actually cleared", async () => {
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [CONFIGURED],
      authProfiles: [makeAuthProfile({ id: "ap1", name: "Lab", authType: "password" })]
    });

    const panel = await openEdit(ctx);
    await panel.onSubmit({
      name: "Server 1",
      host: "example.com",
      port: 22,
      username: "netadmin",
      authType: "password",
      authProfileId: ""
    });

    const saved = addOrUpdateServer.mock.calls.at(-1)![0] as ServerConfig;
    expect(saved.keyPath).toBeUndefined();
    expect(saved.altHost).toBeUndefined();
    expect(saved.proxy).toBeUndefined();
    expect(saved.authProfileId).toBeUndefined();
    expect(saved.openFileExplorerOnFirstConnect).toBeUndefined();
  });

  /**
   * ⊘ P2-B (Codex) — the dormant fields must come from the LIVE record, not
   * from the form-open snapshot.
   *
   * The sequence: open a telnet edit form; elsewhere, delete the linked auth
   * profile — `removeAuthProfile` sweeps every server and clears the link on the
   * live record; save the form. The form-open snapshot still remembers `ap1`, so
   * restoring from it RESURRECTS a dangling link to a profile that no longer
   * exists. Nothing catches it downstream: the auth-profile rejection is keyed on
   * `candidate.authProfileId`, and the hidden select produced no candidate at all.
   *
   * Discriminating because the profile is deleted AFTER the form opened — the two
   * snapshots disagree, which is the entire finding.
   */
  it("takes dormant fields from the LIVE record, so a profile deleted while the form was open stays deleted", async () => {
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [CONFIGURED],
      authProfiles: [makeAuthProfile({ id: "ap1", name: "Lab", authType: "password" })]
    });

    const panel = await openEdit(ctx);

    // `removeAuthProfile`'s own reference sweep, as it reaches this server.
    await ctx.core.addOrUpdateServer({ ...CONFIGURED, authProfileId: undefined });

    await panel.onSubmit(TELNET_SUBMISSION);

    const saved = addOrUpdateServer.mock.calls.at(-1)![0] as ServerConfig;
    expect(saved.authProfileId).toBeUndefined();
    // …and the fields nothing touched still come through.
    expect(saved.username).toBe("netadmin");
    expect(saved.keyPath).toBe("/keys/id_ed25519");
  });

  it("picks up a concurrent change to any dormant field, not just the auth link", async () => {
    const { ctx, addOrUpdateServer } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [CONFIGURED],
      authProfiles: [makeAuthProfile({ id: "ap1", name: "Lab", authType: "password" })]
    });

    const panel = await openEdit(ctx);
    await ctx.core.addOrUpdateServer({
      ...CONFIGURED,
      proxy: { type: "ssh", jumpHostId: "bastion-2" },
      keyPath: "/keys/rotated"
    });

    await panel.onSubmit(TELNET_SUBMISSION);

    const saved = addOrUpdateServer.mock.calls.at(-1)![0] as ServerConfig;
    expect(saved.proxy).toEqual({ type: "ssh", jumpHostId: "bastion-2" });
    expect(saved.keyPath).toBe("/keys/rotated");
  });

  // ⊘ The proxy PASSWORD is the vault half of the same loss: the proxy fields
  // are hidden on a telnet save, so the secret-sync saw "no proxy" and deleted
  // the stored password — the SSH config would come back on a flip-back with a
  // credential silently missing.
  it("keeps the stored proxy password across a flip to Telnet", async () => {
    const secretKey = currentProxyPasswordSecretKey(CONFIGURED)!;
    const { ctx, secretDelete } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [CONFIGURED],
      authProfiles: [makeAuthProfile({ id: "ap1", name: "Lab", authType: "password" })],
      initialSecrets: { [secretKey]: "proxy-secret" }
    });

    const panel = await openEdit(ctx);
    await panel.onSubmit(TELNET_SUBMISSION);

    expect(secretDelete).not.toHaveBeenCalledWith(secretKey);
    expect(await ctx.secretVault!.get(secretKey)).toBe("proxy-secret");
  });
});

describe("nexus.server.copyInfo — telnet servers (MINOR-4)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registeredCommands.clear();
  });

  it.each(["external", "missing"])("hides dormant usernames in %s server picks and copied connection info", async (kind) => {
    const server = makeServer({ username: "dormant-root", authProfileId: "profile", host: "example.com" });
    const profile: AuthProfile = { id: "profile", name: "Provider", authType: "external",
      external: { version: 1, method: "password", invocation: { executable: "/never-run", args: [] } } };
    const { ctx } = setupHarness({ profiles: [], activeTunnels: [], servers: [server], authProfiles: kind === "external" ? [profile] : [] });
    registerServerCommands(ctx);
    await pickServer(ctx.core);
    const choices = await vi.mocked(vscode.window.showQuickPick).mock.calls.at(-1)?.[0];
    expect(choices?.[0].description).toBe("example.com:22");
    expect(choices?.[0].description).not.toContain("dormant-root");
    await registeredCommands.get("nexus.server.copyInfo")!("srv-1");
    expect(vscode.env.clipboard.writeText).toHaveBeenCalledWith("example.com:22");
    expect(vi.mocked(vscode.env.clipboard.writeText).mock.calls.at(-1)?.[0]).not.toContain("dormant-root");
  });

  // ⊘ A telnet server has no username, so the old template produced a leading
  // "@" — `@10.0.0.1:23` — which is not a paste-able address in a ticket or a
  // shell. Discriminating because the SSH control below proves the `user@`
  // form is still emitted where there IS a user.
  it("omits the empty username and its @ separator", async () => {
    const { ctx } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ protocol: "telnet", username: "", host: "10.0.0.1", port: 2001 })]
    });
    registerServerCommands(ctx);

    await registeredCommands.get("nexus.server.copyInfo")!("srv-1");

    expect(vscode.env.clipboard.writeText).toHaveBeenCalledWith("10.0.0.1:2001");
  });

  it("still emits user@host:port for an SSH server (control)", async () => {
    const { ctx } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ username: "dev", host: "example.com", port: 22 })]
    });
    registerServerCommands(ctx);

    await registeredCommands.get("nexus.server.copyInfo")!("srv-1");

    expect(vscode.env.clipboard.writeText).toHaveBeenCalledWith("dev@example.com:22");
  });

  it("still carries the BMC address alongside", async () => {
    const { ctx } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ protocol: "telnet", username: "", host: "10.0.0.1", port: 23, ipmiHost: "10.9.9.9" })]
    });
    registerServerCommands(ctx);

    await registeredCommands.get("nexus.server.copyInfo")!("srv-1");

    expect(vscode.env.clipboard.writeText).toHaveBeenCalledWith("10.0.0.1:23\nIPMI/BMC: 10.9.9.9");
  });

  // P3-2 (Fable) — an addressless placeholder has no console address, so Copy Info
  // must not paste the nonsense ":0"; it heads with "(no console address)" and
  // still carries the BMC line, which is often the only usable address. ⊘ Emitting
  // `${host}:${port}` renders ":0".
  it("P3-2 — renders '(no console address)' for an addressless placeholder and keeps the BMC line", async () => {
    const { ctx } = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [makeServer({ addressless: true, host: "", port: 0, username: "admin", ipmiHost: "10.9.9.9", origin: { sourceId: "s", externalId: "e", syncedAt: 1 } })]
    });
    registerServerCommands(ctx);

    await registeredCommands.get("nexus.server.copyInfo")!("srv-1");

    const copied = vi.mocked(vscode.env.clipboard.writeText).mock.calls[0][0];
    expect(copied).toContain("(no console address)");
    expect(copied).not.toContain(":0");
    expect(copied).toContain("IPMI/BMC: 10.9.9.9");
  });
});

// ---------------------------------------------------------------------------
// #84 P1 (Codex, serialization audit) — folder ops that persist a FULL server
// snapshot must serialize under configMutationLock, or a concurrent background
// port-heal (or any other writer) can clobber the folder result or have its own
// port write reverted on reload. Uses a REAL NexusCore + a gated repository so
// the heal's write can be held in flight while the folder op commits.
// ---------------------------------------------------------------------------
describe("folder-op serialization (#84 P1)", () => {
  class GatedRepo extends InMemoryConfigRepository {
    private armed = false;
    private releaseFn: () => void = () => {};
    private startedFn: () => void = () => {};
    public gate = new Promise<void>((r) => (this.releaseFn = r));
    public firstGatedSaveStarted = new Promise<void>((r) => (this.startedFn = r));
    public arm(): void {
      this.armed = true;
    }
    public releaseGate(): void {
      this.releaseFn();
    }
    public override async saveServers(servers: ServerConfig[]): Promise<void> {
      if (this.armed) {
        this.armed = false; // gate ONLY the first save after arming
        this.startedFn();
        await this.gate;
      }
      return super.saveServers(servers);
    }
  }

  function realCtx(core: NexusCore, extra: Partial<CmdCtx> = {}): CmdCtx {
    return { core, ...extra } as unknown as CmdCtx;
  }

  function telnetServer(id: string, group: string, port: number): ServerConfig {
    return {
      id,
      name: id,
      host: "10.0.0.9",
      port,
      protocol: "telnet",
      username: "admin",
      authType: "agent",
      isHidden: false,
      group,
      origin: { sourceId: "src-1", externalId: id, syncedAt: 1, syncedHost: "10.0.0.9", syncedPort: port, syncedProtocol: "telnet" }
    };
  }

  const healReport = (externalId: string, port: number) => ({
    contractVersion: 1 as const,
    statuses: { [externalId]: { state: "running" as const, consolePort: port } }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    registeredCommands.clear();
  });

  it("nexus.group.rename does not clobber a concurrent port-heal: the folder move stands AND the healed port survives (⊘ dropping the runExclusive lets the rename's stale snapshot revert the heal)", async () => {
    const repo = new GatedRepo();
    const core = new NexusCore(repo);
    await core.initialize();
    await core.addServersBatch([telnetServer("t1", "Old", 32769)], ["Old"]);
    registerServerCommands(realCtx(core));

    vi.mocked(vscode.window.showInputBox).mockResolvedValue("New");

    repo.arm();
    const renameP = registeredCommands.get("nexus.group.rename")!(new FolderTreeItem("Old", "Old")) as Promise<void>;
    await repo.firstGatedSaveStarted; // the rename's saveServers is blocked

    // A background heal (serialized like refreshStatus does) re-ports t1.
    const healP = configMutationLock.runExclusive(() => core.healSyncedConsolePorts("src-1", healReport("t1", 32800)));
    await new Promise((r) => setTimeout(r, 0));

    repo.releaseGate();
    await Promise.all([renameP, healP]);

    const t1 = (await repo.getServers()).find((s) => s.id === "t1");
    expect(t1?.group).toBe("New"); // folder rename stands
    expect(t1?.port).toBe(32800); // heal survives (not reverted on disk)
  });

  it("a folder rename does not clobber a concurrent server EDIT of an UNRELATED server (a latent race even before the heal) (⊘ dropping the runExclusive lets the rename's stale snapshot revert the edit)", async () => {
    const repo = new GatedRepo();
    const core = new NexusCore(repo);
    await core.initialize();
    // t1 lives in "Old" (to be renamed); x1 lives in an untouched folder.
    const x1 = telnetServer("x1", "Keep", 22);
    await core.addServersBatch([telnetServer("t1", "Old", 32769), x1], ["Old", "Keep"]);
    registerServerCommands(realCtx(core));

    vi.mocked(vscode.window.showInputBox).mockResolvedValue("New");

    repo.arm();
    const renameP = registeredCommands.get("nexus.group.rename")!(new FolderTreeItem("Old", "Old")) as Promise<void>;
    await repo.firstGatedSaveStarted; // the rename's saveServers is blocked

    // A concurrent server edit (serialized like nexus.server.edit) changes x1's
    // host — replacing its object in the map, which the rename's stale snapshot
    // (holding x1's original object) would revert.
    const editP = configMutationLock.runExclusive(() => core.addOrUpdateServer({ ...x1, host: "10.9.9.9" }));
    await new Promise((r) => setTimeout(r, 0));
    repo.releaseGate();
    await Promise.all([renameP, editP]);

    const persisted = await repo.getServers();
    expect(persisted.find((s) => s.id === "t1")?.group).toBe("New"); // rename stands
    expect(persisted.find((s) => s.id === "x1")?.host).toBe("10.9.9.9"); // edit survives
  });

  it("nexus.group.remove (delete contents) does not clobber a concurrent port-heal on a SURVIVOR: the deleted server stays deleted AND the survivor's healed port survives (⊘ dropping the runExclusive lets the cascade's stale snapshot revert the heal)", async () => {
    const repo = new GatedRepo();
    const core = new NexusCore(repo);
    await core.initialize();
    // t1 is in the folder being deleted; s1 (a survivor, telnet, sync-owned) is elsewhere.
    await core.addServersBatch(
      [telnetServer("t1", "Trash", 22), telnetServer("s1", "Keep", 32769)],
      ["Trash", "Keep"]
    );
    // Delete contents tears the deleted server's runtime down (#158), so the
    // owners teardownServerRuntime reaches have to exist; t1 has nothing open.
    registerProfileCommands(realCtx(core, {
      terminalsByServer: new Map(),
      tunnelManager: { stop: vi.fn() } as unknown as CmdCtx["tunnelManager"],
      sshPool: { disconnect: vi.fn() } as unknown as CmdCtx["sshPool"]
    }) as never);

    mockShowWarningMessage.mockResolvedValue("Delete contents");

    repo.arm();
    const removeP = registeredCommands.get("nexus.group.remove")!(new FolderTreeItem("Trash", "Trash")) as Promise<void>;
    await repo.firstGatedSaveStarted; // the cascade's saveServers is blocked

    const healP = configMutationLock.runExclusive(() => core.healSyncedConsolePorts("src-1", healReport("s1", 32800)));
    await new Promise((r) => setTimeout(r, 0));
    repo.releaseGate();
    await Promise.all([removeP, healP]);

    const persisted = await repo.getServers();
    expect(persisted.find((s) => s.id === "t1")).toBeUndefined(); // deleted stays deleted
    expect(persisted.find((s) => s.id === "s1")?.port).toBe(32800); // survivor's heal survives
  });

  it("nexus.server.deployKey (key conversion) does not clobber a concurrent heal of an UNRELATED telnet server, and builds from the LIVE deploy target (⊘ dropping the runExclusive+re-read lets the conversion's stale snapshot revert the heal)", async () => {
    const repo = new GatedRepo();
    const core = new NexusCore(repo);
    await core.initialize();
    // d1 is the ssh server being converted to key auth; t1 is an unrelated telnet
    // node a background refresh heals while the deploy/prompt awaits.
    const d1: ServerConfig = {
      id: "d1",
      name: "deploy-target",
      host: "10.0.0.1",
      port: 22,
      username: "dev",
      authType: "agent",
      isHidden: false
    };
    await core.addServersBatch([d1, telnetServer("t1", "Keep", 32769)]);

    const sshFactory = { connect: vi.fn(async () => ({ dispose: vi.fn() })) };
    registerServerCommands(realCtx(core, { sshFactory: sshFactory as unknown as CmdCtx["sshFactory"] }));

    vi.mocked(findLocalKeyPairs).mockResolvedValue([
      { name: "id_ed25519", publicKeyPath: "/home/user/.ssh/id_ed25519.pub", privateKeyPath: "/home/user/.ssh/id_ed25519" }
    ]);
    vi.mocked(readFile).mockResolvedValue(Buffer.from("ssh-ed25519 AAAAKEY user@host"));
    // pickKeyForDeployment's quick pick → choose the existing key.
    vi.mocked(vscode.window.showQuickPick).mockResolvedValue({
      keyPair: { name: "id_ed25519", publicKeyPath: "/home/user/.ssh/id_ed25519.pub", privateKeyPath: "/home/user/.ssh/id_ed25519" }
    } as unknown as vscode.QuickPickItem);
    // withProgress runs its callback (connect + deploy) directly.
    vi.mocked(vscode.window.withProgress).mockImplementation(async (_opts, task) => task({ report: vi.fn() }, {} as vscode.CancellationToken));
    // pickDeployConversionMode → "Use standalone key".
    vi.mocked(vscode.window.showInformationMessage).mockResolvedValue("Use standalone key" as unknown as vscode.MessageItem);

    repo.arm();
    const deployP = registeredCommands.get("nexus.server.deployKey")!(new ServerTreeItem(d1, false)) as Promise<void>;
    await repo.firstGatedSaveStarted; // the conversion write's saveServers is blocked

    const healP = configMutationLock.runExclusive(() => core.healSyncedConsolePorts("src-1", healReport("t1", 32800)));
    await new Promise((r) => setTimeout(r, 0));
    repo.releaseGate();
    await Promise.all([deployP, healP]);

    const persisted = await repo.getServers();
    expect(persisted.find((s) => s.id === "d1")?.authType).toBe("key"); // conversion stands
    expect(persisted.find((s) => s.id === "d1")?.keyPath).toBe("/home/user/.ssh/id_ed25519");
    expect(persisted.find((s) => s.id === "t1")?.port).toBe(32800); // unrelated heal survives
  });

  // #84 P2 (Codex) — the key is deployed to the CAPTURED endpoint; if the live
  // connection identity (host/port/proxy/username) changed while the deploy or
  // conversion prompt was open, converting would switch a box that never got the
  // key to key auth. The conversion must ABORT instead. Uses a plain repo — the
  // edit lands during the conversion prompt, BEFORE the conversion write.
  function deployKit(core: NexusCore, sshFactory: { connect: ReturnType<typeof vi.fn> }): void {
    registerServerCommands(realCtx(core, { sshFactory: sshFactory as unknown as CmdCtx["sshFactory"] }));
    vi.mocked(findLocalKeyPairs).mockResolvedValue([
      { name: "id_ed25519", publicKeyPath: "/home/user/.ssh/id_ed25519.pub", privateKeyPath: "/home/user/.ssh/id_ed25519" }
    ]);
    vi.mocked(readFile).mockResolvedValue(Buffer.from("ssh-ed25519 AAAAKEY user@host"));
    vi.mocked(vscode.window.withProgress).mockImplementation(async (_opts, task) => task({ report: vi.fn() }, {} as vscode.CancellationToken));
  }
  const sshDeploy = () => ({ connect: vi.fn(async () => ({ dispose: vi.fn() })) });

  it("nexus.server.deployKey ABORTS the conversion when the connection identity changed during deploy (standalone) — the box is NOT switched to key auth and the concurrent edit survives (⊘ skipping the identity revalidation switches a box that never received the key to key auth)", async () => {
    const core = new NexusCore(new InMemoryConfigRepository());
    await core.initialize();
    const d1: ServerConfig = { id: "d1", name: "deploy-target", host: "10.0.0.1", port: 22, username: "dev", authType: "agent", isHidden: false };
    await core.addOrUpdateServer(d1);
    deployKit(core, sshDeploy());

    vi.mocked(vscode.window.showQuickPick).mockResolvedValue({
      keyPair: { name: "id_ed25519", publicKeyPath: "/home/user/.ssh/id_ed25519.pub", privateKeyPath: "/home/user/.ssh/id_ed25519" }
    } as unknown as vscode.QuickPickItem);
    // The conversion-mode prompt is the last await before the write: a concurrent
    // edit changes d1's HOST (an identity field) while it is open.
    vi.mocked(vscode.window.showInformationMessage).mockImplementation((async () => {
      await core.addOrUpdateServer({ ...d1, host: "10.9.9.9" });
      return "Use standalone key";
    }) as unknown as typeof vscode.window.showInformationMessage);

    await registeredCommands.get("nexus.server.deployKey")!(new ServerTreeItem(d1, false));

    const live = core.getServer("d1");
    expect(live?.authType).toBe("agent"); // NOT switched to key auth
    expect(live?.host).toBe("10.9.9.9"); // the concurrent edit survives
    expect(mockShowWarningMessage).toHaveBeenCalledWith(expect.stringContaining("connection target changed"));
  });

  it("nexus.server.deployKey ABORTS the conversion when the identity changed during deploy (profile-linked branch) — same revalidation (⊘ skipping it links a moved box to a key auth profile it can't use)", async () => {
    const core = new NexusCore(new InMemoryConfigRepository());
    await core.initialize();
    const d1: ServerConfig = { id: "d1", name: "deploy-target", host: "10.0.0.1", port: 22, username: "dev", authType: "agent", isHidden: false };
    await core.addOrUpdateServer(d1);
    // A matching key auth profile so pickOrCreateKeyAuthProfile resolves without creating one.
    await core.addOrUpdateAuthProfile({ id: "kp1", name: "K", username: "dev", authType: "key", keyPath: "/home/user/.ssh/id_ed25519" });
    deployKit(core, sshDeploy());

    vi.mocked(vscode.window.showQuickPick)
      .mockResolvedValueOnce({
        keyPair: { name: "id_ed25519", publicKeyPath: "/home/user/.ssh/id_ed25519.pub", privateKeyPath: "/home/user/.ssh/id_ed25519" }
      } as unknown as vscode.QuickPickItem)
      .mockResolvedValueOnce({ profile: { id: "kp1", name: "K", username: "dev", authType: "key", keyPath: "/home/user/.ssh/id_ed25519" } } as unknown as vscode.QuickPickItem);
    // Edit d1's PORT (identity) during the conversion-mode prompt → then choose profile.
    vi.mocked(vscode.window.showInformationMessage).mockImplementation((async () => {
      await core.addOrUpdateServer({ ...d1, port: 2222 });
      return "Use key auth profile";
    }) as unknown as typeof vscode.window.showInformationMessage);

    await registeredCommands.get("nexus.server.deployKey")!(new ServerTreeItem(d1, false));

    const live = core.getServer("d1");
    expect(live?.authType).toBe("agent"); // NOT switched to key auth
    expect(live?.authProfileId).toBeUndefined(); // not linked to the profile
    expect(live?.port).toBe(2222); // the concurrent edit survives
    expect(mockShowWarningMessage).toHaveBeenCalledWith(expect.stringContaining("connection target changed"));
  });

  it("(#84 P2-1) deployKey runs the password cleanup ONLY on a SUCCESSFUL conversion — an aborted conversion neither announces 'switched to key auth' nor deletes the stored password (⊘ running cleanup regardless of success announces a false switch and offers a still-password-auth record's password for deletion)", async () => {
    const core = new NexusCore(new InMemoryConfigRepository());
    await core.initialize();
    const d1: ServerConfig = { id: "d1", name: "deploy-target", host: "10.0.0.1", port: 22, username: "dev", authType: "password", isHidden: false };
    await core.addOrUpdateServer(d1);
    const vaultGet = vi.fn(async () => "stored-pw");
    const vaultDelete = vi.fn(async () => {});
    deployKit(core, sshDeploy());
    // Attach a vault so the (buggy) cleanup could act.
    registerServerCommands(realCtx(core, {
      sshFactory: sshDeploy() as unknown as CmdCtx["sshFactory"],
      secretVault: { get: vaultGet, store: vi.fn(async () => {}), delete: vaultDelete } as unknown as CmdCtx["secretVault"]
    }));

    vi.mocked(vscode.window.showQuickPick).mockResolvedValue({
      keyPair: { name: "id_ed25519", publicKeyPath: "/home/user/.ssh/id_ed25519.pub", privateKeyPath: "/home/user/.ssh/id_ed25519" }
    } as unknown as vscode.QuickPickItem);
    // Mode prompt: edit d1's host (identity change → abort). The removal
    // announcement, if the buggy cleanup ran, would return the delete action.
    vi.mocked(vscode.window.showInformationMessage).mockImplementation((async (msg: string) => {
      if (typeof msg === "string" && msg.includes("Choose how to use it")) {
        await core.addOrUpdateServer({ ...d1, host: "10.9.9.9" });
        return "Use standalone key";
      }
      return "Remove stored password";
    }) as unknown as typeof vscode.window.showInformationMessage);

    await registeredCommands.get("nexus.server.deployKey")!(new ServerTreeItem(d1, false));

    // Conversion aborted, so the cleanup must not have run at all.
    expect(vi.mocked(vscode.window.showInformationMessage)).not.toHaveBeenCalledWith(
      expect.stringContaining("switched to key authentication"),
      expect.anything()
    );
    expect(vaultDelete).not.toHaveBeenCalled();
    expect(core.getServer("d1")?.authType).toBe("password"); // never converted
  });

  it("(#84 P2-2) deployKey ABORTS when the linked profile's USERNAME changed during deploy — the stored username field is unchanged (profile-linked) but the effective account the key was authorized for moved (⊘ comparing the stored username instead of the resolved effective one converts a moved account to key auth)", async () => {
    const core = new NexusCore(new InMemoryConfigRepository());
    await core.initialize();
    // Profile-linked server: stored username blank, effective username comes from p1.
    await core.addOrUpdateAuthProfile({ id: "p1", name: "P", username: "old-acct", authType: "password" });
    const d1: ServerConfig = { id: "d1", name: "deploy-target", host: "10.0.0.1", port: 22, username: "", authType: "agent", authProfileId: "p1", isHidden: false };
    await core.addOrUpdateServer(d1);
    deployKit(core, sshDeploy());

    vi.mocked(vscode.window.showQuickPick).mockResolvedValue({
      keyPair: { name: "id_ed25519", publicKeyPath: "/home/user/.ssh/id_ed25519.pub", privateKeyPath: "/home/user/.ssh/id_ed25519" }
    } as unknown as vscode.QuickPickItem);
    // During the mode prompt, the linked profile's username changes — the key was
    // installed for "old-acct", the profile now resolves to "new-acct".
    vi.mocked(vscode.window.showInformationMessage).mockImplementation((async () => {
      await core.addOrUpdateAuthProfile({ id: "p1", name: "P", username: "new-acct", authType: "password" });
      return "Use standalone key";
    }) as unknown as typeof vscode.window.showInformationMessage);

    await registeredCommands.get("nexus.server.deployKey")!(new ServerTreeItem(d1, false));

    const live = core.getServer("d1");
    expect(live?.authType).toBe("agent"); // NOT switched to key auth
    expect(live?.authProfileId).toBe("p1"); // still profile-linked, unchanged
    expect(mockShowWarningMessage).toHaveBeenCalledWith(expect.stringContaining("connection target changed"));
  });
});

/**
 * WEB CONSOLE ON THE CONNECT REFUSAL — a Proxmox guest with no qemu-guest-agent
 * has no IP, ever. The neutral refusal tells its owner to wait for an address
 * and re-sync, which is three wrong statements and no way forward, while the
 * feature that does work (Open Web Console — vmid + node, no address needed)
 * goes unmentioned. The offer is made ONLY where the capability is established,
 * so an IP-less NetBox row keeps the neutral text.
 */
describe("connectServer — addressless placeholder that has a web console", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registeredCommands.clear();
  });

  function addresslessHarness(offersConsole?: boolean) {
    const harness = setupHarness({
      profiles: [],
      activeTunnels: [],
      servers: [
        makeServer({
          id: "vm-1",
          name: "build-vm",
          addressless: true,
          host: "",
          port: 0,
          origin: { sourceId: "src", externalId: "101", syncedAt: 1 }
        })
      ]
    });
    if (offersConsole !== undefined) {
      harness.ctx.serverOffersWebConsole = () => offersConsole;
    }
    return harness;
  }

  function messagesFrom(mock: { mock: { calls: unknown[][] } }): string[] {
    return mock.mock.calls.map((call) => String(call[0]));
  }

  it("offers Open Web Console as an ACTION on the refusal, and clicking it opens the console for that server (⊘ an information-only message leaves the user reading about a feature instead of using it)", async () => {
    const { ctx } = addresslessHarness(true);
    mockShowWarningMessage.mockResolvedValue("Open Web Console");

    await connectServer(ctx, "vm-1");
    await flushPromises();

    const call = mockShowWarningMessage.mock.calls.at(-1)!;
    expect(String(call[0])).toMatch(/web console/i);
    expect(String(call[0])).toContain("build-vm");
    expect(call.slice(1)).toEqual(["Open Web Console"]);
    // The id, not the tree item: `resolveServerArg` re-resolves it against live
    // core, which is what keeps a just-deleted row from being opened.
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith("nexus.inventory.openWebConsole", "vm-1");
    expect(SshPty).not.toHaveBeenCalled();
  });

  it("keeps the NEUTRAL message, with no console button, for an addressless device whose source offers none — an IP-less NetBox row (⊘ offering the console unconditionally points the user at a button that is not on the row)", async () => {
    const { ctx } = addresslessHarness(false);

    await connectServer(ctx, "vm-1");
    await flushPromises();

    const infos = messagesFrom(vi.mocked(vscode.window.showInformationMessage) as never);
    expect(infos.some((m) => /no console address/i.test(m) && /Host, Port and connection settings/i.test(m))).toBe(true);
    expect(infos.some((m) => /Re-sync the source if it later reports an address/i.test(m))).toBe(true);
    expect(infos.every((m) => !/web console/i.test(m))).toBe(true);
    // No action button either — the refusal must not carry one for a row whose
    // right-click menu has no console entry.
    expect(mockShowWarningMessage.mock.calls.some((call) => call.includes("Open Web Console"))).toBe(false);
    expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("nexus.inventory.openWebConsole", expect.anything());
  });

  it("does the same when no capability answer is wired at all (⊘ treating an absent predicate as 'console available' offers it on every addressless server in every host that does not supply one)", async () => {
    const { ctx } = addresslessHarness(undefined);

    await connectServer(ctx, "vm-1");
    await flushPromises();

    const infos = messagesFrom(vi.mocked(vscode.window.showInformationMessage) as never);
    expect(infos.some((m) => /no console address/i.test(m) && /Host, Port and connection settings/i.test(m))).toBe(true);
    expect(infos.every((m) => !/web console/i.test(m))).toBe(true);
    expect(mockShowWarningMessage.mock.calls.some((call) => call.includes("Open Web Console"))).toBe(false);
    expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("nexus.inventory.openWebConsole", expect.anything());
  });

  /**
   * THE OFFER MUST NOT HOLD THE CALLER. `connectServer` is awaited by commands
   * that carry on afterwards: Run Macro on Server and Connect and Run Script
   * both await it before waiting on their own settle signal, and the URI handler
   * awaits the connect command before opening SFTP. `showWarningMessage` does
   * not settle until the toast is clicked or dismissed, and `onConnectFailed`
   * does not release those callers — they wait on `connectServer`'s own promise.
   * So the notification is fired and forgotten, and this test holds the toast
   * unanswered while it watches the promise settle. Note the assertions run
   * against the LIVE promise: a test that discards it cannot see the hang.
   */
  it("settles its promise while the console notification is still on screen, and the button works after it has returned (⊘ awaiting the toast leaves Run Macro on Server and Connect and Run Script hung until the user answers it)", async () => {
    const { ctx } = addresslessHarness(true);
    // The user has neither clicked nor dismissed; we answer it by hand, later.
    let answerNotification!: (choice: string | undefined) => void;
    mockShowWarningMessage.mockReturnValue(
      new Promise<string | undefined>((resolve) => {
        answerNotification = resolve;
      })
    );
    const onConnectFailed = vi.fn();

    let settled = false;
    const connecting = connectServer(ctx, "vm-1", { onConnectFailed }).then(() => {
      settled = true;
    });
    await flushPromises();

    // The toast is up and unanswered...
    expect(mockShowWarningMessage).toHaveBeenCalledTimes(1);
    expect(String(mockShowWarningMessage.mock.calls[0][0])).toMatch(/web console/i);
    // ...and the connect call is already over.
    expect(settled).toBe(true);

    // The watchdog signal still comes FIRST, before the notification is raised:
    // the wrappers arm a 90s timer, and a refusal announced only after the user
    // answers would sit out the whole of it and end in a misleading timeout.
    expect(onConnectFailed).toHaveBeenCalledTimes(1);
    expect(String(onConnectFailed.mock.calls[0][0])).toMatch(/web console/i);
    expect(onConnectFailed.mock.invocationCallOrder[0]).toBeLessThan(
      mockShowWarningMessage.mock.invocationCallOrder[0]
    );

    // Detaching must not cost the button: a click after the return still opens
    // the console.
    expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("nexus.inventory.openWebConsole", "vm-1");
    answerNotification("Open Web Console");
    await flushPromises();
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith("nexus.inventory.openWebConsole", "vm-1");

    await connecting;
  });

  it("surfaces a failure to open the console instead of leaving an unhandled rejection on the detached offer (⊘ a detached chain with no failure path loses the error and the button appears to do nothing)", async () => {
    const { ctx } = addresslessHarness(true);
    mockShowWarningMessage.mockResolvedValue("Open Web Console");
    vi.mocked(vscode.commands.executeCommand).mockRejectedValueOnce(new Error("no console for vm-1"));

    await connectServer(ctx, "vm-1");
    await flushPromises();

    const errors = messagesFrom(mockShowErrorMessage as never);
    expect(errors.some((m) => /web console/i.test(m) && /no console for vm-1/.test(m))).toBe(true);
  });
});
