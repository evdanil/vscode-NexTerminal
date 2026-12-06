import * as vscode from "vscode";
import { registerAboutView } from "./ui/aboutView";
import { repositoryBlobUrl } from "./utils/repositoryLinks";
import type { NexusExtensionApi } from "./services/inventory/publicApi";

class StaticTreeProvider implements vscode.TreeDataProvider<vscode.TreeItem> {
  public constructor(private readonly label: string) {}

  public readonly onDidChangeTreeData: vscode.Event<vscode.TreeItem | undefined> = new vscode.EventEmitter<
    vscode.TreeItem | undefined
  >().event;

  public getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
    return element;
  }

  public getChildren(): vscode.ProviderResult<vscode.TreeItem[]> {
    const item = new vscode.TreeItem(this.label, vscode.TreeItemCollapsibleState.None);
    item.description = "Desktop host required";
    item.iconPath = new vscode.ThemeIcon("info");
    return [item];
  }
}

const unsupportedCommands = [
  "nexus.refresh",
  "nexus.server.add",
  "nexus.server.edit",
  "nexus.server.remove",
  "nexus.server.connect",
  "nexus.server.quickConnect",
  "nexus.server.saveQuickConnectProfile",
  "nexus.server.disconnect",
  "nexus.server.copyInfo",
  "nexus.server.duplicate",
  "nexus.server.rename",
  "nexus.server.deployKey",
  "nexus.tunnel.add",
  "nexus.tunnel.edit",
  "nexus.tunnel.remove",
  "nexus.tunnel.start",
  "nexus.tunnel.startItem",
  "nexus.tunnel.stop",
  "nexus.tunnel.stopItem",
  "nexus.tunnel.restart",
  "nexus.tunnel.copyInfo",
  "nexus.tunnel.duplicate",
  "nexus.serial.add",
  "nexus.serial.edit",
  "nexus.serial.remove",
  "nexus.serial.listPorts",
  "nexus.serial.connect",
  "nexus.serial.disconnect",
  "nexus.serial.copyInfo",
  "nexus.serial.duplicate",
  "nexus.serial.rename",
  "nexus.serial.sendBreak",
  "nexus.serial.openSendBox",
  "nexus.serial.useDirectInput",
  "nexus.localShell.add",
  "nexus.localShell.edit",
  "nexus.localShell.remove",
  "nexus.localShell.connect",
  "nexus.localShell.runWithScript",
  "nexus.localShell.disconnect",
  "nexus.localShell.copyInfo",
  "nexus.localShell.duplicate",
  "nexus.localShell.rename",
  "nexus.group.connect",
  "nexus.group.disconnect",
  "nexus.group.rename",
  "nexus.settings.openPanel",
  "nexus.settings.openJson",
  "nexus.settings.openLogDir",
  "nexus.settings.resetAll",
  "nexus.settings.fixMacroKeybindings",
  "nexus.settingsGuard.showReport",
  "nexus.openHighlightRuleEditor",
  "nexus.tunnel.openBrowser",
  "nexus.profile.add",
  "nexus.profile.addToFolder",
  "nexus.profile.actions",
  "nexus.profile.connectSelected",
  "nexus.group.add",
  "nexus.group.addToFolder",
  "nexus.group.remove",
  "nexus.config.export",
  "nexus.config.export.backup",
  "nexus.config.import",
  "nexus.config.import.mobaxterm",
  "nexus.config.import.securecrt",
  "nexus.config.import.sshConfig",
  "nexus.config.import.inventory",
  "nexus.config.completeReset",
  "nexus.inventory.addSource",
  "nexus.inventory.editSource",
  "nexus.inventory.removeSource",
  "nexus.inventory.syncNow",
  "nexus.inventory.syncFolderSource",
  "nexus.inventory.refreshStatus",
  "nexus.inventory.manage",
  "nexus.inventory.startNode",
  "nexus.inventory.stopNode",
  "nexus.inventory.openWebConsole",
  "nexus.macro.editor",
  "nexus.macro.add",
  "nexus.macro.addFromTemplate",
  "nexus.macro.edit",
  "nexus.macro.remove",
  "nexus.macro.run",
  "nexus.macro.runBinding",
  "nexus.macro.moveUp",
  "nexus.macro.moveDown",
  "nexus.macro.assignSlot",
  "nexus.macro.runItem",
  "nexus.macro.disableTrigger",
  "nexus.macro.enableTrigger",
  "nexus.macro.copySecret",
  "nexus.macro.pasteSecret",
  "nexus.macro.copyAllAsJson",
  "nexus.macro.newFolder",
  "nexus.macro.moveToFolder",
  "nexus.macro.addToFolder",
  "nexus.macro.renameFolder",
  "nexus.macro.removeFolder",
  "nexus.files.browse",
  "nexus.files.open",
  "nexus.files.upload",
  "nexus.files.uploadToDir",
  "nexus.files.download",
  "nexus.files.delete",
  "nexus.files.rename",
  "nexus.files.createDir",
  "nexus.files.createDirInDir",
  "nexus.files.createFile",
  "nexus.files.createFileInDir",
  "nexus.files.goToPath",
  "nexus.files.goHome",
  "nexus.files.copyPath",
  "nexus.files.refresh",
  "nexus.files.disconnect",
  "nexus.files.followTerminal",
  "nexus.files.unfollowTerminal",
  "nexus.files.resumeFollowTerminal",
  "nexus.files.syncFromTerminal",
  "nexus.filter",
  "nexus.filter.clear",
  "nexus.terminal.appearance",
  "nexus.authProfile.add",
  "nexus.authProfile.manage",
  "nexus.authProfile.revokeExternalApprovals",
  "nexus.authProfile.continueExternalApproval",
  "nexus.authProfile.cancelExternalApproval",
  "nexus.authProfile.applyToFolder",
  "nexus.authProfile.applyToServer",
  "nexus.deviceTemplate.add",
  "nexus.deviceTemplate.manage",
  "nexus.deviceTemplate.edit",
  "nexus.deviceTemplate.delete",
  "nexus.deviceTemplate.applyToFolder",
  "nexus.deviceTemplate.editRules",
  "nexus.savedFilter.manage",
  "nexus.script.run",
  "nexus.script.runQuick",
  "nexus.script.stop",
  "nexus.script.new",
  "nexus.script.newInFolder",
  "nexus.script.newFolder",
  "nexus.script.newFolderInFolder",
  "nexus.script.refresh",
  "nexus.script.openOutput",
  "nexus.script.openDocs",
  "nexus.script.openExamples",
  "nexus.script.delete",
  "nexus.script.edit",
  "nexus.script.openScriptsFolder",
  "nexus.script.revealInExplorer",
  "nexus.server.runWithScript",
  "nexus.server.runMacro",
  // Both need a local shell (ipmitool) or a desktop browser handoff, neither of
  // which the web host provides — the ordinary desktop-only fallback.
  "nexus.server.connectBmcSol",
  "nexus.server.openBmcWebConsole",
  "nexus.serial.runWithScript",
  "nexus.server.testConnection",
  "nexus.serial.testConnection",
  "nexus.terminal.selectHighlightProfile",
  "nexus.terminal.reset",
  "nexus.terminal.clearScrollback",
  "nexus.terminal.copyAll",
  "nexus.files.editAsRoot",
  // The embedded TFTP and DHCP services bind privileged UDP ports from a
  // spawned Node daemon and serve a directory off the local filesystem. The web
  // host has no child processes, no UDP sockets and no filesystem, so every one
  // of these is desktop-only — including the profile and transfer commands,
  // which are meaningless without a service to point them at.
  "nexus.networkServer.start",
  "nexus.networkServer.stop",
  "nexus.networkServer.restart",
  "nexus.networkServer.quickAdjust",
  "nexus.networkServer.edit",
  "nexus.networkServer.editItem",
  "nexus.networkServer.inspectLogs",
  "nexus.networkServer.tftp.cancelTransfer",
  "nexus.networkServer.tftp.clearHistory",
  "nexus.networkServer.profile.saveCurrent",
  "nexus.networkServer.profile.apply",
  "nexus.networkServer.profile.rename",
  "nexus.networkServer.profile.duplicate",
  "nexus.networkServer.profile.remove",
  // Local Server processes are spawned via node:child_process, which the web
  // host has no equivalent for — every one of these commands is desktop-only.
  "nexus.localServer.add",
  "nexus.localServer.start",
  "nexus.localServer.stop",
  "nexus.localServer.restart",
  "nexus.localServer.inspectLogs",
  "nexus.localServer.edit",
  "nexus.localServer.remove",
  "nexus.localServer.rename",
  "nexus.localServer.duplicate",
  "nexus.localServer.copyInfo",
  "nexus.localServer.moveToFolder"
];

export function activate(context: vscode.ExtensionContext): NexusExtensionApi {
  const commandCenterView = vscode.window.createTreeView("nexusCommandCenter", {
    treeDataProvider: new StaticTreeProvider("Nexus SSH requires desktop VS Code"),
    showCollapseAll: false
  });
  const tunnelsView = vscode.window.createTreeView("nexusTunnels", {
    treeDataProvider: new StaticTreeProvider("Nexus tunnels require desktop VS Code"),
    showCollapseAll: false
  });
  const networkServersView = vscode.window.createTreeView("nexusNetworkServers", {
    treeDataProvider: new StaticTreeProvider("Nexus network servers require desktop VS Code"),
    showCollapseAll: false
  });
  const fileExplorerView = vscode.window.createTreeView("nexusFileExplorer", {
    treeDataProvider: new StaticTreeProvider("Nexus file explorer requires desktop VS Code"),
    showCollapseAll: false
  });
  registerAboutView(context);
  const commandRegistrations = unsupportedCommands.map((commandId) =>
    vscode.commands.registerCommand(commandId, () => {
      void vscode.window.showWarningMessage(
        "Nexus runtime features are unavailable in the web extension host. Use desktop VS Code."
      );
    })
  );
  const macroDocsCommand = vscode.commands.registerCommand("nexus.macro.openDocs", async () => {
    await vscode.env.openExternal(vscode.Uri.parse(repositoryBlobUrl("docs/macros.md")));
  });

  context.subscriptions.push(
    commandCenterView,
    tunnelsView,
    networkServersView,
    fileExplorerView,
    ...commandRegistrations,
    macroDocsCommand
  );

  // F17 — web build parity: same API shape as the desktop activate(), but every
  // call throws rather than silently no-opping a third party's provider registration.
  return Object.freeze({
    contractVersion: 1,
    registerInventoryProvider(): { dispose(): void } {
      throw new Error("Nexus inventory providers are not available in the browser build.");
    }
  });
}

export function deactivate(): void {}
