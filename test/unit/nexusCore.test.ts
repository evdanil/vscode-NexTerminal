import { describe, expect, it, vi } from "vitest";
import { NexusCore } from "../../src/core/nexusCore";
import { InMemoryConfigRepository } from "../../src/storage/inMemoryConfigRepository";

describe("NexusCore", () => {
  it("loads initial servers and tunnels from repository", async () => {
    const repository = new InMemoryConfigRepository(
      [
        {
          id: "s1",
          name: "Server 1",
          host: "127.0.0.1",
          port: 22,
          username: "dev",
          authType: "password",
          isHidden: false
        }
      ],
      [
        {
          id: "t1",
          name: "DB tunnel",
          localPort: 5432,
          remoteIP: "127.0.0.1",
          remotePort: 5432,
          autoStart: false
        }
      ],
      [],
      [],
      [],
      [
        {
          id: "local-1",
          name: "Local Dev",
          launchMode: "custom",
          shellPath: "/bin/bash"
        }
      ]
    );
    const core = new NexusCore(repository);

    await core.initialize();
    const snapshot = core.getSnapshot();

    expect(snapshot.servers).toHaveLength(1);
    expect(snapshot.tunnels).toHaveLength(1);
    expect(snapshot.localShellProfiles).toHaveLength(1);
  });

  it("persists local shell profiles and tracks multiple sessions per profile", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addOrUpdateLocalShellProfile({
      id: "local-1",
      name: "Local Dev",
      launchMode: "custom",
      shellPath: "/bin/bash",
      group: "Labs"
    });
    core.registerLocalShellSession({
      id: "local-session-1",
      profileId: "local-1",
      terminalName: "Nexus Local Shell: Local Dev",
      startedAt: Date.now()
    });
    core.registerLocalShellSession({
      id: "local-session-2",
      profileId: "local-1",
      terminalName: "Nexus Local Shell: Local Dev",
      startedAt: Date.now()
    });

    const snapshot = core.getSnapshot();
    expect(snapshot.localShellProfiles).toHaveLength(1);
    expect(snapshot.activeLocalShellSessions).toHaveLength(2);
    expect(core.isLocalShellProfileConnected("local-1")).toBe(true);
    expect(core.getActiveSessionById("local-session-1")?.terminalName).toBe("Nexus Local Shell: Local Dev");

    await core.removeLocalShellProfile("local-1");
    expect(core.getSnapshot().localShellProfiles).toHaveLength(0);
    expect(core.getSnapshot().activeLocalShellSessions).toHaveLength(0);
  });

  it("persists server CRUD and tracks sessions", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addOrUpdateServer({
      id: "s1",
      name: "Server 1",
      host: "example.com",
      port: 22,
      username: "dev",
      authType: "password",
      isHidden: false
    });
    core.registerSession({
      id: "session-1",
      serverId: "s1",
      terminalName: "Nexus SSH: Server 1",
      startedAt: Date.now()
    });

    expect(core.getSnapshot().activeSessions).toHaveLength(1);
    expect(core.isServerConnected("s1")).toBe(true);

    core.unregisterSession("session-1");
    expect(core.getSnapshot().activeSessions).toHaveLength(0);

    await core.removeServer("s1");
    expect(core.getSnapshot().servers).toHaveLength(0);
  });

  it("removeServer (PR-T3) clears a surviving referrer's ipmiGatewayServerId AND the origin.templated.ipmiGatewayServerId stamp naming the deleted server (kills leaving the new gateway stamp behind, a matrixWrites opt-out trap)", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    // Gateway B, plus referrer A whose gateway value AND template-write stamp both
    // name B; the bag carries a second stamp so the clear is provably single-member.
    await core.addOrUpdateServer({ id: "B", name: "GW", host: "b", port: 22, username: "u", authType: "agent", isHidden: false });
    await core.addOrUpdateServer({
      id: "A", name: "A", host: "a", port: 22, username: "u", authType: "agent", isHidden: false, ipmiGatewayServerId: "B",
      origin: { sourceId: "src-1", externalId: "device:A", syncedAt: 1000, templated: { ipmiGatewayServerId: "B", multiplexing: true } }
    });
    // Referrer C names a still-present gateway D — untouched.
    await core.addOrUpdateServer({ id: "D", name: "GW2", host: "d", port: 22, username: "u", authType: "agent", isHidden: false });
    await core.addOrUpdateServer({
      id: "C", name: "C", host: "c", port: 22, username: "u", authType: "agent", isHidden: false, ipmiGatewayServerId: "D",
      origin: { sourceId: "src-1", externalId: "device:C", syncedAt: 1000, templated: { ipmiGatewayServerId: "D" } }
    });

    await core.removeServer("B");

    const a = core.getServer("A");
    expect(a?.ipmiGatewayServerId).toBeUndefined();
    expect(a?.origin?.templated?.ipmiGatewayServerId).toBeUndefined();
    expect(a?.origin?.templated?.multiplexing).toBe(true); // unrelated stamp survives
    // C's live gateway D and its stamp are untouched.
    const c = core.getServer("C");
    expect(c?.ipmiGatewayServerId).toBe("D");
    expect(c?.origin?.templated?.ipmiGatewayServerId).toBe("D");
  });

  it("updates existing server and tunnel in place by id", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addOrUpdateServer({
      id: "s1",
      name: "Server 1",
      host: "a.example.com",
      port: 22,
      username: "dev",
      authType: "password",
      isHidden: false
    });
    await core.addOrUpdateServer({
      id: "s1",
      name: "Server 1 Updated",
      host: "b.example.com",
      port: 22,
      username: "dev",
      authType: "password",
      isHidden: false
    });

    await core.addOrUpdateTunnel({
      id: "t1",
      name: "Tunnel",
      localPort: 1000,
      remoteIP: "127.0.0.1",
      remotePort: 1000,
      autoStart: false
    });
    await core.addOrUpdateTunnel({
      id: "t1",
      name: "Tunnel Updated",
      localPort: 1001,
      remoteIP: "127.0.0.1",
      remotePort: 1001,
      autoStart: false
    });

    const snapshot = core.getSnapshot();
    expect(snapshot.servers).toHaveLength(1);
    expect(snapshot.servers[0].name).toBe("Server 1 Updated");
    expect(snapshot.tunnels).toHaveLength(1);
    expect(snapshot.tunnels[0].name).toBe("Tunnel Updated");
    expect(snapshot.tunnels[0].localPort).toBe(1001);
  });

  it("keeps only one server marked to open the File Explorer on first connection", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addOrUpdateServer({
      id: "s1",
      name: "Server 1",
      host: "one.example.com",
      port: 22,
      username: "dev",
      authType: "password",
      isHidden: false,
      openFileExplorerOnFirstConnect: true
    });
    await core.addOrUpdateServer({
      id: "s2",
      name: "Server 2",
      host: "two.example.com",
      port: 22,
      username: "dev",
      authType: "password",
      isHidden: false,
      openFileExplorerOnFirstConnect: true
    });

    const snapshot = core.getSnapshot();
    expect(snapshot.servers.find((server) => server.id === "s1")?.openFileExplorerOnFirstConnect).toBeUndefined();
    expect(snapshot.servers.find((server) => server.id === "s2")?.openFileExplorerOnFirstConnect).toBe(true);
  });

  it("does not clear another server's File Explorer auto-open setting when saving a disabled server", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addOrUpdateServer({
      id: "s1",
      name: "Server 1",
      host: "one.example.com",
      port: 22,
      username: "dev",
      authType: "password",
      isHidden: false,
      openFileExplorerOnFirstConnect: true
    });
    await core.addOrUpdateServer({
      id: "s2",
      name: "Server 2",
      host: "two.example.com",
      port: 22,
      username: "dev",
      authType: "password",
      isHidden: false
    });

    const snapshot = core.getSnapshot();
    expect(snapshot.servers.find((server) => server.id === "s1")?.openFileExplorerOnFirstConnect).toBe(true);
    expect(snapshot.servers.find((server) => server.id === "s2")?.openFileExplorerOnFirstConnect).toBeUndefined();
  });

  it("normalizes stored File Explorer auto-open ownership during initialize", async () => {
    const repository = new InMemoryConfigRepository([
      {
        id: "s1",
        name: "Server 1",
        host: "one.example.com",
        port: 22,
        username: "dev",
        authType: "password",
        isHidden: false,
        openFileExplorerOnFirstConnect: true
      },
      {
        id: "s2",
        name: "Server 2",
        host: "two.example.com",
        port: 22,
        username: "dev",
        authType: "password",
        isHidden: false,
        openFileExplorerOnFirstConnect: true
      }
    ]);
    const core = new NexusCore(repository);

    await core.initialize();

    const snapshot = core.getSnapshot();
    expect(snapshot.servers.find((server) => server.id === "s1")?.openFileExplorerOnFirstConnect).toBeUndefined();
    expect(snapshot.servers.find((server) => server.id === "s2")?.openFileExplorerOnFirstConnect).toBe(true);
    expect((await repository.getServers()).find((server) => server.id === "s1")?.openFileExplorerOnFirstConnect).toBeUndefined();
  });

  it("tracks tunnel lifecycle and traffic counters", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addOrUpdateTunnel({
      id: "t1",
      name: "Redis",
      localPort: 6379,
      remoteIP: "127.0.0.1",
      remotePort: 6379,
      autoStart: false
    });

    core.registerTunnel({
      id: "active-1",
      profileId: "t1",
      serverId: "s1",
      tunnelType: "local",
      localPort: 6379,
      remoteIP: "127.0.0.1",
      remotePort: 6379,
      startedAt: Date.now(),
      bytesIn: 0,
      bytesOut: 0,
      connectionMode: "isolated"
    });
    core.updateTunnelTraffic("active-1", 128, 256);

    const active = core.getSnapshot().activeTunnels[0];
    expect(active.bytesIn).toBe(128);
    expect(active.bytesOut).toBe(256);

    core.unregisterTunnel("active-1");
    expect(core.getSnapshot().activeTunnels).toHaveLength(0);
  });

  it("does not emit change when tunnel traffic counters are unchanged", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addOrUpdateTunnel({
      id: "t1",
      name: "Redis",
      localPort: 6379,
      remoteIP: "127.0.0.1",
      remotePort: 6379,
      autoStart: false
    });

    core.registerTunnel({
      id: "active-1",
      profileId: "t1",
      serverId: "s1",
      tunnelType: "local",
      localPort: 6379,
      remoteIP: "127.0.0.1",
      remotePort: 6379,
      startedAt: Date.now(),
      bytesIn: 128,
      bytesOut: 256,
      connectionMode: "isolated"
    });

    const listener = vi.fn();
    core.onDidChange(listener);

    core.updateTunnelTraffic("active-1", 128, 256);
    expect(listener).not.toHaveBeenCalled();
  });

  it("manages explicit groups", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addGroup("Dev");
    await core.addGroup("Prod");
    expect(core.getSnapshot().explicitGroups).toContain("Dev");
    expect(core.getSnapshot().explicitGroups).toContain("Prod");
    expect(core.getSnapshot().explicitGroups).toHaveLength(2);

    await core.removeExplicitGroup("Dev");
    expect(core.getSnapshot().explicitGroups).not.toContain("Dev");
    expect(core.getSnapshot().explicitGroups).toHaveLength(1);

    await core.renameExplicitGroup("Prod", "Production");
    expect(core.getSnapshot().explicitGroups).not.toContain("Prod");
    expect(core.getSnapshot().explicitGroups).toContain("Production");
    expect(core.getSnapshot().explicitGroups).toHaveLength(1);
  });

  it("loads explicit groups from repository on initialize", async () => {
    const repository = new InMemoryConfigRepository([], [], [], ["Saved Group"]);
    const core = new NexusCore(repository);
    await core.initialize();

    expect(core.getSnapshot().explicitGroups).toContain("Saved Group");
    expect(core.getSnapshot().explicitGroups).toHaveLength(1);
  });

  it("manages remote tunnels via setRemoteTunnels", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    expect(core.getSnapshot().remoteTunnels).toHaveLength(0);

    const entries = [
      {
        profileId: "t1",
        serverId: "s1",
        tunnelType: "local" as const,
        localPort: 8080,
        remoteIP: "10.0.0.5",
        remotePort: 3306,
        connectionMode: "shared" as const,
        startedAt: Date.now(),
        ownerSessionId: "other-window"
      }
    ];
    core.setRemoteTunnels(entries);

    const snapshot = core.getSnapshot();
    expect(snapshot.remoteTunnels).toHaveLength(1);
    expect(snapshot.remoteTunnels[0].profileId).toBe("t1");
    expect(snapshot.remoteTunnels[0].ownerSessionId).toBe("other-window");

    core.setRemoteTunnels([]);
    expect(core.getSnapshot().remoteTunnels).toHaveLength(0);
  });

  it("persists serial profile CRUD and tracks serial sessions", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addOrUpdateSerialProfile({
      id: "sp1",
      name: "Lab UART",
      group: "Devices",
      path: "COM4",
      baudRate: 115200,
      dataBits: 8,
      stopBits: 1,
      parity: "none",
      rtscts: false
    });

    core.registerSerialSession({
      id: "serial-session-1",
      profileId: "sp1",
      terminalName: "Nexus Serial: Lab UART",
      startedAt: Date.now()
    });

    expect(core.isSerialProfileConnected("sp1")).toBe(true);
    expect(core.getSnapshot().activeSerialSessions).toHaveLength(1);

    core.unregisterSerialSession("serial-session-1");
    expect(core.getSnapshot().activeSerialSessions).toHaveLength(0);

    await core.removeSerialProfile("sp1");
    expect(core.getSnapshot().serialProfiles).toHaveLength(0);
  });

  it("addGroup registers ancestor paths for nested folders", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addGroup("A/B/C");
    const groups = core.getSnapshot().explicitGroups;
    expect(groups).toContain("A");
    expect(groups).toContain("A/B");
    expect(groups).toContain("A/B/C");
    expect(groups).toHaveLength(3);
  });

  it("addGroup rejects invalid paths", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addGroup("../evil");
    expect(core.getSnapshot().explicitGroups).toHaveLength(0);

    await core.addGroup("");
    expect(core.getSnapshot().explicitGroups).toHaveLength(0);
  });

  it("addServersBatch adds all servers and folders with a single persisted write", async () => {
    const repository = new InMemoryConfigRepository();
    const saveServersSpy = vi.spyOn(repository, "saveServers");
    const saveGroupsSpy = vi.spyOn(repository, "saveGroups");
    const core = new NexusCore(repository);
    await core.initialize();
    const changes: number[] = [];
    core.onDidChange((snapshot) => changes.push(snapshot.servers.length));

    saveServersSpy.mockClear();
    saveGroupsSpy.mockClear();

    await core.addServersBatch(
      [
        { id: "b1", name: "sw1", host: "10.0.0.1", port: 22, username: "admin", authType: "password", isHidden: false, group: "DC1/Core" },
        { id: "b2", name: "sw2", host: "10.0.0.2", port: 22, username: "admin", authType: "password", isHidden: false, group: "DC1/Core" }
      ],
      ["DC1/Core"]
    );

    const snapshot = core.getSnapshot();
    expect(snapshot.servers).toHaveLength(2);
    expect(snapshot.explicitGroups).toContain("DC1");
    expect(snapshot.explicitGroups).toContain("DC1/Core");

    // One write and one change notification for the whole batch, not one per row.
    expect(saveServersSpy).toHaveBeenCalledTimes(1);
    expect(saveGroupsSpy).toHaveBeenCalledTimes(1);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toBe(2);
  });

  it("does not publish a failed batch or let an unrelated save persist its rows", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();
    await core.addGroup("Existing");
    const old = { id: "old", name: "old", host: "old.example", port: 22, username: "ops",
      authType: "password" as const, isHidden: false };
    await core.addOrUpdateServer(old);
    const incoming = { ...old, id: "new", host: "new.example", group: "Site/Access" };
    const changed = vi.fn();
    core.onDidChange(changed);
    const mutation = vi.fn();
    core.onDidMutateConnectionConfig(mutation);
    // VS Code writes through to its shared cache before persistence settles.
    const store = repository.saveServers.bind(repository);
    vi.spyOn(repository, "saveServers").mockImplementationOnce(async (rows) => {
      await store(rows);
      throw new Error("storage unavailable");
    });
    await expect(core.addServersBatch([{ ...old, port: 2222 }, incoming], ["Site/Access"]))
      .rejects.toThrow("storage unavailable");
    expect(core.getServer("new")).toBeUndefined();
    expect(core.getServer("old")?.port).toBe(22);
    expect((await repository.getServers()).map((s) => [s.id, s.port])).toEqual([["old", 22]]);
    expect(core.getSnapshot().explicitGroups).toEqual(["Existing"]);
    expect(await repository.getGroups()).toEqual(["Existing"]);
    expect(changed).not.toHaveBeenCalled();
    expect(mutation).not.toHaveBeenCalled();
    await core.addOrUpdateServer({ ...old, name: "renamed" });
    expect((await repository.getServers()).map((s) => s.id)).toEqual(["old"]);
    await core.addServersBatch([incoming], ["Site/Access"]);
    expect(core.getServer("new")?.host).toBe("new.example");
    expect(core.getSnapshot().explicitGroups).toContain("Site/Access");
  });

  it("does not expose uncommitted folders when the first batch write fails", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();
    const store = repository.saveGroups.bind(repository);
    vi.spyOn(repository, "saveGroups").mockImplementationOnce(async (groups) => {
      await store(groups);
      throw new Error("read only");
    });
    await expect(core.addServersBatch([], ["Site/Access"])).rejects.toThrow("read only");
    expect(await repository.getGroups()).toEqual([]);
    expect(core.getSnapshot().explicitGroups).toEqual([]);
  });

  it("reports a failed rollback and keeps unpublished rows out of the live inventory", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();
    vi.spyOn(repository, "saveServers").mockRejectedValue(new Error("read only"));
    await expect(core.addServersBatch([{
      id: "new", name: "new", host: "new.example", port: 22, username: "ops", authType: "password", isHidden: false
    }], ["Site"])).rejects.toThrow(/could not be restored/);
    expect(await repository.getGroups()).toEqual([]);
    expect(core.getSnapshot().servers).toEqual([]);
  });

  it("addServersBatch is a no-op when given nothing", async () => {
    const repository = new InMemoryConfigRepository();
    const saveServersSpy = vi.spyOn(repository, "saveServers");
    const core = new NexusCore(repository);
    await core.initialize();
    let changeCount = 0;
    core.onDidChange(() => changeCount++);
    saveServersSpy.mockClear();

    await core.addServersBatch([], []);

    expect(saveServersSpy).not.toHaveBeenCalled();
    expect(changeCount).toBe(0);
  });

  it("moveFolder moves a folder and all descendant items", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addGroup("Prod/US");
    await core.addOrUpdateServer({
      id: "s1", name: "S1", host: "h", port: 22, username: "u",
      authType: "password", isHidden: false, group: "Prod/US"
    });
    await core.addOrUpdateSerialProfile({
      id: "sp1", name: "SP1", path: "COM1", baudRate: 9600,
      dataBits: 8, stopBits: 1, parity: "none", rtscts: false, group: "Prod"
    });

    await core.moveFolder("Prod", "Staging");
    const snapshot = core.getSnapshot();
    expect(snapshot.servers[0].group).toBe("Staging/Prod/US");
    expect(snapshot.serialProfiles[0].group).toBe("Staging/Prod");
    expect(snapshot.explicitGroups).toContain("Staging/Prod/US");
    expect(snapshot.explicitGroups).toContain("Staging/Prod");
    expect(snapshot.explicitGroups).toContain("Staging");
    expect(snapshot.explicitGroups).not.toContain("Prod");
  });

  it("moveFolder to root removes parent prefix", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addGroup("Parent/Child");
    await core.addOrUpdateServer({
      id: "s1", name: "S1", host: "h", port: 22, username: "u",
      authType: "password", isHidden: false, group: "Parent/Child"
    });

    await core.moveFolder("Parent/Child", undefined);
    const snapshot = core.getSnapshot();
    expect(snapshot.servers[0].group).toBe("Child");
    expect(snapshot.explicitGroups).toContain("Child");
    expect(snapshot.explicitGroups).not.toContain("Parent/Child");
  });

  it("moveFolder rejects cycle (moving into own descendant)", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addGroup("A/B/C");
    await core.moveFolder("A", "A/B");
    // Should be unchanged — the move was rejected
    expect(core.getSnapshot().explicitGroups).toContain("A");
    expect(core.getSnapshot().explicitGroups).toContain("A/B");
  });

  it("renameFolder renames a folder and updates descendants", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addGroup("Dev/Frontend");
    await core.addOrUpdateServer({
      id: "s1", name: "S1", host: "h", port: 22, username: "u",
      authType: "password", isHidden: false, group: "Dev/Frontend"
    });

    await core.renameFolder("Dev", "Development");
    const snapshot = core.getSnapshot();
    expect(snapshot.servers[0].group).toBe("Development/Frontend");
    expect(snapshot.explicitGroups).toContain("Development");
    expect(snapshot.explicitGroups).toContain("Development/Frontend");
    expect(snapshot.explicitGroups).not.toContain("Dev");
  });

  it("removeFolderCascade with deleteContents removes items", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addGroup("ToDelete/Sub");
    await core.addOrUpdateServer({
      id: "s1", name: "S1", host: "h", port: 22, username: "u",
      authType: "password", isHidden: false, group: "ToDelete"
    });
    await core.addOrUpdateServer({
      id: "s2", name: "S2", host: "h", port: 22, username: "u",
      authType: "password", isHidden: false, group: "ToDelete/Sub"
    });
    await core.addOrUpdateServer({
      id: "s3", name: "S3", host: "h", port: 22, username: "u",
      authType: "password", isHidden: false, group: "Safe"
    });

    await core.removeFolderCascade("ToDelete", true);
    const snapshot = core.getSnapshot();
    expect(snapshot.servers).toHaveLength(1);
    expect(snapshot.servers[0].id).toBe("s3");
    expect(snapshot.explicitGroups).not.toContain("ToDelete");
    expect(snapshot.explicitGroups).not.toContain("ToDelete/Sub");
  });

  it("removeFolderCascade without deleteContents moves items to parent", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addGroup("Parent/ToRemove");
    await core.addOrUpdateServer({
      id: "s1", name: "S1", host: "h", port: 22, username: "u",
      authType: "password", isHidden: false, group: "Parent/ToRemove"
    });

    await core.removeFolderCascade("Parent/ToRemove", false);
    const snapshot = core.getSnapshot();
    expect(snapshot.servers[0].group).toBe("Parent");
    expect(snapshot.explicitGroups).not.toContain("Parent/ToRemove");
    expect(snapshot.explicitGroups).toContain("Parent");
  });

  it("removeFolderCascade without deleteContents preserves nested subfolder structure", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addGroup("ProjectA/Dev/Staging");
    await core.addOrUpdateServer({
      id: "s1", name: "S1", host: "h", port: 22, username: "u",
      authType: "password", isHidden: false, group: "ProjectA/Dev"
    });
    await core.addOrUpdateServer({
      id: "s2", name: "S2", host: "h", port: 22, username: "u",
      authType: "password", isHidden: false, group: "ProjectA/Dev/Staging"
    });
    await core.addOrUpdateServer({
      id: "s3", name: "S3", host: "h", port: 22, username: "u",
      authType: "password", isHidden: false, group: "ProjectA"
    });

    await core.removeFolderCascade("ProjectA", false);
    const snapshot = core.getSnapshot();
    const s1 = snapshot.servers.find((s) => s.id === "s1")!;
    const s2 = snapshot.servers.find((s) => s.id === "s2")!;
    const s3 = snapshot.servers.find((s) => s.id === "s3")!;
    expect(s1.group).toBe("Dev");
    expect(s2.group).toBe("Dev/Staging");
    expect(s3.group).toBeUndefined();
    expect(snapshot.explicitGroups).toContain("Dev/Staging");
    expect(snapshot.explicitGroups).not.toContain("ProjectA");
    expect(snapshot.explicitGroups).not.toContain("ProjectA/Dev/Staging");
  });

  it("removeFolderCascade root folder moves items to ungrouped", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addGroup("RootFolder");
    await core.addOrUpdateServer({
      id: "s1", name: "S1", host: "h", port: 22, username: "u",
      authType: "password", isHidden: false, group: "RootFolder"
    });

    await core.removeFolderCascade("RootFolder", false);
    const snapshot = core.getSnapshot();
    expect(snapshot.servers[0].group).toBeUndefined();
    expect(snapshot.explicitGroups).not.toContain("RootFolder");
  });

  it("preserves slash-containing groups as nested folders on initialize", async () => {
    const repository = new InMemoryConfigRepository(
      [{
        id: "s1", name: "S1", host: "h", port: 22, username: "u",
        authType: "password", isHidden: false, group: "US/East"
      }],
      [],
      [{
        id: "sp1", name: "SP1", path: "COM1", baudRate: 9600,
        dataBits: 8, stopBits: 1, parity: "none", rtscts: false, group: "Lab/Main"
      }],
      ["Legacy/Group"]
    );
    const core = new NexusCore(repository);
    await core.initialize();

    const snapshot = core.getSnapshot();
    expect(snapshot.servers[0].group).toBe("US/East");
    expect(snapshot.serialProfiles[0].group).toBe("Lab/Main");
    expect(snapshot.explicitGroups).toContain("Legacy/Group");
  });

  it("removeAuthProfile clears authProfileId from referencing servers", async () => {
    const repository = new InMemoryConfigRepository(
      [],
      [],
      [],
      [],
      [{ id: "ap1", name: "Prod", username: "root", authType: "password" }]
    );
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addOrUpdateServer({
      id: "s1", name: "S1", host: "h", port: 22, username: "u",
      authType: "password", isHidden: false, authProfileId: "ap1"
    });
    await core.addOrUpdateServer({
      id: "s2", name: "S2", host: "h", port: 22, username: "u",
      authType: "password", isHidden: false
    });

    await core.removeAuthProfile("ap1");

    expect(core.getServer("s1")?.authProfileId).toBeUndefined();
    expect(core.getServer("s2")?.authProfileId).toBeUndefined();
    expect(core.getSnapshot().authProfiles).toHaveLength(0);
  });

  it("removeServer sweeps ipmiGatewayServerId from other servers referencing the deleted server (issue #48 PR-C, PR #65 Codex round 9)", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    // A gateway server B, a server A routing its IPMI through B, and an
    // unrelated server C routing through a DIFFERENT still-present gateway D.
    await core.addOrUpdateServer({
      id: "B", name: "Gateway B", host: "b", port: 22, username: "u",
      authType: "password", isHidden: false
    });
    await core.addOrUpdateServer({
      id: "D", name: "Gateway D", host: "d", port: 22, username: "u",
      authType: "password", isHidden: false
    });
    await core.addOrUpdateServer({
      id: "A", name: "Target A", host: "a", port: 22, username: "u",
      authType: "password", isHidden: false, group: "rack/1", ipmiGatewayServerId: "B"
    });
    await core.addOrUpdateServer({
      id: "C", name: "Target C", host: "c", port: 22, username: "u",
      authType: "password", isHidden: false, ipmiGatewayServerId: "D"
    });

    await core.removeServer("B");

    // A's dangling gateway is cleared; its unrelated fields are intact.
    const a = core.getServer("A");
    expect(a?.ipmiGatewayServerId).toBeUndefined();
    expect(a?.group).toBe("rack/1");
    expect(a?.name).toBe("Target A");
    // C references a still-present gateway (D) and is untouched by B's deletion.
    expect(core.getServer("C")?.ipmiGatewayServerId).toBe("D");
    expect(core.getServer("B")).toBeUndefined();

    // The sweep persists: a fresh core reads the cleared reference from disk.
    const core2 = new NexusCore(repository);
    await core2.initialize();
    expect(core2.getServer("A")?.ipmiGatewayServerId).toBeUndefined();
    expect(core2.getServer("C")?.ipmiGatewayServerId).toBe("D");
  });

  it("removeFolderCascade with deleteContents sweeps ipmiGatewayServerId from OUTSIDE servers referencing a deleted-in-folder gateway (issue #48 PR-C, PR #65 Codex round 10)", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    // Gateway B lives inside the folder to be deleted; A (outside) and C
    // (outside) both route their IPMI through a gateway. A -> B (about to be
    // deleted with the folder), C -> D (a still-present gateway, also outside).
    await core.addOrUpdateServer({
      id: "D", name: "Gateway D", host: "d", port: 22, username: "u",
      authType: "password", isHidden: false
    });
    await core.addOrUpdateServer({
      id: "B", name: "Gateway B", host: "b", port: 22, username: "u",
      authType: "password", isHidden: false, group: "Rack"
    });
    await core.addOrUpdateServer({
      id: "A", name: "Target A", host: "a", port: 22, username: "u",
      authType: "password", isHidden: false, group: "Safe", ipmiGatewayServerId: "B"
    });
    await core.addOrUpdateServer({
      id: "C", name: "Target C", host: "c", port: 22, username: "u",
      authType: "password", isHidden: false, group: "Safe", ipmiGatewayServerId: "D"
    });

    await core.removeFolderCascade("Rack", true);

    // B is gone with the folder; A's dangling gateway is cleared, its other
    // fields intact; C still points at the surviving gateway D.
    expect(core.getServer("B")).toBeUndefined();
    const a = core.getServer("A");
    expect(a?.ipmiGatewayServerId).toBeUndefined();
    expect(a?.group).toBe("Safe");
    expect(a?.name).toBe("Target A");
    expect(core.getServer("C")?.ipmiGatewayServerId).toBe("D");

    // The sweep persists through the same folded saveServers write.
    const core2 = new NexusCore(repository);
    await core2.initialize();
    expect(core2.getServer("A")?.ipmiGatewayServerId).toBeUndefined();
    expect(core2.getServer("C")?.ipmiGatewayServerId).toBe("D");
  });

  it("removeAuthProfile saves servers when references cleared", async () => {
    const repository = new InMemoryConfigRepository(
      [],
      [],
      [],
      [],
      [{ id: "ap1", name: "Prod", username: "root", authType: "password" }]
    );
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addOrUpdateServer({
      id: "s1", name: "S1", host: "h", port: 22, username: "u",
      authType: "password", isHidden: false, authProfileId: "ap1"
    });

    await core.removeAuthProfile("ap1");

    // Re-initialize to verify persistence
    const core2 = new NexusCore(repository);
    await core2.initialize();
    expect(core2.getServer("s1")?.authProfileId).toBeUndefined();
  });

  it("removeAuthProfile also drops the inventory stamp recording that the SYNC applied that profile (kills leaving the stamp behind, which reads as a per-server opt-out nobody chose)", async () => {
    const repository = new InMemoryConfigRepository(
      [],
      [],
      [],
      [],
      [{ id: "ap1", name: "Prod", username: "root", authType: "password" }]
    );
    const core = new NexusCore(repository);
    await core.initialize();

    // A server an inventory sync created and linked to ap1: the link and the
    // stamp recording it agree, which is exactly what the sync writes.
    await core.addOrUpdateServer({
      id: "s1", name: "S1", host: "h", port: 22, username: "u",
      authType: "agent", isHidden: false, authProfileId: "ap1",
      origin: { sourceId: "src-1", externalId: "device:1", syncedAt: 1000, syncedUsername: "u", syncedAuthProfileId: "ap1" }
    });

    await core.removeAuthProfile("ap1");

    const cleared = core.getServer("s1");
    expect(cleared?.authProfileId).toBeUndefined();
    // The stamp describes a link this cascade just removed, and the removal is
    // the system's doing rather than a user decision. Left behind it would read
    // as "the user cleared the source's profile here", so re-pointing the source
    // at a replacement profile would silently skip the very servers the sync
    // itself had configured.
    expect(cleared?.origin?.syncedAuthProfileId).toBeUndefined();
    // The rest of the ownership marker is untouched — losing it would cost the
    // server its sync ownership entirely.
    expect(cleared?.origin).toEqual({ sourceId: "src-1", externalId: "device:1", syncedAt: 1000, syncedUsername: "u", syncedAuthProfileId: undefined });
  });

  it("removeAuthProfile leaves the stamp standing on a server whose link the USER already cleared (kills a blanket sweep that would erase an opt-out when the profile is deleted)", async () => {
    const repository = new InMemoryConfigRepository(
      [],
      [],
      [],
      [],
      [{ id: "ap1", name: "Prod", username: "root", authType: "password" }]
    );
    const core = new NexusCore(repository);
    await core.initialize();

    // Opted out: the sync linked ap1, the user removed the link in the server
    // editor (which preserves `origin`), so `authProfileId` is already undefined.
    await core.addOrUpdateServer({
      id: "s1", name: "S1", host: "h", port: 22, username: "u",
      authType: "agent", isHidden: false,
      origin: { sourceId: "src-1", externalId: "device:1", syncedAt: 1000, syncedUsername: "u", syncedAuthProfileId: "ap1" }
    });

    await core.removeAuthProfile("ap1");

    // Deleting the profile is not consent to re-manage this server: the opt-out
    // must survive it, or the next sync (against whatever profile the source is
    // re-pointed at) reattaches a link the user deliberately removed.
    expect(core.getServer("s1")?.origin?.syncedAuthProfileId).toBe("ap1");
  });

  it("removeAuthProfile (PR-T3) also drops the BMC value stamp origin.templated.ipmiAuthProfileId when its link is cleared (kills leaving the new IPMI-auth stamp behind, a matrixWrites opt-out trap)", async () => {
    const repository = new InMemoryConfigRepository(
      [],
      [],
      [],
      [],
      [{ id: "ap1", name: "Prod", username: "root", authType: "password" }]
    );
    const core = new NexusCore(repository);
    await core.initialize();

    // A server the sync linked as its BMC credentials, with the template-write
    // receipt agreeing with the value. The bag carries a second, unrelated stamp
    // so the emptied-bag collapse can't be what "clears" the member.
    await core.addOrUpdateServer({
      id: "s1", name: "S1", host: "h", port: 22, username: "u",
      authType: "agent", isHidden: false, ipmiAuthProfileId: "ap1",
      origin: { sourceId: "src-1", externalId: "device:1", syncedAt: 1000, syncedUsername: "u", templated: { ipmiAuthProfileId: "ap1", multiplexing: true } }
    });

    await core.removeAuthProfile("ap1");

    const cleared = core.getServer("s1");
    expect(cleared?.ipmiAuthProfileId).toBeUndefined();
    // The stamp naming the deleted profile is gone; the unrelated stamp stays, so
    // the bag survives rather than collapsing (single-member clear, not a wipe).
    expect(cleared?.origin?.templated?.ipmiAuthProfileId).toBeUndefined();
    expect(cleared?.origin?.templated?.multiplexing).toBe(true);
  });

  it("removeAuthProfile (PR-T3) collapses origin.templated to undefined when the IPMI-auth stamp was its only member (mirrors the sync engine's templatedHasAnyStamp convention)", async () => {
    const repository = new InMemoryConfigRepository(
      [],
      [],
      [],
      [],
      [{ id: "ap1", name: "Prod", username: "root", authType: "password" }]
    );
    const core = new NexusCore(repository);
    await core.initialize();
    await core.addOrUpdateServer({
      id: "s1", name: "S1", host: "h", port: 22, username: "u",
      authType: "agent", isHidden: false, ipmiAuthProfileId: "ap1",
      origin: { sourceId: "src-1", externalId: "device:1", syncedAt: 1000, syncedUsername: "u", templated: { ipmiAuthProfileId: "ap1" } }
    });

    await core.removeAuthProfile("ap1");

    // An all-absent bag collapses to undefined, exactly as clearTemplatedStamps /
    // dropTemplateProxy produce it.
    expect(core.getServer("s1")?.origin?.templated).toBeUndefined();
  });

  it("removeAuthProfile (PR-T3) leaves a BMC stamp naming a DIFFERENT live profile untouched on a server reached only via its SSH link (kills a BMC sweep that ignores the ipmiAuthProfileId link gate)", async () => {
    const repository = new InMemoryConfigRepository(
      [],
      [],
      [],
      [],
      [
        { id: "ap1", name: "Prod", username: "root", authType: "password" },
        { id: "ap2", name: "BMC", username: "adm", authType: "password" }
      ]
    );
    const core = new NexusCore(repository);
    await core.initialize();

    // Reached by the loop ONLY through its SSH link (authProfileId: ap1). Its BMC
    // value was hand-cleared, but the BMC stamp still names a DIFFERENT, still-live
    // profile ap2 — a deliberate opt-out that deleting ap1 must not disturb.
    await core.addOrUpdateServer({
      id: "s1", name: "S1", host: "h", port: 22, username: "u",
      authType: "agent", isHidden: false, authProfileId: "ap1",
      origin: { sourceId: "src-1", externalId: "device:1", syncedAt: 1000, syncedUsername: "u", syncedAuthProfileId: "ap1", templated: { ipmiAuthProfileId: "ap2" } }
    });

    await core.removeAuthProfile("ap1");

    const cleared = core.getServer("s1");
    expect(cleared?.authProfileId).toBeUndefined();
    expect(cleared?.origin?.syncedAuthProfileId).toBeUndefined();
    // The BMC stamp gates on the BMC link (ipmiAuthProfileId === profileId), which
    // this server never had for ap1 — so its ap2 opt-out survives.
    expect(cleared?.origin?.templated?.ipmiAuthProfileId).toBe("ap2");
  });

  it("removeAuthProfile (PR-T3) sweeps the detached formerlySynced.templated.ipmiAuthProfileId twin when the BMC link is cleared (kills leaving the adoption-restored stamp naming a deleted profile)", async () => {
    const repository = new InMemoryConfigRepository(
      [],
      [],
      [],
      [],
      [{ id: "ap1", name: "Prod", username: "root", authType: "password" }]
    );
    const core = new NexusCore(repository);
    await core.initialize();

    // A kept ("Keep Servers") record: no live origin, but a detach receipt whose
    // templated twin records the removed source's BMC template write.
    await core.addOrUpdateServer({
      id: "s1", name: "S1", host: "h", port: 22, username: "u",
      authType: "agent", isHidden: false, ipmiAuthProfileId: "ap1",
      formerlySynced: { sourceId: "src-1", sourceName: "NB", providerId: "netbox", externalId: "device:1", detachedAt: 1, templated: { ipmiAuthProfileId: "ap1" } }
    });

    await core.removeAuthProfile("ap1");

    const cleared = core.getServer("s1");
    expect(cleared?.ipmiAuthProfileId).toBeUndefined();
    // Adoption would restore this receipt into a live origin; left naming a deleted
    // profile it would be the opt-out trap merely deferred until reclaim.
    expect(cleared?.formerlySynced?.templated).toBeUndefined();
  });

  it("markSessionActivity adds session to activitySessionIds and emits change", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    core.registerSession({
      id: "session-1",
      serverId: "s1",
      terminalName: "Nexus SSH: S1",
      startedAt: Date.now()
    });

    const listener = vi.fn();
    core.onDidChange(listener);

    core.markSessionActivity("session-1");
    expect(core.getSnapshot().activitySessionIds.has("session-1")).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("markSessionActivity does not emit when session already marked", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    core.registerSession({
      id: "session-1",
      serverId: "s1",
      terminalName: "Nexus SSH: S1",
      startedAt: Date.now()
    });

    core.markSessionActivity("session-1");

    const listener = vi.fn();
    core.onDidChange(listener);

    core.markSessionActivity("session-1");
    expect(listener).not.toHaveBeenCalled();
  });

  it("clearSessionActivity removes session from activitySessionIds and emits change", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    core.registerSession({
      id: "session-1",
      serverId: "s1",
      terminalName: "Nexus SSH: S1",
      startedAt: Date.now()
    });
    core.markSessionActivity("session-1");

    const listener = vi.fn();
    core.onDidChange(listener);

    core.clearSessionActivity("session-1");
    expect(core.getSnapshot().activitySessionIds.has("session-1")).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("clearSessionActivity does not emit when session was not marked", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    const listener = vi.fn();
    core.onDidChange(listener);

    core.clearSessionActivity("nonexistent");
    expect(listener).not.toHaveBeenCalled();
  });

  it("markSessionActivity ignores unknown session ids", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    const listener = vi.fn();
    core.onDidChange(listener);

    core.markSessionActivity("unknown-session");
    expect(core.getSnapshot().activitySessionIds.size).toBe(0);
    expect(listener).not.toHaveBeenCalled();
  });

  it("unregisterSession clears activity for that session", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    core.registerSession({
      id: "session-1",
      serverId: "s1",
      terminalName: "Nexus SSH: S1",
      startedAt: Date.now()
    });
    core.markSessionActivity("session-1");
    core.unregisterSession("session-1");

    expect(core.getSnapshot().activitySessionIds.has("session-1")).toBe(false);
  });

  it("unregisterSerialSession clears activity for that session", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    core.registerSerialSession({
      id: "serial-1",
      profileId: "sp1",
      terminalName: "Nexus Serial: Lab",
      startedAt: Date.now()
    });
    core.markSessionActivity("serial-1");
    core.unregisterSerialSession("serial-1");

    expect(core.getSnapshot().activitySessionIds.has("serial-1")).toBe(false);
  });

  it("removeServer clears activity for removed sessions", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addOrUpdateServer({
      id: "s1",
      name: "Server 1",
      host: "example.com",
      port: 22,
      username: "dev",
      authType: "password",
      isHidden: false
    });
    core.registerSession({
      id: "session-1",
      serverId: "s1",
      terminalName: "Nexus SSH: S1",
      startedAt: Date.now()
    });
    core.markSessionActivity("session-1");

    await core.removeServer("s1");
    expect(core.getSnapshot().activitySessionIds.has("session-1")).toBe(false);
  });

  it("removeSerialProfile clears activity for removed sessions", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addOrUpdateSerialProfile({
      id: "sp1",
      name: "Serial 1",
      path: "COM1",
      baudRate: 115200,
      dataBits: 8,
      stopBits: 1,
      parity: "none",
      rtscts: false
    });
    core.registerSerialSession({
      id: "serial-1",
      profileId: "sp1",
      terminalName: "Nexus Serial: S1",
      startedAt: Date.now()
    });
    core.markSessionActivity("serial-1");

    await core.removeSerialProfile("sp1");
    expect(core.getSnapshot().activitySessionIds.has("serial-1")).toBe(false);
  });

  it("removeFolderCascade clears activity for deleted folder sessions", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addOrUpdateServer({
      id: "s1",
      name: "Server 1",
      host: "example.com",
      port: 22,
      username: "dev",
      authType: "password",
      group: "Project/DeleteMe",
      isHidden: false
    });
    await core.addOrUpdateSerialProfile({
      id: "sp1",
      name: "Serial 1",
      path: "COM1",
      baudRate: 115200,
      dataBits: 8,
      stopBits: 1,
      parity: "none",
      rtscts: false,
      group: "Project/DeleteMe"
    });
    core.registerSession({
      id: "session-1",
      serverId: "s1",
      terminalName: "Nexus SSH: S1",
      startedAt: Date.now()
    });
    core.registerSerialSession({
      id: "serial-1",
      profileId: "sp1",
      terminalName: "Nexus Serial: S1",
      startedAt: Date.now()
    });
    core.markSessionActivity("session-1");
    core.markSessionActivity("serial-1");

    await core.removeFolderCascade("Project/DeleteMe", true);

    expect(core.getSnapshot().activitySessionIds.has("session-1")).toBe(false);
    expect(core.getSnapshot().activitySessionIds.has("serial-1")).toBe(false);
  });

  it("getSnapshot returns an isolated copy of activitySessionIds", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    core.registerSession({
      id: "session-1",
      serverId: "s1",
      terminalName: "Nexus SSH: S1",
      startedAt: Date.now()
    });
    core.markSessionActivity("session-1");

    const snap1 = core.getSnapshot();
    core.clearSessionActivity("session-1");
    const snap2 = core.getSnapshot();

    expect(snap1.activitySessionIds.has("session-1")).toBe(true);
    expect(snap2.activitySessionIds.has("session-1")).toBe(false);
  });

  it("getItemsInFolder returns direct items when not recursive", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();

    await core.addOrUpdateServer({
      id: "s1", name: "S1", host: "h", port: 22, username: "u",
      authType: "password", isHidden: false, group: "A"
    });
    await core.addOrUpdateServer({
      id: "s2", name: "S2", host: "h", port: 22, username: "u",
      authType: "password", isHidden: false, group: "A/B"
    });

    const direct = core.getItemsInFolder("A", false);
    expect(direct.servers).toHaveLength(1);
    expect(direct.servers[0].id).toBe("s1");

    const recursive = core.getItemsInFolder("A", true);
    expect(recursive.servers).toHaveLength(2);
  });

  /**
   * getItemsInFolder counts profiles only, so a folder holding nothing but empty
   * subfolders looked empty to Remove Folder, which then removed it without
   * asking. This is the subfolder half of that question.
   */
  it("getSubfolderPaths lists every folder beneath a path at any depth — explicit ones and the ones a profile's group implies — never the path itself or a look-alike sibling", async () => {
    const core = new NexusCore(new InMemoryConfigRepository());
    await core.initialize();
    // Explicit and empty, the way New Folder makes them.
    await core.addGroup("TEST1/TEST2/TEST3");
    // A prefix look-alike: "TEST10" is not inside "TEST1".
    await core.addGroup("TEST10/Inner");
    // Implicit: no explicit group names these; the tree shows them anyway,
    // every level in between included. One per profile kind.
    await core.addOrUpdateServer({
      id: "s1", name: "S1", host: "h", port: 22, username: "u",
      authType: "password", isHidden: false, group: "TEST1/Lab/Rack"
    });
    await core.addOrUpdateSerialProfile({
      id: "ser1", name: "ser1", group: "TEST1/Serial", path: "/dev/ttyUSB0",
      baudRate: 9600, dataBits: 8, stopBits: 1, parity: "none", rtscts: false
    });
    await core.addOrUpdateLocalShellProfile({ id: "sh1", name: "sh1", group: "TEST1/Shell", launchMode: "custom", shellPath: "/bin/bash" });
    await core.addOrUpdateLocalServerConfig({ id: "ls1", name: "ls1", group: "TEST1/Local", executable: "node" });
    // A profile directly in the folder adds no subfolder.
    await core.addOrUpdateServer({
      id: "s2", name: "S2", host: "h", port: 22, username: "u",
      authType: "password", isHidden: false, group: "TEST1"
    });
    expect(core.getSnapshot().explicitGroups).not.toContain("TEST1/Lab");

    // ⊘ explicit groups only: the four profile-implied folders are missing.
    // ⊘ direct children only: TEST1/TEST2/TEST3 and TEST1/Lab/Rack are missing.
    // ⊘ a bare startsWith(path): TEST10 and TEST10/Inner leak in.
    expect(core.getSubfolderPaths("TEST1")).toEqual([
      "TEST1/Lab",
      "TEST1/Lab/Rack",
      "TEST1/Local",
      "TEST1/Serial",
      "TEST1/Shell",
      "TEST1/TEST2",
      "TEST1/TEST2/TEST3"
    ]);
    expect(core.getSubfolderPaths("TEST1/TEST2")).toEqual(["TEST1/TEST2/TEST3"]);
    expect(core.getSubfolderPaths("TEST1/TEST2/TEST3")).toEqual([]);
    expect(core.getSubfolderPaths("TEST10")).toEqual(["TEST10/Inner"]);
  });
});

/**
 * DEFECT A (observer isolation) — emitChanged() runs synchronously at the end
 * of every persistence method, AFTER the repository write has succeeded. A
 * listener that throws must not (1) make the completed save look failed to its
 * caller, (2) starve later listeners of the notification, or (3) replace a
 * real persistence error on the finally-emitting paths. Each test here fails
 * against a specific wrong implementation, named inline.
 */
describe("NexusCore emitChanged observer isolation", () => {
  it("a throwing listener does not reject a save whose write already landed (kills the unguarded dispatch loop, where the observer's throw escapes emitChanged and the persisted save reports failure)", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      core.onDidChange(() => {
        throw new Error("observer bug");
      });

      await expect(
        core.addOrUpdateInventorySource({
          id: "source-1",
          providerId: "netbox",
          name: "NetBox",
          targetFolder: "NetBox",
          prunePolicy: "orphan",
          defaultUsername: "admin",
          config: {},
          secretFieldIds: []
        })
      ).resolves.toBeUndefined();

      // The write really landed — in memory AND in the repository — so a
      // rejection would have been a lie, and so would any caller rollback.
      expect(core.getInventorySource("source-1")?.name).toBe("NetBox");
      expect(await repository.getInventorySources()).toHaveLength(1);
      // Swallowed but not silent: the programming error is logged.
      expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("onDidChange listener threw"), expect.any(Error));
    } finally {
      consoleError.mockRestore();
    }
  });

  it("every listener still runs after an earlier one throws (kills a try/catch wrapped around the WHOLE loop, which silences the throw but starves listeners registered after the thrower)", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const seenServerCounts: number[] = [];
      core.onDidChange(() => {
        throw new Error("observer bug");
      });
      core.onDidChange((snapshot) => {
        seenServerCounts.push(snapshot.servers.length);
      });

      await core.addOrUpdateServer({
        id: "s1",
        name: "S1",
        host: "h",
        port: 22,
        username: "u",
        authType: "password",
        isHidden: false
      });

      // The later listener got the real post-save snapshot, not nothing.
      expect(seenServerCounts).toEqual([1]);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("on a finally-emitting path a throwing listener does not REPLACE a real persistence error (kills the unguarded loop from the other direction: removeDeviceTemplate's caller must see the repository's error, not the observer's)", async () => {
    const repository = new InMemoryConfigRepository();
    const core = new NexusCore(repository);
    await core.initialize();
    // Template exists before the failure is armed, so removeDeviceTemplate
    // reaches its saveDeviceTemplates call (hadPrevious === true).
    await core.addOrUpdateDeviceTemplate({ id: "tpl1", name: "T", fields: {} });
    const persistenceError = new Error("disk full");
    vi.spyOn(repository, "saveDeviceTemplates").mockRejectedValue(persistenceError);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      core.onDidChange(() => {
        throw new Error("observer bug");
      });

      // removeDeviceTemplate emits from a `finally` while the save's rejection
      // is in flight; an unguarded listener throw there would supersede it.
      await core.removeDeviceTemplate("tpl1").then(
        () => {
          throw new Error("expected the persistence rejection to propagate");
        },
        (error: unknown) => {
          expect(error).toBe(persistenceError);
        }
      );
    } finally {
      consoleError.mockRestore();
    }
  });
});
