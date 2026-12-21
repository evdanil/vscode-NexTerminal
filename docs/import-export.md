# Import and Export

Bring your existing connections into Nexus, and take your configuration with you. Migrate SSH session profiles directly from your `~/.ssh/config`, MobaXterm INI files, or SecureCRT XML exports and session directories — folder hierarchy is preserved where the source has one, so switching costs you minutes, not a weekend. Onboard a whole rack from a CSV export or a plain list of hostnames. Export an encrypted backup of your connections, credentials and settings, or a sanitized copy you can share.

## Import

Run `Nexus: Import…` — also reachable from the Connectivity Hub's `...` overflow menu, the Connectivity Hub welcome view, and the Data Management section of Settings. It asks what you're importing, then opens the matching picker:

- **Paste Host List from Clipboard** / **Host List File…** — a CSV export, a device inventory, or a plain hostname list
- **MobaXterm INI File…** — sessions from a MobaXterm `.ini` bookmarks export
- **SecureCRT XML Export…** / **SecureCRT Sessions Folder…** — sessions from SecureCRT
- **SSH Config File…** — hosts from an OpenSSH client config (`~/.ssh/config`), with their `IdentityFile` keys
- **Nexus Export File…** — an encrypted backup or a shared config (`.json`). Merge skips existing local `.ssh` / script files; Replace overwrites files present in the backup but does not delete extra local files.

If the file you picked doesn't match what you told the picker — say, you chose "Host List File…" but selected a MobaXterm export — Nexus names the mismatch and offers a one-click button to re-import it as the format it actually looks like, instead of a dead end.

`Nexus: Import from MobaXterm`, `Nexus: Import from SecureCRT`, `Nexus: Import from SSH Config`, and `Nexus: Import Servers from List (CSV/Text)` remain available in the command palette as direct shortcuts into those same pickers, for anyone who already knows exactly what they're importing.

## Import from MobaXterm or SecureCRT

Power users migrating from other SSH clients can import their connection profiles directly:

- **MobaXterm**: choose **MobaXterm INI File…** and select your MobaXterm `.ini` configuration file. SSH sessions are imported with their folder organization preserved.
- **SecureCRT**: choose **SecureCRT XML Export…** or **SecureCRT Sessions Folder…** and select the corresponding export file or `Sessions/` directory. SSH sessions are imported with their hierarchy as folder groups.

Both importers extract hostname, port, and username from each SSH session. Non-SSH sessions (RDP, Telnet, etc.) are skipped. Servers imported from MobaXterm or SecureCRT default to password authentication.

## Import from an SSH Config

Import hosts from your `~/.ssh/config`, keys and all. Choose **SSH Config File…** (or run `Nexus: Import from SSH Config`) and pick an OpenSSH client config — the picker opens in `~/.ssh`, where the file usually has no extension at all.

- Each `Host` block becomes a profile named after the alias you already type: `ssh web1` becomes a profile called **web1**. `HostName`, `Port` and `User` come across; a block with no `HostName` connects to its alias, exactly as `ssh` does, and a block with no `User` gets your local login name — or, on a machine that has no local login name to read (a plain container), Nexus asks you once for a username to use for those hosts rather than importing profiles that would fail to save.
- **`IdentityFile` hosts arrive as key authentication**, with the key path filled in (`~` expanded), so they connect without asking for a password you never set. Two exceptions, both deliberate: `IdentityFile none` is ssh's way of saying *this host has no key*, so it arrives on password auth like any other; and a key path Nexus cannot finish expanding — one still holding a `%` token it does not model — costs that host its key but not the host itself, which the confirm modal counts for you. Everything else arrives as password auth.
- `Include` directives are followed, with the same rules `ssh` uses (relative patterns resolve against `~/.ssh/`, a glob matches basenames only). A cycle, a missing file, or nesting deeper than 16 levels is reported and skipped — one bad line never costs you the rest of the file.
- Skipped, and counted in the confirmation: defaults blocks (`Host *`, `Host ?`), negated patterns (`!prod`), `Match` blocks (their conditions can only be evaluated while connecting), and any host whose `HostName` uses an ssh `%` token Nexus cannot expand at import time. `%h` and `%%` are expanded; `%p`, `%r`, `%C` and the rest depend on the connection, so those hosts are left out rather than imported as a name that can never resolve.
- **Importing twice is safe**: a host already in Nexus at the same address, port and username is skipped, not added again. That makes the file re-importable as it grows, rather than a one-shot migration.
- Not imported: `ProxyJump` — the confirmation names how many hosts are affected, and they import as direct connections; set **Proxy** to **SSH Jump Host** and pick the Jump Host Server on the profile afterwards. There is no folder concept in an ssh config, so every host lands at the root.

### The first-run offer

The first time Nexus starts on a machine with an importable `~/.ssh/config`, it offers this import once — and only once, whatever you answer. "Importable" means hosts you do not already have: if every host in the file is already in Nexus, the offer stays silent and is not spent, so upgrading with your hosts already imported does not burn it on a notification with nothing behind it. `Nexus: Import…` stays available forever.

## Import a Device List

<details>
<summary>Watch · Import a CSV and choose an export format</summary>

![Pasting a CSV creates two profiles in Campus. Export for Sharing sanitizes a copy and Encrypted Backup retains saved credentials.](demos/import-export.gif)

</details>

Onboard a whole rack in one paste — feed it a CSV export or a plain list of hostnames and it creates the connections in bulk, with folders, ports, and usernames picked up from the columns. Duplicates are skipped and unparsable lines are reported with their line numbers instead of failing the batch.

For everyone else — a spreadsheet export, a device inventory, or just a list of hostnames — choose **Paste Host List from Clipboard** or **Host List File…** (`.csv`, `.txt`, `.tsv`, up to 2 MB and 5,000 rows; anything beyond the row cap is reported, not silently dropped).

### Accepted formats

- **A header row** naming columns in any order: `host`/`hostname`/`address`/`ip`, `name`/`label`/`device`, `user`/`username`, `port`, `folder`/`group`/`site`.
- **No header**, positional: `host[,name[,username[,port[,folder]]]]` — note the third field is read as a **username**, not a folder. A bare `host,name,folder` list needs a header row (e.g. `host,name,folder`) so the columns are matched by name instead of position.
- **Shorthand** in the host field: `user@host`, `host:port`, `user@host:port`.
- Lines starting with `#` and blank lines are ignored.

```csv
# host, name, user, port, folder
10.0.0.1, core-sw1, netadmin, 22, DC1/Core
10.0.0.2, core-sw2, netadmin, 22, DC1/Core
sw3.lab.example.com
netadmin@sw4.lab.example.com:2022
```

### Prompts, confirmation and duplicates

If any row omits a username you're prompted once for a default (pre-filled with your most common existing username). If the list has no folder column of its own you're then prompted for an optional folder prefix, applied to every row.

A single confirm dialog then summarizes what's about to happen — how many servers, how many folders will be created, how many rows already exist and will be skipped, how many lines couldn't be parsed — before anything is written; a **Show Skipped Lines** button opens the unparsable rows in a scratch document without importing.

Rows that already match an existing server (same host, port, and username — host compared case-insensitively) are skipped and the count is reported. Imported servers always use password authentication — switch to key-based auth afterward via **Edit Server** if needed. If saving fails, Nexus keeps uncommitted profiles out of the live list and tries to restore the stored profiles and folders. If it reports a restore error, reload and check both lists before retrying.

## Hand-Write an Import File

Choosing **Nexus Export File…** also accepts a minimal hand-written JSON file — useful for one connection or a quick script, without going through any other importer:

```json
{
  "version": 2,
  "servers": [
    {
      "id": "8400e8b0-8b3e-4b8a-9b1a-000000000001",
      "name": "core-sw1",
      "host": "10.0.0.1",
      "port": 22,
      "username": "netadmin",
      "authType": "password",
      "isHidden": false,
      "group": "DC1/Core"
    }
  ]
}
```

`name`, `host`, `port`, `username` and `authType` (`password`, `key` or `agent`) are required, except that a telnet server (`"protocol": "telnet"`) can leave out `username`. `isHidden`, `group` and `id` are optional — omit `group` for a top-level server, and Nexus fills in an `id` if it's blank or missing; it just needs to be unique if you supply one.

## Encrypted Backup and Share Export

An encrypted backup protected by a master password, or a sanitized share export (credentials stripped, IDs remapped). Proxy configurations are preserved across backup and restore.

Share files include only explicitly allowlisted portable preferences. Host-trust and connection-isolation choices, the SSH agent choice and its socket or pipe, logging capture/retention/privacy settings, SFTP background-watch behavior and resource/safety limits, script and macro automation/runtime/read/context controls, every directory path, bind addresses and interfaces, all Network Servers and Local Servers settings stay on the sender. Import applies the same allowlist again, so an older or hand-edited share cannot overwrite those settings on the recipient. Encrypted backup and restore keep their existing settings behavior.

- **Encrypted Backup**: Run `Nexus: Encrypted Backup` to create a master-password-protected backup of your servers, tunnels, serial, Local Shell and Local Server profiles, saved TFTP/DHCP profiles, auth profiles, folders, inventory sources, device templates, saved filters, macros and macro folders, settings, saved credentials, trusted SSH host keys, the user `.ssh` folder, and the configured Nexus scripts folder
- **Share Export**: Run `Nexus: Export for Sharing` to create a sanitized export safe for sharing (credentials stripped, Local Shell environment variables removed, learned hardware identifiers removed, IDs remapped). A **custom** Local Shell profile is left out of a share, in both directions, because its shell path and arguments are a command that runs the moment the profile opens; the export message and the import message count them, and the recipient adds their own with **Add Local Shell Profile**. A Local Shell profile that names a VS Code terminal profile travels, without any shell path or arguments. A shared tunnel arrives with **Auto-start** off, no listener address (it listens on `127.0.0.1` until the recipient picks an interface in Edit), a loopback-only remote bind address, and no login typed into its browser URL; the import message says how many tunnels were changed. Your inventory sources go with it, together with the device templates they use, your saved filters and the servers the sources synced — addressless ones included — so the servers arrive already belonging to their source, and the recipient's first sync updates them where they are instead of adding them a second time. A source never carries its saved token or password, a login typed into its URL, or when it last synced. A NetBox, EVE-NG, Proxmox or GNS3 source also arrives with **Allow a Self-Signed or Mismatched Certificate** turned off; an EVE-NG, Proxmox, GNS3 or Containerlab source arrives without its status poll interval; and an EVE-NG or GNS3 source arrives without your provider login. Containerlab execution approval is local to a running window and never travels in a share or backup; a restart requires a new Test or Sync **Run** decision. The recipient enters their own credentials in **Edit Inventory Source** (the import's notification has a button for it) before syncing; for a source that uses none, the notification asks only for a review. A key auth profile travels without its key file, so it arrives unlinked from the sources, device templates and synced servers that used it: the recipient gives it their own key file, or picks another profile, and links it on the source. Profile-scoped macro triggers are relinked to server, serial, or Local Shell profiles in the bundle; if the profile is not included or does not import, all trigger settings are removed from the macro. A source set to delete servers whose device disappears arrives set to move them to `_orphaned` instead — see [Sources from a Shared Export](inventory/README.md#sources-from-a-shared-export). Someone on a version before 2.8.253 gets the servers but not their sources, so ask them to update first. Importing a share applies the same allowlist again, so a hand-edited or older file cannot restore excluded security and privacy choices, directory paths, bind addresses or interfaces, or local Network Servers or Local Servers settings. Each shared record is also rebuilt from a typed per-model allowlist on export and import: fields are kept, dropped, rewritten or relinked explicitly, so unknown or hand-added fields do not travel and model additions require a declared sharing rule before compilation succeeds.

An addressless inventory server restored from a backup or share keeps its settings. If the file carries old console host or port ownership stamps alongside that addressless state, import discards those stamps so the server can take a newly reported address in place on its next sync.

You can also open **Settings** and use **Backup…** to save a password-protected backup, or **Export for Sharing…** to create a sanitized export without secrets.

The master password encrypts the secrets — saved passwords, passphrases, tokens, secret macro text, and the environment variables of your Local Shell and Local Server profiles — along with your trusted SSH host keys and the backed-up `.ssh` and script files. Everything else in the file is readable by anyone who has it: profile names, hosts, usernames, ids, settings, and a Local Server's program, arguments and working directory. Keep the file private, and give a Local Server the secrets it needs through its environment variables rather than its arguments.

The password also seals the readable part. A backup made by this version records a fingerprint of it inside the encrypted part, and if anything in the readable part is changed afterwards — a server's host, a Local Server's command — the import is refused before anything on this machine changes, so the passwords and variables a backup restores are never attached to a record someone else rewrote. Restoring an unchanged backup works whatever the file's spacing or key order; a backup made before 2.8.243 has no seal and imports as it always did.

**Replace keeps a saved password only for an unchanged server.** Replace removes your servers before it imports the file's. The password, key passphrase and proxy password this machine saved for a server stay only if the file brings that server back with the same address: host, alternate host, port, username and proxy all unchanged — and, for a server reached through an SSH jump host, the same goes for the jump host, and for any jump host behind that. Its name, folder and other settings can differ. Otherwise they are deleted, and the import's summary says how many servers that affected. If the import stops partway with an error, the servers it had already removed lose their saved passwords too, rather than leaving them for whatever comes back under the same id. This covers files the seal cannot check — a backup from before 2.8.243, a hand-written file, a backup whose encrypted part was removed — so none of them can send a password you saved to a host it was never meant for. Passwords the backup itself carries are still restored, and Merge leaves your servers and their passwords alone.

Replace closes open sessions and stops running tunnels for profiles the backup does not restore under the same ID. Serial and Local Shell terminals for removed profiles close too. A running tunnel stays visible to Stop and Restart when its route, SSH connection settings and live tunnel ID still match. If the route, SSH endpoint or login changes, Nexus stops the previous listener. Verify the restored settings before starting it again. Cleanup runs after the config write. If a connection cannot be stopped, Nexus offers to reload the window.

**Replace checks the backup before deleting profiles.** If the SSH/Telnet server, Local Server, saved TFTP or saved DHCP list has entries and every entry in that list fails validation, Replace stops and names the list. Merge imports what it can. An explicitly empty list still clears yours. If a list mixes valid and invalid entries, Replace can still discard profiles that it skips.

For JSON imports, a null or other non-record row in the shared auth-profile, server, tunnel, serial-profile, Local Shell profile, or macro lists is skipped and counted in the completion message. Backup imports apply the same skip-and-count behavior to inventory sources and macro lists. A valid row later in the file still imports; a secret macro omitted from a share is intentional and is not counted as malformed. In a share, the first server or auth profile under an id that passes validation lands and a later one with the same id in the same file is skipped and counted, so it cannot overwrite the first.

**Local Servers, TFTP/DHCP profiles and host keys on restore:** Merge adds the ones you don't have and keeps the ones you do; where the backup trusts a different SSH host key than this machine does, your current key is kept and the import summary says how many hosts that affected. Replace swaps in the backup's, stopping any running Local Server it removes first. A restore starts nothing — Local Servers come back stopped, and a TFTP/DHCP profile isn't applied until you load it. A backup made before 2.8.243 has none of these, and restoring it leaves yours untouched, Replace included. Export for Sharing never includes them. Session logs are not backed up.

To bring either file back in, run `Nexus: Import…` and choose **Nexus Export File…** — see [Import](#import) for how Merge and Replace treat local `.ssh` and script files.

Macros come back without their **Provide IPMI credentials** and **Run on** settings — re-enable them on the ones you trust; see [Capability settings are never imported](macros.md#capability-settings-are-never-imported).

## External Program Profile Portability

**External Program backups and shares require Nexus 2.8.306 or later, with External Program support. Do not import them into older releases.** The export envelope remains version 2; older readers can drop an unknown external profile and clear its link, incorrectly falling back to dormant server authentication. There is no safe downgrade encoding or minimum-reader field that prevents this in an old installation.

Profiles with **Expand connection variables in arguments** enabled additionally require Nexus 2.8.307 or later. Update all installations accessing the configuration and export a backup from the newer version before enabling the option or downgrading. Older clients cannot read enabled profiles, may erase them when saving auth profiles, and may omit them from backups. This can lose configuration even without importing a file; new-version backups with enabled profiles cannot safely be imported by older clients. Before downgrading, disable expansion on enabled profiles, save the auth profiles in the newer version, and export a backup there; disabled templates are passed literally. Profiles written elsewhere may contain an explicit `argumentExpansion: false`: the newer client normalizes it on read, but the saved configuration is not rewritten until an auth-profile save, and older clients cannot read the explicit false field either.

Backups retain the external method, executable path, arguments and expansion setting as ordinary configuration, outside the encrypted secret buckets. **Never put secrets in arguments.** No provider is invoked to export/import; results and host-session approvals never travel. External profile password/passphrase buckets are omitted on export and ignored on import, including stale or hand-added buckets. Independent dormant server-scoped secrets retain their normal backup policy: switching authentication is not global secret erasure. Executable/script files are not copied or bundled by this feature; separately selected local-file backup behavior remains unchanged.

Export for Sharing keeps the external profile's remapped id, name, version and method, but strips the executable, arguments and expansion setting. Server, source and included-template SSH links continue to reference that explicit **Needs configuration** profile. The recipient opens **Manage Auth Profiles**, configures an executable on their own extension host and approves the first interactive connection. Re-import sanitization also strips any invocation hand-added to a share. A source with an external key profile keeps its link; the key-file removal rule for stored key profiles does not apply to it.

Malformed external profiles, unknown external versions, conflicting duplicate records involving external profiles, and unresolved SSH profile links reject an import before mutation. Unlike ordinary malformed rows described above, an invalid external row cannot be skipped into a stored-authentication fallback. Outgoing shares also refuse unresolved SSH links instead of deleting source intent. Repair or explicitly unlink the affected profile first. Replacement and reset revoke external approvals before changing records, even for byte-identical replacements; failed writes do not restore grants. A later new authentication needs fresh approval, while established sessions retain their existing runtime under the usual replacement policy.

## See also

- [SSH and Telnet](ssh-and-telnet.md) — auth types, proxies and jump hosts for imported servers
- [Inventory Sync](inventory/README.md) — keep servers in sync with NetBox, EVE-NG, Proxmox, GNS3 or Containerlab instead of importing once
- [Connectivity Hub](connectivity-hub.md) — folders imported servers land in
- [Open a Profile from the Command Line](open-from-command-line.md)
