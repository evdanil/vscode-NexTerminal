import { showExternalCredentialError } from "../services/credentials/externalCredentialUi";
import { externalServerFormValues } from "../ui/externalCredentialForm";
import { serverAccountPrefixForDisplay, authProfileConnectionIdentity, externalAuthProfileUnsupportedReason, isExternalAuthProfile, keyDeploymentUnavailableReason } from "../models/authProfile";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import type { HighlightProfileSelection } from "../models/highlightProfile";
import { readHighlightCatalog } from "../services/terminal/highlightProfileSettings";
import { parseHighlightProfileFormValue } from "../ui/highlightProfileForm";
import type { AuthProfile, AuthType, InventoryProxyOwnership, ProxyConfig, ServerConfig, ServerOrigin, SessionPtyHandle } from "../models/config";
import {
  authProfileOwnedCredentials,
  authProfileFieldOwnership,
  authProfileOwnershipSignature,
  cloneServerConfig,
  effectiveServerUsername,
  formOfferedServerCredentials,
  mergeServerConfigFields,
  proxyConfigsEqual,
  resolveServerProtocol,
  serverConfigsEqual
} from "../models/config";
import { connectDescriptor, type ConnectDescriptorInputs } from "../models/startDescriptors";
import { watchStartFence, type StartFence } from "../services/ssh/startFenceWatcher";
import { flattenProviderText } from "../models/inventory";
import { createSessionTranscript, type SessionTranscriptOptions } from "../logging/sessionTranscriptLogger";
import { normalizeTranscriptTimestampMode } from "../logging/transcriptTimestamps";
import { normalizeTranscriptLineEndingMode } from "../logging/transcriptLineEndings";
import type { LoggerRotationOptions } from "../logging/terminalLogger";
import { SshPty } from "../services/ssh/sshPty";
import { OPEN_AGENT_SETTINGS, openAgentSettings } from "../services/ssh/sshAgentSettings";
import { findSshAgentUnavailable } from "../services/ssh/authErrors";
import { TelnetPty } from "../services/telnet/telnetPty";
import type { PtyOutputObserver } from "../services/macroAutoTrigger";
import { Osc7Parser } from "../services/terminal/osc7Parser";
import { deleteServerSecrets, passwordSecretKey } from "../services/ssh/silentAuth";
import { currentProxyPasswordSecretKey } from "../services/ssh/proxyPasswordKeys";
import { clearDetachedTemplatedStamps, clearTemplatedStamps } from "../services/inventory/templateApply";
import { serverFormDefinition, toSshInfrastructureServerList } from "../ui/formDefinitions";
import type { FormFieldDescriptor, FormValues } from "../ui/formTypes";
import { FolderTreeItem, ServerTreeItem, SessionTreeItem } from "../ui/nexusTreeProvider";
import { WebviewFormPanel } from "../ui/webviewFormPanel";
import { defaultSshDir, deployPublicKeyToRemote, findLocalKeyPairs, generateKeyPair } from "../services/ssh/deploySshKey";
import type { KeyPairInfo } from "../services/ssh/deploySshKey";
import { classifySshConnectionError, type ConnectionDiagnosticResult } from "../services/ssh/connectionDiagnostics";
import { resolveTunnelConnectionMode, startTunnel } from "./tunnelCommands";
import { browseServerFiles } from "./fileCommands";
import type { CommandContext, ServerTerminalMap } from "./types";
import {
  getAncestorPaths,
  folderDisplayName,
  normalizeOptionalFolderPath,
  INVALID_FOLDER_PATH_MESSAGE
} from "../utils/folderPaths";
import { formatAuthProfileLabel, formatKeyPathDisplayName, normalizeKeyPathForComparison } from "../utils/authProfileLabel";
import { naturalCompare, naturalComparePath } from "../utils/naturalCompare";
import { createInlineAuthProfileCreation } from "./inlineAuthProfileCreation";
import { pickScriptFromWorkspace } from "../services/scripts/scriptPicker";
import { captureSessionOutput } from "../services/scripts/sessionOutputCapture";
import type { ScriptRuntimeManager } from "../services/scripts/scriptRuntimeManager";
import { configMutationLock } from "../services/configMutationLock";
import { addresslessUnavailableMessage, telnetUnsupportedMessage } from "../utils/protocolGuards";
import { validateServerConfig } from "../utils/validation";

export async function pickServer(
  core: import("../core/nexusCore").NexusCore,
  offerQuickConnect = false
): Promise<ServerConfig | undefined> {
  const servers = core.getSnapshot().servers.filter((server) => !server.isHidden);
  if (servers.length === 0 && !offerQuickConnect) {
    vscode.window.showWarningMessage("No Nexus servers configured");
    return undefined;
  }
  const saved = servers
      .slice()
      .sort((a, b) => naturalCompare(a.name, b.name))
      .map((server) => ({
        label: server.name,
        // P3-2 (Fable) — an addressless placeholder has no endpoint, so show
        // "(no address)" rather than the nonsense "user@:0".
        description: server.addressless === true ? "(no address)" : `${serverAccountPrefixForDisplay(server, server.authProfileId ? core.getAuthProfile(server.authProfileId) : undefined)}${server.host}:${server.port}`,
        server
      }));
  const quick = { label: "$(zap) Quick Connect…", description: "Connect over SSH, Telnet, or Serial", server: undefined };
  const pick = await vscode.window.showQuickPick(
    offerQuickConnect ? [quick, ...saved] : saved,
    { title: "Select Nexus Server" }
  );
  if (pick === quick) await vscode.commands.executeCommand("nexus.server.quickConnect");
  return pick?.server;
}

export function toServerFromArg(
  core: import("../core/nexusCore").NexusCore,
  arg: unknown
): ServerConfig | undefined {
  if (arg instanceof ServerTreeItem) {
    return arg.server;
  }
  if (arg instanceof SessionTreeItem) {
    return core.getServer(arg.session.serverId);
  }
  if (typeof arg === "object" && arg) {
    const withServer = arg as { server?: ServerConfig };
    if (withServer.server?.id) {
      return core.getServer(withServer.server.id) ?? withServer.server;
    }
    const withSession = arg as { session?: { serverId?: string } };
    if (withSession.session?.serverId) {
      return core.getServer(withSession.session.serverId);
    }
  }
  if (typeof arg === "string") {
    return core.getServer(arg);
  }
  return undefined;
}

function addTerminal(serverId: string, terminal: vscode.Terminal, terminalsByServer: ServerTerminalMap): void {
  let terminals = terminalsByServer.get(serverId);
  if (!terminals) {
    terminals = new Set();
    terminalsByServer.set(serverId, terminals);
  }
  terminals.add(terminal);
}

function removeTerminal(serverId: string, terminal: vscode.Terminal, terminalsByServer: ServerTerminalMap): void {
  const terminals = terminalsByServer.get(serverId);
  if (!terminals) {
    return;
  }
  terminals.delete(terminal);
  if (terminals.size === 0) {
    terminalsByServer.delete(serverId);
  }
}

/**
 * Directory-sync (issue #35, §5.2) passive OSC 7 observer. One instance per SSH
 * session, attached via `pty.addOutputObserver` alongside the existing macro
 * observer. Feeds each chunk to a per-session `Osc7Parser`, records a per-session
 * `lastOutputAt` timestamp on every chunk (the coordinator's staleness check
 * needs this — see `CwdSyncDeps.lastOutputAt`), and reports any parsed match to
 * `CwdTracker`.
 *
 * **Late-binding pattern (§5.2/§5.4g):** mirrors the shape of the macro
 * observer's `createObserver(..., undefined, server.id)` +
 * `bindObserverToSession(obs, sessionId)` — the sessionId does not exist yet at
 * the point this observer is attached (`terminalRegistry.register` runs before
 * `pty.open()` fires `onSessionOpened`), so `onOutput` closes over a mutable
 * `sessionId` variable that starts `undefined` and is set once `onSessionOpened`
 * fires. Unlike the macro observer, this one is entirely local to
 * `serverCommands.ts` (never crosses into `macroAutoTrigger.ts`), so a simple
 * closure variable is used instead of an exported `bindObserverToSession` API.
 */
function createOsc7Observer(
  ctx: CommandContext,
  serverId: string
): PtyOutputObserver & { bindSessionId(sessionId: string): void; resetParser(): void } {
  const parser = new Osc7Parser();
  let sessionId: string | undefined;
  return {
    onOutput: (text: string) => {
      if (sessionId) {
        ctx.cwdLastOutputAt?.set(sessionId, Date.now());
      }
      if (!ctx.cwdTracker || !sessionId) {
        return;
      }
      const matches = parser.feed(text);
      if (matches.length === 0) {
        return;
      }
      const now = Date.now();
      for (const match of matches) {
        ctx.cwdTracker.report(sessionId, serverId, match.path, "osc7", match.authority, now);
      }
    },
    pauseIntervalMacros: () => {
      /* no macro state on this observer to pause */
    },
    dispose: () => {
      parser.reset();
    },
    bindSessionId: (id: string) => {
      sessionId = id;
    },
    resetParser: () => {
      parser.reset();
    }
  };
}

function collectGroups(ctx: CommandContext): string[] {
  const snapshot = ctx.core.getSnapshot();
  const groups = new Set<string>();
  for (const group of snapshot.explicitGroups) {
    for (const ancestor of getAncestorPaths(group)) {
      groups.add(ancestor);
    }
  }
  for (const server of snapshot.servers) {
    if (server.group) {
      for (const ancestor of getAncestorPaths(server.group)) {
        groups.add(ancestor);
      }
    }
  }
  for (const profile of snapshot.serialProfiles) {
    if (profile.group) {
      for (const ancestor of getAncestorPaths(profile.group)) {
        groups.add(ancestor);
      }
    }
  }
  for (const profile of snapshot.localShellProfiles) {
    if (profile.group) {
      for (const ancestor of getAncestorPaths(profile.group)) {
        groups.add(ancestor);
      }
    }
  }
  return [...groups].sort((a, b) => naturalComparePath(a, b));
}

const VALID_AUTH_TYPES = new Set<string>(["password", "key", "agent"]);
function isAuthType(value: unknown): value is AuthType {
  return typeof value === "string" && VALID_AUTH_TYPES.has(value);
}

function getDefaultSessionTranscriptsEnabled(): boolean {
  return vscode.workspace.getConfiguration("nexus.logging").get<boolean>("sessionTranscripts", true);
}

function getTranscriptOptions(ctx: CommandContext, profile: ServerConfig): SessionTranscriptOptions {
  return {
    ...(ctx.loggerFactory as { getRotationOptions?: () => LoggerRotationOptions }).getRotationOptions?.(),
    timestampMode: normalizeTranscriptTimestampMode(
      vscode.workspace.getConfiguration("nexus.logging").get<unknown>("sessionTranscriptTimestamps", "local")
    ),
    lineEndingMode: normalizeTranscriptLineEndingMode(
      vscode.workspace.getConfiguration("nexus.logging").get<unknown>("sessionTranscriptLineEndings", "preserve")
    ),
    pathTemplate: vscode.workspace.getConfiguration("nexus.logging").get<string>("sessionLogPathTemplate", ""),
    pathContext: { host: profile.host, port: profile.port, group: profile.group }
  };
}

export function createServerSessionTranscript(ctx: CommandContext, server: ServerConfig) {
  return createSessionTranscript(
    ctx.sessionLogDir,
    server.name,
    server.logSession ?? getDefaultSessionTranscriptsEnabled(),
    getTranscriptOptions(ctx, server)
  );
}

export function createNetworkDeviceTerminal(name: string, pty: vscode.Pseudoterminal): vscode.Terminal {
  const openInEditor = vscode.workspace.getConfiguration("nexus.terminal").get("openLocation") === "editor";
  return vscode.window.createTerminal({
    name,
    pty,
    iconPath: new vscode.ThemeIcon("server"),
    color: new vscode.ThemeColor("terminal.ansiCyan"),
    location: openInEditor ? vscode.TerminalLocation.Editor : vscode.TerminalLocation.Panel
  });
}

function isValidProxyPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

const DEPLOY_DEFAULT_KEY_NAME = "id_ed25519";
const DEPLOY_FALLBACK_KEY_NAME = "id_ed25519_nexus";
const DEPLOY_KEY_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;
const DEPLOY_USE_STANDALONE_KEY_ACTION = "Use standalone key";
const DEPLOY_USE_KEY_PROFILE_ACTION = "Use key auth profile";
const DEPLOY_CREATE_KEY_PROFILE_ACTION = "Create new key auth profile...";
const DEPLOY_REMOVE_STORED_PASSWORD_ACTION = "Remove stored password";
// Spelled exactly as the command's own title in package.json, so the button on
// the refusal and the entry in the menus read as one thing.
const OPEN_WEB_CONSOLE_ACTION = "Open Web Console";

function validateDeployKeyNameInput(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return "Name cannot be empty";
  }
  if (trimmed === "." || trimmed === "..") {
    return "Name cannot be '.' or '..'";
  }
  if (!DEPLOY_KEY_NAME_PATTERN.test(trimmed)) {
    return "Name can only contain letters, numbers, '.', '_' and '-'";
  }
  return null;
}

interface SelectedDeployKey {
  publicKeyPath: string;
  privateKeyPath: string;
}

async function pickPassphraseForGeneratedKey(): Promise<string | undefined> {
  const passChoice = await vscode.window.showQuickPick(
    [
      { label: "No passphrase", description: "Key will not be encrypted", passphrase: "" },
      {
        label: "Set passphrase",
        description: "Encrypt the private key",
        passphrase: undefined as string | undefined
      }
    ],
    { title: "Key Passphrase" }
  );
  if (!passChoice) {
    return undefined;
  }
  if (passChoice.passphrase !== undefined) {
    return passChoice.passphrase;
  }
  const passphrase = await vscode.window.showInputBox({
    title: "Enter Passphrase",
    password: true,
    prompt: "Enter passphrase for the new key"
  });
  if (passphrase === undefined) {
    return undefined;
  }
  const confirm = await vscode.window.showInputBox({
    title: "Confirm Passphrase",
    password: true,
    prompt: "Re-enter passphrase to confirm"
  });
  if (confirm === undefined || confirm !== passphrase) {
    void vscode.window.showErrorMessage("Passphrases do not match.");
    return undefined;
  }
  return passphrase;
}

async function pickDeployKeyName(sshDir: string, stillSupported: () => boolean): Promise<string | undefined> {
  let keyName = DEPLOY_DEFAULT_KEY_NAME;
  try {
    await readFile(path.join(sshDir, `${DEPLOY_DEFAULT_KEY_NAME}.pub`));
    if (!stillSupported()) return undefined;
    const custom = await vscode.window.showInputBox({
      title: "Key Name",
      prompt: `${DEPLOY_DEFAULT_KEY_NAME} already exists. Enter a name for the new key`,
      value: DEPLOY_FALLBACK_KEY_NAME,
      validateInput: validateDeployKeyNameInput
    });
    if (!custom) {
      return undefined;
    }
    keyName = custom.trim();
  } catch {
    // Default name available
  }
  return keyName;
}

async function pickKeyForDeployment(sshDir: string, stillSupported: () => boolean): Promise<SelectedDeployKey | undefined> {
  const keyPairs = await findLocalKeyPairs(sshDir);
  if (!stillSupported()) return undefined;

  type KeyPickItem = vscode.QuickPickItem & { keyPair?: KeyPairInfo; generate?: boolean };
  const items: KeyPickItem[] = keyPairs.map((keyPair) => ({
    label: keyPair.name,
    description: keyPair.publicKeyPath,
    keyPair
  }));
  items.push({ label: "$(add) Generate new ed25519 key", generate: true });

  const pick = await vscode.window.showQuickPick(items, {
    title: "Deploy SSH Key",
    placeHolder: "Select an existing key or generate a new one"
  });
  if (!pick || !stillSupported()) {
    return undefined;
  }
  if (!pick.generate) {
    if (!pick.keyPair) {
      return undefined;
    }
    return {
      publicKeyPath: pick.keyPair.publicKeyPath,
      privateKeyPath: pick.keyPair.privateKeyPath
    };
  }

  const keyName = await pickDeployKeyName(sshDir, stillSupported);
  if (!keyName || !stillSupported()) {
    return undefined;
  }
  const passphrase = await pickPassphraseForGeneratedKey();
  if (passphrase === undefined || !stillSupported()) {
    return undefined;
  }

  const generated = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "Generating SSH key..." },
    async () => stillSupported() ? generateKeyPair({ sshDir, name: keyName, passphrase }) : undefined
  );
  if (!generated) return undefined;
  return { publicKeyPath: generated.publicKeyPath, privateKeyPath: generated.privateKeyPath };
}

/**
 * The username a connection to `server` will actually use — the deploy-key flow
 * needs it to name the account the public key is installed for, and to stamp
 * the converted/linked record.
 *
 * REVIEW FINDING (P2) — resolved through the shared ownership rule, so a
 * profile that supplies no usable username leaves the server's own standing.
 * `profile.username ?? server.username` used to hand back a whitespace-only
 * username, which `buildStandaloneKeyServer` then wrote onto the record as its
 * own — a `username` that `validateServerConfig` rejects, i.e. a server that
 * disappears at the next load.
 */
function resolveEffectiveUsername(core: import("../core/nexusCore").NexusCore, server: ServerConfig): string {
  if (!server.authProfileId) {
    return server.username;
  }
  return effectiveServerUsername(server, core.getAuthProfile(server.authProfileId));
}

/**
 * #84 P2 (Codex) — do two records name the SAME connection target — the box a
 * key deploy physically lands on? The SSH key is deployed to the CAPTURED
 * server's endpoint, so the conversion to key auth is only valid if the live
 * record still points at that endpoint. If the target moved while the deploy or
 * the conversion prompt was open (a concurrent host/port/proxy edit, or a
 * replace-import reusing the id), converting would switch a DIFFERENT box — one
 * that never received the key — to key auth, so the caller aborts instead.
 *
 * Connection IDENTITY = the fields that decide which host `sshFactory.connect`
 * reaches and authenticates against: `host`, `port`, the `proxy`/jump config,
 * and `username` (the account the key was authorized for). NOT `authType`
 * (that is what the conversion changes), name, group, or other display fields.
 */
function sameConnectionIdentity(a: ServerConfig, b: ServerConfig): boolean {
  return (
    a.host === b.host &&
    a.port === b.port &&
    a.username === b.username &&
    proxyConfigsEqual(a.proxy, b.proxy)
  );
}

/**
 * #84 P2 (Codex) — is the LIVE record still the same connection target the key
 * was deployed to? Combines the structural identity (`sameConnectionIdentity`)
 * with the RESOLVED effective username (P2-2): a profile-linked server's stored
 * `username` is blank/unchanged even when its profile's username — the account
 * the key was authorized for — changed under the open prompt, so the stored
 * comparison alone accepts a moved account. `deployedEffectiveUsername` is the
 * account resolved BEFORE the deploy (what `sshFactory.connect` authenticated
 * as); it must still equal the live record's re-resolved effective username, or
 * the key went to a different account and the conversion must abort. A removed
 * record (undefined) is never the same target.
 */
function isSameKeyDeployTarget(
  core: import("../core/nexusCore").NexusCore,
  live: ServerConfig,
  captured: ServerConfig,
  deployedEffectiveUsername: string
): boolean {
  return (
    keyDeploymentUnavailableReason(live, live.authProfileId ? core.getAuthProfile(live.authProfileId) : undefined) === undefined &&
    sameConnectionIdentity(live, captured) &&
    resolveEffectiveUsername(core, live) === deployedEffectiveUsername
  );
}

function buildStandaloneKeyServer(server: ServerConfig, username: string, privateKeyPath: string): ServerConfig {
  return {
    ...server,
    username,
    authProfileId: undefined,
    authType: "key",
    keyPath: privateKeyPath
  };
}

function buildProfileLinkedKeyServer(
  server: ServerConfig,
  username: string,
  privateKeyPath: string,
  authProfileId: string
): ServerConfig {
  return {
    ...server,
    username,
    authProfileId,
    authType: "key",
    keyPath: privateKeyPath
  };
}

async function maybeRemoveStoredPasswordAfterKeyConversion(ctx: CommandContext, originalServer: ServerConfig): Promise<void> {
  if (!ctx.secretVault || originalServer.authType !== "password") {
    return;
  }
  const existingPassword = await ctx.secretVault.get(passwordSecretKey(originalServer.id));
  if (!existingPassword) {
    return;
  }
  const response = await vscode.window.showInformationMessage(
    "Server switched to key authentication.",
    DEPLOY_REMOVE_STORED_PASSWORD_ACTION
  );
  if (response === DEPLOY_REMOVE_STORED_PASSWORD_ACTION) {
    await ctx.secretVault.delete(passwordSecretKey(originalServer.id));
  }
}

async function pickDeployConversionMode(
  serverName: string,
  alreadyDeployed: boolean
): Promise<"standalone" | "profile" | undefined> {
  const response = await vscode.window.showInformationMessage(
    alreadyDeployed
      ? `Public key is already deployed on ${serverName}. Choose how to use it for future connections.`
      : `SSH key deployed to ${serverName} successfully. Choose how to use it for future connections.`,
    DEPLOY_USE_STANDALONE_KEY_ACTION,
    DEPLOY_USE_KEY_PROFILE_ACTION
  );
  if (response === DEPLOY_USE_STANDALONE_KEY_ACTION) {
    return "standalone";
  }
  if (response === DEPLOY_USE_KEY_PROFILE_ACTION) {
    return "profile";
  }
  return undefined;
}

/**
 * The existing key profiles that are interchangeable with the one this flow
 * would otherwise create — i.e. that supply the same account and the same key
 * file as `{ username, authType: "key", keyPath: privateKeyPath }` would.
 *
 * REVIEW FINDING (P3) — every candidate field is read through THE ONE RULE
 * (`authProfileOwnedCredentials`, models/config.ts), the same rule
 * `resolveEffectiveUsername` above uses to derive `username`. A raw
 * `profile.username === username` compared a trimmed value against an untrimmed
 * one, so an imported profile with a padded username (`"deploy-user "` — reachable
 * because `validateAuthProfile` only checks length) was not offered even though
 * it is the very profile the user already has for this account and this key: the
 * flow then prompted them to create a duplicate that behaves identically, because
 * the connect path trims too.
 *
 * WHAT DOES NOT CHANGE — a profile that supplies NO usable username still
 * matches nothing. `resolveEffectiveUsername`'s `?? server.username` fallback is
 * NOT part of the rule and has no counterpart here: there it answers "what
 * account does this already-chosen pairing connect as", and the server is the
 * other half of that pairing. Here the question is "which profile supplies the
 * account I need", and a profile that owns no username supplies none — so
 * `undefined !== username` for every possible target, which is right. Adopting
 * the fallback instead (`owned.username ?? username`) would make a blank-username
 * profile match EVERY account, offering the user a known-broken record as the
 * reusable profile for a key they just deployed.
 *
 * `authType` and `keyPath` read off the same rule for consistency, which is
 * behaviour-preserving: `authType` is always owned, and
 * `normalizeKeyPathForComparison` already trimmed what the old comparison passed
 * it.
 */
function findMatchingKeyAuthProfiles(
  core: import("../core/nexusCore").NexusCore,
  username: string,
  privateKeyPath: string
): AuthProfile[] {
  return core.getSnapshot().authProfiles.filter((profile) => keyAuthProfileMatches(profile, username, privateKeyPath));
}

function keyAuthProfileMatches(profile: AuthProfile | undefined, username: string, privateKeyPath: string): boolean {
  const normalizedKeyPath = normalizeKeyPathForComparison(privateKeyPath);
  const owned = authProfileOwnedCredentials(profile);
  return owned.authType === "key" && owned.username === username && owned.keyPath !== undefined &&
    normalizeKeyPathForComparison(owned.keyPath) === normalizedKeyPath;
}

function getDefaultKeyAuthProfileName(username: string, privateKeyPath: string): string {
  return `${username} — ${formatKeyPathDisplayName(privateKeyPath)}`;
}

async function promptForKeyAuthProfileName(username: string, privateKeyPath: string): Promise<string | undefined> {
  const name = await vscode.window.showInputBox({
    title: "Key Auth Profile Name",
    prompt: "Enter a name for the new key auth profile",
    value: getDefaultKeyAuthProfileName(username, privateKeyPath),
    validateInput: (value) => value.trim() ? null : "Name cannot be empty"
  });
  return name?.trim() || undefined;
}

async function createKeyAuthProfile(
  ctx: CommandContext,
  username: string,
  privateKeyPath: string,
  stillSupported: () => boolean
): Promise<AuthProfile | undefined> {
  const name = await promptForKeyAuthProfileName(username, privateKeyPath);
  if (!name || !stillSupported()) {
    return undefined;
  }
  const profile: AuthProfile = {
    id: randomUUID(),
    name,
    username,
    authType: "key",
    keyPath: privateKeyPath
  };
  return configMutationLock.runExclusive(async () => {
    if (!stillSupported()) return undefined;
    await ctx.core.addOrUpdateAuthProfile(profile);
    return profile;
  });
}

async function pickOrCreateKeyAuthProfile(
  ctx: CommandContext,
  username: string,
  privateKeyPath: string,
  stillSupported: () => boolean
): Promise<AuthProfile | undefined> {
  const matches = findMatchingKeyAuthProfiles(ctx.core, username, privateKeyPath);
  if (matches.length === 0) {
    return createKeyAuthProfile(ctx, username, privateKeyPath, stillSupported);
  }

  type ProfilePickItem = vscode.QuickPickItem & { profile?: AuthProfile; createNew?: boolean };
  const pick = await vscode.window.showQuickPick<ProfilePickItem>(
    [
      ...matches.map((profile) => ({
        label: formatAuthProfileLabel(profile),
        description: "Reuse existing key auth profile",
        profile
      })),
      {
        label: DEPLOY_CREATE_KEY_PROFILE_ACTION,
        description: "Create a new reusable key auth profile for this key",
        createNew: true
      }
    ],
    {
      title: "Select Key Auth Profile",
      placeHolder: "Choose an existing matching key auth profile or create a new one"
    }
  );
  if (!pick || !stillSupported()) {
    return undefined;
  }
  if (pick.createNew) {
    return createKeyAuthProfile(ctx, username, privateKeyPath, stillSupported);
  }
  return pick.profile;
}

export function formValuesToProxy(values: FormValues): ProxyConfig | undefined {
  const proxyType = typeof values.proxyType === "string" ? values.proxyType : "none";
  if (proxyType === "none") return undefined;

  if (proxyType === "ssh") {
    const jumpHostId = typeof values.proxyJumpHostId === "string" ? values.proxyJumpHostId : "";
    if (!jumpHostId) return undefined;
    return { type: "ssh", jumpHostId };
  }

  if (proxyType === "socks5") {
    const host = typeof values.proxySocks5Host === "string" ? values.proxySocks5Host.trim() : "";
    const port = typeof values.proxySocks5Port === "number" ? values.proxySocks5Port : 1080;
    if (!host || !isValidProxyPort(port)) return undefined;
    const username = typeof values.proxySocks5Username === "string" && values.proxySocks5Username.trim()
      ? values.proxySocks5Username.trim()
      : undefined;
    return { type: "socks5", host, port, username };
  }

  if (proxyType === "http") {
    const host = typeof values.proxyHttpHost === "string" ? values.proxyHttpHost.trim() : "";
    const port = typeof values.proxyHttpPort === "number" ? values.proxyHttpPort : 3128;
    if (!host || !isValidProxyPort(port)) return undefined;
    const username = typeof values.proxyHttpUsername === "string" && values.proxyHttpUsername.trim()
      ? values.proxyHttpUsername.trim()
      : undefined;
    return { type: "http", host, port, username };
  }

  return undefined;
}

export async function syncProxyPasswordSecret(ctx: CommandContext, serverId: string, values: FormValues): Promise<void> {
  if (!ctx.secretVault) {
    return;
  }
  // The password belongs to the proxy ENDPOINT the form describes, so it is stored
  // under that endpoint's key (see proxyPasswordKeys.ts). The endpoint the server
  // used before is not touched here: its key is removed after persistence by the
  // pool-invalidation hook, and until then it is simply never read for this endpoint.
  const secretKey = currentProxyPasswordSecretKey({ id: serverId, proxy: formValuesToProxy(values) });
  if (secretKey === undefined) {
    return;
  }
  const proxyType = typeof values.proxyType === "string" ? values.proxyType : "none";

  if (proxyType === "socks5") {
    const username = typeof values.proxySocks5Username === "string" ? values.proxySocks5Username.trim() : "";
    if (!username) {
      await ctx.secretVault.delete(secretKey);
      return;
    }
    const password = typeof values.proxySocks5Password === "string" ? values.proxySocks5Password : "";
    if (password.length > 0) {
      await ctx.secretVault.store(secretKey, password);
    }
    return;
  }

  if (proxyType === "http") {
    const username = typeof values.proxyHttpUsername === "string" ? values.proxyHttpUsername.trim() : "";
    if (!username) {
      await ctx.secretVault.delete(secretKey);
      return;
    }
    const password = typeof values.proxyHttpPassword === "string" ? values.proxyHttpPassword : "";
    if (password.length > 0) {
      await ctx.secretVault.store(secretKey, password);
    }
    return;
  }
}

// ADDRESSLESS (Codex P2-a) — the sentinel port an addressless placeholder carries
// (mirrors `ADDRESSLESS_PORT` in the sync engine, which mints these records). A
// placeholder has no console endpoint, so the port is a placeholder too; kept in
// sync-engine and form-save so an edited placeholder round-trips to the same shape.
const ADDRESSLESS_PORT = 0;

type InventoryProxyRouteMarker = {
  proxyOwnership?: InventoryProxyOwnership;
  proxyOptOut?: true;
  templated?: ServerOrigin["templated"];
};

function applyInventoryProxyRouteChoice<T extends InventoryProxyRouteMarker>(
  marker: T | undefined,
  choice: unknown,
  removedConcreteRoute: boolean
): T | undefined {
  if (!marker || (choice !== "automatic" && choice !== "direct")) {
    return marker;
  }
  if (choice === "direct" || removedConcreteRoute) {
    const updated = { ...marker };
    delete updated.proxyOwnership;
    if (updated.templated !== undefined) {
      const templated = { ...updated.templated };
      delete templated.proxy;
      updated.templated = Object.keys(templated).length > 0 ? templated : undefined;
    }
    if (choice === "direct") {
      updated.proxyOptOut = true;
    } else {
      delete updated.proxyOptOut;
    }
    return updated;
  }
  if (marker.proxyOptOut === true) {
    const updated = { ...marker };
    delete updated.proxyOptOut;
    return updated;
  }
  return marker;
}

function keepManualHighlightSelection(server: ServerConfig): void {
  // Clearing a template-applied value to the global default keeps its stamp
  // as an opt-out. An explicit profile or None releases template ownership.
  if (server.highlightProfileId === undefined) return;
  if (server.origin?.templated?.highlightProfileId !== undefined) {
    server.origin = clearTemplatedStamps(server.origin, ["highlightProfileId"]);
  }
  if (server.formerlySynced?.templated?.highlightProfileId !== undefined) {
    server.formerlySynced = clearDetachedTemplatedStamps(server.formerlySynced, ["highlightProfileId"]);
  }
}

export function formValuesToServer(
  values: FormValues,
  existingId?: string,
  preserveIsHidden = false,
  existingAddressless = false,
  existingHighlightProfileId?: HighlightProfileSelection
): ServerConfig | undefined {
  const name = typeof values.name === "string" ? values.name.trim() : "";
  const host = typeof values.host === "string" ? values.host.trim() : "";
  const username = typeof values.username === "string" ? values.username.trim() : "";
  const normalizedGroup = normalizeOptionalFolderPath(values.group);
  // TELNET (Phase 0) — only `"telnet"` is stored. `"ssh"` is the default the
  // absent field already means, and writing it explicitly would put a member on
  // every server record no build before this one understands (the same rule
  // `bmcWebProtocol` follows below). Anything else the submission carries is not
  // a transport we implement, so it reads as the default.
  const isTelnet = values.protocol === "telnet";
  // ADDRESSLESS (Codex P2-a) — editing a synced placeholder that has no console
  // address. The Edit form leaves Host empty for it, and a normal record needs a
  // host, so without this the save would abort (`return undefined`) and the user
  // could never reach the OOB fields (IPMI auth profile, BMC protocol) the
  // placeholder exists to hold. Preserve the addressless shape (empty host,
  // sentinel port) instead — but ONLY when the user left Host empty. Typing a
  // real host means "give this device an address": fall through to the normal
  // addressed record and let the flag clear (the next sync's ownership decides).
  const keepAddressless = existingAddressless && !host;
  // A telnet server has no protocol-level login, so the form DISABLES the
  // username control for one — a disabled control submits nothing, and the
  // save must not reject the record over a field it never asked for. An
  // addressless placeholder likewise never offered a Host (and may carry an
  // empty username), so its emptiness is not a rejection either.
  if (!name || (!keepAddressless && (!host || (!username && !isTelnet)))) {
    return undefined;
  }
  if (normalizedGroup === null) {
    return undefined;
  }
  return {
    id: existingId ?? randomUUID(),
    name,
    host,
    port: keepAddressless ? ADDRESSLESS_PORT : typeof values.port === "number" ? values.port : 22,
    // Preserved only while the record stays addressless; typing a host clears it
    // (absent ≡ addressed), so a placeholder upgraded in the form saves as normal.
    ...(keepAddressless ? { addressless: true } : {}),
    protocol: isTelnet ? "telnet" : undefined,
    username,
    authType: isAuthType(values.authType) ? values.authType : "password",
    keyPath: typeof values.keyPath === "string" && values.keyPath ? values.keyPath : undefined,
    // Trimmed and blank-canonicalized like every other optional text field: an
    // all-whitespace value would otherwise read as "set" here and as "not set"
    // in `resolveProfileTokens`, which trims before it decides.
    ipmiHost: typeof values.ipmiHost === "string" && values.ipmiHost.trim() ? values.ipmiHost.trim() : undefined,
    // ALTERNATE HOST (issue #48) — trimmed and blank-canonicalized like every
    // other optional text field: an all-whitespace value would otherwise read as
    // "set" here and as "not set" in the connect-fallback, which trims first.
    altHost: typeof values.altHost === "string" && values.altHost.trim() ? values.altHost.trim() : undefined,
    group: normalizedGroup,
    isHidden: preserveIsHidden,
    logSession: typeof values.logSession === "boolean" ? values.logSession : getDefaultSessionTranscriptsEnabled(),
    highlightProfileId: parseHighlightProfileFormValue(values.highlightProfileId, existingHighlightProfileId),
    multiplexing: typeof values.multiplexing === "boolean" ? values.multiplexing : undefined,
    legacyAlgorithms: typeof values.legacyAlgorithms === "boolean" ? values.legacyAlgorithms : undefined,
    openFileExplorerOnFirstConnect: values.openFileExplorerOnFirstConnect === true ? true : undefined,
    proxy: formValuesToProxy(values),
    authProfileId: typeof values.authProfileId === "string" && values.authProfileId
      ? values.authProfileId : undefined,
    // The BMC's own credentials, on the same terms as `authProfileId` above: a
    // blank select is no link at all, never an empty-string id.
    ipmiAuthProfileId: typeof values.ipmiAuthProfileId === "string" && values.ipmiAuthProfileId
      ? values.ipmiAuthProfileId : undefined,
    // JUMP-HOST IPMI ROUTING (issue #48 PR-C) — an id into the server list, on
    // the same terms as `ipmiAuthProfileId`/`authProfileId` above: a blank
    // "(None)" select is no gateway at all, never an empty-string id.
    ipmiGatewayServerId: typeof values.ipmiGatewayServerId === "string" && values.ipmiGatewayServerId
      ? values.ipmiGatewayServerId : undefined,
    // Only `"http"` is stored — `"https"` is the default the absent field
    // already means, and writing it explicitly would put a member on every
    // server record no build before this one understands (the same rule
    // `runIn` follows in the macro editor).
    bmcWebProtocol: values.bmcWebProtocol === "http" ? "http" : undefined
  };
}

/**
 * REVIEW FINDING (P2) — the linked-profile half of a server edit's save.
 *
 * WHY IT EXISTS: a field the profile supplies is rendered read-only holding the
 * profile's mirrored value, and a read-only control still SUBMITS. Writing that
 * echo through would overwrite the server's own stored credential with the
 * profile's, so unlinking later would leave the server on credentials it never
 * had. This puts the stored value back underneath the link.
 *
 * WHY IT IS SCOPED — and REVIEW FINDING (P1), the scoping rule itself: a
 * submitted credential is kept only where the form OFFERED that field, i.e.
 * rendered it visible AND unlocked (`formOfferedServerCredentials`,
 * models/config.ts, which states the invariant in full and why ownership alone
 * cannot express it). Everything else is put back from the stored record.
 *
 * The two directions this replaces, each of which was a separate defect:
 *
 *   * restoring all three whenever a link existed silently discarded exactly
 *     the edits the form had — correctly — permitted: the username under a
 *     profile whose own username is blank, and the key path under a `key`
 *     profile that carries none. The user saw the field unlock, typed into it,
 *     saved, and got the old value back with nothing said.
 *   * restoring only the OWNED keys then erased the key path of a `key` server
 *     linked to a `password`/`agent` profile. That profile owns `authType`, so
 *     the form renders its type, which hides the Private Key File control,
 *     which drops it from the submission — and this declined to restore a field
 *     the profile does not own. A rename was enough to destroy the file.
 *
 * `existing`, not the live record, is the source of a restored field: it is
 * what the form was rendered from, which keeps a credential the user never saw
 * behaving like every other field of this submission under the last-writer-wins
 * rule the edit path documents at its `liveRecord` capture.
 *
 * An id resolving to NOTHING (profile deleted while the form sat open) owns
 * nothing, so every field is treated as offered — the same conclusion the
 * connect path and the form's own render-time seed reach for that id, since
 * with no profile to mirror from the form opened those fields unlocked and
 * prefilled from the record. The edit path rejects such a submission outright
 * (`serverAuthProfileRejection`) rather than relying on that agreement.
 */
/**
 * TELNET (Phase 0, MAJOR-4) — carry a server's SSH configuration through a save
 * that switched it to Telnet.
 *
 * WHY IT IS NEEDED. A field hidden by `visibleWhen` is DISABLED by the webview,
 * a disabled control submits nothing, and `formValuesToServer` maps a missing
 * key to `undefined`. So the very act of choosing Telnet erased `username`,
 * `keyPath`, `altHost`, `authProfileId`, `proxy`, `multiplexing`,
 * `legacyAlgorithms` and `openFileExplorerOnFirstConnect`, and reset `authType`
 * to `password` — the profile was destroyed by the flip, and a user who
 * flipped back rebuilt it from memory.
 *
 * `preserveLinkedServerCredentials` cannot cover this: it returns `next`
 * untouched when `!next.authProfileId`, and the auth-profile select is itself
 * one of the hidden controls, so the flip disarms it in the same submission.
 *
 * THE MODEL: a telnet server keeps its SSH config DORMANT, exactly like the
 * vault entry that survives beside it (which is also why the edit path skips the
 * proxy-password sync on a telnet save — see its call site). Nothing reads these
 * fields while `protocol` is `"telnet"`; they exist so flipping back is
 * lossless.
 *
 * SOURCED FROM THE LIVE RECORD (P2-B), never from the form-open snapshot — see
 * the call site. These fields were never offered by this submission, so the
 * record should keep what it holds NOW; restoring a form-open copy resurrected
 * an auth-profile link that had been deleted while the form sat open.
 *
 * SCOPED TO THE FLIP, deliberately. It fires ONLY when the submission is telnet,
 * i.e. only when the form could not have offered the fields. An SSH save is
 * untouched, so clearing a key file, an alternate host or a proxy still works —
 * a blanket "always merge from existing" would make those fields unclearable
 * forever, which is the opposite failure.
 */
export function preserveDormantSshConfig(existing: ServerConfig | undefined, next: ServerConfig): ServerConfig {
  if (!existing || resolveServerProtocol(next) !== "telnet") {
    return next;
  }
  return {
    ...next,
    // `username` is the one that must be carried even when blank-vs-absent
    // looks identical: the submission has no username at all for a telnet save,
    // and `formValuesToServer` produced `""`.
    username: existing.username,
    authType: existing.authType,
    keyPath: existing.keyPath,
    altHost: existing.altHost,
    authProfileId: existing.authProfileId,
    proxy: existing.proxy ? { ...existing.proxy } : undefined,
    multiplexing: existing.multiplexing,
    legacyAlgorithms: existing.legacyAlgorithms,
    openFileExplorerOnFirstConnect: existing.openFileExplorerOnFirstConnect
  };
}

export function preserveLinkedServerCredentials(
  existing: ServerConfig | undefined,
  next: ServerConfig,
  profile: AuthProfile | undefined
): ServerConfig {
  if (!existing && next.authProfileId && isExternalAuthProfile(profile)) {
    return { ...next, authType: "password", keyPath: undefined };
  }
  if (!existing || !next.authProfileId) {
    return next;
  }
  const offered = formOfferedServerCredentials(next, profile);
  return {
    ...next,
    ...(offered.username ? {} : { username: existing.username }),
    ...(offered.authType ? {} : { authType: existing.authType }),
    ...(offered.keyPath ? {} : { keyPath: existing.keyPath })
  };
}

/**
 * REVIEW FINDING (P1) — what a server edit form committed to when it rendered
 * (or last mirrored) the credentials of the profile it is linked to. Compared
 * against LIVE core state at Save by `serverAuthProfileRejection`.
 */
export interface RenderedAuthProfile {
  /** The id whose credentials the form is currently showing. */
  id: string;
  /** `authProfileOwnershipSignature` of the profile it showed them from. */
  signature: string;
}

const MISSING_AUTH_PROFILE_MESSAGE =
  "The selected auth profile no longer exists. Choose another, or clear the Auth Profile field.";

/**
 * REVIEW FINDING (P2) — the IPMI-link twin of `MISSING_AUTH_PROFILE_MESSAGE`,
 * refused the same way (a thrown Save-failed with the panel left open). Worded
 * in the same family and punctuation: name what vanished, then the one action
 * that clears it. See `MISSING_IPMI_AUTH_PROFILE_MESSAGE`'s guard below for why
 * the IPMI link needs only an existence check where the SSH link needs the full
 * `serverAuthProfileRejection` signature.
 */
export const MISSING_IPMI_AUTH_PROFILE_MESSAGE =
  "The selected IPMI auth profile no longer exists. Choose another, or clear the IPMI Auth Profile field.";

function changedAuthProfileMessage(profile: AuthProfile): string {
  return `The auth profile "${profile.name}" changed which credentials it supplies while this form was open, so the fields on screen are no longer the ones a save would keep. Re-select it in the Auth Profile list (or reopen this server) to pick up its current credentials, then save again.`;
}

/**
 * REVIEW FINDING (P1) — "may this server be saved carrying this auth profile?",
 * the server form's equivalent of `inventoryAuthProfileRejection`
 * (commands/inventoryCommands.ts), which the inventory source form has had
 * since this feature landed while the server form went without.
 *
 * WHY IT IS NEEDED. A form can sit open indefinitely, and auth profile
 * add/edit/delete are ordinary commands. Two things go wrong without this:
 *
 *   * the profile is DELETED. `NexusCore.removeAuthProfile` already strips the
 *     link off every referencing server, but the open form still holds the id
 *     and the deleted profile's mirrored username and key path in fields that
 *     have since unlocked. Saving resurrected the dangling id and adopted those
 *     mirrored credentials as the server's own.
 *   * the profile's OWNERSHIP SHAPE changed (`authProfileOwnershipSignature`,
 *     models/config.ts, which lists exactly what counts and why a changed
 *     VALUE does not). `preserveLinkedServerCredentials` reads the LIVE profile
 *     to decide which submitted fields are user input, so a shape that moved
 *     under it makes that decision about a form nobody rendered: a key path the
 *     user typed is discarded, or the profile's own mirrored path is written
 *     onto the server as its own — silently, either way.
 *
 * REJECT rather than repair. The values needed to re-render correctly live in
 * the webview's own transition machinery (`profileDisplacedValues`,
 * ui/formHtml.ts), which restores what a profile displaced before applying the
 * next one; pushing a bare `fillFields` from here would apply the new shape
 * WITHOUT that release, leaving a field the profile no longer fills unlocked
 * and still holding the profile's value — the precise state this exists to
 * prevent. The message therefore names the one action that runs the real
 * transition: re-select the profile.
 *
 * Call it with a `live` re-resolved inside `configMutationLock`. Auth profile
 * writes take that same lock (ui/authProfileEditorPanel.ts), so a check made
 * while holding it stays true through the write it is guarding.
 */
export function serverAuthProfileRejection(
  submittedId: string | undefined,
  rendered: RenderedAuthProfile | undefined,
  live: AuthProfile | undefined
): string | undefined {
  if (submittedId === undefined) {
    // No link: every credential on screen was the user's own, unlocked, and
    // `preserveLinkedServerCredentials` keeps all of it. Nothing to compare.
    return undefined;
  }
  if (live === undefined) {
    return MISSING_AUTH_PROFILE_MESSAGE;
  }
  if (rendered === undefined || rendered.id !== submittedId) {
    // The submission names a profile this form never showed credentials for —
    // a Save clicked between choosing one and its mirror answering. The fields
    // still hold the previous state, so the save would be decided against a
    // profile nobody has seen.
    return changedAuthProfileMessage(live);
  }
  if (rendered.signature !== authProfileOwnershipSignature(live)) {
    return changedAuthProfileMessage(live);
  }
  return undefined;
}

/**
 * The Auth Profile select's mirror payload for the SSH server form and the
 * unified profile form (`onAutofill`), the counterpart of the inventory source
 * form's `authProfileUsernameMirror`. Sends exactly the keys the profile owns
 * (`authProfileOwnedCredentials`), so the webview's own ownership record —
 * rebuilt from this payload — matches the render-time seed
 * (`authProfileFilledKeys`, ui/formDefinitions.ts) and matches what
 * `preserveLinkedServerCredentials` will keep at Save.
 *
 * `undefined` (not `{}`) for an id that resolves to no profile: that is
 * WebviewFormPanel's "no answer", which suppresses the fillFields round trip
 * entirely — touching the form when the profile is gone would be guessing.
 */
export function authProfileCredentialMirror(profile: AuthProfile | undefined): Record<string, string> | undefined {
  if (!profile) {
    return undefined;
  }
  if (isExternalAuthProfile(profile)) return { __externalAuthProfile: profile.name };
  const owned = authProfileOwnedCredentials(profile);
  const values: Record<string, string> = {};
  if (owned.username !== undefined) {
    values.username = owned.username;
  }
  if (owned.authType !== undefined) {
    values.authType = owned.authType;
  }
  if (owned.keyPath !== undefined) {
    values.keyPath = owned.keyPath;
  }
  return values;
}

export { browseForKey, collectGroups };

async function browseForKey(): Promise<string | undefined> {
  const uris = await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectMany: false,
    title: "Select SSH Private Key",
    defaultUri: vscode.Uri.file(os.homedir() + "/.ssh/"),
    openLabel: "Select Key",
    filters: { "All Files": ["*"] }
  });
  return uris?.[0]?.fsPath;
}

async function stopAutoStopTunnels(ctx: CommandContext, serverId: string): Promise<void> {
  const snapshot = ctx.core.getSnapshot();
  const tunnelsToStop = snapshot.activeTunnels.filter((t) => {
    if (t.serverId !== serverId) {
      return false;
    }
    const profile = ctx.core.getTunnel(t.profileId);
    return profile?.autoStop !== false; // undefined or true → stop
  });
  await Promise.all(tunnelsToStop.map((t) => ctx.tunnelManager.stop(t.id)));
}

function hasActiveTunnelsForServer(ctx: CommandContext, serverId: string): boolean {
  return ctx.core.getSnapshot().activeTunnels.some((tunnel) => tunnel.serverId === serverId);
}

export interface ConnectServerOptions {
  allowAutoFileExplorer?: boolean;
  noPickerFallback?: boolean;
  offerQuickConnect?: boolean;
  /**
   * REVIEW FINDING (P2) — the session this call created never came up: its
   * initial SSH connect failed (`SshPtyCallbacks.onConnectFailed`,
   * services/ssh/sshPty.ts). `connectServer` itself RESOLVES in that case —
   * it resolves once the terminal exists, and the connect runs inside the pty
   * afterwards — so a caller that waits for the session to register needs this
   * to know the wait is over. It fires after `connectServer`'s own promise has
   * settled, hence a callback rather than a return value or a rejection.
   *
   * The SSH layer has already reported the CAUSE to the user by the time this
   * fires; a handler should say only what it adds (what did not happen next).
   */
  onConnectFailed?: (message: string) => void;
  /** Command a cancelled-start Retry re-runs; defaults to plain Connect. Wrappers (run-script, run-macro) set their own so Retry repeats the original action. */
  retryCommand?: string | null;
}

/**
 * A connect is cancelled only when its server record is gone or differs in
 * content from the one the connect began with. This is checked once, at the top
 * of the progress callback, before the terminal and PTY exist; after that the
 * PTY runs on its own start-time snapshot (an edit applies at the next connect),
 * so the check does not cover a password prompt or the handshake. An equal-content replacement (an
 * unchanged editor Save, a Refresh after another window wrote globalState) is
 * not a change, so object identity is the wrong test — the same reasoning the
 * Serial and Local Shell start fences use.
 */
function connectDescriptorInputs(ctx: CommandContext): ConnectDescriptorInputs {
  return {
    multiplexingDefault: ctx.sshPool.multiplexingDefault,
    authProfileLookup: (id) => ctx.core.getAuthProfile(id),
    serverLookup: (id) => ctx.core.getServer(id)
  };
}

/**
 * The fence of a pending connect: the effective connection descriptor captured
 * when it began, plus a sticky watcher (see startFenceWatcher.ts) that latches if
 * any mutation, even one later reverted (A -> B -> A), moved the live descriptor
 * away from it. Comparing only the final state would miss the intermediate value;
 * comparing raw pool invalidations would cancel on changes the connect never
 * reads, so the fence recomputes its own descriptor per mutation.
 */
function watchConnectStart(ctx: CommandContext, server: ServerConfig): StartFence {
  return watchStartFence(ctx.core, connectDescriptor(server, connectDescriptorInputs(ctx)), () => {
    const current = ctx.core.getServer(server.id);
    return current ? connectDescriptor(current, connectDescriptorInputs(ctx)) : "<removed>";
  });
}

/**
 * The fence of one terminal connect ATTEMPT (SshPty captures it before it acquires
 * a connection). The PTY connects with its constructor-captured `server`, so the
 * watched descriptor is that server's, with the live auth profile and jump
 * lookups the connection applies at handshake time.
 */
function watchTerminalAttempt(ctx: CommandContext, server: ServerConfig): StartFence {
  return watchStartFence(ctx.core, connectDescriptor(server, connectDescriptorInputs(ctx)), () =>
    connectDescriptor(server, connectDescriptorInputs(ctx))
  );
}

/**
 * Whether the connect is still current: the fence never latched, the record
 * still exists, and its effective descriptor still equals the captured one,
 * using the same inputs the runtime uses, so only a value the connect actually
 * uses can cancel it. Checked once, at the top of the progress callback.
 */
function isServerUnchangedSince(ctx: CommandContext, atStart: ServerConfig, fence: StartFence): boolean {
  const current = ctx.core.getServer(atStart.id);
  return (
    !fence.isDirty() &&
    current !== undefined &&
    connectDescriptor(current, connectDescriptorInputs(ctx)) === fence.descriptor
  );
}

/** Tells the user why a connect was cancelled and, if the record still exists, offers a Retry that can succeed. */
function reportCancelledConnect(ctx: CommandContext, atStart: ServerConfig, options: ConnectServerOptions): void {
  // The name can come from an inventory sync; flatten it where it enters the message.
  const safeName = flattenProviderText(atStart.name);
  const removed = ctx.core.getServer(atStart.id) === undefined;
  options.onConnectFailed?.(
    `Connection to "${safeName}" canceled because its server profile ${removed ? "was removed" : "changed"}.`
  );
  if (removed) {
    void vscode.window.showWarningMessage(
      `Server "${safeName}" was removed while the connection was starting. The connection was cancelled.`
    );
    return;
  }
  if (options.retryCommand === null) {
    // The connect is a sub-step of a larger action (for example an IPMI gateway
    // for a macro on another server). A Retry that re-ran only this server's
    // command would drop the original target and macro, so say what to do.
    void vscode.window.showWarningMessage(
      `Server "${safeName}" changed while the connection was starting. The connection was cancelled. Run the original command again to use the current settings.`
    );
    return;
  }
  void Promise.resolve(vscode.window.showWarningMessage(
    `Server "${safeName}" changed while the connection was starting. The connection was cancelled. Retry with the current settings.`,
    "Retry"
  )).then((choice) => {
    if (choice === "Retry") {
      // The id would no longer resolve if the server was deleted while the
      // warning was open, and the command would fall through to a picker that
      // could act on a different server. Refuse instead.
      if (!ctx.core.getServer(atStart.id)) {
        void vscode.window.showWarningMessage(`Server "${safeName}" was removed. The connection was not retried.`);
        return;
      }
      void vscode.commands.executeCommand(options.retryCommand ?? "nexus.server.connect", atStart.id);
    }
  });
}

/**
 * TELNET (Phase 0) — the telnet half of `connectServer`, split out rather than
 * threaded through the SSH one because almost nothing is shared: no auth factory
 * (so no password prompt and no vault read), no OSC 7 / cwd tracking, no SFTP
 * auto-open and no auto-start tunnels — every one of those is SSH machinery.
 *
 * What IS shared is everything the terminal layer sees: the same
 * `TerminalRegistry.register` call, the same `NexusCore.registerSession`
 * bookkeeping under an `ActiveSession`, the same macro observer binding and the
 * same activity-indicator wiring. That is what makes a telnet tab behave
 * identically to an SSH one for highlighting, tab commands, macros and scripts.
 */
async function connectTelnetServer(
  ctx: CommandContext,
  server: ServerConfig,
  options: ConnectServerOptions
): Promise<void> {
  const serverAtStart = cloneServerConfig(server);
  const startFence = watchConnectStart(ctx, serverAtStart);
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Connecting to ${server.name}...`,
      cancellable: false
    },
    async () => {
      const unchanged = isServerUnchangedSince(ctx, serverAtStart, startFence);
      startFence.dispose(); // settled: the one check has run, nothing stays subscribed
      if (!unchanged) {
        reportCancelledConnect(ctx, serverAtStart, options);
        return;
      }
      const terminalName = `Nexus Telnet: ${server.name}`;
      let terminalRef: vscode.Terminal | undefined;
      let ptyRef: TelnetPty | undefined;
      const triggerObserver = ctx.macroAutoTrigger.createObserver(
        // "macro", not a key press: a trigger can fire after the device hung
        // up, and a disconnected tab closes on any key press (TelnetPty).
        (text) => ptyRef?.handleInput(text, "macro"),
        () => terminalRef !== undefined && vscode.window.activeTerminal === terminalRef,
        undefined,
        server.id
      );
      const terminalType = vscode.workspace
        .getConfiguration("nexus.ssh")
        .get<string>("terminalType", "xterm-256color");
      const highlight = ctx.highlightProfileService?.createSession({ kind: "server", id: server.id }, server.highlightProfileId);
      const pty = new TelnetPty(
        server,
        {
          onSessionOpened: (sessionId) => {
            ctx.core.registerSession({
              id: sessionId,
              serverId: server.id,
              terminalName,
              startedAt: Date.now(),
              // P1-B — the transport this session opened with, fixed for its
              // lifetime even if the profile is edited underneath it.
              protocol: "telnet",
              pty: ptyRef
            });
            ctx.macroAutoTrigger.bindObserverToSession(triggerObserver, sessionId);
            if (terminalRef) {
              ctx.sessionTerminals.set(sessionId, terminalRef);
            }
            if (ptyRef) {
              ctx.activityIndicators.set(sessionId, ptyRef);
            }
            if (vscode.window.activeTerminal === terminalRef) {
              ctx.core.setFocusedSession(sessionId);
            }
          },
          onSessionClosed: (sessionId) => {
            ctx.core.unregisterSession(sessionId);
            ctx.sessionTerminals.delete(sessionId);
            ctx.activityIndicators.delete(sessionId);
            if (terminalRef) {
              removeTerminal(server.id, terminalRef, ctx.terminalsByServer);
            }
          },
          onDisconnected: (sessionId) => {
            ctx.core.unregisterSession(sessionId);
            ctx.sessionTerminals.delete(sessionId);
            ctx.activityIndicators.delete(sessionId);
            // The terminal stays alive holding the press-any-key notice, so its
            // `terminalsByServer` entry is deliberately kept — `onSessionClosed`
            // clears it when the tab actually goes away.
          },
          onConnectFailed: (_sessionId, message) => {
            options.onConnectFailed?.(message);
          },
          onDataReceived: (sessionId) => {
            if (terminalRef && ctx.focusedTerminal !== terminalRef) {
              ctx.core.markSessionActivity(sessionId);
              ptyRef?.setActivityIndicator(true);
            }
          }
        },
        ctx.loggerFactory.create("terminal", server.id),
        {
          transcript: createServerSessionTranscript(ctx, server),
          highlighter: highlight ?? ctx.highlighter,
          outputObserver: triggerObserver,
          terminalType
        }
      );
      ptyRef = pty;
      let terminal: vscode.Terminal;
      try {
        terminal = createNetworkDeviceTerminal(terminalName, pty);
      } catch (error) {
        highlight?.dispose();
        throw error;
      }
      terminalRef = terminal;
      ctx.terminalRegistry?.register(terminal, pty, highlight);
      addTerminal(server.id, terminal, ctx.terminalsByServer);
      ctx.focusedTerminal = terminal;
      terminal.show();
    }
  );
}

/**
 * Show the addressless refusal as an ACTION rather than a mention: the whole gap
 * this closes is that the console exists and the user never finds it, so the
 * refusal carries the button that opens it. The server ID is passed rather than
 * the click's `arg`, so the command re-resolves against live core (and the
 * palette path, which has no `arg` at all, works identically).
 *
 * DETACHED ON PURPOSE — DO NOT `await` THIS, and do not make it return a promise
 * that `connectServer` awaits. `showWarningMessage` does not settle until the
 * notification is clicked or dismissed, and `connectServer` is awaited by callers
 * that have work of their own to do afterwards: `connectAndAwaitSessionTerminal`
 * (Run Macro on Server) and `connectAndRunScript` both await it before waiting on
 * their own settle signal, and the URI handler awaits the `nexus.server.connect`
 * command before opening SFTP. Signalling `onConnectFailed` does NOT release any
 * of them — they are waiting on `connectServer`'s own promise — so awaiting the
 * toast here hangs those commands for as long as the user leaves it on screen,
 * which for an ignored notification is forever.
 *
 * Detaching costs the button nothing: VS Code keeps the notification and this
 * handler alive after `connectServer` has returned, so a click minutes later
 * still opens the console.
 */
function offerWebConsoleForAddressless(message: string, serverId: string): void {
  const offer = (async () => {
    const choice = await vscode.window.showWarningMessage(message, OPEN_WEB_CONSOLE_ACTION);
    if (choice === OPEN_WEB_CONSOLE_ACTION) {
      await vscode.commands.executeCommand("nexus.inventory.openWebConsole", serverId);
    }
  })();
  // Nothing awaits `offer`, so a rejection out of the console command has no
  // caller to surface it — without this it would be an unhandled rejection and
  // the user would be left staring at a button that silently did nothing.
  void offer.catch((error: unknown) => {
    const detail = error instanceof Error ? error.message : String(error);
    void vscode.window.showErrorMessage(`Could not open the web console: ${detail}`);
  });
}

export async function connectServer(ctx: CommandContext, arg?: unknown, options: ConnectServerOptions = {}): Promise<void> {
  const server = toServerFromArg(ctx.core, arg) ?? (options.noPickerFallback ? undefined : await pickServer(ctx.core, options.offerQuickConnect));
  if (!server) {
    if (options.noPickerFallback) throw new Error("Selected profile no longer exists.");
    return;
  }
  // ADDRESSLESS (Codex P1) — refuse BEFORE any transport branch: a placeholder
  // with no console address has nothing to connect to, so it must not reach the
  // SSH factory (prompt + vault + handshake to an empty host) or the telnet
  // path. This is the first thing checked, ahead of the protocol branch.
  //
  // WEB CONSOLE — of the call sites sharing this guard, CONNECT is the one a
  // console answers: the user clicked "open me a session on this device", and a
  // browser console is another session on that device. A tunnel, a key deploy,
  // an SFTP browse and a connection test all need an SSH transport that a
  // console cannot supply, so they keep the neutral refusal rather than dangling
  // an offer that would not help. The capability is asked of the host (see
  // `CommandContext.serverOffersWebConsole`) because the commands layer cannot
  // reach the provider registry; absent, the answer is "no console".
  const offersWebConsole = ctx.serverOffersWebConsole?.(server) === true;
  const addresslessMessage = addresslessUnavailableMessage(server, { webConsoleAvailable: offersWebConsole });
  if (addresslessMessage) {
    // REVIEW FINDING (P2) — signal the refusal, do not just return. A watchdog
    // wrapper (Run Macro on Server / Connect and Run Script) arms a 90s timer
    // and then awaits `onConnectFailed` (or a new session) to know the connect
    // is over. A silent early-return here leaves that wrapper with nothing to
    // settle on, so it sits out the whole watchdog and then shows a MISLEADING
    // timeout. Firing `onConnectFailed` is the same signal a real initial-connect
    // failure raises (services/ssh/sshPty.ts), so the wrappers settle at once.
    //
    // FIRST, ahead of the notification below — the console offer is a button the
    // user may leave on screen for minutes, and awaiting that click before
    // signalling would put the watchdog's 90s timeout back exactly where this
    // fixed it.
    options.onConnectFailed?.(addresslessMessage);
    if (offersWebConsole) {
      offerWebConsoleForAddressless(addresslessMessage, server.id);
      return;
    }
    void vscode.window.showInformationMessage(addresslessMessage);
    return;
  }
  // TELNET (Phase 0) — branch BEFORE anything auth-shaped runs. A telnet server
  // must never reach `SilentAuthSshFactory`: no password prompt, no vault read.
  if (resolveServerProtocol(server) === "telnet") {
    await connectTelnetServer(ctx, server, options);
    return;
  }
  const allowAutoFileExplorer = options.allowAutoFileExplorer ?? true;
  let autoFileExplorerHandled = false;
  const serverAtStart = cloneServerConfig(server);
  const startFence = watchConnectStart(ctx, serverAtStart);

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Connecting to ${server.name}...`,
      cancellable: false
    },
    async () => {
      const unchanged = isServerUnchangedSince(ctx, serverAtStart, startFence);
      startFence.dispose(); // settled: the one check has run, nothing stays subscribed
      if (!unchanged) {
        reportCancelledConnect(ctx, serverAtStart, options);
        return;
      }
      const terminalName = `Nexus SSH: ${server.name}`;
      let terminalRef: vscode.Terminal | undefined;
      let ptyRef: SshPty | undefined;
      const triggerObserver = ctx.macroAutoTrigger.createObserver(
        (text) => ptyRef?.handleInput(text, "macro"),
        () => terminalRef !== undefined && vscode.window.activeTerminal === terminalRef,
        undefined,
        server.id
      );
      const osc7Observer = createOsc7Observer(ctx, server.id);
      const terminalType = vscode.workspace.getConfiguration("nexus.ssh").get<string>("terminalType", "xterm-256color");
      const highlight = ctx.highlightProfileService?.createSession({ kind: "server", id: server.id }, server.highlightProfileId);
      const pty = new SshPty(
        server,
        ctx.sshFactory,
        {
          captureConnectDescriptor: () => watchTerminalAttempt(ctx, server),
          onSessionOpened: (sessionId) => {
            ctx.core.registerSession({
              id: sessionId,
              serverId: server.id,
              terminalName,
              startedAt: Date.now(),
              // P1-B — see the telnet path: stamped so a later Protocol edit
              // cannot reclassify a terminal that is already connected.
              protocol: "ssh",
              pty: ptyRef
            });
            ctx.macroAutoTrigger.bindObserverToSession(triggerObserver, sessionId);
            osc7Observer.bindSessionId(sessionId);
            if (terminalRef) {
              ctx.sessionTerminals.set(sessionId, terminalRef);
            }
            if (ptyRef) {
              ctx.activityIndicators.set(sessionId, ptyRef);
            }

            // §5.4 hole (a): NexusCore.unregisterSession nulls focusedSessionId on
            // disconnect (nexusCore.ts:313-316), and onDidChangeActiveTerminal
            // never fires again on reconnect — the terminal never lost VS Code
            // focus. Without this, directory sync is a permanent no-op after any
            // reconnect. Re-assert focus here whenever this session's terminal is
            // the terminal VS Code currently considers active.
            if (vscode.window.activeTerminal === terminalRef) {
              ctx.core.setFocusedSession(sessionId);
            }

            if (
              allowAutoFileExplorer &&
              server.openFileExplorerOnFirstConnect &&
              !autoFileExplorerHandled
            ) {
              autoFileExplorerHandled = true;
              if (ctx.fileExplorerProvider.getActiveServerId() !== server.id) {
                void browseServerFiles(ctx, server);
              }
            }

            // onSessionOpened also fires on every R reconnect, and each connect
            // attempt (initial or reconnect) captured its own effective descriptor
            // before it acquired a connection (SshPtyCallbacks.captureConnectDescriptor).
            // Auto-tunnels must ride the same effective connection: compare that
            // capture with what a tunnel would use now (live server, live profile,
            // live jump chain). A change after the capture means the terminal is on
            // the old credentials or route, so start nothing and say so (fail-safe);
            // a change before it was already reflected in the pool: NexusCore
            // reports every in-memory server / auth-profile mutation synchronously,
            // before persistence, and the pool entries built from the old settings
            // (and those of the servers riding a changed jump) are soft-invalidated
            // there (poolConfigInvalidation.ts), so the acquire built afresh and the
            // two agree. A
            // rename or other non-connection edit changes neither side.
            const liveServer = ctx.core.getServer(server.id);
            const pending = liveServer
              ? ctx.core.getSnapshot().tunnels.filter(
                  (tunnel) =>
                    tunnel.autoStart &&
                    tunnel.defaultServerId === server.id &&
                    // Silently skip tunnels that are already running
                    !ctx.core.getSnapshot().activeTunnels.some((t) => t.profileId === tunnel.id)
                )
              : [];
            if (liveServer && pending.length > 0) {
              // Deliberately gated on the TERMINAL's connect descriptor, not the
              // tunnel one: a session whose alt host (or anything else the terminal
              // reads) has moved on is stale as a whole, so an altHost edit also
              // skips auto-start. No capture (a pty not created by this path)
              // fails safe the same way.
              const captured = ptyRef?.connectedDescriptor;
              // The capture's sticky fence covers an A -> B -> A change to the linked
              // profile or the jump chain made after the attempt began; the
              // descriptor comparison covers a net difference from the live server.
              // Both are consumed here, so stop watching.
              const captureDirty = ptyRef?.connectFenceDirty ?? true;
              ptyRef?.releaseConnectFence();
              if (
                captured === undefined ||
                captureDirty ||
                captured !== connectDescriptor(liveServer, connectDescriptorInputs(ctx))
              ) {
                void vscode.window.showWarningMessage(
                  `Auto-start tunnels for "${flattenProviderText(server.name)}" were not started because the server's connection settings changed since this session opened. Close and reopen the terminal to use the new settings.`
                );
              } else {
                for (const tunnel of pending) {
                  void resolveTunnelConnectionMode(tunnel, false).then((mode) => {
                    if (!mode) {
                      return;
                    }
                    return startTunnel(ctx.core, ctx.tunnelManager, ctx.sshFactory, tunnel, server, mode, ctx.registrySync, ctx.sshPool.multiplexingDefault);
                  });
                }
              }
            }
            // Nothing more to gate for this attempt: stop watching whether or not tunnels were pending.
            ptyRef?.releaseConnectFence();
          },
          onSessionClosed: (sessionId) => {
            ctx.core.unregisterSession(sessionId);
            ctx.sessionTerminals.delete(sessionId);
            ctx.activityIndicators.delete(sessionId);
            // Belt-and-braces alongside the onDisconnected cleanup below: a
            // terminal can close without ever going through onDisconnected
            // (SshPty.dispose() calls onSessionClosed directly, bypassing
            // handleDisconnect — see sshPty.ts), so clear here too rather than
            // leaking a tracker entry / lastOutputAt timestamp for a session
            // that never reconnects. Idempotent if onDisconnected already ran.
            ctx.cwdSyncCoordinator?.onSessionEnded(sessionId);
            ctx.cwdLastOutputAt?.delete(sessionId);
            if (terminalRef) {
              removeTerminal(server.id, terminalRef, ctx.terminalsByServer);
            }
            if (!ctx.core.isServerConnected(server.id)) {
              stopAutoStopTunnels(ctx, server.id).catch(() => {});
            }
          },
          onDisconnected: (sessionId) => {
            ctx.core.unregisterSession(sessionId);
            ctx.sessionTerminals.delete(sessionId);
            ctx.activityIndicators.delete(sessionId);
            // §5.4 hole (b): sessionId is stable across reconnect (sshPty.ts:35),
            // including a reconnect to a *different* host after the user edits
            // host/port (extension.ts invalidates the pool on exactly that
            // change). Clear the tracker record and any pin owned by this
            // session so a stale cwd from the old host cannot survive into the
            // new connection. Also reset the OSC 7 parser's carry buffer so a
            // partial escape sequence stranded by the disconnect cannot
            // prepend to the reconnected session's first chunk (mirrors
            // SshPty.start()'s own oscFilter.reset() for the same reason).
            osc7Observer.resetParser();
            ctx.cwdSyncCoordinator?.onSessionEnded(sessionId);
            ctx.cwdLastOutputAt?.delete(sessionId);
            // Intentionally keep terminalsByServer entry (terminal is still
            // alive for reconnect) and do NOT stop auto-stop tunnels — they
            // will be cleaned up when the terminal is fully closed via
            // onSessionClosed.
          },
          onConnectFailed: (_sessionId, message) => {
            options.onConnectFailed?.(message);
          },
          onDataReceived: (sessionId) => {
            if (terminalRef && ctx.focusedTerminal !== terminalRef) {
              ctx.core.markSessionActivity(sessionId);
              ptyRef?.setActivityIndicator(true);
            }
          }
        },
        ctx.loggerFactory.create("terminal", server.id),
        createServerSessionTranscript(ctx, server),
        highlight ?? ctx.highlighter,
        triggerObserver,
        terminalType
      );
      ptyRef = pty;
      pty.addOutputObserver(osc7Observer);
      let terminal: vscode.Terminal;
      try {
        terminal = createNetworkDeviceTerminal(terminalName, pty);
      } catch (error) {
        highlight?.dispose();
        throw error;
      }
      terminalRef = terminal;
      ctx.terminalRegistry?.register(terminal, pty, highlight);
      addTerminal(server.id, terminal, ctx.terminalsByServer);
      ctx.focusedTerminal = terminal;
      terminal.show();
    }
  );
}

function diagnosticField(value: string | number): string {
  return String(value).replace(/[\r\n]+/g, " ").trim();
}

function formatSshDiagnosticDetails(server: ServerConfig, diagnostic: ConnectionDiagnosticResult): string {
  return [
    `Server: ${diagnosticField(server.name)}`,
    `Host: ${diagnosticField(server.host)}`,
    `Port: ${diagnosticField(server.port)}`,
    `Stage: ${diagnostic.stage}`,
    `Title: ${diagnostic.title}`,
    `Detail: ${diagnostic.detail}`,
    `Suggestion: ${diagnostic.suggestion}`
  ].join("\n");
}

async function testServerConnection(ctx: CommandContext, arg?: unknown): Promise<void> {
  const server = toServerFromArg(ctx.core, arg) ?? (await pickServer(ctx.core));
  if (!server) {
    return;
  }
  // ADDRESSLESS (Codex P1) — an SSH-only feature against a placeholder with no
  // console address must refuse up front rather than handshake against nothing.
  const addresslessMessage = addresslessUnavailableMessage(server);
  if (addresslessMessage) {
    void vscode.window.showWarningMessage(addresslessMessage);
    return;
  }
  // TELNET (Phase 0) — this opens an SSH connection and reports its handshake.
  // Against a telnet server it would report a raw ssh2 error naming a port that
  // is answering perfectly well; say the real reason instead.
  const unsupported = telnetUnsupportedMessage(server, "Test Connection");
  if (unsupported) {
    void vscode.window.showWarningMessage(unsupported);
    return;
  }

  try {
    const connection = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Testing connection to ${server.name}...`,
        cancellable: false
      },
      () => ctx.sshFactory.connect(server)
    );
    connection.dispose();
    void vscode.window.showInformationMessage(`Connection test succeeded for ${server.name}.`);
  } catch (error) {
    if (await showExternalCredentialError(error, server.id)) return;
    const diagnostic = classifySshConnectionError(error);
    // A jump host's agent failure stays `proxy`, but the agent setting is still the fix.
    const agentInvolved = diagnostic.stage === "agent" || findSshAgentUnavailable(error) !== undefined;
    const actions = agentInvolved ? [OPEN_AGENT_SETTINGS, "Copy Details"] : ["Copy Details"];
    const choice = await vscode.window.showErrorMessage(`${diagnostic.title}: ${diagnostic.detail}`, ...actions);
    if (choice === OPEN_AGENT_SETTINGS) {
      await openAgentSettings();
    } else if (choice === "Copy Details") {
      await vscode.env.clipboard.writeText(formatSshDiagnosticDetails(server, diagnostic));
    }
  }
}

/**
 * Start the script Connect and Run Script… picked on the session it has just
 * opened — shared by the server and serial commands so both do it the same
 * way. Call it from the change event that registered the session, before any
 * await: nothing has been received yet, and the capture taken here keeps the
 * session's output from that moment. runScript reads the script file before
 * it could watch the output itself, and a device that answers at once (a
 * Telnet login prompt, a serial console mid-boot) would print into that gap.
 */
export function runScriptOnOpenedSession(
  runtime: ScriptRuntimeManager,
  scriptUri: vscode.Uri,
  session: { readonly id: string; readonly pty?: SessionPtyHandle }
): void {
  const capture = session.pty ? captureSessionOutput(session.pty) : undefined;
  // runScript itself logs to the Scripts output channel; only a throw needs a toast.
  void runtime.runScript(scriptUri, session.id, capture).catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    void vscode.window.showErrorMessage(`Failed to start script after connect: ${message}`);
  });
}

/**
 * Connect to a server (opening a fresh session) and auto-run a picked Nexus
 * script against it the moment the session registers. Invoked from the server
 * tree-item context menu entry "Run with script…".
 *
 * Implementation: captures the set of existing session ids for this server up
 * front, subscribes to `core.onDidChange`, and fires the script the first time
 * a new session for this server appears. Safety timeout (90s) unsubscribes if
 * the connect never produces a session (auth failure, network timeout).
 */
async function connectAndRunScript(ctx: CommandContext, arg?: unknown): Promise<void> {
  const server = toServerFromArg(ctx.core, arg) ?? (await pickServer(ctx.core));
  if (!server) return;
  if (!ctx.scriptRuntimeManager) {
    void vscode.window.showErrorMessage("Nexus script runtime is not available in this context.");
    return;
  }
  // TELNET (Phase 0) — filter by the protocol this server actually connects
  // with, so a telnet profile offers telnet-targeted scripts (and `any`) rather
  // than SSH-targeted ones it would then refuse to run.
  const scriptUri = await pickScriptFromWorkspace(ctx.globalStoragePath, resolveServerProtocol(server));
  if (!scriptUri) return;

  const preExisting = new Set(
    ctx.core
      .getSnapshot()
      .activeSessions.filter((s) => s.serverId === server.id)
      .map((s) => s.id)
  );

  const timeoutMs = 90_000;
  let resolved = false;

  const unsubscribe = ctx.core.onDidChange(() => {
    if (resolved) return;
    const newSession = ctx.core
      .getSnapshot()
      .activeSessions.find((s) => s.serverId === server.id && !preExisting.has(s.id));
    if (!newSession) return;
    resolved = true;
    clearTimeout(timer);
    unsubscribe();
    runScriptOnOpenedSession(ctx.scriptRuntimeManager!, scriptUri, newSession);
  });

  const timer = setTimeout(() => {
    if (resolved) return;
    resolved = true;
    unsubscribe();
    void vscode.window.showWarningMessage(
      `Connected to ${server.name} but the script did not start within ${timeoutMs / 1000}s. ` +
        `Run the script manually if the session is live.`
    );
  }, timeoutMs);

  try {
    await connectServer(ctx, server.id, {
      allowAutoFileExplorer: false,
      retryCommand: "nexus.server.runWithScript",
      // REVIEW FINDING (P2) — an initial-connect failure (or an addressless
      // refusal) never produces a session, so the change-event subscription
      // above stays silent and, without this, the timer would sit out the full
      // 90s before showing a MISLEADING "the script did not start" warning. Tear
      // the watchdog down the moment the connect reports it failed — the cause
      // has already been surfaced (SSH diagnostic, or the addressless notice),
      // so there is nothing to add here.
      onConnectFailed: () => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        unsubscribe();
      }
    });
  } catch (err) {
    // connectServer can reject (auth failure, proxy error). Without this
    // the subscription + timer would leak until the 90-second watchdog.
    if (!resolved) {
      resolved = true;
      clearTimeout(timer);
      unsubscribe();
    }
    throw err;
  }
}

async function disconnectServer(ctx: CommandContext, arg?: unknown): Promise<void> {
  // If arg is a single session node, disconnect only that session
  if (arg instanceof SessionTreeItem) {
    const terminal = ctx.sessionTerminals.get(arg.session.id);
    if (terminal) {
      terminal.dispose();
    }
    return;
  }

  // Otherwise disconnect all sessions for the server
  const server = toServerFromArg(ctx.core, arg) ?? (await pickServer(ctx.core));
  if (!server) {
    return;
  }
  const terminals = ctx.terminalsByServer.get(server.id);
  if (terminals) {
    for (const terminal of terminals) {
      terminal.dispose();
    }
    ctx.terminalsByServer.delete(server.id);
  }
  await stopAutoStopTunnels(ctx, server.id);
  if (!hasActiveTunnelsForServer(ctx, server.id)) {
    ctx.sshPool.disconnect(server.id);
  }
}

/**
 * F1 — server runtime teardown extracted from nexus.server.remove's own sequence
 * (below) so extension.ts can hand the exact same logic to
 * registerInventoryCommands as its `teardownServerRuntime` dependency: disconnect
 * terminals/sessions, stop every active tunnel routed through the server
 * (unconditionally — unlike disconnectServer's auto-stop-only tunnels), then
 * disconnect the pooled SSH connection. Does NOT touch saved secrets or the
 * server record itself — those stay the caller's job (nexus.server.remove
 * deletes both after this; inventory sync/removeSource delete vault secrets
 * separately and let applyInventorySyncPlan drop the server record).
 *
 * FINDING 5 (removal-teardown review) — deliberately does NOT delegate to
 * disconnectServer(ctx, serverId) the way it used to. disconnectServer's
 * fallback path resolves its `arg` through toServerFromArg(), whose `string`
 * branch does `core.getServer(arg)` — i.e. it requires the server record to
 * STILL EXIST in NexusCore. If it doesn't (missing → toServerFromArg returns
 * undefined), disconnectServer falls through to `pickServer(ctx.core)`, an
 * INTERACTIVE quickpick prompt — clearly wrong for a programmatic teardown
 * call, and exactly the trap a caller reordered to "apply the removal first,
 * then tear down only the ids actually removed" (removeSource's Delete
 * Servers flow) would fall into, since by the time teardown runs for a given
 * id the server record is already gone. None of the actual work below
 * (disposing this server's terminals, stopping its tunnels, disconnecting
 * its pooled SSH connection) needs anything from the ServerConfig object
 * besides the id we already have, so it's inlined directly against
 * `serverId` instead of re-resolving through core. Safe to call whether or
 * not `serverId` still names a server in NexusCore.
 *
 * FINDING 2 (P2, mid-teardown-recheck review) — a caller's pre-teardown
 * "still absent" check only guards against a replacement that existed
 * BEFORE this call started; it says nothing about a replacement created
 * DURING the awaits inside this function itself (the tunnel-stop
 * `Promise.all` below can take arbitrarily long). A replacement created in
 * that window gets its own new pooled SSH connection under the same
 * `serverId`, and an unconditional `sshPool.disconnect(serverId)` at the
 * end would then tear that brand-new connection down instead of the stale
 * one this call actually set out to clean up.
 *
 * `shouldAbort`, when provided, is rechecked after every await in this
 * function (currently the one after the tunnel-stop `Promise.all`) —
 * immediately before the next disposal step. A `true` result stops the
 * rest of teardown right there: already-completed steps (terminals
 * disposed, tunnels already stopped) are NOT undone or retried — an
 * acceptable, documented limitation, since those steps only ever acted on
 * the STALE server's own terminals/tunnels regardless of what shows up
 * afterward. Only the final `sshPool.disconnect` — the one step that could
 * otherwise hit a replacement's fresh connection — is guarded this way.
 * Callers that omit `shouldAbort` (the plain nexus.server.remove flow) get
 * the original, unconditional behavior.
 */
export async function teardownServerRuntime(ctx: CommandContext, serverId: string, shouldAbort?: () => boolean): Promise<void> {
  const terminals = ctx.terminalsByServer.get(serverId);
  if (terminals) {
    for (const terminal of terminals) {
      terminal.dispose();
    }
    ctx.terminalsByServer.delete(serverId);
  }
  const remaining = ctx.core.getSnapshot().activeTunnels.filter((t) => t.serverId === serverId);
  await Promise.all(remaining.map((t) => ctx.tunnelManager.stop(t.id)));
  if (shouldAbort?.()) {
    return;
  }
  ctx.sshPool.disconnect(serverId);
}

function openBulkServerEdit(ctx: CommandContext, rows: readonly ServerTreeItem[]): void {
  const snapshot = ctx.core.getSnapshot();
  const originals = rows.map((row) => ctx.core.getServer(row.server.id));
  if (originals.some((server) => server === undefined)) {
    void vscode.window.showWarningMessage("A selected profile no longer exists. Select the profiles again.");
    return;
  }
  const baseline = originals.map((server) => cloneServerConfig(server!));
  const authSignatures = new Map(snapshot.authProfiles.map((profile) => [profile.id, authProfileOwnershipSignature(profile)]));
  const first = baseline[0];
  const hasInventoryProfile = baseline.some((server) => server.origin !== undefined || server.formerlySynced !== undefined);
  const definition = serverFormDefinition({ ...first, authProfileId: undefined }, collectGroups(ctx), getDefaultSessionTranscriptsEnabled(), toSshInfrastructureServerList(snapshot.servers), snapshot.authProfiles, hasInventoryProfile, readHighlightCatalog());
  definition.title = `Edit ${rows.length} Network Device Profiles`;
  const editableFields = new Set(["protocol", "port", "username", "authType", "keyPath", "authProfileId", "ipmiAuthProfileId", "ipmiGatewayServerId", "logSession", "multiplexing", "legacyAlgorithms", "group", "ipmiHost", "altHost", "bmcWebProtocol", "highlightProfileId", "openFileExplorerOnFirstConnect"]);
  definition.fields = definition.fields.flatMap<FormFieldDescriptor>((field) => {
    if (!("key" in field)) return [];
    if ((field.key === "name" || field.key === "host") && field.type === "text") {
      const key = field.key;
      return [{ ...field, readOnly: true, required: false, value: baseline.every((server) => server[key] === first[key]) ? first[key] : "(Multiple values)" }];
    }
    if (field.key.startsWith("proxy") && field.key !== "proxyType") {
      const conditions = field.visibleWhen === undefined ? [] : Array.isArray(field.visibleWhen) ? field.visibleWhen : [field.visibleWhen];
      const proxyConditions = conditions.filter((condition) => condition.field !== "protocol");
      return [{ ...field, visibleWhen: [{ field: "__bulk_apply_proxyType", value: "true" }, ...proxyConditions] }];
    }
    if (field.key === "inventoryProxyRouteChoice") return [{ ...field, visibleWhen: [{ field: "__bulk_apply_proxyType", value: "true" }, { field: "proxyType", value: "none" }] }];
    if ((!editableFields.has(field.key) && field.key !== "proxyType") || !("label" in field)) return [];
    const applyWhen = { field: `__bulk_apply_${field.key}`, value: "true" };
    const control = field.type === "select" && (field.key === "authProfileId" || field.key === "ipmiAuthProfileId")
      ? { ...field, options: field.options.filter((option) => !option.value.startsWith("__create__")), autofill: false, visibleWhen: applyWhen }
      : field.type === "checkbox" && field.key === "openFileExplorerOnFirstConnect"
        ? { ...field, hint: "You can only disable this setting in bulk. To enable it, edit one SSH profile individually.", visibleWhen: applyWhen }
        : { ...field, visibleWhen: applyWhen };
    return [{ type: "checkbox" as const, key: `__bulk_apply_${field.key}`, label: `Change ${field.label} for all selected profiles`, advanced: field.advanced }, control];
  });
  WebviewFormPanel.open(`server-bulk-edit-${randomUUID()}`, definition, {
    onSubmit: async (values) => {
      const changePort = values.__bulk_apply_port === true;
      const changeLog = values.__bulk_apply_logSession === true;
      const changeMultiplexing = values.__bulk_apply_multiplexing === true;
      const changeLegacy = values.__bulk_apply_legacyAlgorithms === true;
      const changeGroup = values.__bulk_apply_group === true;
      const changeIpmiHost = values.__bulk_apply_ipmiHost === true;
      const changeAltHost = values.__bulk_apply_altHost === true;
      const changeBmcWebProtocol = values.__bulk_apply_bmcWebProtocol === true;
      const changeUsername = values.__bulk_apply_username === true;
      const changeProtocol = values.__bulk_apply_protocol === true;
      const changeAuthType = values.__bulk_apply_authType === true;
      const changeKeyPath = values.__bulk_apply_keyPath === true;
      const changeAuthProfile = values.__bulk_apply_authProfileId === true;
      const changeIpmiAuth = values.__bulk_apply_ipmiAuthProfileId === true;
      const changeIpmiGateway = values.__bulk_apply_ipmiGatewayServerId === true;
      const changeProxy = values.__bulk_apply_proxyType === true;
      const changeHighlight = values.__bulk_apply_highlightProfileId === true;
      const changeAutoOpen = values.__bulk_apply_openFileExplorerOnFirstConnect === true;
      if (!changePort && !changeLog && !changeMultiplexing && !changeLegacy && !changeGroup && !changeIpmiHost && !changeAltHost && !changeBmcWebProtocol && !changeUsername && !changeProtocol && !changeAuthType && !changeKeyPath && !changeAuthProfile && !changeIpmiAuth && !changeIpmiGateway && !changeProxy && !changeHighlight && !changeAutoOpen) return;
      const port = values.port;
      if (changePort && (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535)) throw new Error("Port must be between 1 and 65535.");
      for (const [selected, key] of [[changeLog, "logSession"], [changeMultiplexing, "multiplexing"], [changeLegacy, "legacyAlgorithms"]] as const) {
        if (selected && typeof values[key] !== "boolean") throw new Error(`Invalid ${key} value.`);
      }
      for (const [selected, key] of [[changeGroup, "group"], [changeIpmiHost, "ipmiHost"], [changeAltHost, "altHost"]] as const) {
        if (selected && typeof values[key] !== "string") throw new Error(`Invalid ${key} value.`);
      }
      const group = changeGroup ? normalizeOptionalFolderPath(values.group) : undefined;
      if (group === null) throw new Error(INVALID_FOLDER_PATH_MESSAGE);
      if (changeBmcWebProtocol && values.bmcWebProtocol !== "http" && values.bmcWebProtocol !== "https") throw new Error("Invalid BMC web protocol.");
      if (changeUsername && (typeof values.username !== "string" || !values.username.trim())) throw new Error("Username cannot be empty.");
      if (changeProtocol && values.protocol !== "ssh" && values.protocol !== "telnet") throw new Error("Invalid protocol.");
      if (changeAuthType && !isAuthType(values.authType)) throw new Error("Invalid authentication type.");
      if (changeKeyPath && typeof values.keyPath !== "string") throw new Error("Invalid private key path.");
      if (changeAutoOpen && typeof values.openFileExplorerOnFirstConnect !== "boolean") throw new Error("Invalid File Explorer auto-open setting.");
      if (changeAutoOpen && values.openFileExplorerOnFirstConnect === true) throw new Error("Only one profile can open File Explorer automatically. Edit that profile individually.");
      const selectedHighlight = changeHighlight ? parseHighlightProfileFormValue(values.highlightProfileId) : undefined;
      if (changeHighlight && typeof selectedHighlight === "string" && !readHighlightCatalog().profiles.some((profile) => profile.id === selectedHighlight)) throw new Error("The highlight profile no longer exists. Reopen the editor and choose another.");
      for (const [selected, key] of [[changeAuthProfile, "authProfileId"], [changeIpmiAuth, "ipmiAuthProfileId"], [changeIpmiGateway, "ipmiGatewayServerId"]] as const) {
        if (selected && typeof values[key] !== "string") throw new Error(`Invalid ${key} value.`);
      }
      const selectedAuth = changeAuthProfile ? (values.authProfileId as string) || undefined : undefined;
      const selectedIpmiAuth = changeIpmiAuth ? (values.ipmiAuthProfileId as string) || undefined : undefined;
      const selectedGateway = changeIpmiGateway ? (values.ipmiGatewayServerId as string) || undefined : undefined;
      if (changeProxy && !["none", "ssh", "socks5", "http"].includes(String(values.proxyType))) throw new Error("Invalid proxy type.");
      if (changeProxy && values.proxyType === "none" && hasInventoryProfile && values.inventoryProxyRouteChoice !== "automatic" && values.inventoryProxyRouteChoice !== "direct") throw new Error("Choose how inventory should manage the proxy route.");
      const selectedProxy = changeProxy ? formValuesToProxy(values) : undefined;
      if (changeProxy && values.proxyType !== "none" && !selectedProxy) throw new Error("Enter a valid proxy and port.");
      const passwordValue = selectedProxy?.type === "socks5" ? values.proxySocks5Password : selectedProxy?.type === "http" ? values.proxyHttpPassword : undefined;
      if (selectedProxy && (selectedProxy.type === "socks5" || selectedProxy.type === "http") && !selectedProxy.username && typeof passwordValue === "string" && passwordValue.length > 0) throw new Error("Enter a proxy username before saving its password.");
      const changeProxySecret = selectedProxy !== undefined && (selectedProxy.type === "socks5" || selectedProxy.type === "http") && (!selectedProxy.username || (typeof passwordValue === "string" && passwordValue.length > 0));
      if (typeof passwordValue === "string" && passwordValue.length > 0 && !ctx.secretVault) throw new Error("Proxy password storage is unavailable. Try again after reloading the window.");
      await configMutationLock.runExclusive(() => ctx.core.runServerBatch(async () => {
        const targets = rows.map((row) => ctx.core.getServer(row.server.id));
        if (targets.some((target) => !target || (changePort && target.addressless))) throw new Error("A selected profile is missing or has no address. Select addressed profiles and try again.");
        if (targets.some((target, index) => !serverConfigsEqual(target!, baseline[index]))) throw new Error("A selected profile changed while the editor was open. Reopen the bulk editor and try again.");
        if (changeUsername || changeAuthType || changeKeyPath) {
          for (const target of targets) {
            const effectiveId = changeAuthProfile ? selectedAuth : target!.authProfileId;
            const profile = effectiveId ? ctx.core.getAuthProfile(effectiveId) : undefined;
            const captured = effectiveId ? authSignatures.get(effectiveId) : authProfileOwnershipSignature(undefined);
            if (authProfileOwnershipSignature(profile) !== captured) throw new Error("An auth profile changed while the editor was open. Reopen the bulk editor and try again.");
            const ownership = authProfileFieldOwnership(profile);
            if ((changeUsername && ownership.username) || (changeAuthType && ownership.authType) || (changeKeyPath && ownership.keyPath)) throw new Error("An auth profile manages a selected credential field. Change that auth profile or choose profiles without managed credentials.");
          }
        }
        for (const id of [selectedAuth, selectedIpmiAuth]) {
          if (!id) continue;
          const live = ctx.core.getAuthProfile(id);
          if (!live || !authSignatures.has(id) || authSignatures.get(id) !== authProfileOwnershipSignature(live)) throw new Error("An auth profile is missing or changed. Reopen the bulk editor and try again.");
        }
        const ipmiUnsupported = selectedIpmiAuth ? externalAuthProfileUnsupportedReason(ctx.core.getAuthProfile(selectedIpmiAuth), "ipmi") : undefined;
        if (ipmiUnsupported) throw new Error(ipmiUnsupported);
        const gateway = selectedGateway ? ctx.core.getServer(selectedGateway) : undefined;
        if (selectedGateway && (!gateway || gateway.addressless || resolveServerProtocol(gateway) !== "ssh")) throw new Error("The selected gateway is unavailable. Choose an addressed SSH gateway.");
        if (selectedGateway && targets.some((target) => target!.id === selectedGateway)) throw new Error("A selected server cannot use itself as its gateway.");
        if (selectedProxy?.type === "ssh") {
          const jump = ctx.core.getServer(selectedProxy.jumpHostId);
          if (!jump || jump.addressless || resolveServerProtocol(jump) !== "ssh") throw new Error("The selected SSH jump host is unavailable. Choose another jump host.");
          if (targets.some((target) => target!.id === selectedProxy.jumpHostId)) throw new Error("A selected server cannot use itself as its jump host.");
        }
        const writes = targets.map((target) => {
          const next: ServerConfig = {
            ...target!,
            ...(changePort ? { port: port as number } : {}),
            ...(changeUsername ? { username: (values.username as string).trim() } : {}),
            ...(changeProtocol ? { protocol: values.protocol === "telnet" ? "telnet" as const : undefined } : {}),
            ...(changeAuthType ? { authType: values.authType as AuthType } : {}),
            ...(changeKeyPath ? { keyPath: (values.keyPath as string).trim() || undefined } : {}),
            ...(changeAuthProfile ? { authProfileId: selectedAuth } : {}),
            ...(changeIpmiAuth ? { ipmiAuthProfileId: selectedIpmiAuth } : {}),
            ...(changeIpmiGateway ? { ipmiGatewayServerId: selectedGateway } : {}),
            ...(changeHighlight ? { highlightProfileId: selectedHighlight } : {}),
            ...(changeAutoOpen ? { openFileExplorerOnFirstConnect: undefined } : {}),
            ...(changeProxy ? {
              proxy: selectedProxy,
              origin: selectedProxy ? target!.origin : applyInventoryProxyRouteChoice(target!.origin, values.inventoryProxyRouteChoice, target!.proxy !== undefined),
              formerlySynced: selectedProxy ? target!.formerlySynced : applyInventoryProxyRouteChoice(target!.formerlySynced, values.inventoryProxyRouteChoice, target!.proxy !== undefined)
            } : {}),
            ...(changeLog ? { logSession: values.logSession === true } : {}),
            ...(changeMultiplexing ? { multiplexing: values.multiplexing === true } : {}),
            ...(changeLegacy ? { legacyAlgorithms: values.legacyAlgorithms === true } : {}),
            ...(changeGroup ? { group } : {}),
            ...(changeIpmiHost ? { ipmiHost: (values.ipmiHost as string).trim() || undefined } : {}),
            ...(changeAltHost ? { altHost: (values.altHost as string).trim() || undefined } : {}),
            ...(changeBmcWebProtocol ? { bmcWebProtocol: values.bmcWebProtocol === "http" ? "http" as const : undefined } : {})
          };
          if (changeHighlight) keepManualHighlightSelection(next);
          return { prior: cloneServerConfig(target!), next, written: cloneServerConfig(next) };
        });
        if (writes.some((write) => !validateServerConfig(write.next))) throw new Error("The selected changes would leave a profile invalid. Check the settings or edit the profiles individually.");
        const oldSecrets = new Map<string, string | undefined>();
        if (changeProxySecret && ctx.secretVault) {
          for (const write of writes) {
            const key = currentProxyPasswordSecretKey(write.written);
            if (key !== undefined) oldSecrets.set(key, await ctx.secretVault.get(key));
          }
        }
        const attempted: typeof writes = [];
        const secretsAttempted: typeof writes = [];
        try {
          for (const write of writes) {
            const live = ctx.core.getServer(write.prior.id);
            if (!live || !serverConfigsEqual(live, write.prior)) throw new Error("A selected profile changed while saving. Reopen the bulk editor and try again.");
            attempted.push(write);
            await ctx.core.addOrUpdateServer(write.next);
            if (changeProxySecret) {
              secretsAttempted.push(write);
              await syncProxyPasswordSecret(ctx, write.next.id, values);
            }
          }
        } catch (error) {
          let rollbackFailed = false;
          for (const write of attempted.reverse()) {
            const live = ctx.core.getServer(write.prior.id);
            if (!live) continue;
            try {
              await ctx.core.addOrUpdateServer(mergeServerConfigFields(write.prior, write.written, live));
            } catch {
              rollbackFailed = true;
            }
          }
          if (changeProxy && ctx.secretVault) {
            for (const write of secretsAttempted) {
              const key = currentProxyPasswordSecretKey(write.written);
              if (key === undefined) continue;
              try {
                const oldSecret = oldSecrets.get(key);
                if (!ctx.core.getServer(write.prior.id) || oldSecret === undefined) await ctx.secretVault.delete(key);
                else {
                  await ctx.secretVault.store(key, oldSecret);
                  if (!ctx.core.getServer(write.prior.id)) await ctx.secretVault.delete(key);
                }
              } catch {
                rollbackFailed = true;
              }
            }
          }
          if (rollbackFailed) throw new Error(`Bulk edit failed and some changes could not be restored. Review the selected profiles. ${error instanceof Error ? error.message : String(error)}`);
          throw error;
        }
      }));
    },
    onBrowse: browseForKey
  });
}

export function registerServerCommands(ctx: CommandContext): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand("nexus.server.add", () => {
      void vscode.commands.executeCommand("nexus.profile.add", { addMode: "ssh", profileType: "ssh" });
    }),

    vscode.commands.registerCommand("nexus.server.edit", async (arg?: unknown, selection?: unknown) => {
      if (arg instanceof ServerTreeItem && Array.isArray(selection) && selection.length > 1 && selection.includes(arg)) {
        if (!selection.every((item): item is ServerTreeItem => item instanceof ServerTreeItem)) {
          void vscode.window.showWarningMessage("Select only network device profiles to edit them together.");
          return;
        }
        openBulkServerEdit(ctx, selection);
        return;
      }
      const existing = toServerFromArg(ctx.core, arg) ?? (await pickServer(ctx.core));
      if (!existing) {
        return;
      }
      const existingGroups = collectGroups(ctx);
      const snapshot = ctx.core.getSnapshot();
      // TELNET (Phase 0, MAJOR-3) — the protocol rides along so the Jump Host
      // and IPMI Gateway pickers can leave telnet servers out of their options.
      const serverList = toSshInfrastructureServerList(snapshot.servers);
      const definition = serverFormDefinition(
        existing,
        existingGroups,
        getDefaultSessionTranscriptsEnabled(),
        serverList,
        snapshot.authProfiles,
        existing.origin !== undefined || existing.formerlySynced !== undefined,
        readHighlightCatalog()
      );
      // Issue #48 — a caller that is sending the user here to fill in an
      // advanced field (a `${profile.ipmiHost}` refusal) says so, and the
      // section opens instead of hiding the field the error just named.
      if (arg && typeof arg === "object" && (arg as { expandAdvanced?: unknown }).expandAdvanced === true) {
        definition.expandAdvanced = true;
      }
      const inlineAuthProfile = createInlineAuthProfileCreation(ctx);
      // REVIEW FINDING (P1) — the profile shape this form is currently showing
      // credentials from, checked against live state at Save by
      // `serverAuthProfileRejection` (see its doc comment for the two ways an
      // unchecked submission goes wrong). Seeded from the SAME profile list the
      // definition above was built with, so it describes the render rather than
      // a second, later lookup; then re-stamped by every `onAutofill` answer,
      // which is the only other point at which this form is handed a profile's
      // credentials — a selection, and `addSelectOption` after an inline
      // create, both post one.
      let renderedAuthProfile: RenderedAuthProfile | undefined =
        existing.authProfileId !== undefined
          ? {
              id: existing.authProfileId,
              signature: authProfileOwnershipSignature(snapshot.authProfiles.find((p) => p.id === existing.authProfileId))
            }
          : undefined;
      const panel = WebviewFormPanel.open("server-edit", definition, {
        onSubmit: async (values) => {
          if (normalizeOptionalFolderPath(values.group) === null) {
            throw new Error(INVALID_FOLDER_PATH_MESSAGE);
          }
          const selectedProfile = typeof values.authProfileId === "string" ? ctx.core.getAuthProfile(values.authProfileId) : undefined;
          const candidate = formValuesToServer(externalServerFormValues(values, selectedProfile, existing), existing.id, existing.isHidden, existing.addressless === true);
          if (!candidate) {
            return;
          }
          // The user typed an address onto an addressless placeholder. Decides both
          // the address-stamp drop below and the notice after the save, which
          // promises what that drop makes true.
          const gainsHandAddress = existing.addressless === true && candidate.addressless !== true;
          // P1 — the edit form has no field for `origin` (it's an inventory-sync
          // ownership marker, not a user-editable setting), so formValuesToServer's
          // reconstruction never carries it. Without restoring it here, saving any
          // edit to a synced server silently detaches it from inventory sync: the
          // next sync sees an unowned server squatting on the deterministic id and
          // skips the device forever (id-collision guard in syncEngine.ts).
          //
          // The restore is deferred to inside the mutation lock, below — it
          // must source `origin` from the LIVE record (`liveRecord`), not
          // from this form-open `existing` snapshot. If Remove Source → Keep
          // Servers stripped the live server's origin while this form was
          // open, `existing.origin` is a stale ownership marker; reattaching
          // it here would resurrect the dead source's ownership (an inert
          // synced badge, and a later same-id source import could then
          // manage a server it no longer owns). `liveRecord` reflects
          // whatever ownership state actually holds at write time: present →
          // keep it, stripped/absent → leave it absent.
          //
          // ADOPT 1 — `formerlySynced` is restored the same way, from the same
          // place, because it is the same bug in the same shape: the form has
          // no field for the marker either, so the reconstruction drops it and
          // saving ANY edit to a kept server destroys the one thing that makes
          // it adoptable — permanently, since a re-added source has no other
          // way to recognize it and nothing in the UI reports the loss. That
          // is not a corner case: renaming a kept server is the exact flow this
          // feature exists to serve, and it was the flow that broke it.
          //
          // Sourced from `liveRecord` for the mirror-image reason `origin` is,
          // in both directions. If a sync ADOPTED this server while the form
          // sat open, the live record has traded its marker for an `origin` —
          // and reattaching the stale marker from `existing` would leave a
          // record carrying BOTH, which the engine's first eligibility clause
          // makes inert but which still misrepresents the record's history. If
          // Remove Source → Keep Servers landed while the form sat open, the
          // live record gained a marker `existing` never had, and only the live
          // read preserves it.
          // FINDING 2 (P2, edit-race review) — the record persist and the
          // proxy-secret sync must commit as ONE generation with respect to
          // captureBackupStateForExport (configCommands.ts), which reads a
          // fresh server snapshot AND every server's proxy-password secret
          // together inside this SAME configMutationLock. Previously these
          // two awaits ran unlocked back-to-back: a backup capture landing
          // between them could pair this edit's NEW server record (new
          // proxy host/port/type) with the OLD proxy password still sitting
          // in the vault (capture runs first, reads pre-edit vault value,
          // edit's addOrUpdateServer already committed) — or the reverse,
          // pairing the OLD record with a NEW password if the capture's
          // server-snapshot read lands before this addOrUpdateServer but its
          // vault.get for this server's proxy password lands after
          // syncProxyPasswordSecret. Both are torn pairs. Nothing below this
          // point shows UI — see the lock's own contract — the info message
          // just after is fire-and-forget (`void`, never awaited) and stays
          // outside the lock regardless.
          // One server batch around the record + proxy-secret transaction: the housekeeping that
          // deletes the endpoint a proxy edit leaves settles only when the whole transaction ends.
          // If the secret write fails and the catch restores the record to the old proxy, that
          // endpoint's password is still there (the batch ends with the old record in place).
          await configMutationLock.runExclusive(() => ctx.core.runServerBatch(async () => {
            // REVIEW FINDING (P1) — the profile is re-resolved against LIVE
            // core state (the select was populated when the form opened and
            // the form can sit open indefinitely) and checked against what
            // this form actually rendered, BEFORE anything is written and
            // while holding the lock every auth profile write also takes
            // (ui/authProfileEditorPanel.ts) — so the shape this save is
            // decided against cannot move between the check and the write.
            // This is the server form's copy of the guard the inventory
            // source form has always had (`inventoryAuthProfileRejection`,
            // commands/inventoryCommands.ts): throwing here reaches the user
            // as "Save failed: …" and leaves the panel open, which is what
            // both of its messages tell the user to act on.
            const linkedProfile = candidate.authProfileId ? ctx.core.getAuthProfile(candidate.authProfileId) : undefined;
            const authProfileRejection = serverAuthProfileRejection(candidate.authProfileId, renderedAuthProfile, linkedProfile);
            if (authProfileRejection) {
              throw new Error(authProfileRejection);
            }
            // REVIEW FINDING (P2) — the same dangling-link hazard as the SSH
            // guard just above, for the BMC login (`ipmiAuthProfileId`, issue
            // #48). If the user picked an IPMI auth profile and then deleted it
            // (in the Auth Profiles UI) while this form sat open, the stale
            // select value would be copied straight onto the server and
            // persisted — `removeAuthProfile`'s own reference sweep has already
            // run and never revisits this after-the-fact reference, so the
            // record keeps a dangling id and `${profile.ipmiUsername}` /
            // Connect BMC Serial Console fail to resolve the username until the
            // server is edited again. Re-resolve against LIVE core state under
            // the same lock every auth-profile write takes, before anything is
            // written, so the profile cannot vanish between this check and the
            // write.
            //
            // IPMI has no mirrored fields, but its linked profile must still
            // exist and support a static BMC login when this form is saved.
            const ipmiUnsupported = externalAuthProfileUnsupportedReason(candidate.ipmiAuthProfileId ? ctx.core.getAuthProfile(candidate.ipmiAuthProfileId) : undefined, "ipmi");
            if (ipmiUnsupported) throw new Error(ipmiUnsupported);
            if (candidate.ipmiAuthProfileId !== undefined && ctx.core.getAuthProfile(candidate.ipmiAuthProfileId) === undefined) {
              throw new Error(MISSING_IPMI_AUTH_PROFILE_MESSAGE);
            }
            // REVIEW FINDING (P2, issue #48 PR-C, PR #65 Codex round 9) — the
            // gateway link's copy of the same after-the-fact-reference hazard the
            // `ipmiAuthProfileId` guard just above closes. `ipmiGatewayServerId`
            // names another server in the live set (see resolveIpmiGatewayServer);
            // if the user picked a gateway and then deleted THAT server while this
            // form sat open, formValuesToServer copies the stale select value
            // straight onto the record and it persists as a dangling id. The
            // deletion sweep in NexusCore.removeServer clears the reference on
            // every OTHER live server, but it cannot reach a value still sitting
            // in an already-open form — this is that path.
            //
            // Re-resolve against LIVE core state under the same lock every server
            // write takes, and DROP a submitted id that names no live server. This
            // is an EXISTENCE check only, exactly like the ipmiAuthProfileId guard:
            // a blank/unset stays undefined (formValuesToServer already produced
            // undefined), a live id is preserved, and a SELF-reference (id === this
            // server's own id) is already neutralized at the run site by
            // resolveIpmiGatewayServer, so only a NON-EXISTENT id is dropped here.
            //
            // A SILENT drop, not a Save rejection like the auth-profile guards:
            // Codex's two acceptable fixes ("re-resolve and drop" / "sweep on
            // delete") are both non-throwing, and the gateway link — unlike an SSH
            // profile — mirrors nothing into this form for the user to have lost.
            if (candidate.ipmiGatewayServerId !== undefined && ctx.core.getServer(candidate.ipmiGatewayServerId) === undefined) {
              candidate.ipmiGatewayServerId = undefined;
            }
            // Which submitted credentials are this user's own, and which the
            // stored record keeps — see preserveLinkedServerCredentials.
            const linked = preserveLinkedServerCredentials(existing, candidate, linkedProfile);
            // The endpoint key this save will write (undefined: no password-bearing proxy).
            const proxySecretKey = currentProxyPasswordSecretKey({ id: existing.id, proxy: formValuesToProxy(values) });
            // FINDING 1 (P2, baseline-before-vault-read review) — this
            // secret-capture await MUST run BEFORE the baseline snapshot
            // (liveRecord) below, and nothing may await between that
            // baseline capture and the addOrUpdateServer(updated) write
            // further down. nexus.server.rename and nexus.server.remove take
            // configMutationLock too, so neither commits against this server
            // id while THIS await is pending today; the ordering stays as
            // defence in depth against a writer that skips the lock (it is a
            // convention, not an invariant — see the FINDING 1 comment in
            // the catch block below). Previously
            // liveRecord was captured BEFORE this await: a rename landing
            // during it produced a stale liveRecord, and a subsequently
            // failed secret write rolled back onto that stale snapshot,
            // silently discarding the rename. Capturing liveRecord AFTER
            // this await settles — and keeping everything from liveRecord
            // through addOrUpdateServer synchronous, with no further await
            // in between — closes that gap entirely.
            const priorSecretValue = ctx.secretVault && proxySecretKey !== undefined ? await ctx.secretVault.get(proxySecretKey) : undefined;
            // FINDING 1 (P2, edit-rollback-staleness review) — capture the
            // LIVE record via ctx.core.getServer(existing.id), not the
            // form-open `existing` snapshot, and do it here — synchronously,
            // immediately after the vault-read above settles and
            // immediately before this generation's write lands. An edit or
            // deletion committed between form-open and this point (there is
            // no drift guard blocking that window; see below) means
            // `existing` can already be stale by the time we get here.
            // Rolling back to it on a failed secret write would silently
            // erase that intervening edit, or — if the record was deleted in
            // the meantime — resurrect a server the user just removed.
            // Capturing the live value immediately before the write it's
            // rolling back means the rollback always restores exactly what
            // this submission clobbered, not whatever was on screen when the
            // form opened (or whatever committed during the vault-read await
            // above).
            //
            // No drift guard: this deliberately does NOT block the edit
            // from proceeding when the live record differs from (or is
            // absent from) the form-open snapshot — last-writer-wins is
            // the existing behavior for the happy path too (addOrUpdateServer
            // unconditionally overwrites by id). Proceeding and relying on
            // the live-snapshot rollback below to undo cleanly on failure
            // is an accepted, intentional scope limit for this fix.
            const liveRecord = ctx.core.getServer(existing.id);
            // P1 — origin preservation (see the comment on `linked` above)
            // sources from `liveRecord`, captured immediately above, NOT
            // from the form-open `existing` snapshot: present → keep it,
            // stripped/absent (e.g. a Remove Source → Keep Servers that
            // landed while the form was open) → leave it absent. ADOPT 1 —
            // `formerlySynced` is carried across on identical terms; the
            // conditional spread is what keeps "absent stays absent" true for
            // both, rather than writing an explicit `undefined` key onto a
            // record that never had one.
            // P2-B (Codex) — the dormant SSH fields are restored from the LIVE
            // record, captured immediately above, NOT from the form-open
            // `existing` snapshot.
            //
            // WHY THESE AND NOT `preserveLinkedServerCredentials` one step up.
            // That helper deliberately sources from `existing` (see its doc): it
            // restores credentials the form RENDERED, so the form-open snapshot
            // is what the user's submission was composed against, and
            // last-writer-wins is the intended rule. These fields are the
            // opposite case — a telnet save never OFFERED them at all (hidden ⇒
            // disabled ⇒ absent from the submission), so the user expressed
            // nothing about them and the record should simply keep whatever it
            // currently holds.
            //
            // The failure that forced it: delete the linked auth profile while a
            // telnet edit form sits open. `removeAuthProfile`'s sweep clears the
            // link on the live record, but the stale snapshot still remembers it,
            // so saving RESURRECTED a dangling id — and nothing downstream
            // catches that, because the auth-profile rejection is keyed on
            // `candidate.authProfileId` and the hidden select produced no
            // candidate. Synchronous, so the "nothing may await between the
            // liveRecord capture and the write" rule above still holds.
            // #170 — an address typed onto a placeholder is the user's console
            // endpoint, recorded as such by carrying no stamp that describes an
            // endpoint: syncedHost/syncedPort (whose address the sync wrote) and
            // syncedProtocol (which transport it wrote). A real placeholder
            // carries none of the three (the addressless add writes none, and
            // the downgrade drops them), so this loses nothing there; a
            // hand-edited backup can still carry them, and either kind would
            // break the notice's promise below. A kept host/port stamp makes the
            // kept-address warning treat the stamped value as already seen. A
            // kept telnet stamp on a telnet record makes the protocol read as
            // sync-owned, so a device that prefers SSH has the sync read its SSH
            // endpoint — and the warning, which speaks only when the sync reads
            // the transport the record keeps (`keptHandAddressWarning`), then
            // names no telnet address at all. syncedUsername stays: it records
            // who wrote the username, picks no endpoint, and the auth
            // retro-apply rule reads it. Identity (source, device, deployment)
            // stays too. Keyed on the form-open placeholder, as the notice is: if
            // a sync gave the live record an address while the form sat open,
            // the typed value overrides it and the same holds. A copy, so the
            // live record is never mutated.
            let liveOrigin = liveRecord?.origin;
            if (liveOrigin !== undefined && gainsHandAddress) {
              liveOrigin = { ...liveOrigin };
              delete liveOrigin.syncedHost;
              delete liveOrigin.syncedPort;
              delete liveOrigin.syncedProtocol;
            }
            const routeChoice = values.proxyType === "none" ? values.inventoryProxyRouteChoice : undefined;
            const removedConcreteRoute = values.proxyType === "none" && liveRecord?.proxy !== undefined;
            if (liveOrigin !== undefined) {
              liveOrigin = applyInventoryProxyRouteChoice(liveOrigin, routeChoice, removedConcreteRoute);
            }
            const liveFormerlySynced = applyInventoryProxyRouteChoice(
              liveRecord?.formerlySynced,
              routeChoice,
              removedConcreteRoute
            );
            const changesHighlight = values.highlightProfileId !== undefined &&
              candidate.highlightProfileId !== existing.highlightProfileId;
            const updated: ServerConfig = {
              ...preserveDormantSshConfig(liveRecord ?? existing, linked),
              // An untouched picker should not restore its form-open selection
              // after a template changed the live record during the edit.
              highlightProfileId: changesHighlight ? candidate.highlightProfileId : liveRecord?.highlightProfileId,
              ...(liveOrigin !== undefined ? { origin: liveOrigin } : {}),
              ...(liveFormerlySynced !== undefined ? { formerlySynced: liveFormerlySynced } : {})
            };
            if (changesHighlight) keepManualHighlightSelection(updated);
            // FINDINGS 2+3 (P2, edit-rollback review) — addOrUpdateServer
            // enforces single ownership of openFileExplorerOnFirstConnect:
            // if `updated` enables the flag, it clears it from whichever
            // OTHER server currently holds it. Capture that displaced owner
            // (if any) BEFORE the write below lands, so a failed secret sync
            // can hand its flag back — otherwise a rolled-back edit still
            // leaves the displaced owner cleared.
            const displacedOwner = updated.openFileExplorerOnFirstConnect
              ? ctx.core.getSnapshot().servers.find((s) => s.openFileExplorerOnFirstConnect && s.id !== updated.id)
              : undefined;
            // FINDING (P2, edit-rollback reference-sharing review) — when
            // `updated` enables openFileExplorerOnFirstConnect,
            // addOrUpdateServer stores `updated` itself into the live
            // servers map (no clone — see its `next = server` branch), so
            // `updated` and ctx.core.getServer(existing.id) become THE SAME
            // object reference from the moment addOrUpdateServer's own
            // synchronous map-set runs — which is BEFORE it awaits the
            // repository write, i.e. before this call below even returns.
            // An in-place mutator (e.g. _renameFolderPath rewriting `.group`
            // on whatever object currently sits in the map) landing during
            // EITHER that pending persist or the pending secret write further
            // below would then mutate `updated` itself. Capturing the
            // DETACHED structural snapshot (cloneServerConfig) AFTER
            // addOrUpdateServer's await settles is too late — a mutation
            // that lands during addOrUpdateServer's own pending save is
            // already baked into the clone, so the "still owned by this
            // submission" check further below would trivially match no
            // matter what changed, comparing the live record to a copy of
            // itself. Capture the snapshot HERE, before the write is even
            // issued, so it reflects exactly what THIS submission set out to
            // write and nothing an intervening mutation could have touched —
            // mirroring the same fix already applied in
            // NexusCore.applyInventorySyncPlan (see cloneServerConfig's own
            // doc comment).
            const writtenSnapshot = cloneServerConfig(updated);
            await ctx.core.addOrUpdateServer(updated);
            try {
              // TELNET (Phase 0, MAJOR-4) — the vault half of the dormant SSH
              // config. The proxy controls are hidden on a telnet save, so the
              // submission carries no `proxyType` and this sync would read that
              // as "no proxy" and DELETE the stored proxy password. The record
              // keeps its proxy (see `preserveDormantSshConfig`), so deleting
              // the credential beside it would mean the SSH config came back on
              // a flip-back with a password silently missing. Skipped entirely
              // rather than passed different values: this submission expressed
              // nothing about the proxy, so there is nothing to sync.
              if (resolveServerProtocol(updated) !== "telnet") {
                await syncProxyPasswordSecret(ctx, updated.id, values);
              }
            } catch {
              // The record above just committed to the NEW generation, but
              // its proxy secret never did — left alone, the new record
              // would pair with the OLD password while the form reports
              // failure. Restore the LIVE pre-submit value captured above:
              // if a record existed live, put it back; if the record was
              // already gone (deleted mid-flight), remove the one this
              // submission just created rather than reviving anything. Both
              // are best-effort. A restore failure is reported honestly
              // (rather than retried or silently swallowed) since it means
              // the vault or the record no longer matches either
              // generation.
              //
              // FINDING 1 (P2, edit-rollback-race review) — nexus.server.rename
              // and nexus.server.remove take configMutationLock as this edit
              // does, so today neither can commit against this SAME server id
              // before this catch runs. The lock is a command-layer convention,
              // not an invariant, though, and this catch is only reached after
              // awaiting syncProxyPasswordSecret above — i.e. after the lock
              // body has already resumed from an await, never exclusive
              // against a caller that skips the lock. For such a caller an
              // unconditional restore here would erase a concurrent rename,
              // or resurrect a concurrent delete. Guard
              // it: only restore/remove when the CURRENT live record is
              // still structurally exactly what THIS submission's
              // addOrUpdateServer(updated) call wrote (serverConfigsEqual
              // against `writtenSnapshot`, the DETACHED clone captured
              // BEFORE that write was even issued — not the live `updated`
              // reference itself, which addOrUpdateServer may have stored
              // verbatim into the servers map when openFileExplorerOnFirstConnect
              // is enabled; comparing against that shared reference would
              // trivially "match" any in-place mutation applied to it in the
              // meantime, e.g. _renameFolderPath rewriting `.group`, and
              // silently undo a legitimate concurrent change).
              //
              // FINDING 2 (P2, edit-rollback-merge review) — if it differs,
              // something else already legitimately changed it since this
              // submission's own write — but that does NOT mean the whole
              // record should be left untouched. Skipping it wholesale used
              // to leave every field this now-rejected submission wrote
              // (e.g. a new proxy host/port) live, paired against whatever
              // the rollback below restores in the vault — a mismatched
              // pair. Instead, merge field-wise (mirrors
              // NexusCore.applyInventorySyncPlan's own rollback merge, see
              // mergeServerConfigFields' doc comment): a field the
              // concurrent change actually touched (current differs from
              // what THIS submission wrote) keeps its current value; every
              // other field falls back to `liveRecord` (the pre-submission
              // value), discarding this rejected submission's write for
              // that field. `liveRecord` undefined means this submission's
              // own write CREATED the record (no pre-submission state was
              // captured) — there is nothing to merge the concurrent change
              // onto, so the concurrently-mutated current record is kept
              // as-is, matching the same created-record exception in
              // NexusCore.applyInventorySyncPlan.
              try {
                const currentRecord = ctx.core.getServer(existing.id);
                if (currentRecord !== undefined) {
                  if (serverConfigsEqual(currentRecord, writtenSnapshot)) {
                    if (liveRecord) {
                      await ctx.core.addOrUpdateServer(liveRecord);
                    } else {
                      await ctx.core.removeServer(existing.id);
                    }
                  } else if (liveRecord) {
                    await ctx.core.addOrUpdateServer(mergeServerConfigFields(liveRecord, writtenSnapshot, currentRecord));
                  }
                  // else: created by this submission, then concurrently
                  // mutated — leave the concurrent mutation as-is.
                }
                // else: the record is gone for a reason other than this
                // generation's own rollback-eligible write (a concurrent
                // delete) — nothing to restore or merge onto.
              } catch {
                void vscode.window.showErrorMessage(
                  `Could not restore server "${existing.name}" to its previous settings after a failed save — re-check its record.`
                );
              }
              if (displacedOwner) {
                // Same concurrent-change rule as above, applied to the
                // displaced owner: if its live record is still exactly what
                // addOrUpdateServer(updated) left it (the captured record
                // with the flag cleared), hand the flag straight back.
                //
                // FINDING 2 (P2, displaced-owner-merge review) — if it's
                // since diverged (e.g. a concurrent rename of the displaced
                // owner), the old all-or-nothing check failed the
                // whole-record equality test and skipped the restore
                // entirely, leaving the flag cleared for good even though
                // nothing about THIS submission's rollback should depend on
                // fields the concurrent change touched. Restore ONLY the
                // flag onto whatever the displaced owner's CURRENT record
                // is, preserving every field the concurrent change touched,
                // unless:
                //  - the displaced owner was concurrently deleted
                //    (currentDisplaced is undefined) — nothing to restore
                //    the flag onto, or
                //  - some other server already holds the flag now (checked
                //    against the live snapshot, taken AFTER this
                //    submission's own record-rollback above has already
                //    run) — restoring here would violate the single-owner
                //    invariant addOrUpdateServer otherwise enforces.
                //
                // FINDING 1 (P2, current-flag-owner review) — the
                // currentFlagOwner check used to guard ONLY the divergent
                // (else) branch below, not the exact-match branch above it.
                // On the exact-match path, a concurrent command could have
                // enabled the flag on some OTHER server C while this
                // rollback was still pending — restoring it onto the
                // unchanged displaced owner B here would then silently clear
                // C's flag via addOrUpdateServer's single-owner enforcement,
                // even though B's restore has nothing to do with C's
                // legitimate, more recent change. Hoist the check so it
                // guards BOTH branches: skip the restore entirely whenever
                // another server currently holds the flag.
                try {
                  const currentDisplaced = ctx.core.getServer(displacedOwner.id);
                  if (currentDisplaced !== undefined) {
                    const currentFlagOwner = ctx.core.getSnapshot().servers.find((s) => s.openFileExplorerOnFirstConnect);
                    if (!currentFlagOwner) {
                      if (serverConfigsEqual(currentDisplaced, { ...displacedOwner, openFileExplorerOnFirstConnect: undefined })) {
                        await ctx.core.addOrUpdateServer({ ...displacedOwner, openFileExplorerOnFirstConnect: true });
                      } else {
                        await ctx.core.addOrUpdateServer({ ...currentDisplaced, openFileExplorerOnFirstConnect: true });
                      }
                    }
                  }
                  // else: the displaced owner was concurrently deleted —
                  // nothing to restore the flag onto.
                } catch {
                  void vscode.window.showErrorMessage(
                    `Could not restore the previous auto-open setting on "${displacedOwner.name}" after a failed save — re-check its settings.`
                  );
                }
              }
              // FINDING 3 (P2, orphaned-secret-on-concurrent-delete review)
              // — the record-rollback logic above correctly leaves a
              // concurrently-deleted server deleted (see its own "nothing to
              // restore or merge onto" branch a few lines up). Restoring the
              // prior secret value unconditionally here would then recreate
              // a proxy password for an id that no longer has a record — an
              // orphaned vault key that nexus.server.remove already cleaned
              // up when it deleted the server. Gate the restore on whether
              // the record is actually still present after the rollback
              // logic above has run: only store the prior value when it is;
              // otherwise make sure the vault key ends up deleted too
              // (best-effort, same treatment as the no-prior-value case).
              const recordStillPresentAfterRollback = ctx.core.getServer(existing.id) !== undefined;
              if (ctx.secretVault && proxySecretKey !== undefined) {
                try {
                  if (recordStillPresentAfterRollback && priorSecretValue !== undefined) {
                    await ctx.secretVault.store(proxySecretKey, priorSecretValue);
                    // FINDING 2 (P2, post-store-presence review) — belt-and-
                    // braces on top of nexus.server.remove now serializing
                    // its own mutation phase under this SAME
                    // configMutationLock (see that command's own comment):
                    // re-check the record's presence AFTER this store's
                    // await has settled, and best-effort delete the key it
                    // just wrote if the record has vanished in the meantime.
                    // Covers any FUTURE lock-free deleter that might still
                    // slip a removal in between the presence check above and
                    // this store landing — without this, that race would
                    // leave exactly the orphaned vault key (a secret with no
                    // record to pair it with) this whole rollback exists to
                    // avoid.
                    if (ctx.core.getServer(existing.id) === undefined) {
                      try {
                        await ctx.secretVault.delete(proxySecretKey);
                      } catch {
                        // best-effort — ignore
                      }
                    }
                  } else {
                    await ctx.secretVault.delete(proxySecretKey);
                  }
                } catch {
                  void vscode.window.showErrorMessage(
                    `Could not restore the previous proxy password for "${existing.name}" after a failed save — re-check its proxy credentials.`
                  );
                }
              }
              throw new Error(`Could not store proxy credentials for "${existing.name}" — changes were not saved.`);
            }
          }));
          if (ctx.core.isServerConnected(existing.id)) {
            void vscode.window.showInformationMessage(
              "Server profile updated. Existing sessions keep current connection settings until reconnect."
            );
          }
          // The user gave an addressless placeholder a host in the form (`existing`
          // was addressless, the saved record is not). A placeholder carries no
          // syncedHost/syncedPort stamp (and the save above drops any a hand-edited
          // backup left on one), so the sync reads this address as hand-typed
          // and keeps it (syncEngine.ts `syncOwnsHost`/`syncOwnsPort`): a
          // still-consoleless device does not blank it, a device that later
          // reports a different address does not replace it, and a status
          // refresh never touches it (`healSyncedConsolePorts` heals owned values
          // only, and skips an equal one without stamping it). The one way back is
          // an INVENTORY SYNC finding the source reporting a value exactly: that
          // component is re-stamped as sync-owned on its own (matrix row 5a).
          //
          // The notice STATES that rule and prescribes nothing. Whether the source
          // will ever report an address for this device cannot be known here —
          // an EVE-NG HTML5/VNC-only node never will, and the record does not say
          // which kind of placeholder it was — so an instruction to "set it to the
          // address the source reports" would be one some users can never carry
          // out (PR #171 review). The prescription lives in the sync plan instead
          // (`keptHandAddressWarning`, #170), which names an address of this
          // server's transport only once the source reports one — the one
          // moment it can be carried out — and the notice's last sentence says
          // where to look. It names the protocol because the sync does: it
          // reports only an address of the transport this server keeps, so for
          // a protocol set here that the device does not offer it reports
          // nothing, and an unqualified promise would be false. (The stamp drop
          // above is what makes the promise hold for either protocol.) An
          // information message, because nothing is lost: this is a hand-off,
          // not a hazard. (It used to be a warning promising a revert to a
          // placeholder — true before the stamps, #153.)
          if (gainsHandAddress) {
            const protocolName = candidate.protocol === "telnet" ? "telnet" : "SSH";
            void vscode.window.showInformationMessage(
              `You gave "${existing.name}" a console address by hand, and syncs and status refreshes leave it as you set it. Its inventory source takes over the host or the port only once an inventory sync finds it reporting that exact value. The sync's warnings name a different address only when it reads an endpoint for this server's protocol (${protocolName}); a different address from the other transport is not named because setting it would not hand the field back.`
            );
          }
        },
        onBrowse: browseForKey,
        onCreateInline: inlineAuthProfile.handleCreateInline,
        onAutofill: async (_key, value) => {
          const profile = ctx.core.getAuthProfile(value);
          // Stamped from the SAME lookup the mirror is built from, so what the
          // form is about to show and what Save checks against are one fact.
          // `undefined` for an id that resolves to nothing: the mirror answers
          // nothing either (WebviewFormPanel then suppresses the fillFields
          // round trip entirely), so this form is showing no profile's
          // credentials and a Save carrying that id is refused as missing.
          renderedAuthProfile = profile
            ? { id: profile.id, signature: authProfileOwnershipSignature(profile) }
            : undefined;
          return authProfileCredentialMirror(profile);
        }
      });
      inlineAuthProfile.attachPanel(panel);
    }),

    vscode.commands.registerCommand("nexus.server.remove", async (arg?: unknown) => {
      const server = toServerFromArg(ctx.core, arg) ?? (await pickServer(ctx.core));
      if (!server) {
        return;
      }
      // `server` is the LIVE record (getServer/toServerFromArg/pickServer all
      // return the map's own object, not a copy) — e.g. nexus.group.rename
      // mutates `server.group` on that same object in place. Snapshot it
      // structurally, BEFORE the first await (the confirmation modal below),
      // so an in-place mutation that lands while the modal or the lock wait
      // is pending can't silently drag the comparand along with it and make
      // the in-lock revalidation below compare a mutated record against
      // itself. Use this detached clone for the confirmation text too, so
      // what the user sees matches what gets compared.
      const confirmedSnapshot = cloneServerConfig(server);
      const confirm = await vscode.window.showWarningMessage(
        `Remove server "${confirmedSnapshot.name}" and disconnect all sessions?`,
        { modal: true },
        "Remove"
      );
      if (confirm !== "Remove") {
        return;
      }
      // FINDING 2 (P2, remove-mutation-race review) — this flow used to run
      // its whole teardown+delete sequence lock-free. A concurrent
      // nexus.server.edit rollback (see the edit-path comments above) can
      // hold a pending vault.store for THIS SAME server id — if this
      // remove's key deletion below completed first, then the rollback's
      // store landed AFTER, the record would already be gone but the vault
      // key would reappear: an orphaned secret with no record to pair it
      // with. Serializing this span under configMutationLock (the SAME
      // singleton the edit rollback and inventory sync/backup flows already
      // use) makes the two flows strictly ordered instead of interleaved —
      // this also closes the equivalent remove-vs-inventory-sync and
      // remove-vs-backup-capture races. `server` is already resolved above
      // and the confirmation modal has already settled, so nothing
      // interactive runs inside this span — only disconnect/teardown,
      // tunnel stops, vault deletions, and the final core.removeServer.
      //
      // FINDING (P1, remove-lock-picker-fallback review) — `server` was
      // resolved BEFORE the confirmation modal and before waiting to
      // acquire this very lock; either wait can be arbitrarily long, and a
      // concurrent flow (inventory sync, another remove) can delete this
      // same record in the meantime. The lock body used to call
      // disconnectServer(ctx, server.id) first thing, whose fallback
      // resolves the id through toServerFromArg -> core.getServer — if the
      // record is already gone that resolves to undefined and
      // disconnectServer falls through to an INTERACTIVE pickServer
      // quickpick, opened while HOLDING configMutationLock (blocking every
      // other mutation in the app) and risking disconnecting an unrelated
      // server the user happens to pick. Re-check presence as the very
      // first thing inside the lock and bail out with an info message if
      // the record is already gone — nothing left to remove. Teardown
      // itself now goes through teardownServerRuntime(ctx, server.id), the
      // id-only, never-prompting variant (see its own doc comment) that
      // already disposes this server's terminals, stops ALL of its active
      // tunnels unconditionally, and disconnects the pooled SSH connection
      // — the exact same three effects the old disconnectServer() call
      // plus this span's own duplicate tunnel-stop/sshPool.disconnect lines
      // produced between them, now performed exactly once.
      await configMutationLock.runExclusive(async () => {
        const currentRecord = ctx.core.getServer(server.id);
        if (!currentRecord) {
          void vscode.window.showInformationMessage(`Server "${confirmedSnapshot.name}" was already removed.`);
          return;
        }
        // FINDING (revalidation was presence-only) — a presence check alone
        // cannot tell "still the record the user confirmed" apart from "a
        // DIFFERENT record that a replace-mode import (or another writer
        // ahead of us in the lock queue) recreated under the same id" while
        // this confirm modal was open or this flow was waiting for the
        // lock. Compare structurally against the captured, DETACHED
        // `confirmedSnapshot` and abort — distinct from the already-removed
        // message — rather than tearing down/deleting credentials for/
        // removing a record the user never actually confirmed removing.
        // Comparing against `server` itself would be comparing the live map
        // object against itself — an in-place mutation (e.g.
        // nexus.group.rename touching server.group) updates both sides at
        // once and the check would pass despite the change.
        if (!serverConfigsEqual(currentRecord, confirmedSnapshot)) {
          // Says what happened AND what it cost — "nothing was removed" is the
          // load-bearing half after a destructive click — then names the next
          // step's object rather than a bare "try again". Worded identically to
          // its three siblings in the same refusal family (nexus.tunnel.remove,
          // nexus.serial.remove, nexus.localShell.remove) and to the auth
          // profile refusals in commands/authProfileCommands.ts and
          // ui/authProfileEditorPanel.ts, so the whole family reads as one
          // system: "<subject> changed while the confirmation was open —
          // nothing was <verb>. <Next step> again to review …".
          //
          // GENERIC by necessity here, more than anywhere else in the family:
          // this compares the WHOLE record structurally, so "changed" covers a
          // rename, a port edit, a proxy change, a folder move — naming any one
          // of them would be a guess.
          void vscode.window.showWarningMessage(
            `Server "${confirmedSnapshot.name}" changed while the confirmation was open — nothing was removed. ` +
              "Remove it again to review the current details."
          );
          return;
        }
        await teardownServerRuntime(ctx, server.id);
        if (ctx.secretVault) {
          await deleteServerSecrets(ctx.secretVault, server.id, { proxies: [server.proxy] });
        }
        await ctx.core.removeServer(server.id);
      });
    }),

    vscode.commands.registerCommand("nexus.server.connect", async (...args: unknown[]) => {
      const [arg, selection] = args;
      if (arg instanceof ServerTreeItem && Array.isArray(selection) && selection.length > 1 && selection.includes(arg)) {
        if (!selection.every((item): item is ServerTreeItem => item instanceof ServerTreeItem)) {
          void vscode.window.showWarningMessage("Select only network device profiles to connect them together.");
          return;
        }
        if (selection.some((item) => !ctx.core.getServer(item.server.id))) {
          void vscode.window.showWarningMessage("A selected profile no longer exists. Select the profiles again.");
          return;
        }
        await Promise.all(selection.map((item) => connectServer(ctx, item.server.id, { allowAutoFileExplorer: false, noPickerFallback: true })));
        return;
      }
      await connectServer(ctx, arg, { offerQuickConnect: args.length === 0 });
    }),
    vscode.commands.registerCommand("nexus.server.testConnection", (arg?: unknown) => testServerConnection(ctx, arg)),
    vscode.commands.registerCommand("nexus.server.disconnect", (arg?: unknown) => disconnectServer(ctx, arg)),
    vscode.commands.registerCommand("nexus.server.runWithScript", (arg?: unknown) => connectAndRunScript(ctx, arg)),

    vscode.commands.registerCommand("nexus.server.copyInfo", async (arg?: unknown) => {
      const server = toServerFromArg(ctx.core, arg) ?? (await pickServer(ctx.core));
      if (!server) {
        return;
      }
      // Issue #48 — the BMC address rides along when there is one: whoever is
      // copying connection details to paste into a ticket or a shell wants it
      // too, and it is otherwise only visible behind the form's Advanced section.
      const ipmiHost = typeof server.ipmiHost === "string" ? server.ipmiHost.trim() : "";
      // TELNET (Phase 0, MINOR-4) — a telnet server has no username, so the
      // `user@` prefix is dropped rather than emitted empty: `@10.0.0.1:23` is
      // not an address anyone can paste into a ticket or a shell. Keyed on the
      // VALUE, not the protocol, so a blank username reads the same whatever put
      // it there.
      const account = typeof server.username === "string" && server.username.trim() !== ""
        ? serverAccountPrefixForDisplay(server, server.authProfileId ? ctx.core.getAuthProfile(server.authProfileId) : undefined)
        : "";
      // P3-2 (Fable) — an addressless placeholder has no console address, so the
      // `host:port` half renders the nonsense ":0". Head with "(no console address)"
      // (and drop the `user@` prefix, which reads as an address it is not) while
      // still carrying the BMC line below — often the only usable address.
      const endpointLine = server.addressless === true ? "(no console address)" : `${account}${server.host}:${server.port}`;
      const info = `${endpointLine}${ipmiHost ? `\nIPMI/BMC: ${ipmiHost}` : ""}`;
      await vscode.env.clipboard.writeText(info);
      void vscode.window.showInformationMessage(`Copied: ${info.replace(/\n/g, "  ")}`);
    }),

    vscode.commands.registerCommand("nexus.server.duplicate", async (arg?: unknown) => {
      const server = toServerFromArg(ctx.core, arg) ?? (await pickServer(ctx.core));
      if (!server) {
        return;
      }
      // P2-1 (Fable) — refuse duplicating an addressless placeholder. A duplicate
      // strips `origin` (see below), so the copy would be a MANUAL addressless
      // record — an invariant violation: `addressless` exists only for synced
      // placeholders. No sync would ever upgrade it (no origin), and its connect
      // refusal directs the user to a known endpoint they can add by hand. The
      // duplicate has no source link to sync, and stripping the flag instead would
      // leave an empty host that fails validation, so refusing is the only coherent
      // answer.
      if (server.addressless === true) {
        void vscode.window.showInformationMessage(
          `"${server.name}" has no console address, so it can't be duplicated. If you know a reachable endpoint, edit its Host, Port and connection settings first.`
        );
        return;
      }
      // F6 — a duplicate of a synced server is a manual server: keeping `origin`
      // would make the copy compete with the original for the SAME deterministic
      // id on the next sync (both share externalId, but only one id can win it).
      //
      // ADOPT 1 — `formerlySynced` is dropped by exactly that reasoning, one
      // step further along: the marker is the adoption key, so a copy carrying
      // it hands a re-added source TWO candidates for one device (same
      // providerId, same externalId, and — a spread copy keeps host/port — the
      // same endpoint corroboration). That is the ambiguity the sync engine
      // resolves by adopting NEITHER and warning, so duplicating a kept server
      // would cost the ORIGINAL its adoption too, silently, until the user
      // deletes the copy. And it is the governing rule besides: a server the
      // user made by hand is never adoptable, and a duplicate is made by hand.
      const copy = {
        ...server,
        id: randomUUID(),
        name: `${server.name} (copy)`,
        openFileExplorerOnFirstConnect: undefined,
        origin: undefined,
        formerlySynced: undefined
      };
      // #84 P1 (serialization audit) — addOrUpdateServer persists a FULL server
      // snapshot, so even adding a fresh copy must serialize under
      // configMutationLock: a lock-free add captured its snapshot could commit
      // after a concurrent port-heal and revert the heal on an UNRELATED server.
      await configMutationLock.runExclusive(() => ctx.core.addOrUpdateServer(copy));
    }),

    vscode.commands.registerCommand("nexus.server.rename", async (arg?: unknown) => {
      const server = toServerFromArg(ctx.core, arg) ?? (await pickServer(ctx.core));
      if (!server) {
        return;
      }
      const newName = await vscode.window.showInputBox({
        title: "Rename Server",
        value: server.name,
        prompt: "Enter new name",
        validateInput: (value) => (value.trim() ? null : "Name cannot be empty")
      });
      if (!newName || newName.trim() === server.name) {
        return;
      }
      const trimmedName = newName.trim();
      // #84 P1 (Codex) — serialize under configMutationLock like every other
      // server writer, and RE-READ the live record inside the lock, applying ONLY
      // the name. `server` was captured before the input box opened; a background
      // status-refresh port-heal (or any concurrent write) may have replaced the
      // live host/port/stamps since. Committing the form-captured full snapshot
      // would revert the heal and point the next connect at the stale console
      // port — a data-loss race the heal's own lock cannot close from its side.
      // rename holds no lock of its own and runs after the input box resolves, so
      // there is no re-entrancy / interactive-UI-under-lock hazard.
      await configMutationLock.runExclusive(async () => {
        const live = ctx.core.getServer(server.id);
        if (!live || live.name === trimmedName) {
          return; // removed, or already renamed to this value, while the box was open
        }
        // #84 P2-1 (Codex) — BAIL if a CONCURRENT rename changed the name to some
        // OTHER value while this input box was open: the live name no longer
        // matches what this prompt started from (`server.name`), so writing
        // `trimmedName` would overwrite the newer rename with a decision made
        // against a stale name. (The port-heal re-read above is safe to keep —
        // host/port are not the field this prompt owns — but a name that moved out
        // from under the prompt means the prompt is stale.)
        if (live.name !== server.name) {
          return;
        }
        await ctx.core.addOrUpdateServer({ ...live, name: trimmedName });
      });
    }),

    vscode.commands.registerCommand("nexus.group.rename", async (arg?: unknown) => {
      if (!(arg instanceof FolderTreeItem)) {
        return;
      }
      const oldPath = arg.folderPath;
      const currentName = folderDisplayName(oldPath);
      const newName = await vscode.window.showInputBox({
        title: "Rename Folder",
        value: currentName,
        prompt: "Enter new folder name",
        validateInput: (value) => {
          const trimmed = value.trim();
          if (!trimmed) {
            return "Folder name cannot be empty";
          }
          if (trimmed.includes("/")) {
            return "Folder name cannot contain '/'";
          }
          return null;
        }
      });
      if (!newName || newName.trim() === currentName) {
        return;
      }
      // #84 P1 (Codex, serialization audit) — a folder rename rewrites `group` on
      // every server in the subtree and persists a FULL server snapshot; serialize
      // it under configMutationLock like every other writer so a concurrent
      // background port-heal (or edit/remove/sync) cannot interleave and clobber
      // the folder move or have its own port write reverted. `renameFolder` reads
      // and mutates the live server map inside the lock, so no stale snapshot is
      // captured. The input box has already resolved — no UI is held under the lock.
      await configMutationLock.runExclusive(() => ctx.core.renameFolder(oldPath, newName.trim()));
    }),

    vscode.commands.registerCommand("nexus.group.connect", async (arg?: unknown) => {
      if (!(arg instanceof FolderTreeItem)) {
        return;
      }
      const folderPath = arg.folderPath;
      const servers = ctx.core
        .getSnapshot()
        .servers.filter((s) => s.group === folderPath && !s.isHidden);
      // P3-3 (Fable) — skip addressless placeholders in the sweep rather than let
      // connectServer pop its "no console address" info message once PER node. An
      // EVE lab folder is mostly stopped nodes (the documented common case), so the
      // per-node path is a popup storm. Disclose them once, in aggregate, instead.
      const addresslessInGroup = servers.filter((s) => s.addressless === true);
      for (const server of servers) {
        if (server.addressless === true) {
          continue;
        }
        void connectServer(ctx, server.id, { allowAutoFileExplorer: false });
      }
      if (addresslessInGroup.length > 0) {
        const count = addresslessInGroup.length;
        void vscode.window.showInformationMessage(
          `${count} ${count === 1 ? "server has" : "servers have"} no console address and ${count === 1 ? "was" : "were"} skipped. If you know a reachable endpoint, edit its profile's Host, Port and connection settings. Re-sync the source if it later reports an address.`
        );
      }
    }),

    vscode.commands.registerCommand("nexus.group.disconnect", async (arg?: unknown) => {
      if (!(arg instanceof FolderTreeItem)) {
        return;
      }
      const folderPath = arg.folderPath;
      const servers = ctx.core
        .getSnapshot()
        .servers.filter((s) => s.group === folderPath && !s.isHidden);
      for (const server of servers) {
        await disconnectServer(ctx, server.id);
      }
    }),

    vscode.commands.registerCommand("nexus.server.deployKey", async (arg?: unknown) => {
      const server = toServerFromArg(ctx.core, arg) ?? (await pickServer(ctx.core));
      if (!server) {
        return;
      }
      // TELNET (Phase 0) — there is no authorized_keys on the far side of a
      // telnet session, and the deploy itself runs over SSH.
      const addresslessDeploy = addresslessUnavailableMessage(server);
      if (addresslessDeploy) {
        void vscode.window.showWarningMessage(addresslessDeploy);
        return;
      }
      const unsupported = telnetUnsupportedMessage(server, "Deploy SSH Key");
      if (unsupported) {
        void vscode.window.showWarningMessage(unsupported);
        return;
      }

      const captured = cloneServerConfig(server);
      const sourceIdentity = JSON.stringify(authProfileConnectionIdentity(server.authProfileId ? ctx.core.getAuthProfile(server.authProfileId) : undefined));
      const stillSupported = (): boolean => {
        const live = ctx.core.getServer(captured.id);
        const profile = live?.authProfileId ? ctx.core.getAuthProfile(live.authProfileId) : undefined;
        const reason = live ? keyDeploymentUnavailableReason(live, profile) : "The server no longer exists. Nothing was deployed.";
        if (reason) { void vscode.window.showWarningMessage(reason); return false; }
        if (!live || live.authProfileId !== captured.authProfileId || !sameConnectionIdentity(live, captured) ||
          JSON.stringify(authProfileConnectionIdentity(profile)) !== sourceIdentity) {
          void vscode.window.showWarningMessage("The SSH credential source or connection target changed. Re-run Deploy SSH Key to review the current details.");
          return false;
        }
        return true;
      };
      if (!stillSupported()) return;

      const sshDir = defaultSshDir();
      let selectedKey: SelectedDeployKey | undefined;
      try {
        selectedKey = await pickKeyForDeployment(sshDir, stillSupported);
      } catch (error: any) {
        const message = error instanceof Error ? error.message : String(error);
        void vscode.window.showErrorMessage(`Key selection failed: ${message}`);
        return;
      }
      if (!selectedKey || !stillSupported()) {
        return;
      }
      const { publicKeyPath, privateKeyPath } = selectedKey;

      let pubKeyContent: string;
      try {
        pubKeyContent = await readFile(publicKeyPath, "utf-8");
      } catch (error: any) {
        const message = error instanceof Error ? error.message : String(error);
        void vscode.window.showErrorMessage(`Cannot read public key: ${message}`);
        return;
      }
      if (!stillSupported()) return;

      // #84 P2-2 (Codex) — the EFFECTIVE username the key was authorized for, as
      // of THIS connection: for a profile-linked server it comes from the linked
      // profile, which can change while the deploy/prompt is open. Captured BEFORE
      // the deploy — this is the account `sshFactory.connect(server)` below
      // installs the key for — so the conversion can later abort if the live
      // record's effective username no longer matches it (the stored field would
      // be identical — blank/profile-linked — and miss the change).
      const deployedEffectiveUsername = resolveEffectiveUsername(ctx.core, server);

      let connection: import("../services/ssh/contracts").SshConnection | undefined;
      try {
        const deployResult = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Deploying key to ${server.name}...`,
            cancellable: false,
          },
          async () => {
            if (!stillSupported()) throw new Error("The SSH credential source changed before deployment.");
            connection = await ctx.sshFactory.connect(server);
            if (!stillSupported()) throw new Error("The SSH credential source changed before deployment.");
            return deployPublicKeyToRemote(connection, pubKeyContent);
          },
        );

        const conversionMode = await pickDeployConversionMode(server.name, deployResult.alreadyDeployed);
        if (!conversionMode) {
          return;
        }
        if (!stillSupported()) return;

        // #84 P1/P2 (Codex, serialization audit) — `server` was captured BEFORE
        // the key deployment (a withProgress connect) and the conversion prompt,
        // both long awaits during which a concurrent writer can replace the live
        // record. Serialize the conversion write under configMutationLock, and
        // inside the lock REVALIDATE the connection IDENTITY: the key physically
        // landed on the captured endpoint, so converting is only correct if the
        // live record still points at that endpoint. If it moved (host/port/proxy/
        // username edit, or a replace-import reusing the id) — or the record was
        // removed — ABORT rather than switch a box that never received the key to
        // key auth. When it still matches, build from the LIVE record so any
        // NON-identity concurrent edit (name, group, …) is preserved. Acquired
        // AFTER the interactive prompts.
        if (conversionMode === "standalone") {
          // #84 P2-1 (Codex) — the password cleanup + "switched to key auth"
          // announcement must run ONLY when the conversion actually SUCCEEDED. On
          // abort, the `return` exits just the mutex callback, so `converted` is
          // propagated out to gate the cleanup — otherwise a still-password-auth
          // (or replacement) record would have its stored password offered for
          // deletion under a false announcement.
          let converted = false;
          await configMutationLock.runExclusive(async () => {
            const live = ctx.core.getServer(server.id);
            if (!stillSupported() || !live || !isSameKeyDeployTarget(ctx.core, live, server, deployedEffectiveUsername)) {
              void vscode.window.showWarningMessage(
                `${server.name}'s connection target changed during key deployment; not switching to key authentication — re-run Deploy SSH Key.`
              );
              return;
            }
            await ctx.core.addOrUpdateServer(buildStandaloneKeyServer(live, deployedEffectiveUsername, privateKeyPath));
            converted = true;
          });
          if (converted) {
            await maybeRemoveStoredPasswordAfterKeyConversion(ctx, server);
          }
          return;
        }

        const profile = await pickOrCreateKeyAuthProfile(ctx, deployedEffectiveUsername, privateKeyPath, stillSupported);
        if (!profile) {
          return;
        }
        let converted = false;
        await configMutationLock.runExclusive(async () => {
          const live = ctx.core.getServer(server.id);
          if (!stillSupported() || !live || !isSameKeyDeployTarget(ctx.core, live, server, deployedEffectiveUsername)) {
            void vscode.window.showWarningMessage(
              `${server.name}'s connection target changed during key deployment; not switching to key authentication — re-run Deploy SSH Key.`
            );
            return;
          }
          // The destination picker carries an id, not authority to reuse its
          // stale credentials. Resolve and match it inside the same write lock.
          const currentDestination = ctx.core.getAuthProfile(profile.id);
          if (!currentDestination || !keyAuthProfileMatches(currentDestination, deployedEffectiveUsername, privateKeyPath)) {
            void vscode.window.showWarningMessage("The selected key auth profile changed or was removed. Nothing was switched. Re-run Deploy SSH Key to choose a matching stored key profile.");
            return;
          }
          await ctx.core.addOrUpdateServer(buildProfileLinkedKeyServer(live, deployedEffectiveUsername, privateKeyPath, currentDestination.id));
          converted = true;
        });
        if (converted) {
          await maybeRemoveStoredPasswordAfterKeyConversion(ctx, server);
        }
      } catch (err: any) {
        void vscode.window.showErrorMessage(`Deploy failed: ${err?.message ?? err}`);
      } finally {
        connection?.dispose();
      }
    })
  ];
}
