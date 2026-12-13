import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { createEveNgProvider, readEveNgStatusPollSeconds } from "../../src/services/inventory/providers/eveNgProvider";
import { createBuiltInProviders } from "../../src/services/inventory/builtInProviders";
import { SHIPPED_IMPORTER_NAMES } from "../../src/utils/shippedImporters";
import { SERIAL_SEND_FOCUS_CONTEXT, SERIAL_SEND_VIEW_TYPE } from "../../src/ui/serialSendConstants";

const repoRoot = path.resolve(__dirname, "..", "..");
const readDoc = (relativePath: string) => readFileSync(path.join(repoRoot, relativePath), "utf8");
const packageJson = JSON.parse(readDoc("package.json")) as {
  dependencies: Record<string, string>;
  description: string;
  keywords: string[];
  activationEvents?: string[];
  configurationDefaults?: Record<string, unknown>;
  contributes: {
    commands: Array<{ command: string; title: string; category?: string; enablement?: string; icon?: string }>;
    menus: Record<string, Array<{ command: string; when?: string; group?: string }>>;
    configuration?: { properties?: Record<string, any> };
    views?: Record<string, Array<{ id: string; name: string; type?: string; visibility?: string }>>;
    viewsWelcome?: Array<{ view: string; contents: string }>;
    walkthroughs?: Array<{
      id: string;
      when: string;
      steps: Array<{
        id: string;
        description: string;
        completionEvents: string[];
        media: { image: string; altText: string };
      }>;
    }>;
    keybindings?: Array<{ command: string; key: string; mac?: string; when?: string; args?: Record<string, unknown> }>;
  };
};
const functionalDocs = readDoc("docs/functional-documentation.md");

/**
 * The user-facing documentation: the README (the Marketplace listing) plus
 * every guide anywhere under docs/. The README keeps one line per feature and
 * the detail lives in the guides, so a presence check reads the guide that now
 * holds the text, and an ABSENCE check must scan all of them — a stale string
 * reintroduced into any one guide still reaches a reader.
 *
 * Walked recursively rather than listed, so a guide added later — in a new
 * subfolder too, the way docs/inventory/ was — is covered without anyone
 * remembering to add it here. Two kinds of file are left out on purpose:
 * - the contributor references, which may name retired keys and internals in
 *   order to explain them;
 * - docs/plans/ and docs/superpowers/, which are gitignored and local-only
 *   (AGENTS.md "Don't commit"): they never reach CI or a reader, and old plans
 *   quote retired strings, so sweeping them would fail on a maintainer's
 *   checkout and nowhere else.
 */
const CONTRIBUTOR_REFERENCES = ["docs/functional-documentation.md", "docs/network-server-daemon-protocol.md"];
const LOCAL_ONLY_DIRS = ["docs/plans/", "docs/superpowers/"];
const userGuidePaths = readdirSync(path.join(repoRoot, "docs"), { recursive: true, encoding: "utf8" })
  .map((file) => `docs/${file.split(path.sep).join("/")}`)
  .filter((file) => file.endsWith(".md"))
  .filter((file) => !CONTRIBUTOR_REFERENCES.includes(file) && !LOCAL_ONLY_DIRS.some((dir) => file.startsWith(dir)))
  .sort();
const userDocs: ReadonlyArray<readonly [string, string]> = [
  ["README.md", readDoc("README.md")],
  ...userGuidePaths.map((p) => [p, readDoc(p)] as const)
];
/**
 * A presence check reads its guide FROM the corpus, never from disk, so every
 * file a presence check relies on is guaranteed to be under the absence sweeps
 * as well — and naming a file the corpus does not hold fails loudly.
 */
const userDoc = (name: string): string => {
  const hit = userDocs.find(([docName]) => docName === name);
  if (!hit) {
    throw new Error(`${name} is not in the user-doc corpus`);
  }
  return hit[1];
};
const readme = userDoc("README.md");

describe("package contributions", () => {
  it("does not direct users to the removed row-click Profile Actions picker", () => {
    const prose = [...userDocs.map(([, text]) => text), functionalDocs].join("\n");
    expect(prose).not.toContain("row-click **Profile Actions**");
    expect(prose).not.toContain("click the row and pick it from **Profile Actions**");
    expect(prose).not.toContain("list you get by clicking the server");
    expect(prose).not.toContain("click a profile for Connect");
  });
  it("hides single-item hub actions during a multi-selection", () => {
    const hubActions = packageJson.contributes.menus["view/item/context"].filter((entry) => entry.when?.includes("view == nexusCommandCenter"));
    expect(hubActions.length).toBeGreaterThan(30);
    for (const action of hubActions) {
      if (action.command === "nexus.profile.connectSelected" || action.command === "nexus.server.edit") continue;
      expect(action.when, action.command).toContain("!listMultiSelection");
    }
  });

  it("offers Connect Selected on the row and context menu for every supported profile type", () => {
    const command = packageJson.contributes.commands.find((item) => item.command === "nexus.profile.connectSelected");
    expect(command?.title).toBe("Connect Selected Profiles");
    const entries = packageJson.contributes.menus["view/item/context"].filter((entry) => entry.command === command?.command);
    expect(entries.map((entry) => entry.group)).toEqual(expect.arrayContaining(["inline@1", "0_connect@1"]));
    for (const entry of entries) {
      expect(entry.when).toContain("listMultiSelection");
      const source = entry.when?.match(/viewItem =~ \/(.*?)\//)?.[1];
      expect(source).toBeDefined();
      const pattern = new RegExp(source!);
      for (const context of ["nexus.server", "nexus.serverConnected.ipmi.nodeRunning.webConsole.noKeyDeployment", "nexus.serialProfileWaiting", "nexus.localShellProfileConnected"]) expect(pattern.test(context), context).toBe(true);
      for (const context of ["nexus.sessionNode", "nexus.folder", "nexus.localServer"]) expect(pattern.test(context), context).toBe(false);
    }
  });
  it("reads the README and every user guide into the doc corpus, and leaves the contributor references out (⊘ a glob that finds nothing turns every absence check in this file into a vacuous pass)", () => {
    const names = userDocs.map(([name]) => name);
    for (const expected of ["README.md", "docs/local-servers.md", "docs/settings.md", "docs/inventory/eve-ng.md", "docs/inventory/proxmox.md"]) {
      expect(names).toContain(expected);
    }
    // An exclusion that no longer names a real file excludes nothing, and the
    // not.toContain below would then pass vacuously while the entry rots.
    for (const reference of CONTRIBUTOR_REFERENCES) {
      expect(existsSync(path.join(repoRoot, reference)), reference).toBe(true);
      expect(names).not.toContain(reference);
    }
  });

  it("includes onUri in activationEvents for URI handler support", () => {
    expect(packageJson.activationEvents).toContain("onUri");
  });

  /**
   * EVE-NG (Phase 1) established that naming ONE provider in the add-source
   * entry points tells a user looking for the other that the feature is not
   * there. That was right, but the remedy — naming NEITHER — hands BOTH users
   * that outcome: the Command Palette matches on command title, so a user
   * searching "netbox" or "eve-ng" against a title reading only "Add Inventory
   * Source" gets nothing and concludes the feature does not exist.
   *
   * So the rule is not "name no provider", it is "exclude no provider": name
   * every shipped one, with a trailing ellipsis for the next — the same shape
   * the neighbouring "Import Servers (CSV, MobaXterm, SecureCRT…)" line uses,
   * for the same reason.
   */
  describe("provider-inclusive inventory entry points", () => {
    /**
   * DERIVED, never hand-listed — this is the whole fix. The previous version of
   * this constant was `[/NetBox/i, /EVE-NG/i]`, and it PASSED while the rule
   * above was being violated: Proxmox shipped without joining either entry
   * point, and a check whose expected list is hand-maintained can only verify
   * the entries someone remembered to add. Reading the labels off the real
   * provider array means a provider added to `builtInProviders.ts` is named
   * here whether or not anyone thought about it.
   */
  const shippedProviders = createBuiltInProviders().map((provider) => provider.label);

    it("names EVERY shipped provider in nexus.inventory.addSource's title (\u2298 \"(NetBox)\" reads as NetBox-only; \u2298 naming none is unsearchable for both)", () => {
      const title = packageJson.contributes.commands.find((c) => c.command === "nexus.inventory.addSource")?.title ?? "";
      for (const provider of shippedProviders) {
        expect(title).toContain(provider);
      }
    });

    it("carries the same inclusive wording into the Command Center welcome view", () => {
      const welcome = packageJson.contributes.viewsWelcome?.find((w) => w.view === "nexusCommandCenter")?.contents ?? "";
      const line = welcome.split("\n").find((l) => l.includes("nexus.inventory.addSource")) ?? "";
      expect(line).not.toBe("");
      for (const provider of shippedProviders) {
        expect(line).toContain(provider);
      }
    });

    it("signals that the list is open-ended rather than the complete set of providers Nexus will ever have", () => {
      const title = packageJson.contributes.commands.find((c) => c.command === "nexus.inventory.addSource")?.title ?? "";
      expect(title).toContain("\u2026");
    });

    // Provider names stay searchable through the separately verified keywords.
    // The short description must fit the Marketplace display without clipping.
    it("keeps the Marketplace description within the observed 300-character limit", () => {
      expect(packageJson.description.length).toBeLessThanOrEqual(300);
    });

    it("carries EVERY shipped provider's id in the marketplace keywords (\u2298 a hand-edited keyword list makes a shipped provider unsearchable in the gallery)", () => {
      const keywords = packageJson.keywords.map((keyword) => keyword.toLowerCase());
      for (const provider of createBuiltInProviders()) {
        expect(keywords).toContain(provider.id.toLowerCase());
      }
    });

    it("⊘ names NOBODY who is not a shipped provider (kills a stale name surviving a provider's removal, which the include-everyone check cannot see)", () => {
      const title = packageJson.contributes.commands.find((c) => c.command === "nexus.inventory.addSource")?.title ?? "";
      const named = (/\(([^)]*)\)/.exec(title)?.[1] ?? "")
        .split(",")
        .map((part) => part.trim().replace(/\u2026$/, "").trim())
        .filter((part) => part.length > 0);
      expect(named.length).toBeGreaterThan(0);
      for (const name of named) {
        expect(shippedProviders).toContain(name);
      }
    });

    /**
     * The README's quick start and every provider guide repeat the command title
     * verbatim as a run-this instruction, so a rename here silently turns every
     * one of those steps into a command that does not exist — including, when
     * Proxmox was added, the first step of Proxmox's OWN walkthrough. Pin the
     * absence of any stale spelling rather than only the presence of the new
     * one: a test that checks the new wording passes again the day someone
     * restores the old. Scanned across ALL user docs, since the walkthroughs
     * live in the guides now.
     */
    it("⊘ leaves no copy in the user docs of the add-source title spelled differently from package.json", () => {
      const title = packageJson.contributes.commands.find((c) => c.command === "nexus.inventory.addSource")?.title ?? "";
      expect(readme.match(/Add Inventory Source \([^)]*\)/g) ?? []).not.toHaveLength(0);
      for (const [name, doc] of userDocs) {
        for (const occurrence of doc.match(/Add Inventory Source \([^)]*\)/g) ?? []) {
          expect(occurrence, name).toBe(title);
        }
      }
    });
  });

  /**
   * EVE-NG (Phase 1) — the Settings tree's per-source rows. Without these
   * entries the rows render but carry no actions, which is most of the point
   * of showing them at all.
   */
  describe("inventory source row actions", () => {
    const rowMenus = () =>
      (packageJson.contributes.menus["view/item/context"] ?? []).filter(
        (m) => (m.when ?? "").includes("nexus.inventorySource") && (m.when ?? "").includes("nexusSettings")
      );

    it("binds Sync / Edit / Template Rules / Remove inline on an inventory source row (\u2298 rows with no actions leave every operation behind the QuickPick hub they replace)", () => {
      expect(rowMenus().map((m) => m.command).sort()).toEqual([
        "nexus.deviceTemplate.editRules",
        "nexus.inventory.editSource",
        "nexus.inventory.removeSource",
        "nexus.inventory.syncNow"
      ]);
    });

    it("puts them in the `inline` group so they render as row buttons rather than hiding in the right-click menu", () => {
      expect(rowMenus().every((m) => (m.group ?? "").startsWith("inline"))).toBe(true);
    });

    it("matches the row contextValue EXACTLY, so the group row and unrelated tree items never inherit these actions", () => {
      for (const menu of rowMenus()) {
        expect(menu.when).toContain("viewItem == nexus.inventorySource");
      }
      expect(rowMenus()).not.toHaveLength(0);
    });
  });

  /**
   * EVE-NG (Phase 1) — documentation coverage. The provider's two sharp edges
   * (telnet-only consoles, Community-certified) are things a user hits during
   * setup, not afterwards, so they have to be written down.
   */
  describe("EVE-NG documentation", () => {
    it("documents the EVE-NG source in the functional docs, including the telnet-console requirement and the Pro stance", () => {
      expect(functionalDocs).toContain("EVE-NG");
      expect(functionalDocs).toMatch(/consoleHost/);
      expect(functionalDocs).toMatch(/includeStopped/);
      expect(functionalDocs).toMatch(/Community/);
      expect(functionalDocs).toMatch(/preliminary/i);
    });

    it("mentions EVE-NG in the README as a second inventory source", () => {
      expect(readme).toMatch(/EVE-NG/);
    });

    /**
     * Rejecting ONE known-stale string cannot catch the next rename — it only
     * knows the title we already stopped using. This reads the CONTRIBUTED
     * title and holds the docs to it, so any future retitle that leaves the
     * README or a guide behind fails here rather than sending a reader to the
     * palette for a command label that does not exist.
     */
    it("quotes the CURRENT contributed title wherever docs present it as a literal command (\u2298 a rename that updates package.json and leaves the README or a guide pointing at the old label)", () => {
      const title = packageJson.contributes.commands.find((c) => c.command === "nexus.inventory.addSource")?.title ?? "";
      expect(title).not.toBe("");
      expect(readme).toMatch(/`Nexus: Add Inventory Source[^`]*`/);
      for (const [name, doc] of userDocs) {
        for (const [occurrence] of doc.matchAll(/`Nexus: Add Inventory Source[^`]*`/g)) {
          expect(occurrence, name).toBe(`\`Nexus: ${title}\``);
        }
      }
    });

    it("documents the Settings tree's per-source rows", () => {
      expect(functionalDocs).toMatch(/Inventory Sources/);
      expect(functionalDocs).toMatch(/nexus\.inventorySource/);
    });
  });

  it("includes serialport runtime dependency", () => {
    expect(packageJson.dependencies.serialport).toBeDefined();
  });

  it("contributes edit commands for server, tunnel, and serial profiles", () => {
    const commands = packageJson.contributes.commands.map((item) => item.command);
    expect(commands).toContain("nexus.server.edit");
    expect(commands).toContain("nexus.tunnel.edit");
    expect(commands).toContain("nexus.serial.edit");
  });

  it("binds context menus for server/tunnel edit actions", () => {
    const menuItems = packageJson.contributes.menus["view/item/context"] ?? [];
    const menuCommands = menuItems.map((item) => item.command);
    expect(menuCommands).toContain("nexus.server.edit");
    expect(menuCommands).toContain("nexus.tunnel.edit");
    expect(menuCommands).toContain("nexus.serial.edit");
    expect(menuItems.some((item) => item.when?.includes("viewItem == nexus.sessionNode"))).toBe(true);
    // BMC gating (Phase 2) broadened the connected-server menus to also match the
    // .ipmi variant; node control (Phase 4) broadened them again to tolerate the
    // optional .nodeRunning/.nodeStopped group, and Open Web Console broadened
    // them once more with .webConsole. External/missing credential links add
    // .noKeyDeployment; ordinary connection actions must still match these rows.
    expect(menuItems.some((item) => item.when?.includes("/^nexus\\.serverConnected(\\.ipmi)?(\\.nodeRunning|\\.nodeStopped)?(\\.webConsole)?(\\.noKeyDeployment)?$/"))).toBe(true);
    expect(menuItems.some((item) => item.when?.includes("viewItem =~ /^nexus\\.serialProfile(Connected|Waiting)?$/"))).toBe(true);
  });

  it("does not gate serial connect actions on the removed smart-follow lock", () => {
    const menuItems = packageJson.contributes.menus["view/item/context"] ?? [];
    const connectItems = menuItems.filter((item) => item.command === "nexus.serial.connect");
    expect(connectItems.length).toBeGreaterThan(0);
    expect(connectItems.every((item) => !item.when?.includes("nexus.smartSerialLocked"))).toBe(true);
    expect(
      connectItems.every((item) =>
        item.when?.includes("viewItem =~ /^nexus\\.serialProfile(Connected|Waiting)?$/")
      )
    ).toBe(true);
  });

  it("contributes unified profile.add, group.add, and group.remove commands", () => {
    const commands = packageJson.contributes.commands.map((item) => item.command);
    expect(commands).toContain("nexus.profile.add");
    expect(commands).toContain("nexus.localShell.add");
    expect(commands).toContain("nexus.localShell.connect");
    expect(commands).toContain("nexus.localShell.runWithScript");
    expect(commands).toContain("nexus.group.add");
    expect(commands).toContain("nexus.group.remove");
  });

  it("contributes profile quick action and placeholder diagnostic commands", () => {
    const commands = packageJson.contributes.commands.map((item) => item.command);
    expect(commands).toContain("nexus.profile.actions");
    expect(commands).toContain("nexus.server.testConnection");
    expect(commands).toContain("nexus.serial.testConnection");
  });

  it("surfaces test connection actions in the Command Center row menus", () => {
    const menuItems = packageJson.contributes.menus["view/item/context"] ?? [];
    expect(menuItems).toEqual(expect.arrayContaining([
      expect.objectContaining({
        command: "nexus.server.testConnection",
        when: "view == nexusCommandCenter && viewItem =~ /^nexus\\.server(\\.ipmi)?(\\.nodeRunning|\\.nodeStopped)?(\\.webConsole)?(\\.noKeyDeployment)?$/ && !listMultiSelection",
        group: "inline@2"
      }),
      expect.objectContaining({
        command: "nexus.server.testConnection",
        when: "view == nexusCommandCenter && viewItem =~ /^nexus\\.server(\\.ipmi)?(\\.nodeRunning|\\.nodeStopped)?(\\.webConsole)?(\\.noKeyDeployment)?$/ && !listMultiSelection",
        group: "0_connect@4"
      }),
      expect.objectContaining({
        command: "nexus.serial.testConnection",
        when: "view == nexusCommandCenter && viewItem =~ /^nexus\\.serialProfile(Waiting)?$/ && !listMultiSelection",
        group: "inline@2"
      }),
      expect.objectContaining({
        command: "nexus.serial.testConnection",
        when: "view == nexusCommandCenter && viewItem =~ /^nexus\\.serialProfile(Waiting)?$/ && !listMultiSelection",
        group: "0_connect@4"
      })
    ]));
  });

  it("does not show test connection for connected SSH or serial profiles", () => {
    const menuItems = packageJson.contributes.menus["view/item/context"] ?? [];
    const serverTestItems = menuItems.filter((item) => item.command === "nexus.server.testConnection");
    const serialTestItems = menuItems.filter((item) => item.command === "nexus.serial.testConnection");
    // No SSH test connection entry should reference nexus.serverConnected
    expect(serverTestItems.every((item) => !item.when?.includes("nexus.serverConnected"))).toBe(true);
    // No serial test connection entry should reference nexus.serialProfileConnected
    expect(serialTestItems.every((item) => !item.when?.includes("Connected"))).toBe(true);
  });

  it("contributes Local Shell Open and Run Script without adding a Test Connection action", () => {
    const commands = packageJson.contributes.commands.map((item) => item.command);
    expect(commands).toContain("nexus.localShell.runWithScript");
    expect(commands).not.toContain("nexus.localShell.testConnection");

    const menuItems = packageJson.contributes.menus["view/item/context"] ?? [];
    expect(menuItems).toEqual(expect.arrayContaining([
      expect.objectContaining({
        command: "nexus.localShell.runWithScript",
        when: "view == nexusCommandCenter && viewItem =~ /^nexus\\.localShellProfile(Connected)?$/ && !listMultiSelection",
        group: "0_connect@3"
      })
    ]));
    expect(menuItems.some((item) => item.command === "nexus.localShell.testConnection")).toBe(false);
  });

  it("hides the tree-only profile quick action command from the command palette", () => {
    const paletteMenu = packageJson.contributes.menus.commandPalette ?? [];
    const item = paletteMenu.find((entry) => entry.command === "nexus.profile.actions");
    expect(item).toBeDefined();
    expect(item?.when).toBe("false");
  });

  it("H1 — hides the state-conditional Start/Stop Node commands from the command palette (⊘ palette-visible, they always error there — Start only makes sense on a stopped EVE node, Stop only on a running one, so a generic picker would let you 'start' a running node)", () => {
    const paletteMenu = packageJson.contributes.menus.commandPalette ?? [];
    for (const command of ["nexus.inventory.startNode", "nexus.inventory.stopNode"]) {
      const item = paletteMenu.find((entry) => entry.command === command);
      expect(item, command).toBeDefined();
      expect(item?.when, command).toBe("false");
    }
  });

  it("contributes Open Web Console, TREE-ONLY like the other row-conditional inventory commands (⊘ palette-visible it names no row, so every palette invocation can only refuse; and an uncontributed command leaves the menu entry pointing at nothing)", () => {
    const command = packageJson.contributes.commands.find((item) => item.command === "nexus.inventory.openWebConsole");
    expect(command).toBeDefined();
    expect(command?.title).toBe("Open Web Console");
    const paletteMenu = packageJson.contributes.menus.commandPalette ?? [];
    const palette = paletteMenu.find((entry) => entry.command === "nexus.inventory.openWebConsole");
    expect(palette).toBeDefined();
    expect(palette?.when).toBe("false");
  });

  /**
   * OPEN WEB CONSOLE'S RETRACTED CLAIMS (issue #297). The prose promised that
   * a first open "may land on PVE's login page" — it never did: PVE's bare
   * console page shows no login and dead-ends on a 401 without a session. It
   * also promised that a stopped guest opens PVE's own "not running" page,
   * which nobody has confirmed for the Console tab the command now opens. Both
   * are swept from every user doc, the reference, and the WHY comments a
   * maintainer reads before touching the URL or the missing status gate.
   *
   * The patterns are deliberately broad ("login page" anywhere): none of these
   * files has another reason to say it, and a narrow regex is beaten by the
   * first rewording ("the PVE login page").
   */
  it("describes Open Web Console as PVE's web UI opening on the guest's Console tab, signing in first if needed, with the retracted login-page and \"not running\" promises gone everywhere (\u2298 a doc still promising a login on the bare console page sends the next reader back to the URL that dead-ended)", () => {
    const sources = [
      "src/services/inventory/providers/proxmoxProvider.ts",
      "src/commands/inventoryCommands.ts",
      "src/ui/nexusTreeProvider.ts"
    ].map((file) => [file, readDoc(file)] as const);
    const retired = [
      /login page/i,
      /intended handshake/i,
      /the console is right there/i,
      /own (honest )?"not running"/i,
      /"not running" (console )?page/i,
      /stopped guest's (noVNC |console )page/i
    ];
    for (const [name, doc] of [...userDocs, ["docs/functional-documentation.md", functionalDocs] as const, ...sources]) {
      for (const claim of retired) {
        expect(doc, `${name} ${claim}`).not.toMatch(claim);
      }
    }
    // The bare console page's query shapes are gone from the reference too.
    expect(functionalDocs).not.toContain("?console=kvm&novnc=1");
    expect(functionalDocs).not.toContain("?console=lxc&xtermjs=1");
    expect(functionalDocs).toContain("#v1:0:=qemu%2F{vmid}:4:::::8::");
    expect(functionalDocs).toContain("#v1:0:=lxc%2F{vmid}:4::::::=consolejs:");
    const proxmoxGuide = userDoc("docs/inventory/proxmox.md");
    expect(proxmoxGuide).toMatch(/\*\*Console\*\* tab/);
    // The OpenID limit names the release that lifted it (fix #7337), not "PVE
    // 7 or 8": every PVE 9 before pve-manager 9.1.7 drops the hash as well.
    for (const doc of [proxmoxGuide, functionalDocs]) {
      expect(doc).toMatch(/OpenID[^\n]*pve-manager 9\.1\.7/);
      expect(doc).not.toMatch(/OpenID realm on PVE 7 or 8|on PVE 7 and 8 the OpenID/);
    }
  });

  it("contributes settings.openPanel command", () => {
    const commands = packageJson.contributes.commands.map((item) => item.command);
    expect(commands).toContain("nexus.settings.openPanel");
  });

  it("contributes explicit macro keybinding repair command", () => {
    const commands = packageJson.contributes.commands.map((item) => item.command);
    expect(commands).toContain("nexus.settings.fixMacroKeybindings");
  });

  it("contributes macro.editor command", () => {
    const commands = packageJson.contributes.commands.map((item) => item.command);
    expect(commands).toContain("nexus.macro.editor");
  });

  it("contributes macro.addFromTemplate command", () => {
    const commands = packageJson.contributes.commands.map((item) => item.command);
    expect(commands).toContain("nexus.macro.addFromTemplate");
  });

  it("labels the blank macro command consistently with guided macro copy", () => {
    const command = packageJson.contributes.commands.find((item) => item.command === "nexus.macro.add");
    expect(command?.title).toBe("Add Blank Macro");
  });

  it("contributes macro.openDocs command for the command palette", () => {
    const command = packageJson.contributes.commands.find((item) => item.command === "nexus.macro.openDocs");
    expect(command).toBeDefined();
    expect(command?.title).toBe("Open Macro Guide");
    expect(command?.category).toBe("Nexus");
    expect(command?.icon).toBe("$(book)");

    const paletteMenu = packageJson.contributes.menus.commandPalette ?? [];
    const paletteOverride = paletteMenu.find((item) => item.command === "nexus.macro.openDocs");
    expect(paletteOverride?.when).not.toBe("false");
  });

  it("uses a plain Nexus-category title for macro JSON export", () => {
    const command = packageJson.contributes.commands.find((item) => item.command === "nexus.macro.copyAllAsJson");
    expect(command).toBeDefined();
    expect(command?.title).toBe("Copy All Macros as JSON");
    expect(command?.category).toBe("Nexus");
  });

  it("does not gate secret macro paste behind clipboard context state", () => {
    const pasteSecret = packageJson.contributes.commands.find((item) => item.command === "nexus.macro.pasteSecret");
    expect(pasteSecret).toBeDefined();
    expect(pasteSecret?.enablement).toBeUndefined();
  });

  it("does not contribute the legacy macro.slot command", () => {
    const commands = packageJson.contributes.commands.map((item) => item.command);
    expect(commands).not.toContain("nexus.macro.slot");
  });

  it("does not include nexus.terminal.macros in configuration schema (migrated to globalState)", () => {
    const cfg = packageJson.contributes.configuration;
    // macros are now stored in context.globalState + SecretStorage; no longer in settings.json
    expect(cfg?.properties?.["nexus.terminal.macros"]).toBeUndefined();
    // sub-key settings that control auto-trigger behaviour must still be present
    expect(cfg?.properties?.["nexus.terminal.macros.autoTrigger"]).toBeDefined();
  });

  it("uses nexus.folder contextValue in folder menu when clauses", () => {
    const menuItems = packageJson.contributes.menus["view/item/context"] ?? [];
    const folderMenuItems = menuItems.filter((item) => item.when?.includes("nexus.folder"));
    expect(folderMenuItems.length).toBeGreaterThan(0);
    const groupMenuItems = menuItems.filter((item) => item.when?.includes("nexus.group"));
    expect(groupMenuItems).toHaveLength(0);
  });

  it("has a single add button in the command center title bar", () => {
    const titleMenuItems = packageJson.contributes.menus["view/title"] ?? [];
    const commandCenterNavItems = titleMenuItems.filter(
      (item) => item.when === "view == nexusCommandCenter" && typeof item.group === "string" && item.group.startsWith("navigation")
    );
    const addCommands = commandCenterNavItems.filter(
      (item) => item.command === "nexus.profile.add" || item.command === "nexus.server.add" || item.command === "nexus.serial.add"
    );
    expect(addCommands).toHaveLength(1);
    expect(addCommands[0].command).toBe("nexus.profile.add");
  });

  it("contributes About directly below Settings in the Nexus sidebar", () => {
    const views = packageJson.contributes.views?.nexus ?? [];
    const settingsIndex = views.findIndex((view) => view.id === "nexusSettings");
    expect(settingsIndex).toBeGreaterThanOrEqual(0);
    expect(views[settingsIndex + 1]).toMatchObject({
      id: "nexusAbout",
      name: "About",
      type: "webview",
      visibility: "collapsed"
    });
  });

  describe("Get Started walkthrough", () => {
    const tour = packageJson.contributes.walkthroughs?.find((item) => item.id === "nexus.getStarted");
    const steps = tour?.steps ?? [];

    it("offers distinct steps in trusted desktop windows", () => {
      expect(tour?.when).toBe("!isWeb && isWorkspaceTrusted");
      expect(new Set(steps.map((step) => step.id)).size).toBe(steps.length);
    });

    it("links to registered commands and credits each button, including the serial alternative", () => {
      const commands = new Set(packageJson.contributes.commands.map((entry) => entry.command));
      const actions = steps.flatMap((step) => {
        // VS Code renders a standalone link on its own line as a button.
        const buttons = [...step.description.matchAll(/^\[[^\]]+\]\(command:([\w.]+)\)$/gm)].map((match) => match[1]);
        expect(buttons.length, step.id).toBeGreaterThan(0);
        for (const button of buttons) expect(commands.has(button), button).toBe(true);
        expect(step.completionEvents, step.id).toEqual(buttons.map((button) => `onCommand:${button}`));
        return buttons;
      });
      expect(actions).toEqual(expect.arrayContaining([
        "nexus.localShell.add", "nexus.server.add", "nexus.serial.add", "nexus.files.browse", "nexus.tunnel.add",
        "nexus.macro.addFromTemplate", "nexus.script.new", "nexus.inventory.addSource", "nexus.settings.openPanel"
      ]));
    });

    it("includes a local demo and alternative text for every step", () => {
      expect(steps.length).toBeGreaterThan(0);
      for (const { id, media } of steps) {
        expect(media.altText.trim(), id).not.toBe("");
        expect(media.image, id).toMatch(/^media\/walkthrough\/[a-z-]+\.gif$/);
        expect(existsSync(path.join(repoRoot, media.image)), media.image).toBe(true);
      }
    });
  });

  it("uses guided welcome links for empty views", () => {
    const welcome = packageJson.contributes.viewsWelcome ?? [];
    const entry = (view: string) => {
      const found = welcome.find((item) => item.view === view);
      expect(found, `Expected welcome entry for ${view}`).toBeDefined();
      return found!.contents;
    };

    const hub = entry("nexusCommandCenter");
    expect(hub).toContain("command:nexus.profile.add");
    expect(hub).toContain("command:nexus.server.add");
    expect(hub).toContain("command:nexus.serial.add");
    expect(hub).toContain("command:nexus.localShell.add");
    expect(hub).toContain("command:nexus.serial.listPorts");

    const files = entry("nexusFileExplorer");
    expect(files).toMatch(/connected profile/i);
    expect(files).toContain("command:nexus.files.browse");

    expect(entry("nexusTunnels")).toContain("command:nexus.tunnel.add");

    const settings = entry("nexusSettings");
    expect(settings).toContain("command:nexus.settings.openPanel");
    expect(settings).toContain("command:nexus.config.export.backup");
    expect(settings).toContain("command:nexus.config.import");
    // Relabeled alongside the command's own retitle to "Import…" (was "Import Configuration").
    expect(settings).toContain("[Import…](command:nexus.config.import)");
  });

  /**
   * NETWORK DEVICE PROFILE — `nexus.server.add` creates a profile whose form
   * carries a Protocol selector (SSH / Telnet), so a title naming only SSH is
   * stale. The rename costs Command Palette discoverability, because VS Code
   * matches palette entries on the TITLE text: "Add Network Device Profile"
   * alone answers neither "ssh" nor "telnet". The parenthetical is what buys
   * both back, and is the reason this is pinned rather than left to taste.
   */
  it("titles nexus.server.add for both protocols it can create, keeping \"ssh\" and \"telnet\" palette-searchable (\u2298 a bare rename makes a user typing \"ssh\" unable to find the command at all)", () => {
    const command = packageJson.contributes.commands.find((item) => item.command === "nexus.server.add");
    expect(command?.title).toBe("Add Network Device Profile (SSH / Telnet)");
    expect(command?.title?.toLowerCase()).toContain("ssh");
    expect(command?.title?.toLowerCase()).toContain("telnet");

    const welcome = packageJson.contributes.viewsWelcome?.find((item) => item.view === "nexusCommandCenter")?.contents ?? "";
    expect(welcome).toContain("[Add Network Device Profile (SSH / Telnet)](command:nexus.server.add)");
    expect(welcome).not.toContain("Add SSH Server Profile");
  });

  it("links the unified importer — not the old inventory-only deep link — from the empty Command Center welcome view, second after Add Profile", () => {
    const welcome = packageJson.contributes.viewsWelcome ?? [];
    const hub = welcome.find((item) => item.view === "nexusCommandCenter");
    expect(hub?.contents).toContain("command:nexus.config.import");
    expect(hub?.contents).not.toContain("command:nexus.config.import.inventory");

    // Lead persona action (bulk import) sits right after the first add-profile link,
    // ahead of the per-type Add Server/Serial/Local Shell links.
    const contents = hub!.contents;
    const addProfileIdx = contents.indexOf("command:nexus.profile.add");
    const importIdx = contents.indexOf("command:nexus.config.import");
    const addServerIdx = contents.indexOf("command:nexus.server.add");
    expect(addProfileIdx).toBeGreaterThanOrEqual(0);
    expect(importIdx).toBeGreaterThan(addProfileIdx);
    expect(importIdx).toBeLessThan(addServerIdx);
  });

  it("surfaces the unified importer in the Command Center's overflow menu even once the tree isn't empty (issue #29)", () => {
    // viewsWelcome only renders while the tree is empty — a user who already has
    // servers and wants to add 200 more had no import affordance in the Hub at all.
    const titleMenuItems = packageJson.contributes.menus["view/title"] ?? [];
    const entry = titleMenuItems.find(
      (item) => item.command === "nexus.config.import" && item.when === "view == nexusCommandCenter"
    );
    expect(entry).toBeDefined();
    // Lands in the "..." overflow (non-navigation group), beside New Folder (1_manage@1).
    expect(entry?.group).toBe("1_manage@2");
  });

  it("retitles nexus.config.import to the universal chooser label", () => {
    const command = packageJson.contributes.commands.find((item) => item.command === "nexus.config.import");
    expect(command).toBeDefined();
    expect(command?.title).toBe("Import…");
    expect(command?.category).toBe("Nexus");
    expect((command as unknown as { icon?: string })?.icon).toBe("$(cloud-download)");
  });

  it("surfaces local shell actions without terminal-tab command contexts", () => {
    const menuItems = packageJson.contributes.menus["view/item/context"] ?? [];
    expect(menuItems).toEqual(expect.arrayContaining([
      expect.objectContaining({
        command: "nexus.localShell.connect",
        when: "view == nexusCommandCenter && viewItem =~ /^nexus\\.localShellProfile(Connected)?$/ && !listMultiSelection",
        group: "inline@1"
      }),
      expect.objectContaining({
        command: "nexus.localShell.edit",
        when: "view == nexusCommandCenter && viewItem =~ /^nexus\\.localShellProfile(Connected)?$/ && !listMultiSelection"
      })
    ]));
    const terminalTabCommands = ["nexus.terminal.reset", "nexus.terminal.clearScrollback", "nexus.terminal.copyAll"];
    for (const command of terminalTabCommands) {
      const items = menuItems.filter((item) => item.command === command);
      expect(items.every((item) => !item.when?.includes("localShell"))).toBe(true);
    }
  });

  it("links macro templates from the Macros welcome view", () => {
    const entry = packageJson.contributes.viewsWelcome?.find((item) => item.view === "nexusMacros");
    expect(entry?.contents).toContain("command:nexus.macro.add");
    expect(entry?.contents).toContain("command:nexus.macro.addFromTemplate");
  });

  it("links the macro guide from public docs and command references", () => {
    expect(readme).toContain("step-by-step setup, trigger scopes, cooldowns, intervals, and regex examples");
    expect(functionalDocs).toContain("step-by-step setup, trigger scopes, cooldowns, intervals, and regex examples");
    expect(functionalDocs).toContain("nexus.macro.openDocs");
  });

  it("qualifies gateway prompt copy with auth state and keeps the template-specific `-a` explanation", () => {
    const promptCopy = [
      ["docs/macros.md", userDoc("docs/macros.md")],
      ["docs/functional-documentation.md", functionalDocs],
      ["CHANGELOG.md", readDoc("CHANGELOG.md")]
    ] as const;
    for (const [source, text] of promptCopy) {
      expect(text, source).not.toMatch(/with none of\s+those,?\s+`-a` or `-E` makes it ask/i);
      expect(text, source).not.toContain("then asks for the password, just as with `-a`");
      expect(text, source).toMatch(/authentication is\s+enabled/i);
    }

    const runNoteRationale = readDoc("src/commands/serverMacroCommands.ts");
    const normalizedRunNoteRationale = runNoteRationale
      .replace(/^\s*\/\/\s?/gm, "")
      .replace(/\s+/g, " ");
    expect(runNoteRationale).not.toContain("then prompting, as `-a` does (#189)");
    expect(normalizedRunNoteRationale).not.toMatch(/gateway-routed macro never prompts for a password/);
    expect(normalizedRunNoteRationale).not.toMatch(/ipmitool prompts on the bastion/);
    expect(runNoteRationale).toMatch(/authentication is\s+enabled/i);
    // This sentence describes the built-in jump-host template's actual `-a`
    // command, not a guarantee about all possible authentication modes.
    expect(functionalDocs).toContain("ipmitool prompts for the password on the gateway");
  });

  it("does not claim the checkbox is always inert when a macro selects the gateway route", () => {
    const macroGuide = userDoc("docs/macros.md");
    const normalizedMacroGuide = macroGuide.replace(/\s+/g, " ");
    expect(normalizedMacroGuide).not.toMatch(
      /On a macro whose \*\*Run on\*\* is \*The server's IPMI gateway\*, the checkbox does nothing/
    );
  });

  it("orders Macros welcome links by guided setup path", () => {
    const entry = packageJson.contributes.viewsWelcome?.find((item) => item.view === "nexusMacros");
    expect(entry).toBeDefined();
    const contents = entry!.contents;

    expect(contents).toContain("command:nexus.macro.addFromTemplate");
    expect(contents).toContain("command:nexus.macro.add");
    expect(contents).toContain("command:nexus.macro.openDocs");
    expect(contents).toMatch(/starter/i);

    const templateIndex = contents.indexOf("command:nexus.macro.addFromTemplate");
    const blankIndex = contents.indexOf("[Add Blank Macro](command:nexus.macro.add)");
    const docsIndex = contents.indexOf("command:nexus.macro.openDocs");
    expect(templateIndex).toBeLessThan(blankIndex);
    expect(blankIndex).toBeLessThan(docsIndex);
  });

  it("adds ordered Macros title-bar actions for blank, template, and guide flows", () => {
    const titleMenuItems = packageJson.contributes.menus["view/title"] ?? [];
    const macroItems = titleMenuItems.filter((item) => item.when === "view == nexusMacros");
    expect(macroItems).toEqual(expect.arrayContaining([
      expect.objectContaining({ command: "nexus.macro.add", group: "navigation@1" }),
      expect.objectContaining({ command: "nexus.macro.addFromTemplate", group: "navigation@2" }),
      expect.objectContaining({ command: "nexus.macro.openDocs", group: "navigation@3" })
    ]));
  });

  it("uses explicit folder-server wording for folder connect actions", () => {
    const commands = packageJson.contributes.commands;
    const connect = commands.find((item) => item.command === "nexus.group.connect");
    const disconnect = commands.find((item) => item.command === "nexus.group.disconnect");
    expect(connect?.title).toBe("Connect Folder Servers");
    expect(disconnect?.title).toBe("Disconnect Folder Servers");
  });

  it("only skips shell for live macro commands", () => {
    const commandsToSkipShell = packageJson.configurationDefaults?.["terminal.integrated.commandsToSkipShell"];
    expect(commandsToSkipShell).toEqual(["nexus.macro.run", "nexus.macro.runBinding"]);
  });

  it("keeps Ctrl+Q terminal passthrough configurable", () => {
    const prop = packageJson.contributes.configuration?.properties?.["nexus.terminal.passthroughKeys"];
    expect(prop?.default).toContain("q");
    expect(prop?.items?.enum).toContain("q");

    const binding = packageJson.contributes.keybindings?.find((item) => item.key === "ctrl+q");
    expect(binding?.when).toContain("nexus.passthrough.ctrlQ");
  });

  describe("Scripts view contributions (S1/S2/S3/F3/P1)", () => {
    it("contributes a viewsWelcome entry for nexusScripts with New Script and docs actions", () => {
      const welcome = packageJson.contributes.viewsWelcome ?? [];
      const entry = welcome.find((w) => w.view === "nexusScripts");
      expect(entry).toBeDefined();
      expect(entry?.contents).toContain("command:nexus.script.new");
      expect(entry?.contents).toContain("command:nexus.script.openDocs");
      expect(entry?.contents).toContain("command:nexus.script.openExamples");
      expect(entry?.contents).toMatch(/templates/i);
      expect(entry?.contents).toMatch(/backup running config/i);
    });

    it("contributes a nexus.script.openDocs command", () => {
      const commands = packageJson.contributes.commands.map((item) => item.command);
      expect(commands).toContain("nexus.script.openDocs");
    });

    it("contributes a nexus.script.openExamples command", () => {
      const commands = packageJson.contributes.commands.map((item) => item.command);
      expect(commands).toContain("nexus.script.openExamples");
    });

    it("contributes a nexus.script.delete command", () => {
      const commands = packageJson.contributes.commands.map((item) => item.command);
      expect(commands).toContain("nexus.script.delete");
    });

    it("adds a New Script button to the nexusScripts view title bar", () => {
      const titleMenuItems = packageJson.contributes.menus["view/title"] ?? [];
      const newScriptItem = titleMenuItems.find(
        (item) => item.command === "nexus.script.new" && item.when === "view == nexusScripts"
      );
      expect(newScriptItem).toBeDefined();
      expect(newScriptItem?.group).toMatch(/^navigation/);
    });

    it("adds scripts folder, docs, and examples buttons to the nexusScripts view title bar", () => {
      const titleMenuItems = packageJson.contributes.menus["view/title"] ?? [];
      const commands = titleMenuItems
        .filter((item) => item.when === "view == nexusScripts")
        .map((item) => item.command);
      expect(commands).toContain("nexus.script.openScriptsFolder");
      expect(commands).toContain("nexus.script.openDocs");
      expect(commands).toContain("nexus.script.openExamples");
    });

    it("adds run/stop/reveal/delete context menus for the nexusScripts view items", () => {
      const items = packageJson.contributes.menus["view/item/context"] ?? [];
      const scriptItems = items.filter((i) => i.when?.includes("view == nexusScripts"));
      const commands = scriptItems.map((i) => i.command);
      expect(commands).toContain("nexus.script.run");
      expect(commands).toContain("nexus.script.stop");
      expect(commands).toContain("nexus.script.revealInExplorer");
      expect(commands).toContain("nexus.script.delete");

      // Inline ▶ run is bound to runQuick so it auto-picks the focused terminal;
      // the context-menu "Run" entry keeps the explicit picker flow.
      const inlineRun = scriptItems.find(
        (i) => i.command === "nexus.script.runQuick" && i.group === "inline"
      );
      expect(inlineRun?.when).toContain("viewItem == nexus.script.file");

      // Inline stop appears on running items only
      const inlineStop = scriptItems.find(
        (i) => i.command === "nexus.script.stop" && i.group === "inline"
      );
      expect(inlineStop?.when).toContain("viewItem == nexus.script.running");
    });

    it("contributes seconds-facing script max runtime setting that allows disabling", () => {
      const prop = packageJson.contributes.configuration?.properties?.["nexus.scripts.maxRuntimeSeconds"];
      expect(prop).toBeDefined();
      expect(prop?.type).toBe("number");
      expect(prop?.default).toBe(1800);
      expect(prop?.minimum).toBe(0);
      expect(prop?.maximum).toBe(2147483);
      expect(prop?.markdownDescription || prop?.description).toMatch(/runtime/i);
      expect(prop?.markdownDescription || prop?.description).toMatch(/0 disables/i);
    });

    it("contributes seconds-facing default wait timeout and hides the legacy millisecond key", () => {
      const prop = packageJson.contributes.configuration?.properties?.["nexus.scripts.defaultTimeoutSeconds"];
      expect(prop).toBeDefined();
      expect(prop?.type).toBe("number");
      expect(prop?.default).toBe(30);
      expect(prop?.minimum).toBe(1);
      expect(prop?.markdownDescription || prop?.description).toMatch(/seconds/i);
      expect(packageJson.contributes.configuration?.properties?.["nexus.scripts.defaultTimeout"]).toBeUndefined();
    });

    it("contributes the configurable nexus.fs read cap with its documented bounds", () => {
      // ⊘ registering the setting with no bounds (or the wrong ones): VS Code's
      // settings UI would then offer values the resolver silently clamps away,
      // and the two would disagree about what is configurable.
      const prop = packageJson.contributes.configuration?.properties?.["nexus.scripts.maxReadSizeMb"];
      expect(prop).toBeDefined();
      expect(prop?.type).toBe("number");
      expect(prop?.default).toBe(4);
      expect(prop?.minimum).toBe(1);
      expect(prop?.maximum).toBe(16);
      const description = prop?.markdownDescription || prop?.description || "";
      expect(description).toMatch(/nexus\.fs\.readText/);
      expect(description).toMatch(/MiB|MB/);
      // The snapshot-at-run-start semantics are load-bearing for users: a
      // change made while a script is running does not apply to it.
      expect(description).toMatch(/start/i);
    });

    it("keeps legacy maxRuntimeMs compatible and allows 0", () => {
      const prop = packageJson.contributes.configuration?.properties?.["nexus.scripts.maxRuntimeMs"];
      expect(prop).toBeDefined();
      expect(prop?.minimum).toBe(0);
      expect(prop?.maximum).toBe(2147483647);
    });

    it("contributes optional keybindings for script run/stop (P1)", () => {
      const kbs = packageJson.contributes.keybindings ?? [];
      const runBinding = kbs.find((k) => k.command === "nexus.script.run");
      expect(runBinding).toBeDefined();
      expect(runBinding?.key.toLowerCase()).toContain("ctrl+alt+r");
      expect(runBinding?.mac?.toLowerCase()).toContain("cmd+alt+r");
      expect(runBinding?.when).toMatch(/editorTextFocus/);
      expect(runBinding?.when).toMatch(/resourceExtname == .js|resourceExtname == \.js/);

      const stopBinding = kbs.find((k) => k.command === "nexus.script.stop");
      expect(stopBinding).toBeDefined();
      expect(stopBinding?.key.toLowerCase()).toContain("ctrl+alt+s");
      expect(stopBinding?.mac?.toLowerCase()).toContain("cmd+alt+s");
      expect(stopBinding?.when).toMatch(/nexusHasRunningScripts/);
    });
  });

  describe("terminal tab commands (feature 002)", () => {
    const terminalCommands = packageJson.contributes.commands.filter((c) =>
      ["nexus.terminal.reset", "nexus.terminal.clearScrollback", "nexus.terminal.copyAll"].includes(c.command)
    );
    const titleMenu = packageJson.contributes.menus["terminal/title/context"] ?? [];
    const paletteMenu = packageJson.contributes.menus.commandPalette ?? [];
    const bodyMenu = packageJson.contributes.menus["terminal/context"] ?? [];
    const editorTitleMenu = packageJson.contributes.menus["editor/title/context"] ?? [];

    it("offers the live highlight selector from terminal menus, session rows and the palette", () => {
      const id = "nexus.terminal.selectHighlightProfile";
      expect(packageJson.contributes.commands.find(c => c.command === id)).toBeDefined();
      expect(titleMenu.find(m => m.command === id)).toBeDefined();
      expect(bodyMenu.find(m => m.command === id)).toBeDefined();
      expect(paletteMenu.find(m => m.command === id)?.when).toBe("nexus.isNexusTerminal");
      const row = (packageJson.contributes.menus["view/item/context"] ?? []).find(m => m.command === id);
      for (const kind of ["nexus.sessionNode", "nexus.serialSessionNode", "nexus.localShellSessionNode", "nexus.localServerSessionNode"]) expect(row?.when).toContain(kind);
      expect(row?.when).not.toContain("nexus.serialProfile");
    });

    it("omits the live highlight selector from menus that cannot identify the clicked terminal", () => {
      const id = "nexus.terminal.selectHighlightProfile";
      for (const menu of [editorTitleMenu, packageJson.contributes.menus["editor/title"], packageJson.contributes.menus["terminal/title"]]) {
        expect((menu ?? []).some(item => item.command === id)).toBe(false);
      }
    });

    it("bumps extension version to at least 2.8.9", () => {
      const parts = ((packageJson as unknown as { version: string }).version ?? "0.0.0")
        .split(".")
        .map((x) => Number(x));
      const [maj, min, pat] = parts;
      const atLeast = maj > 2 || (maj === 2 && min > 8) || (maj === 2 && min === 8 && pat >= 9);
      expect(atLeast).toBe(true);
    });

    it("exposes nexus.terminal.reset with correct title, category, and enablement", () => {
      const cmd = terminalCommands.find((c) => c.command === "nexus.terminal.reset");
      expect(cmd).toBeDefined();
      expect(cmd?.title).toMatch(/reset terminal/i);
      expect((cmd as unknown as { category?: string }).category).toBe("Nexus");
      expect(cmd?.enablement).toBe("nexus.isNexusTerminalConnected");
    });

    it("exposes nexus.terminal.clearScrollback with enablement on connected-terminal key", () => {
      const cmd = terminalCommands.find((c) => c.command === "nexus.terminal.clearScrollback");
      expect(cmd).toBeDefined();
      expect(cmd?.title).toMatch(/clear scrollback/i);
      expect((cmd as unknown as { category?: string }).category).toBe("Nexus");
      expect(cmd?.enablement).toBe("nexus.isNexusTerminalConnected");
    });

    it("exposes nexus.terminal.copyAll enabled on any Nexus terminal (even disconnected)", () => {
      const cmd = terminalCommands.find((c) => c.command === "nexus.terminal.copyAll");
      expect(cmd).toBeDefined();
      expect(cmd?.title).toMatch(/copy all/i);
      expect((cmd as unknown as { category?: string }).category).toBe("Nexus");
      expect(cmd?.enablement).toBe("nexus.isNexusTerminal");
    });

    it("contributes terminal/title/context entries grouped nexus@1..3 in the correct order", () => {
      const byCmd = (id: string) => titleMenu.find((m) => m.command === id);
      const reset = byCmd("nexus.terminal.reset");
      const clear = byCmd("nexus.terminal.clearScrollback");
      const copy = byCmd("nexus.terminal.copyAll");
      expect(reset?.group).toBe("nexus@1");
      expect(clear?.group).toBe("nexus@2");
      expect(copy?.group).toBe("nexus@3");
      for (const m of [reset, clear, copy]) {
        expect(m?.when).toBeUndefined();
      }
    });

    it("contributes commandPalette entries gated on nexus.isNexusTerminal", () => {
      const ids = paletteMenu
        .filter((m) => typeof m.command === "string" && m.command.startsWith("nexus.terminal."))
        .map((m) => m.command);
      expect(ids).toContain("nexus.terminal.reset");
      expect(ids).toContain("nexus.terminal.clearScrollback");
      expect(ids).toContain("nexus.terminal.copyAll");
      const gated = paletteMenu.filter((m) => m.command?.startsWith("nexus.terminal."));
      for (const m of gated) {
        expect(m.when).toBe("nexus.isNexusTerminal");
      }
    });

    it("keeps Reset, Clear Scrollback and Copy All out of the terminal body menu", () => {
      const ids = terminalCommands.map(command => command.command);
      expect(bodyMenu.some(item => ids.includes(item.command))).toBe(false);
    });

    it("contributes editor/title/context entries for editor-tab right-click with vscode-terminal scheme gate", () => {
      const byCmd = (id: string) => editorTitleMenu.find((m) => m.command === id);
      const reset = byCmd("nexus.terminal.reset");
      const clear = byCmd("nexus.terminal.clearScrollback");
      const copy = byCmd("nexus.terminal.copyAll");
      expect(reset?.group).toBe("nexus@1");
      expect(clear?.group).toBe("nexus@2");
      expect(copy?.group).toBe("nexus@3");
      for (const m of [reset, clear, copy]) {
        expect(m?.when).toBe("resourceScheme == 'vscode-terminal'");
      }
    });
  });

  describe("direct BMC commands (issue #48 §3.6)", () => {
    const ids = ["nexus.server.connectBmcSol", "nexus.server.openBmcWebConsole"];

    it("contributes both as palette-invocable Nexus commands", () => {
      for (const id of ids) {
        const command = packageJson.contributes.commands.find((item) => item.command === id);
        expect(command, id).toBeDefined();
        expect(command!.category).toBe("Nexus");
        expect(command!.title).toBeTruthy();
      }
    });

    // BMC-menu gating (task #27, Phase 2) — the two BMC entries now require the
    // `.ipmi` contextValue marker, so they show ONLY on a server that actually
    // has an ipmiHost. Every OTHER server menu was broadened with an optional
    // `(\.ipmi)?` so a BMC server keeps all its ordinary actions.
    function viewItemRegex(when?: string): RegExp | null {
      const m = /viewItem =~ \/(.+?)\/(?=\s|$)/.exec(when ?? "");
      return m ? new RegExp(m[1]) : null;
    }

    it("gates both BMC entries on the .ipmi marker: shown for a server WITH ipmiHost, hidden for one without (⊘ offering BMC on a server with no ipmiHost is an action that can only fail)", () => {
      const menuItems = packageJson.contributes.menus["view/item/context"] ?? [];
      for (const id of ids) {
        const entry = menuItems.find((item) => item.command === id);
        expect(entry, id).toBeDefined();
        expect(entry!.group).toMatch(/^0_connect@/);
        const re = viewItemRegex(entry!.when);
        expect(re, id).not.toBeNull();
        // The .ipmi variants match; the plain (no-BMC) contextValues do not.
        expect(re!.test("nexus.server.ipmi"), id).toBe(true);
        expect(re!.test("nexus.serverConnected.ipmi"), id).toBe(true);
        expect(re!.test("nexus.server"), id).toBe(false);
        expect(re!.test("nexus.serverConnected"), id).toBe(false);
      }
    });

    // P2-4 — AFFIRMATIVE per-entry table. For every server-scoped
    // view/item/context entry, assert EXACTLY which of the four server
    // contextValues it must and must-not match, driven off the real package.json.
    // This kills the dangerous over-narrowing the one-directional check let
    // through: shrinking nexus.server.edit to `.ipmi`-only (hiding Edit on every
    // normal server) fails here, as does reverting any broadened entry to a
    // base-only regex or dropping `.ipmi` off a BMC entry.
    it("matches exactly the intended subset of {server, serverConnected, .ipmi, .node* variants} for each server menu, and never a non-server contextValue (M10 + the #83/#28 hazard die)", () => {
      // NODE CONTROL (task #28) — the four base contextValues plus every
      // node-control variant `nexus.server[Connected][.ipmi][.nodeRunning|.nodeStopped]`.
      // Broadening the ~20 anchored server-menu regexes to TOLERATE the optional
      // node group is load-bearing: without it a control-capable node (whose
      // contextValue now carries the marker) loses EVERY context action — the #83 failure
      // mode. This affirmative both-directions table is what pins it: a regex that
      // fails to match a value its command must offer, OR matches one it must not,
      // fails here.
      const BASE = ["nexus.server", "nexus.serverConnected", "nexus.server.ipmi", "nexus.serverConnected.ipmi"];
      const NODE = [
        "nexus.server.nodeRunning", "nexus.server.nodeStopped",
        "nexus.serverConnected.nodeRunning", "nexus.serverConnected.nodeStopped",
        "nexus.server.ipmi.nodeRunning", "nexus.server.ipmi.nodeStopped",
        "nexus.serverConnected.ipmi.nodeRunning", "nexus.serverConnected.ipmi.nodeStopped"
      ];
      // OPEN WEB CONSOLE — the `.webConsole` marker is a further OPTIONAL suffix
      // on every one of the values above (capability-gated and status-INdependent,
      // so it composes with the marked and the unmarked forms alike). Generated
      // rather than listed so the table cannot drift from the composition rule.
      const WEB = [...BASE, ...NODE].map((value) => `${value}.webConsole`);
      const SERVER_VALUES = [...BASE, ...NODE, ...WEB];

      // Intent-driven category predicates — deliberately NOT the regexes under
      // test, so a regex mutated to agree with itself still fails the table.
      const DISCONNECTED = SERVER_VALUES.filter((v) => !v.includes("Connected"));
      const CONNECTED = SERVER_VALUES.filter((v) => v.includes("Connected"));
      const IPMI_ONLY = SERVER_VALUES.filter((v) => v.includes(".ipmi"));
      const ALL = SERVER_VALUES;
      const NODE_STOPPED = SERVER_VALUES.filter((v) => v.includes(".nodeStopped"));
      const NODE_RUNNING = SERVER_VALUES.filter((v) => v.includes(".nodeRunning"));
      const WEB_CONSOLE = SERVER_VALUES.filter((v) => v.endsWith(".webConsole"));

      // Sanity on the fixtures themselves: the node-control variants must actually
      // widen each category (a table that silently lost them would be vacuous).
      expect(DISCONNECTED).toHaveLength(12);
      expect(CONNECTED).toHaveLength(12);
      expect(IPMI_ONLY).toHaveLength(12);
      expect(NODE_STOPPED).toEqual([
        "nexus.server.nodeStopped", "nexus.serverConnected.nodeStopped",
        "nexus.server.ipmi.nodeStopped", "nexus.serverConnected.ipmi.nodeStopped",
        "nexus.server.nodeStopped.webConsole", "nexus.serverConnected.nodeStopped.webConsole",
        "nexus.server.ipmi.nodeStopped.webConsole", "nexus.serverConnected.ipmi.nodeStopped.webConsole"
      ]);
      expect(NODE_RUNNING).toHaveLength(8);
      expect(WEB_CONSOLE).toHaveLength(12);

      const NON_SERVER = [
        "nexus.folder", "nexus.folderWithServers", "nexus.macro", "nexus.serialProfile",
        "nexus.serialProfileConnected", "nexus.inventorySource", "nexus.sessionNode",
        "nexus.localShellProfile", "nexus.localShellProfileConnected",
        // near-misses that the `$` anchor must reject
        "nexus.serverFoo", "nexus.server.ipmi.extra", "nexus.serverConnectedX",
        // node-marker near-misses — the optional group must be EXACT and stay in order
        "nexus.server.node", "nexus.server.nodeRunningX", "nexus.server.nodeStopped.extra",
        "nexus.serverConnected.ipmi.nodeStopped.extra",
        // the node marker BEFORE ipmi is the wrong order — the fixed composition must reject it
        "nexus.server.nodeStopped.ipmi",
        // and the same for the web-console marker: last in the order, spelled exactly
        "nexus.server.webConsoleX", "nexus.server.webConsole.ipmi",
        "nexus.server.ipmi.webConsole.nodeRunning"
      ];

      // command|group → the contextValues that entry MUST match (and only those).
      const EXPECTED: Record<string, string[]> = {
        "nexus.server.connect|inline": DISCONNECTED,
        "nexus.server.testConnection|inline@2": DISCONNECTED,
        "nexus.server.connect|inline@1": CONNECTED,
        "nexus.server.disconnect|inline@2": CONNECTED,
        "nexus.server.connect|0_connect": DISCONNECTED,
        "nexus.server.runWithScript|0_connect@3": ALL,
        "nexus.server.runMacro|0_connect@5": ALL,
        "nexus.server.connectBmcSol|0_connect@6": IPMI_ONLY,
        "nexus.server.openBmcWebConsole|0_connect@7": IPMI_ONLY,
        // REQUIRED marker, exactly as the two BMC entries require `.ipmi`: an
        // optional group here would offer Open Web Console on every server row.
        "nexus.inventory.openWebConsole|0_connect@8": WEB_CONSOLE,
        "nexus.inventory.startNode|00_power@1": NODE_STOPPED,
        "nexus.inventory.stopNode|00_power@2": NODE_RUNNING,
        "nexus.server.testConnection|0_connect@4": DISCONNECTED,
        "nexus.server.connect|0_connect@1": CONNECTED,
        "nexus.server.disconnect|0_connect@2": CONNECTED,
        "nexus.server.edit|1_manage@1": ALL,
        "nexus.server.rename|1_manage@2": ALL,
        "nexus.server.duplicate|1_manage@3": ALL,
        "nexus.files.browse|1_manage@4": CONNECTED,
        "nexus.server.deployKey|1_manage@5": ALL,
        "nexus.authProfile.applyToServer|1_manage@6": ALL,
        "nexus.server.copyInfo|2_clipboard": ALL,
        "nexus.server.remove|3_destructive": ALL
      };

      const menuItems = packageJson.contributes.menus["view/item/context"] ?? [];
      // Every Command Center view/item/context entry whose viewItem clause targets
      // a server contextValue (regex form — after Phase 2 no server menu uses `==`).
      const serverMenus = menuItems.filter(
        (m) => (m.when ?? "").includes("nexusCommandCenter") && (m.when ?? "").includes("viewItem =~ /^nexus\\.server")
      );

      // No server menu may still pin an exact `== nexus.server[...]` (would miss .ipmi).
      expect(menuItems.filter((m) => (m.when ?? "").includes("viewItem == nexus.server")).map((m) => m.command)).toEqual([]);

      // The set of entries present must be EXACTLY the table's keys — a newly
      // added server menu on the wrong form, or a missing one, fails here.
      const presentKeys = serverMenus.map((m) => `${m.command}|${m.group}`).sort();
      expect(presentKeys).toEqual(Object.keys(EXPECTED).sort());

      for (const m of serverMenus) {
        const key = `${m.command}|${m.group}`;
        const expected = EXPECTED[key];
        const re = viewItemRegex(m.when);
        expect(re, key).not.toBeNull();
        for (const value of SERVER_VALUES) {
          expect(re!.test(value), `${key} vs ${value}`).toBe(expected.includes(value));
        }
        for (const value of NON_SERVER) {
          expect(re!.test(value), `${key} must not match ${value}`).toBe(false);
        }
      }
    });

    /**
     * THE #83 HAZARD IN ONE LINE. Every server-menu `when` is `$`-anchored, so
     * each new optional contextValue marker has to be added to ALL of them at
     * once: a regex left behind matches NOTHING on a row that carries the new
     * marker, and that row silently loses that menu entirely. This pin is the
     * cheap, unconditional statement of the rule — the affirmative table above
     * says WHICH values each entry may match; this says every entry must still
     * match a row wearing every marker at once.
     */
    it("every server-menu `when` still matches a FULLY marked row (⊘ a regex not broadened with a new marker — or left on a stale marker name — silently drops its menu from exactly the rows the marker is for)", () => {
      // AT LEAST ONE of the two, never both: Start Node's `when` accepts only
      // the stopped form and Stop Node's only the running one, so "both" is
      // unsatisfiable and would force those two regexes to be wrong. Both
      // synthetic values carry EVERY marker in the fixed order, so an entry
      // that matches neither is an entry whose regex missed one.
      const FULLY_MARKED = [
        "nexus.serverConnected.ipmi.nodeRunning.webConsole",
        "nexus.server.ipmi.nodeStopped.webConsole"
      ];
      const menuItems = packageJson.contributes.menus["view/item/context"] ?? [];
      const serverMenus = menuItems.filter(
        (m) => (m.when ?? "").includes("nexusCommandCenter") && (m.when ?? "").includes("viewItem =~ /^nexus\\.server")
      );
      // The census itself is load-bearing: a shrunk filter would make the loop vacuous.
      expect(serverMenus).toHaveLength(23);
      for (const m of serverMenus) {
        const re = viewItemRegex(m.when);
        expect(re, `${m.command}|${m.group}`).not.toBeNull();
        expect(
          FULLY_MARKED.some((value) => re!.test(value)),
          `${m.command}|${m.group} matches neither fully marked contextValue`
        ).toBe(true);
      }
    });
  });


  /**
   * PER-SOURCE SYNC ON THE FOLDER ROW (follow-up #43) — the `.syncSource` marker
   * is an OPTIONAL SUFFIX on a Command Center folder's contextValue, the same
   * shape `.nodeRunning`/`.nodeStopped` take on a server's. That only works if
   * every existing folder `when` clause tolerates it: an entry left on the old
   * `== nexus.folderWithServers` or the old `/^nexus\.folder(WithServers)?$/`
   * would silently vanish from exactly the folders this feature marks — a lab's
   * root folder losing Connect, Rename and Remove.
   *
   * The table below is the whole contract, and it is checked in BOTH directions:
   * every ordinary folder entry must match all four folder values, and the new
   * inline sync entry must match ONLY the two marked ones.
   */
  describe("Folder contextValue markers (follow-up #43)", () => {
    function viewItemRegexFor(when?: string): RegExp | null {
      const m = /viewItem =~ \/(.+?)\/(?=\s|$)/.exec(when ?? "");
      return m ? new RegExp(m[1]) : null;
    }

    const FOLDER_VALUES = ["nexus.folder", "nexus.folderWithServers", "nexus.folder.syncSource", "nexus.folderWithServers.syncSource"];
    // Intent-driven, not copied from the regexes under test.
    const MARKED = FOLDER_VALUES.filter((v) => v.endsWith(".syncSource"));
    const WITH_SERVERS = FOLDER_VALUES.filter((v) => v.startsWith("nexus.folderWithServers"));

    // Values NO Command Center folder entry may match. `nexus.folder.macros` is
    // the one that matters most: the Macros view reuses FolderTreeItem with its
    // own contextValue, and a marker group loose enough to swallow it would put
    // Connect/Rename/Sync onto macro folders.
    const NON_FOLDER = [
      "nexus.folder.macros",
      "nexus.scriptFolder",
      "nexus.server",
      "nexus.inventorySource",
      // near-misses the anchors must reject
      "nexus.folderX",
      "nexus.folder.syncSourceX",
      "nexus.folderWithServers.syncSource.extra",
      "nexus.folder.macros.syncSource"
    ];

    it("every Command Center folder menu entry tolerates the optional .syncSource marker, and none of them matches a Macros/Scripts folder (⊘ leaving one matcher un-widened strips that action from every source-target folder)", () => {
      const menuItems = packageJson.contributes.menus["view/item/context"] ?? [];
      const folderMenus = menuItems.filter(
        (m) => (m.when ?? "").includes("nexusCommandCenter") && (m.when ?? "").includes("viewItem =~ /^nexus\\.folder")
      );
      expect(folderMenus.length).toBeGreaterThan(0);
      // No COMMAND CENTER folder entry may still pin an exact `== nexus.folder…`
      // — that form cannot carry the marker at all. (The Macros view's entries
      // legitimately keep theirs; they are pinned to `nexus.folder.macros`,
      // asserted separately below.)
      expect(
        menuItems
          .filter((m) => (m.when ?? "").includes("nexusCommandCenter") && (m.when ?? "").includes("viewItem == nexus.folder"))
          .map((m) => m.command)
      ).toEqual([]);

      // command|group → the folder values that entry MUST match, and only those.
      const EXPECTED: Record<string, string[]> = {
        "nexus.group.connect|inline@1": WITH_SERVERS,
        "nexus.group.disconnect|inline@2": WITH_SERVERS,
        "nexus.inventory.syncFolderSource|inline@3": MARKED,
        "nexus.inventory.syncFolderSource|1_manage@6": MARKED,
        "nexus.group.connect|0_connect@1": WITH_SERVERS,
        "nexus.group.disconnect|0_connect@2": WITH_SERVERS,
        "nexus.group.rename|1_manage@1": FOLDER_VALUES,
        "nexus.group.addToFolder|1_manage@2": FOLDER_VALUES,
        "nexus.profile.addToFolder|1_manage@3": FOLDER_VALUES,
        "nexus.authProfile.applyToFolder|1_manage@4": FOLDER_VALUES,
        "nexus.deviceTemplate.applyToFolder|1_manage@5": FOLDER_VALUES,
        "nexus.group.remove|3_destructive": FOLDER_VALUES
      };
      expect(folderMenus.map((m) => `${m.command}|${m.group}`).sort()).toEqual(Object.keys(EXPECTED).sort());

      for (const m of folderMenus) {
        const key = `${m.command}|${m.group}`;
        const re = viewItemRegexFor(m.when);
        expect(re, key).not.toBeNull();
        for (const value of FOLDER_VALUES) {
          expect(re!.test(value), `${key} vs ${value}`).toBe(EXPECTED[key].includes(value));
        }
        for (const value of NON_FOLDER) {
          expect(re!.test(value), `${key} must not match ${value}`).toBe(false);
        }
      }
    });

    /**
     * Its own id, not the toolbar's `nexus.inventory.syncNow`: VS Code invokes a
     * `view/title` command with the view's FOCUSED row, so an id shared with the
     * toolbar cannot tell "this row's icon" from "the toolbar, after this row was
     * clicked" and the toolbar silently synced the last-clicked folder's source.
     * Same title and icon as the toolbar's, so the row looks exactly as before.
     */
    it("the folder sync action is nexus.inventory.syncFolderSource, wearing syncNow's own title and $(sync) icon, AFTER the two connection actions in the inline row (⊘ a different label or icon, or an ordinal before connect/disconnect, reshuffles icons users already know)", () => {
      const toolbar = packageJson.contributes.commands.find((item) => item.command === "nexus.inventory.syncNow");
      const row = packageJson.contributes.commands.find((item) => item.command === "nexus.inventory.syncFolderSource");
      expect(row?.icon).toBe("$(sync)");
      expect(row?.icon).toBe(toolbar?.icon);
      expect(row?.title).toBe(toolbar?.title);
      const entries = (packageJson.contributes.menus["view/item/context"] ?? []).filter(
        (m) => m.command === "nexus.inventory.syncFolderSource" && (m.when ?? "").includes("nexusCommandCenter")
      );
      expect(entries.some((m) => m.group === "inline@3")).toBe(true);
    });

    /**
     * The inline icon is HOVER-ONLY discoverability. Every other folder action
     * — Connect and Disconnect included, which are contributed TWICE for exactly
     * this reason — is also reachable by right-click, so the one action a marked
     * folder was marked FOR must be too.
     *
     * `1_manage`, last: a sync is not a connection action (it opens no session,
     * and it marks folders with no direct servers at all, where `0_connect` is
     * empty), and `1_manage` already holds the bulk record-rewriting actions
     * (Apply Auth Profile, Apply Device Template) that, like a sync, rewrite the
     * servers UNDER the folder rather than the folder itself. Appending at @6
     * leaves every-folder ordinals @1..@5 untouched, so a marked folder adds a
     * row at the end of the management band instead of displacing anything.
     */
    it("also contributes Sync Inventory Now to the right-click menu, last in 1_manage, on the same marked-folder matcher as the inline icon (⊘ inline-only leaves the row's whole reason for existing on hover)", () => {
      const contextEntries = (packageJson.contributes.menus["view/item/context"] ?? []).filter(
        (m) => m.command === "nexus.inventory.syncFolderSource" && (m.when ?? "").includes("nexusCommandCenter") && !(m.group ?? "").startsWith("inline")
      );
      expect(contextEntries).toHaveLength(1);
      const entry = contextEntries[0];
      expect(entry.group).toBe("1_manage@6");
      // Strictly after every action an UNMARKED folder already shows in the
      // group, so the marker only ever appends.
      const manageOrdinals = (packageJson.contributes.menus["view/item/context"] ?? [])
        .filter(
          (m) =>
            (m.when ?? "").includes("nexusCommandCenter") &&
            (m.when ?? "").includes("viewItem =~ /^nexus\\.folder") &&
            (m.group ?? "").startsWith("1_manage@") &&
            m.command !== "nexus.inventory.syncFolderSource"
        )
        .map((m) => Number((m.group ?? "").split("@")[1]));
      expect(manageOrdinals.length).toBeGreaterThan(0);
      expect(Math.max(...manageOrdinals)).toBeLessThan(6);
      // The same matcher the inline icon uses: marked folders only, and never a
      // Macros folder. (The EXPECTED table above checks this exhaustively; this
      // asserts the two entries cannot drift apart.)
      const inlineEntry = (packageJson.contributes.menus["view/item/context"] ?? []).find(
        (m) => m.command === "nexus.inventory.syncFolderSource" && m.group === "inline@3"
      );
      expect(entry.when).toBe(inlineEntry?.when);
    });

    it("keeps the Macros view's own folder entries pinned to nexus.folder.macros, untouched by the widening (⊘ a shared matcher would cross the two views' folder rows)", () => {
      const macroFolderMenus = (packageJson.contributes.menus["view/item/context"] ?? []).filter(
        (m) => (m.when ?? "").includes("nexusMacros") && (m.when ?? "").includes("nexus.folder")
      );
      expect(macroFolderMenus.length).toBeGreaterThan(0);
      expect(macroFolderMenus.every((m) => (m.when ?? "").includes("viewItem == nexus.folder.macros"))).toBe(true);
    });
  });

  /**
   * TOOLBAR FOCUS LEAK. VS Code does not invoke a `view/title` command with no
   * argument: it builds the toolbar's action context as `{ $treeViewId,
   * $focusedTreeItem: true, … }`, and the extension host hands the handler the
   * view's FOCUSED element — the last row clicked, which stays focused after a
   * click on empty space (only the selection clears). So one id shared between
   * a view's toolbar and its row menus gets the same row from both surfaces and
   * cannot tell them apart; the Hub's toolbar New Folder created the folder
   * inside whichever folder was clicked last. The only fix is a separate id per
   * surface, which these tests hold in place.
   */
  describe("toolbar ids vs row ids — a view/title command receives the view's focused row", () => {
    const titleMenus = packageJson.contributes.menus["view/title"] ?? [];
    const itemMenus = packageJson.contributes.menus["view/item/context"] ?? [];
    const paletteMenus = packageJson.contributes.menus.commandPalette ?? [];
    const viewOf = (when?: string): string | undefined => /\bview == ([\w.-]+)/.exec(when ?? "")?.[1];

    // toolbar (root) id → its row twin.
    const ROW_TWIN: Record<string, string> = {
      "nexus.group.add": "nexus.group.addToFolder",
      "nexus.profile.add": "nexus.profile.addToFolder",
      "nexus.inventory.syncNow": "nexus.inventory.syncFolderSource",
      "nexus.script.new": "nexus.script.newInFolder",
      "nexus.script.newFolder": "nexus.script.newFolderInFolder",
      "nexus.tunnel.start": "nexus.tunnel.startItem",
      "nexus.tunnel.stop": "nexus.tunnel.stopItem",
      "nexus.files.createFile": "nexus.files.createFileInDir",
      "nexus.files.createDir": "nexus.files.createDirInDir",
      "nexus.files.upload": "nexus.files.uploadToDir",
      "nexus.networkServer.edit": "nexus.networkServer.editItem"
    };

    it("each toolbar id is on its view's title bar and on NO row menu of that view (⊘ sharing the id hands the toolbar the last-focused row)", () => {
      for (const id of Object.keys(ROW_TWIN)) {
        const toolbarViews = titleMenus.filter((m) => m.command === id).map((m) => viewOf(m.when));
        expect(toolbarViews.length, `${id} has a title-bar entry`).toBeGreaterThan(0);
        for (const view of toolbarViews) {
          expect(
            itemMenus.filter((m) => m.command === id && viewOf(m.when) === view).map((m) => m.when),
            `${id} on a ${view} row menu`
          ).toEqual([]);
        }
      }
    });

    it("the only row menu any toolbar id keeps is Sync Inventory Now on a Settings source row — a different view, whose title bar has no sync for a focused row to leak into", () => {
      const rowEntries = itemMenus.filter((m) => m.command in ROW_TWIN).map((m) => `${m.command}|${m.when}|${m.group}`);
      expect(rowEntries).toEqual(["nexus.inventory.syncNow|view == nexusSettings && viewItem == nexus.inventorySource|inline@1"]);
      expect(titleMenus.filter((m) => m.command === "nexus.inventory.syncNow" && viewOf(m.when) === "nexusSettings")).toEqual([]);
    });

    it("each row twin is on its toolbar id's view's row menus and on NO title bar (⊘ a twin on a title bar reintroduces the leak under a new name)", () => {
      for (const [id, twin] of Object.entries(ROW_TWIN)) {
        const toolbarViews = titleMenus.filter((m) => m.command === id).map((m) => viewOf(m.when));
        const twinViews = itemMenus.filter((m) => m.command === twin).map((m) => viewOf(m.when));
        expect(twinViews.length, `${twin} has a row-menu entry`).toBeGreaterThan(0);
        expect(new Set(twinViews), `${twin} lives in ${id}'s view`).toEqual(new Set(toolbarViews));
        expect(titleMenus.filter((m) => m.command === twin), `${twin} on a title bar`).toEqual([]);
      }
    });

    // The Hub folder entries are pinned by the FOLDER_VALUES table above; these
    // are the other views' rows, each with its `when` and group as it was.
    it("the Scripts, Tunnels, File Explorer and Network Servers row entries moved to the twins with their `when` and group unchanged", () => {
      const rowEntries = itemMenus.map((m) => `${m.command}|${m.when}|${m.group}`);
      for (const entry of [
        "nexus.script.newInFolder|view == nexusScripts && viewItem == nexus.scriptFolder|1_manage@0",
        "nexus.script.newFolderInFolder|view == nexusScripts && viewItem == nexus.scriptFolder|1_manage@1",
        "nexus.tunnel.startItem|view == nexusTunnels && viewItem == nexus.tunnel|inline",
        "nexus.tunnel.startItem|view == nexusTunnels && viewItem == nexus.tunnel|0_connect",
        "nexus.tunnel.stopItem|view == nexusTunnels && viewItem == nexus.activeTunnel|inline@2",
        "nexus.tunnel.stopItem|view == nexusTunnels && viewItem == nexus.activeTunnel|0_connect@2",
        "nexus.files.createDirInDir|view == nexusFileExplorer && viewItem == nexus.fileExplorer.dir|1_manage@1",
        "nexus.files.createFileInDir|view == nexusFileExplorer && viewItem == nexus.fileExplorer.dir|1_manage@2",
        "nexus.files.uploadToDir|view == nexusFileExplorer && viewItem == nexus.fileExplorer.dir|1_manage@3",
        "nexus.networkServer.editItem|view == nexusNetworkServers && viewItem =~ /^nexus\\.networkServer\\./|1_manage@2"
      ]) {
        expect(rowEntries).toContain(entry);
      }
    });

    it("each row twin is contributed under its toolbar id's title, icon and category, so no menu label or inline button changes, and is hidden from the Command Palette, where it names no row (⊘ palette-visible it would list those actions twice)", () => {
      for (const [id, twin] of Object.entries(ROW_TWIN)) {
        const root = packageJson.contributes.commands.find((c) => c.command === id);
        const row = packageJson.contributes.commands.find((c) => c.command === twin);
        expect(row, `${twin} is contributed`).toBeDefined();
        expect(row?.title, twin).toBe(root?.title);
        expect(row?.icon, twin).toBe(root?.icon);
        expect(row?.category, twin).toBe(root?.category);
        expect(paletteMenus.filter((m) => m.command === twin).map((m) => m.when), twin).toEqual(["false"]);
      }
    });

    /**
     * THE GENERIC GUARD. Any id on both a view's title bar and one of that same
     * view's row menus is a deliberate decision, so it has to be named in the
     * list below. It reads package.json only, so it cannot see a
     * title-bar-only handler that starts reading its argument (say
     * `nexus.files.goToPath` gaining a `FileTreeItem` branch): that handler gets
     * the focused row just the same, and only a handler test would catch it.
     */
    // Shared on purpose: each handler was read and takes nothing from a tree item.
    const SHARED_ID_EXCEPTIONS: Record<string, string> = {
      "nexus.files.followTerminal": "takes no argument; it switches the global follow mode on",
      "nexus.files.unfollowTerminal": "takes no argument; it switches the global follow mode off",
      "nexus.files.resumeFollowTerminal": "takes no argument; it resumes the paused follow mode",
      "nexus.files.syncFromTerminal": "reads only a vscode.Terminal (terminal-tab menus); a File Explorer row is not one, so both surfaces sync the focused terminal"
    };
    const sharedIdsByView = (): string[] => {
      const shared = new Set<string>();
      for (const title of titleMenus) {
        // A title entry naming no exact view (`view =~ …`) is treated as every view.
        const view = viewOf(title.when);
        if (itemMenus.some((item) => item.command === title.command && (view === undefined || viewOf(item.when) === view))) {
          shared.add(title.command);
        }
      }
      return [...shared].sort();
    };

    it("every row-menu entry names exactly one view, so the per-view comparison below cannot miss one", () => {
      for (const item of itemMenus) {
        expect([...(item.when ?? "").matchAll(/\bview == /g)], `${item.command}: ${item.when}`).toHaveLength(1);
      }
    });

    it("no id is on both a view's title bar and that view's row menus unless it is named as a reviewed exception (⊘ a new shared id silently hands its toolbar the last-focused row)", () => {
      expect(sharedIdsByView()).toEqual(Object.keys(SHARED_ID_EXCEPTIONS).sort());
    });
  });
  describe("Live lab status (Phase 2)", () => {
    it("contributes nexus.inventory.refreshStatus as a palette-invocable Nexus command", () => {
      const command = packageJson.contributes.commands.find((item) => item.command === "nexus.inventory.refreshStatus");
      expect(command).toBeDefined();
      expect(command?.category).toBe("Nexus");
      // PROVIDER-NEUTRAL TITLE, and pinned as an ABSENCE as well as a value.
      // The command refreshes live status for EVERY status-capable provider,
      // so "Lab" — EVE-NG's word — was showing a Proxmox user a lab their
      // cluster does not have. "Inventory" is the noun the whole neighbouring
      // command family uses (Add/Edit/Remove Inventory Source, Sync Inventory
      // Now), which is what keeps it legible in the palette.
      expect(command?.title).toBe("Refresh Inventory Status");
      expect(command?.title).not.toMatch(/lab/i);

      const paletteMenu = packageJson.contributes.menus.commandPalette ?? [];
      const paletteEntry = paletteMenu.find((item) => item.command === "nexus.inventory.refreshStatus");
      expect(paletteEntry).toBeDefined();
      expect(paletteEntry?.when).not.toBe("false");
    });

    /**
     * FOLLOW-UP #42 — the status refresh is GONE from the Command Center's `...`
     * menu. A sync now brings live status current by itself, so a second,
     * non-standard entry sitting permanently in the hub's menu — visible even to
     * a user with no EVE-NG source at all — was buying nothing. The command
     * itself stays, on the Command Palette, for a status-only refresh between
     * syncs.
     */
    it("does NOT put Refresh Inventory Status in the Command Center title menu — a sync refreshes live status, so the standalone entry does not earn a permanent seat there (⊘ leaving it shows a non-standard action to every user, EVE-NG source or not)", () => {
      const titleMenuItems = packageJson.contributes.menus["view/title"] ?? [];
      expect(titleMenuItems.filter((item) => item.command === "nexus.inventory.refreshStatus")).toHaveLength(0);
      // The COMMAND and its palette entry are deliberately untouched — this
      // removed a menu seat, not the feature.
      expect(packageJson.contributes.commands.some((item) => item.command === "nexus.inventory.refreshStatus")).toBe(true);
      const paletteEntry = (packageJson.contributes.menus.commandPalette ?? []).find(
        (item) => item.command === "nexus.inventory.refreshStatus"
      );
      expect(paletteEntry).toBeDefined();
      expect(paletteEntry?.when).not.toBe("false");
    });

    it("does NOT add refreshStatus to the inventory-source row inline group, keeping those rows' four actions intact", () => {
      const rowMenus = (packageJson.contributes.menus["view/item/context"] ?? []).filter(
        (m) => (m.when ?? "").includes("nexus.inventorySource") && (m.when ?? "").includes("nexusSettings")
      );
      expect(rowMenus.map((m) => m.command)).not.toContain("nexus.inventory.refreshStatus");
    });

    /**
     * BEHAVIOUR CONFIRMED ON COMMUNITY, MECHANISM INFERRED — signed in to the
     * EVE-NG Community web UI, every sync or poll deauthenticated the browser
     * session in direct testing. (This said "observed, not verified — a user
     * reports" until that testing confirmed it; Professional remains untested.)
     * The eviction is the confirmed part; the inference is that it is caused
     * by one active session per account. It is very likely what actually produces the
     * mid-sync 412/(90001) the released one-shot re-login recovers from, and
     * with polling on and a browser open the two sessions keep evicting each
     * other. There is deliberately NO runtime warning for it — nothing on the
     * wire separates eviction from ordinary expiry — so the documentation is
     * the whole of the remedy, and it has to name the fix: a separate EVE-NG
     * account for Nexus.
     */
    it("documents the one-session-per-EVE-NG-account behaviour and names the dedicated-account remedy in the functional docs and the EVE-NG guide (\u2298 leaving it undocumented makes a user who turns polling on read their own web UI logging out as a Nexus bug, with nothing anywhere telling them what to do about it)", () => {
      const eveNgGuide = userDoc("docs/inventory/eve-ng.md");
      for (const [name, doc] of [["functional docs", functionalDocs], ["EVE-NG guide", eveNgGuide]] as const) {
        expect(doc, name).toMatch(/one active session per user|one session per (EVE-NG )?account/i);
        expect(doc, name).toMatch(/logs? (you|them) out of the EVE-NG web UI/i);
        expect(doc, name).toMatch(/(separate|its own|second) EVE-NG account|account for Nexus/i);
      }
      // The fuller treatment connects it to the released 412/(90001) retry.
      expect(functionalDocs).toMatch(/90001/);
      expect(functionalDocs).toMatch(/observed|not verified/i);
    });

    it("no longer contributes nexus.inventory.statusPollSeconds, or any other nexus.inventory setting (\u2298 a key left contributed after the code stops reading it is a setting the user can still change and nothing obeys)", () => {
      const properties = packageJson.contributes.configuration?.properties ?? {};
      expect(properties["nexus.inventory.statusPollSeconds"]).toBeUndefined();
      expect(Object.keys(properties).filter((key) => key.startsWith("nexus.inventory."))).toEqual([]);
    });

    it("declares the poll interval on the EVE-NG SOURCE instead, bounded 0..3600 and defaulting to off (\u2298 retiring the global setting without a per-source replacement removes the feature rather than moving it)", () => {
      const provider = createEveNgProvider(undefined as unknown as typeof fetch);
      const field = provider.configFields.find((f) => f.id === "statusPollSeconds");
      expect(field).toBeDefined();
      expect(field?.type).toBe("number");
      expect(field?.required).not.toBe(true);
      expect(field?.min).toBe(0);
      expect(field?.max).toBe(3600);
      // Absent reads as 0 — the same "off" the retired setting shipped with.
      expect(readEveNgStatusPollSeconds({})).toBe(0);
      // …and it is the LAST field, so no existing field moved.
      expect(provider.configFields[provider.configFields.length - 1]?.id).toBe("statusPollSeconds");
    });

    it("documents the live-status feature, the poll setting, and the BMC-menu gating in the functional docs and the user docs", () => {
      // The poll is a PER-SOURCE field now. The functional docs may still NAME
      // the retired key — that is how a user who has it in settings.json finds
      // out where it went — but never as a live setting: no settings-table row
      // for it, and every mention has to sit beside the words that retire it.
      // The user docs — the README and every guide — must not name it at all.
      expect(functionalDocs).not.toContain("| `nexus.inventory.statusPollSeconds` |");
      for (const [name, doc] of userDocs) {
        expect(doc, name).not.toContain("nexus.inventory.statusPollSeconds");
      }
      for (const line of functionalDocs.split("\n").filter((l) => l.includes("nexus.inventory.statusPollSeconds"))) {
        expect(line, line.slice(0, 80)).toMatch(/used to|no longer|stopped being|retired/i);
      }
      const eveNgGuide = userDoc("docs/inventory/eve-ng.md");
      const proxmoxGuide = userDoc("docs/inventory/proxmox.md");
      expect(functionalDocs).toMatch(/Lab Status Poll Interval/);
      expect(eveNgGuide).toMatch(/Lab Status Poll Interval/);
      expect(functionalDocs).toMatch(/Refresh Inventory Status/);
      expect(functionalDocs).toMatch(/Live device status/i);
      // BMC-menu gating note.
      expect(functionalDocs).toMatch(/ipmiHost/);
      expect(functionalDocs).toMatch(/connectBmcSol|BMC menu gating/);
      expect(eveNgGuide).toMatch(/Refresh Inventory Status/);
      expect(proxmoxGuide).toMatch(/Refresh Inventory Status/);
    });

    /**
     * THE RETITLED COMMAND, in the docs that tell a user what to run. A palette
     * title is the one string a reader retypes verbatim, so a doc still naming
     * the old one sends them searching for a command that no longer exists —
     * and puts EVE-NG's vocabulary in front of a Proxmox user on the way.
     */
    it("names the command by its CURRENT title in the functional docs and the user docs, with the retired lab-flavoured one gone (\u2298 a rename the docs do not follow leaves the reader hunting the palette for a title that is no longer there)", () => {
      expect(functionalDocs).not.toMatch(/Refresh Lab Status/);
      for (const [name, doc] of userDocs) {
        expect(doc, name).not.toMatch(/Refresh Lab Status/);
      }
      expect(userDoc("docs/inventory/eve-ng.md")).toMatch(/Refresh Inventory Status/);
      expect(userDoc("docs/inventory/proxmox.md")).toMatch(/Refresh Inventory Status/);
      expect(functionalDocs).toMatch(/Refresh Inventory Status/);
    });

    it("documents that a completed sync now updates lab status, and stops telling the user to click a title-bar button that is gone (\u2298 docs that still describe the removed menu seat send the user hunting for it)", () => {
      expect(functionalDocs).toMatch(/A completed sync updates every EVE-NG node's running\/stopped state/);
      // The status report is built from the UNFILTERED node list, so
      // `Include Stopped Nodes` never makes it partial. The report's OWN
      // raw-node cap does — a claim of a different kind ("we stopped looking, so
      // absence proves nothing"), which the docs have to name as such rather
      // than let it collapse back into the retired filter rule.
      expect(functionalDocs).toMatch(/counted over the RAW nodes reached, not the devices kept/);
      expect(functionalDocs).toMatch(/`Include Stopped Nodes` is deliberately NOT one of those stopping points/);
      // The retired rule — the FILTER as a reason the report is partial — must
      // not come back in either of the wordings that carried it.
      expect(functionalDocs).not.toMatch(/marks it `truncated` for \*\*two\*\* reasons/);
      expect(functionalDocs).not.toMatch(/\*\*Include Stopped Nodes is off\*\*/);
      // ...and "exactly one reason" is no longer true either.
      expect(functionalDocs).not.toMatch(/marks it `truncated` for exactly \*\*one\*\* reason/);
      expect(functionalDocs).not.toMatch(/Available from the palette and as a Command Center title action/);
      for (const [name, doc] of userDocs) {
        expect(doc, name).not.toMatch(/Refresh Lab Status\*\* in the Command Center title bar/);
      }
    });

    /**
     * A sync CAN mint a fresh `revision`: the fingerprint restamp (first sync of
     * a source with none stored, or one past a confirmed provider change) writes
     * through `addOrUpdateInventorySource`, the only place a live record's
     * revision is ever minted. The docs claimed the epoch was the ONLY apply
     * check a sync moves — true of a routine sync, false in general, and the
     * kind of absolute a later reader would build on.
     */
    it("does not claim a sync NEVER mints a revision — the fingerprint restamp does, and the docs name it (\u2298 the absolute reads as a guarantee the restamp path breaks)", () => {
      expect(functionalDocs).not.toMatch(/the epoch is the only one of the apply's three checks that a sync moves/);
      expect(functionalDocs).toMatch(/A sync that RESTAMPS the provider fingerprint is the exception/);
      // Both sentences say the same thing: the qualification is "routine", and
      // "routine" is defined rather than assumed.
      expect(functionalDocs).toMatch(/one that does not restamp the provider fingerprint/);
      expect(functionalDocs).not.toMatch(/A sync belongs to no sweep, and a routine sync touches only/);
    });

    /**
     * The claim the sync's apply invalidates is "this source's status is
     * PARTIAL", so only a COMPLETE apply makes it false. The docs used to say
     * the sync's apply deletes the entry, full stop — which describes a sync
     * whose own report is truncated silencing a warning that is still true of
     * the screen the user is looking at. And the raw-node status cap, the one
     * stopping point that deliberately leaves the tree's `truncated` alone, now
     * has to name itself rather than rely on anything downstream noticing.
     */
    it("says the sync's apply invalidates the partial-status claim only when its OWN report is complete, and that the raw-node status cap warns for itself (\u2298 documenting an unconditional deletion teaches the silent-partial behaviour as intended, \u2298 leaving the cap undocumented leaves it looking like the silent stopping point it was)", () => {
      expect(functionalDocs).toMatch(/but only when the report that sync just applied is itself COMPLETE/);
      expect(functionalDocs).toMatch(/The deletion is WITHHELD when the sync's own report is truncated/);
      // The unconditional wording, which said the sync's apply deletes the entry
      // full stop, must not come back.
      expect(functionalDocs).not.toMatch(/the \*\*sync's\*\* apply DELETES the source's entry\. A sync belongs to no sweep/);
      expect(functionalDocs).toMatch(/the cap \*\*pushes its own sync warning\*\*/);
      expect(functionalDocs).toMatch(/suppressed when the crawl was already truncated/);
    });
  });

  /**
   * The import half of the welcome view's two derived lines. Same history as
   * the provider half above, and the same remedy: the list used to be written
   * by hand in package.json with nothing checking it, so an importer could ship
   * and go unnamed on the one line a user with an empty tree actually reads.
   * Both assertions below read `SHIPPED_IMPORTER_NAMES` — add an importer there
   * and the line has to name it, whether or not anyone remembered.
   */
  describe("importer-inclusive welcome line", () => {
    const shippedImporters = [...SHIPPED_IMPORTER_NAMES];

    function importWelcomeLine(): string {
      const welcome = packageJson.contributes.viewsWelcome?.find((w) => w.view === "nexusCommandCenter")?.contents ?? "";
      return welcome.split("\n").find((line) => line.includes("command:nexus.config.import)")) ?? "";
    }

    it("names EVERY shipped importer on the Command Center welcome view's import line (\u2298 a hand-written list only verifies the importers someone remembered to add)", () => {
      const line = importWelcomeLine();
      expect(line).not.toBe("");
      for (const importer of shippedImporters) {
        expect(line).toContain(importer);
      }
    });

    it("signals that the list is open-ended rather than the complete set of formats Nexus will ever read", () => {
      expect(importWelcomeLine()).toContain("\u2026");
    });

    // The short description is intentionally concise; each importer remains
    // discoverable through the separately verified Marketplace keywords.
    it("carries EVERY shipped importer in the marketplace keywords (\u2298 a user searching the gallery for their old client's format finds nothing)", () => {
      const keywords = packageJson.keywords.map((keyword) => keyword.toLowerCase());
      for (const importer of shippedImporters) {
        // Substring, not equality: a keyword may carry the format plus a word
        // ("csv import"), which is still the name being searchable.
        expect(keywords.some((keyword) => keyword.includes(importer.toLowerCase())), importer).toBe(true);
      }
    });

    it("\u2298 names NOTHING that is not a shipped importer (kills a stale name surviving an importer's removal, which the include-everyone check cannot see)", () => {
      const named = (/\(([^)]*)\)/.exec(importWelcomeLine())?.[1] ?? "")
        .split(",")
        .map((part) => part.trim().replace(/\u2026$/, "").trim())
        .filter((part) => part.length > 0);
      expect(named.length).toBeGreaterThan(0);
      for (const name of named) {
        expect(shippedImporters).toContain(name);
      }
    });
  });

  // The ssh-config importer's palette surface. All four of its siblings carry a
  // commandPalette entry with `"when": "true"`; a command declared without one
  // is still invocable from code but invisible to a user typing "ssh config",
  // which for a migration shortcut is the whole point of it existing.
  it("contributes nexus.config.import.sshConfig as a palette-invocable Nexus command (\u2298 a missing commandPalette entry makes the shortcut unsearchable)", () => {
    const command = packageJson.contributes.commands.find((item) => item.command === "nexus.config.import.sshConfig");
    expect(command).toBeDefined();
    expect(command?.title).toBe("Import from SSH Config");
    expect(command?.category).toBe("Nexus");

    const paletteMenu = packageJson.contributes.menus.commandPalette ?? [];
    const paletteEntry = paletteMenu.find((item) => item.command === "nexus.config.import.sshConfig");
    expect(paletteEntry).toBeDefined();
    expect(paletteEntry?.when).toBe("true");
  });

  it("contributes nexus.config.import.inventory as a palette-invocable Nexus command", () => {
    const command = packageJson.contributes.commands.find((item) => item.command === "nexus.config.import.inventory");
    expect(command).toBeDefined();
    expect(command?.title).toBe("Import Servers from List (CSV/Text)");
    expect(command?.category).toBe("Nexus");

    const paletteMenu = packageJson.contributes.menus.commandPalette ?? [];
    const paletteEntry = paletteMenu.find((item) => item.command === "nexus.config.import.inventory");
    expect(paletteEntry?.when).not.toBe("false");
  });

  // The Settings-tree link is a broken button unless the command it points at
  // is BOTH declared here and registered; this covers the declaration half
  // (registration is covered by inventoryCommands.test.ts's hub tests, and the
  // web-extension stub by webExtensionCommands.test.ts).
  it("contributes nexus.inventory.manage as a palette-invocable Nexus command", () => {
    const command = packageJson.contributes.commands.find((item) => item.command === "nexus.inventory.manage");
    expect(command).toBeDefined();
    expect(command?.title).toBe("Manage Inventory Sources");
    expect(command?.category).toBe("Nexus");

    const paletteMenu = packageJson.contributes.menus.commandPalette ?? [];
    const paletteEntry = paletteMenu.find((item) => item.command === "nexus.inventory.manage");
    expect(paletteEntry).toBeDefined();
    expect(paletteEntry?.when).toBe("true");
  });

  describe("Edit as Root (nexus.files.editAsRoot)", () => {
    it("contributes the command with a Nexus category and shield icon", () => {
      const cmd = packageJson.contributes.commands.find((c) => c.command === "nexus.files.editAsRoot");
      expect(cmd).toBeDefined();
      expect(cmd?.title).toMatch(/edit as root/i);
      expect(cmd?.category).toBe("Nexus");
      expect((cmd as unknown as { icon?: string })?.icon).toBe("$(shield)");
    });

    it("binds a view/item/context entry scoped to file (not directory) items", () => {
      const menuItems = packageJson.contributes.menus["view/item/context"] ?? [];
      const entry = menuItems.find((m) => m.command === "nexus.files.editAsRoot");
      expect(entry).toBeDefined();
      expect(entry?.when).toBe("view == nexusFileExplorer && viewItem == nexus.fileExplorer.file");
    });

    it("enables the command from the command palette only when a nexterm:// file is the active editor (P6a)", () => {
      const paletteItems = packageJson.contributes.menus.commandPalette ?? [];
      const entry = paletteItems.find((m) => m.command === "nexus.files.editAsRoot");
      expect(entry).toBeDefined();
      expect(entry?.when).toBe("resourceScheme == nexterm");
    });

    it("contributes the two nexus.sftp.sudo.* settings with distinct order values", () => {
      const props = packageJson.contributes.configuration?.properties ?? {};
      expect(props["nexus.sftp.sudo.enabled"]).toMatchObject({ type: "boolean", default: true });
      expect(props["nexus.sftp.sudo.rememberPasswordForSession"]).toMatchObject({ type: "boolean", default: false });
      const enabledOrder = props["nexus.sftp.sudo.enabled"].order;
      const rememberOrder = props["nexus.sftp.sudo.rememberPasswordForSession"].order;
      expect(enabledOrder).not.toBe(rememberOrder);
    });

    it("does not overstate what rememberPasswordForSession does, and stays in sync with the Settings UI copy (P7)", async () => {
      const props = packageJson.contributes.configuration?.properties ?? {};
      const description: string = props["nexus.sftp.sudo.rememberPasswordForSession"].description;

      // Not "for the duration of the session" — it's cleared earlier, on disconnect
      // or window close.
      expect(description).toMatch(/disconnects or the window closes/i);
      // Turning it off does not mean "prompted every time" — sudo's own credential
      // timestamp can still skip the prompt.
      expect(description).toMatch(/does not guarantee a prompt/i);

      const { SETTINGS_META } = await import("../../src/ui/settingsMetadata");
      const meta = SETTINGS_META.find((m) => m.section === "nexus.sftp" && m.key === "sudo.rememberPasswordForSession");
      expect(meta?.description).toBe(description);
    });
  });

  describe("Directory Sync (Follow Terminal Directory, issue #35 Phase 1)", () => {
    const followCommands = [
      "nexus.files.followTerminal",
      "nexus.files.unfollowTerminal",
      "nexus.files.resumeFollowTerminal",
      "nexus.files.syncFromTerminal"
    ];

    it("contributes all four commands with the expected titles and icons", () => {
      const byId = (id: string) => packageJson.contributes.commands.find((c) => c.command === id);
      expect(byId("nexus.files.followTerminal")).toMatchObject({ title: "Follow Terminal Directory", icon: "$(link)" });
      expect(byId("nexus.files.unfollowTerminal")).toMatchObject({
        title: "Stop Following Terminal Directory",
        icon: "$(circle-slash)"
      });
      expect(byId("nexus.files.resumeFollowTerminal")).toMatchObject({
        title: "Resume Following Terminal Directory",
        icon: "$(pinned)"
      });
      expect(byId("nexus.files.syncFromTerminal")).toMatchObject({
        title: "Go to Terminal Directory",
        icon: "$(arrow-circle-down)"
      });
    });

    it("gates nexus.files.syncFromTerminal's enablement on a connected Nexus terminal", () => {
      const cmd = packageJson.contributes.commands.find((c) => c.command === "nexus.files.syncFromTerminal");
      expect(cmd?.enablement).toBe("nexus.isNexusTerminalConnected");
    });

    it("puts exactly the three toggle commands inline at navigation@1 in the File Explorer title bar, with mutually exclusive when-clauses", () => {
      const titleMenuItems = packageJson.contributes.menus["view/title"] ?? [];
      const fileExplorerNav1 = titleMenuItems.filter(
        (item) => item.when?.startsWith("view == nexusFileExplorer") && item.group === "navigation@1"
      );
      const byCmd = (id: string) => fileExplorerNav1.find((i) => i.command === id);
      expect(fileExplorerNav1.map((i) => i.command).sort()).toEqual([
        "nexus.files.followTerminal",
        "nexus.files.resumeFollowTerminal",
        "nexus.files.unfollowTerminal"
      ]);
      expect(byCmd("nexus.files.followTerminal")?.when).toBe("view == nexusFileExplorer && !nexus.files.followingTerminal");
      expect(byCmd("nexus.files.unfollowTerminal")?.when).toBe(
        "view == nexusFileExplorer && nexus.files.followingTerminal && !nexus.files.followPaused"
      );
      expect(byCmd("nexus.files.resumeFollowTerminal")?.when).toBe("view == nexusFileExplorer && nexus.files.followPaused");
    });

    it("demotes createFile, createDir, and disconnect out of navigation, leaving 6 inline navigation slots", () => {
      const titleMenuItems = packageJson.contributes.menus["view/title"] ?? [];
      const fileExplorerNav = titleMenuItems.filter(
        (item) => item.when?.startsWith("view == nexusFileExplorer") && item.group?.startsWith("navigation")
      );
      const navCommands = fileExplorerNav.map((item) => item.command);
      expect(navCommands).not.toContain("nexus.files.createFile");
      expect(navCommands).not.toContain("nexus.files.createDir");
      expect(navCommands).not.toContain("nexus.files.disconnect");
      expect(new Set(fileExplorerNav.map((item) => item.group)).size).toBe(6);

      const secondary = titleMenuItems.filter(
        (item) => item.when === "view == nexusFileExplorer" && !item.group?.startsWith("navigation")
      );
      expect(secondary.map((item) => item.command).sort()).toEqual([
        "nexus.files.createDir",
        "nexus.files.createFile",
        "nexus.files.disconnect",
        "nexus.files.syncFromTerminal"
      ]);
    });

    it("places Go to Terminal Directory in its own secondary title group (1_sync@1)", () => {
      const titleMenuItems = packageJson.contributes.menus["view/title"] ?? [];
      const entry = titleMenuItems.find(
        (item) => item.command === "nexus.files.syncFromTerminal" && item.when === "view == nexusFileExplorer"
      );
      expect(entry?.group).toBe("1_sync@1");
    });

    it("adds the four sync entries to the '.' row context menu, gated on the currentDir contextValue", () => {
      const menuItems = packageJson.contributes.menus["view/item/context"] ?? [];
      const currentDirItems = menuItems.filter((item) => item.when?.includes("nexus.fileExplorer.currentDir"));
      expect(currentDirItems.map((item) => item.command).sort()).toEqual(followCommands.slice().sort());

      const byCmd = (id: string) => currentDirItems.find((item) => item.command === id);
      expect(byCmd("nexus.files.syncFromTerminal")?.when).toBe(
        "view == nexusFileExplorer && viewItem == nexus.fileExplorer.currentDir"
      );
      expect(byCmd("nexus.files.followTerminal")?.when).toBe(
        "view == nexusFileExplorer && viewItem == nexus.fileExplorer.currentDir && !nexus.files.followingTerminal"
      );
      expect(byCmd("nexus.files.unfollowTerminal")?.when).toBe(
        "view == nexusFileExplorer && viewItem == nexus.fileExplorer.currentDir && nexus.files.followingTerminal && !nexus.files.followPaused"
      );
      expect(byCmd("nexus.files.resumeFollowTerminal")?.when).toBe(
        "view == nexusFileExplorer && viewItem == nexus.fileExplorer.currentDir && nexus.files.followPaused"
      );
    });

    it("adds nexus.files.syncFromTerminal as nexus@4 to both terminal/title/context and editor/title/context", () => {
      const terminalTitleMenu = packageJson.contributes.menus["terminal/title/context"] ?? [];
      const editorTitleMenu = packageJson.contributes.menus["editor/title/context"] ?? [];

      const terminalEntry = terminalTitleMenu.find((item) => item.command === "nexus.files.syncFromTerminal");
      expect(terminalEntry?.group).toBe("nexus@4");
      expect(terminalEntry?.when).toBeUndefined();

      const editorEntry = editorTitleMenu.find((item) => item.command === "nexus.files.syncFromTerminal");
      expect(editorEntry?.group).toBe("nexus@4");
      expect(editorEntry?.when).toBe("resourceScheme == 'vscode-terminal'");
    });

    it("contributes an explicit commandPalette when-clause per command, gating the three toggles on the same context keys", () => {
      const paletteMenu = packageJson.contributes.menus.commandPalette ?? [];
      const byCmd = (id: string) => paletteMenu.find((item) => item.command === id);

      for (const id of followCommands) {
        expect(byCmd(id)?.when).toBeDefined();
      }
      expect(byCmd("nexus.files.followTerminal")?.when).toBe("!nexus.files.followingTerminal");
      expect(byCmd("nexus.files.unfollowTerminal")?.when).toBe("nexus.files.followingTerminal && !nexus.files.followPaused");
      expect(byCmd("nexus.files.resumeFollowTerminal")?.when).toBe("nexus.files.followPaused");
    });
  });
});

describe("terminal output performance defaults", () => {
  const props = packageJson.contributes.configuration?.properties ?? {};

  describe("nexus.logging.terminalOutputTrace", () => {
    it("is contributed as a boolean that defaults to off", () => {
      expect(props["nexus.logging.terminalOutputTrace"]).toMatchObject({
        type: "boolean",
        default: false
      });
    });

    it("tells the user why it is off — the cost and the plaintext session data", () => {
      const description: string = props["nexus.logging.terminalOutputTrace"].markdownDescription;
      expect(description).toMatch(/troubleshooting only/i);
      expect(description).toMatch(/plaintext/i);
      expect(description).toMatch(/password/i);
    });

    it("is exposed in the Settings UI and documented", async () => {
      const { SETTINGS_META } = await import("../../src/ui/settingsMetadata");
      const meta = SETTINGS_META.find(
        (item) => item.section === "nexus.logging" && item.key === "terminalOutputTrace"
      );
      expect(meta).toBeDefined();
      expect(meta?.default).toBe(false);
      expect(userDoc("docs/settings.md")).toContain("nexus.logging.terminalOutputTrace");
      expect(functionalDocs).toContain("nexus.logging.terminalOutputTrace");
    });
  });

  describe("nexus.terminal.highlighting.rules defaults", () => {
    const defaultRules = (props["nexus.terminal.highlighting.rules"].default ?? []) as Array<{
      pattern: string;
      color: string;
      flags?: string;
      label?: string;
      description?: string;
      enabled?: boolean;
    }>;

    // Enabled-only view — mirrors what TerminalHighlighter.reload() actually
    // compiles (it skips rule.enabled === false before compiling). Using this
    // for the "still off by default" assertions means the test fails if
    // someone flips IPv6/UUID back to enabled by accident.
    function highlights(sample: string): boolean {
      return defaultRules
        .filter((rule) => rule.enabled !== false)
        .some((rule) => new RegExp(rule.pattern, rule.flags ?? "gi").test(sample));
    }

    // Includes disabled rules — used to prove the shipped-but-off patterns
    // still actually work, not merely that they're inert.
    function highlightsIncludingDisabled(sample: string): boolean {
      return defaultRules.some((rule) => new RegExp(rule.pattern, rule.flags ?? "gi").test(sample));
    }

    it("ships the IPv6 and UUID rules disabled by default — the two most expensive patterns", () => {
      // Located by label, not by a fragment of the regex: the IPv6 pattern was
      // rewritten in v2.8.187 to stop truncating compressed addresses, and a
      // structural finder silently returned undefined (making every assertion
      // below vacuous) rather than failing loudly.
      const ipv6Rule = defaultRules.find((rule) => rule.label === "IPv6 addresses");
      const uuidRule = defaultRules.find((rule) => rule.label === "UUIDs");
      expect(ipv6Rule).toBeDefined();
      expect(uuidRule).toBeDefined();
      expect(ipv6Rule?.enabled).toBe(false);
      expect(uuidRule?.enabled).toBe(false);

      // Enabled-only view (what actually compiles): both stay dark.
      expect(highlights("2001:0db8:85a3:0000:0000:8a2e:0370:7334")).toBe(false);
      expect(highlights("3f2504e0-4f89-11d3-9a0c-0305e82c3301")).toBe(false);

      // Including the disabled rules: both patterns still actually match —
      // guards against shipping a broken pattern behind the disabled flag.
      expect(highlightsIncludingDisabled("2001:0db8:85a3:0000:0000:8a2e:0370:7334")).toBe(true);
      expect(highlightsIncludingDisabled("3f2504e0-4f89-11d3-9a0c-0305e82c3301")).toBe(true);
    });

    describe("IPv6 pattern coverage (trailing compression, PR #72)", () => {
      const ipv6Rule = defaultRules.find((rule) => rule.label === "IPv6 addresses")!;

      it("is defined", () => {
        expect(ipv6Rule).toBeDefined();
      });

      it("matches addresses whose compression reaches the end (fe80::, 2001:db8::), plus ::1 and a full form", () => {
        // Fails against the old three-alternative pattern — every alternative
        // there requires a hex group after the final "::", so a trailing-
        // compressed address like "fe80::" or "2001:db8::" matched nothing.
        expect(highlightsIncludingDisabled("fe80::")).toBe(true);
        expect(highlightsIncludingDisabled("2001:db8::")).toBe(true);
        expect(highlightsIncludingDisabled("::1")).toBe(true);
        expect(highlightsIncludingDisabled("2001:0db8:85a3:0000:0000:8a2e:0370:7334")).toBe(true);
      });

      it("matches a mixed compressed+trailing address (2001:db8::1) in full, not truncated at the ::", () => {
        // The trailing-compression alternative is LAST in the alternation, so a
        // complete form like "2001:db8::1" must still be consumed whole by an
        // earlier alternative rather than stopping short at "2001:db8::".
        const re = new RegExp(ipv6Rule.pattern, ipv6Rule.flags ?? "g");
        const match = re.exec("2001:db8::1");
        expect(match).not.toBeNull();
        expect(match![0]).toBe("2001:db8::1");
      });

      it("matches multi-hextet compressed addresses whole (v2.8.187 truncation fix)", () => {
        // Both historical patterns allowed exactly ONE hextet after "::", so
        // this address highlighted as "fe80::b3ff". The full matrix lives in
        // highlightIpv6Default.test.ts; this row keeps the defaults suite
        // honest about the bug the pattern was rewritten for.
        const re = new RegExp(ipv6Rule.pattern, ipv6Rule.flags ?? "g");
        expect(re.exec("fe80::b3ff:fe1e:8329")?.[0]).toBe("fe80::b3ff:fe1e:8329");
      });

      it("does NOT match the bare all-zeros :: (a C++/Ruby scope operator in real terminal output) or std::map", () => {
        expect(highlightsIncludingDisabled("::")).toBe(false);
        expect(highlightsIncludingDisabled("std::map")).toBe(false);
      });

      it("stays dark in the enabled-only view for every positive IPv6 sample (rule ships disabled)", () => {
        for (const sample of ["fe80::", "2001:db8::", "::1", "2001:0db8:85a3:0000:0000:8a2e:0370:7334", "2001:db8::1"]) {
          expect(highlights(sample), sample).toBe(false);
        }
      });
    });

    it("keeps every other default rule, including IPv4 and MAC addresses", () => {
      expect(highlights("10.0.0.1")).toBe(true);
      expect(highlights("aa:bb:cc:dd:ee:ff")).toBe(true);
      expect(highlights("ERROR")).toBe(true);
      expect(highlights("https://example.com")).toBe(true);
    });

    it("gives every default rule a non-empty label and description within the length caps", () => {
      expect(defaultRules.length).toBeGreaterThan(0);
      for (const rule of defaultRules) {
        expect(rule.label, `label for pattern ${rule.pattern}`).toBeTruthy();
        expect(rule.label!.length).toBeGreaterThan(0);
        expect(rule.label!.length).toBeLessThanOrEqual(100);
        expect(rule.description, `description for pattern ${rule.pattern}`).toBeTruthy();
        expect(rule.description!.length).toBeGreaterThan(0);
        expect(rule.description!.length).toBeLessThanOrEqual(500);
      }
    });

    it("tells the user the IPv6 and UUID rules ship disabled, without instructing users to paste the regex", () => {
      const description: string = props["nexus.terminal.highlighting.rules"].markdownDescription;
      expect(description).toMatch(/IPv6/);
      expect(description).toMatch(/UUID/);
      expect(description).toMatch(/disabled/i);
      // The old copy told users to paste this literal UUID pattern into a new
      // rule; that instruction (and the pattern literal) should be gone now
      // that the rule ships in place, just switched off.
      expect(description).not.toContain("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}");
    });

    // Settings JSON flags a bad colour with the same grammar the validator,
    // highlighter and editor use (#356) — one source, so a schema that drifted
    // would squiggle values the extension accepts, or pass ones it drops.
    it("constrains every rule colour schema with the shared highlight colour grammar", async () => {
      const { HIGHLIGHT_COLOR_SOURCE, HIGHLIGHT_COLOR_FORMAT_HINT } = await import("../../src/utils/highlightColor");
      const colorSchemas = [
        props["nexus.terminal.highlighting.rules"].items.properties.color,
        props["nexus.terminal.highlighting.profiles"].items.properties.rules.items.properties.color
      ];
      for (const schema of colorSchemas) {
        expect(schema.pattern).toBe(HIGHLIGHT_COLOR_SOURCE);
        expect(schema.patternErrorMessage).toBe(HIGHLIGHT_COLOR_FORMAT_HINT);
        expect(schema.description).toContain("38;5;N");
        expect(schema.description).toContain("38;2;R;G;B");
        expect(schema.description).not.toMatch(/raw SGR code|SGR foreground code/);
      }
      for (const rule of defaultRules) {
        expect(new RegExp(HIGHLIGHT_COLOR_SOURCE).test(rule.color)).toBe(true);
      }
      const legacyDescription: string = props["nexus.terminal.highlighting.rules"].markdownDescription;
      expect(legacyDescription).toContain("`38;5;N`");
      expect(legacyDescription).toContain("`38;2;R;G;B`");
      expect(legacyDescription).not.toContain("named or SGR code");
    });

    it("passes every default rule through validateAndSanitizeHighlightRulesWithError", async () => {
      const { validateAndSanitizeHighlightRulesWithError } = await import("../../src/utils/highlightRuleValidation");
      const result = validateAndSanitizeHighlightRulesWithError(defaultRules);
      expect(result.ok).toBe(true);
    });
  });
});

/**
 * LOCAL SERVERS vs NETWORK SERVERS IN THE COMMAND PALETTE.
 *
 * Two unrelated subsystems ship a start/stop/restart/inspect-logs quartet. The
 * palette renders "<category>: <title>", so "Nexus: Start Server" and "Nexus:
 * Start Service" sat next to each other with nothing to tell them apart — one
 * letter, and no hint that one spawns a local child process while the other
 * drives an embedded TFTP/DHCP daemon.
 *
 * Padding each *title* with "Local Server" fixed those four and left the other
 * seven verbs worse off: `edit` / `remove` / `rename` / `duplicate` rendered as
 * bare "Nexus: Edit", "Nexus: Remove"… with nothing naming the subsystem at
 * all. The disambiguation belongs in the CATEGORY, which is the half VS Code
 * renders in front of every one of them — and which context menus drop, so the
 * right-click entries go back to reading as short verbs.
 *
 * What is asserted below is therefore the string a user actually sees in the
 * palette, for EVERY local-server verb, not just the original four.
 *
 * Command IDs are deliberately untouched: they are the stable contract behind
 * any user keybinding.
 */
describe("Local Servers command titles are unambiguous in the Command Palette", () => {
  const LOCAL_SERVER_CATEGORY = "Nexus Local Servers";

  const commandOf = (command: string) =>
    packageJson.contributes.commands.find((c) => c.command === command);

  /** However VS Code renders a palette row: "<category>: <title>", or the bare title. */
  const paletteLabel = (command: string): string => {
    const contributed = commandOf(command);
    if (!contributed) return "";
    return contributed.category ? `${contributed.category}: ${contributed.title}` : contributed.title;
  };

  /**
   * `add` is deliberately excluded: it names its own subsystem in full ("Add
   * Local Server Profile") and belongs to the cross-subsystem "Add … Profile"
   * family that shares the plain "Nexus" category with nexus.server.add /
   * nexus.serial.add / nexus.localShell.add.
   */
  const verbCommands = packageJson.contributes.commands
    .map((c) => c.command)
    .filter((id) => id.startsWith("nexus.localServer.") && id !== "nexus.localServer.add");

  it("has verb commands to check", () => {
    expect(verbCommands.length).toBeGreaterThanOrEqual(9);
  });

  it.each(["start", "stop", "restart", "inspectLogs", "edit", "remove", "rename", "duplicate", "copyInfo"])(
    "contributes nexus.localServer.%s, so no verb silently escapes this check",
    (verb) => {
      expect(verbCommands).toContain(`nexus.localServer.${verb}`);
    }
  );

  it.each(verbCommands)("%s is filed under the Local Servers palette category", (command) => {
    expect(commandOf(command)?.category).toBe(LOCAL_SERVER_CATEGORY);
  });

  it.each(verbCommands)("%s renders a palette row that names the subsystem", (command) => {
    expect(paletteLabel(command)).toMatch(/^Nexus Local Servers: \S/);
  });

  /**
   * The category carries the disambiguation now, so the title itself must go
   * back to the terse verb the tunnel menu already uses — a context menu drops
   * the category and shows only this.
   */
  it.each([
    ["nexus.localServer.start", "Start"],
    ["nexus.localServer.stop", "Stop"],
    ["nexus.localServer.restart", "Restart"],
    ["nexus.localServer.inspectLogs", "Inspect Logs"]
  ])("%s reads as a short verb in the context menu", (command, title) => {
    expect(commandOf(command)?.title).toBe(title);
  });

  it("collides with no other command's palette row", () => {
    const everyLabel = packageJson.contributes.commands.map((c) => paletteLabel(c.command));
    for (const command of verbCommands) {
      const label = paletteLabel(command);
      expect(everyLabel.filter((other) => other === label), `"${label}" is rendered by more than one command`)
        .toHaveLength(1);
    }
  });

  /**
   * The original complaint, restated against the rendered row: a Local Servers
   * entry must not be reachable from its Network Servers counterpart by
   * swapping the trailing noun ("Server" ⇄ "Service"), which is all that
   * separated "Nexus: Start Server" from "Nexus: Start Service".
   */
  it.each(["start", "stop", "restart", "inspectLogs"])(
    "nexus.localServer.%s is not confusable with its Network Servers counterpart",
    (verb) => {
      const local = paletteLabel(`nexus.localServer.${verb}`);
      const network = paletteLabel(`nexus.networkServer.${verb}`);
      expect(network).not.toBe("");
      expect(local).not.toBe(network);
      expect(local.replace(/Service/g, "Server")).not.toBe(network.replace(/Service/g, "Server"));
    }
  );

  it("leaves the command IDs alone so existing keybindings keep working", () => {
    for (const verb of ["start", "stop", "restart", "inspectLogs"]) {
      expect(packageJson.contributes.commands.some((c) => c.command === `nexus.localServer.${verb}`)).toBe(true);
    }
  });

  /**
   * The Local Servers guide walks a first-time user to a menu item by name.
   * Rejecting ONE known-stale string ("Start Server") would only know the label
   * already retired; this reads the CONTRIBUTED title and holds the guide to
   * it, so the next retitle fails here rather than sending a reader looking for
   * a menu entry that does not exist.
   */
  it("names the CURRENT contributed title where the Local Servers guide tells the user what to right-click", () => {
    const title = commandOf("nexus.localServer.start")?.title ?? "";
    expect(title).not.toBe("");
    const guide = userDoc("docs/local-servers.md");
    const instructions = [...guide.matchAll(/Right-click the profile and choose \*\*([^*]+)\*\*/g)].map((m) => m[1]);
    expect(instructions).toContain(title);
  });
});

/**
 * The environment-variable field distinguishes `KEY=value`, `KEY=` (empty
 * string) and `KEY=null` (unset). Only the form's own hint said so; the user
 * docs documented the plain form alone, so the only place the contract was
 * written down was a hint a user sees after they have already guessed. The
 * walkthrough now lives in the Local Servers guide's "Add a Local Server".
 */
describe("Local Servers environment-variable contract is documented", () => {
  it("documents the unset and empty-string forms in the Local Servers guide's walkthrough, not just KEY=value", () => {
    const guide = userDoc("docs/local-servers.md");
    const start = guide.indexOf("## Add a Local Server");
    expect(start).toBeGreaterThanOrEqual(0);
    const section = guide.slice(start);
    const end = section.indexOf("\n## ", 1);
    const step = end === -1 ? section : section.slice(0, end);
    expect(step).toContain("`KEY=value`");
    expect(step).toContain("`KEY=`");
    expect(step).toContain("`KEY=null`");
    expect(step).toMatch(/empty string/i);
    expect(step).toMatch(/unsets? it/i);
  });
});

/**
 * #153 — setting descriptions that named fewer terminals than the setting
 * governs. Each list below is what the connect paths actually wire, read from
 * the code, not from the old text:
 * - transcripts: `createSessionTranscript` is passed by the SSH and telnet
 *   paths (serverCommands.ts) and both serial paths (serialCommands.ts); Local
 *   Shell and Local Server write none;
 * - highlighting: `ctx.highlighter` reaches SshPty, TelnetPty, both serial PTYs
 *   and LocalShellPty, which Local Server terminals run in (localServerManager.ts);
 * - open location: every one of those connect paths reads
 *   `nexus.terminal.openLocation`;
 * - the default wait timeout: `poll` falls back to it too, raised to at least
 *   its `every` (scriptRuntimeManager.ts `doPoll`).
 * The Settings panel carries its own copy of two of these (settingsMetadata.ts),
 * so both copies are checked. ⊘ Restoring any of the old narrower lists fails
 * the absence pins below.
 */
describe("#153 — setting descriptions name everything the setting governs", () => {
  const props = packageJson.contributes.configuration?.properties ?? {};
  const describedAs = (key: string): string => String(props[key]?.markdownDescription ?? props[key]?.description ?? "");

  it("session transcripts: telnet is logged too", () => {
    const description = describedAs("nexus.logging.sessionTranscripts");
    expect(description).toMatch(/\bSSH\b/);
    expect(description).toMatch(/\btelnet\b/i);
    expect(description).toMatch(/\bserial\b/i);
    expect(description).not.toContain("SSH and serial connections");
  });

  it("highlighting: telnet and Local Server output are highlighted too, in both the switch and the rules", () => {
    for (const key of ["nexus.terminal.highlighting.enabled", "nexus.terminal.highlighting.rules"]) {
      const description = describedAs(key);
      expect(description, key).toMatch(/\btelnet\b/i);
      expect(description, key).toContain("Local Shell");
      expect(description, key).toContain("Local Server");
      expect(description, key).not.toContain("SSH, serial, and Local Shell terminal output");
    }
  });

  it("open location: applies to every Nexus session terminal, not just SSH and serial", () => {
    const description = describedAs("nexus.terminal.openLocation");
    expect(description).toMatch(/\btelnet\b/i);
    expect(description).toContain("Local Shell");
    expect(description).toContain("Local Server");
    expect(description).not.toContain("Where to open SSH and serial terminals");
    // Session terminals only: the BMC SOL and local macro terminals are plain
    // `createTerminal` calls that never read the setting, so "every Nexus
    // terminal" would over-claim.
    expect(description).not.toMatch(/every Nexus terminal/i);
  });

  it("default wait timeout: poll uses it as well, never below its interval", () => {
    const description = describedAs("nexus.scripts.defaultTimeoutSeconds");
    expect(description).toContain("`poll`");
    expect(description).toMatch(/`every`/);
    expect(description).not.toContain("`waitFor` / `expect` / `waitAny` when");
    const settingsRow = userDoc("docs/settings.md")
      .split("\n")
      .find((line) => line.startsWith("| `nexus.scripts.defaultTimeoutSeconds`"));
    expect(settingsRow).toBeDefined();
    expect(settingsRow).toContain("`poll`");
  });

  // Same omission in prose: telnet sessions get the unread marker too — the
  // telnet connect path calls `markSessionActivity` and TelnetPty's
  // `setActivityIndicator` exactly as the SSH path does.
  it("unread activity: the guides and the README count telnet sessions in", () => {
    for (const [name, section] of [
      ["README.md", "**Unread activity**"],
      ["docs/connectivity-hub.md", "## Unread Activity"],
      ["docs/terminal.md", "## Unread Activity"]
    ] as const) {
      const lines = userDoc(name).split("\n");
      const at = lines.findIndex((line) => line.includes(section));
      expect(at, name).toBeGreaterThanOrEqual(0);
      // A heading's claim is the first paragraph under it; a README bullet is
      // its own line.
      const claim = lines[at].startsWith("#") ? lines.slice(at + 1).find((line) => line.trim() !== "") : lines[at];
      expect(claim, name).toMatch(/\btelnet\b/i);
    }
    for (const [name, text] of userDocs) {
      expect(text, name).not.toContain("Active SSH and serial sessions highlight unread");
      expect(text, name).not.toContain("SSH and serial sessions with output you haven't seen");
    }
  });

  it("the Settings panel's own copies say the same", async () => {
    const { SETTINGS_META } = await import("../../src/ui/settingsMetadata");
    const meta = (section: string, key: string): string =>
      SETTINGS_META.find((item) => item.section === section && item.key === key)?.description ?? "";

    const transcripts = meta("nexus.logging", "sessionTranscripts");
    expect(transcripts).toMatch(/\btelnet\b/i);
    expect(transcripts).not.toContain("SSH and serial connections");

    const timeout = meta("nexus.scripts", "defaultTimeoutSeconds");
    expect(timeout).toMatch(/\bpoll\b/);
    expect(timeout).toMatch(/\bevery\b/);
    expect(timeout).not.toContain("waitFor / expect / waitAny when");
  });
});

describe("session transcript timestamps", () => {
  it("offers Preserve and LF transcript endings in both settings surfaces", async () => {
    expect(packageJson.contributes.configuration?.properties?.["nexus.logging.sessionTranscriptLineEndings"])
      .toMatchObject({ type: "string", default: "preserve", enum: ["preserve", "lf"] });
    const { SETTINGS_META } = await import("../../src/ui/settingsMetadata");
    const meta = SETTINGS_META.find((item) => item.section === "nexus.logging" && item.key === "sessionTranscriptLineEndings");
    expect(meta).toMatchObject({ type: "enum", default: "preserve" });
    expect(meta?.enumOptions?.map((option) => option.value)).toEqual(["preserve", "lf"]);
  });
  it("contributes a path template disabled by default in both settings surfaces", async () => {
    expect(packageJson.contributes.configuration?.properties?.["nexus.logging.sessionLogPathTemplate"])
      .toMatchObject({ type: "string", default: "" });
    const { SETTINGS_META } = await import("../../src/ui/settingsMetadata");
    expect(SETTINGS_META.find((meta) => meta.section === "nexus.logging" && meta.key === "sessionLogPathTemplate"))
      .toMatchObject({ type: "string", default: "" });
  });
  it("offers local timestamps by default with UTC and Off in both settings surfaces", async () => {
    const setting = packageJson.contributes.configuration?.properties?.["nexus.logging.sessionTranscriptTimestamps"];
    expect(setting).toMatchObject({ type: "string", default: "local", enum: ["local", "utc", "off"] });
    const { SETTINGS_META } = await import("../../src/ui/settingsMetadata");
    const meta = SETTINGS_META.find((item) => item.section === "nexus.logging" && item.key === "sessionTranscriptTimestamps");
    expect(meta).toMatchObject({ type: "enum", default: "local" });
    expect(meta?.enumOptions?.map((option) => option.value)).toEqual(["local", "utc", "off"]);
    expect(meta?.badge).toBeUndefined();
  });
});

/**
 * SSH AGENT — the agent every SSH Agent login uses is chosen per machine.
 * `scope: "machine"` is the security property, not a nicety: VS Code ignores a
 * machine-scoped setting in workspace and folder settings, so a repository the
 * user opens can never point their key signing at an agent of its choosing.
 */
describe("SSH agent settings (nexus.ssh.agent, nexus.ssh.agentPath)", () => {
  const props = packageJson.contributes.configuration?.properties ?? {};

  it("contributes nexus.ssh.agent as a machine-scoped enum defaulting to auto (⊘ a window-scoped setting lets a workspace redirect key signing)", () => {
    const agent = props["nexus.ssh.agent"];
    expect(agent).toMatchObject({ type: "string", default: "auto", scope: "machine" });
    expect(agent.enum).toEqual(["auto", "pageant", "openssh", "custom"]);
    expect(agent.enumDescriptions).toHaveLength(4);
    expect(agent.markdownDescription).toMatch(/workspace cannot set it/i);
  });

  it("contributes nexus.ssh.agentPath as a machine-scoped string defaulting to empty, pointing at the mode that uses it", () => {
    const agentPath = props["nexus.ssh.agentPath"];
    expect(agentPath).toMatchObject({ type: "string", default: "", scope: "machine" });
    expect(agentPath.markdownDescription).toContain("#nexus.ssh.agent#");
    expect(agentPath.markdownDescription).toContain("pageant --symlink");
  });

  it("orders both among the other nexus.ssh settings, the path right after the mode", () => {
    const sshOrders = Object.entries(props)
      .filter(([key]) => key.startsWith("nexus.ssh.") && !key.startsWith("nexus.ssh.agent"))
      .map(([, value]) => value.order as number);
    const agentOrder = props["nexus.ssh.agent"].order as number;
    expect(agentOrder).toBeGreaterThan(Math.min(...sshOrders));
    expect(agentOrder).toBeLessThan(Math.max(...sshOrders));
    expect(props["nexus.ssh.agentPath"].order).toBeGreaterThan(agentOrder);
    expect(Object.values(props).filter((value) => value.order === agentOrder)).toHaveLength(1);
  });

  it("mirrors both into the Settings panel: the same modes, auto recommended, the path shown only for custom, and no reload badge (each connect reads them)", async () => {
    const { SETTINGS_META } = await import("../../src/ui/settingsMetadata");
    const agent = SETTINGS_META.find((item) => item.section === "nexus.ssh" && item.key === "agent");
    const agentPath = SETTINGS_META.find((item) => item.section === "nexus.ssh" && item.key === "agentPath");
    expect(agent).toMatchObject({ type: "enum", category: "ssh", subgroup: "SSH Agent", default: "auto" });
    expect(agent?.enumOptions?.map((option) => option.value)).toEqual(props["nexus.ssh.agent"].enum);
    expect(agent?.enumOptions?.filter((option) => option.recommended).map((option) => option.value)).toEqual(["auto"]);
    expect(agentPath).toMatchObject({
      type: "string",
      category: "ssh",
      subgroup: "SSH Agent",
      default: "",
      visibleWhen: { setting: "nexus.ssh.agent", value: "custom" }
    });
    expect(agent?.badge).toBeUndefined();
    expect(agentPath?.badge).toBeUndefined();
  });

  it("documents both settings, and the guide section the settings table links to exists", () => {
    const settingsDoc = userDoc("docs/settings.md");
    expect(settingsDoc).toContain("| `nexus.ssh.agent` | `auto` |");
    expect(settingsDoc).toContain("| `nexus.ssh.agentPath` | `\"\"` |");
    expect(settingsDoc).toContain("(ssh-and-telnet.md#ssh-agents-pageant-and-openssh)");
    // GitHub's slug for this heading is the anchor above.
    expect(userDoc("docs/ssh-and-telnet.md")).toContain("\n### SSH agents: Pageant and OpenSSH\n");
    expect(functionalDocs).toContain("| `nexus.ssh.agent` | enum | `auto` |");
    expect(functionalDocs).toContain("| `nexus.ssh.agentPath` | string |");
  });

  /**
   * Found on Windows: Pageant quit, yet Connect still succeeded — the shared
   * connection multiplexing keeps open after the last terminal closes was
   * still logged in, so no new login (and no agent lookup) happened. Correct,
   * but "takes effect at the next connection" promised otherwise.
   */
  it("says an agent change applies at the next login, not to a shared connection already open (⊘ 'at the next connection', which an open multiplexed connection contradicts)", async () => {
    const { SETTINGS_META } = await import("../../src/ui/settingsMetadata");
    const panel = SETTINGS_META.find((item) => item.section === "nexus.ssh" && item.key === "agent")?.description ?? "";
    const setting: string = props["nexus.ssh.agent"].markdownDescription;
    const guide = userDoc("docs/ssh-and-telnet.md");
    for (const [where, text] of [["package.json", setting], ["settings panel", panel], ["SSH guide", guide]] as const) {
      expect(text, where).not.toMatch(/(takes effect|applies) at the next connection/i);
      expect(text, where).toMatch(/at the next login/);
    }
    expect(setting).toContain("keeps the login it has");
    expect(panel).toContain("an open shared connection keeps its login");
    expect(guide).toContain("`nexus.ssh.multiplexing.idleTimeout`");
    expect(guide).toContain("**Reload Window**");
  });

  it("no longer documents agent auth as a bare SSH_AUTH_SOCK pass-through (⊘ the claim that hid Windows having no agent at all)", () => {
    expect(functionalDocs).not.toContain("delegates to the system SSH agent via `SSH_AUTH_SOCK`");
    expect(functionalDocs).toContain("`buildConnectConfig` no longer reads `SSH_AUTH_SOCK`");
  });
});


describe("serial send box contributions", () => {
  describe("macro shortcuts from a focused send box", () => {
    const SEND_BOX_FOCUS = "nexus.serialSendBoxFocused && !terminalFocus && !sideBarFocus && !panelFocus && !auxiliaryBarFocus && " +
      "!inQuickOpen && activeWebviewPanelId == 'nexus.serialSend'";
    const keybindings = packageJson.contributes.keybindings ?? [];
    const macroEntries = keybindings.filter((item) => item.command === "nexus.macro.run" || item.command === "nexus.macro.runBinding");
    const terminalEntries = macroEntries.filter((item) => item.when?.startsWith("terminalFocus"));
    const twins = macroEntries.filter((item) => item.args?.source === "serialSendBox");
    const gate = (item: { when?: string }, prefix: string) => (item.when ?? "").slice(prefix.length);

    it("gives every terminal-focused macro keybinding a send-box twin with the same key and per-combo gate", () => {
      expect(terminalEntries).toHaveLength(109);
      expect(twins).toHaveLength(109);
      expect(macroEntries).toHaveLength(218);
      for (const entry of terminalEntries) {
        // The terminal entries themselves are untouched: same clause, no source.
        expect(entry.args?.source).toBeUndefined();
        expect(entry.when).toBe(entry.command === "nexus.macro.run" ? "terminalFocus" : `terminalFocus && ${String(entry.when).split(" && ")[1]}`);
        if (entry.command === "nexus.macro.runBinding") expect(gate(entry, "terminalFocus")).toMatch(/^ && nexus\.macro\.(alt|altShift|ctrlShift)\.[a-z0-9]$/);
        const twin = twins.filter((item) => item.command === entry.command && item.key === entry.key && item.args?.binding === entry.args?.binding);
        expect(twin, `${entry.command} ${entry.key}`).toHaveLength(1);
        expect(twin[0].when).toBe(`${SEND_BOX_FOCUS}${gate(entry, "terminalFocus")}`);
        expect(twin[0].mac).toBe(entry.mac);
        expect(Object.keys(twin[0].args ?? {}).sort()).toEqual([...Object.keys(entry.args ?? {}), "source"].sort());
      }
      // A twin never matches while focus is in a terminal, the sidebar, panel, auxiliary bar or quick input:
      // the focus key clears only after the page's blur report arrives, those keys are synchronous.
      const clauses = (when = "") => when.split(" && ");
      for (const twin of twins) {
        for (const key of ["terminalFocus", "sideBarFocus", "panelFocus", "auxiliaryBarFocus", "inQuickOpen"]) {
          expect(clauses(twin.when), key).toContain(`!${key}`);
          expect(clauses(twin.when), key).not.toContain(key);
        }
        // Tied to the identifiers the panel actually uses, not to a copy of them.
        expect(clauses(twin.when)[0]).toBe(SERIAL_SEND_FOCUS_CONTEXT);
        expect(clauses(twin.when)).toContain(`activeWebviewPanelId == '${SERIAL_SEND_VIEW_TYPE}'`);
      }
    });

    it("keeps the per-binding twin after the picker twin, as in the terminal, so a macro on Alt+S still wins", () => {
      const index = (command: string, source?: string) => keybindings.findIndex((item) => item.command === command && item.key === "alt+s" && item.args?.source === source);
      expect(index("nexus.macro.run", "serialSendBox")).toBeGreaterThan(index("nexus.macro.run"));
      expect(index("nexus.macro.runBinding", "serialSendBox")).toBeGreaterThan(index("nexus.macro.run", "serialSendBox"));
      expect(index("nexus.macro.runBinding")).toBeGreaterThan(index("nexus.macro.run"));
    });

    it("matches scripts/generateKeybindings.mjs exactly", () => {
      const generated = JSON.parse(execFileSync(process.execPath, [path.join(repoRoot, "scripts", "generateKeybindings.mjs")], { encoding: "utf8" }));
      expect(keybindings.filter((item) => item.command === "nexus.macro.runBinding")).toEqual(generated);
    });

    it("documents where send-box macros go and drops the blanket 'continue to work' claim", () => {
      const prose = [...userDocs.map(([, text]) => text), functionalDocs].join("\n");
      expect(prose).not.toContain("Nexus macros and scripts continue to work");
      const serial = userDoc("docs/serial.md");
      expect(serial).toContain("send to that send box's own session even when another terminal is active");
      expect(serial).toContain("**The Macros view and Nexus: Run Macro** send to the active terminal");
      expect(serial).toContain("**Auto-trigger macros** keep responding");
      expect(serial).toContain("A script's input lock blocks the send box and every manual macro, including shortcuts.");
      expect(serial).toContain("**Keep text after sending**");
      expect(serial).toContain("Choose LF or CRLF only when the device expects it.");
      expect(userDoc("docs/macros.md")).toContain("[Serial Send Box](serial.md#dedicated-send-box) has keyboard focus");
    });

    it("states the Option-character suppression only as far as it goes (US-layout key positions)", () => {
      const changelog = readDoc("CHANGELOG.md");
      const prose = [...userDocs.map(([, text]) => text), functionalDocs, changelog].join("\n");
      expect(prose).not.toContain("The shortcut keys do not type a character into the draft.");
      expect(prose).not.toContain("no longer type a stray character into the draft");
      expect(userDoc("docs/serial.md")).toContain("whose key is in its US-layout position; on layouts such as QWERTZ or AZERTY it can still appear in the draft.");
      expect(changelog).toContain("for a bound shortcut whose key is in its US-layout position");
    });

    it("documents the serial Macro Newline and drops the claim that macros, or serial macros, go out byte for byte (issue #339)", () => {
      const prose = [...userDocs.map(([, text]) => text), functionalDocs].join("\n");
      expect(prose).not.toContain("Macro text is sent exactly as saved");
      expect(prose).not.toContain("Nexus manual/automatic macros and script writes preserve their existing bytes");
      expect(prose).not.toContain("a macro's text is sent to the terminal exactly as stored");
      const macros = userDoc("docs/macros.md");
      expect(macros).toContain("serial profile's [**Macro Newline**](serial.md#macro-newline), CR by default");
      expect(macros).toContain("macros you run go through VS Code's terminal input, which\n  sends each newline as Enter");
      const serial = userDoc("docs/serial.md");
      expect(serial).toContain("## Macro Newline");
      expect(serial).toContain("set the profile to **LF**");
      expect(serial).toContain("the send box's **Line ending** applies only to text sent from the send box");
      expect(functionalDocs).toContain("**Macro Newline** (advanced; `SerialProfile.macroNewline`");
    });

    it("keeps the restore-direct-input steps out of the scripts bullet", () => {
      const serial = userDoc("docs/serial.md");
      const scriptsBullet = serial.split("\n").find((line) => line.startsWith("- **Scripts**"));
      expect(scriptsBullet).toBeDefined();
      expect(scriptsBullet).not.toMatch(/Use Direct Terminal Input|close the send-box tab|discards the draft/);
      expect(serial).toMatch(/\n\nChoose \*\*Use Direct Terminal Input\*\*, or close the send-box tab, to restore direct input\./);
    });

    it("uses the send-box source only on macro twins", () => {
      expect(keybindings.filter((item) => item.args?.source !== undefined).every((item) => twins.includes(item))).toBe(true);
    });
  });

  it.each([["nexus.serial.openSendBox", "Open Serial Send Box"], ["nexus.serial.useDirectInput", "Use Direct Serial Terminal Input"]])("exposes %s across serial profiles, sessions and palette", (command, title) => {
    expect(packageJson.contributes.commands.find(item => item.command === command)).toMatchObject({ title, category: "Nexus" });
    expect(packageJson.contributes.menus.commandPalette.find(item => item.command === command)?.when).toBe("true");
    const entries = packageJson.contributes.menus["view/item/context"].filter(item => item.command === command);
    for (const context of ["nexus.serialProfileConnected", "nexus.serialProfileWaiting", "nexus.serialSessionNode"]) {
      expect(entries.some(item => item.when?.includes(context) || (item.when?.includes("serialProfile") && new RegExp(item.when.match(/viewItem =~ \/(.*?)\//)?.[1] ?? "(?!)").test(context)))).toBe(true);
    }
    expect(entries.some(item => item.when?.includes("serialProfile(Connected|Waiting)?"))).toBe(false);
    for (const item of entries) expect(item.when).not.toMatch(/viewItem == nexus\.serialProfile(?:\s|\)|$)/);
  });
  it("offers supported terminal context/tab surfaces and excludes unresolvable editor chrome", () => {
    expect((packageJson.contributes.menus["terminal/title"] ?? []).some(item => item.command === "nexus.serial.openSendBox" || item.command === "nexus.serial.useDirectInput")).toBe(false);
    for (const surface of ["editor/title", "editor/title/context"]) {
      expect(packageJson.contributes.menus[surface].some(item => item.command === "nexus.serial.openSendBox" || item.command === "nexus.serial.useDirectInput")).toBe(false);
    }
    for (const surface of ["terminal/context", "terminal/title/context"]) {
      const item = packageJson.contributes.menus[surface]?.find(item => item.command === "nexus.serial.openSendBox");
      expect(item, surface).toBeDefined();
      expect(item?.when ?? "").not.toMatch(/nexus\.isNexus|terminalName/);

    }
  });
  it("registers both browser unavailable stubs without the desktop composer import", () => {
    const web = readDoc("src/webExtension.ts");
    expect(web).toContain('"nexus.serial.openSendBox"'); expect(web).toContain('"nexus.serial.useDirectInput"'); expect(web).not.toContain('from "./ui/serialSendPanel"');
  });
});
