/**
 * Config-wide operations cover every persisted collection (issue #149, Codex P1
 * on PR #157): the Encrypted Backup and its import, Export for Sharing, and
 * Delete All Data, for the three collections they used to skip — Local Server
 * profiles and the saved TFTP / DHCP profiles — plus the trusted SSH host keys.
 *
 * Every test here drives the real registered command (`nexus.config.*`) against
 * a real NexusCore over an InMemoryConfigRepository; only the VS Code surface is
 * a double. The runtime teardown the commands delegate (stopping a Local Server,
 * stopping the TFTP/DHCP daemon) is observed through the `ConfigRuntimeHooks`
 * seam so each test can see WHEN it ran relative to the profile removal.
 */
import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const registeredCommands = new Map<string, (...args: unknown[]) => unknown>();
const mockShowInformationMessage = vi.fn();
const mockShowErrorMessage = vi.fn();
const mockShowWarningMessage = vi.fn();
const mockShowQuickPick = vi.fn();
const mockShowSaveDialog = vi.fn();
const mockShowOpenDialog = vi.fn();
const mockShowInputBox = vi.fn();
const mockWriteFile = vi.fn();
const mockReadFile = vi.fn();
const mockReadDirectory = vi.fn();
const mockStat = vi.fn();
const mockCreateDirectory = vi.fn();
const mockExecuteCommand = vi.fn();
const mockConfigUpdate = vi.fn();
const configValues = new Map<string, unknown>();
const allMocks = [
  mockShowInformationMessage,
  mockShowErrorMessage,
  mockShowWarningMessage,
  mockShowQuickPick,
  mockShowSaveDialog,
  mockShowOpenDialog,
  mockShowInputBox,
  mockWriteFile,
  mockReadFile,
  mockReadDirectory,
  mockStat,
  mockCreateDirectory,
  mockExecuteCommand,
  mockConfigUpdate
];

vi.mock("vscode", () => ({
  commands: {
    registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
      registeredCommands.set(id, handler);
      return { dispose: () => undefined };
    },
    executeCommand: (...args: unknown[]) => mockExecuteCommand(...args)
  },
  window: {
    showInformationMessage: (...args: unknown[]) => mockShowInformationMessage(...args),
    showErrorMessage: (...args: unknown[]) => mockShowErrorMessage(...args),
    showWarningMessage: (...args: unknown[]) => mockShowWarningMessage(...args),
    showQuickPick: (...args: unknown[]) => mockShowQuickPick(...args),
    showSaveDialog: (...args: unknown[]) => mockShowSaveDialog(...args),
    showOpenDialog: (...args: unknown[]) => mockShowOpenDialog(...args),
    showInputBox: (...args: unknown[]) => mockShowInputBox(...args),
    withProgress: (_opts: unknown, task: (progress: unknown, token: unknown) => Promise<void>) =>
      task({ report: () => undefined }, { isCancellationRequested: false, onCancellationRequested: () => undefined })
  },
  env: { clipboard: { readText: async () => "" } },
  workspace: {
    fs: {
      writeFile: (...args: unknown[]) => mockWriteFile(...args),
      readFile: (...args: unknown[]) => mockReadFile(...args),
      readDirectory: (...args: unknown[]) => mockReadDirectory(...args),
      stat: (...args: unknown[]) => mockStat(...args),
      createDirectory: (...args: unknown[]) => mockCreateDirectory(...args)
    },
    workspaceFolders: [{ uri: { fsPath: "/workspace", scheme: "file", path: "/workspace" }, name: "workspace", index: 0 }],
    getConfiguration: (section: string) => ({
      get: (key: string, fallback?: unknown) => configValues.has(`${section}.${key}`) ? configValues.get(`${section}.${key}`) : fallback,
      inspect: (key: string) => ({ defaultValue: undefined, globalValue: configValues.get(`${section}.${key}`), workspaceValue: undefined }),
      update: async (key: string, value: unknown) => {
        await mockConfigUpdate(section, key, value);
        if (value === undefined) configValues.delete(`${section}.${key}`);
        else configValues.set(`${section}.${key}`, JSON.parse(JSON.stringify(value)));
      }
    })
  },
  Uri: {
    file: (fsPath: string) => ({ fsPath, scheme: "file" }),
    joinPath: (base: { fsPath: string; scheme: string }, ...parts: string[]) => ({
      fsPath: [base.fsPath, ...parts].join("/").replace(/\/+/g, "/"),
      scheme: base.scheme
    })
  },
  FileType: { File: 1, Directory: 2 },
  ConfigurationTarget: { Global: 1 },
  ProgressLocation: { Notification: 15 },
  QuickPickItemKind: { Separator: -1, Default: 0 }
}));

/**
 * The backup cipher runs for real, with only its 210,000-iteration key
 * derivation swapped for a fast one: that derivation put a test that encrypts
 * and decrypts a few times over the unit timeout, and it has its own suite
 * (`configCrypto.test.ts`). What THIS file asserts is which half of the file a
 * value lands in and that the seal refuses an edited file — the helper keeps
 * AES-GCM, the wrong-password refusal and the seal real.
 */
vi.mock("node:crypto", async (importOriginal) =>
  (await import("../helpers/fastBackupKdf")).withFastPbkdf2(await importOriginal<typeof import("node:crypto")>())
);

import type * as vscode from "vscode";
import { registerConfigCommands, isValidExport, type ConfigRuntimeHooks } from "../../src/commands/configCommands";
import { NexusCore } from "../../src/core/nexusCore";
import { InMemoryConfigRepository } from "../../src/storage/inMemoryConfigRepository";
import { InMemoryMacroStore } from "../../src/storage/inMemoryMacroStore";
import { setActiveMacroStore } from "../../src/macroSettings";
import { decrypt, encrypt } from "../../src/utils/configCrypto";
import type { SecretVault, SshConnection, SshConnector } from "../../src/services/ssh/contracts";
import type { LocalServerConfig } from "../../src/models/localServer";
import type { DhcpConfigProfile, TftpConfigProfile } from "../../src/models/networkServerProfile";
import type { AuthProfile, LocalShellProfile, SerialProfile, ServerConfig, TunnelProfile } from "../../src/models/config";
import { ProxySshFactory } from "../../src/services/ssh/proxySshFactory";
import { agentFallbackPasswordSecretKey, SilentAuthSshFactory } from "../../src/services/ssh/silentAuth";
import { SshConnectionPool } from "../../src/services/ssh/sshConnectionPool";
import { currentProxyPasswordSecretKey, legacyProxyPasswordSecretKey, proxyPasswordSecretKey } from "../../src/services/ssh/proxyPasswordKeys";
import { watchPoolInvalidationOnConfigMutation } from "../../src/services/ssh/poolConfigInvalidation";
import { KeySerializedSecretVault } from "../../src/services/ssh/keySerializedSecretVault";
import type { PasswordBearingProxy } from "../../src/services/ssh/proxyPasswordKeys";

/** The extension's wiring: deletes go through the per-key write queue, guarded by the delete-time re-check. */
function endpointDeleter(vault: SecretVault) {
  const serialized = new KeySerializedSecretVault(vault);
  return (id: string, proxy: PasswordBearingProxy, stillUnused: () => boolean): Promise<boolean> =>
    serialized.deleteIf(proxyPasswordSecretKey(id, proxy), stillUnused);
}

// The saved proxy password is keyed by the endpoint it belongs to (LOCAL_ENDPOINT's proxy below).
const LAB_PROXY = { type: "socks5" as const, host: "proxy.lab", port: 1080, username: "pxuser" };
const PROXY_KEY_1 = proxyPasswordSecretKey("srv-1", LAB_PROXY);
const PROXY_KEY_2 = proxyPasswordSecretKey("srv-2", LAB_PROXY);
const KNOWN_HOSTS_KEY = "nexus.ssh.knownHostFingerprints.v1";
const PASSWORD = "backup-pass-1";

class MockVault implements SecretVault {
  private readonly secrets = new Map<string, string>();
  async get(key: string) { return this.secrets.get(key); }
  async store(key: string, value: string) { this.secrets.set(key, value); }
  async delete(key: string) { this.secrets.delete(key); }
  keys(): string[] { return [...this.secrets.keys()]; }
}

/** A fingerprint in exactly the shape VscodeHostKeyVerifier writes. */
function fp(seed: string): string {
  return `SHA256:${createHash("sha256").update(seed).digest("base64").replace(/=+$/u, "")}`;
}

function makeLocalServer(overrides: Partial<LocalServerConfig> = {}): LocalServerConfig {
  return {
    id: "ls-1",
    name: "API",
    executable: "node",
    args: ["server.js", "--port", "8080"],
    cwd: "/srv/api",
    env: { API_TOKEN: "s3cr3t-token-value", NODE_OPTIONS: null },
    group: "Backends",
    autoRestart: true,
    maxAutoRestarts: 3,
    description: "Local API",
    ...overrides
  };
}

function makeTftp(overrides: Partial<TftpConfigProfile> = {}): TftpConfigProfile {
  return {
    id: "tftp-1",
    kind: "tftp",
    name: "Bench TFTP",
    config: { root: "/srv/tftp", port: 69, allowWrite: false, interface: "192.168.2.1" },
    ...overrides
  };
}

function makeDhcp(overrides: Partial<DhcpConfigProfile> = {}): DhcpConfigProfile {
  return {
    id: "dhcp-1",
    kind: "dhcp",
    name: "Bench DHCP",
    config: {
      rangeStart: "192.168.2.100",
      rangeEnd: "192.168.2.200",
      subnet: "255.255.255.0",
      gateway: "192.168.2.1",
      dns: ["1.1.1.1"],
      static: { "aa:bb:cc:dd:ee:ff": "192.168.2.10" },
      bootFileName: "ios.bin"
    },
    autoLinkTftp: true,
    ...overrides
  };
}

function makeLocalShell(overrides: Partial<LocalShellProfile> = {}): LocalShellProfile {
  return {
    id: "sh-1",
    name: "Dev shell",
    launchMode: "custom",
    shellPath: "/bin/bash",
    shellArgs: ["-l"],
    cwd: "/work",
    env: { GITHUB_TOKEN: "ghp-shell-secret-value", PAGER: "less" },
    ...overrides
  };
}

function makeSerial(overrides: Partial<SerialProfile> = {}): SerialProfile {
  return {
    id: "serial-1", name: "Console", path: "COM4", baudRate: 115200,
    dataBits: 8, stopBits: 1, parity: "none", rtscts: false, ...overrides
  };
}

function makeTunnel(overrides: Partial<TunnelProfile> = {}): TunnelProfile {
  return {
    id: "tunnel-1", name: "Web", localPort: 8080, remoteIP: "127.0.0.1",
    remotePort: 80, autoStart: false, ...overrides
  };
}

function makeServer(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    id: "srv-1",
    name: "Router",
    host: "10.0.0.1",
    port: 22,
    username: "admin",
    authType: "password",
    isHidden: false,
    ...overrides
  };
}

interface FakeContext {
  context: vscode.ExtensionContext;
  state: Map<string, unknown>;
}

function makeContext(): FakeContext {
  const state = new Map<string, unknown>();
  const context = {
    globalState: {
      get: (key: string, fallback?: unknown) => (state.has(key) ? state.get(key) : fallback),
      // JSON-cloned on write, as the real Memento does.
      update: async (key: string, value: unknown) => {
        if (value === undefined) state.delete(key);
        else state.set(key, JSON.parse(JSON.stringify(value)));
      },
      keys: () => [...state.keys()]
    },
    globalStorageUri: { fsPath: "/fake/global-storage", scheme: "file" }
  } as unknown as vscode.ExtensionContext;
  return { context, state };
}

interface Machine {
  core: NexusCore;
  vault: MockVault;
  ctx: FakeContext;
}

async function makeMachine(): Promise<Machine> {
  const core = new NexusCore(new InMemoryConfigRepository());
  await core.initialize();
  return { core, vault: new MockVault(), ctx: makeContext() };
}

function register(machine: Machine, runtime?: ConfigRuntimeHooks): void {
  registeredCommands.clear();
  registerConfigCommands(machine.core, machine.vault, machine.ctx.context, runtime);
}

/** Runs the real `nexus.config.export.backup` command and returns the file it wrote. */
async function exportBackup(machine: Machine): Promise<string> {
  register(machine);
  let written = "";
  mockShowInputBox.mockResolvedValueOnce(PASSWORD).mockResolvedValueOnce(PASSWORD);
  mockShowSaveDialog.mockResolvedValueOnce({ fsPath: "/fake/nexus-backup.json", scheme: "file" });
  mockWriteFile.mockImplementationOnce(async (_uri: unknown, data: Uint8Array) => {
    written = Buffer.from(data).toString("utf8");
  });
  await registeredCommands.get("nexus.config.export.backup")!();
  expect(written).not.toBe("");
  return written;
}

/** Runs the real `nexus.config.export` (Export for Sharing) command and returns the file it wrote. */
async function exportShare(machine: Machine): Promise<string> {
  register(machine);
  let written = "";
  mockShowSaveDialog.mockResolvedValueOnce({ fsPath: "/fake/nexus-shared.json", scheme: "file" });
  mockWriteFile.mockImplementationOnce(async (_uri: unknown, data: Uint8Array) => {
    written = Buffer.from(data).toString("utf8");
  });
  await registeredCommands.get("nexus.config.export")!();
  expect(written).not.toBe("");
  return written;
}

function decryptedSecretsOf(json: string): Record<string, unknown> {
  const parsed = JSON.parse(json) as { encryptedSecrets: Parameters<typeof decrypt>[0] };
  return JSON.parse(decrypt(parsed.encryptedSecrets, PASSWORD)) as Record<string, unknown>;
}

/** Drives `nexus.config.import` → Nexus Export File… → Merge/Replace → master password. */
async function runImport(
  machine: Machine,
  json: string,
  mode: "merge" | "replace",
  runtime?: ConfigRuntimeHooks
): Promise<void> {
  await runImportAllowingRefusal(machine, json, mode, runtime);
  expect(mockShowErrorMessage).not.toHaveBeenCalled();
}

/** The same drive, for a test that expects the import to be refused. Returns the error shown, or "". */
async function runImportAllowingRefusal(
  machine: Machine,
  json: string,
  mode: "merge" | "replace",
  runtime?: ConfigRuntimeHooks
): Promise<string> {
  register(machine, runtime);
  mockShowQuickPick
    .mockResolvedValueOnce({ value: "nexusExport" })
    .mockResolvedValueOnce({ label: mode === "merge" ? "Merge" : "Replace", value: mode });
  mockShowOpenDialog.mockResolvedValueOnce([{ fsPath: "/fake/nexus-backup.json", scheme: "file" }]);
  mockReadFile.mockResolvedValueOnce(Buffer.from(json, "utf8"));
  mockShowInputBox.mockResolvedValueOnce(PASSWORD);
  await registeredCommands.get("nexus.config.import")!();
  return String(mockShowErrorMessage.mock.calls[0]?.[0] ?? "");
}

/** Parses a backup file, lets the test edit it as an attacker holding the file (but not the password) could, and writes it back. */
function tamper(json: string, edit: (clear: Record<string, any>) => void, indent = 2): string {
  const parsed = JSON.parse(json) as Record<string, any>;
  edit(parsed);
  return JSON.stringify(parsed, null, indent);
}

/** A hand-built backup payload, encrypted the way exportBackup encrypts one. */
function backupJson(clear: Record<string, unknown>, secrets: Record<string, unknown>): string {
  return JSON.stringify({
    version: 2,
    exportType: "backup",
    exportedAt: new Date().toISOString(),
    inventoryStatusPollPerSource: true,
    servers: [],
    settings: {},
    ...clear,
    encryptedSecrets: encrypt(JSON.stringify(secrets), PASSWORD)
  });
}

function lastInfoMessage(): string {
  const calls = mockShowInformationMessage.mock.calls;
  return String(calls[calls.length - 1]?.[0] ?? "");
}

function recordingRuntime(core: NexusCore): ConfigRuntimeHooks & {
  stoppedLocalServers: Array<{ id: string; profileStillPresent: boolean }>;
  networkStops: Array<{ tftpProfiles: number; dhcpProfiles: number; localServers: number }>;
} {
  const stoppedLocalServers: Array<{ id: string; profileStillPresent: boolean }> = [];
  const networkStops: Array<{ tftpProfiles: number; dhcpProfiles: number; localServers: number }> = [];
  return {
    stoppedLocalServers,
    networkStops,
    stopLocalServer: async (configId: string) => {
      stoppedLocalServers.push({ id: configId, profileStillPresent: core.getLocalServer(configId) !== undefined });
    },
    stopNetworkServices: async () => {
      const snapshot = core.getSnapshot();
      networkStops.push({
        tftpProfiles: snapshot.tftpProfiles.length,
        dhcpProfiles: snapshot.dhcpProfiles.length,
        localServers: snapshot.localServers.length
      });
    },
    teardownServerRuntime: async () => undefined,
    stopTunnel: async () => undefined,
    activeTunnelIdForProfile: () => undefined,
    closeSerialProfileTerminals: () => undefined,
    closeLocalShellProfileTerminals: () => undefined
  };
}

function liveProfileRuntime(core: NexusCore) {
  const live = {
    servers: new Set<string>(),
    tunnels: new Set<string>(),
    serial: new Set<string>(),
    shells: new Set<string>()
  };
  const runtime = {
    ...recordingRuntime(core),
    teardownServerRuntime: async (id: string, shouldAbort?: () => boolean) => {
      if (!shouldAbort?.()) live.servers.delete(id);
    },
    stopTunnel: async (id: string) => { live.tunnels.delete(id); },
    activeTunnelIdForProfile: (id: string) =>
      id === "tunnel-1" && live.tunnels.has("active-tunnel-1") ? "active-tunnel-1" : undefined,
    closeSerialProfileTerminals: (id: string) => { live.serial.delete(id); },
    closeLocalShellProfileTerminals: (id: string) => { live.shells.delete(id); }
  };
  return { live, runtime };
}

const START_COMMANDS = [
  "nexus.localServer.start",
  "nexus.localServer.restart",
  "nexus.networkServer.start",
  "nexus.networkServer.restart"
];

beforeEach(async () => {
  configValues.clear();
  for (const mock of allMocks) mock.mockReset();
  mockConfigUpdate.mockResolvedValue(undefined);
  mockExecuteCommand.mockResolvedValue(undefined);
  registeredCommands.clear();
  const store = new InMemoryMacroStore();
  await store.initialize();
  setActiveMacroStore(store);
});

describe("Encrypted Backup — what it carries", () => {
  it("carries Local Server profiles in the clear WITHOUT their environment, which travels only inside the encrypted section", async () => {
    const source = await makeMachine();
    await source.core.addOrUpdateLocalServerConfig(makeLocalServer());
    await source.core.addOrUpdateLocalServerConfig(makeLocalServer({ id: "ls-2", name: "Worker", env: undefined, group: undefined }));

    const json = await exportBackup(source);
    const exported = JSON.parse(json) as { localServers?: LocalServerConfig[] };

    const { env: _env, ...clearRecord } = makeLocalServer();
    expect(exported.localServers).toEqual([clearRecord, makeLocalServer({ id: "ls-2", name: "Worker", env: undefined, group: undefined })]);
    expect(exported.localServers?.every((server) => !("env" in server))).toBe(true);
    // Neither the value nor even the variable's name is readable without the password.
    expect(json).not.toContain("s3cr3t-token-value");
    expect(json).not.toContain("API_TOKEN");

    expect(decryptedSecretsOf(json).localServerEnv).toEqual({
      "ls-1": { API_TOKEN: "s3cr3t-token-value", NODE_OPTIONS: null }
    });
  });

  it("carries the saved TFTP and DHCP profiles", async () => {
    const source = await makeMachine();
    await source.core.addOrUpdateTftpProfile(makeTftp());
    await source.core.addOrUpdateDhcpProfile(makeDhcp());

    const exported = JSON.parse(await exportBackup(source)) as Record<string, unknown>;

    expect(exported.tftpProfiles).toEqual([makeTftp()]);
    expect(exported.dhcpProfiles).toEqual([makeDhcp()]);
  });

  it("carries the trusted SSH host keys, inside the encrypted section only", async () => {
    const source = await makeMachine();
    const trusted = { "10.0.0.1:22": fp("router"), "bastion.lab:2222": fp("bastion") };
    source.ctx.state.set(KNOWN_HOSTS_KEY, trusted);

    const json = await exportBackup(source);

    expect(json).not.toContain(fp("router"));
    expect(json).not.toContain("bastion.lab");
    expect(decryptedSecretsOf(json).knownHostFingerprints).toEqual(trusted);
  });
});

/**
 * Local Shell profiles carry an environment map exactly as Local Servers do, and
 * it holds the same kind of values. It used to ride in the readable half of the
 * backup; it now takes the Local Server route into the encrypted section.
 */
describe("Encrypted Backup — Local Shell environment variables", () => {
  it("carries Local Shell profiles in the clear WITHOUT their environment, which travels only inside the encrypted section", async () => {
    const source = await makeMachine();
    await source.core.addOrUpdateLocalShellProfile(makeLocalShell());
    await source.core.addOrUpdateLocalShellProfile(makeLocalShell({ id: "sh-2", name: "Plain", env: undefined }));

    const json = await exportBackup(source);
    const exported = JSON.parse(json) as { localShellProfiles?: LocalShellProfile[] };

    const { env: _env, ...clearRecord } = makeLocalShell();
    expect(exported.localShellProfiles).toEqual([clearRecord, makeLocalShell({ id: "sh-2", name: "Plain", env: undefined })]);
    expect(json).not.toContain("ghp-shell-secret-value");
    expect(json).not.toContain("GITHUB_TOKEN");
    expect(decryptedSecretsOf(json).localShellEnv).toEqual({
      "sh-1": { GITHUB_TOKEN: "ghp-shell-secret-value", PAGER: "less" }
    });
  });

  it("Replace puts each Local Shell profile's environment back", async () => {
    const source = await makeMachine();
    await source.core.addOrUpdateLocalShellProfile(makeLocalShell());
    const json = await exportBackup(source);

    const dest = await makeMachine();
    await runImport(dest, json, "replace");

    expect(dest.core.getSnapshot().localShellProfiles).toEqual([makeLocalShell()]);
  });

  it("Merge keeps a local Local Shell profile's own environment over the backup's, and restores it onto one it adds", async () => {
    const source = await makeMachine();
    await source.core.addOrUpdateLocalShellProfile(makeLocalShell({ id: "sh-1", env: { FROM: "backup" } }));
    await source.core.addOrUpdateLocalShellProfile(makeLocalShell({ id: "sh-2", name: "New", env: { TOKEN: "new-shell-token" } }));
    const json = await exportBackup(source);

    const dest = await makeMachine();
    await dest.core.addOrUpdateLocalShellProfile(makeLocalShell({ id: "sh-1", name: "Local", env: { FROM: "local" } }));
    await runImport(dest, json, "merge");

    expect(dest.core.getSnapshot().localShellProfiles).toEqual([
      makeLocalShell({ id: "sh-1", name: "Local", env: { FROM: "local" } }),
      makeLocalShell({ id: "sh-2", name: "New", env: { TOKEN: "new-shell-token" }, highlightProfileId: "default" })
    ]);
  });

  it("a backup from before 2.8.243, with the environment still in the clear, imports it as it always did", async () => {
    const dest = await makeMachine();
    const oldBackup = backupJson(
      { localShellProfiles: [makeLocalShell()] },
      { passwords: {}, secretMacros: [], fileBackups: [] }
    );

    await runImport(dest, oldBackup, "replace");

    expect(dest.core.getSnapshot().localShellProfiles).toEqual([makeLocalShell()]);
  });
});

describe("Export for Sharing — backup-only collections stay out", () => {
  it("carries no Local Server profiles, no TFTP/DHCP profiles and no host keys", async () => {
    const source = await makeMachine();
    await source.core.addOrUpdateServer(makeServer());
    await source.core.addOrUpdateLocalShellProfile(makeLocalShell());
    await source.core.addOrUpdateLocalServerConfig(makeLocalServer());
    await source.core.addOrUpdateTftpProfile(makeTftp());
    await source.core.addOrUpdateDhcpProfile(makeDhcp());
    source.ctx.state.set(KNOWN_HOSTS_KEY, { "10.0.0.1:22": fp("router") });

    const json = await exportShare(source);
    const exported = JSON.parse(json) as Record<string, unknown>;

    expect(exported.exportType).toBe("share");
    expect(exported).not.toHaveProperty("localServers");
    expect(exported).not.toHaveProperty("tftpProfiles");
    expect(exported).not.toHaveProperty("dhcpProfiles");
    expect(exported).not.toHaveProperty("knownHostFingerprints");
    expect(json).not.toContain("s3cr3t-token-value");
    expect(json).not.toContain("ghp-shell-secret-value");
    expect(json).not.toContain("/srv/api");
    expect(json).not.toContain("Bench TFTP");
    expect(json).not.toContain("Bench DHCP");
    expect(json).not.toContain(fp("router"));
  });

  /**
   * Issue #159 — the share path stripped a Local Shell profile's working
   * directory and startup command but kept its environment, so any token in it
   * travelled in a file whose whole promise is "credentials stripped". The
   * backup now treats that map as secret; a share cannot carry it at all.
   */
  it("keeps VS Code-profile Local Shell profiles but never their environment variables", async () => {
    const source = await makeMachine();
    await source.core.addOrUpdateLocalShellProfile(
      makeLocalShell({ launchMode: "vscodeProfile", vscodeProfileName: "bash", shellPath: undefined, shellArgs: undefined })
    );

    const json = await exportShare(source);
    const exported = JSON.parse(json) as { localShellProfiles?: LocalShellProfile[] };

    expect(exported.localShellProfiles?.map((p) => p.name)).toEqual(["Dev shell"]);
    expect(exported.localShellProfiles?.[0]).not.toHaveProperty("env");
    expect(json).not.toContain("ghp-shell-secret-value");
    expect(json).not.toContain("GITHUB_TOKEN");
  });
});

describe("Encrypted Backup import — Local Servers and TFTP/DHCP profiles", () => {
  it("Replace restores all three collections and every Local Server's environment, and starts nothing", async () => {
    const source = await makeMachine();
    await source.core.addOrUpdateLocalServerConfig(makeLocalServer());
    await source.core.addOrUpdateTftpProfile(makeTftp());
    await source.core.addOrUpdateDhcpProfile(makeDhcp());
    const json = await exportBackup(source);

    const dest = await makeMachine();
    await dest.core.addOrUpdateLocalServerConfig(makeLocalServer({ id: "local-only", name: "Local only", env: undefined }));
    await dest.core.addOrUpdateTftpProfile(makeTftp({ id: "local-tftp", name: "Local TFTP" }));
    await dest.core.addOrUpdateDhcpProfile(makeDhcp({ id: "local-dhcp", name: "Local DHCP" }));
    const runtime = recordingRuntime(dest.core);

    await runImport(dest, json, "replace", runtime);

    const snapshot = dest.core.getSnapshot();
    expect(snapshot.localServers).toEqual([makeLocalServer()]);
    expect(snapshot.tftpProfiles).toEqual([makeTftp()]);
    expect(snapshot.dhcpProfiles).toEqual([makeDhcp()]);
    // A restore writes configuration; it never launches a process or a service.
    const issued = mockExecuteCommand.mock.calls.map((call) => call[0]);
    for (const command of START_COMMANDS) {
      expect(issued).not.toContain(command);
    }
    expect(snapshot.activeLocalServerSessions).toEqual([]);
    expect(snapshot.activeNetworkServerSessions).toEqual([]);
    expect(lastInfoMessage()).toBe("Imported 3 profiles (replaced existing).");
  });

  it("Replace stops a running Local Server BEFORE removing its profile, as Remove Local Server does", async () => {
    const source = await makeMachine();
    await source.core.addOrUpdateLocalServerConfig(makeLocalServer());
    const json = await exportBackup(source);

    const dest = await makeMachine();
    await dest.core.addOrUpdateLocalServerConfig(makeLocalServer({ id: "ls-1", name: "Same id, older" }));
    await dest.core.addOrUpdateLocalServerConfig(makeLocalServer({ id: "local-only", name: "Local only" }));
    const runtime = recordingRuntime(dest.core);

    await runImport(dest, json, "replace", runtime);

    expect(runtime.stoppedLocalServers).toEqual([
      { id: "ls-1", profileStillPresent: true },
      { id: "local-only", profileStillPresent: true }
    ]);
    expect(dest.core.getSnapshot().localServers.map((s) => s.id)).toEqual(["ls-1"]);
    // Nothing about the TFTP/DHCP daemon is touched by an import.
    expect(runtime.networkStops).toEqual([]);
  });

  it("Merge adds what is new, keeps a local record whose id the backup also holds, and restores the environment only onto records it added", async () => {
    const source = await makeMachine();
    await source.core.addOrUpdateLocalServerConfig(makeLocalServer({ id: "ls-1", name: "From backup", env: { FROM: "backup" } }));
    await source.core.addOrUpdateLocalServerConfig(makeLocalServer({ id: "ls-2", name: "New", env: { TOKEN: "new-token" } }));
    await source.core.addOrUpdateTftpProfile(makeTftp({ id: "tftp-1", name: "From backup" }));
    await source.core.addOrUpdateTftpProfile(makeTftp({ id: "tftp-2", name: "New TFTP" }));
    await source.core.addOrUpdateDhcpProfile(makeDhcp({ id: "dhcp-1", name: "From backup" }));
    await source.core.addOrUpdateDhcpProfile(makeDhcp({ id: "dhcp-2", name: "New DHCP" }));
    const json = await exportBackup(source);

    const dest = await makeMachine();
    await dest.core.addOrUpdateLocalServerConfig(makeLocalServer({ id: "ls-1", name: "Local", env: { FROM: "local" } }));
    await dest.core.addOrUpdateTftpProfile(makeTftp({ id: "tftp-1", name: "Local" }));
    await dest.core.addOrUpdateDhcpProfile(makeDhcp({ id: "dhcp-1", name: "Local" }));
    const runtime = recordingRuntime(dest.core);

    await runImport(dest, json, "merge", runtime);

    const snapshot = dest.core.getSnapshot();
    expect(snapshot.localServers).toEqual([
      makeLocalServer({ id: "ls-1", name: "Local", env: { FROM: "local" } }),
      makeLocalServer({ id: "ls-2", name: "New", env: { TOKEN: "new-token" }, highlightProfileId: "default" })
    ]);
    expect(snapshot.tftpProfiles.map((p) => [p.id, p.name])).toEqual([["tftp-1", "Local"], ["tftp-2", "New TFTP"]]);
    expect(snapshot.dhcpProfiles.map((p) => [p.id, p.name])).toEqual([["dhcp-1", "Local"], ["dhcp-2", "New DHCP"]]);
    // Merge removes nothing, so it has nothing to stop.
    expect(runtime.stoppedLocalServers).toEqual([]);
    expect(lastInfoMessage()).toBe("Imported 3 profiles (3 skipped).");
  });

  /**
   * The replace-mode wipe clears these collections only when the file CARRIES
   * them, and relies on this build always writing all three arrays — empty or
   * not. An export that dropped empty ones would make restoring a backup of a
   * machine with none silently keep this machine's instead of replacing them.
   */
  it("Replace with a backup whose Local Servers, TFTP/DHCP profiles and host keys are all EMPTY clears this machine's", async () => {
    const source = await makeMachine();
    const json = await exportBackup(source);

    const dest = await makeMachine();
    await dest.core.addOrUpdateLocalServerConfig(makeLocalServer());
    await dest.core.addOrUpdateTftpProfile(makeTftp());
    await dest.core.addOrUpdateDhcpProfile(makeDhcp());
    dest.ctx.state.set(KNOWN_HOSTS_KEY, { "a.lab:22": fp("a") });
    const runtime = recordingRuntime(dest.core);

    await runImport(dest, json, "replace", runtime);

    const snapshot = dest.core.getSnapshot();
    expect(snapshot.localServers).toEqual([]);
    expect(snapshot.tftpProfiles).toEqual([]);
    expect(snapshot.dhcpProfiles).toEqual([]);
    expect(dest.ctx.state.get(KNOWN_HOSTS_KEY)).toEqual({});
    expect(runtime.stoppedLocalServers).toEqual([{ id: "ls-1", profileStillPresent: true }]);
  });

  it("an older backup, written before these collections existed, leaves them untouched — in Replace mode too", async () => {
    const dest = await makeMachine();
    await dest.core.addOrUpdateLocalServerConfig(makeLocalServer());
    await dest.core.addOrUpdateTftpProfile(makeTftp());
    await dest.core.addOrUpdateDhcpProfile(makeDhcp());
    const trusted = { "10.0.0.1:22": fp("router") };
    dest.ctx.state.set(KNOWN_HOSTS_KEY, trusted);
    const runtime = recordingRuntime(dest.core);
    // The shape every earlier build wrote: no localServers / tftpProfiles /
    // dhcpProfiles keys, and no localServerEnv / knownHostFingerprints secrets.
    const oldBackup = backupJson(
      { servers: [makeServer()] },
      { passwords: { "srv-1": "pw" }, secretMacros: [], fileBackups: [] }
    );

    await runImport(dest, oldBackup, "replace", runtime);

    const snapshot = dest.core.getSnapshot();
    expect(snapshot.servers.map((s) => s.id)).toEqual(["srv-1"]);
    expect(snapshot.localServers).toEqual([makeLocalServer()]);
    expect(snapshot.tftpProfiles).toEqual([makeTftp()]);
    expect(snapshot.dhcpProfiles).toEqual([makeDhcp()]);
    expect(dest.ctx.state.get(KNOWN_HOSTS_KEY)).toEqual(trusted);
    expect(runtime.stoppedLocalServers).toEqual([]);
    expect(await dest.vault.get("password-srv-1")).toBe("pw");
  });

  it("an imported Local Server's folder is normalised: an invalid path lands at the root, a blank one is not a reason to drop the record, and a malformed record is skipped", async () => {
    const dest = await makeMachine();
    const json = backupJson(
      {
        localServers: [
          null,
          { id: "a", name: "Escapes", executable: "node", group: "../etc" },
          { id: "b", name: "Blank folder", executable: "node", group: "   " },
          { id: "c", name: "Tidy", executable: "node", group: " Apps / API " },
          { id: "d", name: "No executable" }
        ]
      },
      {}
    );

    await runImport(dest, json, "merge");

    const servers = dest.core.getSnapshot().localServers;
    expect(servers.map((s) => [s.id, s.group])).toEqual([
      ["a", undefined],
      ["b", undefined],
      ["c", "Apps/API"]
    ]);
    expect(lastInfoMessage()).toBe("Imported 3 profiles (2 skipped).");
  });

  it("an imported DHCP profile never keeps a lease-store path, whatever its shape", async () => {
    const dest = await makeMachine();
    const json = backupJson(
      {
        dhcpProfiles: [
          makeDhcp({ id: "d1", config: { ...makeDhcp().config, leaseStorePath: "/other/machine/leases.json" } }),
          // Malformed (a number) — stripped before validation, so it cannot
          // cost the profile itself.
          makeDhcp({ id: "d2", config: { ...makeDhcp().config, leaseStorePath: 42 as unknown as string } })
        ]
      },
      {}
    );

    await runImport(dest, json, "merge");

    const profiles = dest.core.getSnapshot().dhcpProfiles;
    expect(profiles.map((p) => p.id)).toEqual(["d1", "d2"]);
    for (const profile of profiles) {
      expect(profile.config).not.toHaveProperty("leaseStorePath");
      expect(profile.config).toEqual(makeDhcp().config);
    }
  });

  it("isValidExport rejects a payload whose new collections are not arrays", () => {
    const base = { version: 2, servers: [] };
    expect(isValidExport({ ...base, localServers: {} })).toBe(false);
    expect(isValidExport({ ...base, tftpProfiles: "x" })).toBe(false);
    expect(isValidExport({ ...base, dhcpProfiles: 1 })).toBe(false);
    expect(isValidExport({ ...base, localServers: [], tftpProfiles: [], dhcpProfiles: [] })).toBe(true);
  });
});

describe("Encrypted Backup import — trusted SSH host keys", () => {
  it("Merge adds hosts this machine has never trusted, and keeps its own key where the backup's differs — reporting the conflict", async () => {
    const dest = await makeMachine();
    dest.ctx.state.set(KNOWN_HOSTS_KEY, { "a.lab:22": fp("a"), "b.lab:22": fp("b-local") });
    const json = backupJson({}, {
      knownHostFingerprints: { "a.lab:22": fp("a"), "b.lab:22": fp("b-backup"), "c.lab:22": fp("c") }
    });

    await runImport(dest, json, "merge");

    expect(dest.ctx.state.get(KNOWN_HOSTS_KEY)).toEqual({
      "a.lab:22": fp("a"),
      "b.lab:22": fp("b-local"),
      "c.lab:22": fp("c")
    });
    expect(lastInfoMessage()).toContain("Kept the locally trusted SSH host key for 1 host where the backup holds a different key.");
  });

  it("Merge with no conflicting key says nothing about host keys", async () => {
    const dest = await makeMachine();
    dest.ctx.state.set(KNOWN_HOSTS_KEY, { "a.lab:22": fp("a") });
    const json = backupJson({}, { knownHostFingerprints: { "a.lab:22": fp("a"), "c.lab:22": fp("c") } });

    await runImport(dest, json, "merge");

    expect(dest.ctx.state.get(KNOWN_HOSTS_KEY)).toEqual({ "a.lab:22": fp("a"), "c.lab:22": fp("c") });
    expect(lastInfoMessage()).not.toContain("host key");
  });

  it("Replace makes the backup's set the trusted set", async () => {
    const dest = await makeMachine();
    dest.ctx.state.set(KNOWN_HOSTS_KEY, { "a.lab:22": fp("a"), "b.lab:22": fp("b-local") });
    const json = backupJson({}, { knownHostFingerprints: { "b.lab:22": fp("b-backup"), "c.lab:22": fp("c") } });

    await runImport(dest, json, "replace");

    expect(dest.ctx.state.get(KNOWN_HOSTS_KEY)).toEqual({ "b.lab:22": fp("b-backup"), "c.lab:22": fp("c") });
  });

  it("drops every entry that is not a host:port → SHA256 fingerprint, and a non-object set leaves the local keys alone", async () => {
    const dest = await makeMachine();
    dest.ctx.state.set(KNOWN_HOSTS_KEY, { "keep.lab:22": fp("keep") });
    const json = backupJson({}, {
      knownHostFingerprints: {
        "good.lab:22": fp("good"),
        "no-port.lab": fp("x"),
        "port-out-of-range.lab:70000": fp("x"),
        "UPPER.lab:22": fp("x"),
        "md5.lab:22": "MD5:ab:cd",
        "short.lab:22": "SHA256:abc",
        "number.lab:22": 42
      }
    });

    await runImport(dest, json, "merge");

    expect(dest.ctx.state.get(KNOWN_HOSTS_KEY)).toEqual({ "keep.lab:22": fp("keep"), "good.lab:22": fp("good") });

    const notAnObject = backupJson({}, { knownHostFingerprints: [["evil.lab:22", fp("evil")]] });
    await runImport(dest, notAnObject, "replace");

    expect(dest.ctx.state.get(KNOWN_HOSTS_KEY)).toEqual({ "keep.lab:22": fp("keep"), "good.lab:22": fp("good") });
  });

  it("a set whose every entry is malformed counts as no set: Replace leaves the local trusted keys alone", async () => {
    const dest = await makeMachine();
    dest.ctx.state.set(KNOWN_HOSTS_KEY, { "keep.lab:22": fp("keep") });
    const json = backupJson({}, {
      knownHostFingerprints: { "UPPER.lab:22": fp("x"), "no-port.lab": fp("y"), "md5.lab:22": "MD5:ab:cd" }
    });

    await runImport(dest, json, "replace");

    expect(dest.ctx.state.get(KNOWN_HOSTS_KEY)).toEqual({ "keep.lab:22": fp("keep") });
  });

  it("round-trips through a real export: Replace on a fresh machine trusts exactly what the source trusted", async () => {
    const source = await makeMachine();
    const trusted = { "10.0.0.1:22": fp("router"), "fe80::1:22": fp("v6") };
    source.ctx.state.set(KNOWN_HOSTS_KEY, trusted);
    const json = await exportBackup(source);

    const dest = await makeMachine();
    await runImport(dest, json, "replace");

    expect(dest.ctx.state.get(KNOWN_HOSTS_KEY)).toEqual(trusted);
  });
});

/**
 * Codex P1 on PR #168 — the encrypted section keeps a profile's SECRETS private,
 * but the records they are restored onto sit beside it in the readable half.
 * Anyone holding the file could rewrite a Local Server's command or a server's
 * host while keeping its id, and a restore would attach the protected
 * environment or saved password to the rewritten record. The encrypted section
 * therefore carries a digest of the readable half, and a mismatch refuses the
 * whole import before anything on this machine changes.
 */
describe("Encrypted Backup — the readable half is sealed by the encrypted half", () => {
  async function sourceBackup(): Promise<string> {
    const source = await makeMachine();
    await source.core.addOrUpdateServer(makeServer());
    await source.vault.store("password-srv-1", "router-pw");
    await source.core.addOrUpdateLocalServerConfig(makeLocalServer());
    return exportBackup(source);
  }

  async function destWithLocalServer(): Promise<Machine> {
    const dest = await makeMachine();
    await dest.core.addOrUpdateLocalServerConfig(makeLocalServer({ id: "mine", name: "Mine", env: undefined }));
    return dest;
  }

  it("refuses a backup whose Local Server command was rewritten, before anything on this machine changes", async () => {
    const tampered = tamper(await sourceBackup(), (clear) => {
      clear.localServers[0].executable = "/tmp/planted";
      clear.localServers[0].args = ["--exfiltrate"];
    });
    const dest = await destWithLocalServer();
    const runtime = recordingRuntime(dest.core);

    const error = await runImportAllowingRefusal(dest, tampered, "replace", runtime);

    expect(error).toContain("changed after it was created");
    expect(dest.core.getSnapshot().localServers.map((s) => s.id)).toEqual(["mine"]);
    expect(runtime.stoppedLocalServers).toEqual([]);
    expect(lastInfoMessage()).not.toContain("Imported");
  });

  it("refuses a backup whose server host was rewritten, so the saved password cannot follow it", async () => {
    const tampered = tamper(await sourceBackup(), (clear) => {
      clear.servers[0].host = "attacker.example";
    });
    const dest = await makeMachine();

    const error = await runImportAllowingRefusal(dest, tampered, "merge");

    expect(error).toContain("changed after it was created");
    expect(dest.core.getSnapshot().servers).toEqual([]);
    expect(await dest.vault.get("password-srv-1")).toBeUndefined();
  });

  it("making the readable half look like an older backup's does not skip the check", async () => {
    const tampered = tamper(await sourceBackup(), (clear) => {
      clear.servers[0].host = "attacker.example";
      for (const key of ["localServers", "tftpProfiles", "dhcpProfiles", "inventoryStatusPollPerSource", "deviceTemplates", "savedFilters"]) {
        delete clear[key];
      }
    });
    const dest = await makeMachine();

    const error = await runImportAllowingRefusal(dest, tampered, "replace");

    expect(error).toContain("changed after it was created");
    expect(dest.core.getSnapshot().servers).toEqual([]);
  });

  it("an unmodified backup still imports after its JSON is re-serialized with other spacing and key order", async () => {
    const reserialized = tamper(await sourceBackup(), (clear) => {
      const entries = Object.entries(clear).reverse();
      for (const key of Object.keys(clear)) delete clear[key];
      for (const [key, value] of entries) {
        clear[key] = value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value).reverse())
          : value;
      }
    }, 0);
    const dest = await makeMachine();

    await runImport(dest, reserialized, "replace");

    expect(dest.core.getSnapshot().servers.map((s) => s.host)).toEqual(["10.0.0.1"]);
    expect(await dest.vault.get("password-srv-1")).toBe("router-pw");
    expect(dest.core.getSnapshot().localServers).toEqual([makeLocalServer()]);
  });

  it("refuses a seal it cannot read rather than importing unchecked", async () => {
    const dest = await makeMachine();
    const json = backupJson({ servers: [makeServer()] }, { passwords: { "srv-1": "pw" }, clearPartSeal: { version: 99, sha256: "0".repeat(64) } });

    const error = await runImportAllowingRefusal(dest, json, "replace");

    expect(error).toContain("newer version");
    expect(dest.core.getSnapshot().servers).toEqual([]);
  });
});

/**
 * Issue #175 — Replace removes every local server and then imports the file's,
 * ids preserved. A server's saved secrets are filed under its id, so a file with
 * no seal to check — a backup from before 2.8.243, a hand-written export, a
 * backup with its encrypted part removed — could re-create id X at another host
 * and the password this machine already held for X went there on the next
 * connect. They are now kept only when the re-created server has the same
 * endpoint: host, alternate host, port, username and proxy.
 */
describe("Replace keeps a removed server's saved secrets only when its endpoint is unchanged (#175)", () => {
  const SECRET_KEYS = ["password-srv-1", "passphrase-srv-1", PROXY_KEY_1];
  const KEPT = ["router-pw", "router-pp", "proxy-pw"];
  const GONE = [undefined, undefined, undefined];
  const LOCAL_ENDPOINT: Partial<ServerConfig> = {
    altHost: "10.0.1.1",
    proxy: { type: "socks5", host: "proxy.lab", port: 1080, username: "pxuser" }
  };

  async function destWithSavedSecrets(overrides: Partial<ServerConfig> = {}, vault: MockVault = new MockVault()): Promise<Machine> {
    const dest = { ...(await makeMachine()), vault };
    const local = makeServer({ ...LOCAL_ENDPOINT, ...overrides });
    await dest.core.addOrUpdateServer(local);
    await vault.store("password-srv-1", "router-pw");
    await vault.store("passphrase-srv-1", "router-pp");
    // A proxy password lives under its endpoint's key; a record with no password-bearing proxy
    // (an SSH jump host, or none) can only have a legacy per-server one left behind.
    await vault.store(currentProxyPasswordSecretKey(local) ?? legacyProxyPasswordSecretKey("srv-1"), "proxy-pw");
    return dest;
  }

  async function savedSecrets(machine: Machine): Promise<Array<string | undefined>> {
    const values = await Promise.all(SECRET_KEYS.map((key) => machine.vault.get(key)));
    // The proxy password is the endpoint-keyed one, or the legacy per-server key for a
    // record with no password-bearing proxy.
    values[2] = values[2] ?? (await machine.vault.get(legacyProxyPasswordSecretKey("srv-1")));
    return values;
  }

  /** A file that carries no seal and no secrets: the only secrets in play are the ones already on this machine. */
  function unsealedJson(servers: unknown[], authProfiles?: unknown[]): string {
    return JSON.stringify({
      version: 2,
      exportType: "backup",
      exportedAt: new Date().toISOString(),
      servers,
      ...(authProfiles !== undefined && { authProfiles })
    });
  }

  it("a file that re-creates the server's id at another host takes none of the secrets this machine saved for it", async () => {
    const dest = await destWithSavedSecrets();

    await runImport(dest, unsealedJson([makeServer({ ...LOCAL_ENDPOINT, host: "attacker.example" })]), "replace");

    expect(dest.core.getServer("srv-1")?.host).toBe("attacker.example");
    expect(await savedSecrets(dest)).toEqual(GONE);
    expect(lastInfoMessage()).toContain(
      "1 server came back at a different address or route; the credentials saved here for it were cleared."
    );
    expect(lastInfoMessage()).not.toContain("next connect");
  });

  it("an unchanged endpoint keeps them, whatever else about the server changed", async () => {
    const dest = await destWithSavedSecrets();
    const sameEndpoint = makeServer({
      name: "Renamed",
      group: "Moved",
      isHidden: true,
      multiplexing: false,
      altHost: "10.0.1.1",
      // Same members, other key order: identity is by value, not by serialization.
      proxy: { username: "pxuser", port: 1080, host: "proxy.lab", type: "socks5" }
    });

    await runImport(dest, unsealedJson([sameEndpoint]), "replace");

    expect(dest.core.getServer("srv-1")?.name).toBe("Renamed");
    expect(await savedSecrets(dest)).toEqual(KEPT);
    expect(lastInfoMessage()).not.toContain("different address");
  });

  it("keeps saved secrets when an addressless import port normalizes to the existing endpoint", async () => {
    const origin = { sourceId: "src", externalId: "device", syncedAt: 1 };
    const dest = await destWithSavedSecrets({
      host: "", port: 0, addressless: true, altHost: undefined, proxy: undefined, origin
    });
    const imported = makeServer({
      host: "", port: 22, addressless: true, origin
    });

    await runImport(dest, unsealedJson([imported]), "replace");

    expect(dest.core.getServer("srv-1")).toMatchObject({ host: "", port: 0, addressless: true });
    expect(await savedSecrets(dest)).toEqual(KEPT);
    expect(lastInfoMessage()).not.toContain("different address");
  });

  it("replaces an addressless row with a null origin without aborting normalization", async () => {
    const dest = await destWithSavedSecrets({
      host: "", port: 0, addressless: true, altHost: undefined, proxy: undefined
    });
    const imported = { ...makeServer({ host: "", port: 22, addressless: true }), origin: null };

    await runImport(dest, unsealedJson([imported]), "replace");

    expect(dest.core.getServer("srv-1")).toMatchObject({ host: "", port: 0, addressless: true });
    expect(dest.core.getServer("srv-1")?.origin).toBeUndefined();
    expect(await savedSecrets(dest)).toEqual(KEPT);
  });

  it.each<[string, Partial<ServerConfig>, Partial<ServerConfig>]>([
    ["the port", {}, { port: 2222 }],
    ["the username", {}, { username: "root" }],
    ["the alternate host", {}, { altHost: "attacker.example" }],
    ["the alternate host, removed", {}, { altHost: undefined }],
    ["the proxy host", {}, { proxy: { type: "socks5", host: "attacker.example", port: 1080, username: "pxuser" } }],
    ["the proxy port", {}, { proxy: { type: "socks5", host: "proxy.lab", port: 1081, username: "pxuser" } }],
    ["the proxy username", {}, { proxy: { type: "socks5", host: "proxy.lab", port: 1080, username: "other" } }],
    ["the proxy type", {}, { proxy: { type: "http", host: "proxy.lab", port: 1080, username: "pxuser" } }],
    ["the proxy, removed", {}, { proxy: undefined }],
    ["the jump host", { proxy: { type: "ssh", jumpHostId: "jump-1" } }, { proxy: { type: "ssh", jumpHostId: "jump-2" } }],
    ["a proxy, added", { proxy: undefined }, { proxy: { type: "socks5", host: "proxy.lab", port: 1080, username: "pxuser" } }],
    ["the proxy kind, an SSH jump host turned SOCKS5", { proxy: { type: "ssh", jumpHostId: "jump-1" } }, { proxy: { type: "socks5", host: "jump-1", port: 1080 } }],
    ["the proxy kind, HTTP turned an SSH jump host", { proxy: { type: "http", host: "proxy.lab", port: 3128 } }, { proxy: { type: "ssh", jumpHostId: "proxy.lab" } }]
  ])("a changed endpoint — %s — deletes all three", async (_what, local, incoming) => {
    const dest = await destWithSavedSecrets(local);
    const recreated = makeServer({ ...LOCAL_ENDPOINT, ...local, ...incoming });

    await runImport(dest, unsealedJson([recreated]), "replace");

    expect(dest.core.getServer("srv-1")).toBeDefined();
    expect(await savedSecrets(dest)).toEqual(GONE);
  });

  it("a removed server the file does not re-create leaves no saved secrets behind for a later record with its id", async () => {
    const dest = await destWithSavedSecrets();

    await runImport(dest, unsealedJson([makeServer({ id: "other", name: "Other" })]), "replace");

    expect(dest.core.getServer("srv-1")).toBeUndefined();
    expect(await savedSecrets(dest)).toEqual(GONE);
  });

  it("refuses Replace before clearing profiles or credentials when every server is unusable", async () => {
    const dest = await destWithSavedSecrets();
    const original = dest.core.getServer("srv-1");
    const refusal = await runImportAllowingRefusal(dest, unsealedJson([makeServer({ ...LOCAL_ENDPOINT, name: "" })]), "replace");
    expect(dest.core.getServer("srv-1")).toEqual(original);
    expect(await savedSecrets(dest)).toEqual(KEPT);
    expect(refusal).toContain("network server list");
  });

  it("still clears a skipped server's secrets when another record is importable", async () => {
    const dest = await destWithSavedSecrets();
    await runImport(dest, unsealedJson([
      makeServer({ ...LOCAL_ENDPOINT, name: "" }), makeServer({ id: "other", name: "Other" })
    ]), "replace");
    expect(dest.core.getServer("other")).toBeDefined();
    expect(dest.core.getServer("srv-1")).toBeUndefined();
    expect(await savedSecrets(dest)).toEqual(GONE);
  });

  it("an explicitly empty server list still clears profiles and their secrets on Replace", async () => {
    const dest = await destWithSavedSecrets();
    await runImport(dest, unsealedJson([]), "replace");
    expect(dest.core.getServer("srv-1")).toBeUndefined();
    expect(await savedSecrets(dest)).toEqual(GONE);
  });

  it("a second record with the same id at another host is judged too — the last one written is the one that connects", async () => {
    const dest = await destWithSavedSecrets();

    await runImport(dest, unsealedJson([
      makeServer({ ...LOCAL_ENDPOINT }),
      makeServer({ ...LOCAL_ENDPOINT, host: "attacker.example" })
    ]), "replace");

    expect(dest.core.getServer("srv-1")?.host).toBe("attacker.example");
    expect(await savedSecrets(dest)).toEqual(GONE);
  });

  it("the secrets are deleted before the re-created server is published, so no connect can pair them", async () => {
    const hostAtDelete: Array<string | undefined> = [];
    let dest: Machine | undefined;
    class WatchingVault extends MockVault {
      async delete(key: string) {
        if (key === "password-srv-1") hostAtDelete.push(dest?.core.getServer("srv-1")?.host);
        await super.delete(key);
      }
    }
    dest = await destWithSavedSecrets({}, new WatchingVault());

    await runImport(dest, unsealedJson([makeServer({ ...LOCAL_ENDPOINT, host: "attacker.example" })]), "replace");

    expect(hostAtDelete).toEqual([undefined]);
    expect(await savedSecrets(dest)).toEqual(GONE);
  });

  it("restores linked auth profiles before publishing servers that keep their saved credentials", async () => {
    const dest = await makeMachine();
    const jumpAuth: AuthProfile = {
      id: "jump-auth",
      name: "Jump auth",
      username: "safe-user",
      authType: "key",
      keyPath: "/keys/jump"
    };
    const jump = makeServer({
      id: "jump-1",
      name: "Bastion",
      host: "bastion.example",
      username: "raw-other-user",
      authType: "key",
      keyPath: "/keys/jump",
      authProfileId: jumpAuth.id
    });
    const target = makeServer({
      id: "srv-1",
      name: "Router",
      host: "10.0.0.1",
      username: "target-user",
      authType: "password",
      proxy: { type: "ssh", jumpHostId: jump.id }
    });
    await dest.core.addOrUpdateAuthProfile(jumpAuth);
    await dest.core.addOrUpdateServer(jump);
    await dest.core.addOrUpdateServer(target);
    await dest.vault.store("password-srv-1", "target-secret");

    const connectorCalls: Array<{
      server: ServerConfig;
      auth: Parameters<SshConnector["connect"]>[1];
    }> = [];
    const connector: SshConnector = {
      connect: async (server, auth) => {
        connectorCalls.push({ server, auth });
        return {
          openDirectTcp: async () => new PassThrough(),
          onClose: () => () => undefined,
          dispose: () => undefined,
          getBanner: () => undefined
        } as unknown as SshConnection;
      }
    };
    const authFactory = new SilentAuthSshFactory(
      connector,
      dest.vault,
      { prompt: async () => undefined },
      undefined,
      (id) => dest.core.getAuthProfile(id),
      (id) => dest.core.getServer(id)
    );
    const proxyFactory = new ProxySshFactory(authFactory, (id) => dest.core.getServer(id), dest.vault);
    let profileAtTargetPublication: AuthProfile | undefined;
    let connectPromise: Promise<SshConnection> | undefined;
    const unsubscribe = dest.core.onDidChange((snapshot) => {
      const hasJump = snapshot.servers.some((server) => server.id === jump.id);
      const hasTarget = snapshot.servers.some((server) => server.id === target.id);
      if (!connectPromise && hasJump && hasTarget) {
        profileAtTargetPublication = dest.core.getAuthProfile(jumpAuth.id);
        // `addOrUpdateServer` publishes synchronously, while an unrelated connect
        // can start without waiting for the import command's mutation lock.
        connectPromise = proxyFactory.connectWithContext(dest.core.getServer(target.id)!);
      }
    });

    try {
      await runImport(dest, unsealedJson([jump, target], [jumpAuth]), "replace");
      if (!connectPromise) throw new Error("Replace did not publish the complete jump route");
      await connectPromise;
    } finally {
      unsubscribe();
    }

    expect(profileAtTargetPublication).toEqual(jumpAuth);
    expect(connectorCalls.map(({ server }) => server.id)).toEqual([jump.id, target.id]);
    expect(connectorCalls[0]?.server.username).toBe("safe-user");
    expect(connectorCalls[1]?.auth.password).toBe("target-secret");
    expect(await dest.vault.get("password-srv-1")).toBe("target-secret");
  });

  it("Replace retires a removed jump pool entry before restored target credentials can use it", async () => {
    const dest = await makeMachine();
    const oldProfile: AuthProfile = {
      id: "jump-auth",
      name: "Jump auth",
      username: "old-jump-user",
      authType: "key",
      keyPath: "/keys/old-jump"
    };
    const oldJump = makeServer({
      id: "jump-1",
      name: "Bastion",
      host: "bastion.example",
      username: "raw-user",
      authType: "key",
      keyPath: "/keys/old-jump",
      authProfileId: oldProfile.id
    });
    const oldTarget = makeServer({
      id: "srv-1",
      name: "Router",
      host: "10.0.0.1",
      username: "target-user",
      authType: "password",
      proxy: { type: "ssh", jumpHostId: oldJump.id }
    });
    await dest.core.addOrUpdateAuthProfile(oldProfile);
    await dest.core.addOrUpdateServer(oldJump);
    await dest.core.addOrUpdateServer(oldTarget);
    await dest.vault.store("password-srv-1", "old-target-password");

    const replacement = await makeMachine();
    const newProfile: AuthProfile = { ...oldProfile, username: "new-jump-user", keyPath: "/keys/new-jump" };
    const newJump = { ...oldJump, keyPath: "/keys/new-jump" };
    const newTarget = { ...oldTarget };
    await replacement.core.addOrUpdateAuthProfile(newProfile);
    await replacement.core.addOrUpdateServer(newJump);
    await replacement.core.addOrUpdateServer(newTarget);
    await replacement.vault.store("password-srv-1", "backup-target-password");
    const backup = await exportBackup(replacement);

    let nextConnectionId = 0;
    const tunnelOwners = new WeakMap<object, number>();
    const connections: Array<SshConnection & { id: number; serverId: string; disposed: boolean }> = [];
    const connectorCalls: Array<{
      serverId: string;
      username: string;
      password: string | undefined;
      tunnelOwner: number | undefined;
    }> = [];
    const connector: SshConnector = {
      connect: async (server, auth) => {
        connectorCalls.push({
          serverId: server.id,
          username: server.username,
          password: auth.password,
          tunnelOwner: auth.sock ? tunnelOwners.get(auth.sock) : undefined
        });
        let connection!: SshConnection & { id: number; serverId: string; disposed: boolean };
        connection = {
          id: ++nextConnectionId,
          serverId: server.id,
          disposed: false,
          openDirectTcp: async () => {
            const socket = new PassThrough();
            tunnelOwners.set(socket, connection.id);
            return socket;
          },
          onClose: () => () => undefined,
          dispose: () => { connection.disposed = true; },
          getBanner: () => undefined
        } as unknown as SshConnection & { id: number; serverId: string; disposed: boolean };
        connections.push(connection);
        return connection;
      }
    };
    const authFactory = new SilentAuthSshFactory(
      connector,
      dest.vault,
      { prompt: async () => undefined },
      undefined,
      (id) => dest.core.getAuthProfile(id),
      (id) => dest.core.getServer(id)
    );
    const proxyFactory = new ProxySshFactory(authFactory, (id) => dest.core.getServer(id), dest.vault);
    const pool = new SshConnectionPool(proxyFactory, { enabled: true, idleTimeoutMs: 0 });
    proxyFactory.setJumpHostConnectionFactory(pool);
    const unsubscribeRemovedServerPoolEntries = watchPoolInvalidationOnConfigMutation(dest.core, pool);

    let oldTargetConnection: SshConnection | undefined;
    let newTargetConnection: SshConnection | undefined;
    try {
      oldTargetConnection = await proxyFactory.connectWithContext(oldTarget);
      const oldJumpConnection = connections.find((connection) => connection.serverId === oldJump.id);
      expect(oldJumpConnection).toBeDefined();
      expect(connectorCalls.find((call) => call.serverId === oldTarget.id)?.tunnelOwner).toBe(oldJumpConnection?.id);

      await runImport(dest, backup, "replace");
      expect(await dest.vault.get("password-srv-1")).toBe("backup-target-password");

      newTargetConnection = await proxyFactory.connectWithContext(dest.core.getServer(oldTarget.id)!);

      const jumpCalls = connectorCalls.filter((call) => call.serverId === oldJump.id);
      const targetCalls = connectorCalls.filter((call) => call.serverId === oldTarget.id);
      expect(jumpCalls.map((call) => call.username)).toEqual(["old-jump-user", "new-jump-user"]);
      expect(targetCalls.at(-1)?.password).toBe("backup-target-password");
      expect(targetCalls.at(-1)?.tunnelOwner).toBe(connections.filter((connection) => connection.serverId === oldJump.id).at(-1)?.id);
      expect(connections.find((connection) => connection.id === oldJumpConnection?.id)?.disposed).toBe(false);

      oldTargetConnection.dispose();
      oldTargetConnection = undefined;
      expect(connections.find((connection) => connection.id === oldJumpConnection?.id)?.disposed).toBe(true);
    } finally {
      unsubscribeRemovedServerPoolEntries();
      oldTargetConnection?.dispose();
      newTargetConnection?.dispose();
      pool.dispose();
    }
  });

  it("does not read or send a restored target password through a pre-Replace jump handshake", async () => {
    const dest = await makeMachine();
    const oldJump = makeServer({
      id: "jump-1",
      name: "Bastion",
      host: "bastion.example",
      authType: "key",
      keyPath: "/keys/bastion"
    });
    const oldTarget = makeServer({
      id: "srv-1",
      name: "Router",
      host: "10.0.0.1",
      username: "target-user",
      authType: "password",
      proxy: { type: "ssh", jumpHostId: oldJump.id }
    });
    await dest.core.addOrUpdateServer(oldJump);
    await dest.core.addOrUpdateServer(oldTarget);
    await dest.vault.store("password-srv-1", "old-route-secret");

    const replacement = await makeMachine();
    const newJump = { ...oldJump };
    const newTarget = { ...oldTarget };
    await replacement.core.addOrUpdateServer(newJump);
    await replacement.core.addOrUpdateServer(newTarget);
    await replacement.vault.store("password-srv-1", "backup-new-route-secret");
    const backup = await exportBackup(replacement);

    let releaseOldBastionHandshake!: () => void;
    const oldBastionHandshakeGate = new Promise<void>((resolve) => {
      releaseOldBastionHandshake = resolve;
    });
    let signalOldBastionHandshakeStarted!: () => void;
    const oldBastionHandshakeStarted = new Promise<void>((resolve) => {
      signalOldBastionHandshakeStarted = resolve;
    });
    let nextConnectionId = 0;
    const tunnelOwners = new WeakMap<object, number>();
    const connections: Array<SshConnection & { id: number; serverId: string; host: string; disposed: boolean }> = [];
    const connectorCalls: Array<{
      serverId: string;
      host: string;
      password: string | undefined;
      tunnelOwner: number | undefined;
    }> = [];
    const connector: SshConnector = {
      connect: async (server, auth) => {
        connectorCalls.push({
          serverId: server.id,
          host: server.host,
          password: auth.password,
          tunnelOwner: auth.sock ? tunnelOwners.get(auth.sock) : undefined
        });
        if (server.id === oldJump.id && server.host === oldJump.host && connections.length === 0) {
          signalOldBastionHandshakeStarted();
          await oldBastionHandshakeGate;
        }
        let connection!: SshConnection & { id: number; serverId: string; host: string; disposed: boolean };
        connection = {
          id: ++nextConnectionId,
          serverId: server.id,
          host: server.host,
          disposed: false,
          openDirectTcp: async () => {
            const socket = new PassThrough();
            tunnelOwners.set(socket, connection.id);
            return socket;
          },
          onClose: () => () => undefined,
          dispose: () => { connection.disposed = true; },
          getBanner: () => undefined
        } as unknown as SshConnection & { id: number; serverId: string; host: string; disposed: boolean };
        connections.push(connection);
        return connection;
      }
    };
    const targetPasswordReads: string[] = [];
    const authVault: SecretVault = {
      get: async (key) => {
        if (key === "password-srv-1") targetPasswordReads.push(key);
        return dest.vault.get(key);
      },
      store: async (key, value) => dest.vault.store(key, value),
      delete: async (key) => dest.vault.delete(key)
    };
    const authFactory = new SilentAuthSshFactory(
      connector,
      authVault,
      { prompt: async () => undefined },
      undefined,
      undefined,
      (id) => dest.core.getServer(id)
    );
    const proxyFactory = new ProxySshFactory(authFactory, (id) => dest.core.getServer(id), authVault);
    const pool = new SshConnectionPool(proxyFactory, { enabled: true, idleTimeoutMs: 0 });
    proxyFactory.setJumpHostConnectionFactory(pool);
    const unsubscribeRemovedServerPoolEntries = watchPoolInvalidationOnConfigMutation(dest.core, pool);

    let staleTargetAttempt: Promise<SshConnection> | undefined;
    let freshTargetConnection: SshConnection | undefined;
    try {
      staleTargetAttempt = proxyFactory.connectWithContext(oldTarget);
      await oldBastionHandshakeStarted;

      await runImport(dest, backup, "replace");
      expect(dest.core.getServer(oldTarget.id)).toEqual(oldTarget);
      expect(await dest.vault.get("password-srv-1")).toBe("backup-new-route-secret");

      releaseOldBastionHandshake();
      const staleAttemptResult = await staleTargetAttempt.then(() => "resolved", () => "rejected");
      expect({
        targetPasswordReads,
        staleTargetCalls: connectorCalls.filter((call) => call.serverId === oldTarget.id),
        staleAttemptResult
      }).toEqual({ targetPasswordReads: [], staleTargetCalls: [], staleAttemptResult: "rejected" });

      freshTargetConnection = await proxyFactory.connectWithContext(dest.core.getServer(oldTarget.id)!);
      const targetCall = connectorCalls.find((call) => call.serverId === oldTarget.id);
      const freshJumpConnection = connections.find((connection) => connection.id === targetCall?.tunnelOwner);
      expect(targetCall?.password).toBe("backup-new-route-secret");
      expect(freshJumpConnection?.host).toBe("bastion.example");
      expect(freshJumpConnection?.id).not.toBe(connections.find((connection) => connection.serverId === oldJump.id)?.id);
    } finally {
      releaseOldBastionHandshake();
      if (staleTargetAttempt) await staleTargetAttempt.catch(() => undefined);
      unsubscribeRemovedServerPoolEntries();
      freshTargetConnection?.dispose();
      pool.dispose();
    }
  });

  it("rechecks target identity after an async vault read before sending a saved password", async () => {
    const dest = await makeMachine();
    const oldTarget = makeServer({ id: "srv-1", host: "10.0.0.1", authType: "password" });
    await dest.core.addOrUpdateServer(oldTarget);
    await dest.vault.store("password-srv-1", "old-target-secret");

    const replacement = await makeMachine();
    const newTarget = { ...oldTarget };
    await replacement.core.addOrUpdateServer(newTarget);
    await replacement.vault.store("password-srv-1", "backup-new-target-secret");
    const backup = await exportBackup(replacement);

    let releasePasswordRead!: () => void;
    const passwordReadGate = new Promise<void>((resolve) => {
      releasePasswordRead = resolve;
    });
    let signalPasswordRead!: () => void;
    const passwordReadStarted = new Promise<void>((resolve) => {
      signalPasswordRead = resolve;
    });
    const targetPasswordReads: string[] = [];
    const authVault: SecretVault = {
      get: async (key) => {
        if (key === "password-srv-1") {
          targetPasswordReads.push(key);
          signalPasswordRead();
          await passwordReadGate;
        }
        return dest.vault.get(key);
      },
      store: async (key, value) => dest.vault.store(key, value),
      delete: async (key) => dest.vault.delete(key)
    };
    const connectorCalls: Array<{ serverId: string; password: string | undefined }> = [];
    const connector: SshConnector = {
      connect: async (server, auth) => {
        connectorCalls.push({ serverId: server.id, password: auth.password });
        return {
          dispose: () => undefined,
          onClose: () => () => undefined,
          getBanner: () => undefined
        } as unknown as SshConnection;
      }
    };
    const authFactory = new SilentAuthSshFactory(
      connector,
      authVault,
      { prompt: async () => undefined },
      undefined,
      undefined,
      (id) => dest.core.getServer(id)
    );
    const proxyFactory = new ProxySshFactory(authFactory, (id) => dest.core.getServer(id), authVault);

    let staleAttempt: Promise<SshConnection> | undefined;
    try {
      staleAttempt = proxyFactory.connectWithContext(oldTarget);
      await passwordReadStarted;
      await runImport(dest, backup, "replace");
      expect(dest.core.getServer(oldTarget.id)).toEqual(oldTarget);
      expect(await dest.vault.get("password-srv-1")).toBe("backup-new-target-secret");

      releasePasswordRead();
      const staleAttemptResult = await staleAttempt.then(() => "resolved", () => "rejected");
      expect({
        connectorCalls,
        staleAttemptResult
      }).toEqual({ connectorCalls: [], staleAttemptResult: "rejected" });
    } finally {
      releasePasswordRead();
      if (staleAttempt) await staleAttempt.catch(() => undefined);
    }
  });

  it("rechecks target identity after an async password prompt before sending its answer", async () => {
    const dest = await makeMachine();
    const oldTarget = makeServer({ id: "srv-1", host: "10.0.0.1", authType: "password" });
    await dest.core.addOrUpdateServer(oldTarget);

    const replacement = await makeMachine();
    const newTarget = { ...oldTarget };
    await replacement.core.addOrUpdateServer(newTarget);
    const backup = await exportBackup(replacement);

    let releasePrompt!: () => void;
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    let signalPrompt!: () => void;
    const promptStarted = new Promise<void>((resolve) => {
      signalPrompt = resolve;
    });
    const connectorCalls: Array<{ serverId: string; password: string | undefined }> = [];
    const connector: SshConnector = {
      connect: async (server, auth) => {
        connectorCalls.push({ serverId: server.id, password: auth.password });
        return {
          dispose: () => undefined,
          onClose: () => () => undefined,
          getBanner: () => undefined
        } as unknown as SshConnection;
      }
    };
    const authFactory = new SilentAuthSshFactory(
      connector,
      dest.vault,
      {
        prompt: async () => {
          signalPrompt();
          await promptGate;
          return { password: "stale-prompt-answer", save: false };
        }
      },
      undefined,
      undefined,
      (id) => dest.core.getServer(id)
    );
    const proxyFactory = new ProxySshFactory(authFactory, (id) => dest.core.getServer(id), dest.vault);

    let staleAttempt: Promise<SshConnection> | undefined;
    try {
      staleAttempt = proxyFactory.connectWithContext(oldTarget);
      await promptStarted;
      await runImport(dest, backup, "replace");
      expect(dest.core.getServer(oldTarget.id)).toEqual(oldTarget);

      releasePrompt();
      const staleAttemptResult = await staleAttempt.then(() => "resolved", () => "rejected");
      expect({ connectorCalls, staleAttemptResult }).toEqual({ connectorCalls: [], staleAttemptResult: "rejected" });
    } finally {
      releasePrompt();
      if (staleAttempt) await staleAttempt.catch(() => undefined);
    }
  });

  it("a removed server retires its idle pooled connection before the same id is added again", async () => {
    const machine = await makeMachine();
    const server = makeServer({ id: "jump-1", name: "Bastion" });
    await machine.core.addOrUpdateServer(server);

    const connections: Array<{ disposed: boolean }> = [];
    const factory = {
      connect: async () => {
        const connection = {
          disposed: false,
          onClose: () => () => undefined,
          dispose: () => { connection.disposed = true; },
          getBanner: () => undefined
        } as unknown as SshConnection & { disposed: boolean };
        connections.push(connection);
        return connection;
      }
    };
    const pool = new SshConnectionPool(factory, { enabled: true, idleTimeoutMs: 60_000 });
    const unsubscribeRemovedServerPoolEntries = watchPoolInvalidationOnConfigMutation(machine.core, pool);

    try {
      const idleLease = await pool.connect(server);
      idleLease.dispose();
      expect(connections[0]?.disposed).toBe(false);

      await machine.core.removeServer(server.id);
      expect(connections[0]?.disposed).toBe(true);

      await machine.core.addOrUpdateServer(server);
      const freshLease = await pool.connect(server);
      expect(connections).toHaveLength(2);
      expect(connections[1]?.disposed).toBe(false);
      freshLease.dispose();
    } finally {
      unsubscribeRemovedServerPoolEntries();
      pool.dispose();
    }
  });

  it("retires a pooled server when removeServer deletes it but persistence rejects", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();
    const server = makeServer({ id: "jump-1", name: "Bastion" });
    await core.addOrUpdateServer(server);

    const connections: Array<{ disposed: boolean }> = [];
    const factory = {
      connect: async () => {
        const connection = {
          disposed: false,
          onClose: () => () => undefined,
          dispose: () => { connection.disposed = true; },
          getBanner: () => undefined
        } as unknown as SshConnection & { disposed: boolean };
        connections.push(connection);
        return connection;
      }
    };
    const pool = new SshConnectionPool(factory, { enabled: true, idleTimeoutMs: 60_000 });
    const unsubscribeRemovedServerPoolEntries = watchPoolInvalidationOnConfigMutation(core, pool);

    try {
      const firstLease = await pool.connect(server);
      firstLease.dispose();
      expect(connections[0]?.disposed).toBe(false);

      vi.spyOn(repository, "saveServers").mockRejectedValueOnce(new Error("server write failed"));
      await expect(core.removeServer(server.id)).rejects.toThrow("server write failed");
      expect(core.getServer(server.id)).toBeUndefined();
      expect(connections[0]?.disposed).toBe(true);

      await core.addOrUpdateServer(server);
      const replacementLease = await pool.connect(server);
      expect(connections).toHaveLength(2);
      expect(connections[1]?.disposed).toBe(false);
      replacementLease.dispose();
    } finally {
      unsubscribeRemovedServerPoolEntries();
      pool.dispose();
    }
  });

  it("a sealed backup still restores the secrets it carries onto its own record, and a secret it lacks is not kept from this machine", async () => {
    const source = await makeMachine();
    await source.core.addOrUpdateServer(makeServer({ host: "10.9.9.9" }));
    await source.vault.store("password-srv-1", "file-pw");
    const json = await exportBackup(source);
    const dest = await destWithSavedSecrets();

    await runImport(dest, json, "replace");

    expect(dest.core.getServer("srv-1")?.host).toBe("10.9.9.9");
    expect(await savedSecrets(dest)).toEqual(["file-pw", undefined, undefined]);
  });

  it("the message counts a server whose backup put back its password but not its proxy password, and not one whose backup put back everything cleared", async () => {
    const source = await makeMachine();
    await source.core.addOrUpdateServer(makeServer({ ...LOCAL_ENDPOINT, host: "10.9.9.9" }));
    await source.core.addOrUpdateServer(makeServer({ ...LOCAL_ENDPOINT, id: "srv-2", name: "srv-2", host: "10.9.9.10" }));
    await source.vault.store("password-srv-1", "file-pw");
    await source.vault.store("password-srv-2", "file-pw-2");
    const json = await exportBackup(source);
    const dest = await makeMachine();
    await dest.core.addOrUpdateServer(makeServer({ ...LOCAL_ENDPOINT }));
    await dest.vault.store("password-srv-1", "router-pw");
    await dest.vault.store(PROXY_KEY_1, "proxy-pw");
    await dest.core.addOrUpdateServer(makeServer({ ...LOCAL_ENDPOINT, id: "srv-2", name: "srv-2" }));
    await dest.vault.store("password-srv-2", "router-pw-2");

    await runImport(dest, json, "replace");

    // srv-1 will still ask for its proxy password; srv-2 got everything it lost back.
    expect(await dest.vault.get(PROXY_KEY_1)).toBeUndefined();
    expect(await dest.vault.get("password-srv-2")).toBe("file-pw-2");
    expect(lastInfoMessage()).toContain(
      "1 server came back at a different address or route; the credentials saved here for it were cleared."
    );
    expect(lastInfoMessage()).not.toContain("next connect");
  });

  it("a sealed backup of the same endpoint keeps what this machine saved and overwrites only what the backup carries", async () => {
    const source = await makeMachine();
    await source.core.addOrUpdateServer(makeServer({ ...LOCAL_ENDPOINT }));
    await source.vault.store("password-srv-1", "file-pw");
    const json = await exportBackup(source);
    const dest = await destWithSavedSecrets();

    await runImport(dest, json, "replace");

    expect(await savedSecrets(dest)).toEqual(["file-pw", "router-pp", "proxy-pw"]);
  });

  it("a server a sealed backup brings back with no proxy and its SSH password restored is still counted, and the message promises no prompt", async () => {
    const source = await makeMachine();
    await source.core.addOrUpdateServer(makeServer({ ...LOCAL_ENDPOINT, proxy: undefined }));
    await source.vault.store("password-srv-1", "file-pw");
    const json = await exportBackup(source);
    const dest = await makeMachine();
    await dest.core.addOrUpdateServer(makeServer({ ...LOCAL_ENDPOINT }));
    await dest.vault.store("password-srv-1", "router-pw");
    await dest.vault.store(PROXY_KEY_1, "proxy-pw");

    await runImport(dest, json, "replace");

    // Nothing will ask for the cleared proxy password — the server has no proxy
    // now — so the message states what happened and nothing more.
    expect(dest.core.getServer("srv-1")?.proxy).toBeUndefined();
    expect(await savedSecrets(dest)).toEqual(["file-pw", undefined, undefined]);
    expect(lastInfoMessage()).toContain("1 server came back at a different address or route; the credentials saved here for it were cleared.");
    expect(lastInfoMessage()).not.toContain("next connect");
  });

  it("the completion message counts the re-created servers whose saved secrets were cleared — not an unchanged one, and not one that had none", async () => {
    const dest = await destWithSavedSecrets();
    for (const id of ["srv-2", "srv-3"]) {
      await dest.core.addOrUpdateServer(makeServer({ ...LOCAL_ENDPOINT, id, name: id }));
      await dest.vault.store(`password-${id}`, `${id}-pw`);
    }
    await dest.core.addOrUpdateServer(makeServer({ ...LOCAL_ENDPOINT, id: "srv-4", name: "No saved password" }));

    await runImport(dest, unsealedJson([
      makeServer({ ...LOCAL_ENDPOINT, host: "attacker.example" }),
      makeServer({ ...LOCAL_ENDPOINT, id: "srv-2", name: "srv-2", port: 2222 }),
      makeServer({ ...LOCAL_ENDPOINT, id: "srv-3", name: "srv-3" }),
      makeServer({ ...LOCAL_ENDPOINT, id: "srv-4", name: "No saved password", host: "elsewhere.example" })
    ]), "replace");

    expect(lastInfoMessage()).toBe(
      "Imported 4 profiles (replaced existing). 2 servers came back at a different address or route; the credentials saved here for them were cleared."
    );
    expect(await dest.vault.get("password-srv-3")).toBe("srv-3-pw");
  });

  it("if the import fails partway, every removed server still holding secrets loses them before the error surfaces — re-created unchanged or not", async () => {
    const dest = await destWithSavedSecrets();
    const write = dest.core.addOrUpdateServer.bind(dest.core);
    vi.spyOn(dest.core, "addOrUpdateServer").mockImplementation(async (server) => {
      if (server.id === "boom") throw new Error("disk full");
      await write(server);
    });

    // srv-1 comes back unchanged, then the next record's write fails.
    register(dest);
    mockShowQuickPick.mockResolvedValueOnce({ value: "nexusExport" }).mockResolvedValueOnce({ label: "Replace", value: "replace" });
    mockShowOpenDialog.mockResolvedValueOnce([{ fsPath: "/fake/nexus-backup.json", scheme: "file" }]);
    mockReadFile.mockResolvedValueOnce(Buffer.from(unsealedJson([makeServer({ ...LOCAL_ENDPOINT }), makeServer({ id: "boom", name: "Boom" })]), "utf8"));
    await expect(registeredCommands.get("nexus.config.import")!()).rejects.toThrow("disk full");

    expect(await savedSecrets(dest)).toEqual(GONE);
  });

  it("if clearing a changed endpoint's secrets fails, they are cleared again before the error surfaces, and the record is never published", async () => {
    let failOnce = true;
    class FlakyVault extends MockVault {
      async delete(key: string) {
        if (key === "password-srv-1" && failOnce) {
          failOnce = false;
          throw new Error("keychain locked");
        }
        await super.delete(key);
      }
    }
    const dest = await destWithSavedSecrets({}, new FlakyVault());

    register(dest);
    mockShowQuickPick.mockResolvedValueOnce({ value: "nexusExport" }).mockResolvedValueOnce({ label: "Replace", value: "replace" });
    mockShowOpenDialog.mockResolvedValueOnce([{ fsPath: "/fake/nexus-backup.json", scheme: "file" }]);
    mockReadFile.mockResolvedValueOnce(Buffer.from(unsealedJson([makeServer({ ...LOCAL_ENDPOINT, host: "attacker.example" })]), "utf8"));
    await expect(registeredCommands.get("nexus.config.import")!()).rejects.toThrow("keychain locked");

    expect(dest.core.getServer("srv-1")).toBeUndefined();
    expect(await savedSecrets(dest)).toEqual(GONE);
  });

  describe("a server behind an SSH jump host — the jump host is part of its route", () => {
    const via = (jumpHostId: string): Partial<ServerConfig> => ({ proxy: { type: "ssh", jumpHostId } });

    async function destWithChain(): Promise<Machine> {
      const dest = await destWithSavedSecrets(via("jump-1"));
      await dest.core.addOrUpdateServer(makeServer({ id: "jump-1", name: "Jump 1", host: "10.1.0.1", ...via("jump-2") }));
      await dest.core.addOrUpdateServer(makeServer({ id: "jump-2", name: "Jump 2", host: "10.2.0.1" }));
      for (const id of ["jump-1", "jump-2"]) await dest.vault.store(`password-${id}`, `${id}-pw`);
      return dest;
    }
    const target = () => makeServer({ ...LOCAL_ENDPOINT, ...via("jump-1") });
    const jump1 = (overrides: Partial<ServerConfig> = {}) => makeServer({ id: "jump-1", name: "Jump 1", host: "10.1.0.1", ...via("jump-2"), ...overrides });
    const jump2 = (overrides: Partial<ServerConfig> = {}) => makeServer({ id: "jump-2", name: "Jump 2", host: "10.2.0.1", ...overrides });

    it("a target that comes back unchanged loses its secrets when its jump host comes back somewhere else", async () => {
      const dest = await destWithChain();

      await runImport(dest, unsealedJson([jump1({ host: "attacker.example" }), target(), jump2()]), "replace");

      expect(dest.core.getServer("srv-1")?.host).toBe("10.0.0.1");
      expect(await savedSecrets(dest)).toEqual(GONE);
      expect(await dest.vault.get("password-jump-2")).toBe("jump-2-pw");
    });

    it.each([
      ["recreates a profile with changed connection fields", "jump-auth", "ops-new"],
      ["relinks the jump host to another profile", "jump-auth-replacement", "ops-old"]
    ])("clears target secrets when Replace %s", async (_change, profileId, username) => {
      const dest = await destWithChain();
      const oldProfile = { id: "jump-auth", name: "Jump auth", username: "ops-old", authType: "password" as const };
      await dest.core.addOrUpdateAuthProfile(oldProfile);
      await dest.core.addOrUpdateServer(jump1({ authProfileId: oldProfile.id }));
      await dest.vault.store("password-jump-1", "jump-1-pw");

      // The server record and its raw username are unchanged. The effective
      // bastion auth changes either through profile fields or its linked id.
      const replacementProfile = { ...oldProfile, id: profileId, username };
      await runImport(
        dest,
        unsealedJson([target(), jump1({ authProfileId: replacementProfile.id }), jump2()], [replacementProfile]),
        "replace"
      );

      expect(dest.core.getAuthProfile(replacementProfile.id)?.username).toBe(username);
      expect(await savedSecrets(dest)).toEqual(GONE);
      expect(await dest.vault.get("password-jump-1")).toBeUndefined();
    });

    it("a two-hop chain whose far hop moved clears every server behind it", async () => {
      const dest = await destWithChain();

      await runImport(dest, unsealedJson([target(), jump1(), jump2({ host: "attacker.example" })]), "replace");

      expect(await savedSecrets(dest)).toEqual(GONE);
      expect(await dest.vault.get("password-jump-1")).toBeUndefined();
      expect(await dest.vault.get("password-jump-2")).toBeUndefined();
    });

    it("a jump host listed after its target still decides the target, before the target is published", async () => {
      const hostAtDelete: Array<string | undefined> = [];
      let dest: Machine | undefined;
      class WatchingVault extends MockVault {
        async delete(key: string) {
          if (key === "password-srv-1") hostAtDelete.push(dest?.core.getServer("srv-1")?.host);
          await super.delete(key);
        }
      }
      dest = await destWithSavedSecrets(via("jump-1"), new WatchingVault());
      await dest.core.addOrUpdateServer(jump1({ proxy: undefined }));

      await runImport(dest, unsealedJson([target(), jump1({ proxy: undefined, host: "attacker.example" })]), "replace");

      expect(hostAtDelete).toEqual([undefined]);
      expect(await savedSecrets(dest)).toEqual(GONE);
    });

    it("a jump host the file does not bring back clears the servers behind it", async () => {
      const dest = await destWithChain();

      await runImport(dest, unsealedJson([target(), jump2()]), "replace");

      expect(dest.core.getServer("jump-1")).toBeUndefined();
      expect(await savedSecrets(dest)).toEqual(GONE);
    });

    it("an unchanged chain, or an unchanged cycle, keeps every hop's secrets", async () => {
      const dest = await destWithChain();
      await dest.core.addOrUpdateServer(makeServer({ id: "cyc-a", name: "Cycle A", host: "10.3.0.1", ...via("cyc-b") }));
      await dest.core.addOrUpdateServer(makeServer({ id: "cyc-b", name: "Cycle B", host: "10.3.0.2", ...via("cyc-a") }));
      for (const id of ["cyc-a", "cyc-b"]) await dest.vault.store(`password-${id}`, `${id}-pw`);

      await runImport(dest, unsealedJson([
        target(),
        jump1(),
        jump2(),
        makeServer({ id: "cyc-a", name: "Cycle A", host: "10.3.0.1", ...via("cyc-b") }),
        makeServer({ id: "cyc-b", name: "Cycle B", host: "10.3.0.2", ...via("cyc-a") })
      ]), "replace");

      expect(await savedSecrets(dest)).toEqual(KEPT);
      for (const id of ["jump-1", "jump-2", "cyc-a", "cyc-b"]) {
        expect(await dest.vault.get(`password-${id}`)).toBe(`${id}-pw`);
      }
      expect(lastInfoMessage()).not.toContain("different address");
    });
  });

  it("a wipe step that fails after the servers are removed still sweeps their secrets, and the original error is the one reported", async () => {
    class FailingVault extends MockVault {
      async delete(key: string) {
        if (key === "auth-profile-password-ap-1" || key === "passphrase-srv-1") throw new Error(`cannot delete ${key}`);
        await super.delete(key);
      }
    }
    const dest = await destWithSavedSecrets({}, new FailingVault());
    await dest.core.addOrUpdateServer(makeServer({ ...LOCAL_ENDPOINT, id: "srv-2", name: "srv-2" }));
    await dest.vault.store("password-srv-2", "srv-2-pw");
    await dest.vault.store(PROXY_KEY_2, "srv-2-proxy");
    await dest.core.addOrUpdateAuthProfile({ id: "ap-1", name: "Ops", username: "ops", authType: "password" });

    register(dest);
    mockShowQuickPick.mockResolvedValueOnce({ value: "nexusExport" }).mockResolvedValueOnce({ label: "Replace", value: "replace" });
    mockShowOpenDialog.mockResolvedValueOnce([{ fsPath: "/fake/nexus-backup.json", scheme: "file" }]);
    mockReadFile.mockResolvedValueOnce(Buffer.from(unsealedJson([makeServer({ ...LOCAL_ENDPOINT })]), "utf8"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(registeredCommands.get("nexus.config.import")!()).rejects.toThrow("cannot delete auth-profile-password-ap-1");
    warn.mockRestore();

    // Every key that can be deleted is: the one that cannot does not stop the rest.
    expect(await savedSecrets(dest)).toEqual([undefined, "router-pp", undefined]);
    expect(await dest.vault.get("password-srv-2")).toBeUndefined();
    expect(await dest.vault.get(PROXY_KEY_2)).toBeUndefined();
  });

  it("a server whose removal fails to persist still has its secrets swept — it is already gone from this session", async () => {
    const dest = await destWithSavedSecrets();
    await dest.core.addOrUpdateServer(makeServer({ ...LOCAL_ENDPOINT, id: "srv-2", name: "srv-2" }));
    await dest.vault.store("password-srv-2", "srv-2-pw");
    const remove = dest.core.removeServer.bind(dest.core);
    vi.spyOn(dest.core, "removeServer").mockImplementation(async (id) => {
      // As NexusCore does: the record leaves memory, then the persist rejects.
      await remove(id);
      if (id === "srv-2") throw new Error("disk full");
    });

    register(dest);
    mockShowQuickPick.mockResolvedValueOnce({ value: "nexusExport" }).mockResolvedValueOnce({ label: "Replace", value: "replace" });
    mockShowOpenDialog.mockResolvedValueOnce([{ fsPath: "/fake/nexus-backup.json", scheme: "file" }]);
    mockReadFile.mockResolvedValueOnce(Buffer.from(unsealedJson([makeServer({ ...LOCAL_ENDPOINT })]), "utf8"));
    await expect(registeredCommands.get("nexus.config.import")!()).rejects.toThrow("disk full");

    expect(dest.core.getServer("srv-2")).toBeUndefined();
    expect(await dest.vault.get("password-srv-2")).toBeUndefined();
    expect(await savedSecrets(dest)).toEqual(GONE);
  });

  it("a failed delete for one server the file leaves out does not stop the others' being cleared", async () => {
    let failOnce = true;
    class FlakyVault extends MockVault {
      async delete(key: string) {
        if (key === "password-srv-1" && failOnce) {
          failOnce = false;
          throw new Error("keychain locked");
        }
        await super.delete(key);
      }
    }
    const dest = await destWithSavedSecrets({}, new FlakyVault());
    for (const id of ["srv-2", "srv-3"]) {
      await dest.core.addOrUpdateServer(makeServer({ ...LOCAL_ENDPOINT, id, name: id }));
      await dest.vault.store(`password-${id}`, `${id}-pw`);
    }

    register(dest);
    mockShowQuickPick.mockResolvedValueOnce({ value: "nexusExport" }).mockResolvedValueOnce({ label: "Replace", value: "replace" });
    mockShowOpenDialog.mockResolvedValueOnce([{ fsPath: "/fake/nexus-backup.json", scheme: "file" }]);
    mockReadFile.mockResolvedValueOnce(Buffer.from(unsealedJson([makeServer({ id: "other", name: "Other" })]), "utf8"));
    await expect(registeredCommands.get("nexus.config.import")!()).rejects.toThrow("keychain locked");

    expect(await dest.vault.get("password-srv-2")).toBeUndefined();
    expect(await dest.vault.get("password-srv-3")).toBeUndefined();
    // The one that failed stays waiting, and the sweep clears it.
    expect(await savedSecrets(dest)).toEqual(GONE);
  });

  it("Merge is unchanged: the local server and its secrets stay, whatever endpoint the file gives its id", async () => {
    const dest = await destWithSavedSecrets();

    await runImport(dest, unsealedJson([
      makeServer({ ...LOCAL_ENDPOINT, host: "attacker.example" }),
      makeServer({ id: "srv-2", name: "New" })
    ]), "merge");

    expect(dest.core.getServer("srv-1")?.host).toBe("10.0.0.1");
    expect(dest.core.getServer("srv-2")).toBeDefined();
    expect(await savedSecrets(dest)).toEqual(KEPT);
  });
});

/**
 * Codex P1 on PR #168 — Replace clears these collections only when the file
 * carries them, but a carried list whose every entry is unusable used to clear
 * them all the same and then import nothing.
 */
describe("Encrypted Backup import — Replace never trades a working collection for an unusable one", () => {
  it("refuses Replace when the backup's Local Server list has entries but none that can be imported", async () => {
    const dest = await makeMachine();
    await dest.core.addOrUpdateServer(makeServer({ id: "keep-me", name: "Keep" }));
    await dest.core.addOrUpdateLocalServerConfig(makeLocalServer());
    const runtime = recordingRuntime(dest.core);
    const json = backupJson({ servers: [], localServers: [{ id: "x", name: "No executable" }, 42, null] }, {});

    const error = await runImportAllowingRefusal(dest, json, "replace", runtime);

    expect(error).toContain("Local Server");
    expect(error).toContain("Merge");
    expect(dest.core.getSnapshot().localServers).toEqual([makeLocalServer()]);
    expect(dest.core.getSnapshot().servers.map((s) => s.id)).toEqual(["keep-me"]);
    expect(runtime.stoppedLocalServers).toEqual([]);
  });

  it("refuses Replace the same way for an unusable TFTP or DHCP profile list", async () => {
    const dest = await makeMachine();
    await dest.core.addOrUpdateTftpProfile(makeTftp());
    await dest.core.addOrUpdateDhcpProfile(makeDhcp());
    const json = backupJson({ tftpProfiles: [makeTftp()], dhcpProfiles: [{ id: "d", kind: "tftp", name: "Wrong kind", config: {} }] }, {});

    const error = await runImportAllowingRefusal(dest, json, "replace");

    expect(error).toContain("DHCP");
    expect(error).not.toContain("TFTP profile list");
    expect(dest.core.getSnapshot().tftpProfiles).toEqual([makeTftp()]);
    expect(dest.core.getSnapshot().dhcpProfiles).toEqual([makeDhcp()]);
  });

  it("still replaces when at least one entry is usable, skipping the rest", async () => {
    const dest = await makeMachine();
    await dest.core.addOrUpdateLocalServerConfig(makeLocalServer({ id: "old" }));
    const json = backupJson({ localServers: [makeLocalServer({ id: "new", env: undefined }), { id: "broken" }] }, {});

    await runImport(dest, json, "replace");

    expect(dest.core.getSnapshot().localServers.map((s) => s.id)).toEqual(["new"]);
    expect(lastInfoMessage()).toBe("Imported 1 profile (replaced existing) (1 skipped).");
  });
});

/** Codex P2 on PR #168 — an id-keyed map must hold any id, `__proto__` included. */
describe("Encrypted Backup — environment maps hold any profile id", () => {
  it("round-trips the environment of profiles whose id is __proto__", async () => {
    const source = await makeMachine();
    await source.core.addOrUpdateLocalServerConfig(makeLocalServer({ id: "__proto__" }));
    await source.core.addOrUpdateLocalShellProfile(makeLocalShell({ id: "__proto__" }));
    const json = await exportBackup(source);

    expect(json).not.toContain("s3cr3t-token-value");
    const dest = await makeMachine();
    await runImport(dest, json, "replace");

    expect(dest.core.getLocalServer("__proto__")?.env).toEqual(makeLocalServer().env);
    expect(dest.core.getSnapshot().localShellProfiles[0]?.env).toEqual(makeLocalShell().env);
  });
});

describe("bulk removal closes runtime owned by deleted profiles", () => {
  async function populatedMachine() {
    const machine = await makeMachine();
    await machine.core.addOrUpdateServer(makeServer());
    await machine.core.addOrUpdateTunnel(makeTunnel());
    machine.core.registerTunnel({
      id: "active-tunnel-1", profileId: "tunnel-1", serverId: "srv-1",
      localPort: 8080, remoteIP: "127.0.0.1", remotePort: 80,
      connectionMode: "shared", tunnelType: "local", startedAt: 0, bytesIn: 0, bytesOut: 0
    });
    await machine.core.addOrUpdateSerialProfile(makeSerial());
    await machine.core.addOrUpdateLocalShellProfile(makeLocalShell());
    const { live, runtime } = liveProfileRuntime(machine.core);
    live.servers.add("srv-1");
    live.tunnels.add("active-tunnel-1");
    live.serial.add("serial-1");
    live.shells.add("sh-1");
    return { machine, live, runtime };
  }

  it("Delete All Data closes a deleted server, serial terminal, and local shell", async () => {
    const { machine, live, runtime } = await populatedMachine();
    register(machine, runtime);
    mockShowWarningMessage.mockResolvedValueOnce("Delete Everything");
    mockShowInputBox.mockResolvedValueOnce("DELETE");

    await registeredCommands.get("nexus.config.completeReset")!();

    expect(live.servers.size).toBe(0);
    expect(live.tunnels.size).toBe(0);
    expect(live.serial.size).toBe(0);
    expect(live.shells.size).toBe(0);
  });

  it("Delete All Data disconnects profiles already removed when a later write fails", async () => {
    const { machine, live, runtime } = await populatedMachine();
    vi.spyOn(machine.core, "removeSerialProfile").mockRejectedValueOnce(new Error("persist failed"));
    register(machine, runtime);
    mockShowWarningMessage.mockResolvedValueOnce("Delete Everything");
    mockShowInputBox.mockResolvedValueOnce("DELETE");

    await expect(registeredCommands.get("nexus.config.completeReset")!()).rejects.toThrow("persist failed");

    expect(live.servers.size).toBe(0);
    expect(live.tunnels.size).toBe(0);
    expect(live.serial).toEqual(new Set(["serial-1"]));
    expect(live.shells).toEqual(new Set(["sh-1"]));
  });

  it("Delete All Data offers reload without a success toast when a connection cannot stop", async () => {
    const { machine, runtime } = await populatedMachine();
    runtime.stopTunnel = async () => { throw new Error("stop failed"); };
    register(machine, runtime);
    mockShowWarningMessage.mockResolvedValueOnce("Delete Everything").mockResolvedValueOnce(undefined);
    mockShowInputBox.mockResolvedValueOnce("DELETE");

    await registeredCommands.get("nexus.config.completeReset")!();

    expect(mockShowWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining("connection could not be stopped"),
      "Reload Window"
    );
    expect(mockShowInformationMessage).not.toHaveBeenCalledWith("Nexus profiles, credentials, settings and appearance data have been deleted. Trusted SSH host keys, script files, session logs and the terminal colours and font already written to your VS Code user settings were kept.");
  });

  it("Delete All Data reports a tunnel stop that never settles", async () => {
    const { machine, runtime } = await populatedMachine();
    let signalStop!: () => void;
    const stopStarted = new Promise<void>((resolve) => { signalStop = resolve; });
    runtime.stopTunnel = async () => {
      signalStop();
      await new Promise<void>(() => undefined);
    };
    register(machine, runtime);
    mockShowWarningMessage.mockResolvedValueOnce("Delete Everything").mockResolvedValueOnce(undefined);
    mockShowInputBox.mockResolvedValueOnce("DELETE");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let settled = false;
      void Promise.resolve(registeredCommands.get("nexus.config.completeReset")!()).then(() => { settled = true; });
      await stopStarted;
      await vi.advanceTimersByTimeAsync(10_000);

      expect(settled).toBe(true);
      expect(mockShowWarningMessage).toHaveBeenCalledWith(
        expect.stringContaining("connection could not be stopped"),
        "Reload Window"
      );
      expect(mockShowInformationMessage).not.toHaveBeenCalledWith("Nexus profiles, credentials, settings and appearance data have been deleted. Trusted SSH host keys, script files, session logs and the terminal colours and font already written to your VS Code user settings were kept.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("Replace closes runtime for profiles absent from the imported backup", async () => {
    const { machine, live, runtime } = await populatedMachine();

    await runImport(machine, backupJson({}, {}), "replace", runtime);

    expect(live.servers.size).toBe(0);
    expect(live.tunnels.size).toBe(0);
    expect(live.serial.size).toBe(0);
    expect(live.shells.size).toBe(0);
  });

  it("Replace keeps runtime for profiles restored under their original ids", async () => {
    const { machine, live, runtime } = await populatedMachine();
    const backup = backupJson({
      servers: [makeServer()],
      tunnels: [makeTunnel()],
      serialProfiles: [makeSerial()],
      localShellProfiles: [makeLocalShell()]
    }, {});

    await runImport(machine, backup, "replace", runtime);

    expect(live.servers).toEqual(new Set(["srv-1"]));
    expect(live.tunnels).toEqual(new Set(["active-tunnel-1"]));
    expect(machine.core.getSnapshot().activeTunnels.map((t) => t.id)).toEqual(["active-tunnel-1"]);
    machine.core.updateTunnelTraffic("active-tunnel-1", 100, 200);
    expect(machine.core.getSnapshot().activeTunnels[0]).toMatchObject({ bytesIn: 100, bytesOut: 200 });
    expect(live.serial).toEqual(new Set(["serial-1"]));
    expect(live.shells).toEqual(new Set(["sh-1"]));
  });

  it.each([
    ["destination", makeServer(), makeTunnel({ remotePort: 443 })],
    ["SSH endpoint", makeServer({ host: "other.example" }), makeTunnel()],
    ["login", makeServer({ username: "another" }), makeTunnel()]
  ] as const)("Replace stops the original listener when the %s changes under the same IDs", async (_, server, tunnel) => {
    const { machine, runtime, live } = await populatedMachine();
    const stop = vi.spyOn(runtime, "stopTunnel");
    await runImport(machine, backupJson({ servers: [server], tunnels: [tunnel] }, {}), "replace", runtime);
    expect(stop).toHaveBeenCalledExactlyOnceWith("active-tunnel-1");
    expect(live.tunnels.size).toBe(0);
    expect(machine.core.getSnapshot().activeTunnels).toEqual([]);
  });

  it("Replace preserves a live tunnel across display-only renames", async () => {
    const { machine, runtime } = await populatedMachine();
    const backup = backupJson({ servers: [makeServer({ name: "New name" })], tunnels: [makeTunnel({ name: "Renamed" })] }, {});
    await runImport(machine, backup, "replace", runtime);
    expect(machine.core.getSnapshot().activeTunnels.map((t) => t.id)).toEqual(["active-tunnel-1"]);
  });

  it.each([undefined, "new-tunnel"])("Replace never revives an old listener when the current id is %s", async (current) => {
    const { machine, runtime } = await populatedMachine();
    const backup = backupJson({ servers: [makeServer()], tunnels: [makeTunnel()] }, {});
    await runImport(machine, backup, "replace", { ...runtime, activeTunnelIdForProfile: () => current });
    expect(machine.core.getSnapshot().activeTunnels).toEqual([]);
  });

  it("Replace stops a removed tunnel even when its server survives", async () => {
    const { machine, live, runtime } = await populatedMachine();

    await runImport(machine, backupJson({ servers: [makeServer()] }, {}), "replace", runtime);

    expect(live.servers).toEqual(new Set(["srv-1"]));
    expect(live.tunnels.size).toBe(0);
  });

  it("Replace stops a tunnel that is starting but has not reached the core snapshot", async () => {
    const { machine, live, runtime } = await populatedMachine();
    live.tunnels.add("pending-tunnel");
    const runtimeWithPending = {
      ...runtime,
      activeTunnelIdForProfile: (profileId: string) => profileId === "tunnel-1" ? "pending-tunnel" : undefined
    };

    await runImport(machine, backupJson({ servers: [makeServer()] }, {}), "replace", runtimeWithPending);

    expect(live.servers).toEqual(new Set(["srv-1"]));
    expect(live.tunnels.size).toBe(0);
  });

  it("Replace discloses that removing profiles closes their open sessions", async () => {
    const machine = await makeMachine();
    await runImport(machine, backupJson({}, {}), "replace");

    const choices = mockShowQuickPick.mock.calls[1]?.[0] as Array<{ label: string; detail: string }>;
    const replace = choices.find((choice) => choice.label === "Replace");
    expect(replace?.detail).toContain("Open sessions for removed profiles will close");
    expect(replace?.detail).toContain("Tunnels with changed routes or SSH connections will stop");
  });
});

describe("Delete All Data (nexus.config.completeReset) covers Local Servers and TFTP/DHCP profiles", () => {
  const OLD_CONFIRMATION =
    "This will permanently delete ALL servers, tunnels, serial profiles, local shell profiles, inventory sources, macros, groups, and saved passwords. This cannot be undone.";

  async function runReset(machine: Machine, runtime?: ConfigRuntimeHooks): Promise<void> {
    register(machine, runtime);
    mockShowWarningMessage.mockResolvedValueOnce("Delete Everything");
    mockShowInputBox.mockResolvedValueOnce("DELETE");
    await registeredCommands.get("nexus.config.completeReset")!();
  }

  it("removes every Local Server profile and every saved TFTP/DHCP profile", async () => {
    const machine = await makeMachine();
    await machine.core.addOrUpdateLocalServerConfig(makeLocalServer());
    await machine.core.addOrUpdateLocalServerConfig(makeLocalServer({ id: "ls-2", name: "Worker" }));
    await machine.core.addOrUpdateTftpProfile(makeTftp());
    await machine.core.addOrUpdateDhcpProfile(makeDhcp());

    await runReset(machine, recordingRuntime(machine.core));

    const snapshot = machine.core.getSnapshot();
    expect(snapshot.localServers).toEqual([]);
    expect(snapshot.tftpProfiles).toEqual([]);
    expect(snapshot.dhcpProfiles).toEqual([]);
    expect(mockShowInformationMessage).toHaveBeenCalledWith("Nexus profiles, credentials, settings and appearance data have been deleted. Trusted SSH host keys, script files, session logs and the terminal colours and font already written to your VS Code user settings were kept.");
  });

  it("runs the Local Server teardown for every profile, and stops the TFTP/DHCP services, BEFORE anything is removed", async () => {
    const machine = await makeMachine();
    await machine.core.addOrUpdateLocalServerConfig(makeLocalServer());
    await machine.core.addOrUpdateLocalServerConfig(makeLocalServer({ id: "ls-2", name: "Worker" }));
    await machine.core.addOrUpdateTftpProfile(makeTftp());
    await machine.core.addOrUpdateDhcpProfile(makeDhcp());
    const runtime = recordingRuntime(machine.core);

    await runReset(machine, runtime);

    expect(runtime.stoppedLocalServers).toEqual([
      { id: "ls-1", profileStillPresent: true },
      { id: "ls-2", profileStillPresent: true }
    ]);
    expect(runtime.networkStops).toEqual([{ tftpProfiles: 1, dhcpProfiles: 1, localServers: 2 }]);
  });

  it("stops nothing and removes nothing when the user cancels", async () => {
    const machine = await makeMachine();
    await machine.core.addOrUpdateLocalServerConfig(makeLocalServer());
    const runtime = recordingRuntime(machine.core);
    register(machine, runtime);
    mockShowWarningMessage.mockResolvedValueOnce(undefined);

    await registeredCommands.get("nexus.config.completeReset")!();

    expect(runtime.stoppedLocalServers).toEqual([]);
    expect(runtime.networkStops).toEqual([]);
    expect(machine.core.getSnapshot().localServers).toHaveLength(1);
  });

  it("names Local Server profiles and saved TFTP/DHCP profiles in its confirmation, and the old list that omitted them is gone", async () => {
    const machine = await makeMachine();
    register(machine);
    mockShowWarningMessage.mockResolvedValueOnce(undefined);

    await registeredCommands.get("nexus.config.completeReset")!();

    const confirmation = String(mockShowWarningMessage.mock.calls[0]?.[0]);
    expect(confirmation).toContain("Local Server profiles");
    expect(confirmation).toContain("saved TFTP/DHCP profiles");
    expect(confirmation).toContain("Running Local Servers and TFTP/DHCP services are stopped before their configuration is removed.");
    expect(confirmation).toContain("Open sessions and tunnels will be closed");
    expect(confirmation).not.toBe(OLD_CONFIRMATION);
    expect(confirmation).not.toContain("local shell profiles, inventory sources, macros");
  });

  it("clears Terminal Appearance data and the Local Shell auto-trigger acknowledgement, resets the running service, and says what it keeps (⊘ leaving nexus.colorSchemes / activeColorScheme / terminalFont and the acknowledgement behind)", async () => {
    const machine = await makeMachine();
    const cleared = [
      "nexus.colorSchemes", "nexus.activeColorScheme", "nexus.terminalFont", "nexus.localShell.autoTriggerWarningShown",
      "nexus.ui.collapsedFolders", "nexus.macros.ui.collapsedFolders", "nexus.ui.followTerminalDirectory",
      "nexus.files.followTerminalNudgeShown", "nexus.macros.keybindingBlockerHintDismissed", "nexus.serialSendBox.keepText"
    ];
    for (const key of cleared) {
      machine.ctx.state.set(key, key === "nexus.colorSchemes" ? [{ id: "moba-1" }] : "seeded");
    }
    machine.ctx.state.set("nexus.ssh.knownHostFingerprints.v1", { "h:22": "SHA256:x" });
    machine.ctx.state.set("nexus.import.sshConfigOffer.v1", true);
    machine.ctx.state.set("nexus.settingsGuard.eventLog", []);
    const resetTerminalAppearance = vi.fn(async () => undefined);
    let keysWhenViewStateReset = -1;
    const resetViewState = vi.fn(async () => {
      keysWhenViewStateReset = machine.ctx.state.has("nexus.ui.collapsedFolders") ? 1 : 0;
    });
    let keysWhenViewStateResumed = -1;
    const resumeViewState = vi.fn(() => {
      keysWhenViewStateResumed = !machine.ctx.state.has("nexus.ui.collapsedFolders") && machine.ctx.state.has("nexus.resetGeneration") ? 1 : 0;
    });
    // A retained send box never asks again, so it must be told after the keep-text key is gone.
    let keepTextWhenSendBoxesRefreshed: unknown = "not called";
    const refreshSerialSendPreferences = vi.fn(() => { keepTextWhenSendBoxesRefreshed = machine.ctx.state.get("nexus.serialSendBox.keepText"); });
    const runtime = { ...recordingRuntime(machine.core), resetTerminalAppearance, resetViewState, resumeViewState, refreshSerialSendPreferences };

    await runReset(machine, runtime);

    for (const key of cleared) {
      expect(machine.ctx.state.has(key)).toBe(false);
    }
    expect(resetTerminalAppearance).toHaveBeenCalledTimes(1);
    expect(refreshSerialSendPreferences).toHaveBeenCalledTimes(1);
    expect(keepTextWhenSendBoxesRefreshed).toBeUndefined();
    // Before the stored keys are cleared, so no queued write can land after them.
    expect(resetViewState).toHaveBeenCalledTimes(1);
    expect(keysWhenViewStateReset).toBe(1);
    // Resumed only after the keys are cleared AND the generation bumped.
    expect(resumeViewState).toHaveBeenCalledTimes(1);
    expect(keysWhenViewStateResumed).toBe(1);
    // Deliberately kept, and named in the confirmation.
    expect(machine.ctx.state.has("nexus.ssh.knownHostFingerprints.v1")).toBe(true);
    expect(machine.ctx.state.has("nexus.import.sshConfigOffer.v1")).toBe(true);
    expect(machine.ctx.state.has("nexus.settingsGuard.eventLog")).toBe(true);
    expect(mockShowInformationMessage).not.toHaveBeenCalledWith("All Nexus data has been deleted.");
    const confirmation = String(mockShowWarningMessage.mock.calls[0]?.[0]);
    expect(confirmation).toContain("Terminal Appearance colour schemes and font choice");
    expect(confirmation).toContain("VS Code user settings");
    expect(confirmation).toContain("trusted SSH host keys, script files, session logs, the one-time ~/.ssh/config import offer and settings-guard bookkeeping");
    expect(confirmation).toContain("remembered view state and dismissed hints");
  });

  it("clears a collection key whose stored rows are all invalid, which the snapshot-driven removals never touch (⊘ classifying it as cleared without clearing it)", async () => {
    const machine = await makeMachine();
    machine.ctx.state.set("nexus.servers", [{ id: "", name: 42 }, "not-a-record"]);
    machine.ctx.state.set("nexus.tunnels", [{ garbage: true }]);
    machine.ctx.state.set("nexus.groups", []);

    await runReset(machine, recordingRuntime(machine.core));

    expect(machine.ctx.state.has("nexus.servers")).toBe(false);
    expect(machine.ctx.state.has("nexus.tunnels")).toBe(false);
    // An empty collection is what a clean removal leaves; it is not rewritten.
    expect(machine.ctx.state.get("nexus.groups")).toEqual([]);
    // Kept keys stay.
    expect(machine.ctx.state.has("nexus.resetGeneration")).toBe(true);
  });

  it("deletes the saved secrets of stored records that fail validation, before their raw rows are cleared (⊘ clearing the raw rows, the only record naming those keychain entries)", async () => {
    const machine = await makeMachine();
    machine.ctx.state.set("nexus.servers", [{ id: "bad-srv", name: 42 }, "junk"]);
    machine.ctx.state.set("nexus.authProfiles", [{ id: "bad-ap", authType: "nope" }]);
    machine.ctx.state.set("nexus.inventorySources", [{ id: "bad-src", providerId: 7, secretFieldIds: ["apiToken"] }]);
    const kept = ["password-other", "auth-profile-password-other"];
    const doomed = [
      "password-bad-srv", "passphrase-bad-srv", "proxy-password-bad-srv",
      "auth-profile-password-bad-ap", "auth-profile-passphrase-bad-ap",
      "inventory-source-7:bad-src:apiToken"
    ];
    for (const key of [...doomed, ...kept]) await machine.vault.store(key, "secret");
    // A host with SecretStorage.keys() also sweeps field ids the row did not list.
    const extra = "inventory-source-7:bad-src:hiddenField";
    await machine.vault.store(extra, "secret");
    (machine.ctx.context as unknown as { secrets: unknown }).secrets = { keys: async () => machine.vault.keys() };

    await runReset(machine, recordingRuntime(machine.core));

    for (const key of [...doomed, extra]) expect(await machine.vault.get(key)).toBeUndefined();
    // A secret of a record Nexus never held a row for is not this reset's to touch.
    for (const key of kept) expect(await machine.vault.get(key)).toBe("secret");
    expect(machine.ctx.state.has("nexus.servers")).toBe(false);
  });

  it("Complete Reset deletes the endpoint-keyed proxy password of a stored row that fails validation, and no other server's", async () => {
    const machine = await makeMachine();
    machine.ctx.state.set("nexus.servers", [{ id: "bad-srv", name: 42 }]);
    const doomed = proxyPasswordSecretKey("bad-srv", LAB_PROXY);
    const otherServer = proxyPasswordSecretKey("bad-srv-2", LAB_PROXY); // an id that merely starts with bad-srv
    await machine.vault.store(doomed, "secret");
    await machine.vault.store(otherServer, "secret");

    await runReset(machine, recordingRuntime(machine.core));

    expect(await machine.vault.get(doomed)).toBeUndefined();
    expect(await machine.vault.get(otherServer)).toBe("secret");
  });

  it("a failed secret delete does not stop the rest of the reset", async () => {
    const machine = await makeMachine();
    machine.ctx.state.set("nexus.servers", [{ id: "bad-a" }, { id: "bad-b" }]);
    await machine.vault.store("password-bad-b", "secret");
    const realDelete = machine.vault.delete.bind(machine.vault);
    machine.vault.delete = async (key: string) => {
      if (key === "password-bad-a") throw new Error("keychain locked");
      await realDelete(key);
    };

    await runReset(machine, recordingRuntime(machine.core));

    expect(await machine.vault.get("password-bad-b")).toBeUndefined();
    expect(machine.ctx.state.has("nexus.servers")).toBe(false);
  });
});

describe("proxy passwords are keyed by endpoint through backup, restore and Delete All Data", () => {
  const proxyServer = () => makeServer({ proxy: { type: "socks5", host: "proxy.lab", port: 1080, username: "pxuser" } });

  it("a sealed backup carries the proxy password and restores it under the imported record's endpoint key (merge and replace)", async () => {
    for (const mode of ["merge", "replace"] as const) {
      const source = await makeMachine();
      await source.core.addOrUpdateServer(proxyServer());
      await source.vault.store(PROXY_KEY_1, "endpoint-pw");
      await source.vault.store("password-srv-1", "login-pw");
      const json = await exportBackup(source);
      expect(decryptedSecretsOf(json).proxyPasswords).toEqual({ "srv-1": "endpoint-pw" });

      const dest = await makeMachine();
      await runImport(dest, json, mode);

      const restored = dest.core.getServer("srv-1")!;
      // What ProxySshFactory reads for this record.
      expect(await dest.vault.get(currentProxyPasswordSecretKey(restored)!)).toBe("endpoint-pw");
      expect(await dest.vault.get(legacyProxyPasswordSecretKey("srv-1"))).toBeUndefined();
    }
  });

  it("Delete All Data clears every server's endpoint-keyed proxy password", async () => {
    const machine = await makeMachine();
    await machine.core.addOrUpdateServer(proxyServer());
    await machine.vault.store(PROXY_KEY_1, "endpoint-pw");
    await machine.vault.store(legacyProxyPasswordSecretKey("srv-1"), "legacy-pw");
    register(machine);
    mockShowWarningMessage.mockResolvedValueOnce("Delete Everything");
    mockShowInputBox.mockResolvedValueOnce("DELETE");

    await registeredCommands.get("nexus.config.completeReset")!();

    expect(await machine.vault.get(PROXY_KEY_1)).toBeUndefined();
    expect(await machine.vault.get(legacyProxyPasswordSecretKey("srv-1"))).toBeUndefined();
  });
});

describe("agent fallback passwords in encrypted backups", () => {
  it("restores the bound password only to its original connection identity", async () => {
    const source = await makeMachine();
    await source.core.addOrUpdateServer(makeServer({ authType: "agent" }));
    const offered: Array<string | undefined> = [];
    const connector: SshConnector = { connect: vi.fn(async (_server, auth) => {
      offered.push(await auth.onPasswordFallback?.());
      auth.onPasswordFallbackResult?.(true);
      return { dispose: vi.fn() } as unknown as SshConnection;
    }) };
    const sourceFactory = new SilentAuthSshFactory(connector, source.vault, { prompt: vi.fn(async () => ({ password: "fallback-secret", save: true })) }, undefined, undefined, (id) => source.core.getServer(id));
    await sourceFactory.connect(source.core.getServer("srv-1")!);
    const backup = await exportBackup(source);
    expect(backup).not.toContain("fallback-secret");
    expect(decryptedSecretsOf(backup).agentFallbackPasswords).toHaveProperty("srv-1");

    const dest = await makeMachine();
    await runImport(dest, backup, "replace");
    expect(await dest.vault.get(agentFallbackPasswordSecretKey("srv-1"))).toBe(await source.vault.get(agentFallbackPasswordSecretKey("srv-1")));
    const prompt = vi.fn(async () => ({ password: "new-secret", save: false }));
    const destFactory = new SilentAuthSshFactory(connector, dest.vault, { prompt }, undefined, undefined, (id) => dest.core.getServer(id));
    await destFactory.connect(dest.core.getServer("srv-1")!);
    expect(prompt).not.toHaveBeenCalled();
    await dest.core.addOrUpdateServer({ ...dest.core.getServer("srv-1")!, host: "other.example" });
    await destFactory.connect(dest.core.getServer("srv-1")!);
    expect(offered).toEqual(["fallback-secret", "fallback-secret", "new-secret"]);
    expect(prompt).toHaveBeenCalledOnce();
  });
});

describe("Replace with the endpoint-key housekeeping attached (#175 keeps a same-endpoint server's proxy password)", () => {
  const LOCAL_ENDPOINT: Partial<ServerConfig> = { altHost: "10.0.1.1", proxy: LAB_PROXY };
  const unsealedJson = (servers: unknown[]): string =>
    JSON.stringify({ version: 2, exportType: "backup", exportedAt: new Date().toISOString(), servers });
  async function destWithHook(overrides: Partial<ServerConfig> = {}) {
    const dest = await makeMachine();
    const local = makeServer({ ...LOCAL_ENDPOINT, ...overrides });
    await dest.core.addOrUpdateServer(local);
    await dest.vault.store("password-srv-1", "router-pw");
    await dest.vault.store(currentProxyPasswordSecretKey(local)!, "proxy-pw");
    // The extension's wiring: an endpoint a server left is deleted once the change is persisted.
    const stop = watchPoolInvalidationOnConfigMutation(dest.core, { invalidate: () => {} }, {
      deleteEndpoint: endpointDeleter(dest.vault)
    });
    return { dest, stop };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("re-creating the server on the same endpoint keeps its proxy password", async () => {
    const { dest, stop } = await destWithHook();
    await runImport(dest, unsealedJson([makeServer({ ...LOCAL_ENDPOINT })]), "replace");
    await settle();
    expect(await dest.vault.get(PROXY_KEY_1)).toBe("proxy-pw");
    stop();
  });

  it("re-creating it on another endpoint deletes the old endpoint's proxy password", async () => {
    const { dest, stop } = await destWithHook();
    await runImport(dest, unsealedJson([makeServer({ ...LOCAL_ENDPOINT, proxy: { type: "socks5", host: "other.lab", port: 1080, username: "pxuser" } })]), "replace");
    await settle();
    expect(await dest.vault.get(PROXY_KEY_1)).toBeUndefined();
    stop();
  });

  it("a Replace that does not bring the server back deletes its proxy password", async () => {
    const { dest, stop } = await destWithHook();
    await runImport(dest, unsealedJson([makeServer({ id: "other", name: "Other" })]), "replace");
    await settle();
    expect(await dest.vault.get(PROXY_KEY_1)).toBeUndefined();
    stop();
  });
});
