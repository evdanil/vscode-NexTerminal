import * as vscode from "vscode";
import type { NexusCore } from "../../core/nexusCore";
import type { ActiveLocalShellSession, ActiveSession, ActiveSerialSession } from "../../models/config";
import { resolveSessionProtocol } from "../../models/config";
import type { ScriptTargetType } from "./scriptTypes";

export interface ScriptTargetDescriptor {
  displayName: string;
  targetType?: ScriptTargetType;
  targetProfile?: string;
}

interface SessionPickItem extends vscode.QuickPickItem {
  sessionId: string;
  targetKind: ScriptTargetType;
  profileId: string;
  profileName: string;
  session: ScriptTargetSession;
}

type ScriptTargetSession = ActiveSession | ActiveSerialSession | ActiveLocalShellSession;

/**
 * Resolve which active session a script should bind to.
 *
 * Order of resolution:
 *   1. Filter candidates by the requested transport, if any.
 *   2. If **no candidates match** after filtering, show an informative error message
 *      (prior behaviour was a silent `undefined` return, which made "Run" appear to
 *      do nothing at all).
 *   3. If `descriptor.targetProfile` is set:
 *        a. Collect every eligible session with that profile id.
 *        b. Only if none match by id, collect sessions matching the name.
 *        c. Auto-pick a unique match, ask on ambiguity, or show all if none match.
 *   4. Otherwise present a QuickPick — always, even with a single candidate. Showing
 *      the picker confirms to the user WHICH terminal the script will drive, which is
 *      the overwhelming UX complaint when multiple are open. When exactly one session
 *      is available, the picker renders a single pre-selected row and one Enter
 *      confirms the choice.
 *   5. Returns `undefined` if no candidates exist or the user cancels.
 */
export async function pickTarget(
  descriptor: ScriptTargetDescriptor,
  core: Pick<NexusCore, "getSnapshot">
): Promise<ScriptTargetSession | undefined> {
  const snapshot = core.getSnapshot();
  const wantSsh = descriptor.targetType === undefined || descriptor.targetType === "ssh";
  const wantTelnet = descriptor.targetType === undefined || descriptor.targetType === "telnet";
  const wantSerial = descriptor.targetType === undefined || descriptor.targetType === "serial";
  const wantLocal = descriptor.targetType === undefined || descriptor.targetType === "local";

  // TELNET (Phase 0) — SSH and telnet sessions share ONE collection
  // (`activeSessions`), so the split is by the protocol of the server each
  // session names, not by which list it came from. A filter that keyed off the
  // collection would put every telnet session in the `ssh` bucket and vice
  // versa, and `@target-type ssh` would fire login-expecting scripts at a
  // telnet console.
  const sshCandidates: Array<{
    session: ActiveSession;
    serverId: string;
    serverName: string;
    label: string;
    description: string;
    /** MINOR-6 (review) — the protocol is CARRIED, never re-derived from the
     *  display copy. `description.startsWith("Telnet")` made a user-visible
     *  string load-bearing: rewording the picker label would have silently
     *  reclassified every telnet session as SSH. */
    kind: ScriptTargetType;
  }> = [];
  const telnetCandidates: typeof sshCandidates = [];
  for (const s of snapshot.activeSessions) {
    const server = snapshot.servers.find((srv) => srv.id === s.serverId);
    const serverName = server?.name ?? s.serverId;
    const isTelnet = resolveSessionProtocol(s, server) === "telnet";
    if (isTelnet ? !wantTelnet : !wantSsh) {
      continue;
    }
    (isTelnet ? telnetCandidates : sshCandidates).push({
      session: s,
      serverId: s.serverId,
      serverName,
      label: s.terminalName,
      description: `${isTelnet ? "Telnet" : "SSH"} • ${serverName}`,
      kind: isTelnet ? "telnet" : "ssh"
    });
  }

  const serialCandidates: Array<{
    session: ActiveSerialSession;
    profileId: string;
    profileName: string;
    label: string;
    description: string;
  }> = wantSerial
    ? snapshot.activeSerialSessions.map((s) => {
        const profileName = snapshot.serialProfiles.find((p) => p.id === s.profileId)?.name ?? s.profileId;
        return {
          session: s,
          profileId: s.profileId,
          profileName,
          label: s.terminalName,
          description: `Serial • ${profileName}`
        };
      })
    : [];

  const localCandidates: Array<{
    session: ActiveLocalShellSession;
    profileId: string;
    profileName: string;
    label: string;
    description: string;
  }> = wantLocal
    ? (snapshot.activeLocalShellSessions ?? []).map((s) => {
        const profileName = (snapshot.localShellProfiles ?? []).find((p) => p.id === s.profileId)?.name ?? s.profileId;
        return {
          session: s,
          profileId: s.profileId,
          profileName,
          label: s.terminalName,
          description: `Local Shell • ${profileName}`
        };
      })
    : [];

  const combined: SessionPickItem[] = [
    ...[...sshCandidates, ...telnetCandidates].map((c) => ({
      label: c.label,
      description: c.description,
      sessionId: c.session.id,
      targetKind: c.kind,
      profileId: c.serverId,
      profileName: c.serverName,
      session: c.session
    })),
    ...serialCandidates.map((c) => ({ ...c, sessionId: c.session.id, targetKind: "serial" as const })),
    ...localCandidates.map((c) => ({ ...c, sessionId: c.session.id, targetKind: "local" as const }))
  ];

  // A profile id identifies a configuration. Several live shells can share it.
  if (descriptor.targetProfile) {
    const byId = combined.filter((c) => c.profileId === descriptor.targetProfile);
    const matches = byId.length ? byId : combined.filter((c) => c.profileName === descriptor.targetProfile);
    if (matches.length === 1) return matches[0].session;
    if (matches.length > 1) {
      const choices = matches.map((item) => ({
        ...item,
        detail: `Opened ${new Date(item.session.startedAt).toLocaleString()} • Session ${item.sessionId}`
      }));
      const picked = await vscode.window.showQuickPick(choices, {
        placeHolder: `Multiple sessions match "${descriptor.targetProfile}" — choose one`,
        matchOnDescription: true,
        matchOnDetail: true
      });
      return picked?.session;
    }
  }

  if (combined.length === 0) {
    const kind = descriptor.targetType ?? "SSH, Telnet, Serial, or Local Shell";
    const friendly =
      descriptor.targetType === "ssh"
        ? "SSH"
        : descriptor.targetType === "telnet"
          ? "Telnet"
          : descriptor.targetType === "serial"
            ? "Serial"
            : descriptor.targetType === "local"
              ? "Local Shell"
              : kind;
    void vscode.window.showErrorMessage(
      `No active ${friendly} sessions. Connect to one from the Connectivity Hub, then run the script again.`
    );
    return undefined;
  }

  const picked = await vscode.window.showQuickPick(combined, {
    placeHolder: `Run "${descriptor.displayName}" against which session?`,
    matchOnDescription: true
  });
  return picked?.session;
}
