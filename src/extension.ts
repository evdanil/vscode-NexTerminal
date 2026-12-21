import { resolveSessionLogDirectory } from "./logging/sessionLogPaths";
import * as path from "node:path";
import * as vscode from "vscode";
import { registerFileCommands } from "./commands/fileCommands";
import { registerCwdSyncCommands, FOLLOW_TERMINAL_STATE_KEY } from "./commands/cwdSyncCommands";
import { registerScriptCommands } from "./commands/scriptCommands";
import { closeSerialProfileTerminals, registerSerialCommands } from "./commands/serialCommands";
import { SerialSendCommands } from "./commands/serialSendCommands";
import { SerialSendPanel, createSerialSendPreferences } from "./ui/serialSendPanel";
import { closeLocalShellProfileTerminals, registerLocalShellCommands } from "./commands/localShellCommands";
import { registerNetworkServerCommands, stopRunningNetworkServices } from "./commands/networkServerCommands";
import { registerNetworkServerProfileCommands } from "./commands/networkServerProfileCommands";
import { registerNetworkServerTransferCommands } from "./commands/networkServerTransferCommands";
import { NetworkServerManager } from "./services/networkServers/networkServerManager";
import { NetworkServerTreeProvider } from "./ui/networkServerTreeProvider";
import { registerLocalServerCommands, stopLocalServerForRemoval } from "./commands/localServerCommands";
import { registerServerCommands, teardownServerRuntime } from "./commands/serverCommands";
import { QuickConnectCommands } from "./commands/quickConnectCommands";
import { registerServerMacroCommands } from "./commands/serverMacroCommands";
import { registerBmcCommands } from "./commands/bmcCommands";
import { registerTunnelCommands } from "./commands/tunnelCommands";
import { configMutationLock } from "./services/configMutationLock";
import { ScriptRuntimeManager } from "./services/scripts/scriptRuntimeManager";
import { TerminalRegistry } from "./services/terminal/terminalRegistry";
import { CwdTracker } from "./services/terminal/cwdTracker";
import { CwdSyncCoordinator } from "./services/sftp/cwdSyncCoordinator";
import type { CwdSyncState } from "./services/sftp/cwdSyncCoordinator";
import { detectOrphanNexusTerminals } from "./services/terminal/orphanDetect";
import { maybeOfferSshConfigImport } from "./services/import/sshConfigImportOffer";
import { migrateHighlightRulesGlobalSetting } from "./services/terminal/highlightRuleMigration";
import { wireViewVisibility } from "./services/terminal/viewVisibilityWiring";
import { startInventoryStatusPoll } from "./services/inventory/inventoryStatusPoll";
import { migrateGlobalStatusPollSetting } from "./services/inventory/statusPollSettingMigration";
import { InventoryStatusDecorationProvider } from "./ui/inventoryStatusDecorationProvider";
import { registerTerminalTabCommands } from "./commands/terminalTabCommands";
import type { CommandContext, LocalShellTerminalMap, LocalServerTerminalMap, SerialTerminalMap, ServerTerminalMap, SessionTerminalMap } from "./commands/types";
import { LocalServerManager, wireLocalServerTerminalCloseListener } from "./services/local/localServerManager";
import { NexusCore } from "./core/nexusCore";
import { TerminalLoggerFactory, type LoggerRotationOptions } from "./logging/terminalLogger";
import { flushSessionTranscripts } from "./logging/sessionTranscriptLogger";
import { SerialSidecarManager } from "./services/serial/serialSidecarManager";
import { buildPortReleaseFailedMessage } from "./services/serial/portReleaseNotice";
import { NexusFileSystemProvider, NEXTERM_SCHEME } from "./services/sftp/nexusFileSystemProvider";
import { registerEditAsRootHint } from "./services/sftp/editAsRootHint";
import { SftpService } from "./services/sftp/sftpService";
import { SudoElevationBroker } from "./services/sftp/sudoElevationBroker";
import { proxyPasswordSecretKey } from "./services/ssh/silentAuth";
import { createSshCredentialRuntime } from "./services/ssh/sshCredentialRuntime";
import { registerExternalCredentialCommands } from "./commands/externalCredentialCommands";
import { KeySerializedSecretVault } from "./services/ssh/keySerializedSecretVault";
import { migrateLegacyProxyPasswords } from "./services/ssh/proxyPasswordKeys";
import { Ssh2Connector } from "./services/ssh/ssh2Connector";
import { sshAgentResolver } from "./services/ssh/sshAgentSettings";
import { VscodeHostKeyVerifier } from "./services/ssh/vscodeHostKeyVerifier";
import { VscodePasswordPrompt } from "./services/ssh/vscodePasswordPrompt";
import { VscodeSecretVault } from "./services/ssh/vscodeSecretVault";
import { MacroAutoTrigger } from "./services/macroAutoTrigger";
import { TerminalHighlighter } from "./services/terminalHighlighter";
import { HighlightProfileService } from "./services/terminal/highlightProfileService";
import { readHighlightCatalog } from "./services/terminal/highlightProfileSettings";
import { VscodeMacroStore } from "./storage/vscodeMacroStore";
import { setActiveMacroStore } from "./macroSettings";
import { VscodeConfigRepository } from "./storage/vscodeConfigRepository";
import { VscodeTunnelRegistryStore } from "./storage/vscodeTunnelRegistryStore";
import { handleTunnelStopped, stopTunnelsForShutdown, TunnelRegistrySync } from "./services/tunnel/tunnelRegistrySync";
import { FileExplorerTreeProvider } from "./ui/fileExplorerTreeProvider";
import { createCollapsedFolderState } from "./ui/collapsedFolderState";
import { createResetGenerationGuard } from "./storage/resetGeneration";
import { resetLiveViewState, resumeLiveViewState } from "./ui/viewStateReset";
import { FolderTreeItem, NexusTreeProvider } from "./ui/nexusTreeProvider";
import { ScriptCodeLensProvider } from "./ui/scriptCodeLensProvider";
import { ScriptTreeProvider } from "./ui/scriptTreeProvider";
import { SettingsTreeProvider } from "./ui/settingsTreeProvider";
import { registerAboutView } from "./ui/aboutView";
import { TunnelTreeProvider, formatTunnelRoute } from "./ui/tunnelTreeProvider";
import { clamp } from "./utils/helpers";
import { readBoundedNumber } from "./utils/boundedConfig";
import { createCoalescedInvoker } from "./utils/coalescedInvoker";
import {
  applyActiveEditorChange,
  applyActiveTerminalChange,
  clearTrackedSessionActivity,
  focusSessionTerminal,
  type SessionTerminalType,
  type TerminalFocusChangeOptions
} from "./utils/sessionTerminalFocus";
import { resolveScriptSessionForTerminal, resolveSessionForTerminal } from "./utils/terminalSessionLookup";
import { registerSettingsCommands } from "./commands/settingsCommands";
import { SettingsPanel } from "./ui/settingsPanel";
import { registerConfigCommands } from "./commands/configCommands";
import { getBoundMacroShortcuts, onDidChangeMacroShortcuts, registerMacroCommands, updateMacroContext } from "./commands/macroCommands";
import { createFocusedSendBoxMacroTarget, createSerialMacroNewlineLookup, createSerialMacroTargetResolver } from "./commands/serialMacroTarget";
import { registerProfileCommands } from "./commands/profileCommands";
import { registerAuthProfileCommands } from "./commands/authProfileCommands";
import { registerDeviceTemplateCommands } from "./commands/deviceTemplateCommands";
import { registerSavedFilterCommands } from "./commands/savedFilterCommands";
import { registerInventoryCommands, type InventoryRuntimeTeardown } from "./commands/inventoryCommands";
import { InventoryProviderRegistry } from "./services/inventory/providerRegistry";
import { createBuiltInProviders } from "./services/inventory/builtInProviders";
import { createContainerlabActivationController } from "./services/inventory/containerlabActivation";
import { createContainerlabExecutor } from "./services/inventory/containerlabRuntime";
import { createContainerlabProcessRunner } from "./services/inventory/containerlabProcessRunner";
import { createContainerlabSshRunner } from "./services/inventory/containerlabSshRunner";
import { statusPollSources } from "./services/inventory/statusPollSources";
import { VscodeContainerlabApprovalStore } from "./storage/vscodeContainerlabApprovalStore";
import { createNexusExtensionApi, type NexusExtensionApi } from "./services/inventory/publicApi";
import { isTunnelStartCurrent, resolveTunnelConnectionMode, startTunnel } from "./commands/tunnelCommands";
import { MacroTreeItem, MacroTreeProvider } from "./ui/macroTreeProvider";
import { buildMacroProfileInputsFromSnapshot } from "./ui/macroProfileOptions";
import { VscodeColorSchemeStorage } from "./storage/vscodeColorSchemeStorage";
import { ColorSchemeService } from "./services/colorSchemeService";
import { TerminalAppearancePanel } from "./ui/terminalAppearancePanel";
import { tryRegisterResourceLabelFormatter } from "./services/sftp/resourceLabelFormatter";
import type { ServerConfig } from "./models/config";
import type { SftpServiceConfig } from "./services/sftp/sftpService";
import type { SshConnectionOptions } from "./services/ssh/ssh2Connector";
import { resolveScriptMaxRuntimeMs } from "./services/scripts/maxRuntime";
import { ALL_PASSTHROUGH_KEYS, sanitizePassthroughKeys } from "./services/terminal/passthroughKeys";
import { planSkipShellRepair } from "./services/terminal/skipShellRepair";
import { detectMacroKeybindingBlockers, SKIP_SHELL_BLOCKER } from "./services/terminal/macroKeybindingBlockers";
import { getMacros } from "./macroSettings";
import { SettingsGuardController, targetToScope } from "./services/terminal/settingsGuardController";
import { recordNexusConfigWrite } from "./services/terminal/settingsWriteRegistry";
import { createNexusUriHandler } from "./uri/nexusUriHandler";

const MACRO_SKIP_SHELL_COMMANDS = ["nexus.macro.run", "nexus.macro.runBinding"];
/** Set during activate(); lets repairMacroKeybindings mark its writes as Nexus-own. */
let activeSettingsGuard: SettingsGuardController | undefined;
let pendingTunnelShutdown: Promise<void> | undefined;
const COLLAPSED_FOLDERS_KEY = "nexus.ui.collapsedFolders";
// §4.10 — a SEPARATE key from the Hub's, so macro-folder collapse state never
// collides with the Connectivity Hub's folder-of-the-same-name collapse state.
const MACRO_COLLAPSED_FOLDERS_KEY = "nexus.macros.ui.collapsedFolders";

function readTerminalOutputTrace(): boolean {
  return vscode.workspace.getConfiguration("nexus.logging").get<boolean>("terminalOutputTrace", false);
}

/**
 * Cached value of `nexus.logging.terminalOutputTrace`, refreshed by the
 * configuration listener in `activate()`.
 *
 * It is read once per received chunk, on the terminal's hot path — far too
 * often to go through `getConfiguration()` each time, which is the whole point
 * of the setting. Caching also means the flag reads as a single property load
 * in the overwhelmingly common case where the trace is off.
 */
let terminalOutputTraceEnabled = false;

function resolveLogRotationOptions(): LoggerRotationOptions {
  const loggingConfig = vscode.workspace.getConfiguration("nexus.logging");
  const maxFileSizeMb = clamp(Math.floor(loggingConfig.get<number>("maxFileSizeMb", 10)), 1, 1024);
  const maxRotatedFiles = clamp(Math.floor(loggingConfig.get<number>("maxRotatedFiles", 1)), 0, 99);
  return {
    maxFileSizeBytes: maxFileSizeMb * 1024 * 1024,
    maxRotatedFiles
  };
}

/**
 * Repair VS Code settings so macro shortcuts reach the extension.
 * Three settings are patched:
 *  1. terminal.integrated.commandsToSkipShell — our commands must be in the list;
 *     orphaned `nexus.macro.slot` entries (from v2.3.1–v2.8.27) are also removed here.
 *     NOTE: `nexus.macro.slot` remains a registered back-compat command alias — only
 *     its skip-shell registration is cleaned up, the command itself stays active.
 *  2. terminal.integrated.sendKeybindingsToShell — must be false so the shell doesn't swallow shortcuts
 *  3. window.enableMenuBarMnemonics — must be false so Alt+letter shortcuts don't open menus (Linux/Windows)
 *
 * All config.update() calls are awaited sequentially to avoid races.
 */
async function repairMacroKeybindings(): Promise<void> {
  // --- 1. commandsToSkipShell ---
  const termConfig = vscode.workspace.getConfiguration("terminal.integrated");
  const inspect = termConfig.inspect<string[]>("commandsToSkipShell");
  const effective = termConfig.get<string[]>("commandsToSkipShell", []);

  // planSkipShellRepair handles: dropping nexus.macro.slot orphans, appending missing
  // commands, and the global-fallback write when no user-level override exists.
  const levels: Array<{ value: string[] | undefined; target: vscode.ConfigurationTarget }> = [
    { value: inspect?.globalValue, target: vscode.ConfigurationTarget.Global },
    { value: inspect?.workspaceValue, target: vscode.ConfigurationTarget.Workspace },
    { value: inspect?.workspaceFolderValue, target: vscode.ConfigurationTarget.WorkspaceFolder },
  ];

  const writes = planSkipShellRepair(levels, effective, MACRO_SKIP_SHELL_COMMANDS);
  for (const { target, value } of writes) {
    // "global-fallback" maps to ConfigurationTarget.Global (same write; different label for clarity)
    const configTarget = target === "global-fallback"
      ? vscode.ConfigurationTarget.Global
      : target;
    activeSettingsGuard?.recordOwnWrite(targetToScope(configTarget), value);
    await termConfig.update("commandsToSkipShell", value, configTarget);
  }

  // --- 2. sendKeybindingsToShell ---
  // When true the terminal shell receives matched keybindings before VS Code, swallowing macro shortcuts.
  const sendInspect = termConfig.inspect<boolean>("sendKeybindingsToShell");
  if (sendInspect?.globalValue === true) {
    recordNexusConfigWrite("terminal.integrated.sendKeybindingsToShell", false, Date.now());
    await termConfig.update("sendKeybindingsToShell", false, vscode.ConfigurationTarget.Global);
  } else if (sendInspect?.globalValue === undefined && termConfig.get<boolean>("sendKeybindingsToShell") === true) {
    recordNexusConfigWrite("terminal.integrated.sendKeybindingsToShell", false, Date.now());
    await termConfig.update("sendKeybindingsToShell", false, vscode.ConfigurationTarget.Global);
  }

  // --- 3. enableMenuBarMnemonics ---
  // When true (default on Linux/Windows) Alt+letter opens the menu bar, e.g. Alt+S → Selection menu.
  const winConfig = vscode.workspace.getConfiguration("window");
  const mnemonicInspect = winConfig.inspect<boolean>("enableMenuBarMnemonics");
  if (mnemonicInspect?.globalValue === true) {
    recordNexusConfigWrite("window.enableMenuBarMnemonics", false, Date.now());
    await winConfig.update("enableMenuBarMnemonics", false, vscode.ConfigurationTarget.Global);
  } else if (mnemonicInspect?.globalValue === undefined && winConfig.get<boolean>("enableMenuBarMnemonics") === true) {
    recordNexusConfigWrite("window.enableMenuBarMnemonics", false, Date.now());
    await winConfig.update("enableMenuBarMnemonics", false, vscode.ConfigurationTarget.Global);
  }
}

async function confirmAndRepairMacroKeybindings(): Promise<void> {
  const picked = await vscode.window.showWarningMessage(
    "Update global VS Code terminal/menu settings so Nexus macro keybindings reach the extension?",
    { modal: true },
    "Fix Keybindings"
  );
  if (picked !== "Fix Keybindings") return;
  await repairMacroKeybindings();
  void vscode.window.showInformationMessage("Nexus macro keybinding settings were updated.");
}

/** globalState key: user clicked "Don't Show Again" on the proactive blocker hint. */
const MACRO_BLOCKER_HINT_DISMISSED_KEY = "nexus.macros.keybindingBlockerHintDismissed";
/** Once-per-session cap: set when the proactive hint toast is shown. */
let macroBlockerHintShownThisSession = false;

/**
 * Read-only check for VS Code settings that swallow Nexus macro shortcuts. If any
 * are found, surface a non-modal, dismissible hint pointing at the existing repair.
 * This NEVER writes settings — the only write path remains the explicit repair
 * command, triggered by the user clicking "Fix Keybindings".
 *
 * Suppressed when: there are no macros (no shortcuts to care about); the user
 * previously chose "Don't Show Again"; or the hint already fired this session.
 * The dismissed flag only gates this proactive toast — it never blocks the
 * explicit `nexus.settings.fixMacroKeybindings` command.
 */
async function maybeWarnMacroKeybindingsBlocked(context: vscode.ExtensionContext): Promise<void> {
  if (macroBlockerHintShownThisSession) return;
  if (getMacros().length === 0) return;
  if (context.globalState.get<boolean>(MACRO_BLOCKER_HINT_DISMISSED_KEY, false)) return;

  const termConfig = vscode.workspace.getConfiguration("terminal.integrated");
  const winConfig = vscode.workspace.getConfiguration("window");
  const blockers = detectMacroKeybindingBlockers({
    sendKeybindingsToShell: termConfig.get("sendKeybindingsToShell"),
    commandsToSkipShell: termConfig.get("commandsToSkipShell"),
    enableMenuBarMnemonics: winConfig.get("enableMenuBarMnemonics"),
    requiredCommands: MACRO_SKIP_SHELL_COMMANDS
  });
  // The Settings Guard auto-repairs commandsToSkipShell when enabled, so warning
  // about that specific blocker here is redundant — drop it unless the guard is off.
  // The two boolean blockers (sendKeybindingsToShell, enableMenuBarMnemonics) are
  // NOT auto-fixed by the guard, so they are always kept.
  const guardEnabled = vscode.workspace
    .getConfiguration("nexus.settingsGuard")
    .get<boolean>("enabled", true);
  const shownBlockers = guardEnabled
    ? blockers.filter((b) => b !== SKIP_SHELL_BLOCKER)
    : blockers;
  if (shownBlockers.length === 0) return;

  macroBlockerHintShownThisSession = true;
  const choice = await vscode.window.showWarningMessage(
    `Nexus macro shortcuts are blocked by VS Code settings: ${shownBlockers[0]}. Fix now?`,
    "Fix Keybindings",
    "Don't Show Again"
  );
  if (choice === "Fix Keybindings") {
    // The toast click IS the consent — go straight to the repair, no second modal.
    await repairMacroKeybindings();
    void vscode.window.showInformationMessage("Nexus macro keybinding settings were updated.");
  } else if (choice === "Don't Show Again") {
    void context.globalState.update(MACRO_BLOCKER_HINT_DISMISSED_KEY, true);
  }
}

/** Track which passthrough context keys are currently set to true, so we only update the delta. */
const activePassthroughKeys = new Set<string>();

function updatePassthroughContext(): void {
  const config = vscode.workspace.getConfiguration("nexus.terminal");
  const masterEnabled = config.get<boolean>("keyboardPassthrough", true);
  // sanitizePassthroughKeys handles corrupt/empty/non-array values gracefully by
  // falling back to the full default set — no automatic settings.json writes needed.
  const selectedKeys = sanitizePassthroughKeys(config.get("passthroughKeys"));
  const activeSet = masterEnabled ? new Set(selectedKeys) : new Set<string>();

  for (const key of ALL_PASSTHROUGH_KEYS) {
    const contextKey = `nexus.passthrough.ctrl${key.toUpperCase()}`;
    const shouldBeActive = activeSet.has(key);
    const isActive = activePassthroughKeys.has(contextKey);
    if (shouldBeActive && !isActive) {
      activePassthroughKeys.add(contextKey);
      void vscode.commands.executeCommand("setContext", contextKey, true);
    } else if (!shouldBeActive && isActive) {
      activePassthroughKeys.delete(contextKey);
      void vscode.commands.executeCommand("setContext", contextKey, false);
    }
  }
}

function readBoundedMs(section: string, key: string, fallbackSeconds: number, minSeconds: number, maxSeconds: number): number {
  return readBoundedNumber(section, key, fallbackSeconds, minSeconds, maxSeconds) * 1000;
}

function readSshConnectionOptions(): SshConnectionOptions {
  return {
    readyTimeoutMs: readBoundedMs("nexus.ssh", "connectionTimeout", 60, 5, 300),
    keepaliveIntervalMs: readBoundedMs("nexus.ssh", "keepaliveInterval", 10, 0, 300),
    keepaliveCountMax: Math.floor(readBoundedNumber("nexus.ssh", "keepaliveCountMax", 3, 1, 30))
  };
}

function readSftpServiceConfig(): SftpServiceConfig {
  return {
    cacheTtlMs: readBoundedMs("nexus.sftp", "cacheTtlSeconds", 10, 0, 300),
    maxCacheEntries: Math.floor(readBoundedNumber("nexus.sftp", "maxCacheEntries", 500, 10, 5000)),
    commandTimeoutMs: readBoundedMs("nexus.sftp", "commandTimeout", 300, 10, 3600),
    operationTimeoutMs: readBoundedMs("nexus.sftp", "operationTimeout", 30, 5, 300),
    maxDeleteDepth: Math.floor(readBoundedNumber("nexus.sftp", "deleteDepthLimit", 100, 10, 500)),
    maxDeleteOps: Math.floor(readBoundedNumber("nexus.sftp", "deleteOperationLimit", 10000, 100, 100000)),
    // Same dial as the editor-open limit: both are "how many bytes of one file
    // Nexus will hold in the extension host's heap".
    maxInMemoryTransferBytes:
      Math.floor(readBoundedNumber("nexus.sftp", "maxOpenFileSizeMB", 5, 1, 200)) * 1024 * 1024,
  };
}

export async function activate(context: vscode.ExtensionContext): Promise<NexusExtensionApi> {
  pendingTunnelShutdown = undefined;
  // Detect tabs left behind by a previous extension host (window reload, update,
  // disable-then-enable). The old host's PTY link to each tab is already dead;
  // `writeEmitter` events from deactivate lose the IPC flush race
  // (microsoft/vscode#122825, #140697), so the tab is a frozen husk. We do NOT
  // close these tabs — the last-rendered content is often worth reviewing — but
  // we do surface a one-time notification so the user knows the tabs will not
  // respond to input and can close them at their leisure.
  const orphans = detectOrphanNexusTerminals(vscode.window.terminals);
  if (orphans.count > 0) {
    const message =
      orphans.count === 1
        ? "Nexus: 1 session disconnected after an extension reload or restart. The tab is frozen on its last output — close it manually when you are done reviewing. Reconnect from the Connectivity Hub when ready."
        : `Nexus: ${orphans.count} sessions disconnected after an extension reload or restart. The tabs are frozen on their last output — close them manually when you are done reviewing. Reconnect from the Connectivity Hub when ready.`;
    void vscode.window.showInformationMessage(message);
  }

  // Heal a stale user snapshot of nexus.terminal.highlighting.rules in global
  // settings (label-less rules from before v2.8.182, the truncating IPv6
  // pattern from before v2.8.187). Fire-and-forget and non-fatal: the read-time
  // upgrade in TerminalHighlighter/HighlightRuleEditorPanel already makes
  // behaviour correct, so this only tidies settings.json and future exports and
  // must never delay or break activation.
  void migrateHighlightRulesGlobalSetting();

  const repository = new VscodeConfigRepository(context, {
    // STORAGE-DIVERGENCE DETECTION (see VscodeConfigRepository's doc comment):
    // a save from this window is overwriting content that diverged from the
    // repository's last baseline. The detector cannot identify the writer;
    // another VS Code window is one possibility, not a known cause. The save
    // itself is not blocked — last-writer-wins is all globalState offers — but
    // tell the user which data was superseded so they can investigate it.
    onConcurrentOverwrite: (collection) => {
      void vscode.window.showWarningMessage(
        `Nexus: the ${collection} changed in storage since this window last read or saved them, and this window's save has just overwritten that change. If you edited ${collection} in another window, redo the edit there. Making Nexus configuration changes in one window at a time avoids this.`
      );
    }
  });
  const core = new NexusCore(repository);
  await core.initialize();

  // ONE-TIME MOVE of the retired global `nexus.inventory.statusPollSeconds`
  // onto each EVE-NG source's own Lab Status Poll Interval field. Needs the
  // sources, so it runs after initialize(); fire-and-forget and non-fatal,
  // because a value-preserving tidy-up must never delay or break activation.
  // The status poll below does not have to wait for it either: a source it
  // writes fires NexusCore's change event, which is exactly what re-evaluates
  // the schedule.
  //
  // `globalState` carries its "already ran" marker, which is what makes it
  // one-time even when the settings clear cannot be written (review M1).
  void migrateGlobalStatusPollSetting(core, context.globalState);

  terminalOutputTraceEnabled = readTerminalOutputTrace();
  const loggerFactory = new TerminalLoggerFactory(
    path.join(context.globalStorageUri.fsPath, "logs"),
    resolveLogRotationOptions,
    () => terminalOutputTraceEnabled
  );
  // One shared vault whose writes are serialized per key, so this window's stores and deletes of a
  // secret take effect in issue order (a fresh password queued after a stale delete survives).
  const secretVault = new KeySerializedSecretVault(new VscodeSecretVault(context));
  // Move legacy per-server proxy passwords to their endpoint keys before anything
  // can connect (see proxyPasswordKeys.ts). Idempotent and cross-window safe.
  await migrateLegacyProxyPasswords(secretVault, core.getSnapshot().servers);

  // B4 — the built-in providers are registered up front so they're available
  // to registerInventoryCommands (below) and to any third party registering
  // through the public API returned from this function. Registration ORDER is
  // the order the add-source provider picker lists them in.
  //
  // The list itself lives in `builtInProviders.ts`, not here: the same array
  // also drives the package.json naming check, so a provider added there
  // cannot ship unregistered OR unnamed. Both are failures this codebase has
  // already had. Add a provider there, never by appending a call here.
  const inventoryProviderRegistry = new InventoryProviderRegistry();

  // WEB CONSOLE capability — the two-half question, asked of the capability
  // rather than of a provider id: the PROVIDER half is whether `webConsoleUrl`
  // exists at all (Proxmox yes, NetBox and EVE-NG no), the DEVICE half whether
  // it applies to THIS record — Proxmox answers false for a cluster node, whose
  // shell is not a guest's noVNC console and which its own `webConsoleUrl`
  // refuses. An absent `canWebConsole` is taken at its word that every device of
  // a capable provider qualifies. Deliberately NO status term: the console is
  // what makes an addressless or unpolled guest manageable.
  //
  // ONE DEFINITION, TWO CONSUMERS — the tree's `.webConsole` marker (which gates
  // the right-click entry) and the connect
  // refusal's "Open Web Console" button. A second, hand-rolled copy of this
  // question is how the menu and the message start disagreeing about a row.
  const deviceOffersWebConsole = (providerId: string, externalId: string): boolean => {
    const provider = inventoryProviderRegistry.get(providerId);
    return provider !== undefined && provider.webConsoleUrl !== undefined && (provider.canWebConsole?.(externalId) ?? true);
  };
  // The same question asked of a SERVER, for the commands layer: a server is
  // console-capable only through a live origin whose source still exists (a
  // removed source leaves the origin behind, and it offers nothing).
  const serverOffersWebConsole = (server: ServerConfig): boolean => {
    const origin = server.origin;
    if (!origin) {
      return false;
    }
    const source = core.getInventorySource(origin.sourceId);
    return source !== undefined && deviceOffersWebConsole(source.providerId, origin.externalId);
  };

  const macroStore = new VscodeMacroStore(context);
  await macroStore.initialize();
  setActiveMacroStore(macroStore);
  context.subscriptions.push({ dispose: () => setActiveMacroStore(undefined) });

  // One-time non-modal toast after the first legacy absorption (Settings Sync replay, etc.)
  const absorbedCount = macroStore.getLastAbsorbedCount();
  const noticeShown = context.globalState.get<boolean>("nexus.macros.migrationNoticeShown", false);
  if (absorbedCount > 0 && !noticeShown) {
    void vscode.window.showInformationMessage(
      `Nexus moved ${absorbedCount} macro${absorbedCount === 1 ? "" : "s"} to secure storage. Any remaining nexus.terminal.macros blocks in your synced or shared settings.json can be deleted — they will be absorbed automatically on next launch.`,
      "Dismiss",
      "Don't show again"
    ).then((choice) => {
      if (choice === "Don't show again") {
        void context.globalState.update("nexus.macros.migrationNoticeShown", true);
      }
    });
  }

  // Started before the macro-blocker hint as a best-effort head start. The hint
  // reads config synchronously, so on overnight damage both notifications can
  // still appear once: the stale hint plus the guard's restore toast.
  const settingsGuard = new SettingsGuardController(
    context,
    MACRO_SKIP_SHELL_COMMANDS,
    () => getMacros().length > 0
  );
  activeSettingsGuard = settingsGuard;
  settingsGuard.start();
  const settingsGuardReportCommand = vscode.commands.registerCommand(
    "nexus.settingsGuard.showReport",
    () => settingsGuard.showReport()
  );

  // Read-only hint: if macro shortcuts are blocked by VS Code settings, point the
  // user at the repair. Runs after the macro store is initialized so getMacros()
  // is populated. Does not block activation.
  void maybeWarnMacroKeybindingsBlocked(context);

  // DH lookup failures, post-ready SSH client errors, connection closes, SFTP channel faults, UNC
  // blocks and per-transfer byte counts all land here. Always on and free — an
  // output channel is inert until someone opens it — because the failure modes
  // this fixes (a keepalive timeout dropping every tab, a transfer that moved
  // zero bytes) were previously undiagnosable from the field. Follows the
  // per-feature channel naming used by "Nexus Scripts" / "Nexus Local Shell" /
  // "Nexus Directory Sync".
  const sshDiagnosticsChannel = vscode.window.createOutputChannel("Nexus SSH");
  context.subscriptions.push(sshDiagnosticsChannel);
  const sshDiagnostics = (line: string): void => {
    sshDiagnosticsChannel.appendLine(`${new Date().toISOString()} ${line}`);
  };

  const hostKeyVerifier = new VscodeHostKeyVerifier(context.globalState);
  const sshConnector = new Ssh2Connector(hostKeyVerifier, readSshConnectionOptions(), sshDiagnostics, {
    resolve: sshAgentResolver()
  });
  const multiplexingConfig = vscode.workspace.getConfiguration("nexus.ssh.multiplexing");
  const sshCredentialRuntime = createSshCredentialRuntime({
    core,
    vault: secretVault,
    connector: sshConnector,
    passwordPrompt: new VscodePasswordPrompt(),
    inputPrompt: async (message, isPassword, signal) => {
      const cancellation = new vscode.CancellationTokenSource();
      const abort = (): void => cancellation.cancel();
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      try {
        return await vscode.window.showInputBox({
          title: "Nexus SSH",
          prompt: message.replace(/:\s*$/, ""),
          password: isPassword,
          ignoreFocusOut: true
        }, cancellation.token);
      } finally {
        signal?.removeEventListener("abort", abort);
        cancellation.dispose();
      }
    },
    proxySecrets: {
      deleteEndpoint: (serverId, proxy, stillUnused) =>
        secretVault.deleteIf(proxyPasswordSecretKey(serverId, proxy), stillUnused)
    },
    transport: {
      proxyTimeoutMs: readBoundedMs("nexus.ssh", "proxyTimeout", 60, 5, 300),
      // Per-connect proxy-password prompt (design doc §5.3; §11 OQ2) — realizes the
      // prompt §5.3 assumed for a template's authenticated socks5/http proxy, which
      // carries no secret. Fired by ProxySshFactory only for a username-bearing proxy
      // with no saved password for that endpoint (`proxyPasswordSecretKey(id, proxy)`). Masked, never logged (matching the
      // VscodePasswordPrompt discipline); a chosen save is deferred until proxy and
      // SSH authentication succeed. Returning undefined on cancel makes
      // ProxySshFactory abort every connect sharing that prompt before a handshake.
      // Owner cancellation closes the input box when no connection still needs it.
      promptProxyPassword: async (server, proxy, signal) => {
        const label = proxy.type === "socks5" ? "SOCKS5" : "HTTP";
        const endpoint = proxy.username
          ? `${proxy.username}@${proxy.host}:${proxy.port}`
          : `${proxy.host}:${proxy.port}`;
        const cancellation = new vscode.CancellationTokenSource();
        const abort = (): void => cancellation.cancel();
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        try {
          const password = await vscode.window.showInputBox({
            title: `Nexus ${label} Proxy Password`,
            prompt: `Enter password for ${label} proxy ${endpoint}`,
            password: true,
            ignoreFocusOut: true
          }, cancellation.token);
          if (password === undefined) {
            return undefined;
          }
          return { password, save: true };
        } finally {
          signal.removeEventListener("abort", abort);
          cancellation.dispose();
        }
      },
      pool: {
        enabled: multiplexingConfig.get<boolean>("enabled", true),
        idleTimeoutMs: readBoundedMs("nexus.ssh.multiplexing", "idleTimeout", 300, 0, 3600)
      },
      socks5HandshakeTimeoutMs: readBoundedMs("nexus.tunnel", "socks5HandshakeTimeout", 10, 2, 60)
    }
  });
  // Own pending processes/disclosure immediately; the transport keeps its existing
  // ordered shutdown below (tunnels and registry first, then pool).
  context.subscriptions.push(sshCredentialRuntime);
  const { proxiedFactory, pool, tunnelManager, externalCredentialResolver } = sshCredentialRuntime;
  // The controller installs its source mutation observer synchronously before
  // this runtime is visible through the provider registry or status poll. Its
  // fresh nonce and empty in-memory maps start this host unapproved; persisted
  // records never hydrate authority, so startup does not read or rewrite them.
  // The executor stays in the Node extension graph; the browser entry never
  // imports these process/SSH adapters.
  const containerlabActivation = createContainerlabActivationController({
    core,
    executor: createContainerlabExecutor({
      localRunner: createContainerlabProcessRunner(),
      sshRunner: createContainerlabSshRunner({ sshFactory: pool })
    }),
    store: new VscodeContainerlabApprovalStore(context.globalState),
    isWorkspaceTrusted: () => vscode.workspace.isTrusted,
    confirmRun: async (description) =>
      (await vscode.window.showWarningMessage(
        description,
        { modal: true, detail: "Containerlab inventory is read-only. No topology changes will be made." },
        "Run",
        "Cancel"
      )) === "Run"
  });
  context.subscriptions.push({ dispose: () => containerlabActivation.dispose() });
  const containerlabRuntime = containerlabActivation;
  for (const provider of createBuiltInProviders({ containerlabRuntime })) {
    inventoryProviderRegistry.register(provider);
  }
  const extensionRoot = path.resolve(__dirname, "..");
  const sidecarPath = path.join(__dirname, "services", "serial", "serialSidecarWorker.js");
  const serialSidecar = new SerialSidecarManager(
    sidecarPath,
    extensionRoot,
    readBoundedMs("nexus.serial", "rpcTimeout", 10, 2, 60)
  );
  context.subscriptions.push({
    dispose: serialSidecar.onPortReleaseFailed((portPath) => {
      void vscode.window
        .showWarningMessage(buildPortReleaseFailedMessage(portPath), "Reload Window")
        .then((choice) => (choice === "Reload Window" ? vscode.commands.executeCommand("workbench.action.reloadWindow") : undefined));
    })
  });
  const registryStore = new VscodeTunnelRegistryStore(context);
  const registrySync = new TunnelRegistrySync(
    registryStore, core, vscode.env.sessionId, undefined,
    (message) => { void vscode.window.showWarningMessage(message); }
  );
  await registrySync.initialize();

  const terminalsByServer: ServerTerminalMap = new Map();
  const sessionTerminals: SessionTerminalMap = new Map();
  const serialTerminals: SerialTerminalMap = new Map();
  const localShellTerminals: LocalShellTerminalMap = new Map();
  const localServerTerminals: LocalServerTerminalMap = new Map();

  const highlighter = new TerminalHighlighter();
  const highlightProfileService = new HighlightProfileService(readHighlightCatalog);
  highlightProfileService.updateSavedSelections(core.getSnapshot());
  const macroAutoTrigger = new MacroAutoTrigger();

  const scriptOutputChannel = vscode.window.createOutputChannel("Nexus Scripts");
  const localShellOutputChannel = vscode.window.createOutputChannel("Nexus Local Shell");
  const scriptRuntimeManager = new ScriptRuntimeManager({
    core,
    macroAutoTrigger,
    outputChannel: scriptOutputChannel,
    workerPath: path.join(context.extensionPath, "dist", "services", "scripts", "scriptWorker.js"),
    assetsDir: vscode.Uri.file(path.join(context.extensionPath, "dist", "services", "scripts", "assets")),
    globalStoragePath: context.globalStorageUri.fsPath
  });
  // Reverse-lookup: given a VS Code Terminal, find the Nexus session id that owns it.
  const resolveTrackedSessionForTerminal = (terminal: vscode.Terminal | undefined): string | undefined =>
    resolveSessionForTerminal(terminal, sessionTerminals, serialTerminals, localShellTerminals, localServerTerminals);
  const resolveScriptCapableSessionForTerminal = (terminal: vscode.Terminal | undefined): string | undefined =>
    resolveScriptSessionForTerminal(terminal, sessionTerminals, serialTerminals, localShellTerminals);
  const globalStoragePath = context.globalStorageUri.fsPath;
  SettingsPanel.setGlobalStoragePath(globalStoragePath);
  const scriptTreeProvider = new ScriptTreeProvider(scriptRuntimeManager, globalStoragePath);
  const scriptCommandDisposables = registerScriptCommands(
    scriptRuntimeManager,
    scriptOutputChannel,
    globalStoragePath,
    resolveScriptCapableSessionForTerminal,
    () => scriptTreeProvider.refresh()
  );
  const scriptCodeLensProvider = new ScriptCodeLensProvider(scriptRuntimeManager);
  // §5.5 — now hierarchical (folders can nest scripts many levels deep), same
  // as the other tree-shaped sidebars (Hub, Tunnels, Macros, File Explorer).
  const scriptsView = vscode.window.createTreeView("nexusScripts", {
    treeDataProvider: scriptTreeProvider,
    showCollapseAll: true,
    // §5.9 — drag a script onto a folder to move it there.
    //
    // `canSelectMany` is deliberately NOT set. It would let a drag carry several
    // scripts, but it also changes what every EXISTING script context command
    // receives: VS Code starts passing the whole selection, and Run / Stop /
    // Delete / Edit all act on the first row only. Silently deleting one of
    // three selected scripts is a worse bug than the one this fixes. The
    // provider's drag handler already takes an array, so enabling it later is a
    // one-line change once those commands handle a multi-selection.
    dragAndDropController: scriptTreeProvider
  });
  // F11 — register CodeLens for file://, vscode-remote://, and untitled:// so the
  // ▶ Run / ◼ Stop lens surfaces for scripts on disk, over a remote, and as
  // untitled drafts. Over Remote-SSH a script is normally `file:` — Nexus runs
  // in the remote extension host, where the remote disk is its own — and
  // `vscode-remote:` when `remote.extensionKind` forces Nexus to run UI-side.
  const scriptCodeLensRegistration = vscode.languages.registerCodeLensProvider(
    [
      { language: "javascript", scheme: "file" },
      { language: "javascript", scheme: "vscode-remote" },
      { language: "javascript", scheme: "untitled" }
    ],
    scriptCodeLensProvider
  );

  // Script runtime status bar item — separate from the existing Nexus Connectivity Hub item.
  const scriptStatusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 9);
  scriptStatusBarItem.command = "nexus.script.openOutput";
  scriptStatusBarItem.name = "Nexus Scripts";
  // F4 — persistent input-lock indicator. Placed slightly to the right of the run indicator.
  const scriptLockStatusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 8);
  scriptLockStatusBarItem.name = "Nexus Scripts — Input Lock";
  let scriptStatusBarTick: ReturnType<typeof setInterval> | undefined;
  // P1 — expose nexusHasRunningScripts context key so keybindings (ctrl+alt+s) can gate on it.
  let hadRunningScripts = false;
  const renderScriptStatusBar = (): void => {
    const runs = scriptRuntimeManager.getRuns();
    // --- Run indicator ---
    if (runs.length === 0) {
      scriptStatusBarItem.hide();
      scriptLockStatusBarItem.hide();
      if (scriptStatusBarTick) {
        clearInterval(scriptStatusBarTick);
        scriptStatusBarTick = undefined;
      }
      if (hadRunningScripts) {
        hadRunningScripts = false;
        void vscode.commands.executeCommand("setContext", "nexusHasRunningScripts", false);
      }
      return;
    }
    if (!hadRunningScripts) {
      hadRunningScripts = true;
      void vscode.commands.executeCommand("setContext", "nexusHasRunningScripts", true);
    }
    if (runs.length > 1) {
      scriptStatusBarItem.text = `$(sync~spin) ${runs.length} scripts running`;
    } else {
      const r = runs[0];
      const op = r.currentOperation;
      const elapsed = op ? Math.max(0, Math.floor((Date.now() - op.startedAt) / 1000)) : 0;
      scriptStatusBarItem.text = op
        ? `$(sync~spin) ${r.scriptName} — ${op.label} (${elapsed}s)`
        : `$(sync~spin) ${r.scriptName}`;
    }
    const tooltip = new vscode.MarkdownString(undefined, true);
    tooltip.isTrusted = true;
    for (const r of runs) {
      const stopArg = encodeURIComponent(JSON.stringify([r.sessionId]));
      tooltip.appendMarkdown(
        `**${r.scriptName}** on ${r.sessionName} — [◼ Stop](command:nexus.script.stop?${stopArg})\n\n`
      );
    }
    scriptStatusBarItem.tooltip = tooltip;
    scriptStatusBarItem.show();
    if (!scriptStatusBarTick) {
      scriptStatusBarTick = setInterval(renderScriptStatusBar, 1_000);
    }

    // --- F4: persistent input-lock indicator ---
    const lockedRuns = runs.filter((r) => r.inputLockHeld);
    if (lockedRuns.length === 0) {
      scriptLockStatusBarItem.hide();
    } else if (lockedRuns.length === 1) {
      const r = lockedRuns[0];
      scriptLockStatusBarItem.text = "$(lock) Terminal locked — click to stop";
      scriptLockStatusBarItem.tooltip = `Input is locked by "${r.scriptName}" on ${r.sessionName}. Click to stop.`;
      scriptLockStatusBarItem.command = {
        title: "Stop Nexus Script",
        command: "nexus.script.stop",
        arguments: [r.sessionId]
      };
      scriptLockStatusBarItem.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
      scriptLockStatusBarItem.show();
    } else {
      scriptLockStatusBarItem.text = `$(lock) ${lockedRuns.length} terminals locked`;
      scriptLockStatusBarItem.tooltip = "Input is locked by multiple scripts. Click to choose one to stop.";
      // No argument → the command handler will quick-pick when multiple runs exist.
      scriptLockStatusBarItem.command = "nexus.script.stop";
      scriptLockStatusBarItem.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
      scriptLockStatusBarItem.show();
    }
  };

  // S3 — max-runtime watchdog. One timer per session; cleared on script end.
  const scriptWatchdogs = new Map<string, ReturnType<typeof setTimeout>>();
  const clearScriptWatchdog = (sessionId: string): void => {
    const t = scriptWatchdogs.get(sessionId);
    if (t) {
      clearTimeout(t);
      scriptWatchdogs.delete(sessionId);
    }
  };
  const startScriptWatchdog = (sessionId: string, scriptName: string): void => {
    const scriptsConfig = vscode.workspace.getConfiguration("nexus.scripts");
    const maxMs = resolveScriptMaxRuntimeMs(scriptsConfig);
    if (typeof maxMs !== "number" || maxMs <= 0) return;
    const capped = Math.max(10_000, Math.floor(maxMs));
    clearScriptWatchdog(sessionId);
    const timer = setTimeout(() => {
      scriptWatchdogs.delete(sessionId);
      scriptOutputChannel.appendLine(
        `[watchdog] "${scriptName}" exceeded max runtime of ${capped}ms — stopping.`
      );
      void scriptRuntimeManager.stopScript(sessionId, "max-runtime-exceeded");
    }, capped);
    scriptWatchdogs.set(sessionId, timer);
  };

  const scriptStatusBarListener = scriptRuntimeManager.onDidChangeRun((event) => {
    // S3 watchdog lifecycle + F6 error toasts. F4 lock indicator is driven from the
    // `inputLockHeld` field on each run snapshot (no side cache needed).
    if (event.kind === "started") {
      startScriptWatchdog(event.run.sessionId, event.run.scriptName);
    } else if (event.kind === "ended") {
      clearScriptWatchdog(event.run.sessionId);
      // F6 — toast on failures that *aren't* the documented user-error codes
      // (Timeout / ConnectionLost / Stopped / Cancelled). Those are the error
      // contract scripts ride on; toasting them would be noise.
      if (event.finalState === "failed" && event.failureReason && event.failureReason !== "expected") {
        const scriptName = event.run.scriptName;
        void (async () => {
          const picked = await vscode.window.showErrorMessage(
            `Script ${scriptName} failed. See the Nexus Scripts output for details.`,
            "Show Output"
          );
          if (picked === "Show Output") {
            void vscode.commands.executeCommand("nexus.script.openOutput");
          }
        })();
      }
    }
    renderScriptStatusBar();
  });
  const colorSchemeStorage = new VscodeColorSchemeStorage(context);
  const colorSchemeService = new ColorSchemeService(colorSchemeStorage, createResetGenerationGuard(context.globalState));
  const sftpService = new SftpService(pool, readSftpServiceConfig(), sshDiagnostics);
  const elevationBroker = new SudoElevationBroker(sftpService, (id) => core.getServer(id), (id) => core.getAuthProfile(id));
  const fileSystemProvider = new NexusFileSystemProvider(sftpService, elevationBroker);
  const fsRegistration = vscode.workspace.registerFileSystemProvider(NEXTERM_SCHEME, fileSystemProvider, { isCaseSensitive: true });
  // Password cache and elevated-URI state are per-server and must not survive a
  // disconnect. nexus.files.disconnect (fileCommands.ts) already clears both
  // directly, but this pool listener is the backstop for every OTHER path back to
  // zero refs on a server's pooled SSH connection (an SSH terminal tab closing, an
  // idle timeout) — those never go through the File Explorer's Disconnect command.
  const elevationTeardownListener = pool.onDidChange((event) => {
    if (event.type === "disconnected") {
      elevationBroker.clearCachedPassword(event.serverId);
      fileSystemProvider.clearElevatedForServer(event.serverId);
    }
  });
  const editAsRootHintListener = registerEditAsRootHint(fileSystemProvider);

  // Keep nexterm:// labels in POSIX style on Windows.
  tryRegisterResourceLabelFormatter(vscode.workspace, NEXTERM_SCHEME);
  const fileExplorerProvider = new FileExplorerTreeProvider(sftpService, sshDiagnostics, (id) => core.getServer(id), (id) => core.getAuthProfile(id));
  const defaultSessionLogDir = path.join(context.globalStorageUri.fsPath, "session-logs");

  const ctx: CommandContext = {
    core,
    tunnelManager,
    serialSidecar,
    sshFactory: pool,
    sshPool: pool,
    loggerFactory,
    get sessionLogDir() {
      const custom = vscode.workspace.getConfiguration("nexus.logging").get<string>("sessionLogDirectory", "");
      return resolveSessionLogDirectory(custom, defaultSessionLogDir);
    },
    terminalsByServer,
    sessionTerminals,
    serialTerminals,
    localShellTerminals,
    localServerTerminals,
    highlighter,
    highlightProfileService,
    macroAutoTrigger,
    sftpService,
    fileExplorerProvider,
    fileSystemProvider,
    elevationBroker,
    secretVault,
    externalCredentialResolver,
    registrySync,
    focusedTerminal: vscode.window.activeTerminal ?? undefined,
    activityIndicators: new Map(),
    scriptRuntimeManager,
    terminalRegistry: undefined,
    localShellOutputChannel,
    globalStoragePath,
    extensionPath: context.extensionPath,
    globalState: context.globalState,
    sshDiagnostics,
    serverOffersWebConsole
  };
  const terminalRegistry = new TerminalRegistry(core);
  context.subscriptions.push(terminalRegistry);
  ctx.terminalRegistry = terminalRegistry;

  // The channel is created here rather than inside the manager so the
  // inspectLogs command can reveal the same instance the daemon writes to.
  const networkServerOutputChannel = vscode.window.createOutputChannel("Nexus Network Servers");
  context.subscriptions.push(networkServerOutputChannel);
  const networkServerManager = new NetworkServerManager({
    core,
    extensionPath: context.extensionPath,
    globalStoragePath,
    outputChannel: networkServerOutputChannel
  });
  context.subscriptions.push(networkServerManager);
  ctx.networkServerManager = networkServerManager;
  ctx.networkServerOutputChannel = networkServerOutputChannel;

  // --- Directory sync (issue #35) — CwdTracker + CwdSyncCoordinator wiring ---
  // No existing generic "Nexus" output channel exists to reuse (only the
  // feature-scoped "Nexus Scripts" / "Nexus Local Shell" / "Nexus Settings
  // Guard" channels do) — §7.6 requires somewhere greppable to log
  // suppressions/failures, so a new channel is created here, following the
  // same per-feature naming convention as those three.
  const cwdSyncOutputChannel = vscode.window.createOutputChannel("Nexus Directory Sync");
  // Per-session last-output timestamp, fed by the OSC 7 observer in
  // serverCommands.ts on every chunk; read by CwdSyncDeps.lastOutputAt so
  // CwdTracker.isStale() can use its elapsed-time staleness signal (§7.5)
  // rather than degrading to authority-change-only staleness detection.
  const cwdLastOutputAt = new Map<string, number>();
  const cwdTracker = new CwdTracker();
  const cwdSyncCoordinator = new CwdSyncCoordinator({
    tracker: cwdTracker,
    provider: fileExplorerProvider,
    sftp: sftpService,
    core,
    now: () => Date.now(),
    log: (message) => cwdSyncOutputChannel.appendLine(message),
    lastOutputAt: (sessionId) => cwdLastOutputAt.get(sessionId)
  });
  ctx.cwdTracker = cwdTracker;
  ctx.cwdSyncCoordinator = cwdSyncCoordinator;
  ctx.cwdLastOutputAt = cwdLastOutputAt;
  ctx.cwdSyncOutputChannel = cwdSyncOutputChannel;
  context.subscriptions.push(cwdSyncOutputChannel, cwdSyncCoordinator, cwdTracker);

  // §9 — Phase 1 ships zero settings; the Follow Terminal Directory toggle is
  // per-window UI state in globalState (not settings.json), restored here and
  // persisted by the nexus.files.followTerminal / unfollowTerminal commands.
  cwdSyncCoordinator.setFollowing(context.globalState.get<boolean>(FOLLOW_TERMINAL_STATE_KEY, false));

  const localServerManager = new LocalServerManager({
    core,
    extensionPath: context.extensionPath,
    terminals: localServerTerminals,
    terminalRegistry,
    outputChannel: localShellOutputChannel,
    highlighter,
    highlightProfileService,
    diagnostics: (line) => localShellOutputChannel.appendLine(`${new Date().toISOString()} [Local Server] ${line}`)
  });
  context.subscriptions.push(localServerManager);

  const nexusTreeProvider = new NexusTreeProvider({
    async onTunnelDropped(serverId, tunnelProfileId) {
      const profile = core.getTunnel(tunnelProfileId);
      const server = core.getServer(serverId);
      if (!profile) {
        vscode.window.showWarningMessage("Cannot start tunnel: tunnel profile not found.");
        return;
      }
      if (!server) {
        vscode.window.showWarningMessage("Cannot start tunnel: server not found.");
        return;
      }
      const connectionMode = await resolveTunnelConnectionMode(profile, true);
      if (!connectionMode) {
        return; // User canceled — intentional
      }
      try {
        await startTunnel(core, tunnelManager, pool, profile, server, connectionMode, registrySync, pool.multiplexingDefault);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown error";
        vscode.window.showErrorMessage(`Failed to start tunnel "${profile.name}": ${message}`);
      }
    },
    async onItemGroupChanged(itemType, itemId, newGroup) {
      if (itemType === "server") {
        // #84 P1 (Codex, serialization audit) — a drag-drop group change persists
        // a FULL server snapshot; serialize it under configMutationLock and
        // RE-READ the live record inside the lock, applying ONLY the group so a
        // concurrent background port-heal is never reverted (the same discipline
        // as the rename fix).
        await configMutationLock.runExclusive(async () => {
          const live = core.getServer(itemId);
          if (live) {
            await core.addOrUpdateServer({ ...live, group: newGroup });
          }
        });
      } else if (itemType === "serial") {
        // #108/#84 FOLLOW-UP (serialization audit) — the three branches below
        // were missed when the `server` branch above was wrapped, and they
        // carry the identical hazard on their own collections. Concretely:
        // removeFolderCascade captures its collection snapshots synchronously
        // and then awaits a multi-collection write; a drag landing while that
        // await is in flight used to commit first, so the cascade's pre-drag
        // snapshot settled last and silently reverted the move, leaving memory
        // and storage disagreeing until reload. Same discipline as the
        // `server` branch: serialize, RE-READ the live record inside the lock,
        // apply ONLY the group.
        await configMutationLock.runExclusive(async () => {
          const live = core.getSerialProfile(itemId);
          if (live) {
            await core.addOrUpdateSerialProfile({ ...live, group: newGroup });
          }
        });
      } else if (itemType === "localShell") {
        // Same reasoning as the serial branch above.
        await configMutationLock.runExclusive(async () => {
          const live = core.getLocalShellProfile(itemId);
          if (live) {
            await core.addOrUpdateLocalShellProfile({ ...live, group: newGroup });
          }
        });
      } else if (itemType === "localServer") {
        // Same reasoning as the serial branch above.
        await configMutationLock.runExclusive(async () => {
          const live = core.getLocalServer(itemId);
          if (live) {
            await core.addOrUpdateLocalServerConfig({ ...live, group: newGroup });
          }
        });
      }
    },
    async onFolderMoved(oldPath, newParentPath) {
      // #84 P1 (serialization audit) — moveFolder rewrites `group` on every server
      // in the subtree and persists a FULL server snapshot; serialize it under
      // configMutationLock (it reads/mutates the live map inside the lock).
      await configMutationLock.runExclusive(() => core.moveFolder(oldPath, newParentPath));
    }
  },
  // NODE CONTROL (Task 9) — the tree cannot import the provider registry (UI
  // layering), so "does this origin's provider implement `controlNode` — and
  // can it control THIS device?" crosses as a predicate. The
  // `.nodeRunning`/`.nodeStopped` marker is named for the mechanism, not for a
  // provider: EVE-NG nodes and Proxmox guests are stamped by the same rule. The
  // DEVICE half (P2 review fix) asks the provider's
  // optional `canControlNode(externalId)`: a provider that does not declare it
  // is taken at its word that every device is controllable (EVE-NG), while one
  // that does (Proxmox — bare vmids only) keeps the records its controlNode
  // refuses (cluster nodes) off the Start/Stop menu, their status decoration
  // untouched.
  (providerId, externalId) => {
    const provider = inventoryProviderRegistry.get(providerId);
    return provider !== undefined && provider.controlNode !== undefined && (provider.canControlNode?.(externalId) ?? true);
  },
  // WEB CONSOLE — the `.webConsole` marker, from the shared capability predicate
  // defined next to the provider registrations above.
  deviceOffersWebConsole);
  const tunnelTreeProvider = new TunnelTreeProvider();
  const networkServerTreeProvider = new NetworkServerTreeProvider();
  // Core + registry so the Settings tree can render one row per inventory
  // source (name, provider label, last sync) with inline actions, and refresh
  // them on any core change.
  const settingsTreeProvider = new SettingsTreeProvider(core, inventoryProviderRegistry);
  const hubCollapsedState = createCollapsedFolderState({
    state: context.globalState,
    storageKey: COLLAPSED_FOLDERS_KEY,
    provider: nexusTreeProvider,
    guard: createResetGenerationGuard(context.globalState),
    onError: (error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Failed to persist collapsed folder state: ${message}`);
    }
  });
  const collapsedFolderStatePersistence = hubCollapsedState.persistence;
  const handleFolderStateChange = (element: unknown, isCollapsed: boolean): void => {
    if (!(element instanceof FolderTreeItem)) {
      return;
    }
    hubCollapsedState.handleChange(element.folderPath, isCollapsed);
  };

  const commandCenterView = vscode.window.createTreeView("nexusCommandCenter", {
    treeDataProvider: nexusTreeProvider,
    dragAndDropController: nexusTreeProvider,
    showCollapseAll: true,
    canSelectMany: true
  });
  // LIVE STATUS (Phase 2) — the running-lab highlight. Registered globally; it
  // decorates only the nexus-status: resourceUris the Command Center tree stamps
  // on running servers and their lab folders. Fed the latest snapshot in
  // syncViewsImmediate below.
  const inventoryStatusDecoration = new InventoryStatusDecorationProvider();
  context.subscriptions.push(vscode.window.registerFileDecorationProvider(inventoryStatusDecoration), inventoryStatusDecoration);
  void vscode.commands.executeCommand("setContext", "nexus.filterActive", false);

  const filterCommand = vscode.commands.registerCommand("nexus.filter", async () => {
    const value = await vscode.window.showInputBox({
      title: "Filter Connectivity Hub",
      prompt: "Show only matching servers by name or hostname",
      placeHolder: "e.g. prod or 192.168",
      value: nexusTreeProvider.getFilterText(),
    });
    if (value === undefined) return;
    if (value.trim() === "") {
      nexusTreeProvider.clearFilter();
      void vscode.commands.executeCommand("setContext", "nexus.filterActive", false);
    } else {
      nexusTreeProvider.setFilter(value);
      void vscode.commands.executeCommand("setContext", "nexus.filterActive", true);
    }
  });

  const filterClearCommand = vscode.commands.registerCommand("nexus.filter.clear", () => {
    nexusTreeProvider.clearFilter();
    void vscode.commands.executeCommand("setContext", "nexus.filterActive", false);
  });

  const collapseListener = commandCenterView.onDidCollapseElement((e) => {
    handleFolderStateChange(e.element, true);
  });
  const expandListener = commandCenterView.onDidExpandElement((e) => {
    handleFolderStateChange(e.element, false);
  });
  const tunnelView = vscode.window.createTreeView("nexusTunnels", {
    treeDataProvider: tunnelTreeProvider,
    dragAndDropController: tunnelTreeProvider,
    showCollapseAll: true
  });

  const networkServerView = vscode.window.createTreeView("nexusNetworkServers", {
    treeDataProvider: networkServerTreeProvider,
    showCollapseAll: true
  });

  const settingsView = vscode.window.createTreeView("nexusSettings", {
    treeDataProvider: settingsTreeProvider
  });
  registerAboutView(context);

  const fileExplorerView = vscode.window.createTreeView("nexusFileExplorer", {
    treeDataProvider: fileExplorerProvider,
    dragAndDropController: fileExplorerProvider,
    showCollapseAll: true,
    canSelectMany: true
  });

  // §8.2 — CwdSyncCoordinator's derived state renders onto the existing
  // TreeView handle: `description` for the persistent state line (all seven
  // states), `message` only for the rateLimited state (the one abnormal
  // condition the user did not cause — it pushes the tree down, so it is
  // reserved for that case). Both are plain property sets — never a tree
  // refresh, so repainting this costs nothing.
  let lastCwdSyncFollowing: boolean | undefined;
  let lastCwdSyncPaused: boolean | undefined;
  const renderCwdSyncViewState = (state: CwdSyncState): void => {
    switch (state.kind) {
      case "off":
        fileExplorerView.description = undefined;
        fileExplorerView.message = undefined;
        break;
      case "following":
        fileExplorerView.description = `Following ${state.terminalName}`;
        fileExplorerView.message = undefined;
        break;
      case "noSource":
        fileExplorerView.description = `Following ${state.terminalName} — shell not reporting a directory`;
        fileExplorerView.message = undefined;
        break;
      case "stale":
        fileExplorerView.description = `Following ${state.terminalName} — stale`;
        fileExplorerView.message = undefined;
        break;
      case "pinned":
        fileExplorerView.description = "Paused — manual navigation";
        fileExplorerView.message = undefined;
        break;
      case "otherServer": {
        const otherServerName = core.getServer(state.otherServerId)?.name ?? state.otherServerId;
        fileExplorerView.description = `Not following — ${state.terminalName} is on ${otherServerName}`;
        fileExplorerView.message = undefined;
        break;
      }
      case "rateLimited":
        fileExplorerView.description = "Following off — too many directory changes";
        fileExplorerView.message =
          `"${state.terminalName}" reported directory changes faster than Nexus can follow, so sync was stopped for this session. Toggle Follow Terminal Directory off and back on to resume.`;
        break;
    }
  };
  // Context keys for the three-way toolbar toggle (§8.1), driven off the same
  // derived state — same setContext + change-guard pattern as
  // TerminalRegistry.refreshContextKeys (only fire setContext when the value
  // actually changes). `followPaused` is derived from state.kind === "pinned"
  // since CwdSyncCoordinator exposes no raw isPaused() getter — getState()
  // already returns "off" whenever no SSH session is focused (regardless of
  // any internal pin), which is the right UX here: there is nothing to
  // "Resume" toward without a focused session.
  const refreshCwdSyncContextKeys = (state: CwdSyncState): void => {
    const following = cwdSyncCoordinator.isFollowing();
    const paused = state.kind === "pinned";
    if (lastCwdSyncFollowing !== following) {
      lastCwdSyncFollowing = following;
      void vscode.commands.executeCommand("setContext", "nexus.files.followingTerminal", following);
    }
    if (lastCwdSyncPaused !== paused) {
      lastCwdSyncPaused = paused;
      void vscode.commands.executeCommand("setContext", "nexus.files.followPaused", paused);
    }
  };
  const renderCwdSyncState = (): void => {
    const state = cwdSyncCoordinator.getState();
    renderCwdSyncViewState(state);
    refreshCwdSyncContextKeys(state);
  };
  const cwdSyncStateListener = cwdSyncCoordinator.onDidChangeState(renderCwdSyncState);
  context.subscriptions.push({ dispose: cwdSyncStateListener });
  renderCwdSyncState();

  const macroTreeProvider = new MacroTreeProvider((macro) => macroAutoTrigger.isDisabled(macro));
  // §4.10 — adopts the Hub's hand-rolled collapse persistence with a SEPARATE
  // globalState key: reusing the Hub's `collapsedFolderStatePersistence`/
  // `handleFolderStateChange` would let a macro folder path collapse/expand
  // the Hub's OWN folder of the same name (both are `FolderTreeItem`
  // instances, but each view's collapse state must stay independent).
  const macroCollapsedState = createCollapsedFolderState({
    state: context.globalState,
    storageKey: MACRO_COLLAPSED_FOLDERS_KEY,
    provider: macroTreeProvider,
    guard: createResetGenerationGuard(context.globalState),
    onError: (error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Failed to persist macro collapsed folder state: ${message}`);
    }
  });
  const macroCollapsedFolderStatePersistence = macroCollapsedState.persistence;
  const handleMacroFolderStateChange = (element: unknown, isCollapsed: boolean): void => {
    if (!(element instanceof FolderTreeItem)) {
      return;
    }
    macroCollapsedState.handleChange(element.folderPath, isCollapsed);
  };
  const macroView = vscode.window.createTreeView("nexusMacros", {
    treeDataProvider: macroTreeProvider,
    dragAndDropController: macroTreeProvider,
    showCollapseAll: true
  });
  const macroCollapseListener = macroView.onDidCollapseElement((e) => {
    handleMacroFolderStateChange(e.element, true);
  });
  const macroExpandListener = macroView.onDidExpandElement((e) => {
    handleMacroFolderStateChange(e.element, false);
  });
  const macroAutoTriggerListener = macroAutoTrigger.onDidChange(() => {
    macroTreeProvider.refresh();
  });
  const macroStoreSubscription = macroStore.onDidChange(() => {
    macroAutoTrigger.reload();
    updateMacroContext();
    macroTreeProvider.refresh();
  });
  context.subscriptions.push({ dispose: macroStoreSubscription });
  // NOTE: nothing on this path may call `saveMacros()` / `MacroStore.save()`. The listener
  // registered just above reaches `MacroAutoTrigger.reload()` synchronously, and `save()`
  // re-keys duplicate macro ids — so an activation-time save would clear a duplicate-id
  // conflict and compile both twins before the user has seen the tree's warning about it.
  // The legacy `slot` migration that used to run here is now a read-time normalization in
  // the store (`withMigratedSlot()`, storage/macroStore.ts).
  updateMacroContext();
  updatePassthroughContext();

  const sftpConfig = vscode.workspace.getConfiguration("nexus.sftp");
  const autoRefreshInterval = readBoundedNumber("nexus.sftp", "autoRefreshInterval", 10, 0, 60);
  fileExplorerProvider.setAutoRefreshInterval(autoRefreshInterval);
  const remoteWatchMode = sftpConfig.get<string>("remoteWatchMode", "auto") === "polling" ? "polling" as const : "auto" as const;
  fileExplorerProvider.setRemoteWatchMode(remoteWatchMode);
  // BLOCKER fix: `createTreeView()` never fires `onDidChangeVisibility` at
  // registration, so without an explicit seed both `fileExplorerProvider`'s
  // polling (`isViewVisible`) and `cwdSyncCoordinator`'s buffering
  // (`visible`) start out believing the view is hidden even in a freshly
  // opened window where it is already showing — the feature would then do
  // nothing until the user manually hid and reopened the File Explorer.
  // `wireViewVisibility` seeds both from `fileExplorerView.visible`
  // immediately, then keeps them updated via the real event.
  context.subscriptions.push(
    wireViewVisibility(fileExplorerView, (visible) => {
      fileExplorerProvider.setViewVisibility(visible);
      cwdSyncCoordinator.setViewVisible(visible);
      if (visible) {
        fileExplorerProvider.refresh();
      }
    })
  );

  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
  statusBarItem.command = "nexusCommandCenter.focus";
  statusBarItem.show();

  const syncViewsImmediate = (): void => {
    const snapshot = core.getSnapshot();
    nexusTreeProvider.setSnapshot(snapshot);
    tunnelTreeProvider.setSnapshot(snapshot);
    networkServerTreeProvider.setSnapshot(snapshot);
    inventoryStatusDecoration.update(snapshot);
    const totalTunnels = snapshot.activeTunnels.length + snapshot.remoteTunnels.length;
    statusBarItem.text = `$(terminal) Nexus: ${snapshot.activeSessions.length + snapshot.activeLocalShellSessions.length} sessions, ${totalTunnels} tunnels`;
    if (snapshot.remoteTunnels.length > 0) {
      statusBarItem.tooltip = `${snapshot.activeTunnels.length} local, ${snapshot.remoteTunnels.length} in other window`;
    } else {
      statusBarItem.tooltip = undefined;
    }

    const activeServerId = fileExplorerProvider.getActiveServerId();
    if (activeServerId && !core.isServerConnected(activeServerId)) {
      sftpService.disconnect(activeServerId);
      fileExplorerProvider.clearActiveServer();
      // §8.3: the pin clears automatically on an explorer server change —
      // this auto-disconnect path changes the explorer's active server just
      // as much as an explicit disconnect/browse does.
      cwdSyncCoordinator.notifyExplorerServerChanged();
    }
  };
  const viewSync = createCoalescedInvoker(syncViewsImmediate, 150);
  const syncViews = (): void => {
    viewSync.schedule();
  };
  syncViewsImmediate();

  // Both focus listeners share one deps object and delegate to
  // `sessionTerminalFocus.ts`, where the §5.3-rule-7 invariant ("editor focus
  // must NOT clear focusedSessionId") is documented and unit-tested. Keep these
  // wrappers thin — any focus policy belongs in those two functions.
  const focusChangeOptions: TerminalFocusChangeOptions = {
    core,
    activityIndicators: ctx.activityIndicators,
    target: ctx,
    resolveSessionId: resolveTrackedSessionForTerminal
  };

  const editorFocusListener = vscode.window.onDidChangeActiveTextEditor(() => {
    applyActiveEditorChange(focusChangeOptions);
  });

  const terminalActivityListener = vscode.window.onDidChangeActiveTerminal((terminal) => {
    applyActiveTerminalChange(focusChangeOptions, terminal ?? undefined);
  });


  // The two capability probes above answer from the LIVE registry each time a
  // row is built, and a third-party provider registers through the public API
  // whenever its own extension activates — which can be long after the Command
  // Center first painted. A registration touches nothing in core, so without
  // this subscription the rows keep the markers they were painted with and the
  // menu entries those markers gate stay unreachable (their commands are hidden
  // from the palette, since each one names a row). Disposal is the same
  // staleness the other way and comes through the same event.
  //
  // Through `syncViews`, not `syncViewsImmediate`: a host extension registering
  // several providers in one activate() emits one event each, and the coalescer
  // every core change already goes through collapses that burst into a single
  // paint.
  const unsubscribeProviderRegistry = inventoryProviderRegistry.onDidChange(() => {
    syncViews();
  });
  const unsubscribeCore = core.onDidChange((snapshot) => {
    highlightProfileService.updateSavedSelections(snapshot);
    syncViews();
  });
  const unsubscribeTunnel = tunnelManager.onDidChange((event) => {
    if (event.type === "started") {
      // A start already in progress can emit after bulk removal. Keep that
      // orphan out of both the core snapshot and the cross-window registry;
      // startTunnel stops it as soon as the manager returns.
      if (!isTunnelStartCurrent(core, event.tunnel.profileId, event.tunnel.serverId)) {
        return;
      }
      core.registerTunnel(event.tunnel);
      registrySync.registerTunnel(event.tunnel).catch((error: unknown) => {
        console.error("[Nexus] tunnel registry registration failed", error);
      });
      const logger = loggerFactory.create("tunnel", event.tunnel.id);
      logger.log(
        `started profile=${event.tunnel.profileId} local=${event.tunnel.localPort} remote=${event.tunnel.remoteIP}:${event.tunnel.remotePort}`
      );
      logger.close();
      return;
    }
    if (event.type === "traffic") {
      core.updateTunnelTraffic(event.tunnelId, event.bytesIn, event.bytesOut);
      return;
    }
    if (event.type === "stopped") {
      return handleTunnelStopped(core, registrySync, event);
    }
    if (event.type === "error") {
      const message = event.error instanceof Error ? event.error.message : event.message;
      const active = event.tunnelId
        ? core.getSnapshot().activeTunnels.find((item) => item.id === event.tunnelId)
        : undefined;
      const profile = active ? core.getTunnel(active.profileId) : undefined;
      const route = profile ? formatTunnelRoute(profile) : (active ? `${active.localPort} -> ${active.remoteIP}:${active.remotePort}` : undefined);
      if (message.includes("Channel open failure: Connection refused")) {
        void vscode.window.showErrorMessage(
          `Nexus tunnel error: Remote endpoint refused ${route ?? "requested route"}. Verify target host/port service is listening and reachable from SSH server.`
        );
        return;
      }
      void vscode.window.showErrorMessage(
        `Nexus tunnel error${profile ? ` (${profile.name})` : ""}: ${message}${route ? ` [${route}]` : ""}`
      );
    }
  });

  const focusSessionCommand = vscode.commands.registerCommand("nexus.focusSessionTerminal", (sessionId: string, type: SessionTerminalType) => {
    focusSessionTerminal(
      {
        core,
        sessionTerminals,
        serialTerminals,
        localShellTerminals,
        localServerTerminals,
        activityIndicators: ctx.activityIndicators,
        onTerminalFocused: (terminal) => {
          ctx.focusedTerminal = terminal;
          core.setFocusedSession(sessionId);
        }
      },
      sessionId,
      type
    );
  });

  const refreshCommand = vscode.commands.registerCommand("nexus.refresh", async () => {
    await core.initialize();
    viewSync.flush();
    scriptTreeProvider.refresh();
  });

  const windowFocusListener = vscode.window.onDidChangeWindowState((state) => {
    if (state.focused) {
      registrySync.syncNow().catch((error: unknown) => {
        console.error("[Nexus] tunnel registry sync failed", error);
      });
    }
  });

  const configChangeListener = vscode.workspace.onDidChangeConfiguration((event) => {
    if (
      event.affectsConfiguration("nexus.terminal.macros.autoTrigger") ||
      event.affectsConfiguration("nexus.terminal.macros.defaultCooldown") ||
      event.affectsConfiguration("nexus.terminal.macros.bufferLength")
    ) {
      macroAutoTrigger.reload();
    }
    if (event.affectsConfiguration("nexus.terminal.keyboardPassthrough") || event.affectsConfiguration("nexus.terminal.passthroughKeys")) {
      updatePassthroughContext();
    }
    if (event.affectsConfiguration("nexus.terminal.highlighting")) {
      highlighter.reload();
      highlightProfileService.reload();
    }
    if (event.affectsConfiguration("nexus.logging.terminalOutputTrace")) {
      // Applies to sessions that are already open — loggers read the flag per
      // chunk through the provider handed to TerminalLoggerFactory.
      terminalOutputTraceEnabled = readTerminalOutputTrace();
    }
    if (
      event.affectsConfiguration("terminal.integrated.sendKeybindingsToShell") ||
      event.affectsConfiguration("terminal.integrated.commandsToSkipShell") ||
      event.affectsConfiguration("window.enableMenuBarMnemonics")
    ) {
      // Re-check on relevant settings changes. The once-per-session cap means
      // this re-arms the hint only if it was healthy at startup and just became
      // blocked (or if the user toggled before the first toast fired).
      void maybeWarnMacroKeybindingsBlocked(context);
    }
    if (event.affectsConfiguration("nexus.ui.showTreeDescriptions")) {
      nexusTreeProvider.refresh();
    }
    if (
      event.affectsConfiguration("nexus.ssh.connectionTimeout") ||
      event.affectsConfiguration("nexus.ssh.keepaliveInterval") ||
      event.affectsConfiguration("nexus.ssh.keepaliveCountMax")
    ) {
      sshConnector.updateConnectionOptions(readSshConnectionOptions());
    }
    if (event.affectsConfiguration("nexus.ssh.proxyTimeout")) {
      proxiedFactory.updateProxyTimeout(readBoundedMs("nexus.ssh", "proxyTimeout", 60, 5, 300));
    }
    if (event.affectsConfiguration("nexus.tunnel.socks5HandshakeTimeout")) {
      tunnelManager.updateSocks5HandshakeTimeout(readBoundedMs("nexus.tunnel", "socks5HandshakeTimeout", 10, 2, 60));
    }
    if (event.affectsConfiguration("nexus.serial.rpcTimeout")) {
      serialSidecar.updateRpcTimeout(readBoundedMs("nexus.serial", "rpcTimeout", 10, 2, 60));
    }
    if (
      event.affectsConfiguration("nexus.sftp.cacheTtlSeconds") ||
      event.affectsConfiguration("nexus.sftp.maxCacheEntries") ||
      event.affectsConfiguration("nexus.sftp.commandTimeout") ||
      event.affectsConfiguration("nexus.sftp.operationTimeout") ||
      event.affectsConfiguration("nexus.sftp.deleteDepthLimit") ||
      event.affectsConfiguration("nexus.sftp.deleteOperationLimit") ||
      event.affectsConfiguration("nexus.sftp.maxOpenFileSizeMB")
    ) {
      sftpService.updateConfig(readSftpServiceConfig());
    }
    if (event.affectsConfiguration("nexus.sftp.autoRefreshInterval")) {
      const interval = readBoundedNumber("nexus.sftp", "autoRefreshInterval", 10, 0, 60);
      fileExplorerProvider.setAutoRefreshInterval(interval);
    }
    if (event.affectsConfiguration("nexus.sftp.remoteWatchMode")) {
      const mode = vscode.workspace.getConfiguration("nexus.sftp").get<string>("remoteWatchMode", "auto") === "polling" ? "polling" as const : "auto" as const;
      fileExplorerProvider.setRemoteWatchMode(mode);
    }
    if (event.affectsConfiguration("nexus.sftp.maxOpenFileSizeMB")) {
      fileExplorerProvider.refresh();
    }
    if (event.affectsConfiguration("nexus.networkServers")) {
      // Pushes the new values to the daemon so a stopped service picks them up
      // on its next start without an extra round trip. Running services keep
      // what they launched with until explicitly restarted.
      void networkServerManager.syncConfiguration();
      // Configuration rows (TFTP root, DHCP pool, static reservations) render
      // straight from settings, so they go stale without an explicit repaint —
      // no NexusCore state changed here to drive one.
      networkServerTreeProvider.refresh();
    }
  });

  const serverDisposables = registerServerCommands(ctx);
  const quickConnect = new QuickConnectCommands(ctx, sshCredentialRuntime.quickConnectFactory);
  ctx.listQuickSerialPortOwners = () => quickConnect.listSerialPortOwners();
  context.subscriptions.push(quickConnect);
  const serverMacroDisposables = registerServerMacroCommands(ctx);
  const bmcDisposables = registerBmcCommands(ctx);
  const tunnelDisposables = registerTunnelCommands(ctx);
  const serialSendPanel = new SerialSendPanel({
    preferences: createSerialSendPreferences(context.globalState),
    macroShortcuts: { getBoundShortcuts: getBoundMacroShortcuts, onDidChange: onDidChangeMacroShortcuts }
  });
  const serialSendCommands = new SerialSendCommands({
    core,
    serialTerminals,
    terminalRegistry,
    panel: serialSendPanel,
    onDedicatedSessionsChanged: sessionIds => nexusTreeProvider.setDedicatedSerialSessions(sessionIds)
  });
  ctx.serialSendCommands = serialSendCommands;
  const serialDisposables = registerSerialCommands(ctx);
  const localShellDisposables = registerLocalShellCommands(ctx);
  const networkServerDisposables = registerNetworkServerCommands({ ...ctx, networkServerManager });
  const networkServerProfileDisposables = registerNetworkServerProfileCommands({ ...ctx, networkServerManager });
  const networkServerTransferDisposables = registerNetworkServerTransferCommands({ ...ctx, networkServerManager });
  const localServerCloseListener = wireLocalServerTerminalCloseListener({
    core,
    localServerTerminals,
    manager: localServerManager
  });
  const localServerCtx = { ...ctx, localServerManager } as const;
  const localServerDisposables = registerLocalServerCommands(localServerCtx);
  registerTerminalTabCommands(context, {
    registry: terminalRegistry,
    sessionTerminals: ctx.sessionTerminals,
    serialTerminals: ctx.serialTerminals,
    localShellTerminals: ctx.localShellTerminals,
    localServerTerminals: ctx.localServerTerminals
  });
  // localServerCtx, not ctx: a folder's Delete contents stops the Local Servers
  // it deletes, exactly as Remove Local Server does.
  const profileDisposables = registerProfileCommands(localServerCtx);
  const settingsDisposables = registerSettingsCommands(
    () => ctx.sessionLogDir,
    (id) => ({
      ...highlightProfileService.countProfileReferences(id),
      templates: core.getSnapshot().deviceTemplates.filter((template) => template.fields.highlightProfileId?.value === id).length
    })
  );
  const authProfileDisposables = registerAuthProfileCommands(ctx);
  const externalCredentialDisposables = registerExternalCredentialCommands(ctx);
  const deviceTemplateDisposables = registerDeviceTemplateCommands(ctx, inventoryProviderRegistry);
  const savedFilterDisposables = registerSavedFilterCommands(ctx, inventoryProviderRegistry);
  // F1 — same objects nexus.server.remove tears down with (ctx carries core/tunnelManager/sshPool).
  const inventoryTeardown: InventoryRuntimeTeardown = {
    teardownServerRuntime: (serverId: string, shouldAbort?: () => boolean) => teardownServerRuntime(ctx, serverId, shouldAbort)
  };
  // Registered BEFORE the poll is created: the poll's arm fire runs
  // `nexus.inventory.refreshStatus`, so that command must exist first.
  const inventoryDisposables = registerInventoryCommands(
    core,
    inventoryProviderRegistry,
    secretVault,
    inventoryTeardown,
    containerlabActivation,
    externalCredentialResolver
  );
  // LIVE STATUS — opt-in poll of lab running status, gated on the Command
  // Center being visible and on the SOURCE's own Lab Status Poll Interval field
  // being > 0. Seeds from commandCenterView.visible up front (createTreeView
  // never fires the visibility event at registration), re-arms/stops whenever a
  // source is added, edited or removed, and is disposed with the extension.
  //
  // The polled providers are those that declare a poll-interval reader in
  // statusPollSources.ts (currently EVE-NG, Proxmox, GNS3, and Containerlab — the built-ins
  // with a `fetchStatus`); the mapping itself lives there so it stays
  // unit-testable. Adding a provider with `fetchStatus` means adding it there
  // too: that map is keyed by provider id and nothing derives it, so a new
  // provider is silently never polled until someone edits it.
  const inventoryStatusPoll = startInventoryStatusPoll({
    view: commandCenterView,
    getSources: () => statusPollSources(core.getSnapshot().inventorySources),
    // NexusCore's own change event covers every way the set or its intervals can
    // move — add/edit/remove a source, a backup import, the one-time migration
    // of the retired global setting — so no separate configuration listener is
    // needed now that the interval no longer lives in settings.
    onDidChangeSources: (listener) => ({ dispose: core.onDidChange(listener) }),
    // Return the thenable so the source's in-flight latch can await its sweep.
    // `sourceId` narrows the refresh to this one source (refreshStatus already
    // takes a source id, and `resolveSourceIdArg` reads it off the argument
    // object), and the `__poll` marker tells it this is the background path, so
    // it stays silent on total failure (the manual command warns instead).
    // The command answers with the sources it did NOT refresh — busy with a
    // sibling command, missing a declared credential, or refused because the
    // extension now answering its provider id declares a different shape than
    // the source was configured against. This fire names exactly one source, so
    // that answer is the whole verdict on it, and the poll uses it to tell a
    // fire that ran from one that was declined. A declined source retries
    // (see the poll's own doc for the cadence — a decline backs off a WARMING
    // schedule and leaves a STEADY one alone), which is how an Edit Source save
    // that held the source's claim across the change event, or a backup restore
    // whose credentials land after the record, still gets fresh status within
    // seconds. Nothing here (or anywhere else) notifies the poll when a blocker
    // clears — and the trust refusal does not clear on its own at all: it ends
    // only when the user answers Continue on a path that asks.
    fire: (sourceId) =>
      Promise.resolve(
        vscode.commands.executeCommand("nexus.inventory.refreshStatus", { sourceId, __poll: true })
      ).then((outcome) => {
        const unrefreshed = (outcome as { unrefreshedSourceIds?: unknown })?.unrefreshedSourceIds;
        // Anything that is not an explicit "did not run for this source" reads
        // as RAN — the conservative direction, since only a decline defers.
        return { ran: !(Array.isArray(unrefreshed) && unrefreshed.includes(sourceId)) };
      })
  });
  context.subscriptions.push(inventoryStatusPoll);
  // Bulk config changes remove profiles without going through their individual
  // Remove commands. Supply the same teardown operations here; configCommands
  // releases its mutation lock before waiting on SSH tunnels.
  const liveViewTrees = () => [
    { provider: nexusTreeProvider, persistence: collapsedFolderStatePersistence },
    { provider: macroTreeProvider, persistence: macroCollapsedFolderStatePersistence }
  ];
  const configDisposables = registerConfigCommands(core, secretVault, context, {
    revokeExternalCredentialApprovals: sshCredentialRuntime.revokeExternalCredentialApprovals,
    getReferencedHighlightProfileIds: () => highlightProfileService.getReferencedProfileIds(),
    stopLocalServer: (configId) => stopLocalServerForRemoval(localServerCtx, configId),
    stopNetworkServices: () => stopRunningNetworkServices(core, networkServerManager),
    teardownServerRuntime: (serverId, shouldAbort) => teardownServerRuntime(ctx, serverId, shouldAbort),
    stopTunnel: (activeTunnelId) => ctx.tunnelManager.stop(activeTunnelId),
    activeTunnelIdForProfile: (profileId) => ctx.tunnelManager.getActiveTunnelId(profileId),
    multiplexingDefault: ctx.sshPool.multiplexingDefault,
    closeSerialProfileTerminals: (profileId) => closeSerialProfileTerminals(ctx, profileId),
    closeLocalShellProfileTerminals: (profileId) => closeLocalShellProfileTerminals(ctx, profileId),
    closeQuickConnectTerminals: () => quickConnect.closeAll(),
    resetViewState: () => resetLiveViewState({ trees: liveViewTrees(), cwdSync: cwdSyncCoordinator }),
    resumeViewState: () => resumeLiveViewState(liveViewTrees()),
    resetTerminalAppearance: async () => {
      await colorSchemeService.reset();
      TerminalAppearancePanel.refreshOpen();
    },
    refreshSerialSendPreferences: () => serialSendPanel.refreshPreferences()
  });

  // One-time offer to import ~/.ssh/config, shown at most once ever. Strictly
  // fire-and-forget: the helper owns every guard and never rejects, so nothing
  // here can delay or fail activation. See sshConfigImportOffer.ts.
  //
  // DELIBERATELY DOWN HERE, not beside detectOrphanNexusTerminals where it
  // started. It needs two things that only exist at this point:
  //
  //  - `core`, initialized. The offer counts hosts it can actually import, and
  //    that means subtracting the servers already in Nexus. Offering "Nexus
  //    found 12 SSH hosts… Import?" and then answering "All 12 are already in
  //    Nexus — nothing to import" spends the one offer this user will ever get
  //    on a notification with no action behind it.
  //  - `nexus.config.import.sshConfig`, registered by the line above. VS Code
  //    would resolve the dispatch against the in-flight activation anyway (the
  //    command is contributed, so `executeCommand` awaits activation rather
  //    than rejecting), and the offer is `void`-ed so activate() never awaits
  //    it — but dispatching a command that is already there needs no argument
  //    about who awaits whom.
  void maybeOfferSshConfigImport(context, core);
  const serialMacroTargetResolver = createSerialMacroTargetResolver(terminalRegistry, createSerialMacroNewlineLookup(serialTerminals, core));
  const macroDisposables = registerMacroCommands(() => {
    return buildMacroProfileInputsFromSnapshot(core.getSnapshot());
  }, serialMacroTargetResolver, createFocusedSendBoxMacroTarget(serialSendPanel, terminalRegistry, serialMacroTargetResolver));
  const disableTriggerCmd = vscode.commands.registerCommand("nexus.macro.disableTrigger", (item?: MacroTreeItem) => {
    if (item?.macro.triggerPattern) {
      macroAutoTrigger.setDisabled(item.macro, true);
    }
  });
  const enableTriggerCmd = vscode.commands.registerCommand("nexus.macro.enableTrigger", (item?: MacroTreeItem) => {
    if (item?.macro.triggerPattern) {
      macroAutoTrigger.setDisabled(item.macro, false);
    }
  });
  const fileDisposables = registerFileCommands(ctx);
  const cwdSyncDisposables = registerCwdSyncCommands(ctx);

  const uriHandlerRegistration = vscode.window.registerUriHandler(createNexusUriHandler({ core }));

  const appearanceCommand = vscode.commands.registerCommand("nexus.terminal.appearance", () => {
    TerminalAppearancePanel.open(colorSchemeService);
  });
  const fixMacroKeybindingsCommand = vscode.commands.registerCommand(
    "nexus.settings.fixMacroKeybindings",
    () => confirmAndRepairMacroKeybindings()
  );

  context.subscriptions.push(
    commandCenterView,
    collapseListener,
    expandListener,
    tunnelView,
    networkServerView,
    settingsView,
    settingsTreeProvider,
    macroAutoTrigger,
    macroView,
    macroCollapseListener,
    macroExpandListener,
    macroAutoTriggerListener,
    scriptRuntimeManager,
    scriptOutputChannel,
    localShellOutputChannel,
    scriptTreeProvider,
    scriptCodeLensProvider,
    scriptsView,
    scriptCodeLensRegistration,
    scriptStatusBarItem,
    scriptLockStatusBarItem,
    scriptStatusBarListener,
    {
      dispose: () => {
        if (scriptStatusBarTick) clearInterval(scriptStatusBarTick);
        for (const t of scriptWatchdogs.values()) clearTimeout(t);
        scriptWatchdogs.clear();
      }
    },
    ...scriptCommandDisposables,
    fileExplorerView,
    fsRegistration,
    fileSystemProvider,
    elevationBroker,
    { dispose: elevationTeardownListener },
    editAsRootHintListener,
    statusBarItem,
    refreshCommand,
    settingsGuard,
    settingsGuardReportCommand,
    fixMacroKeybindingsCommand,
    uriHandlerRegistration,
    focusSessionCommand,
    filterCommand,
    filterClearCommand,
    appearanceCommand,
    windowFocusListener,
    configChangeListener,
    editorFocusListener,
    terminalActivityListener,
    ...serverDisposables,
    ...serverMacroDisposables,
    ...bmcDisposables,
    ...tunnelDisposables,
    serialSendCommands,
    ...serialDisposables,
    ...localShellDisposables,
    ...networkServerDisposables,
    ...networkServerProfileDisposables,
    ...networkServerTransferDisposables,
    localServerCloseListener,
    ...localServerDisposables,
    ...profileDisposables,
    ...settingsDisposables,
    ...authProfileDisposables,
    ...externalCredentialDisposables,
    ...deviceTemplateDisposables,
    ...savedFilterDisposables,
    ...inventoryDisposables,
    ...configDisposables,
    ...macroDisposables,
    disableTriggerCmd,
    enableTriggerCmd,
    ...fileDisposables,
    ...cwdSyncDisposables,
    {
      dispose: () => {
        void collapsedFolderStatePersistence.flush();
        collapsedFolderStatePersistence.dispose();
      }
    },
    {
      dispose: () => {
        void macroCollapsedFolderStatePersistence.flush();
        macroCollapsedFolderStatePersistence.dispose();
      }
    },
    {
      dispose: () => {
        unsubscribeCore();
        unsubscribeProviderRegistry();
        const shutdownReason = "Nexus extension is shutting down. This session has been closed.";
        const snapshot = core.getSnapshot();
        for (const session of snapshot.activeSessions) {
          try {
            session.pty?.markShuttingDown(shutdownReason);
          } catch (err) {
            // One misbehaving PTY must not block the others from getting a banner.
            console.error("[Nexus] markShuttingDown failed for SSH session", session.id, err);
          }
        }
        for (const session of snapshot.activeSerialSessions) {
          try {
            session.pty?.markShuttingDown(shutdownReason);
          } catch (err) {
            console.error("[Nexus] markShuttingDown failed for serial session", session.id, err);
          }
        }
        for (const session of snapshot.activeLocalShellSessions) {
          try {
            session.pty?.markShuttingDown(shutdownReason);
          } catch (err) {
            console.error("[Nexus] markShuttingDown failed for local shell session", session.id, err);
          }
        }
        serialTerminals.clear();
        localShellTerminals.clear();
        serialSidecar.dispose();
        fileExplorerProvider.dispose();
        sftpService.dispose();
        pendingTunnelShutdown = stopTunnelsForShutdown(
          () => tunnelManager.stopAll(),
          unsubscribeTunnel,
          registrySync,
          () => pool.dispose()
        ).catch((error: unknown) => {
          console.error("[Nexus] tunnel shutdown failed", error);
        });
        // Kills the daemon child explicitly rather than relying on subscription
        // order, so UDP 69/67 are released before the host process goes away.
        networkServerManager.dispose();
        viewSync.dispose();
      }
    }
  );

  return createNexusExtensionApi(inventoryProviderRegistry);
}

export async function deactivate(): Promise<void> {
  // Cleanup is handled via context.subscriptions disposables. VS Code calls
  // this function first and disposes those subscriptions immediately
  // afterwards, without waiting for the promise returned here — so the PTY
  // teardown that pushes each session's transcript tail into the writer has
  // not run yet at this point. Yield a turn to let it run, then wait for the
  // tail to actually reach disk: the writer is buffered, and a drain that was
  // already in flight when the tail was queued can only chain it, which
  // nothing else in the teardown path would wait on.
  //
  // The wait is bounded inside flushSessionTranscripts — a hung filesystem
  // must not hold extension-host shutdown open.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  // The subscription disposer also starts tunnel shutdown. Keep this host
  // alive until stopped events publish any reverse-bind reservations.
  await Promise.all([flushSessionTranscripts(), pendingTunnelShutdown]);
}
