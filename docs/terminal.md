# Terminal

What Nexus adds to its own terminal tabs: regex-based highlighting, PuTTY-style tab commands, session transcript logging, `Ctrl+` key passthrough for full-screen tools, and appearance settings.

Everything the terminal layer gives an SSH tab it gives a telnet tab too — see [Telnet](ssh-and-telnet.md#telnet). A Local Server's output runs in an ordinary Nexus terminal, where highlighting, scrollback capture and Reset / Clear Scrollback / Copy All apply; session transcripts do not — see [Local Servers](local-servers.md).

## Highlighting

<details>
<summary>Watch · Preview a rule in a duplicate highlight profile</summary>

![A copy of Default named Bench previews an error pattern before Stage Rule and Apply save the change.](demos/terminal.gif)

</details>

Configurable regex-based pattern highlighting for every Nexus session terminal — SSH, telnet, serial, Local Shell and Local Server output. 22 built-in rules detect errors, warnings, status keywords, IPv4/MAC addresses, URLs, interface counters and more with inline ANSI colouring while respecting existing terminal colours.

The IPv6 and UUID rules ship **disabled** — those two patterns cost more than all the others combined — but stay in the list, ready to switch on with a per-row checkbox in the Rule Editor. Every rule can also carry its own label and description so the list stays readable without decoding regexes.

Open **Nexus: Edit Highlighting Rules** to manage named highlight profiles. Create, rename, duplicate or delete a profile and choose the global default. Each profile has its own ordered rules, with live preview, staged Apply/Cancel, custom colours, regex safety checks, and reset to the built-in rules. Existing highlighting rules remain available as the default profile.

Use **Create empty**, **Create from defaults**, or **Duplicate** first, then type over the automatically selected name. The name field always edits the selected profile. **Rename** focuses and selects that name; Enter or clicking away accepts the edit, and Escape restores the last accepted name. **Apply** includes a name you are still typing and saves all profile changes. Blank or duplicate names show an error beside the field.

Use **Stage Rule** or the rule editor's **Cancel** before switching profiles or taking an action that would discard the unfinished rule. **Delete Rule** discards the unfinished edit and stages deletion of the rule. If settings change elsewhere while you have a draft, record the changes you want to keep, close the Highlight Profiles tab (discarding that draft), and run **Nexus: Edit Highlighting Rules** again to load the current settings.

If saving fails, the manager shows available error details. Some settings may already have changed; preserve any draft changes you need before closing the tab and reopening the manager. Remove private paths or other sensitive details before sharing an error message.

The Highlight Profile field on saved SSH/Telnet, serial, Local Shell, and Local Server connections chooses the global default, a named profile, or no highlighting.

Use a [device template](inventory/device-templates.md#what-a-template-can-set) to set highlighting on multiple SSH or Telnet devices through inventory sync or **Apply Device Template** on a folder.

Choose **Select Terminal Highlight Profile** from the context menu inside the terminal (including terminals open in the editor) or its tab in the Terminal panel.

The same action is on connected rows in the Connectivity Hub. To use the Command Palette, focus the terminal you want to change.

**Use saved connection setting** returns a saved connection to its profile preference. Changes to a highlight profile or default apply to terminals that follow it. Deleting a profile warns about saved connections, device templates, and live terminals using it. A missing profile applies no highlighting.

The manager saves global settings. If a workspace overrides the catalog or default, that workspace's setting takes precedence. Backups and sharing include highlight profiles; merging imports keeps the recipient's default and remaps colliding profile IDs. Terminal-category and Reset All settings resets clear the catalog, default and legacy rules.

When highlighting is disabled by the current settings, the manager offers a shortcut to the VS Code setting so you can enable it in the applicable scope.

If the catalog or default is invalid or the default profile is missing, inspect `nexus.terminal.highlighting.profiles` and `nexus.terminal.highlighting.defaultProfile` in the applicable User, Workspace, Folder or Remote Settings JSON and correct or remove the affected settings. The manager provides shortcuts to User and Workspace Settings JSON.

### Rule colours

A rule's **Color** list offers the 16 standard terminal colours and **Custom colour…**, which opens a **Custom colour code** field. Type one of:

| Form | Meaning | Example |
|---|---|---|
| `30`–`37`, `90`–`97` | One of the 16 standard colours by its code | `91` (bright red) |
| `38;5;N` | 256-colour palette entry, N from 0 to 255 | `38;5;208` (orange) |
| `38;2;R;G;B` | 24-bit colour, each channel from 0 to 255 | `38;2;255;135;0` |

Write whole numbers without leading zeros, separated by `;` with no spaces. Any other code — a background colour, reverse video, blink, or several codes at once — is rejected with a message beside the field, and the rule cannot be staged until it is corrected. Use the **Bold** and **Underline** checkboxes for those two styles, so `1;4;35` is magenta with both ticked. The preview and the rule list show the actual colour; how a 256-colour or 24-bit colour finally looks depends on your terminal theme and on whether the terminal renders 24-bit colour. A rule saved with a numeric code opens with **Custom colour…** selected and that code in the field. The same forms are accepted in `settings.json`, where an unsupported value is flagged.

### Network device presets

In **Nexus: Edit Highlighting Rules**, choose a **Profile preset**, then click **Create from preset**. The editor creates an editable copy. Give it a name or adjust the rules, then click **Apply**. Pick the saved copy in a connection or device template's **Highlight Profile** field, or with **Select Terminal Highlight Profile**. Choose **Global default** separately if you want other connections to inherit it.

| Preset | Highlights |
| --- | --- |
| Cisco IOS / IOS XE | CLI prompts and input errors, syslog severity, interface and line protocol states, and explicit BGP neighbor states. |
| Juniper Junos | Operational and configuration prompts, CLI errors, Admin/Link columns in `show interfaces terse`, and established BGP peers. |
| Arista EOS | CLI prompts and errors, syslog severity, port status in `show interfaces status`, and line protocol state. |

All three recognize interface names, IPv4 addresses and prefixes, and common MAC address formats. Green marks healthy links or established peers, yellow calls out administrative state or warnings, and red marks operational failures and errors. Rules are based on documented command output, so output layouts from other device families or command variants can need adjustments. [Cisco IOS XE command reference](https://www.cisco.com/c/en/us/td/docs/ios-xml/ios/iproute_bgp/command/iproute_bgp-xe-3se-3650-cr-book.pdf) · [Junos interface reference](https://www.juniper.net/documentation/us/en/software/junos/cli-reference/topics/ref/command/show-interfaces-terse.html) · [Arista EOS Ethernet Ports](https://www.arista.com/en/um-eos/eos-ethernet-ports)

## Tab Commands

Right-click a Nexus terminal tab in the Terminal panel for these commands (plus **Go to Terminal Directory**, covered under [File Explorer → Directory Sync](file-explorer.md#directory-sync)):

- *Reset Terminal* — clears the visible screen while preserving scrollback
- *Clear Scrollback* — clears visible and captured transcript together
- *Copy All to Clipboard* — ANSI-stripped transcript of the session
- *Select Terminal Highlight Profile* — choose highlighting for this terminal

*What "ANSI-stripped" removes.* Copy All, transcripts, script output and macro trigger matching share one stripper. It removes CSI sequences including private-prefix and intermediate forms (Kitty keyboard, modifyOtherKeys, cursor shape), two-byte and `ESC`-plus-intermediate sequences (such as `ESC 7`, `ESC 8`, `ESC =`), and OSC/DCS/APC/PM/SOS strings ended by `ESC \` or the 8-bit ST (OSC also by BEL; a BEL inside the other strings is payload) and cancelled by CAN or SUB. A sequence split across two chunks of output is still removed whole: the result does not depend on where chunks split; an escape longer than 512 characters is text, and the payload of an unterminated control string is dropped until its terminator, giving up after 1 MiB and treating the rest as text.

After a session disconnects, Reset and Clear grey out; Copy All stays enabled so a run can always be captured for a ticket or chat.

## Session Transcript Logging

Automatically log clean terminal output (ANSI codes stripped) to files with configurable rotation, for SSH, telnet and serial sessions. Per-profile toggle (**Log session transcript** on the server and serial forms). Local Shell and Local Server output is not logged — use Copy All to capture a run.

Transcripts can include echoed secrets and device configurations. New transcript and diagnostic log files request mode `0600` on POSIX, even after rotation. Nexus requests `0700` for new log directories. Existing files and folders retain their permissions. On Windows, check the destination folder's access control list, especially on a shared drive.

Each output line has a **local receive timestamp by default**, including milliseconds and a numeric UTC offset:

```text
2025-01-15 09:00:12.345+10:00 [WARN] Connection interrupted
2025-01-15 09:00:14.678+10:00 [INFO] Connected
```

Choose **Transcript Timestamps** under [Settings → Logging](settings.md#logging), or set `nexus.logging.sessionTranscriptTimestamps` to `local` (default), `utc` (for example, `2025-01-14 23:00:12.345Z`), or `off` for clean output without per-line timestamps. Changes apply to newly opened sessions; disconnecting and reconnecting an existing terminal keeps that terminal's format. The session start/end markers keep their UTC timestamps in every mode.

The time records when Nexus receives the first output on a line, before the log's write buffer flushes; it is not the remote device's execution time. Lines split across chunks keep their first timestamp, and lines arriving together share a timestamp. Empty lines are timestamped too; a repeated CR before LF (`\r\r\n`) counts as one line ending. Partial lines and, by default, received CR/LF separators are preserved. Commands appear only if the remote terminal echoes them. The live terminal and Copy All output are unchanged.

**Transcript Line Endings** under **Settings → Logging** (`nexus.logging.sessionTranscriptLineEndings`) offers **Preserve** (default) and **LF**. LF converts received `\r\n` to `\n` in saved transcripts, including when the device repeats the `\r` before the `\n` (`\r\r\n`) and when the ending arrives in separate chunks; it keeps standalone `\r`, existing `\n`, and intentional blank lines. The choice applies to new SSH, telnet and serial sessions; reconnecting an existing terminal keeps its selected format. It changes only the saved transcript, gives the same line endings with timestamps on or off, and does not change live terminal output, Copy All, script/macro capture or diagnostic tracing. Any CRs still waiting for an LF are kept when the transport ends or the transcript closes.

The logging default, log directory and rotation limits are also under **Settings → Logging**. Timestamp prefixes count toward the file-size limit. **Terminal Output Trace** is a separate troubleshooting setting: it remains off by default and already records a UTC ISO timestamp on each diagnostic entry/chunk. Enable session transcripts for ordinary session records.

### Log folders and filenames

Set **Settings → Logging → Session Log Path Template** (`nexus.logging.sessionLogPathTemplate`) to organize new SSH, telnet and serial logs. It is a relative path beneath **Session Log Directory**, with a filename ending in `.log`. Empty keeps automatic filenames. Both `/` and `\` create subfolders on every platform.

For example, use root `D:\NexusLogs` on Windows or `/home/me/NexusLogs` on Linux and template `%G/%S/%S-%Y-%M-%D-%h-%m-%s-%t.log`. Profile **Switch1** in group **Canada/Core** could produce `Canada/Core/Switch1/Switch1-2026-11-03-09-08-07-006.log`. **Open Log Directory** opens the root.

| Token | Value |
| --- | --- |
| `%S` | Saved session/profile name |
| `%G` | Group/location hierarchy; omitted when empty |
| `%H` | Configured hostname; `unknown-host` for serial |
| `%P` | SSH/telnet port or configured serial device identifier; `auto` if unavailable |
| `%Y`, `%M`, `%D` | Four-digit year, two-digit month and day |
| `%h`, `%m`, `%s`, `%t` | Two-digit hour, minute and second; three-digit milliseconds |
| `%%` | Literal percent sign |
| `%ENVIRONMENT_VARIABLE%` | Variable from the machine running the extension |

Date tokens use one **local session-creation time**, independently of per-line timestamp mode. The opening profile/group/endpoint and filename remain fixed through reconnects and Smart Follow reattachments. Adjacent tokens work (`%S%Y`); reserved one-character tokens take precedence over one-letter environment variables. Values expand once, so percent characters inside them stay literal.

Environment variables also work in **Session Log Directory**: `%USERPROFILE%/NexusLogs` on Windows or `%HOME%/NexusLogs` on Linux/macOS. Put variables containing a root path there. Inside a relative template, environment values become a single safe filename component, like host/session/port values; group segments retain their hierarchy. Invalid filename characters are replaced, Windows device names protected and long substituted names shortened. Literal `.`/`..`, absolute paths, unsafe characters and symlink subfolders are refused.

Sessions get separate files: an existing filename, rotated generation or active reservation causes a suffix such as `Switch1-2.log`. A hidden `.nexus-transcript-reservations` folder beside the logs holds internal records while they are open; normal close removes the records. An interrupted host can leave one, safely making later sessions choose another filename. If a runtime template or variable is unavailable, Nexus reports the setting in its diagnostic console and uses an automatic filename; an unavailable root variable uses the default directory. Nexus Settings and import validation catch malformed templates. Changes apply to newly opened terminals.

## Keyboard Passthrough

Optionally pass `Ctrl+` key combinations (e.g. `Ctrl+B`, `Ctrl+N`) directly to the terminal for applications like vim, nano, and htop. Configurable per-key with 11 supported combinations.

Turn it on or off, and choose the keys, under [Settings → Terminal](settings.md#terminal).

Sessions opened from a saved Serial Profile can use an optional dedicated send box. While it is enabled, the native serial terminal displays received output and blocks direct typing and terminal-send keybindings. **Use Direct Terminal Input** restores them. [Dedicated send box](serial.md#dedicated-send-box)

## Appearance

Customize terminal font family, size, and weight. Import color schemes from MobaXterm INI files or configure custom themes with live preview. Open it with **Nexus: Terminal Appearance**.

## Unread Activity

Active SSH, telnet and serial sessions highlight unread terminal activity in the tree and prepend `●` to the terminal tab title until you focus that terminal again. See [Connectivity Hub](connectivity-hub.md).

## Related settings

[Settings → Terminal](settings.md#terminal) (open location, keyboard passthrough, highlighting) and [Settings → Logging](settings.md#logging) (session transcripts).

## See also

- [SSH and Telnet](ssh-and-telnet.md)
- [Serial](serial.md)
- [Local Shells](local-shells.md)
- [Local Servers](local-servers.md)
- [Macros](macros.md) — send saved text, or auto-trigger on terminal output
- [Scripting](scripting.md)
- [File Explorer](file-explorer.md#directory-sync) — follow the terminal's current directory
