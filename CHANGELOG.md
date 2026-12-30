# Changelog

## [2.8.335] — 2026-12-30

### Security

- Updated `fast-xml-parser` to 5.12.2 and `fast-xml-builder` to 1.3.4 to address [XML element injection](https://github.com/NaturalIntelligence/fast-xml-builder/security/advisories/GHSA-q9w2-6w9v-7wcf). The SecureCRT importer only reads and validates XML, so it never calls the affected writer.
- Updated `minimatch` to 11.0.31, `glob` to 15.0.20 and their dependencies to fix excessive CPU and memory use and cases where file searches could ignore exclusions. These packages run only during packaging and build cleanup.

## [2.8.334] — 2026-12-24

### Added

- The README now shows SSH connections, SFTP file management and port forwarding in action. [Browse all 30 demos](https://github.com/evdanil/vscode-NexTerminal/blob/main/docs/demos.md) by topic and follow each one to its feature guide.

## [2.8.333] — 2026-12-21

### Changed

- Updated the bundled SOCKS proxy library and the third-party components in the native Local Shell and TFTP/DHCP helpers to their latest compatible releases. No change in behaviour is expected.

## [2.8.332] — 2026-12-21

### Fixed

- **New File** now requests exclusive creation over SFTP. Folder and multi-item downloads preserve conflicting local files, folders and links even after **Overwrite All**.
- Running a script with a profile ID shared by several eligible sessions now asks which terminal to use.
- Closing a terminal while SSH opens a shell releases its connection lease. Shared tunnels follow the new transport after a channel-limit fallback.
- Failed host-list imports keep unsaved devices out of the live inventory and attempt to restore the previous stored lists. **Replace** stops before clearing profiles if a non-empty server list has no valid entries.
- **Replace** keeps unchanged tunnels visible to Stop and Restart. If a route or SSH endpoint changes under the same ID, it stops the previous listener.

### Security

- New session logs and transcripts request owner-only permissions on POSIX, including after rotation. Existing files and Windows permissions are unchanged.

## [2.8.331] — 2026-12-09

### Added

- **Get Started with Nexus Terminal** in VS Code walks you from your first shell to SFTP, tunnels, automation and inventory sync. Each step includes a short demo and buttons to try it. The feature guides also include captioned demos.

## [2.8.330] — 2026-12-06

### Added

- **About** below Settings in the Nexus sidebar shows the installed extension version, author and contact, with links to documentation and the Quick start guide.

## [2.8.329] — 2026-12-04

### Fixed

- **SSH ignores late auto-trigger macros (#372).** A trigger that fires after the connection drops or fails to open leaves the disconnect notice and scrollback available. Typing, pasting, and manually run macros keep their usual behavior, including Enter to close and R to reconnect after a disconnect.
- **Password profiles now follow the SSH server's offered authentication methods.** This lets Nexus answer a keyboard-interactive password prompt on devices that disconnect when they receive an unsupported SSH password request.

## [2.8.328] — 2026-12-03

### Fixed

- **A Smart Follow session is no longer disturbed by a late write failure from a port connection it has already lost (#367).** If a port was lost while text you typed, or a macro sent, was still being written to it, that write could fail only later. If Smart Follow had reattached by then, to the same port or a replacement, the failure disconnected the new, working connection ("Port … disconnected. Smart Follow is waiting…") and started another reattach, or printed a `[Nexus Serial Error]` notice under the new connection's output as if it had failed. If Smart Follow was still waiting for the port, the failure repeated the disconnect message or printed that notice after it. A write that fails on an earlier connection is now only logged. A write that fails on the current connection still disconnects it or shows the notice, as before.
- **An auto-trigger macro that fires after a Telnet session ends no longer closes the tab (#366).** A trigger matching a banner or prompt the device printed just before hanging up used to close the tab, taking the disconnect notice and the scrollback with it. Input you send yourself (typing, a paste, or a macro you run) still closes a disconnected Telnet tab, as before. While the session is connected, auto-trigger macros are sent as before.
- **A Local Shell's last output now arrives before its exit is reported, on Windows as a best effort (#368).** When a shell printed something just before exiting, the exit could be reported first: the tab closed before scripts and auto-trigger macros saw those last lines, and a shell that exited during startup showed its last words, often the reason it failed, below the `[Nexus Local Shell Error]` message instead of above it, and left them out of Copy All. The local PTY helper now holds the exit back, for a bounded time, until the shell's output has been forwarded. Local Server terminals run on the same helper and get the same fix. On Linux and macOS the exit is normally still reported at once. On Windows the helper cannot tell when a shell's output has ended, so it waits until no output has come for 200 ms: an exit is reported about 200 ms after the shell exits, and console output that comes later than that can still follow it. This timing has not been measured on Windows. A background process started from the shell that keeps the terminal open delays the exit by 200 ms, or by about 1 second while it keeps writing; on a normal exit, anything it writes after that is dropped with the closed tab. The wait never exceeds 5 seconds, even when VS Code is too busy to read the shell's output.

## [2.8.327] — 2026-12-03

### Fixed

- **SSH through HTTP CONNECT proxies no longer hangs when the proxy sends its success response together with the SSH server's banner.** The tunnel now preserves the banner and any following binary data until SSH takes over, including data received during authentication setup. This also applies to SFTP and port forwarding over these connections.
- **An HTTP CONNECT proxy that closes the connection before completing its response now fails the connection at once instead of leaving it hanging.** The error reads "HTTP CONNECT proxy closed the connection before completing its response"; before, the attempt never finished, because the proxy handshake timeout cannot fire once the socket has closed. If the proxy resets the tunnel after it opens but before SSH has started (while the login is still preparing, for example reading a key file), the connection now fails straight away with the reset error. If it closes the tunnel cleanly in that window, it fails with "The proxy closed the tunnel before SSH started". Both used to wait out the SSH handshake timeout (60 seconds by default) and report "Timed out while waiting for handshake".
- **SSH logins through a SOCKS5 proxy no longer time out when the proxy forwards the server's greeting together with its own reply.** When the proxy's success reply and the SSH server's identification line arrived in one read, the identification was lost and the login failed with "Timed out while waiting for handshake". This affected direct targets, jump hosts reached through a SOCKS5 proxy, and isolated-mode tunnels. A proxy that resets or closes the tunnel during login, before the SSH handshake starts, now fails the login at once with the socket error or "The proxy closed the tunnel before SSH started"; before, a reset was an uncaught error in the extension host and a close left the login waiting for the handshake timeout.
- **SSH terminals no longer show replacement characters (�) when a multibyte UTF-8 character is split across two network reads.** Accented letters, €, emoji and box-drawing characters now arrive intact in the terminal, the session transcript, the output log, scripts, auto-trigger macros and Copy All. If a connection drops in the middle of a character, the incomplete bytes show as a single � before the disconnect banner and never corrupt the first output after reconnecting with R.
- **Follow Terminal Directory and SFTP auto-refresh no longer miss a change in a directory whose name contains non-ASCII characters** when the name arrives split across two reads from the remote `inotifywait`; the real path is refreshed instead of a garbled one.
- **Port forwarding closes each forwarded connection at both ends together without cutting off data still in flight.** A client that resets or drops its connection now closes its forwarding channel at once, leaving other clients on the same shared connection running, and a channel the SSH server closes no longer leaves the client's connection half-open or blocks Stop. A connection closed normally is no longer cut short: Nexus keeps forwarding what the client sent while the server keeps accepting it, and gives up only after 2 minutes in which the server accepts nothing. It keeps sending the client what the server sent until the client hangs up, or for 30 seconds once nothing more can be sent. In isolated mode the client's SSH connection stays open until the server confirms the channel closed (at most 2 more minutes), and closes as soon as the server closes the channel. Applies to local, dynamic (SOCKS5) and reverse forwarding.
- **Local Shell and Local Server terminals no longer show replacement characters (�) when a multibyte UTF-8 character is split across two reads from the shell.** Accented letters, €, emoji and box-drawing characters now arrive intact in the terminal, scripts, auto-trigger macros and Copy All, and a non-ASCII error message from the local PTY helper is shown and logged intact. If the session ends while a character is still incomplete, its bytes show as a single � before the exit or error message instead of being lost.
- **Standard Serial and Smart Follow sessions no longer show replacement characters (�) when a multibyte UTF-8 character arrives split across two serial reads.** Output is now decoded across reads, so the terminal, session transcript, output log, scripts, auto-trigger macros and Copy All all receive the whole character. If the port is lost mid-character, the incomplete bytes appear as one � just before the disconnect message, and a Smart Follow reattach never inherits them.
- **An auto-trigger macro that fires after a Standard Serial port is lost no longer closes the tab**; only a key press does.

### Security

- **Importing a crafted SecureCRT session file can no longer stall the extension host.** `fast-xml-parser` (5.12.0 → 5.12.1), which checks a SecureCRT XML export before Nexus imports it, fixes a moderate denial of service in its attribute scanner (GHSA-7cfw-w2rf-f3jc): a long run of spaces before a stray `=` inside a tag was rescanned on every step, so checking took time proportional to the square of its length. An 80 KB file of that shape took about 16 seconds to check on 5.12.0, during which every Nexus terminal and command waited; on 5.12.1 it takes milliseconds. Earlier versions were also slow on this input. This corrects the 2.8.318 entry, which said the 5.12.0 update replaced the validator's attribute regex with a linear scanner: the new scanner was not linear for this input. Only a file you choose to import reaches it.

## [2.8.326] — 2026-12-01

### Added

- **Highlighting rules can use 256-colour and 24-bit colours (#356).** In **Nexus: Edit Highlighting Rules**, choose **Custom colour…** in a rule's **Color** list and type a code: `38;5;208` picks entry 208 of the 256-colour palette, `38;2;255;135;0` picks an exact RGB colour, and `30`–`37` / `90`–`97` still pick the 16 standard colours. The preview and the rule list show the actual colour. Unsupported codes, such as background colours or several codes at once, are rejected beside the field with the accepted forms, and the rule cannot be staged until it is fixed; use the **Bold** and **Underline** checkboxes for those styles. The same forms work in `settings.json`, which now flags an unsupported colour. Codes must be written exactly in these forms: a hand-edited value such as `031`, `31.0` or ` 31`, previously read as 31, is now reported as invalid.

### Changed

- **External credential providers are documented and tested on Node.js 22 and 24.** The Vault provider and 1Password guides previously named Node.js 20 or 22. Node.js 20 reached its end of life on 30 April 2026 and is no longer tested; point the provider's Executable at a Node.js 22 or 24 binary.

### Fixed

- **Highlighting no longer recolours text a program has already coloured with a 256-colour or 24-bit colour, and no longer skips text after a background colour.** A program's own colour such as `ESC[38;5;0m` or `ESC[38;2;0;0;0m` was read as a reset, so rules recoloured that text; a background such as `ESC[48;5;31m` was read as a foreground, so text after it was left unhighlighted.
- **The Highlighting Rules editor shows a rule's real colour when it is stored as a number.** A rule with a colour such as `"31"` in `settings.json` opened with the previous rule's colour still named in the **Color** list; it now opens with **Custom colour…** selected and the code in the field. The fixed **Custom SGR code 91** entry, which was bright red under another name, is gone, and the coloured dots in the **Color** list, which did not show, now appear.

## [2.8.325] — 2026-11-30

### Fixed

- **SSH typing no longer lags on devices such as Cisco IOS XE and NX-OS (#353).** Every typed character could wait an extra 40 ms or more for its echo, because the device acknowledged each keystroke only when its delayed-acknowledgement timer expired. SSH connections now turn off Nagle's algorithm (`TCP_NODELAY`), as OpenSSH and PuTTY do. This covers direct connections and connections through a jump host, SOCKS5 proxy or HTTP CONNECT proxy, and the SFTP and port forwarding that share them.

## [2.8.324] — 2026-11-25

### Fixed

- **Session transcripts treat a CR repeated before the LF (CR CR LF) as one line ending.** With timestamps on (the default), a second timestamp was written between the CRs, doubling each line even with **Transcript Line Endings** set to **LF**. With timestamps off, LF still left a CRLF in the file. No timestamp is written inside such an ending now, and LF saves it as a single LF. **Preserve** still keeps the received bytes, so an editor that breaks lines at a lone CR can still show an extra empty line. CRs not followed by LF and blank lines are kept. Applies to new SSH, telnet and serial sessions. Addresses #338.

## [2.8.323] — 2026-11-24

### Added

- **Device templates can set a Highlight Profile** for matched SSH and Telnet devices. Choose any saved profile, including your own rules or a customized preset, or choose **None** to turn off highlighting. Apply the template through inventory sync or use **Apply Device Template** on an existing folder.

## [2.8.322] — 2026-11-19

### Added

- **Quick Connect** now asks you to choose SSH, Telnet, or Serial. For a serial connection, select or enter a port and set its line parameters, then save it as a serial profile if you want to keep it.

### Fixed

- **Save Quick Connect as Profile…** is always searchable in the Command Palette. It saves the focused Quick Connect terminal or lets you choose one, and uses a distinct name from **Save DHCP/TFTP Settings as Profile…**.

## [2.8.321] — 2026-11-19

### Added

- **Quick Connect** opens a direct SSH or Telnet terminal from an address without creating a profile. Start it from the Connectivity Hub or the Command Palette. Use **Save as Profile…** from an opened terminal to create a regular network device profile with its connection settings.
- **Terminal highlighting presets** for Cisco IOS / IOS XE, Juniper Junos, and Arista EOS. Choose a preset in **Edit Highlighting Rules** to create an editable profile for interface states, prompts, routing status, and addresses.

### Fixed

- **Select Terminal Highlight Profile** now works from inside terminals in both the panel and the editor. The Terminal panel tab menu also targets the clicked terminal. Commands for a closed or multiply selected tab leave other terminals alone.
- Concurrent SSH connections to one address require trust for the exact host-key fingerprint each connection presents.

## [2.8.320] — 2026-11-19

### Fixed

- Restored SSH connections to older Cisco IOS devices that require `diffie-hellman-group1-sha1` with **Enable legacy SSH algorithms** selected. The credential parser could load the SSH library before its Diffie–Hellman compatibility code, causing `Unknown DH group` before login. If a Diffie–Hellman group still cannot be loaded, the failure is now recorded in the **Nexus SSH** output channel.

## [2.8.319] — 2026-11-12

### Added

- **Macro Newline for serial profiles** chooses what each newline in a macro sends to the device: **CR** (default, what pressing Enter sends), **LF** or **CRLF**. It is in the advanced settings of the serial profile form, applies to Standard and Smart Follow sessions, and covers macros run from the Macros view, Nexus: Run Macro, shortcuts (including from the Serial Send Box) and auto-trigger macros. Newlines inside variable values are converted too; a CRLF pair counts as one newline, a CR on its own is sent as is, and nothing is added at the end. A change applies to the next macro without reconnecting. It travels in backups and in Export for Sharing; an unrecognised value in an imported or stored profile is read as CR. The Serial Send Box keeps its own line-ending choice. Addresses #339.

### Changed

- **Serial auto-trigger macros now send each newline as CR by default.** They have always sent the macro's newlines as LF. They now follow the profile's Macro Newline, which defaults to CR, like manual macros. If a device relied on the old LF bytes, set its serial profile's **Macro Newline** to **LF**.

### Fixed

- **Macros run manually on serial sessions send Enter again.** Since 2.8.317, a newline in a macro run from the Macros view, Nexus: Run Macro or a shortcut reached a serial device as LF instead of the CR that pressing Enter sends, so a console that runs commands on CR could ignore them. Each newline is CR again, or the profile's Macro Newline when you choose another.

## [2.8.318] — 2026-11-12

### Added

- **Keep text after sending** in the Serial Send Box leaves the draft in place after a successful send, so a command can be repeated. The choice is remembered for all send boxes and is off by default.

### Changed

- **The Serial Send Box explains its line endings.** CR matches pressing Enter and is what most device consoles run commands on; choose LF or CRLF only when the device expects it, since a console that runs commands on CR may only echo LF-terminated text, or show an extra blank line with CRLF. The bytes sent are unchanged.

### Fixed

- **Macro shortcuts work while the Serial Send Box has keyboard focus.** `Alt+S` and assigned macro shortcuts previously did nothing there, although the serial guide said macros continued to work. They now send to that send box's own serial session, even when another terminal is active. On macOS, the Option character is no longer typed into the draft for a bound shortcut whose key is in its US-layout position. If that session is no longer available, nothing is sent. The Macros view and Nexus: Run Macro still send to the active terminal.

### Security

- **Dependency updates close one advisory in the SecureCRT importer and one in the packaging toolchain.** `fast-xml-parser` (5.10.1 → 5.12.0), which reads SecureCRT session files during import, fixes a low-severity quadratic CPU cost when scanning unterminated stop-node tags (GHSA-474x-hrwr-fgx4). The importer configures no stop nodes, so that path was not reachable; the extension now carries the fixed copy all the same, and the update also replaces the validator's attribute regex with a linear scanner. `@azure/msal-node` (5.3.0 → 7.2.1, via `@azure/identity` 4.14.1) fixes a high-severity issue in which the authorization-code flow could disclose parameters to an attacker-controlled endpoint (GHSA-xcx6-jx8p-x3h5). It reaches this repository only through `@vscode/vsce`, whose publishing uses a personal access token rather than that flow — build-time only, never shipped in the VSIX. `npm audit --omit=dev`, which covers every JavaScript dependency the extension ships, now reports no vulnerabilities.

## [2.8.317] — 2026-11-10

### Added

- **Serial Send Box** provides an optional per-session companion editor for composing text during continuous device logs. Use Send or Ctrl/Cmd+Enter with CR (default), LF, CRLF or verbatim text; Smart Follow retains the draft while waiting to reconnect. Closing the editor restores direct terminal input.
- **Transcript Line Endings** in Settings → Logging offers optional CRLF-to-LF conversion for new SSH, telnet and serial log files. Preserve remains the default; live terminals, timestamps, standalone CR/LF and intentional blank lines are unchanged.

## [2.8.316] — 2026-11-05

### Fixed

- **SSH Agent logins can fall back to password authentication**, including on Aruba CX switches that reject the agent keys. Nexus follows the server's offered methods, keeps keyboard-interactive authentication available, and can save a successful fallback password for the effective account, endpoint and route. Existing standalone server passwords are not reused as agent fallbacks. For connections through an SSH jump host, the fallback must be entered again after the jump connection changes or VS Code restarts. This applies to terminals, SFTP, tunnels and jump hosts.

## [2.8.315] — 2026-11-04

### Changed

- Selecting a TFTP or DHCP row no longer opens Quick Settings; use its gear or right-click menu instead.

## [2.8.314] — 2026-11-04

### Added

- **Select several profiles in the Connectivity Hub** to connect them together, and bulk-edit chosen settings on network device profiles while keeping each name and host.

### Changed

- Selecting a profile no longer opens an actions menu; use its row icon or right-click menu instead.

## [2.8.313] — 2026-11-03

### Added

- **Session transcripts include per-line receive timestamps by default**, using local time with milliseconds and a UTC offset. Choose Local time, UTC or Off in Settings → Logging → Transcript Timestamps; the selection applies to new SSH, telnet and serial terminals.
- **Session log folders and filenames support templates** using session, hostname, port, group/location, date/time and environment-variable tokens. Existing files and active sessions keep separate log files; leave the template empty to retain automatic filenames.

## [2.8.312] — 2026-11-03

### Fixed

- **Highlight profile names are included when you click Apply**, with renames accepted on Enter or when leaving the name field. Rename and profile creation focus and select the name; invalid names show an inline error without losing edits.

## [2.8.311] — 2026-11-03

### Fixed

- Saving highlight profiles with **None** as the global default no longer reports a false settings conflict. Save errors show the underlying reason when available.

## [2.8.310] — 2026-11-03

### Added

- **Named highlight profiles** let you maintain separate ordered rule sets, choose a global default, assign a profile or no highlighting to a saved connection, and change an individual running terminal's selection. Existing rules remain available, and profile settings travel with backups and shares.

## [2.8.309] — 2026-11-01

### Added

- **Serial profiles accept custom baud rates** alongside the common speed suggestions. Supported speeds depend on the adapter and driver.

### Changed

- Shortened the Marketplace description so it displays in full.

### Fixed

- **Active-terminal-only macro triggers keep working after editing macros and returning to the same terminal**, without switching terminal tabs. SSH, Telnet, Serial, and Local Shell now use VS Code's selected terminal consistently; opening an editor does not pause these triggers.

## [2.8.308] — 2026-10-31

### Fixed

- **Reveal in Explorer View no longer silently does nothing for scripts outside the workspace.** It explains the Explorer limitation and offers to open the containing folder in a new VS Code window, or open the script file. Scripts and folders inside the workspace are revealed as before.

## [2.8.307] — 2026-10-31

### Added

- **External credential programs can select a vault entry for each connection.** Opt in to connection variables in an auth profile's arguments and use the server's username as a lookup hint. Session approval covers the template and future values; older Nexus versions cannot safely read enabled profiles, so update installations and back up before enabling or downgrading.

### Changed

- **Additional details about behavior already shipped in 2.8.306:** SSH profile links that no longer resolve require repair or explicit unlinking; they do not fall back to dormant server credentials. Imports and sharing refuse unresolved links, and malformed external-profile imports fail before changing configuration. External Program profiles retrieve a username and password or unencrypted private key for each new authentication, including jump hosts; responses are not saved in SecretStorage. Inventory sources and device templates can assign them without running the program. Account labels omit dormant usernames, and Containerlab discovery and approval track external provider changes. Revoking session approval leaves established sessions open. Sharing retains external links but removes invocation details; recipients must configure them, and external-profile exports require Nexus 2.8.306 or later, or 2.8.307 or later when argument expansion is enabled. External authentication does not support Deploy SSH Key, IPMI credentials, dynamic username macro/URL tokens or arbitrary keyboard-interactive MFA.


## [2.8.306] — 2026-10-30

### Added

- **External vault credentials for SSH**, with session approval, bounded provider execution, shared terminal/SFTP/tunnel support, and configuration-only inventory assignment. Includes 1Password, HashiCorp Vault, AWS Secrets Manager and Azure Key Vault examples and guidance for assigning credential groups across a fleet. This publishes the feature described under 2.8.305 below; that release attempt was stopped before publication.

### Fixed

- **Cancelled or timed-out external providers cannot leave a same-process-group child running after the parent exits.** POSIX cleanup completes the required process-group escalation before releasing the attempt.
- **Vault example scripts package successfully on Open VSX.** Equivalent credential-field selection avoids a secret-scanner false positive without suppressing scanning or changing the provider response.
- **SSH integration tests use a valid deterministic OpenSSH fixture**, avoiding an intermittent upstream key-generator defect for Ed25519 public keys beginning with a zero byte.

### Security

- Update the development dependency `qs` to 6.17.1 through the dependency security update.

## [2.8.305] — 2026-10-25

### Added

- **External Program auth profiles retrieve a username and password or unencrypted private key for each new SSH authentication.** Configure the executable and literal arguments in Auth Profiles, review its exact invocation and allow it for the current extension-host session. Terminals, SFTP, tunnels and jump hosts share bounded execution and cancellation; results are never saved in SecretStorage. Inventory sources and device templates can assign the profile without running it. Account labels omit dormant usernames, and Containerlab discovery/approval tracks external provider changes. Revoke approvals from the editor or command palette; established sessions continue. Sharing preserves external links but removes invocation details for recipient configuration. External-profile exports require Nexus 2.8.305 or later; older readers are unsafe.

### Changed

- **SSH profile links that no longer resolve now require repair or explicit unlinking.** They no longer silently fall back to dormant server credentials. Imports and sharing refuse unresolved SSH links; malformed external-profile imports fail before changing configuration. External authentication does not support Deploy SSH Key, IPMI credentials, dynamic username macro/URL tokens or arbitrary keyboard-interactive MFA.

## [2.8.304] — 2026-10-24

### Added

- **SSH Agent logins find the agent themselves — including PuTTY's Pageant and the OpenSSH agent on Windows.** A server or auth profile set to SSH Agent used only `SSH_AUTH_SOCK`, which Windows does not set, so on Windows it had no agent at all. Nexus now looks on every connection: `SSH_AUTH_SOCK` when VS Code has it, then on Windows Pageant 0.75 or newer — found by the named pipe it opens for your user, whose name can change at every restart — and then the Windows OpenSSH agent pipe, served by the OpenSSH Authentication Agent service or another agent that provides it, such as 1Password. Only a Pageant pipe named for your Windows user name is used; if Pageant is running under another form of your name, as it can be for domain, Microsoft and Entra accounts, Nexus names its pipe — in the error, or in the **Nexus SSH** output channel when it uses the OpenSSH agent pipe instead — so you can enter it as a custom pipe. The new **SSH Agent** setting (`nexus.ssh.agent`) chooses Automatic, Pageant, OpenSSH Agent or a custom socket or pipe (`nexus.ssh.agentPath`) — on Linux, for example, when VS Code was started from a desktop launcher without `SSH_AUTH_SOCK`, or for PuTTY's Pageant run as `pageant --symlink`. It covers terminals, SFTP, tunnels and jump hosts, and the servers an inventory sync creates without an auth profile. Both settings are machine-specific: a workspace cannot set them and Export for Sharing leaves them out, so neither a repository nor a shared file can redirect your key signing. With SSH Agent selected, the server form and the auth profile editor say where the agent is chosen.

### Fixed

- **An SSH Agent login without a usable agent says so, and what to do, instead of "All configured authentication methods failed".** Nexus asks the agent for its keys before connecting: an agent that cannot be reached or does not answer within 5 seconds, or a Pageant or OpenSSH agent you chose that is not running, stops the connection with the agent's path and the fix. When no agent is found, or the agent holds no keys, the login still goes on to whatever else the server offers — on many network devices a keyboard-interactive password prompt, exactly as before. If the server then refuses the login before you have typed anything, the error explains the missing agent; a password or code you typed that the server refuses is still reported as a rejected login, with a note that no agent key was offered. A terminal's error offers **Open Agent Settings** and **Edit Server**, Test Connection offers **Open Agent Settings**, and the agent each login used is recorded in the **Nexus SSH** output channel.
- **Start Node and Stop Node on a Proxmox guest no longer report a failure when the task finished with warnings.** A start or stop whose PVE task completed but logged a warning — `WARNINGS: 1` in PVE's task list — showed *Failed to start "…": Unexpected response: Proxmox start of guest 112 failed: WARNINGS: 1.* although the guest was running, and the guest's row kept its old state. It is now reported as the success it is, with the number of warnings and the node whose task log holds them (*Proxmox reported 1 warning; see the task log on node pve1.*), and the status is re-checked as after any other start or stop. A task that failed still shows PVE's own message.
- **Open Web Console on a Proxmox guest now lets you sign in to PVE instead of ending on a 401.** It opened PVE's bare console page, which never shows a login: in a browser not signed in to PVE, the console failed with an HTTP 401 and nothing on the page led anywhere. It now opens the PVE web UI on the guest's **Console** tab — noVNC for a virtual machine, xterm.js for a container. If your browser is signed in to PVE, the console opens straight away; if not, PVE's login dialog comes first, and after you sign in PVE opens the guest's Console tab. With an OpenID realm on PVE before pve-manager 9.1.7 (PVE 7, 8 and early 9), the sign-in redirect drops the part of the address that names the guest, so you arrive in the signed-in UI and select the guest yourself. The address no longer carries the guest's name or node. This replaces two claims in the 2.8.222 notes: that the first open "may show PVE's login page" (it never did), and that a stopped guest opens PVE's own "not running" page (not yet confirmed for the Console tab).

## [2.8.303] — 2026-10-20

### Security

- **Dependency updates close one advisory in the SSH proxy path and one in the Local Shell sidecar.** `ip-address` (10.7.2 → 10.7.4) fixes a moderate denial of service in which one long string made `Address6` match a zone identifier in quadratic time (GHSA-rxp7-6hxx-x8q5). It is compiled into the extension through `socks`, which handles SOCKS proxying for SSH connections. `socks` gives `Address6` either an address Node has already accepted as IPv6 or one built from the 16 raw bytes of the proxy's reply, and neither can be the kind of string that triggers it, so the slow path was not reachable from a proxy or target address; the extension now carries the fixed copy all the same. `anyhow` (1.0.102 → 1.0.103), a Rust library in the Local Shell sidecar, fixes an unsoundness in `Error::downcast_mut` (RUSTSEC-2026-0190), which the sidecar never calls. `npm audit --omit=dev`, which covers every JavaScript dependency the extension ships, now reports no vulnerabilities.

### Changed

- **The installed extension is smaller: it no longer packages files it never reads.** Every JavaScript library the extension uses is compiled into its bundled files, except `serialport`, which the serial port sidecar loads from disk together with the libraries it needs. Separate copies of the SOCKS, DHCP, XML and JSONC libraries, the TypeScript type definitions of every packaged library, a build-time patch file and a search-tool configuration file were still packaged next to the bundles although nothing read them. They are gone: 197 fewer files, about 1.4 MB less on disk once installed and about 0.4 MB less to download. None of the extension's own code changed, and everything documented for scripts (`nexus.*`, `nexus.include()`, Node built-ins) works as before. The one visible effect is on scripts that import one of the removed libraries by its bare package name, such as `await import("jsonc-parser")`: that only ever worked because those copies happened to be packaged, was never documented, and now fails with a module-not-found error (`ERR_MODULE_NOT_FOUND`). A bare `import()` never looks in the scripts folder, so a script that needs a library should keep a self-contained copy (a single `.js` file) there and load it with `nexus.include()`.

## [2.8.302] — 2026-10-20

### Added

- **Sync deployed Containerlab nodes into SSH profiles.** Inspect a local or remote Linux lab with Host Binary, an installed disposable image, or an existing socket-mounted container. Discovery is bounded and approval-gated; it does not pull images or control nodes.
- **Choose an explicit direct route in Device Templates.** Template Proxy distinguishes *Not set* (leave the route unspecified) from *Direct* (choose a direct connection); source-managed **Automatic** restores the source route, while **Keep Direct** preserves a manual direct choice.

### Changed

- **Provider-neutral addressless refusals and summaries give actionable, accurate guidance.** They offer editing Host, Port and connection settings for a known reachable endpoint and recommend re-sync only if the source later reports an address. Duplicate and folder-connect notices no longer promise that an address or connection will appear.

## [2.8.301] — 2026-10-16

### Fixed

- **Remove Folder in the Macros view asks first when a folder holds only subfolders.** A folder with subfolders but no macro in any of them was removed without asking, and its subfolders silently moved up a level — to the top of the Macros view when the folder was a top-level one. It now asks, as it already did when a folder held macros, and the confirmation counts subfolders alongside macros, with real singular and plural (`It contains 3 macros and 2 subfolders — they will be moved to the parent folder.`; a folder holding a single macro now reads `It contains 1 macro — it will be moved to the root.` rather than `— they will be moved`). Nothing is deleted either way, and an empty folder is still removed without asking.

## [2.8.300] — 2026-10-16

### Fixed

- **Open Full Settings (the gear) in the Network Servers title bar asks which service.** It opened the full form of whichever service, TFTP or DHCP, you had clicked last, without asking, because VS Code hands a title-bar button the view's last-focused row. It now asks TFTP or DHCP; a service's right-click **Open Full Settings** still opens that service's form.

- **Remove Folder asks first when a folder holds only subfolders.** A folder with subfolders but no profile in any of them was removed without asking, and its subfolders silently moved up a level — to the top of the Connectivity Hub when the folder was a top-level one. It now asks whether to **Move to parent** or **Delete contents**, as it already did when a folder held profiles. The confirmation also counts subfolders alongside profiles, with real plurals (`It contains 2 subfolders and 3 items.` rather than `It contains 3 item(s).`). An empty folder is still removed without asking.

## [2.8.299] — 2026-10-16

### Fixed

- **New Folder in the Connectivity Hub title bar creates a top-level folder.** It created the new folder inside whichever folder you had clicked last, even after you clicked empty space, because VS Code hands a title-bar button the view's last-focused row. A folder's right-click **New Folder** still creates a subfolder there.

- **Add Profile (`+`) in the Connectivity Hub title bar no longer fills in a folder.** It pre-filled the form's **Folder** with whichever folder you had clicked last; it now opens with no folder, and a folder's right-click **Add Profile** still fills that folder in.

- **Sync Inventory Now in the Connectivity Hub's `...` menu no longer picks the source from the folder you clicked last.** With two or more inventory sources, it synced whichever source's target folder you had clicked last, without asking; it now shows the source picker. With a single source it syncs that source, as before. The sync icon and right-click entry on that folder still sync its source directly.

- **New Script and New Folder in the Scripts title bar no longer pre-fill a folder.** Both started the name with whichever folder you had clicked last (`cisco/`); they now start empty, and a folder's right-click **New Nexus Script** and **New Script Folder** still pre-fill that folder.

- **Start and Stop in the Port Forwarding title bar ask which tunnel.** Start started whichever tunnel you had clicked last, and Stop stopped it without asking, or did nothing at all when that tunnel was not running even though others were. They now show the tunnel picker and the running-tunnel picker; the buttons on a tunnel's own row still act on that tunnel.

- **New File, New Directory and Upload File in the File Explorer title bar use the directory the explorer is showing.** They wrote into whichever subdirectory you had last clicked or expanded; a directory's right-click entries still act on that directory.

## [2.8.298] — 2026-10-03

### Security

- **A dependency update closes four advisories in the packaging toolchain.** `brace-expansion` (5.0.9 → 5.0.12) fixes two high-severity denial-of-service issues from uncontrolled recursion on nested brace groups (GHSA-qhr7-859c-m2p7, GHSA-6j4f-fj2g-mc7p) and a moderate quadratic-time expansion (GHSA-q2hr-2g5m-vwhr). `markdown-it` (14.2.0 → 14.3.2) fixes a moderate denial of service in which linkify's two quadratic paths let a few hundred KB of Markdown block the event loop (GHSA-253c-mchw-3w2r). Both reach this repository only through `@vscode/vsce` — `brace-expansion` via `minimatch`, `markdown-it` as one of its own dependencies — build-time only, absent from the production dependency tree and never shipped in the VSIX. No extension code changed; the lockfile is the only edit.

## [2.8.297] — 2026-10-02

### Security

- **A dependency update closes ten advisories in the packaging toolchain.** `undici` (7.29.0 → 7.30.0) fixes two high-severity issues — a TLS certificate-validation bypass when `BalancedPool` dropped its connect options (GHSA-w293-vg96-wgc3) and a process-terminating error when a WebSocket server selected a subprotocol nobody requested (GHSA-rfgv-xxqx-mfg5) — plus five moderate and three low ones in its WebSocket, shared-cache, decompression, retry and dump code. It reaches this repository only through `@vscode/vsce`, via `cheerio` — build-time only, absent from the production dependency tree and never shipped in the VSIX. No extension code changed; the lockfile is the only edit.

## [2.8.296] — 2026-09-29

### Fixed

- **SSH, Telnet and tunnel starts are no longer cancelled by an unchanged save or Refresh.** A pending Connect or Start Tunnel compared the profile by object identity, so saving a server or tunnel without changes (or refreshing after another window wrote settings) silently cancelled it. Starts now compare only the fields the connection uses (address, port, protocol, user name, authentication method and key file as they end up after the linked auth profile is applied, so editing that profile also cancels, auth profile link, proxy or jump host including the jump host's own connection settings, and the like — not saved passwords or passphrases, which are used at the next login; a folder rename or notes edit does not count), like Serial and Local Shell. A real change or removal cancels with a visible notice. For a Connect the check runs once, just before the terminal opens; once the terminal is open (including during a password or verification prompt, or the Telnet dial) the session keeps the settings it started with and an edit applies at the next connect. A tunnel start is checked before the tunnel manager starts and again when it returns, so an edit during the registry check, the shared-mode login or the tunnel handshake stops the tunnel once the start returns. The notice offers **Retry** on the current settings when the profile still exists (Retry repeats the original action, such as Connect and Run Script; a macro's IPMI-gateway connect offers no Retry and says to re-run the macro; and a tunnel retry targets the same server, or reports it removed rather than starting elsewhere), and a cancelled tunnel start no longer registers briefly before being stopped. Each terminal connect attempt (the first and every **R** reconnect) now records the effective connection it is about to use, before it acquires a connection. The auto-start tunnel sweep compares that record with the current server, linked auth profile and jump chain and, if they differ (an edit landed after the attempt began, or no record exists), starts nothing and warns to close and reopen the terminal; a rename or other non-connection edit no longer blocks auto-start on an **R** reconnect. Pooled connections are now retired synchronously with the in-memory edit, before the save finishes, so a reconnect in that window cannot reuse a connection built from the old settings. A Refresh (or a reload after another window saved) now retires the connections of hosts whose settings changed, and their jump riders, the same way, and an edit followed by an **R** reconnect no longer repeats the handshake or password prompt once the save lands. A change to the server, its linked auth profile or its jump chain that is made and then reverted while a start is pending still cancels it (the connection may have authenticated with the intermediate value). A saved proxy password is now stored per proxy endpoint (server, proxy type, host, port and user name) instead of per server, so a password entered for one proxy can never be sent to another, including while an edit is still being saved, and a rolled-back edit finds its own proxy's password untouched. Existing passwords are moved to the new keys when Nexus starts; the password of a proxy a server has left, or of a server that was deleted, is removed once the change is saved (a Replace import that brings a server back on the same proxy keeps it). Deleting a server, or Complete Reset, removes every proxy password stored for that server id, including for a stored row that no longer validates, and a failed proxy edit that is rolled back keeps the old proxy's password. Editing or removing a jump host (or editing its auth profile) now also retires the pooled connections of the servers that connect through it, without closing live sessions, so an **R** reconnect or new tunnel builds a fresh connection over the current route instead of reusing one made through the old jump host.

- **Kitty keyboard, modifyOtherKeys, cursor-shape and save/restore-cursor sequences no longer leak into captured text.** The shared ANSI stripper now follows the ECMA-48 CSI grammar (`<` `=` `>` `?` parameter prefixes and intermediate bytes such as `ESC[2 q`) and removes two-byte forms like `ESC 7`, `ESC 8`, `ESC =` and `ESC >`, plus terminated DCS/APC/PM/SOS strings. Copy All, session transcripts and script `waitFor`/`expect` matching no longer show fragments such as `[>4;2m` or `[=5u`, so end-anchored prompt patterns match after vim, fish or neovim output, even when a sequence (including a terminal title) is split across two chunks: Copy All, transcripts, script output and macro trigger matching each strip the same text however the output is split into chunks: an unfinished escape is held until the next chunk, an escape over 512 characters is text, and an unterminated OSC/DCS/APC/PM/SOS payload (Sixel, Kitty graphics, XTGETTCAP) is dropped until its terminator or an aborting ESC, giving up after 1 MiB. An SSH reconnect and a Smart Follow reattach start each of them from a clean slate, so an escape the lost connection or device left unfinished cannot swallow its replacement's prompt. Private-prefix CSI ending in `m` (such as `ESC[>4;m`) is no longer mistaken for an SGR reset by the highlighter.

- **A share no longer hands over a shell command.** Custom Local Shell profiles (their shell path and arguments run the moment the profile opens) are left out of Export for Sharing and skipped by a share import, and both messages count them and say to use Add Local Shell Profile. A VS Code-profile one still travels, without a shell path or arguments.

- **Shared tunnels no longer act on their own.** A tunnel from a share arrives with Auto-start off, no listener address (loopback until you choose one in Edit), a loopback-only remote bind address and no login in its browser URL, on export and on import; the import message counts the tunnels it changed.

- **Delete All Data clears Terminal Appearance and the Local Shell auto-trigger acknowledgement.** Imported colour schemes, the selected scheme and the font choice are removed and an open panel refreshes; it also clears remembered view state and dismissed hints (collapsed folders, follow-terminal-directory, macro hint), other open windows that observe the reset (a reset-generation counter) reload instead of writing stale collapsed-folder or appearance data back at their next action; a write already in flight, or one that starts before the reset reaches that window, can still land until it is reloaded. Follow Terminal Directory stays on in memory there until toggled or reloaded. The confirmation and completion message both say what is kept: the terminal colours and font already written to VS Code user settings, trusted host keys, scripts and logs stay.

- **A duplicate id in a share no longer overwrites a record.** The first server or auth profile under an id that passes validation lands; a later one in the same file is skipped and counted instead of replacing it and being counted as imported.

- **A serial open that timed out no longer leaves the port held.** When a port took longer than the 10 s RPC budget to open (Windows Bluetooth COM ports, slow USB-serial drivers), the tab reported "Connection failed" but the sidecar kept waiting on the native open and, once it finished, held the port under a session nobody owned, so every later Connect and Smart Follow poll failed with "busy" until a window reload. The sidecar manager now sends a cancel to the sidecar that owns the abandoned open (never spawning a new one), and the sidecar closes the port and frees its session ID as soon as the open completes. If the port still cannot be released after about 30 s of retries, a warning names the port and offers Reload Window.

- **An unreadable reverse-bind reservation file no longer stops the extension loading.** A corrupt, empty or non-fence file in the cross-window fence directory is now logged and ignored instead of failing every registry read, and is deleted once it is more than 30 seconds old. A file that cannot be read is retried and, while under 30 seconds old, makes the registry read fail so a live reservation is never hidden; once stale it is ignored and deleted. Registry storage errors no longer fail activation, and the background sync timers no longer raise unhandled rejections.

- **Stopping a tunnel no longer fails when the cross-window registry cannot be updated.** The failure is logged after local teardown, so server and tunnel removal complete instead of stopping partway. A reverse tunnel's reservation is still published before Stop returns when storage allows; if it cannot be, a one-time warning says another window may collide on that port and what to do.

- **Orphaned temporary reservation files are cleaned up.** Temporary files left by a host killed mid-write are removed once older than 30 seconds.

- **A malformed provider host no longer downgrades or re-points an already-synced server.** When a device's primary or alternate console endpoint host, or the endpoint for a server's saved protocol, was rejected (invisible character, embedded whitespace), an owned server was blanked to an addressless placeholder, or its alternate address was promoted into `host`, and the plan claimed the device had lost its console. The device is now skipped like a malformed port: the server is left untouched and the plan says `has an unusable host and was skipped`. New devices still arrive as addressless placeholders. The host normalizer's own warnings now travel as engine warnings instead of provider notices.

- **An ended or dropped SSH login no longer deletes a valid saved password or passphrase.** Closing or reconnecting a terminal while it connects, a connection that closes cleanly before login finishes, and a dismissed verification-code prompt were all read as a server rejection because their messages contain the word "authentication". They now carry their own error type, and a saved password is now cleared only when the server rejects it, and a saved key passphrase only when it fails to decrypt the key. A connection that drops mid-login is reported as a connection failure — in the terminal and in Test Connection and Copy Details — without a password prompt.

- **Port-forwarding guide no longer says concurrent jump-host password prompts dismiss each other.** Since 2.8.280 they appear one after another.

- **Serial, Telnet and Smart Follow terminals reset interactive modes on disconnect, and a focus or mouse report no longer closes a dead tab.** The reset that SSH ran now lives in one shared sequence used by all four remote terminals (Smart Follow also repeats it before reattaching, ahead of the new device's output). It additionally turns off alternate-scroll (wheel-to-arrow-keys), bracketed paste and application cursor/keypad modes and shows the cursor, so a same-tab SSH reconnect no longer starts with a hidden cursor or wrapped pastes. The alternate screen is still left alone so the last frame stays readable. In a disconnected Serial or Telnet tab, terminal-generated focus, mouse and color-scheme reports and up/down arrow sequences (wheel scrolling in an alternate screen) are ignored; a real key still closes the tab.

- **Disposing an SSH lease while its standalone fallback is still connecting no longer drops other sessions or leaks a connection.** A pooled lease that fell back to its own connection (channel-limited device or stale transport) released its pooled reference a second time if it was disposed mid-connect, which could close the shared transport under another live terminal. The pooled reference is now released once, and a fallback that finishes after disposal is closed instead of being used.

- **The Session-terminal IPMI hint no longer disappears when an `ipmitool` command has a substitution or heredoc in its arguments.** A macro such as `ipmitool -P "$(cat ~/.bmcpw)" sol activate`, or one with a here-string, heredoc or `$(...)` redirect target, now gets the editor hint and the send-confirmation note again; a dynamic command word, a heredoc body and text after an unparsed substitution are still left alone. The detector also accepts `command -p --`, `time -p --`, `nice -5` and the sudo `-r`/`-t`/`-c`/`-a` value options (and their long forms).

- **A large inventory sync no longer holds the config lock for thousands of sequential keychain deletes.** The add-time clearing of leftover saved credentials (three keys per added server) and the delete-prune credential cleanup now run up to 16 servers at a time. An add-time clear that fails still aborts the whole sync with nothing applied, and the apply still waits for every clear to settle.

- **Re-registering a disposed inventory provider object now says what to do.** The rejection is unchanged (a form or prompt may still hold the old object), but the error now tells the provider author to register a new provider object, and the public API contract says the same.

- **A script's unawaited wait now ends with the run.** A `waitFor` / `expect` / `waitAny` still pending when a run completed, failed or lost its worker (a `Promise.race` loser, a call the script never awaited) kept its timer and the run's output buffer for its whole timeout, then wrote a stray `← timeout` line to the "Nexus Scripts" channel after `end:`. Every ending now cancels pending waits, and a wait posted just before the run ended is refused.

## [2.8.295] — 2026-09-28

### Fixed

- **Interactive terminal mode reports no longer leak after an SSH disconnect.** Disconnect cleanup now clears color-scheme and focus reporting as well as mouse and Kitty keyboard modes, so a reconnected terminal does not print terminal protocol replies when switching tabs.

## [2.8.293] — 2026-09-26

### Fixed

- **Addressless inventory servers drop stale console-port ownership on restore.** Backup and share imports now clear contradictory host and port ownership stamps on addressless records so a later sync can fill the existing server. Replace keeps locally saved credentials when an imported placeholder's port normalizes to the same endpoint.

## [2.8.292] — 2026-09-26

### Fixed

- **Inventory sync and status refresh skip unsafe endpoint hosts.** The same host boundary rejects invisible (including U+2800 Braille Pattern Blank), control and whitespace characters in synced endpoints and live console status before healing persisted addresses, while provider prose keeps valid emoji sequences and combining marks.

## [2.8.291] — 2026-09-26

### Fixed

- **Cancelling a shared proxy password prompt stops its waiting logins.** Each login receives the same cancellation error without sending an empty password to the proxy. A later connection asks again.

## [2.8.290] — 2026-09-26

### Fixed

- **Reverse tunnel binds stay reserved across VS Code windows while cancellation is uncertain.** A hidden registry reservation blocks another window from requesting the same SSH route and remote port until cancellation succeeds or the retired transport closes. During extension shutdown, retired transports are closed and a close confirmed within two seconds is cleaned up before the host exits; unconfirmed reservations become stale after about 30 seconds.

## [2.8.289] — 2026-09-26

### Fixed

- **Pending serial and Local Shell starts respect profile changes.** A serial port that opens after its profile is removed or edited is closed before becoming a session. A Local Shell waiting at an auto-trigger confirmation is cancelled when its profile changes. Both paths explain the cancellation and offer a retry when the profile still exists; serial retry waits for the stale port to close, and a failed close offers a window reload. A cancelled serial script launch ends its pending wait promptly.

## [2.8.288] — 2026-09-26

### Fixed

- **Closing the last terminal releases an active credential prompt.** A server-password, proxy-password or key-passphrase prompt tied to an abandoned SSH connection is canceled so other queued credentials can proceed. A shared prompt stays open while another connection still needs it.

## [2.8.287] — 2026-09-26

### Fixed

- **Session IPMI hints recognize more shell command forms.** The send confirmation and Macro Editor now recognize `ipmitool` after supported `sudo`, `env`, and `nice` options, including `nice --`, and when a redirection touches the executable. They no longer mistake a `>|` redirection target or an option-looking word after an `env` assignment for a command. These hints still only describe where the command will run; they do not change how macros execute.

## [2.8.286] — 2026-09-26

### Maintenance

- **CI strictly checks test types.** The separate no-emit test type-check now runs in CI. Test fixtures and mocks were corrected to satisfy their contracts; extension behavior is unchanged.

## [2.8.285] — 2026-09-26

### Fixed

- **Inventory provider registrations keep their checked identity.** A third-party provider changing its `id` or display name after registration no longer strands its registration, breaks Add Source, or changes the name and shape shown in source forms, lists and trust checks. A new registration is needed for an intentional change.

## [2.8.284] — 2026-09-26

### Fixed

- **Inventory sync keeps console addresses on one transport.** When a hand-entered host or port keeps a server on telnet while the source begins preferring SSH, the sync-owned address half now follows the telnet endpoint. A fully sync-owned server still moves its host, port and protocol to SSH together.

## [2.8.283] — 2026-09-26

### Fixed

- **Addressless imported servers retain their settings on their first addressed sync.** Storage load and backup/share import now remove contradictory console address stamps from a placeholder while preserving its origin and other fields, so a newly reported address fills the existing server instead of producing an invalid record that disappears after reload.

## [2.8.282] — 2026-09-26

### Fixed

- **Inventory endpoint hosts are normalized before sync.** Provider hosts are trimmed so displayed addresses match ownership checks. Empty hosts or hosts with invisible, control, bidi or embedded whitespace characters are ignored with a warning; affected devices can remain as addressless placeholders instead of storing unusable connection targets.

## [2.8.281] — 2026-09-26

### Fixed

- **Retained BMC and alternate hosts are explained during inventory sync.** Show Warnings now names a hand-entered IPMI/BMC or alternate host when the source reports a changed address, including adoption and addressless BMC servers. It offers a set-field remedy only when the reported value can be entered unchanged.

## [2.8.280] — 2026-09-26

### Fixed

- **Concurrent SSH authentication prompts no longer dismiss each other.** Server and proxy passwords, key passphrases, and keyboard-interactive verification prompts wait their turn, including when different servers or credentials need separate answers. A timed-out connection drops its queued verification prompt. A delayed failed login also leaves a newly saved replacement password or passphrase intact.

## [2.8.279] — 2026-09-26

### Fixed

- **Reverse-tunnel Stop no longer waits indefinitely for an unresponsive SSH server.** Nexus waits about one second for remote-listener cancellation, then completes local cleanup so server, inventory, and folder removal can continue. When cancellation is unconfirmed, it retires the shared SSH transport and holds replacement starts on that route and port until cancellation succeeds or the transport closes.

## [2.8.278] — 2026-09-26

### Fixed

- **Session IPMI hints recognize commands instead of mentions.** The send confirmation and Macro Editor now share a command-position check: a quoted mention, comment, or `sudo -u ipmitool` username no longer looks like a command, while `/usr/bin/ipmitool` does. Nested shell forms the check cannot place get no hint. The local credential suggestion now handles a simple quoted `-U` username containing a semicolon. This corrects the 2.8.273 entry's blanket claim that quoting never receives that suggestion; other complex quoting remains excluded. Without the checkbox, local `ipmitool -E` may prompt for a password when authentication needs one.

## [2.8.277] — 2026-09-26

### Fixed

- **Tunnel startup and disconnect cleanup.** A shared tunnel uses one SSH login when a client arrives during startup, and another start request waits until the tunnel is announced. A closed shared connection releases its jump-host lease. Canceling one credential prompt for several isolated clients now shows one tunnel error notification for that group.

## [2.8.276] — 2026-09-26

### Fixed

- **Bulk profile deletion closes its live connections.** Delete All Data and Replace import now close sessions and stop tunnels for removed servers, serial profiles, Local Shell profiles and tunnel profiles. Replace keeps runtime for profiles restored with the same id; cleanup happens outside the config mutation lock so a slow tunnel cannot block unrelated edits. Confirmations disclose the closures.

## [2.8.275] — 2026-09-26

### Fixed

- **SSH reconnects reset Kitty keyboard modes.** A disconnect now drains the active screen's Kitty keyboard-mode stack and clears its flags alongside mouse tracking, before reconnect guidance appears. The visible screen and scrollback remain intact, and late output from the old SSH connection is still ignored.

## [2.8.274] — 2026-09-26

### Fixed

- **SSH disconnects release terminal mouse capture.** Disconnecting disables mouse-tracking modes in the terminal while preserving the screen and scrollback. Late output from the old SSH stream is ignored, including during reconnect.

## [2.8.273] — 2026-09-25

### Fixed

- **IPMI macro credential guidance is conservative.** A local-terminal send confirmation suggests **Provide IPMI credentials** only for one simple bare `ipmitool` command with `-E` and a whole IPMI profile token. It does not infer behavior from wrappers, scripts, quoting, shell operators, substitutions, attached or clustered option words, `--` option termination, multiple lines, or an `-E` directly following another single-letter option, where `-E` may be that option's operand. It gives no suggestion when `-a`, `-P`, `-f`, or `-A NONE` changes the password source or disables authentication. The gateway note remains command-independent: it appears only when a gateway route reaches a configured gateway session with the checkbox on and says Nexus does not send the stored password to that session. With no IPMI Gateway configured, the route falls back to a local terminal where the checked box can supply the environment. When authentication is enabled and no password is otherwise available, `ipmitool` may prompt on the gateway.

## [2.8.272] — 2026-09-25

### Fixed

- **Nexus Settings now recommends the Rust network server engine, matching the Rust default and Node fallback.**

## [2.8.271] — 2026-09-25

### Fixed

- **Profile-scoped macro triggers now follow their server, serial, or Local Shell profile through Share Export and import.** If the target profile is not included or does not import, all of the macro's trigger settings are removed instead of remaining tied to the sender's ID.

## [2.8.270] — 2026-09-25

### Fixed

- **Malformed JSON import rows no longer abort Nexus config imports halfway through.** Share imports skip and count non-record auth profiles, servers, tunnels, serial and Local Shell profiles, and macros; backup imports do the same for inventory sources and macro-list rows. Remaining valid rows import and the completion message reports the skipped entries. Secret macros intentionally omitted from a share are not counted as malformed.

## [2.8.269] — 2026-09-25

### Fixed

- **A shared-mode tunnel stopped while it is logging in now releases its SSH lease.** A shared tunnel logs in again when a client arrives after its connection has dropped. Stopping the tunnel before that login finished left the connection it produced attached to the stopped tunnel, logged in until VS Code closed — and, with connection multiplexing on, holding the server's shared connection open long after it should have closed as idle. The stopped start now releases its lease as soon as login completes; the pooled connection remains available to other users and follows its normal idle policy.
- **A refused reverse tunnel now releases its SSH lease.** When the server refused the tunnel's remote port — already in use, or remote forwarding not allowed — the start failed, but the connection it had logged in with stayed open until VS Code closed, and with connection multiplexing on it kept the server's shared connection from ever entering its idle policy. The failed start now releases its lease, leaving the pooled connection available to other users and subject to the normal idle policy.

## [2.8.268] — 2026-09-25

### Fixed

- **Share exports and imports now carry only explicitly approved profile fields.** Shared records are rebuilt from typed per-model allowlists in both directions, so unknown or hand-added fields stay out and a new model field needs an explicit sharing rule before compilation succeeds. Intended portable fields and their existing transformations remain intact; settings continue to use their separate portable-preferences allowlist.

## [2.8.267] — 2026-09-25

### Fixed

- **A server an inventory sync adds no longer picks up a password saved for a deleted server.** A synced server's identity comes from its device, so a device whose server was deleted gets the same identity when it comes back — and on Proxmox a different guest can come back that way, because Proxmox gives a deleted guest's ID to the next new one. A sync set to delete removed servers deletes their saved password, passphrase and proxy password after removing them, and if that failed — the system keychain refused, or the window closed mid-sync — the next server under that identity inherited them: switched to password authentication, it sent the old password to its host without asking. A sync now deletes any credential saved under a server's identity before adding the server, whatever its address, so a returning device starts without saved credentials, like any new server; if they cannot be deleted, the sync stops with nothing applied and says so. Servers that are updated or adopted keep their credentials, and auth profiles are not affected.

## [2.8.266] — 2026-09-25

### Fixed

- **Replace import no longer hands a saved password to a server that comes back at a different address.** Replace removes your servers and re-creates the file's under the same ids, and the passwords this machine had saved for a server stayed behind under its id. A file the backup seal cannot check — a backup from before 2.8.243, a hand-written file, a backup with its encrypted part removed — could therefore bring a server back pointing at another host, and your saved password went there on the next connect. A server's saved password, key passphrase and proxy password are now kept only when the file brings it back with the same host, alternate host, port, username and proxy — and, for a server reached through an SSH jump host, with every jump host on the way unchanged too. Otherwise they are deleted, and the import's summary says how many servers that affected. An import that stops partway with an error clears the saved passwords of the servers it had already removed. A renamed or moved server at the same address keeps them, passwords a backup carries are still restored, and Merge is unchanged.

## [2.8.264] — 2026-09-25

### Fixed

- **Export for Sharing no longer moves machine-local settings to another host.** Share files now include only explicitly allowlisted portable preferences. Host-trust and connection-isolation choices, logging capture/retention/privacy settings, SFTP background-watch behavior and resource/safety limits, script and macro automation/resource controls, directory paths, bind addresses and interfaces, all Network Servers settings, and Local Servers restart defaults are omitted. Share import applies the same policy again, so an older or hand-edited file cannot overwrite the recipient's values. Encrypted backup and restore are unchanged.

## [2.8.263] — 2026-09-25

### Fixed

- **Connect and Run Script… on a serial profile no longer misses what the device prints as the port opens.** Nexus read the script file before it started watching the new serial session, so output that arrived in that moment — boot messages from a device still starting up, say — never reached the script, and a script waiting for it timed out. The script now sees the session's output from the moment it opens, as it has on SSH and Telnet servers since 2.8.258. While the port-open response is pending, Nexus retains at most 64 KiB or 256 data chunks; if that bound is exceeded it drops the oldest chunks, and a single chunk larger than 64 KiB is discarded. A port usually prints nothing as it opens, so scripts that press Enter for a first prompt behave as before.

## [2.8.262] — 2026-09-25

### Fixed

- **A sync warns when it keeps a hand-set address and reads a different value on the endpoint for the server's protocol.** Since 2.8.189 a host or port you typed yourself — onto a placeholder, or over the address a sync gave a server — is kept by later syncs, and the one way to hand it back to the source is to set it to exactly what the source reports. Nothing told you what that was: when a device later reported a different address, the sync kept yours without a word. When a sync keeps a host or port you set and reads a different address for the server's protocol, its warnings now name both — *"web-01": kept your host 10.0.0.5; the source now reports host 10.0.0.9 — set the host to that to let the source manage it.* — behind **Show Warnings** in the sync confirmation, or **Show Details** on the warning a sync with nothing to change shows. A reported host stays visible in sanitized form; when its text is changed for display, the warning says, `The displayed host was sanitized; setting it as shown will not hand the field back.` It includes a host in the set-value remedy only when warning flattening followed by the edit form's Host trim leaves the displayed value equal to the raw value the sync compares; a port can still be named independently. If the sync reads the other protocol's endpoint instead, no warning names that address, because setting it would not hand the field back. The server itself is left as you set it. An address you replaced while the source still reports the one the sync gave you is not repeated on every sync; the warning appears when the sync reads a different value for the server's protocol. An address typed onto a placeholder, or kept from a sync before 2.8.189, has no record of what the source reported before, so each different value is new and its warning repeats on every sync that reads an endpoint for the server's protocol until you act. The notice shown when you type an address onto a placeholder now says where the source's address will appear.

## [2.8.261] — 2026-09-25

### Fixed

- **A third-party inventory provider with a malformed config field is refused when it registers, not when you open its source form.** Nexus did not check four of the members an extension registering its own inventory provider can give each config field. A `placeholder` or `description` that was not text, a number for example, made **Add Inventory Source** and **Edit Inventory Source** fail with an error as the form opened. A `required` or `advanced` flag that was not `true` or `false` was read loosely, so `advanced: "no"` put the field under **Advanced options** and `required: "no"` made it mandatory. Registration now refuses such a provider, and the error names the field and the member. Its sources then behave as those of any provider that is not installed, until the extension is fixed.
- **A third-party inventory provider can no longer break the source form, Sync or the credential check by changing its field list after it registers.** Nexus checked a provider's config fields when it registered and then went on reading the provider's own list. A list that passed the check could still fail later, in the source form, in **Sync Inventory Now**, or in the check that runs before a source's saved credentials are handed to a provider, through code the extension controls or through an edit it made after registering. Nexus now keeps its own copy of the fields, taken as they are checked, and everything reads that copy. So the fields a provider registers with are the ones Nexus shows, saves against and compares with what you confirmed. A registry refuses the same provider object a second time, including after disposal, so a new schema requires a new provider object and registration and cannot replace the copy an open form or trust prompt holds. Only the members the field contract defines are kept, and a select option keeps only its label and value. The four built-in providers are unaffected, and none of their sources is asked to confirm its credentials again.

## [2.8.260] — 2026-09-25

### Fixed

- **Logging in to a server several times at once asks for its password once.** With no saved password, logins that happened together — isolated-mode tunnel clients, such as a browser opening several connections at once, or terminals with connection multiplexing off — each opened their own password prompt. VS Code shows one prompt at a time, so each new prompt dismissed the one before it, and that login failed as if you had cancelled. They now share one prompt and your answer. A password is shared only between logins to the same server, user and address, reached the same way: servers that use one password auth profile are still asked once each, and a login that reaches the server another way while you are typing — through another proxy, or a new connection to its jump host — is asked again, since a password typed for one machine is never sent to another. Behind a jump host with connection multiplexing turned off, each login still asks for the server password on its own; save the password there, or keep multiplexing on for the jump host. If a waiting login's connection to the jump host is replaced while you type, that login fails with a message to connect again instead of sending your password over the new connection. A private key's passphrase is shared the same way, and across every server that uses one key auth profile. Cancelling the prompt cancels every login waiting on it, and a password that was rejected, or that you chose not to save, is asked for again at the next login.

## [2.8.258] — 2026-09-25

### Fixed

- **Connect and Run Script… on an SSH or Telnet server no longer misses what the host sends first.** Nexus read the script file before it started watching the new session, so a host that answered at once — a Telnet device's login prompt, a fast shell's first prompt — could arrive in that moment, and the script never saw it. The script now sees the session's output from the moment it opens. Other ways of running a script are unchanged: they see only output that arrives after the run starts.

- **The *Wait for prompt then send* script template now logs in over Telnet, where the login prompt it waits for actually appears.** It was set up for SSH sessions but waited for `login:`, which an SSH session never shows — Nexus has already logged in before a script can run — so every run timed out. It now runs on Telnet sessions and answers a `Username:` (Cisco IOS) or `login:` prompt with your username — or, on a device that asks only for a password (a Cisco line password), goes straight to the password. It asks you for the password in a masked input box, stops rather than send an empty one if you cancel, then turns off paging. Start it with **Connect and Run Script…** on the Telnet server, which now hands it everything the device sends from the moment the session opens. Started on a Telnet terminal that is already open, a script sees only what arrives after it starts, and this template does not press Enter for a fresh prompt the way the others do, because at a `Password:` prompt an empty line is a failed login attempt — so there it sends nothing and stops, and says why. The new **Starter templates** section of the scripting guide describes all four templates. Scripts already created from the old template are not changed.

## [2.8.257] — 2026-09-25

### Fixed

- **Removing a folder with Delete contents no longer leaves its Local Servers running.** The profiles were deleted, but a running Local Server kept running with no row left to stop it from. Each is now stopped before its profile is deleted, exactly as deleting the profile on its own does. The same goes for the folder's other profiles: an SSH or telnet session (with its tunnels), a serial session or a Local Shell no longer stays open on a profile that is gone, and the passwords and passphrases Nexus saved for the deleted servers are deleted with them instead of being left behind. The confirmation now says that Delete contents closes open sessions and, when the folder holds a Local Server, that it stops the running ones; if a server cannot be disconnected cleanly, a warning says so and offers **Reload Window**.

## [2.8.256] — 2026-09-25

### Fixed

- **The scripting guide and the script types now describe a script in a Remote-SSH, WSL or Codespaces window correctly.** In an ordinary remote window Nexus runs on the remote host, and a script there is an ordinary file on that host. The guide said such a script refuses `\` in a `nexus.fs` path and loads `./Lib.js` and `./lib.js` as two modules on a Windows host. In fact a `\` follows that host's rules, and on a Windows host the two spellings are one module, as they are on a Windows desktop. Both behaviours belong only to a script whose URI is not `file:` — a `vscode-remote:` script, which is what Nexus sees when `remote.extensionKind` makes it run on your local machine in a remote window, or a script on a file system another extension provides. The guide's `FileTooLarge` entry and the types' note on `err.sizeBytes` contrasted a local file with a remote file system in the same way; in an ordinary remote window you get the local answer, and both now say so. The corrected types replace the copy in your scripts folder the next time you run a script. Scripts behave exactly as before.

## [2.8.255] — 2026-09-25

### Fixed

- **A third-party inventory provider with a malformed filter-key list is refused when it registers, not when you add a template rule.** Nexus did not check the list of filter keys (`attributeKeys`) that an extension registering its own inventory provider declares. A list written as one comma-joined string (`"role,site"`), or one holding something other than text, made adding a template rule, or editing a rule's filter, in **Edit Template Rules** fail with an error before the Rule Filter box opened. Registration now refuses such a provider, and the error tells its author what is wrong, naming the entry when one is. Its sources then behave as those of any provider that is not installed, until the extension is fixed. Blank and repeated keys are still accepted: neither breaks anything, and a blank key is left out of the lists the box shows. A list that passes is read once, at registration: Nexus keeps its own copy, so changes the extension makes to the list afterwards are not picked up. The four built-in providers are unaffected.

## [2.8.254] — 2026-09-25

### Fixed

- **Delete Script works in remote windows, and says what will happen to the file.** Under Remote-SSH, WSL and Dev Containers there is no Trash for a script to go to, so every delete failed with an error that offered no way forward — while the confirmation, since 2.8.247, said the script would be moved to the Trash. There the confirmation now asks once whether to delete the script permanently, and does not mention the Trash; the same goes for a script on a file system another extension provides. On your own machine the script still goes to the Trash, and if the Trash cannot take it, Nexus says why and offers **Delete Permanently** behind a second confirmation, as VS Code's explorer does. Deleting a script that was already deleted outside VS Code now says it is already gone and refreshes the Scripts view, instead of reporting a failure.

## [2.8.253] — 2026-09-25

### Added

- **Export for Sharing now carries your inventory sources, as a cache of the servers they synced.** The file includes each source, the servers it synced — placeholders with no address included — the device templates its rules use, and your saved filters, so a colleague gets the tree you see rather than a pile of servers no source will ever update. The servers arrive already belonging to their source, so the recipient's first sync updates them in place: no adoption question, no second copy of every device. Nothing secret travels. A source leaves behind its saved token or password, any login typed into its URL, when it last synced and the record of which folders its syncs created. A NetBox, EVE-NG, Proxmox or GNS3 source also arrives with **Allow a Self-Signed or Mismatched Certificate** turned off, an EVE-NG, Proxmox or GNS3 source without its status poll interval, and an EVE-NG or GNS3 source without your provider login — the recipient decides those for themselves. Usernames become `user`, as they always have on a share. Auth profiles still travel without their passwords and key files, and a key profile your source or its device templates linked arrives unlinked from them and from the servers they synced — without a key file it cannot log in — so the recipient gives it their own key file, or picks another profile, and links it on the source. The import's notification asks the recipient to add their own credentials in **Edit Inventory Source** — or, for a source that uses none, such as a GNS3 server without authentication, to review it there — with a button that opens it. A source set to delete servers whose device disappears arrives set to move them to `_orphaned` instead, and the notification says so: the recipient's credentials may see less of the source than yours, and their first sync must not delete what it merely cannot see. A source that already exists on the recipient's machine is added a second time rather than merged. Someone on a version before 2.8.253 gets the servers without their sources — the servers show as synced but never sync — so ask them to update first.

### Fixed

- **Importing a shared file now strips what Export for Sharing strips.** A hand-edited or older share file could still bring in a server's key path and login, a Local Shell profile's startup command — which runs the moment the profile opens — with its working directory and environment variables, the identity of the sender's serial adapter, or a folder for your session logs. An import now clears them just as an export does. A file written by Export for Sharing in 2.8.243 or later contains none of them and imports exactly as before; an older one arrives without the Local Shell environment variables it still carried.

## [2.8.252] — 2026-09-25

### Fixed

- **The Rule Filter box lists the keys your source actually has.** Adding a template rule showed NetBox's keys (`role, site, location, rack, tenant, status, platform, tag, name`) on every source, so on an EVE-NG, Proxmox or GNS3 source it offered keys that the same box then flagged as never matching. It now lists the keys that source's provider reports, with an example that works on every source (`name=core-*`). `name` is always listed, there and in the *Known keys* list a mistyped key shows, since every source accepts it — a provider that did not declare it used to get a list without it, or an empty one. A key a third-party provider declares with anything beyond plain letters, digits, `_`, `.` and `-` is listed percent-encoded (`a+b` as `a%2Bb`), which is how it has to be typed; a key that is only whitespace, or that cannot be encoded at all, is left out of the list.

- **Saved-filter hints name the field on the form in front of you.** On EVE-NG and GNS3 sources the **Saved Filter** hint and the *"Type a Device Filter first"* warning pointed at a Device Filter those forms do not have; they now name the **Lab Filter** or **Project Filter** the form shows. **Manage Saved Filters** no longer offers a NetBox query (`role=core-switch&site=syd`) as its example — a saved filter can be copied into any provider's filter field — and its empty state names the sources whose forms have the **Saved Filter** picker (NetBox, EVE-NG and GNS3 — a Proxmox source has no filter field) instead of pointing everyone at a Device Filter.

## [2.8.249] — 2026-09-25

### Fixed

- **Giving an addressless server a console address by hand no longer warns of a revert that does not happen.** The notice said the next sync would turn the server back into a placeholder unless the device had an address by then. It does not: an address you type is yours, and syncs keep it. The notice — now an information message rather than a warning, since nothing is lost — tells you what actually happens: syncs and status refreshes leave your address as you set it, and a device that later reports a different one does not replace it. The source takes the host or the port back only once an inventory sync finds it reporting that exact value; a device that never reports an address, such as an HTML5/VNC-only EVE-NG node, leaves it yours for good.
- **The Proxmox token hints say where Sys.Audit goes.** The **API Token** and **Include Cluster Nodes** hints named Sys.Audit without its path. It has to be granted on the root path `/`, where the cluster status read checks it; a grant on `/vms`, beside the guest privileges, lets the token pass **Test Connection** and still import nodes without addresses. The warning a sync shows when that read fails and the partial-status warning of **Refresh Inventory Status** now say the same — the first no longer suggests that a token holding Sys.Audit anywhere means the cluster just did not answer.
- **The "No matches found" row points at a button that exists.** Its tooltip said to run "Nexus: Filter Connectivity Hub", which is not a command anywhere. It now names **Clear Filter**, the button in the Connectivity Hub title bar while a filter is active.
- **The tunnel form's Create new server… opens a Network Device Profile form.** It was the last place still titled "Add Server Profile" (and editing a server said "Edit Server Profile"); both now use the name every other entry point gives this profile.
- **Setting descriptions cover everything the setting applies to.** Session transcripts are written for telnet sessions as well as SSH and serial; highlighting and its rules apply to telnet and Local Server output too; **Open Location** decides where every Nexus session terminal — SSH, telnet, serial, Local Shell and Local Server — opens, not only SSH and serial ones; and the scripts' default wait timeout is also used by `poll`, which never waits less than its `every` interval. The Settings panel's copies of the transcript and timeout descriptions say the same.
- **Smaller wording fixes.** The **Open File Explorer on first connection** hint now lists **Run Macro on Server…** among the connections it does not run for. The one-time notice before a Local Shell with auto-trigger macros now counts telnet among the terminals **Disable Globally** switches auto-trigger off for. The unread-activity marker is documented for telnet sessions too, which have always had it.

## [2.8.248] — 2026-09-25

### Fixed

- **A restored jump-host IPMI macro is no longer told to tick the wrong checkbox.** Restoring a backup or importing macros turns **Run on** back to *This machine*, so a restored **IPMI SOL console (via jump host)** runs its `ipmitool … -a` command locally. Its send confirmation used to open with "tick Provide IPMI credentials" — which can never help, because `-a` makes ipmitool ask for the password itself and never reads the credentials that checkbox supplies. On a server with an **IPMI Gateway** set, the confirmation now points only at **Run on → The server's IPMI gateway**, the setting that actually puts it back. The same wrong hint no longer appears when the shipped jump-host macro runs on this machine because its server has no IPMI Gateway set. More generally, the hint now appears only when something in the macro would read the password from the environment: ipmitool with `-E`, a command that uses `IPMI_PASSWORD` or `IPMITOOL_PASSWORD` itself, or another command that uses the IPMI tokens. An ipmitool command using `-P`, `-f`, `-a` or no password option is no longer told to tick the checkbox, which would change nothing for it. The macro editor's hint for an ipmitool command left on *Session terminal* no longer tells every such command to tick the checkbox either: it now says the checkbox is for `-E`, and that with `-a` ipmitool asks for the password in the terminal.

## [2.8.247] — 2026-09-25

### Fixed

- **Quick Run on a focused Local Server terminal now shows the session picker.** Scripts can't drive a Local Server terminal, but the inline **▶** in the Scripts view took it as the script's target anyway, then did nothing and showed no message. It is now treated like a plain terminal. And if a run is ever handed a session that closed before the script could start — a server whose shell exits the moment **Connect and Run Script…** opens it, say — an error now says the script did not run, instead of nothing happening.

- **A finished script can no longer act on the terminal, and its dialogs no longer outlive it.** A script that completed or failed kept running in the background, so a `setTimeout` it left behind, a `poll` it hadn't waited for, or code it had left waiting on a dialog could still send text to the terminal after the run had ended and released its input lock and macros — even into the next script's run on the same terminal. Everything a script leaves running now ends with its run. When a run ends — you stop it, its session drops, or the script finishes without waiting for its `prompt` — an open `prompt` box now closes. VS Code gives extensions no way to close a `confirm` or `alert` dialog, so one of those can still be on screen after its script has ended; answering it now does nothing, and a notification says your answer was ignored.

- **Delete Script no longer warns "This cannot be undone."** The script is moved to the Trash, and the confirmation now says so.

- **Your changes to `jsconfig.json` in the scripts folder now stick.** Nexus rewrote that file on every script run whenever it differed from its own copy, silently undoing your edits — or replacing a `jsconfig.json` that was in the folder before Nexus was. It is now written only when there is none; delete it to get the bundled copy back. An unedited copy written by Nexus 2.8.0–2.8.2 is still replaced with the current one, which fixes the "'await' expressions are only allowed…" error those copies raise in script files. `types/nexus-scripts.d.ts` is still Nexus's own file and is still replaced when a new version ships.

- **The New Script templates now work on an already-open terminal and on Cisco devices.** A script only sees output that arrives after it starts, so the templates' first wait — for the prompt already on screen — timed out. Each template now waits briefly for its first prompt and presses Enter only if none came, which works both on a terminal that is already open and under **Connect and Run Script…**, where the first prompt usually arrives just after the script starts. The three templates that send Cisco commands now wait for a prompt with no trailing space (`Router#`), which they could never match before, and **Capture command output** turns off paging first so its output doesn't stop at `--More--`. No template names a variable `prompt` any more, which hid the `prompt()` dialog for the rest of the script, and **Basic command** explains `@allow-macros` inside its header — the only place Nexus reads it — instead of suggesting you uncomment a line in the script body, where it did nothing.

- **The `waitFor` example in the script types no longer ends with a top-level `return`**, which the editor marks as an error in a script file. The corrected types replace the copy in your scripts folder the next time you run a script.

- **When a script refuses the session it was started on, the error names that session.** It said "the focused terminal is …" even when **Connect/Open and Run Script…** had started the run on the session it had just opened.

## [2.8.246] — 2026-09-25

### Fixed

- **Isolated-mode tunnels now go through the server's jump host or proxy.** A tunnel in isolated mode (one SSH connection per client) connected straight to the server's Host and ignored its **Proxy** setting — SSH jump host, SOCKS5 or HTTP CONNECT. So it failed where the server can only be reached through that proxy, or, worse, reached the server by the direct route the proxy was set up to avoid. It now takes the same route as the server's terminals and shared-mode tunnels. Each client still gets its own connection to the server, and a jump-host hop underneath it is shared through [connection multiplexing](https://github.com/evdanil/vscode-NexTerminal/blob/main/docs/ssh-and-telnet.md#connection-multiplexing), as a terminal's is. When the proxy needs a password you haven't saved, clients connecting at the same time share one prompt. Shared mode, the default, was not affected.

- **A tunnel client that disconnects while its connection is still being set up no longer leaves it open.** Logging in can take a while — a jump host, a password or 2FA prompt. If the client disconnected, or the tunnel was stopped, before that finished, the SSH connection — or, in shared mode, the channel opened for that client — was left open when it did. It is now closed as soon as it finishes, releasing its hold on any jump-host connection too.

## [2.8.245] — 2026-09-25

### Fixed

- **A macro's auto-trigger cooldown can now be set to 3 seconds, and the Macro Editor shows the default a macro will actually use.** The **Trigger Cooldown** field always showed 3, whatever `nexus.terminal.macros.defaultCooldown` was set to, and saving a 3 stored nothing, so the macro followed that setting instead. With the setting at 10, a macro you had set to 3 ran at 10. The field is now empty for a macro without its own cooldown, with the setting's current value shown in it as `Default: N`. That value updates if you change the setting while the editor is open. A number you type, from 0 to 300, is kept as that macro's own even when it equals the default, and clearing the field puts the macro back on the setting. A number outside 0–300 is now refused with a message instead of being quietly clamped when the macro runs. Macros saved earlier with the field at 3 have no cooldown of their own stored, so they keep following the setting as before. To pin one of them to 3, type 3 and save.

## [2.8.243] — 2026-09-24

### Fixed

- **An Encrypted Backup now carries your Local Server profiles, saved TFTP/DHCP profiles and trusted SSH host keys.** All three were left out, so a machine rebuilt from a backup came back without them. A Local Server's environment variables — where tokens and passwords tend to live — are stored in the password-protected part of the file rather than beside the profile, and so are the trusted host keys, which also means nobody holding the file without the password can plant a host key for Nexus to trust. The environment variables of your Local Shell profiles, which used to sit in the readable part of the file, now go in the protected part too; a backup made by an earlier version still restores them, though an earlier version restoring a backup made by this one brings those profiles back without their variables, because it does not know where to look. Restoring with **Merge** adds what is new and keeps what you already have. Where the backup trusts a different key for a host than this machine does, the key you already trust is kept and the import summary says how many hosts that affected — quietly swapping it would hide exactly the change the host-key warning exists to catch. **Replace** swaps in the backup's Local Servers, TFTP/DHCP profiles and host keys, stopping any Local Server it removes first. A restore never starts anything: Local Servers come back stopped, and a TFTP/DHCP profile is not applied to your live settings until you load it. A backup made by an earlier version has none of these in it, and restoring it leaves yours untouched, with Replace too. **Export for Sharing** still leaves all three out: they describe this machine, not something a colleague can use.

- **A backup can no longer be edited to steer your saved secrets somewhere else.** The readable part of an Encrypted Backup — every profile's name, host, command and settings — sat beside the encrypted part joined only by an id, so anyone holding the file could, for instance, point a server at another host or a Local Server at another program and have a restore hand the saved password or the protected environment variables to the rewritten record. A backup made by this version records a fingerprint of its readable part inside the encrypted part, and an import that finds the two no longer match is refused before anything changes. Backups made before this version carry no fingerprint and import as before.

- **Replace no longer empties a collection it cannot restore.** If a backup's Local Server, saved TFTP or saved DHCP profile list had entries but none that could be imported, Replace deleted yours and restored none. It now refuses and names the list, before deleting anything.

- **Export for Sharing no longer includes a Local Shell profile's environment variables.** It already left out the profile's working directory and startup command, but kept its variables — and any token in them — in a file meant to have its credentials stripped. The profile itself is still shared.

- **Delete All Data now deletes Local Server profiles and saved TFTP/DHCP profiles too, and its warning says so.** It used to leave both behind while its warning listed everything it would delete. It now also stops the TFTP and DHCP services before deleting anything — a service left running would have kept serving its old configuration after the settings describing it were reset — and stops each running Local Server just before removing its profile. Trusted SSH host keys, script files and session logs are still left in place.

## [2.8.242] — 2026-09-24

### Changed

- **Every feature now has its own guide.** The README had grown into one long page trying to be both the Marketplace listing and the manual. It is now a short overview — a quick start and one line per feature — and each line links to that feature's guide; the full list is the [documentation index](https://github.com/evdanil/vscode-NexTerminal/blob/main/docs/README.md). Every guide was checked against what the extension actually does as it was split out, and the statements that turned out to be wrong are corrected in the guides and below. The extension itself is unchanged.

### Fixed

- **The Proxmox API-token recipe now gives you a token that works, holding only the rights Nexus uses.** If you set up a Proxmox source by the earlier walkthrough, check your token against the new one. That recipe created a token for a `nexus@pve` user it never created, so its first command failed with "no such user"; where the user did exist, the recipe granted it nothing, and PVE never lets a privilege-separated token do more than its user — so unless you had given the user rights yourself, the token passed **Test Connection** and then synced no guests at all. It also granted the built-in `PVEVMUser` role, which carries console, backup and CD-ROM/cloud-init rights Nexus never uses, lets the token read and write files inside every VM through the guest agent on PVE 9, and lacks VM.Monitor on PVE 8, so VMs imported with no address. The recipe now creates the user and gives the user and the token the same custom role holding exactly VM.Audit, VM.PowerMgmt and VM.GuestAgent.Audit (VM.Monitor on PVE 8), with Sys.Audit granted on `/` — where the cluster status endpoint checks it, not `/vms` — only for cluster-node import. See the [Proxmox VE guide](https://github.com/evdanil/vscode-NexTerminal/blob/main/docs/inventory/proxmox.md).

### Corrected

Four statements in earlier notes were wrong. Those entries are left as published, because a changelog is a record rather than a draft — the corrections belong here instead.

- **Allow a Self-Signed or Mismatched Certificate does not bypass VS Code's proxy.** 2.8.190 said that with the option on an EVE-NG source's "connection is made directly and **does not use VS Code's `http.proxy` setting**", and 2.8.191 said the same of NetBox ("with it on the connection is made directly and **does not use VS Code's `http.proxy` setting**, so a proxied source can start failing for reasons that have nothing to do with the certificate"). Neither was true. With the option on, requests still go through VS Code's proxy resolution, `http.proxy` included, unless `http.proxySupport` is `off` — and certificate checking stays off for that one source behind a proxy too. If a proxied source stops connecting after you tick the option, the proxy is not the reason.
- **Session transcripts do not record Local Server output.** 2.8.207 said a Local Server's "Output lands in an ordinary Nexus terminal, so highlighting, scrollback capture, Reset / Clear Scrollback / Copy All and session transcripts all work on it." All of that works except session transcripts, which are written for SSH, telnet and serial sessions only; use **Copy All** to capture a run.
- **The Proxmox token recipe was not least-privilege.** 2.8.219 said "The walkthrough ships a least-privilege API token recipe". The walkthrough it shipped granted the built-in `PVEVMUser` role and never created the user the token belongs to — see **Fixed** above for what that did and what replaces it.

## [2.8.241] — 2026-09-24

### Fixed

- **A script that catches a timeout or a dropped connection can now read the details it was promised.** On a `Timeout` error, `err.pattern`, `err.timeoutMs` and `err.elapsedMs` were always `undefined`, and so was `err.sessionId` on a `ConnectionLost` — the values sat under an undocumented `err.extra` instead, so a handler like the one in the scripting guide printed "timed out on undefined after undefinedms". They are now on the error itself, as documented, and `err.extra` is gone; a script that worked around the bug by reading `err.extra` should read the fields directly. `err.elapsedMs` is also now the time the call actually waited for `waitAny` and `poll`, as it already was for `expect`, instead of a copy of the timeout.

- **Scripts run on a Telnet session get the right `session` details.** `session.targetId` was `undefined` on a Telnet session; it is now the server's id, the same as on SSH. `session.type` was already `"telnet"` there, and the editor's script types now say so, so `session.type === "telnet"` no longer shows as an error.

- **Typos in a script's header are reported instead of silently ignored.** An unknown tag (a misspelt `@lock-inputs`, say) or a repeated field (only the first `@name` counts) now writes a warning to the **Nexus Scripts** Output Channel when the script starts. The script still runs.

- **Autocomplete and hover help in script files now match what scripts actually do.** The corrected type definitions replace the copy in your scripts folder the next time you run a script. `poll`'s `send` is a string only — a function was never accepted and made `poll` fail — and its `every` and `timeout` are optional, with their real defaults. `lookback` is described as it works: the first wait already sees everything received since the run started, and output printed before the run started is out of reach whatever the `lookback`. The `macros` calls return promises, `waitAny` and `poll` are documented as throwing on timeout, and `ConnectionLost` is documented as interrupting waits only.

## [2.8.239] — 2026-09-24

### Fixed

- **A source whose live status is refused no longer shows its last state as if it were current.** When the extension answering a source's provider id declares a different shape from the one the source was configured against, the status refresh skips it without reading its credentials. Until now the source's rows kept whatever running/stopped state they last had — and since that refusal does not clear by itself, a node that had since stopped could keep its green dot indefinitely, with nothing to tell it apart from a fresh reading. The rows now drop their state and show none, on the background poll (still silently) and on a manual **Refresh Inventory Status** (whose warning is unchanged). One consequence to know about: **Start Node** and **Stop Node** are only offered on a row whose state is known, so they disappear from those rows until the refusal ends. Confirming the change through **Sync Inventory Now** (the command the warning names) or **Edit Source** ends it — a completed sync brings the state straight back, an Edit Source save on the next status refresh — and **Open Web Console** stays available throughout.

## [2.8.238] — 2026-09-22

### Added

- **GNS3 joins NetBox, EVE-NG and Proxmox as a built-in inventory source.** Point an inventory source at a GNS3 server and its projects become folders, its nodes become servers on their own telnet consoles, running nodes light up the tree, and Start/Stop works the way it does for an EVE-NG node. Both API generations are supported from one source — GNS3 2.2, where HTTP authentication is off by default and the credentials are optional, and GNS3 3.x, where they are required — with the generation detected on connect rather than configured. Closed projects are imported too, rather than skipped: a GNS3 server lists their nodes deliberately, and since most projects sit closed most of the time, skipping them would leave the tree nearly empty. Their nodes arrive stopped and addressed from the project's saved topology, and because GNS3 reassigns console ports when a project opens, a later sync (or the per-source status poll) replaces a port that has moved. Nexus never opens or closes a project during a sync, and refuses Start on a node in a closed project naming the project rather than opening it — opening one can start every node in the lab, rewrite the project file on disk and reassign every console port in it. Console addresses reported as `0.0.0.0` or loopback, which is what a default install reports, are resolved to the host the source was configured with; a **Console Host Override** covers NAT and port-forward setups.

- **Import the servers you already have from `~/.ssh/config`, keys and all.** **Import…** gains an **SSH Config File…** row, and `Nexus: Import from SSH Config` sits beside the MobaXterm and SecureCRT shortcuts in the Command Palette. Each `Host` block becomes a profile named after the alias you already type, carrying its `HostName`, `Port` and `User` — and a block with an `IdentityFile` arrives as **key authentication with the key path filled in**, because an ssh config is the canonical key-based config and importing those hosts on password auth would have prompted every one of them for a password you never set. `Include` directives are followed the way `ssh` follows them — textually, so a fragment's settings land on the `Host` block that included it — and a missing file, a real cycle or a chain nested deeper than sixteen levels costs you that include rather than the rest of the file. Repeated `Host` blocks for one alias merge the way ssh merges them, keeping the first value seen for each setting rather than dropping the later block. `IdentityFile none`, which is ssh's way of saying the host has no key, imports on password auth instead of looking for a file called `none`, and a backslash-escaped space in a path is honoured rather than cutting the path in half. The picker opens in `~/.ssh` and filters on nothing, because the file it exists for has no extension.

  Not everything in a config is a host, and what is left out is counted rather than quietly dropped: defaults blocks (`Host *`), negated patterns, and `Match` blocks, whose conditions only mean something while connecting. Nor is everything expandable — `%h` and `%%` are, and a host whose address still holds a `%p`, `%r` or `%C` after that is skipped instead of being imported as an address that can never resolve. The same rule applied to an `IdentityFile` costs only the key: that host imports and prompts for a password, and the confirmation says how many did.

  **Importing twice is safe.** A host already in Nexus at the same address, port and username is skipped rather than added again, so the file can be re-imported as it grows. That matters more here than for a hand-made MobaXterm export: this file lives at a fixed path, has a permanent palette command, and Nexus offers it to you once by itself.

- **That offer, once.** The first time Nexus starts on a machine with a `~/.ssh/config` it can actually import something from, it says how many hosts it found and offers to import them. It is shown at most once ever — whatever you answer, including closing it without answering — and it names `Nexus: Import…` in the same sentence, because it will not come back to remind you. "Something to import" means something you do not already have: hosts already in Nexus are subtracted before the count, so upgrading with your fleet already in the tree does not spend your one offer on a notification that leads to "nothing to import". It stays quiet when there is no config, when the config holds only defaults blocks or unresolvable includes, and when anything at all goes wrong reading it: this runs while the extension is starting, and nothing it does can slow that down or break it.

- **Picking an ssh config in the wrong importer now says so.** "Host List File…" used to read `Host lab` as a spreadsheet row and create a server named `lab` whose address was the literal word `Host`. Nexus now recognizes the file and offers to import it as an SSH config in one click — with "Import as Host List Anyway" still there for the rare list it guesses wrong about — and the reroute works in every direction, so a MobaXterm INI picked in the SSH Config importer is named and offered to the right branch too.

### Fixed

- **A server imported from an SSH config can no longer vanish on the next window reload.** A `Host` block that names no `User` takes the login name you are running as, exactly as `ssh` does — but on a machine where that cannot be determined (a container whose user id has no account entry, with no `USER` set in the environment) there is no name to take, and the profile was created with an empty username. Nexus stores such a row happily, and connects with it for that session; the check that runs when the window next loads its configuration does not accept it, and drops it with no message anywhere. You would import a dozen hosts, use them all afternoon, reload the window, and find them gone. Importing an SSH config now asks once for a default username when there is no local one to use, naming how many hosts it will apply to, and cancelling that prompt — with Esc or with a blank answer — cancels the import instead of writing the rows the prompt exists to make valid. A `User ""` line, which is an empty answer written out longhand, counts as no user too.

- **A `ProxyJump` host no longer imports as a direct connection with nothing said about it.** An SSH config entry that reaches its host through a bastion carries a `ProxyJump` line, and the importer does not translate it — so the profile arrives pointing straight at an address that is usually private and unreachable, and every connection attempt times out with nothing to explain why. Nexus has jump hosts of its own, so the confirmation now says how many hosts are affected and where to set one afterwards (**Proxy → SSH Jump Host**, then **Jump Host Server**). Translating `ProxyJump` itself is still to come: a jump target that is another alias in the same file needs a rule about what it maps to, which is a design decision rather than a correction.

- **The confirmation's counts now describe the hosts it is about to import, not every host in the file.** Re-import a config while the one host whose `IdentityFile` Nexus cannot expand is already in your tree, and the modal said "1 host will use password auth" about a host it was skipping. Both the password-auth count and the new ProxyJump count are taken over the rows that will actually be written.

- **Lines the SSH config parser could not read now have a way to see them.** A bad `Port`, or an `Include` that could not be followed, was counted and then discarded. The confirmation names how many lines could not be parsed and offers **Show Skipped Lines** — the same button the host-list importer has, opening the same scratch document without importing anything. It appears only when there are such lines. It deliberately does not claim to explain the separate "wildcard or unsupported skipped" figure: a `Host *` defaults block is not a line that failed, and there is nothing there to repair.

- **Proxmox is now findable by name from the Command Palette and the marketplace listing, as NetBox and EVE-NG already were.** Proxmox shipped as a built-in inventory source but was never added to the wording of the entry points that name them: the *Add Inventory Source* command title, the Command Center's welcome view, the extension description and the marketplace keywords all still read "NetBox, EVE-NG". Because the Command Palette matches on command title, typing "proxmox" there matched nothing at all, which reads as the feature not existing — the precise outcome the "name every shipped provider" rule was written to prevent. The rule had a test, and the test passed, because the list it checked against was written by hand and nobody extended it. That list is now derived from the providers themselves, so a provider that ships is named wherever providers are named, whether or not anyone remembers — all four surfaces, the description and the keywords included, rather than the two the first version of the fix reached. The four places in the README that quote the command title as a step to run were updated to match, including the first step of the Proxmox walkthrough itself. The same now holds for the import formats: the description advertised only MobaXterm and SecureCRT for a release that also ships the SSH config importer, and the keyword list named neither it nor anything a user searching for it would type.

## [2.8.237] — 2026-09-21

### Fixed

- **A source replaced while a status refresh is running no longer has its new credentials sent to the old source's address.** Refresh Inventory Status takes its list of sources when it starts and then works through them one at a time, each source's crawl waiting on the network before the next begins. A restore from backup in replace mode commits during that wait: it puts a different record behind a source's id — a different server, a different deployment — and stores that record's credentials under the same id a moment later. The refresh reached the swapped source still holding the old record, so it read the *new* record's saved credentials and offered them to the *old* record's host. The status it fetched was then discarded, correctly, because the record had moved — but the credentials had already left, and nothing gets those back. The refresh now checks, before it touches the keychain for a source, that the record behind the id is still the one it set out to refresh; if it is not, the source is passed over and picked up by the next refresh under whatever record now holds it. Nothing is reported for it and nothing is asked of you: this is a moment, not a fault. Two narrower windows remain and cannot be closed from here, both of the same shape — a keychain read issued a hair before the restore lands may still come back with what the restore wrote.

## [2.8.236] — 2026-09-21

### Fixed

- **The live-status warning now names the command that can actually end the refusal.** When the extension answering an inventory source's provider id changes shape, the live status refresh stops for that source until you confirm the change, and a manual **Refresh Inventory Status** says so and tells you what to run. It always said **Sync Inventory Now** — which is right almost always, since the sync raises the confirmation and settles it for good on Continue. It is wrong in one reachable case: if the provider's new shape added a **required** password or token field, the sync checks its required credentials straight after the confirmation and stops there, because nothing is stored for the new field yet. You would answer the question, watch the sync refuse, and still have no live status. The warning now detects that case and names **Edit Source** instead, which asks the same question, takes the missing credential and settles it on Save — one step where the other was two. A refresh that skipped one source of each kind names both, against the right sources.

  Where it still points you at **Sync Inventory Now**, it has also stopped promising that the sync will finish. It can see which credentials a source *declares*, which is what catches the case above, but not whether each one is still in the keychain — a source restored without its saved passwords looks complete and its sync stops in the same place. So the sentence now says live status resumes on the first sync that *completes*, and that a sync stopping short will name the credential it is missing, which is something only the sync itself can tell you.

  That sentence is the whole of what this release changes for you. The rest of it moves the provider-trust rule out of the eight places it was written into one, which changes nothing Nexus does.

## [2.8.235] — 2026-09-20

### Fixed

- **The live status refresh now asks the same question about a provider that every other credential-spending path asks.** Syncing a source, editing one, opening a web console and starting or stopping a node all check first whether the extension currently answering the source's provider id still *looks* like the one the source was configured against — if its label or its config fields have changed, a modal asks before the saved credentials are read. The status refresh did not, and it is the one path that runs by itself and repeats: while the Command Center is open, the per-source status poll re-resolves the provider on every tick. Reaching this needed the original provider to be disposed (an extension disabled, uninstalled or updated) and its id claimed by a different registration, which no built-in provider can be — but the path itself was ungated, and it is now the widest of the five rather than the only unguarded one.
- **On that path it refuses instead of asking.** A question asked by a background timer fires unattended and over and over, which is how you learn to dismiss the one that matters, so there is no modal here: the source is skipped before its credentials are read at all, nothing is sent to the provider, and the row keeps the state it last had. Only a **manual** Refresh Inventory Status says so — one message naming the skipped sources and pointing at **Sync Inventory Now**, which raises the confirmation and, on Continue, settles the matter for good. It names only the sources still skipped when it finishes: clear one from another menu while the refresh is running and it is left out, rather than sending you to fix something that has already started working again. The poll stays silent. A skip is not counted as an attempt, so a refresh that skipped its only source no longer also warns that it could not reach anything and sends you off to check a device it never contacted.
- **Answering Continue once is remembered for the rest of the window.** Start Node and Stop Node re-check the node's status a few seconds after the action, and without this you would confirm the provider change, watch the node start, and then be told the status was skipped and to confirm the change — which you just had. Confirming on any of the four paths that ask now also lets that window's background status refreshes for **that one source** through. What happens beyond that depends on which path you answered from, and the difference is deliberate. **Sync Inventory Now** and **Edit Source** change the source record anyway, so they have somewhere to record your answer and do: once the sync succeeds, or once you save the form, the new shape is stored and nothing asks again until it changes once more. **Start Node**, **Stop Node** and **Open Web Console** store nothing — a click made to boot a node or look at a screen is not a statement about future credential hand-offs — so their Continue lasts only for the window, only for that source, and only for the background status reads; the next start, stop, sync, edit or console open still asks. That window-scoped answer is tied to the exact source record and provider shape you were shown, so if the provider id is re-registered *again* with yet another shape, or the source itself is replaced under the same id (a backup restore, a reset-then-restore) — including while the question is still on screen — you are asked afresh rather than the first answer carrying over.

## [2.8.233] — 2026-09-20

### Changed

- **"Refresh Lab Status" is now "Refresh Inventory Status", and the two messages it shows have stopped talking about labs.** The command refreshes the live running/stopped state of every inventory source that reports one — EVE-NG labs and Proxmox clusters both — so its palette title named a thing a PVE cluster does not have, and it sat oddly beside **Add / Edit / Remove Inventory Source** and **Sync Inventory Now**. The command itself is unchanged, and so is anything you have bound to it; only what you read has moved. Its total-failure warning now says it could not refresh *live status* from any source, and its partial-refresh warning reads *Live status for "…" is partial — the scan stopped before it covered everything, so some devices may be stale or still unknown.* Both are reachable straight after a Proxmox **Start Node** / **Stop Node**, which refreshes that source for you.
- **The advice at the end of that partial-refresh warning now comes from the source's own provider.** It used to tell everyone to narrow their **Root Folder** or **Lab Filter** — two fields only an EVE-NG source has. A Proxmox source's equivalent knob is **Hard Cap (entries)**, and raising it is the opposite of narrowing, so one sentence could never be right for both. Each provider now supplies its own remedy, in its own words: EVE-NG's still narrows the Root Folder or Lab Filter. Proxmox's names both of the things that can cut a scan short — the **Hard Cap (entries)**, which is raised rather than narrowed, and, when cluster nodes are imported, a cluster-status read that needs **Sys.Audit** on the API token and can fail anyway — and says plainly that it cannot tell which applied, because it cannot: the node read can fail with the entry count nowhere near the cap, and being told to raise a budget that was never the problem only makes every later scan larger for nothing. Those last four words matter too: a permission is what that read needs most often, not all it needs, so the sentence stops short of promising that granting it is the end of the matter. When one refresh finds several sources partial and they do not agree on a remedy — or a provider offers none — the warning simply stops after saying the status is partial. It does not fall back to a general suggestion, because there may be nothing to suggest: a source can have no limit to adjust, and a scan can be cut short by a passing failure that no setting would have prevented. Nothing true is lost by stopping, and the advice you do get is the advice of the source that produced the report, never of something registered in its place while the refresh was still running.

## [2.8.231] — 2026-09-20

### Fixed

- **A synced guest that has a browser console is told about it, at the two moments it matters.** A hypervisor guest without a guest agent has no IP — not "not yet", and no amount of re-syncing will give it one — so the refusal Connect showed for it ("it may be offline, or its inventory source hasn't assigned one — re-sync the source once it has an address") was wrong in every clause, and never mentioned the one thing that works: **Open Web Console**, which reaches the guest through its hypervisor and needs no address at all. Connect now recognizes a device whose inventory source offers that console and says so instead — that the guest has no console address, that its source provides a web console needing none — and carries an **Open Web Console** button that opens it on the spot. The capability is the gate, not the provider: a NetBox row with no IP has no console, so it keeps the original wording, where re-syncing really is the remedy. The other refusals that share this guard — Test Connection, Deploy SSH Key, Browse Files, starting a tunnel — keep it too, because a browser console gives none of them the SSH transport they need.
- **The row-click Profile Actions list offers Open Web Console.** The entry existed only on the right-click menu, so clicking a console-capable guest showed Connect, Test Connection and the power actions, and nothing about a console — on exactly the row whose Connect cannot work. It now appears for any row whose source offers a console for that device, alongside Connect and Test Connection and above Start/Stop, since on such a guest it is the entry that actually gets you in.

## [2.8.230] — 2026-09-20

### Fixed

- **The message after a Start Node / Stop Node no longer talks about labs, or sends you to run a refresh Nexus has already run.** Start and Stop are offered on every node-control provider's rows — EVE-NG lab nodes and Proxmox guests alike — but the message they showed on success was written for EVE-NG alone: it said the *lab status* would catch up on the next **Refresh Lab Status**, which is the wrong vocabulary for a PVE guest and points at a command the extension fires for you the moment the action is sent. It now reads *Start sent to "R1" — it takes a few seconds to take effect, and Nexus re-checks the status after that.*: it still says plainly that the request has already gone out rather than pretending it is in progress, it names no product and no command, and it is true on both providers. The refusal you see if the row's server has gone away between the tree painting it and your click dropped its EVE-NG wording for the same reason.

- **And the row now really does catch up by itself after a Start or Stop.** Until now the only automatic status update after a start or stop was a single refresh fired the instant the request was accepted — too early to see the change, since the node is still switching state — and after that nothing, unless you had turned on the source's **Lab Status Poll Interval**, which is `0` (off) unless you set it. The row kept its old state until your next sync or a manual refresh. Nexus now re-checks the status again a few seconds after the action, and the message says exactly that: *Start sent to "R1" — it takes a few seconds to take effect, and Nexus re-checks the status after that.* It promises the check rather than the result, because a slow start can still outrun it; the re-check is silent (a failure will not nag you seconds after a successful action), a second click on the same node replaces the pending re-check instead of adding another, and a pending re-check is dropped if the extension shuts down, or if the source is removed or replaced (by a backup restore, say) before it fires.

## [2.8.229] — 2026-09-20

### Fixed

- **Text an inventory source supplies can no longer reshape the Show Warnings document.** The warnings a sync plan carries, and the audit lists naming every adopted pair and every server whose auth profile changes, quote names, addresses, device ids and folder paths exactly as the source reports them, plus any notice the source writes for itself — all of it text a third-party provider can register. The confirmation modal has been holding that text to a rule for a while now; this buffer was not, so a name carrying a line break could split a sentence Nexus wrote and put whatever followed on a line of its own, reading as something Nexus had said, and an invisible direction-changing character could reorder the rest of a line around it. Both are now neutralized where they enter: a line Nexus composes is flattened to the one line it was written to be, and every control, bidi and invisible formatting character becomes a space, on the plan's warnings and on the lists alike. A notice the source writes end to end keeps its own line breaks — the channel already gives it a line per entry, so it loses nothing by keeping them and stays legible when it is a list or an error the source is quoting — but it cannot indent its lines (that is how this document marks a server as a member of the list above it), cannot pad the page with blank lines, and a notice with nothing visible left is dropped instead of showing as an empty line and counting toward the warning total. What the modal does that this document deliberately does not: names are **not** truncated and their punctuation is left alone. These lists exist to be read in full — they are where you check whether one particular server is in the set before choosing Apply — and the document scrolls, so length costs nothing. Names keep the joiners that make them what they are, so an emoji or an accented character still renders as itself.

## [2.8.227] — 2026-09-20

### Fixed

- **An inventory provider that arrives after Nexus has started now lights up its rows straight away.** The **Start Node** / **Stop Node** and **Open Web Console** entries appear on a synced server's row only when the extension providing that server's inventory source says it can do those things, and Nexus asked that question while painting the row. The three providers that ship with Nexus are there before the first paint, so they were never affected — but a provider from another extension registers whenever that extension starts, which can be well after the Command Center has drawn its rows, and those rows kept the answer they were painted with. Since all three commands are offered only on the row itself and deliberately not in the Command Palette, there was no other way to reach them: the actions stayed invisible for the rest of the session unless something unrelated happened to redraw the tree. The provider list now announces a provider arriving or going away, and the tree redraws on it — so the entries show up as soon as the provider is there, and disappear again if that provider is unregistered, rather than lingering on rows that nothing backs any more. The **Settings** view follows the same signal: a source whose provider was not yet loaded showed the raw provider id where its name belongs, and now switches to the name as soon as the provider registers. Several providers registering at once cost one redraw, not one each.

## [2.8.223] — 2026-09-20

### Fixed

- **Start Node / Stop Node now ask before handing a changed provider your saved credentials.** A start or stop reads the inventory source's stored secrets and then acts on the remote node with them, but it was the one credential-spending path that never checked whether the extension currently answering that source's provider id is still the one you configured the source against. Sync, Edit Source and Open Web Console all ask when that registrant's declared shape (its name or its config fields) has changed; node control now asks the same question, with the same wording, before the credential is read — Cancel reads nothing from the vault and sends nothing to the node. The question is asked outside the configuration lock, so a modal left open cannot freeze other configuration changes, and answering **Continue** covers that one action only: nothing is stamped, so the next start or stop asks again, and the sync and the edit keep asking too.

## [2.8.222] — 2026-09-20

### Added

- **Open Web Console — a Proxmox guest's own console, in your browser, with no address needed.** Right-click any guest synced from a Proxmox source and choose **Open Web Console**: Nexus builds the address of PVE's own console page for that guest — noVNC for a virtual machine, xterm.js for a container, matching the frontend PVE's own Console button opens for each — and opens it in your browser. It needs no address of its own, which is the point — a VM whose guest agent never reported an IP, or one that is simply stopped, imports as an addressless placeholder with nothing to SSH to, and until now that row was a dead end. The credential for the console is the PVE session your browser already holds (the first open may show PVE's login page). Your API token is not that credential and never appears in the address, but it is used: each click spends it on one authenticated guest-location lookup, on the same connection and under the same **Allow a Self-Signed or Mismatched Certificate** setting as a sync, so an invalid or unprivileged token fails that lookup rather than the console. No new secret is stored, and if the provider answering that source's id has changed shape since you configured it, you are asked before the token is read at all — the same confirmation a sync asks. The guest's current node is resolved fresh at the moment you click, so a guest migrated since the last sync opens on the node running it now, and a reverse-proxy mount path in the source's Base URL is preserved. The entry is offered for **guests only** — an imported cluster node has a shell of its own, not a guest console — and carries no running/stopped gate, so a stopped guest opens PVE's own "not running" page. A template still shows the entry, because nothing on a synced row distinguishes one, and choosing it says plainly that a template cannot run and so has no console. Sources whose provider offers no web console (NetBox, EVE-NG) are unchanged: the entry does not appear on their rows at all.

## [2.8.221] — 2026-09-20

### Added

- **A Proxmox source's hard cap is configurable — Hard Cap (entries), under Advanced options.** One budget bounds both halves of a sync: how many devices it imports, and how many running/stopped states it collects (guests, plus the cluster nodes when **Include Cluster Nodes** is on). It was a fixed 10,000 with no way to move it, which a cluster larger than that could only work around by narrowing the source. The field accepts 100 to 1,000,000 and ships with no stored default: a source that has never touched it resolves to the same 10,000 it has always run under, so nothing changes for anyone who leaves it alone, and the value is read through the same clamp-and-floor discipline as the poll interval, so a source restored from a hand-edited backup cannot arrive with a cap of zero. Behaviour past the cap is unchanged — guests are left out, the sync plan says so, pruning is held off, and the status the sync carries merges with what is on the tree instead of replacing it. The field list is part of the provider fingerprint, so existing sources ask to re-confirm their credentials once on the next sync.

### Fixed

- **A sync plan says when a pruned server's device is still at the source.** A guest converted to a Proxmox template stops being a syncable guest, so its server is handed to the source's Removed-Device Policy exactly like a guest that was deleted — and the confirmation read identically for both: *N servers will be moved to "Proxmox/_orphaned".* The plan now carries the reason where the provider can name one, and the modal renders it under that line: *"idm.defcon.local" is still at the source — it was not synced because it is now a template.* Servers sharing a reason are grouped onto one line and named up to three at a time, past which the line counts them instead; only servers that actually carry a reason are named or counted, so a sync that prunes two deleted guests beside one converted one reports one conversion rather than three. The line appears on the delete and keep policies too — a server about to be deleted permanently is where the fact matters most. Proxmox names whichever of its own gates actually dropped the device: *it is now a template* for a conversion, and — when **Include Stopped Guests** is off, the other way a guest that is still on the cluster stops syncing — *it is stopped and Include Stopped Guests is off*, or *Proxmox does not report it as running and Include Stopped Guests is off* for a guest whose row still reads `unknown` while PVE waits on RRD data, which may well be running and must not be called stopped. A template reports as stopped, so with **Include Templates** on and stopped guests off it is dropped by the stopped gate and the line says so rather than blaming the opt-in you enabled. Servers sharing a reason group onto one line each, so a sync that prunes a conversion beside four power-offs renders one line for each. Reasons are provider-supplied text and the confirmation is what you read before approving a sync, so they are sanitized where they enter: line breaks and control characters become spaces, trailing punctuation goes, and the value is capped — a provider says why a device will not sync, and cannot add or reshape a line of the plan you are approving. The server names these lines quote are sanitized the same way, since a synced server's name comes from the source verbatim; they keep their own punctuation, are capped at a length that leaves real host names intact, and a name with nothing left after sanitizing shows as `(unnamed)`. Providers that name no reasons are unaffected, and nothing about which servers are pruned changes.

- **A Proxmox sync that cannot read cluster node status now says so.** With **Include Cluster Nodes** on, any failure of the cluster-status call — a 403 for a token without `Sys.Audit`, which is the expected answer for a token granted only the guest privileges, or one transient error — degrades the nodes to addressless and marks the sync's status report partial, which makes the apply merge. Every node therefore held its last known running state, with its dot and its row decoration, for as long as the call kept failing, and nothing on the sync plan said the nodes had not been read. The sync now pushes a warning naming what was missed, what it costs, and the privilege the node list needs.

- **A Proxmox status-collection warning no longer calls a cluster node a guest.** With **Include Cluster Nodes** on, node states spend the same collection budget as guest states, so the entry a full budget leaves out may be a node — but the warning claimed the cluster listed more GUESTS than the budget covers and that a GUEST had kept a stale state. It now speaks of status entries (guests, plus cluster nodes when node import is on) and names the cap actually in force. It still offers no remedy, deliberately: every path that could retry collects under the same budget, so the only thing that completes the collection is raising the cap.

- **A Proxmox sync now refreshes running state by itself — the listing is the status fetch.** The guest listing every sync already reads carries each guest's running/stopped state, and the sync threw it away: after a first sync no guest had a known status, every Start/Stop menu stayed hidden, and the only way to light one was running **Refresh Lab Status** from the Command Palette by hand. A sync now attaches a full status report to its tree, exactly as an EVE-NG sync has done since its own sync-carries-status change, at zero extra requests. Every shape-valid guest's state rides the report regardless of **Include Stopped Guests** — status reports reality, the toggle shapes the device list, and the apply ignores statuses matching no device. A template's vmid and an `unknown` row's vmid (PVE's word for a guest it has observed but cannot yet describe) are explicitly cleared, exactly as on the poll, so a converted template or a not-yet-described guest loses its stale decoration on the sync too. With **Include Cluster Nodes** on, the nodes report from the cluster status join the sync already makes. The report says `truncated` — so the apply merges instead of clearing — only when the collection was partial: the device cap tripped, the report's own cap tripped, or the node join failed. A complete listing applies clear-then-apply, which is exactly right: guests that vanished from the listing lose their decorations with the sync.

### Changed

- **The Proxmox API Token field asks for the full one-line credential.** The field's placeholder and description now show PVE's own `<user@realm>!<tokenid>=<secret>` form — the id from `Datacenter → API Tokens`, joined with `=` to the secret PVE shows exactly once at creation — instead of asking for the id alone and leaving the assembly to the reader.
- **The Proxmox Base URL field says to keep the port.** PVE serves its API on 8006, so a URL typed without the port sent every request to 443, where nothing answers. The field now says so, names the one case where the port may be omitted (a reverse proxy fronting the cluster on 443), and notes that a mount path in the URL is preserved.
- **A synced server's tooltip says "Status:", not "Lab status: … — run Refresh Lab Status".** The line is shared by every provider that can start and stop a device, and both halves of it had gone stale: "Lab" was EVE-NG's word and is untrue of a Proxmox cluster, and the command hint outlived its reason once an EVE-NG sync and a Proxmox sync each began carrying status — an unknown state is now resolved by the very next sync, or by the poll, with nothing for the user to run. An unknown state therefore reads as a plain `Status: unknown`. The Proxmox walkthrough and the poll field's own description stop pointing at the command for the same reason: on a Proxmox source the on-demand refresh is a **Sync Now**. The command itself is unchanged and still in the Command Palette, and the EVE-NG documentation that names it is untouched.

- **The Proxmox poll field is labeled "Status Poll Interval (seconds)".** EVE-NG's "Lab" is dropped, because the source polls a cluster, not a lab. Labels are part of the provider fingerprint, so sources saved before the rename ask to re-confirm their credentials once, on the next sync.

## [2.8.219] — 2026-09-20

### Added

- **Proxmox VE joins NetBox and EVE-NG as a built-in inventory source.** Point an inventory source at a Proxmox cluster and its QEMU virtual machines and LXC containers become SSH servers, each addressed from what the guest itself reports (the QEMU guest agent for VMs, container interfaces for LXC), foldered by a template over `{node}`, `{pool}`, `{type}` and `{tag}` — `{node}` by default, so guests land under the node that runs them. The walkthrough ships a least-privilege API token recipe (`pveum` token with `VM.Audit`, plus `VM.PowerMgmt` for Start/Stop, `VM.GuestAgent.Audit` on PVE 9 or `VM.Monitor` on PVE 8 for VM addresses, and `Sys.Audit` for node import); the token lives in VS Code SecretStorage. Stopped guests import as addressless placeholders (on by default — turning the toggle off hands them to the Removed-Device Policy), a VM whose guest agent is not running arrives addressless and fills in on a later sync, and the **Primary IP Family** preference fills Alternate host with the other family's address, exactly as from NetBox. **Include Cluster Nodes** imports the nodes themselves, addressed from the cluster's own status endpoint (it needs `Sys.Audit` — the guest listing carries no node addresses at all). Live running/stopped status rides the per-source **Lab Status Poll Interval** and Refresh Lab Status — one cluster-resources call per poll, no per-guest crawl — and Start/Stop dispatches through the same task-polling machinery EVE-NG's node control uses: PVE answers immediately with a task id, Nexus polls it and surfaces the task's own verdict — offered straight from a guest's Command Center row via the same **Start Node** / **Stop Node** entries an EVE-NG lab node carries (gated on a known running/stopped status, so run Refresh Lab Status or enable the poll first). Address crawls are bounded (1,000 guests / 120 seconds): guests beyond the budget arrive without addresses and pick them up on a later sync. The crawl bounds address resolution only — the device listing itself is always complete, so pruning runs after a crawl-limited sync; only the 10,000-device row cap truncates the tree and holds pruning off.

### Fixed

- **The Start/Stop menu on a Proxmox-origin row is device-aware — imported cluster nodes and templates no longer carry it.** The tree's node-control gate stamped its `.eveRunning`/`.eveStopped` marker onto every row of a provider that implements `controlNode`, so with **Include Cluster Nodes** on, a cluster node carrying a known running/offline status got a **Start Node** / **Stop Node** menu whose every press failed — Proxmox's own control implementation refuses `node/<name>` ids with an error before any HTTP call. The gate now consults a new optional provider contract member, `canControlNode(externalId)`, which Proxmox answers with bare vmids only: an imported cluster node keeps its running/offline decoration but carries no Start/Stop menu, while guests are unchanged. Providers that do not declare the new member (EVE-NG) behave exactly as before.

- **A converted Proxmox template loses its stale status — and Start/Stop never appears for a template.** Template rows are omitted from every Proxmox status report (a template cannot run, and a known status on a template row would light a Start/Stop menu PVE refuses to serve), and each template's vmid is instead carried in the report's new `clearedExternalIds` list. The status apply removes listed ids even from a **truncated (merging)** report — the case where a guest converted into a template previously kept its old running decoration, complete with a Start/Stop menu — because a merge retains merely-absent entries, while a cleared one is explicitly asserted gone. Since a template never carries a known status, the never-act-blind gate keeps every control menu off its row. The same clears now ride the sync itself: a Proxmox sync whose listing pass observed converted-template or `unknown` rows attaches a clear-only status report (merge semantics — it removes exactly those ids' stale decorations and leaves every other guest's untouched), so a **Sync Now** alone retires the stale highlight and its Start/Stop menu where previously only a separate status refresh would.

- **A Proxmox guest PVE cannot describe yet loses its stale status too.** A guest whose listing row reads `unknown` — PVE's word for a guest it sees but whose RRD data has not caught up — was merely omitted from status reports, so a previously running or stopped guest kept its old highlight and Start/Stop menu on every **truncated (merging)** report, potentially indefinitely while the node-join stayed unavailable (without `Sys.Audit`, for good). Such a row was observed but genuinely has no state, so its vmid is now explicitly cleared exactly like a converted template's, on truncated and complete reports alike; beyond the report's hard cap it behaves like any unobserved row.

- **A Proxmox Start/Stop can no longer run past its two-minute deadline.** The deadline is now checked before each task-status poll and every poll's fetch timeout is capped by the budget remaining (the same idiom the address crawl uses). A poll issued near the 120-second mark previously carried the full 20-second timeout and could keep the progress notification blocked roughly another 20 seconds past the wait the user was told; once the budget is spent, the still-running error — the task keeps going on the PVE node, and the message names its task log — fires before another request is issued.

## [2.8.218] — 2026-09-17

### Fixed

- **Legacy SSH connections to old Cisco devices no longer die with "Connect failed Unknown DH group".** Connect to a WS-C6509-era switch with the server's **Enable legacy SSH algorithms** box ticked, and the handshake still failed before a single credential was offered: the device's only mutually supported key exchange is `diffie-hellman-group1-sha1` (ssh2's own Cisco compat already strips group-exchange for the `Cisco-1.25` banner, and these IOS builds advertise no newer group), and building that exchange calls `crypto.createDiffieHellmanGroup("modp2")` — the 1024-bit Oakley Group 2. VS Code's extension host runs on Electron, whose crypto cannot resolve that group **by name**, so the call threw `ERR_CRYPTO_UNKNOWN_DH_GROUP` and the connector surfaced it verbatim as the connect failure. No algorithm-list change could ever fix it: the toggle did its job, and the failure sat one layer deeper, in a runtime crypto primitive the extension host simply lacks. The fix installs a compatibility shim on `crypto.createDiffieHellmanGroup` before ssh2 loads (imported first by the SSH connector, then removed from the shared crypto export as soon as ssh2 has captured it, so other extensions in the same extension-host process never see a standing patch): when the runtime refuses a group by name, it falls back to `createDiffieHellman()` built from the group's well-known RFC 2409 prime — a byte-identical key exchange to the named group. On OpenSSL runtimes the named lookup succeeds and the fallback never runs, so plain-Node behavior is unchanged; groups the shim has no prime for still throw the original error. An integration test stands up a real group1-sha1-only server under a simulated Electron crypto and requires the handshake to reach `ready`, so removing the wiring fails exactly the way the field did.

## [2.8.217] — 2026-09-11

### Changed

- **The Connectivity Hub says "No matches found" when an active filter matches nothing.** The Hub's filter narrows the tree by name or hostname, and until now a filter with no hits emptied it completely — and an empty tree is exactly what VS Code answers with the view's welcome content, so the Hub told the user to "Start by adding a connection profile — or import the servers you already have" while they were looking at a tree full of profiles that merely didn't match. A filter that finds nothing now renders a single inert "No matches found" row (no context menu, no click action, no drag-and-drop) in place of the onboarding. The row appears only when there is something to hide: the guard re-reads the tree unfiltered before emitting it, so a hub that is genuinely empty (no profiles at all — whatever the filter box holds) keeps its onboarding. Bulk wipes go one step further: Complete Reset and replace-mode imports clear the Hub filter outright, so neither the marker nor the title-bar filter icon lingers over a wiped config.

## [2.8.216] — 2026-09-11

### Fixed

- **A device that rejects a saved auth-profile password no longer erases it for every other device on that profile.** Servers linked to an auth profile share one stored credential, and until now a failed login on any one of them deleted that shared password on the spot. Apply a profile to a rack, sign in on the first device and save the password, then reach a misconfigured second device that rejects it — one that never authenticates at all — and the first device's working saved credential was gone with it: the next connect prompted as if nothing had ever been saved. A rejection on one device says nothing about the rest — the device itself may simply be broken — so the profile credential now survives any number of failed attempts and is replaced only when a device actually authenticates with a new one (and save is accepted). The same protection covers key passphrases and the **No** answer on the save prompt, which also wiped the shared credential before; clearing a profile credential deliberately remains the profile editor's job. Credentials saved on a single server without a profile still clear on a rejected attempt, exactly as before.

## [2.8.215] — 2026-09-11

### Security

- **A dependency update closes one high- and two moderate-severity advisories in the packaging toolchain.** `js-yaml` (4.3.1 → 4.3.2) fixes a CPU denial of service via empty merge sources bypassing `maxTotalMergeKeys` (GHSA-2883-xcg3-v3hh), and `qs` (6.15.3 → 6.16.0) fixes an array-limit bypass via bracket-key comma parsing (GHSA-x5fp-wj9c-mxmx) and a denial of service via attacker-controlled `isBuffer` (GHSA-4mjr-xmp4-gh2g). Both reach this repository only through `@vscode/vsce` — `js-yaml` via `@secretlint`'s config loader, `qs` via `typed-rest-client` — build-time only, never shipped in the VSIX, never processing untrusted input. No extension code changed; the lockfile is the only edit.

## [2.8.214] — 2026-09-02

### Security

- **A dependency update closes four high-severity advisories in the packaging toolchain.** `fast-uri` (3.1.5 → 3.1.7) fixes authority injection via an unvalidated port in `serialize()`, host confusion via unbalanced or misplaced IP-literal brackets, host confusion via skipped IDN canonicalization on scheme-relative references, and server-side request forgery via repeated hostname percent-decoding. It reaches this repository only through `@vscode/vsce`, via `@secretlint`'s `ajv` — build-time only, never shipped in the VSIX, never processes untrusted input. No extension code changed; the lockfile is the only edit.

## [2.8.213] — 2026-09-02

### Fixed

- **A DHCP pool with no end address set is no longer compared against a network far wider than the one it serves.** Leaving Pool Count (and so the stored `rangeEnd`) blank means the service runs on the packaged end, `192.168.2.199` — a fixed address, not one re-derived from the pool start. Several places instead treated a blank end as unknown and widened the question to the whole subnet's broadcast: a pool on `192.168.2.x` with a `/16` mask was checked for NIC coverage all the way through `192.168.255.255`. The visible costs were a subnet-mismatch warning in the sidebar about a pool that was fine, a matching-NIC suggestion that vanished, and a Server Identifier that quietly failed to follow a rebind between two NICs that both served the real, narrower pool. Every place that reads the stored end now resolves the blank the same way the service does.

- **Save now refuses a bind paired with an unrelated pool — and only that.** Picking an interface derives that NIC's own network and moves the pool onto it, but a NIC the derivation can produce nothing for fills nothing, and the selection has already been applied by then: the bind moved, the pool rows kept the previous network's values, and Save wrote the pairing without a word. That is now refused, with the reason. The refusal is scoped to the pairing the fill could not close: a pool that already fits the interface you picked saves however it was built, including a `/30` point-to-point bind whose pool is its single peer, a range narrowed inside a wider advertised subnet, and a NIC the platform reports without a netmask whose pool is on its own wire. Working setups of each kind were briefly rejected while the check asked whether a *fresh* pool could be derived rather than whether the one being saved fit; the message no longer claims an address the pool hands out is "already taken", and it names the way out.

- **Two auto-fills in flight are settled by the order you asked for them, not the order they come back.** Committing the Network (CIDR) row and then picking a different interface before either answer lands posts two round trips that both derive the subnet, pool start and pool count, from two different networks. Whichever returned first won, and the answer arriving second read the fields it found as hand-edited and skipped them — leaving the form bound to the NIC picked *last*, serving the pool of the network typed *first*, and a held Save persisting exactly that. Each answer now records what it wrote, so a later answer can tell an edit of yours (which always wins) from an older request's write (which it supersedes), field by field — the older answer still lands on everything the newer one leaves alone, which matters under Serve relayed requests, where a NIC pick fills only the Server Identifier.

- **One unreachable destination no longer tears the whole shared tunnel down.** In shared mode a single SSH connection carries every stream on the tunnel. When the remote refused *one* channel — the ordinary answer when that particular destination is unreachable, and no statement at all about the connection's health — the connection itself was disposed, so every other stream multiplexed on it died too and the next request had to authenticate from scratch. One browser tab pointed at a host that was down took everything else with it. A refusal of a single channel is now told apart from a transport that has actually failed, and only the second closes the connection. Local and SOCKS5 tunnels both.

- **Invalidating a server while it was still connecting no longer leaves the stale connection in place.** Changing or clearing a server's credentials invalidates its pooled SSH connection, but a connection still in the middle of its handshake — a slow 2FA prompt, a proxy dial — was not covered by that: it finished moments later still carrying the settings from before the change, and was installed as the pooled connection anyway. Every terminal, tunnel and SFTP session for that server then went over it. A handshake that began before the invalidation is now discarded when it settles; anyone already waiting on it still receives its result rather than an unexplained failure.

- **Editing a local server no longer reverts a folder rename or a rename that landed while the form was open.** The edit form shows the server as it was when it opened, and can be left open for as long as you like. If in the meantime the folder was renamed, or removed with its contents moved up to the root, or the server itself renamed from the sidebar, Save wrote the form's old values back over all of it — filing the server under a folder nobody has any more, or quietly undoing the rename. Save now defers to the current record for a field you did not touch. A folder or a name you deliberately changed in the form still wins, as before.

- **Duplicating a local server now copies it as it is, not as it was when the menu opened.** The copy was built from the snapshot taken before the picker appeared, so anything landing while it was open — a folder rename, a rename, an edit to any field — was copied in its superseded shape: the duplicate went into a folder that no longer exists, or was named after a name nobody uses. Duplicating a server that had been deleted in the meantime brought it back under a new id, so removing it again meant finding a row nobody knowingly created. The copy is now made from the current record, and a server that is gone is not duplicated at all.

## [2.8.212] — 2026-09-01

### Fixed

- **Moving a serial profile, local shell profile or local server into a folder no longer undoes itself.** Those three rows saved the move immediately, without waiting for anything else that was already rewriting your saved profiles — removing a folder and everything in it, renaming a folder, or replacing your configuration from a backup. Each of those reads the profiles it is about to change and then writes the whole set back, so a row dropped into a folder while one of them was running was overwritten a moment later by the copy read before you dragged. The row sat in its new folder on screen and was back in the old one after the next reload. Creating a serial profile, local shell profile or local server from the Add form had a matching gap: the form can sit open for as long as you like, and saving it while one of those operations was already under way wrote the new profile and then let that operation — which had read your profiles before the new one existed — write them back out without it. The profile appeared in the list and was gone after the next reload. All of them now take their turn — as network device profiles already did — and a move is applied to the profile as it currently stands rather than to the copy held when the drag began.

## [2.8.211] — 2026-08-30

### Fixed

- **The DHCP pool derived from a network entry no longer includes a gateway or DNS server you set by hand.** Typing `10.0.0.0/24` derives the pool around the addresses this machine holds — but a gateway or DNS address you entered yourself *survives* that entry rather than being overwritten, and it was not being kept out of the range. A hand-set gateway of `10.0.0.1` therefore ended up inside a `10.0.0.1`–`10.0.0.253` pool, so the service could hand a client the router's own address. Both the full form and Quick Settings now build the pool around those addresses too, starting above them or stopping below them, and a network they leave no room on is refused with a message naming which of the two crowded it out.

- **The full DHCP form no longer discards a network it cannot make a pool from.** Typing a network that leaves no room once the addresses above are kept out filled nothing, and Save then went through on the pool the form was already holding — so the network you typed vanished with no message and the old pool, on a different subnet, was written instead. Save now refuses it with the reason, as Quick Settings already did. (The same silent discard was fixed for this machine's own addresses in 2.8.210; this is the other half of it.)

- **Changing the bind interface with Serve relayed requests on no longer replaces the relayed pool.** A relayed pool is deliberately a subnet this machine is not on, but picking a NIC in the full form derived a whole network from that NIC's *local* address and overwrote the subnet, pool, gateway, broadcast and DNS with it. Rebinding a server relaying `10.0.0.0/24` from `192.168.1.5` to `192.168.1.6` silently started offering `192.168.1.0/24` on Save. Picking a NIC in relay mode now updates the Server Identifier and nothing else. Typing a network still derives the whole thing, in relay mode as before — that entry is how the client subnet gets named.

- **A Docker, WSL, Hyper-V or VPN adapter is no longer suggested as the NIC to serve a pool.** Virtual adapters sit on private ranges and would match a lab pool with total confidence, so `docker0` on `172.17.0.1/16` was the single unambiguous answer for a `172.17.0.0/16` pool — and got auto-selected as the bind address and used to derive the Server Identifier, pointing the service at a bridge no physical client is on. They now stay in the picker, stay marked when they match, and are never chosen for you; serving a VM network over a host-only switch still works exactly as before once you pick it yourself.


## [2.8.210] — 2026-08-30

### Added

- **DHCP: a Network (CIDR) row that takes the whole network in one go.** In both Quick Settings and the full form, type `192.168.2.0/24` and the subnet mask, pool range, gateway and DNS that follow from it are filled in — Quick Settings shows exactly what it would write and asks first, and the shorthand itself is not stored: `subnet`/`rangeStart`/`rangeEnd`/`gateway`/`dns` remain the real keys, so a `settings.json` reader sees no difference. Prefixes that describe no pool are refused as they are typed (`/32` is a single address, `/31` is point-to-point, `/0` is not a subnet), and what is *offered* is capped at 254 addresses however wide the network is — a `/16` typed in means "this is my network", not "hand out sixty thousand leases".

- **DHCP: the bind address and the pool are now checked against each other.** A server bound to a NIC on `192.168.1.x` while its pool hands out `10.0.0.x` looks correct in every individual field and serves nothing usable — only the pair is wrong, and nothing else caught it. The sidebar's DHCP Pool row appends `⚠ bound NIC is not on this subnet` when they disagree, Quick Settings and the full form carry the same note, and when exactly one NIC on this machine is on the pool's subnet it is offered — lifted out in the interface picker, and alongside the CIDR fill — so the one that is certainly right is not found by reading addresses octet by octet. All advisory: nothing refuses to start, and the warnings step aside when **Serve relayed requests** is on, where being off the pool's subnet is the point.

### Fixed

- **DHCP: the Node engine no longer rejects its own configuration when relay-agent serving is on.** `allowRelayAgents` was missing from the configuration validator's allowlist, and the host sends it on every configuration — so under `nexus.networkServers.engine: "node"` the daemon refused its spawn-time configuration and answered every subsequent `configure` with "Malformed RPC request", serving packaged defaults while the sidebar showed the settings actually entered. The Rust engine, the packaged default, was unaffected. Both engines now accept the setting, the checkbox the full form was missing is added, and configuration profiles save and restore it in both directions.

### Changed

- **Internal: the agent instructions were consolidated into a single `AGENTS.md`** that `CLAUDE.md` imports, dropping duplicated and stale copies of the same rules. Nothing about the extension changes.

## [2.8.208] — 2026-08-25

### Fixed

- **Renaming a profile no longer discards an edit made while the rename box was open.** Rename, Move to Folder and Move to Root each read the profile, waited on your input, and then wrote the whole profile back as it looked *before* you were asked — so anything changed in the meantime was silently reverted, keeping only the new name or folder. Editing a profile in one place while renaming it from another is an unusual thing to do, but when it happened the edit disappeared without a word. All six commands now re-read the current record and change only the field they own, and a rename that finds the name already changed by something else steps aside rather than overwriting it. Affects serial profiles, local shell profiles, local servers and network server profiles.

- **Editing a serial or local shell profile no longer reverts settings the form does not show.** The edit form rebuilt the profile from a snapshot taken when it opened, and a few fields are not on the form — the detected device hint and connection mode for serial profiles, the environment variables for local shell profiles. If those changed while the form sat open, saving put the old values back. The form now merges what you typed onto the profile as it currently stands. A profile deleted while its form is open reports that instead of quietly reappearing.

### Changed

- **Internal: the project now verifies every change before it lands rather than at publish time.** Builds, the full test suite and the Rust engine's parity checks previously ran only while publishing a release — the first moment a failure could no longer be taken back. They now run on every proposed change. Nothing about using the extension changes; this is about the version you install having been checked at a point where a problem still costs nothing.


## [2.8.207] — 2026-08-23

### Added

- **Local Servers — run the local processes a bench needs alongside everything else.** A dev server, a proxy, a mock API, a build watcher: save a profile with an executable, arguments, working directory and environment, then start, stop and restart it from the Connectivity Hub. Output lands in an ordinary Nexus terminal, so highlighting, scrollback capture, Reset / Clear Scrollback / Copy All and session transcripts all work on it. A process that exits on its own can be restarted automatically, the delay doubling each attempt and the count clearing once it has run steadily.

  Working directories are confined to the folders you have open — a profile pointing outside one is refused rather than started — and starting a server requires a trusted workspace. Profiles live in Nexus's own storage, not in workspace settings, so opening someone else's repository cannot introduce one.

  It sits beside **Embedded Network Servers** in the sidebar and the two are easy to confuse: that one serves TFTP and DHCP to hardware on the wire, this one runs programs on your machine.

  The feature is Brandon Mejia's (@kanekitakitos). It shipped with the documentation it should have had from the start — the README gained a feature entry, a walkthrough and its settings — and with one defect fixed before release: the auto-restart limit and its backoff did not work, so a crash-looping server respawned about four times a second, opened a terminal each time, and reported itself as stopped while doing it.

### Changed

- **The Local Servers auto-restart settings now do something.** Four of them were declared, shown in the settings UI with full descriptions, and read by nothing at all — the code used hard-coded values that happened to match their defaults, so changing any of them did precisely nothing. **Default Max Auto-Restarts**, **Stable Runtime Threshold**, **Initial Restart Backoff** and **Max Restart Backoff** are now read where they are used, so an edit applies to the next restart rather than the next window reload.

- **A restart limit of `0` means no automatic restarts.** It previously meant three different things depending on where you read: the setting description said it disabled auto-restart, the code treated it as "unset" and used the default of five, and the profile form discarded it entirely — so typing `0` to stop a server restarting got you five restarts. It now means what the description always said, in the setting, the profile field and the code alike. Unparseable text in that field stays *unset* rather than becoming `0`, so a typo cannot quietly disable restarts either.

- **Five consecutive restarts is now a hard ceiling**, not just the default. A process that has died five times in a row without once surviving the stable-runtime threshold is broken, and a sixth attempt is worth less than a failed row saying so. The setting can ask for fewer; it can no longer ask for more.

### Removed

- **The "Restrict Working Directories to Workspace" setting.** It never controlled anything: the restriction it described was always applied unconditionally, so switching it off changed nothing and left you with a `PathOutsideScope` error and no way forward. The restriction itself is unchanged and still enforced — only the toggle that pretended to govern it is gone. If an escape hatch from that sandbox is ever wanted it should be designed as one, rather than shipped as a setting that already reads as though it exists.

## [2.8.205] — 2026-08-23

### Changed

- **The native engine now backs the embedded TFTP and DHCP servers by default.** `nexus.networkServers.engine` defaults to `rust` instead of `node`. Nothing about using the servers changes — same sidebar, same Quick Settings, same settings, same isolated child process — and the JavaScript daemon that shipped until now stays in place as the automatic fallback for any platform without a packaged binary, with the reason logged. The services start either way, which is the property the fallback exists to guarantee. Set the engine back to `node` if you would rather stay on the previous implementation; it takes effect the next time the daemon starts.

  Why the native one: it parses the DHCP wire format under this project's own tests rather than through `dhcp@0.2.20`, which has been unmaintained since around 2017, so a defect there is a defect nobody upstream is going to fix. It forbids unsafe code in every crate, and it aborts on arithmetic overflow rather than continuing with a wrapped value — on a service that parses packets from anyone on the network, failing loudly and being restarted is better than carrying on with a number that is quietly wrong. The credit for the argument, and for the implementation that proved it, belongs to Brandon Mejia (@kanekitakitos).

  The honest counterweight, since a default is a decision made on other people's behalf: the two implementations have been compared by a test suite and a parity harness, not by time in the field. The Rust one is new. If it misbehaves for you, one setting puts you back, and a report would be genuinely useful.

- **One behavioural difference comes with the switch: DHCP requests naming a relay agent are no longer answered by default.** This is the hardening added in 2.8.204, which the Rust engine honours and the JavaScript engine does not — so it applied to almost nobody until now, and applies to almost everybody from this release. If your DHCP server genuinely sits behind a relay, switch **Serve Relayed Requests** (`nexus.networkServers.dhcp.allowRelayAgents`) on. If it does not — a bench, a lab, a switch on the desk — there is nothing to change, and refusing those requests is what stops an unauthenticated peer from having a full network configuration sent to an address of its choosing.

## [2.8.204] — 2026-08-23

### Security

Two hardening changes to the DHCP server, both reported by @kanekitakitos against the native engine and both applying to the settings you already have. Neither is a flaw peculiar to this implementation — they are properties DHCP has always had — but a bench server has no use for either, and the safe behaviour costs nothing here.

- **A request naming a relay agent is no longer answered by default.** RFC 2131 §4.1 says reply through the relay named in the request's `giaddr` field, and nothing in the protocol authenticates that field. On a server that sits behind a real relay this is how DHCP works; on one that does not — which is nearly every use of this feature — it means any device on the network can have a full configuration, subnet and gateway and DNS and boot options, sent to an address it picks. Such requests are now ignored, before an address is reserved for them, and **Serve Relayed Requests** (`nexus.networkServers.dhcp.allowRelayAgents`) restores the RFC behaviour for anyone who does have a relay. The setting is honoured by the Rust engine; the JavaScript engine leaves reply routing to its DHCP library and continues to follow the RFC.

- **Unclaimed offers can no longer hold the whole address pool.** A DISCOVER costs a client one packet and reserves an address for two minutes, so fabricated hardware addresses could keep a pool fully reserved without ever completing a handshake, and legitimate devices would find nothing left. Offers awaiting a claim are now capped at half the pool, and only for clients making a *fresh* claim — a device that already holds an address is asking about the one it has and is never turned away. A client refused an offer re-sends its request, so a genuine rush of devices larger than the cap is served as earlier offers become leases; a flood that never completes stays bounded.

## [2.8.203] — 2026-08-23

### Fixed

- **2.8.202 reached Open VSX without the native daemon binaries it promised. This release supplies them, on both registries.** The 2.8.202 notes say the native binary ships for all six platforms. That was true of the build the release pipeline makes, and untrue of the one Open VSX received: publishing to the two registries runs from two separate workflows, each with its own cross-compilation matrix, and only one of them was taught to build the daemon. Open VSX therefore published a package with none, while the Marketplace publish never ran at all — the release build failed first, on two unrelated timing-sensitive tests, so 2.8.202 exists on one registry and not the other. **If you installed 2.8.202 from Open VSX, `nexus.networkServers.engine` had nothing to select and quietly stayed on the JavaScript daemon.** Nothing misbehaved; the fallback did exactly what it is for. Both workflows now build the daemon, both refuse to publish a package missing one, and both verify the packaged archive per platform before publishing.

  The 2.8.202 entry below is left as published, because a changelog is a record rather than a draft. Read it as describing this release.

- **Two tests that could fail a release on timing alone.** Each measured the wrong thing. One waited a fixed 25ms for a child process to appear and then asserted it had; it now polls for it. The other sampled the count of in-flight TFTP transfers every 50ms and asserted it had once seen two at once — which measures whether the sampler happened to look at the right moment, not whether the transfers overlapped, and thirty small files can begin and finish between two ticks. It now counts the engine's own start and finish events, so the peak it reports is the real one. A third, in the DHCP daemon's test suite, demanded that 320 of 325 UDP datagrams sent to a real socket arrive; the kernel drops some under load, and asserting a delivery guarantee UDP does not offer is not a test of anything. It now requires a large majority.

## [2.8.202] — 2026-08-23

### Added

- **A second implementation of the embedded TFTP and DHCP servers, and the setting that chooses between them.** `nexus.networkServers.engine` picks which one backs those services: `node`, the default, is the bundled JavaScript daemon that has always run them; `rust` is a native binary speaking the identical stdio JSON-RPC protocol. Both sit behind the same isolated child process, the same Quick Settings, and the same sidebar, so nothing about *using* the servers changes — this is the engine underneath, not the feature on top.

  **The native binary ships for all six supported platforms** — Windows, macOS and Linux, on x64 and arm64 — built for each from its own native runner as part of the release, started once on that platform to prove it runs before it is packaged, and checked for afterwards inside the VSIX. A platform that fails to build fails the release rather than shipping quietly without it.

  **The default is still `node`, and deliberately so.** Packaging a thing is not evidence that it behaves in the field, and the two engines have only ever been compared by a test suite. Switching is a per-machine decision you can make and reverse, taking effect the next time the daemon starts. If you select `rust` and no binary is available for your platform — an unpackaged development build, say — the JavaScript daemon starts instead and the reason is written to the *Nexus Network Servers* output channel. Whichever engine you name, the services start; that is the one property the fallback exists to guarantee. Developers can point at a local build with `NEXUS_NETWORK_SERVER_DAEMON_BIN`.

  The contract between host and daemon is written to be implementation-independent — either side could be rebuilt from [docs/network-server-daemon-protocol.md](docs/network-server-daemon-protocol.md) alone — and a parity suite drives the real RPC client against both engines and compares the results, which is what makes "identical protocol" a claim rather than an intention.

### Changed

- **A DHCP runtime response may now list fewer leases than the pool reports as active.** The sidebar's lease list is a view bounded by what one RPC line can carry; `activeCount` and utilisation keep reporting the true figures. A pool may hold 65,536 addresses, and serialising every lease of a well-populated one runs to several megabytes against a 1 MiB per-line limit — past which the response is replaced wholesale rather than trimmed, so the sidebar showed nothing at all rather than showing less. The host previously required the list length and the active count to match exactly, which made a deliberately shortened list indistinguishable from a corrupt one; it now rejects only a response claiming *more* leases than are active. This affects the JavaScript engine too, since both speak the same protocol.

### Fixed

- **The embedded servers were hardened against a hostile network before the native engine ships.** Roughly thirty defects were found and fixed during review of the new daemon, the great majority in code that has never shipped. They are not itemised here, because a changelog records what changed for you and this changed nothing you could have observed. The classes are worth naming, though, since they say what the review was looking for: unauthenticated peers able to pin transfer slots or exhaust the address pool with spoofed identities; peer-supplied text reaching logs and notifications without bounds or sanitisation; lease-file contents able to take the service down on every restart; and protocol state-machine errors that aborted healthy transfers on a single lost datagram.

  One of them reaches the JavaScript engine as well and is described under **Changed** above.

## [2.8.201] — 2026-08-21

### Fixed

- **The cross-window overwrite warning no longer appears when nothing was overwritten.** Reported from the field: a re-sync of a single EVE-NG source, with no other VS Code window open anywhere, produced the warning saying another window's change had been overwritten. Nothing had been. The check asked the wrong question — it compared what was in storage against *what the save was about to write*, so once the stored object had been replaced by any unrelated write it fired on every genuine edit, which is exactly what a sync is. It now compares the stored content against both **what this window last saw** and what it is about to save, which reports only when the pending save will replace a divergent stored value. It still cannot identify who produced that value. Two windows saving the same value stay silent; a propagated divergent stored value is reported before it is overwritten.

  The underlying reason is worth stating, because it means the old check could never have been reliable: it assumed that if the stored object is not the one this window last handled, another window must have written it. Nexus stores its configuration in a single shared blob that is rewritten in full on every save, and a dozen places in the extension write that blob for unrelated reasons — remembering which tree folders you collapsed, colour schemes, dismissed hints. Any of those can replace the cached configuration object even when its serialized content still equals the baseline.

- **The warning no longer names a cause it cannot know.** It said another VS Code window had made the change. The check has no way to tell *who* wrote what it found — only that storage no longer matches what this window last read or saved. It now says that instead, and suggests the other-window explanation rather than asserting it.

## [2.8.200] — 2026-08-20

### Changed

- **The Command Center now names NetBox and EVE-NG where you would go looking for them.** Importing devices from either has been possible since 2.8.189, behind an entry called **Add Inventory Source** — which names neither product, so searching the Command Palette for "netbox" or "eve-ng" found nothing and the reasonable conclusion was that Nexus could not do it. It now reads **Add Inventory Source (NetBox, EVE-NG…)**, in the Command Palette and in the Command Center's welcome view, so either search finds it. Nothing about the feature changed — only whether you can find it. The neutral wording was a deliberate choice when EVE-NG shipped, on the grounds that naming one provider tells the other's user the feature is absent; that was right, but naming *neither* gave both users exactly that outcome, so both are named now, with the trailing `…` for the providers that come next.

### Corrected

Three statements in the 2.8.199 notes below were wrong. That entry is left as published, because a changelog is a record rather than a draft — the corrections belong here instead.

- **The cross-window overwrite warning is a hint, in both directions.** 2.8.199 said that when a save overwrites another window's change, Nexus now says so. Treat it as a prompt to check, not as an account of what happened. It can **miss** a real loss: the check compares against what has reached this window's copy of the shared configuration, so a change made elsewhere that has not arrived yet is invisible to it — and, because every save rewrites the whole store, an unpropagated change to one kind of profile can be lost to a save of an entirely unrelated kind. (That second case follows from how the storage works rather than from anything this project tests, so treat it as reasoning, not as a demonstrated behaviour.) It can also **fire when nothing was lost**: some operations rewrite a collection without changing it — an inventory sync saves the folder list every time, whether or not it added a folder — and a rewrite like that is enough to trip the check, so you can be told your save overwrote another window when the other window changed nothing. The advice is unchanged and matters more than the warning: make Nexus configuration changes in one window at a time.

- **The listener fix prevented something worse than a stale view.** 2.8.199 described the symptom as a tree that would not refresh until a reload. Adding an inventory source could also finish with the source **saved while its credentials were being removed underneath it**, and an error message telling you it had not been created — because the failure arrived after the record was persisted, and the cleanup that runs when creation fails went ahead and cleared the keychain entries anyway. That clearing is best-effort and ignores its own failures, so what survived is not predictable: a keychain that refused one delete would leave that credential in place while the rest went. **Editing** one had its own version of the same failure, and a messier one: the edited record was saved, then the cleanup tried to undo the credential changes and the message said the update had not been applied. That undo is best-effort and not uniform — a field whose value you replaced is put back to what it was, while a field you filled in for the first time is simply removed, since there was nothing to put back — and any step of it that fails is ignored. So an edit could leave the new connection settings alongside credentials in a mixed state: some reverted, some missing, some possibly still the new ones, while being told nothing had been saved. If you hit either of these and re-entered credentials on a source that looked broken, this is what happened. Both are fixed.
- **An Edit Source save does not restart the polling cadence from the save.** All of this presumes polling is on for that source *and* the Command Center is open — status polling does not run at all while that view is hidden, and every schedule is stood down when it is, so editing a source from the Settings view with the Command Center closed starts nothing; the first poll then waits for the view to come back. With the view open: the refresh that follows a save is declined while the save is still finishing, so it is the short retry a few seconds later that actually fetches status — and the configured interval is counted from *that*. And the interval is armed only once that retry has *finished*, not when it starts — so on a large or slow lab, where a status crawl can run up to its two-minute limit, the next poll can be a couple of minutes further out than the wording implied. The original claimed a precision the code does not have, and the first draft of this correction repeated the mistake by calling the difference "a few seconds".

## [2.8.199] — 2026-08-20

### Fixed

- **A save no longer fails because something else was listening to it.** Every part of Nexus that reacts to a configuration change — the sidebar, the Port Forwarding view, the settings panel — is notified in turn when you add a server, edit a tunnel, or rename a profile. One of those notifications throwing used to abort the whole run, so listeners after it were never told and the write appeared to half-happen: the change was saved, but a view still showed the old state until you reloaded the window. Each listener is now isolated, so one misbehaving consumer can no longer take the others down with it, and the failure is logged rather than swallowed. You are most likely to have met this as a tree that would not refresh until a reload.
- **Editing Nexus configuration in two VS Code windows no longer loses one window's work in silence.** Nexus configuration is shared across every open window, the last write wins, and each save writes the whole list — so a change made in one window could be overwritten by a save from another that had loaded the list before your edit. That has always been true; what is new is that it no longer happens quietly. When a save actually overwrites another window's change, Nexus now says so, names what was affected, and tells you to redo the edit. Two limits, stated plainly: this **reports** the loss, it does not prevent it — there is no compare-and-swap available at this storage layer, so preventing it is not possible here — and it only fires when the other window's change genuinely differs from what is being written. The honest advice remains to make Nexus configuration changes in one window at a time.
- **Turning lab status polling on, or clearing whatever was blocking it, now recovers by itself.** 2.8.192 fixed the case where enabling a source's interval could leave the first refresh up to a full period away. That fix worked, but it was built on cross-module notifications that had to stay in step with a recorded obligation across asynchronous boundaries — and seven consecutive review rounds each found a further way for the two to drift apart. The mechanism has been replaced rather than patched again: a source that has not yet completed a refresh simply retries on a short timer (5 seconds, backing off to no faster than its own configured interval) until one succeeds. A repeating timer cannot miss a wakeup, so the entire class of defect is gone rather than guarded. **One trade, so it is not a surprise:** a blocker clearing is now noticed by the next short retry rather than at the instant it clears — within about 5 seconds of a source arming, longer after repeated retries — where before it was immediate. For a background status highlight on a cadence measured in minutes, that is the requirement's own word, *soon*. A retry that is declined never reaches your lab box: the checks that decline it are local, so only a retry that succeeds costs a request.

### Changed

- **Saving an Edit Source form now restarts that source's polling cadence from the save.** Previously the pre-edit schedule was preserved, so the next poll could arrive at an arbitrary point. Since the save has just fetched fresh status, "the configured interval from now" is the honest next due. An edit to an *unrelated* source still never disturbs a long-interval source's timing.

### Repository

- **`CONTRIBUTING.md` and `SECURITY.md` now exist**, prompted by the project's first outside contribution. `SECURITY.md` is the one worth knowing about as a user: it sets up private vulnerability reporting through GitHub advisories rather than a public issue, and scopes what is in and out of scope in both directions — with the clause that anything on the out-of-scope list behaving differently from how it is documented **is** in scope, so "it's documented" cannot be used to wave away a real bug.

## [2.8.192] — 2026-08-20

### Changed

- **Lab status polling is now a setting on the EVE-NG source itself, and the Inventory settings category is gone.** `nexus.inventory.statusPollSeconds` was the only member of that category, and one number applied to every source at once — so a busy lab and a quiet one had to poll at the same rate, or not at all. It is now **Lab Status Poll Interval (seconds)** on each EVE-NG source's form, under **Advanced options**: whole seconds, `0`–`3600`, `0` meaning off, which is still what a source starts at. Poll a lab you are actively working in every 30 seconds and leave the rest alone. **A value you had already set is carried over for you** — on the first run after updating, a global interval is written onto each of your existing EVE-NG sources and the retired setting is cleared. One limit stated plainly: only a **globally** scoped value moves. A workspace-scoped override is deliberately left where it is rather than promoted onto sources, which are shared by every window — VS Code will show it as an unknown setting, and you can type the number into the source's field. An **encrypted backup** carries the old key across too, so restoring one taken before the change does not lose it: the value is applied to the EVE-NG sources that restore creates. **Export for Sharing** does not carry it, because a share file holds no inventory sources — there is nothing for the value to land on. Two consequences worth expecting: adding a field changes the shape of the EVE-NG source form, so **each EVE-NG source asks once, on its next sync or edit, to confirm passing its saved credentials on** — the same one-time prompt as 2.8.190 and 2.8.191, and it stops once that source has actually been saved or synced through. And before you turn polling on, read the note below about EVE-NG sessions.
- **A connection profile is now a Network Device Profile, not an SSH Server Profile.** The profile has carried a protocol selector since telnet arrived in 2.8.188, so the old name described half of what it does. The Command Palette entry reads **Add Network Device Profile (SSH / Telnet)** — the transports are named in the title deliberately, so searching the palette for either word still finds it. Nothing about the profiles themselves changed, and genuinely SSH-only things (SFTP, jump hosts) keep their names.

### Fixed

- **Give Nexus its own EVE-NG account.** Reported from a Community instance and worth knowing before you enable polling: EVE-NG appears to allow only one active session per user account, so each sync or poll logs you out of the EVE-NG web UI — and logging back in there ends Nexus's session in turn, which surfaces as an occasional mid-sync `session timed out` error. Nexus recovers from that by itself with a single silent re-login (2.8.191), but with polling on and a browser open the two keep evicting each other. A second EVE-NG account for Nexus stops it. If you would rather not, leave the poll interval at `0` and sync while you are not using the web UI. This is documented rather than worked around: nothing on the wire distinguishes being evicted from an ordinary session timeout.
- **Enabling polling now takes effect immediately, instead of on the next tick.** Turning a source's interval on could leave the first refresh up to a full period away — an hour, at the maximum setting — because the refresh fired while the source was still busy with the edit that enabled it, and was quietly dropped. The same silence could follow a restored backup (polling started before the credentials had been restored) and a lab node's status could go stale after an edit to its source. A source now gets the refresh it is waiting for as soon as whatever was holding it up finishes.

## [2.8.191] — 2026-08-18

### Added

- **A NetBox source can now accept a self-signed or mismatched certificate, exactly as an EVE-NG source can.** The option that shipped for EVE-NG in 2.8.190 was needed here for the same reasons: a self-hosted NetBox is commonly behind a self-signed certificate, or reached by IP address with a certificate that never listed that address — and until now the connection simply failed, with a raw OpenSSL code and no remedy named. **Allow a Self-Signed or Mismatched Certificate** — on the NetBox source form, under **Advanced options**, off by default — connects without checking the server's certificate **for that source only**; every other source, and everything else VS Code does, keeps full verification. What you are agreeing to differs from EVE-NG's in the part that matters most: the traffic is encrypted but **unauthenticated**, and what travels over it is **your NetBox API token**, sent on every request. A token is a bearer credential with nothing standing behind it, so anyone who captures it holds your NetBox's read access until you revoke it. Reasonable for a self-hosted NetBox on a network you trust; not for one reachable from outside it. Two limits, stated plainly: the option does nothing on an `http://` base URL, which is not encrypted at all; and with it on the connection is made directly and **does not use VS Code's `http.proxy` setting**, so a proxied source can start failing for reasons that have nothing to do with the certificate. Certificate failures now name the option instead of stopping at a code — self-signed, wrong name for the address you dialled, a private certificate authority whose chain the server does not serve, an incomplete chain, or expired/not-yet-valid (usually a wrong clock on one end). Every sync that actually runs with verification off says so in its plan, so the choice does not go quiet after you make it. One consequence to expect, so it does not read as a bug: adding the option changed the shape of the NetBox source form, and Nexus deliberately refuses to hand saved credentials to a source whose form has changed underneath it — so **a NetBox source carrying a stored form fingerprint asks once, on its next sync or edit, to confirm passing its saved credentials on** — while a source saved by a build old enough to predate that stamp is brought up to date silently, with no prompt at all. The prompt stops once that source has actually been saved or synced through: choosing Continue and then cancelling the form, or a sync that fails, leaves it to ask again next time. EVE-NG sources are unaffected; they answered this prompt in 2.8.190.
- **Sync one source straight from its folder in the tree.** The folder an inventory source syncs into now carries an inline **sync** icon, and **Sync Inventory Now** on that folder's right-click menu, so re-syncing one source is a click on the tree instead of a trip through Settings. It appears when that folder exists and **exactly one** source targets it — two sources sharing a folder get no icon, because there is no honest answer to which one it would sync, and a source targeting the root has no folder row to carry it. It is not EVE-NG-specific: a NetBox source's target folder gets the same icon. Every other action on that folder — connect, rename, add, remove — is unchanged.

### Changed

- **A sync now brings lab status current by itself, and Refresh Lab Status has left the Command Center's `...` menu.** **Refresh Lab Status** was a second round trip to learn something the sync had already been told: the crawl reads every node's running/stopped state to build the tree, then threw it away. A completed EVE-NG sync now applies it — each node's `(running)`/`(stopped)` tag, its ▶ badge and — on a node you are not connected to — its status dot all come up to date on the sync itself, at no extra request, including the stopped nodes that **Include Stopped Nodes** keeps out of the sync's own device list. With that true, the **Refresh Lab Status** entry is gone from the Command Center title menu, which is not where a VS Code view puts an action of that kind. The command itself is unchanged and still on the **Command Palette**, the background poll still runs if you have set `nexus.inventory.statusPollSeconds`, and starting or stopping a node still refreshes by itself. Worth knowing if you relied on that menu item: polling ships **off** (the setting defaults to `0`), so the palette command is now the only manual way to trigger the console-port heal between syncs — though a sync heals the address too, through its own ownership rules. Two limits, so a partial picture is never silent: a crawl that stopped at one of its limits updates only what it reached and says so, and past 10 000 nodes the live picture stops being recorded. On most sources that is the same 10 000-node limit which stops the import itself, and the sync names it as it always has. The two come apart only when **Include Stopped Nodes** is off and the filter holds the import under the limit while the crawl still passes 10 000 nodes — and there the sync says exactly that: the lab and node lists are complete, the running/stopped state past that point was not recorded. Either way a limit is named rather than quietly leaving the rest unknown.

### Fixed

- **A long EVE-NG sync no longer dies partway through with an unexplained `HTTP 412`.** EVE-NG expires sessions aggressively, and a sync large enough to take a while — the report that found this was a ~660-node Professional server — could outlive its own login and stop with `HTTP 412: {"code":412,"status":"unauthorized","message":"User is not authenticated or session timed out (90001)."}`, leaving the inventory half-crawled. Trying again usually worked, purely because the next attempt began with a fresh login. The silent re-login-and-retry that exists for exactly this case was never firing, because **EVE-NG does not answer `401` when a session ages out** — it answers `412` and says *unauthorized* only in the body, so a retry keyed on the HTTP status alone saw nothing to act on. The decision now reads the response envelope too: an `unauthorized` status, an in-envelope code of 401/403, or the parenthesised `(90001)` sub-code all count, and any of them buys exactly **one** silent re-login and one retry — never a loop, so a genuinely wrong password still fails immediately instead of hammering the login endpoint. Deliberately narrow in three ways: it is not a blanket retry of every `412` (EVE-NG uses that status for ordinary refusals too, which a retry would only report one round trip later), it is not a text search over the response (a proxy's error page is not an EVE-NG envelope, whatever words it contains), and the sub-code is matched only in its parenthesised form, so a message that merely happens to contain those digits is not read as an expired session. The same fix covers **Start Node** and **Stop Node**, which travel a second copy of that retry — fixing only one of them would have left node control failing on precisely the server that reported this.

## [2.8.190] — 2026-08-18

### Added

- **An EVE-NG source can now accept a self-signed or mismatched certificate.** EVE-NG ships a self-signed certificate by default, and a server reached by IP address fails the certificate's name check unless that certificate happens to list the IP itself — which most do not, though a certificate certainly can — so an `https` home lab was previously impossible to add at all, and failed with a bare error code that named no remedy. A new checkbox on the EVE-NG source form, **Allow a Self-Signed or Mismatched Certificate** — under **Advanced options**, off by default — connects without checking the server's certificate, **for that source only**: other sources, and everything else VS Code does, keep full verification. Be clear-eyed about what the tick buys: the connection is encrypted but **unauthenticated**, so anything on the network path can intercept it — **including the EVE-NG username and password, which are sent over it**. Reasonable for a lab box on a network you trust; not for one reachable from outside it. The choice never goes quiet after you make it: every sync that runs with verification off says so in its plan, and a source with the option on reopens its edit form with the Advanced section already expanded rather than tucking away a switch that is currently in effect. Two limits stated plainly: the option has **no effect on an `http://` base URL**, which is not encrypted at all; and with the option on, the connection is made directly and **does not use VS Code's `http.proxy` setting** — worth knowing before blaming the certificate if a proxied source stops connecting. Certificate failures now name this option instead of stopping at a raw code, whether the certificate is self-signed, does not cover the address you dialled (the usual case for a server reached by IP), comes from a private certificate authority whose chain the server does not serve, arrives with an incomplete chain, or is expired or not yet valid (usually a wrong clock on one end). And one consequence to expect, so it does not read as a bug: adding the option changes the shape of the EVE-NG source form, and Nexus deliberately refuses to hand saved credentials to a source whose form has changed underneath it — so **each EVE-NG source you already have asks once, on its next sync or edit, to confirm passing its saved credentials on**. The prompt stops once that source has actually been saved or synced through — choosing Continue and then cancelling the form, or a sync that fails, leaves it to ask again next time. NetBox sources are unaffected.

### Changed

- **One warning about address-less devices, instead of two.** A sync used to print two overlapping lines about devices with no console address — one counting what the source returned, one counting what the sync created — and 2.8.189's notes could only tell you to expect both and explain how they differed. There is now a single line, and it says more than either of the old two: it counts what this run added without an address and, when there are any, how many were **already** placeholders from an earlier sync — naming the split when both apply. A downgrade — a server that *had* an address and lost it — keeps its own separate line, because losing a working address is a different event from never having had one. This also cures a genuine double-count: a device that was both nameless and address-less used to be reported twice, under two different reasons; it now appears once, under the one that actually keeps it from becoming a server — the missing name.

### Fixed

- **A partial lab-status refresh now says it was partial.** The crawl behind **Refresh Lab Status** is bounded — deliberately, so a huge lab tree or a slow EVE-NG box cannot hang the refresh — which means it can stop before covering everything, leaving some nodes' running/stopped state stale or still `unknown`. Previously it did so with no indication at all, and a partial refresh was indistinguishable from a complete one. A manual refresh now warns when that happens, naming the affected sources (up to three by name). The message deliberately names no cause: the crawl stops on a time budget or on a size limit, and the remedy is the same either way — narrow the source's **Root Folder** or **Lab Filter** until the lab tree fits inside the crawl's limits. Automatic status polling stays silent by design: a warning on every tick would nag endlessly about a lab that is merely large. And the warning is only voiced while it is still true — if a later refresh has already replaced the partial status with a fresh one, or the source was removed or replaced in the meantime, nothing is said.

## [2.8.189] — 2026-08-17

### Added

- **EVE-NG labs are now an inventory source, next to NetBox.** Point a source at the base URL of an EVE-NG web UI with the username and password you log into it with (the password is stored in VS Code SecretStorage), and the sync walks the lab tree: **labs become folders** — named after the lab file, nested to mirror where the lab sits — **and nodes become telnet servers** on their console ports, which is what the recent telnet work was for. When EVE-NG reports a console on `127.0.0.1` or `0.0.0.0` — its usual answer, since it is describing its own machine — Nexus substitutes the host from the base URL, and a **Console Host Override** wins over both, for a server behind NAT. A **Root Folder** narrows the crawl to part of the tree, a **Lab Filter** matches a case-insensitive substring of a lab's path, and **Include Stopped Nodes** is on by default — turning it off makes a stopped node look deleted to the sync, so the source's Removed-Device Policy acts on it. Re-syncing follows a node renamed inside its lab, exactly as NetBox sources follow a renamed device — but **renaming or moving a lab is a re-identification, not a rename**: EVE-NG exposes no lab-stable identifier to key on, so a node's identity carries the lab's path, and changing that path makes every node in the lab read as a new device. The old servers are handed to the source's Removed-Device Policy — moved to `_orphaned` under the default — and the nodes arrive again as brand-new servers, without the credentials and hand edits you had put on them. Reorganize the lab tree before you invest in per-server settings, not after. The crawl is bounded by a two-minute wall-clock budget, so a huge folder tree or an EVE-NG box that stops answering cannot hang a sync or a status refresh: the crawl stops where it is and keeps what it found. On a **sync**, the plan's warnings name the deadline rather than pretending the inventory is complete, and a crawl that stopped short never prunes. A **status refresh** is bounded by the same budget but reports its partial result silently — there is no warning, and a node the crawl never reached keeps whatever state it last had — so on a very large or slow lab tree some nodes' running/stopped state can be stale, or still `unknown`, after a refresh. Two limits to know: self-signed HTTPS is not supported — use `http://` or a trusted certificate — and **Community edition is the certified target**; the client detects Professional and works against it, but adds a warning to every sync saying Pro support is preliminary until it is validated against a real Professional server. (With two providers to choose from, the command is now simply **Add Inventory Source** — picking a provider is the first step.)
- **See which labs are running, live.** Run **Refresh Lab Status** (Command Palette, or the Command Center's menu) and every EVE-NG node shows its state: a running node gets a green dot and a `(running)` tag, a stopped one a hollow grey dot and a `(stopped)` tag, and a green ▶ rides on every running node's own row as well as on the lab folder holding it — so a glance at the tree tells you which labs are up. On a node you are already connected to, the green plug icon stays (losing it would cost you the more useful fact), so there the ▶ and the `(running)` tag are what carry its lab state. A node's tooltip carries a `Lab status:` line, reading `unknown — run Refresh Lab Status` until a refresh has answered. To keep it current automatically, set `nexus.inventory.statusPollSeconds` (0–3600): it polls while the Command Center is visible. **Polling is off by default** (the setting ships at `0`), and only EVE-NG sources report status — NetBox rows never show these tags. A status refresh also repairs a moved console: EVE-NG hands out telnet console ports dynamically, so a restarted node often comes back on a new port, and the refresh updates the stored port so the next connect goes to the live console instead of a dead one. Only an address the sync owns is healed — a port you set by hand is never touched — and an already-open terminal keeps the port it connected on; the heal affects the next connect only.
- **Start and stop lab nodes from the tree: Start Node / Stop Node.** On an EVE-NG node's right-click menu (and in its row-click actions), in their own group above the connect actions: **Start Node** on a stopped node, **Stop Node** on a running one. They appear only when the node's state is known — a freshly synced source shows neither until **Refresh Lab Status** has run — and they are deliberately absent from the Command Palette, since they only make sense against a specific node. A progress notification shows while the request runs, and the confirmation is honest about the lag: the request returns before the node has finished booting, so the toast says the status will catch up on the next status refresh — one is fired right away, but expect the tree to trail a freshly started node by a refresh or two. Start/stop is tested against Community; on Professional it uses a different call and remains preliminary, like the rest of Pro support.

### Changed

- **A device with no usable console address now syncs to a visible, addressless server — and that includes NetBox.** Previously such a device — a NetBox row with no IP, a stopped EVE-NG node, a node with only a VNC/HTML5 console — was skipped, with a warning saying how many were dropped. Skipping had a real cost: a device missing from the tree reads as deleted at the source, so the Removed-Device Policy would act on it. Those devices now arrive as servers with no address: the tree marks them `(no address)`, the tooltip says there is no console address yet, the sync plan shows `(no address)` where an address would be, and the sync's own aggregate warning counts what it added without one (with a twin line for any that lost an address they used to have). Expect **two warning lines about the same devices, not one**: the provider reports what the source returned — how many devices NetBox holds no usable SSH or telnet address for, or how many EVE-NG nodes came back with no telnet console — and the sync reports what it did with them. Both lines are true and they count different things: the provider's covers every addressless device in the fetch, including placeholders an earlier sync already created, while the sync's covers only what this run added. If you sync from NetBox, expect new rows for devices — PDUs, patch panels, anything without an IP — that earlier releases reported as skips; they are the same devices, now visible. An addressless server refuses, by name, everything that needs an address — Connect, Test Connection, file browsing, Deploy SSH Key, port forwarding — instead of reaching for a handshake against nothing, and it is not offered as another server's jump host or IPMI gateway. Its BMC settings still work: an addressless server with an IPMI / BMC Host keeps its BMC actions, because those dial the BMC's own address and never the server's. The exception is worth knowing, because a placeholder makes it newly possible: where a server reaches its BMC *through* another server as an IPMI gateway and that gateway is the record now sitting without an address, the BMC command stops and says which gateway is unavailable, rather than quietly falling back to running from this machine — where an overlapping private address can reach a different device entirely, which is not what you want a chassis or power action pointed at. It upgrades by itself when the source reports an address (a stopped node started, an IP assigned in NetBox), or type a host into its edit form and it becomes an ordinary addressed server — which the ownership rule below then treats as your hand-typed address.
- **A synced server's address is now yours once you've edited it.** This is a deliberate behavior change, not a bug fix: a synced server's host and port were written from the source unconditionally on every sync, so a console address you had corrected by hand was silently stomped by the next run. They now follow the same ownership rule as every other synced field — the sync keeps them current while the record still holds exactly what the sync wrote, and hands off permanently once you have edited them. A device whose address genuinely moves at the source is still followed, and the same rule guards the downgrade: a node that loses its console reverts to an addressless placeholder only if the sync owns the address — a hand-typed one is kept and the server stays addressed. One legacy edge, stated plainly: a server synced by an older build carries no record of who owns its address; that record is established on the first re-sync under this build, but only if the address still matches the device's at that moment. A device whose address changed in between reads as hand-edited from then on — re-align the address by hand once to give it back to the sync.
- **The BMC actions now appear only on servers with a BMC.** **Connect BMC Serial Console** and **Open BMC Web Console** used to sit on every server's right-click menu and answer with an explanatory error when the server had no IPMI / BMC Host set; they now show only on servers that have one. Nothing changes on a server that is set up — including an addressless placeholder carrying a BMC address.

### Fixed

- **A NetBox sync no longer says it skipped devices it actually added.** The NetBox provider kept the warning from when a device with no usable IP was dropped — *"N devices without a primary IP were skipped."* — while the same devices are now created as addressless placeholders and counted as such by a second warning, so one sync could show two notices that contradicted each other, one of them simply untrue. The provider now reports only what it saw at the source (how many devices NetBox has no usable SSH or telnet address for); what became of them — added, added without an address, or skipped — is said once, by the sync that decides it. The same count was also wrong in the other direction: it looked for an SSH address only, so a device reachable solely over telnet, which syncs into a working telnet server, was reported as having no address at all.
- **A script is now matched to the transport its session was actually opened with.** Whether an open session counts as `ssh` or `telnet` for a script's `@target-type` was read from the server profile's current setting, so editing a profile's protocol while its terminal was still open reclassified the live connection — an open SSH session could be offered to (and accepted by) a telnet-targeted script, and the reverse, firing `sendLine`/`expect` automation down the wrong transport. The transport is now recorded on the session when it connects and never changes afterwards.
- **A sync can no longer assemble a telnet profile pointing at an SSH port.** On a device offering both transports, the address and the protocol were decided by two independent rules, and when you had hand-set the protocol the two could compose into a server that dials one transport's port speaking the other — and every later sync rebuilt it the same way. The address is now chosen to match the protocol the record will actually have, and the username that rides with an endpoint is taken from that same endpoint; where the device offers no endpoint of the record's transport, the address is left alone rather than replaced with the wrong transport's.
- **The server form no longer rewrites a hand-set port, and a form left open no longer resurrects stale hidden fields.** Switching a profile's protocol back and forth silently reset a deliberate SSH-on-23 (or telnet-on-22) port to the protocol default; the swap now fires only while the port still holds an untouched default. And a telnet server's dormant SSH fields — kept off-screen so switching back to SSH restores them — are now taken from the record as it is when you save, not as it was when the form opened, so deleting the linked auth profile while a telnet edit form sits open no longer lets the save re-attach the deleted link.
- **A malformed telnet subnegotiation can no longer grow without bound.** One escape path in the parser skipped the size cap, so a peer streaming the right two-byte pattern could grow a buffer indefinitely — the out-of-memory the cap existed to prevent. Both paths now share one capped append; an oversized subnegotiation is abandoned and its bytes reprocessed as ordinary data, matching how other malformed sequences are treated.
- **Renaming a server can no longer wipe out a concurrent change.** The rename dialog captured the whole server record when it opened and wrote the whole record back on submit, so anything that changed while it was open — another window's rename, a background console-port heal — was silently reverted. It now re-reads the record at submit, changes only the name, and backs out with a message if the server was removed or renamed underneath it.

## [2.8.188] — 2026-08-17

### Added

- **Telnet, as a protocol on the servers you already have.** A **Protocol** dropdown on the server profile switches a connection between SSH (the default, and what every existing profile stays on) and raw telnet — for console servers, virtual-lab consoles, and the gear that still offers nothing else. It is a per-server switch, not a second kind of profile: choose Telnet and the credential fields hide themselves, because **telnet has no login of its own** — you authenticate at the device's own prompt, in the terminal, and Nexus never prompts for a password or touches the credential vault on a telnet connect. Telnet is cleartext and unauthenticated by design; use it on a management network you trust. Nexus speaks the negotiation properly rather than dumping bytes at the socket: it accepts the server's echo and suppress-go-ahead offers, answers terminal type with `xterm-256color`, and reports the window size on every resize, so full-screen tools and line editing behave — including at widths where the size byte collides with the protocol's own escape byte, the classic place hand-rolled telnet breaks. Sequences split across packets, embedded `0xFF` bytes and `CR NUL` line endings are all handled, and the client never gets into a negotiation loop with a server that answers everything.
- **A telnet tab is a first-class Nexus terminal.** Highlighting, the scrollback capture buffer, Reset / Clear Scrollback / Copy All, auto-trigger macros, session transcripts and the activity indicator all work exactly as they do on SSH, and the session shows in the Connectivity Hub like any other. Scripts get a new `@target-type telnet`; `ssh` and `telnet` are deliberately separate, so a script written to expect an SSH login is never fired at a telnet console by mistake. Terminals left stranded by an extension-host reload are reported for telnet tabs too.
- **NetBox (and any inventory provider) can now describe telnet consoles.** The inventory contract gains a `telnet` endpoint kind: a device whose only usable endpoint is telnet syncs to a telnet server, on port 23 rather than 22. A device offering **both** ssh and telnet maps to SSH, whatever order the endpoints are listed in — where both exist there is no case for choosing the one without authentication, file transfer or tunnelling. If you switch a synced server's protocol by hand, later syncs leave your choice alone; a device that genuinely changes transport at the source is still followed. Devices that offer neither are still skipped, and now say so in those words.

### Changed

- **Downgrade note.** A configuration exported from 2.8.188 or later and imported by an *older* build loses the protocol: the older build has no concept of one, so a telnet server arrives as an SSH server and will try to authenticate against the telnet port. There is no way to avoid this from the newer side — the field simply does not exist in the older schema — so re-set the protocol after upgrading again, or keep the export for a build that understands it. Exports move forward without loss in the usual direction.
- **SSH-only features refuse a telnet server up front, by name.** File browsing (SFTP), port forwarding — including dragging a tunnel profile onto the server — Test Connection and Deploy SSH Key all name the feature and the server instead of reaching for an SSH connection and surfacing a raw handshake error several seconds later, against a port that is answering perfectly well.

## [2.8.187] — 2026-08-16

### Fixed

- **IPv6 addresses are no longer cut in half.** The built-in IPv6 highlighting rule stopped at the first group after a `::`, so `fe80::b3ff:fe1e:8329` highlighted as `fe80::b3ff` and `2001:db8::8a2e:370:7334` as `2001:db8::8a2e` — the shortened forms that make up most real `ip -6 addr` / `show ipv6 interface` output were the ones it got wrong. Compressed addresses now highlight whole. IPv4-mapped and IPv4-embedded addresses are covered too: `::ffff:10.0.0.5` from `ss -tn` on a dual-stack socket, and NAT64 forms like `64:ff9b::1.2.3.4`, used to break at the colon and have their dotted tail coloured by the IPv4 rule instead. Full eight-group addresses, `::1`, and trailing-compressed forms like `fe80::` still match; a bare `::`, `std::map`, a `12:30:45` timestamp and a plain IPv4 address still correctly match nothing. (The rule continues to ship switched off — it is one of the two most expensive built-in patterns — so turn it on with its checkbox in the Highlighting Rules editor.)
- **Built-in rule names and descriptions now reach people who had already saved their rules.** Saving in the Highlighting Rules editor writes the entire rule list to your settings, and VS Code never merges array settings, so anyone who had saved before the names were added kept a permanently nameless list — and would have kept the broken IPv6 pattern forever. Saved rules that still match a built-in are now upgraded as they are read: a superseded built-in pattern is replaced with its current one, and a missing name or description is filled in — only while the rule still matches the way the built-in does (its regex flags are unchanged: two of the built-in names literally say "case-sensitive"), and the description additionally only when the rule still carries the built-in's own styling, since the built-in descriptions mention the colour. Anything you customised is left alone — colour, flags, bold, underline and the enable checkbox are never touched, a name you typed yourself is never overwritten, and rules are never silently added back or removed. Your global settings are tidied up once at startup so the corrected rules also show up in exports, and importing a configuration from an older install upgrades its rules on the way in rather than bringing the stale ones back.
- **Reset All now also resets highlighting rules.** "Reset all Nexus settings to their defaults" (and a Terminal-category reset in the settings panel) skipped `nexus.terminal.highlighting.rules`, so the one setting most likely to be causing unexpected highlighting survived the reset. Resets from other categories still leave it alone.

## [2.8.186] — 2026-08-16

### Changed

- **Releases are now automatic.** Merging a version-bumped change to `main` creates the release tag and runs the full pipeline — GitHub Release with the VSIX attached, VS Code Marketplace, and Open VSX — with no manual tag push. Putting `[skip release]` in the merge commit message defers a release (push the tag later to publish it), merges that don't bump the version release nothing, and a manually pushed tag still releases exactly as before. The repository's **Latest** release badge now follows version order rather than publish order, so re-publishing or backfilling an older version can never displace the newest one. This release ships the `nexus.scripts.maxReadSizeMb` setting (2.8.184) and `nexus.include()` (2.8.185) to the marketplaces — see those entries below.

## [2.8.185] — 2026-08-15

### Added

- **Scripts can now be split across files: `await nexus.include("./lib/helpers.js")`.** A script body cannot use `import` or `require`, so a long automation had to live in one file. `nexus.include()` loads another `.js` file as a module and resolves to its exports — CommonJS-flavoured, so a library exports with `exports.login = ...`, `module.exports = ...`, or simply by returning a value when it never touches `exports`. **Relative paths resolve against the file they are written in**, for `nexus.include` and for `nexus.fs` inside an included file alike, so a library folder that ships its own data files works no matter which script pulls it in; libraries may include their own siblings, up to 16 levels deep. A library is just an unmarked `.js` file: without the `@nexus-script` marker it never appears in the Scripts view, the CodeLens or any picker — and a *marked* file is refused as a library (`IncludeIsScript`), because that marker means "entry point". Every module is loaded once per run (later includes get the same exports object; a module that threw keeps throwing rather than half-running again), a run always picks up your latest **saved** library code, circular includes are refused with the loop spelled out (`main.js → lib/a.js → lib/b.js → lib/a.js`) rather than handing back a half-built object, and a diamond — two libraries sharing one helper — is not a cycle. Includes inherit everything `nexus.fs` reads have: the same configurable size cap, UTF-8 requirement, 30-second deadline, containment rules and Output Channel logging, plus caps of 16 levels of nesting, 64 distinct modules per run, and 48 MiB of combined module source per run (so a run that would outgrow the script worker's heap is refused with a named error instead of dying in an allocation failure). Bundled IntelliSense type definitions are now v7 (adding `nexus.include`, `module`/`exports` inside included files, and the include error codes); workspaces holding an older copy are rewritten on the next script command.

### Fixed

- **Script errors now name the real file and the real line.** An uncaught error used to report `<anonymous>` with a line number two higher than the file's — so the one number you needed to find the failing line was quietly wrong, for every script, whether or not it included anything. The Output Channel (one click from the failure toast's **Show Output** button) and `log.error(err)` now report the actual file name (the entry script's, or the included module's) and its true line and column, measured against the runtime's own function wrapper rather than assumed. Two limits are stated rather than papered over: a **syntax** error still carries no location at all (V8 provides none when a script fails to compile), so the message names the file it was compiling and leaves the line to your editor's diagnostics; and a stack a script reads out of `err.stack` itself is not rewritten — pass the error to `log.error(err)`, or let it propagate, for the corrected form.
- **`log.error(err)` no longer writes `{}`.** Passing an Error to `log.info` / `log.warn` / `log.error` — the shape of nearly every `catch` block — serialised to an empty object, because an Error's message and stack are not enumerable properties. The single most common logging line in any script recorded nothing at all. Errors now render as their (line-corrected) stack, or their message when they carry none.

## [2.8.184] — 2026-08-15

### Added

- **The `nexus.fs` read limit is now a setting: `nexus.scripts.maxReadSizeMb`.** Reads through `nexus.fs.readText` / `nexus.fs.readJson` were capped at a fixed 4 MiB; that is now the default of a setting you can move anywhere between 1 and 16 MiB. The value is snapshotted when a script run starts, so changing it never moves the limit under a script that is already running, an out-of-range value is clamped to the nearest bound, and a non-numeric, zero, or negative value falls back to 4 MiB rather than leaving reads uncapped or capped at zero. `FileTooLarge` errors now report the cap that was actually enforced — `err.maxBytes` and the error message quote the run's own effective cap, not a hardcoded 4 MiB. Bundled IntelliSense type definitions are now v6; workspaces still holding a v5 copy are rewritten on the next script command.

## [2.8.183] — 2026-08-15

### Added

- **Scripts can now read files, through a supported, read-only, scoped API: `nexus.fs`.** `nexus.fs.readText(path)`, `nexus.fs.readJson(path)`, and `nexus.fs.exists(path)` resolve relative paths against the running script's own directory, and refuse anything outside that folder or the configured Nexus scripts folder — traversal, absolute paths, and sibling-directory tricks are all caught by the same lexical containment check. Reads are capped at 4 MiB and must be valid UTF-8; every access — success or refusal — is logged to the "Nexus Scripts" Output Channel with the resolved path. `readJson` throws a `SyntaxError` (`code: "InvalidJson"`) on malformed input, naming the file in the message. IntelliSense picks this up automatically: the bundled type definitions are now v5, and every workspace still seeded with an older copy is rewritten on the next script command.
- **A `nexus.fs` call never blocks a script for more than 30 seconds, and a broken filesystem cannot take the extension host down with it.** A hung remote filesystem or a dead network mount produces reads and probes that would otherwise never return; every call now settles within 30 seconds — the wait for a slot included — throwing `ReadFailed` with a "timed out" message when the filesystem never answered. `exists()` makes the same distinction everywhere it matters: a file that is genuinely absent returns `false`, while a probe the filesystem failed to answer (permissions, an unavailable provider, a timeout) throws `ReadFailed` — a script never mistakes "I couldn't tell" for "definitely not there". Behind the scenes, parallel reads and probes are throttled through small host-side pools with hard bounds on memory (~48 MiB worst case however many files a script fans out over) and on the operations a stalled provider can leave behind; a degraded pool recovers by itself the moment the stall clears, oldest waiter first, and cleaning up after a mass timeout is instant rather than proportional to the pile.
- **Scripts now refuse to start in a Restricted Mode (untrusted) workspace.** A script runs arbitrary JavaScript with your full user permissions, so every script-start command — the palette, the CodeLens, the tree's quick-run, and "Connect/Open and Run Script…" for SSH, Serial, and Local Shell — now hard-refuses with an explanatory message and a **Manage Workspace Trust** button when the workspace isn't trusted. The extension also now explicitly declares `capabilities.untrustedWorkspaces.supported: false` in its manifest, making previously-implicit VS Code behavior an audited, intentional statement.

### Fixed

- **An absolute `nexus.scripts.path` now works in Remote-SSH workspaces.** Configuring the scripts folder as an absolute remote path produced a local-disk location internally, so the folder resolved to the wrong machine; the path now stays on the remote host (Windows-style drive paths included), and scripts there can read files across the configured folder as documented.

### Changed

- **`docs/scripting.md`'s security section no longer claims scripts can't read files or spawn processes.** They always could — `await import("node:fs")` and `await import("node:child_process")` work inside the Worker, same as any other Node code — the docs just didn't say so. The rewrite states the real boundary (no `vscode` import, nothing else), documents `nexus.fs` as the supported/audited path for file reads, and calls out that `worker.terminate()` (used to stop a script) does not kill child processes the script spawned. Direct Node module imports remain possible but unsupported.

## [2.8.182] — 2026-08-14

### Added

- **Highlighting rules can now carry a name and a note, and be switched off without deleting them.** Each rule in `nexus.terminal.highlighting.rules` may now set an optional `label` (a short display name), `description` (what it matches and why), and `enabled` (defaults to `true`). The Highlighting Rules editor shows the label as the row's primary text with the pattern underneath in a dimmer, monospace line, and a new checkbox on every row lets you keep a rule saved while switching it off — the pattern is not retyped if you turn it back on later.
- **IPv6 and UUID highlighting are back — shipped disabled.** 2.8.181 removed these two rules outright for performance, with the only way back being to hand-type their regex into a new rule. They are now back in the default rule set, positioned next to the IPv4/MAC rules, both with `enabled: false`: still off by default (they remain the two most expensive built-in patterns, together costing more than every other rule combined), but a tick in the Highlighting Rules editor turns either on — no regex to paste. This supersedes 2.8.181's "add it back with **Add Rule**" instructions. If you already customised your highlighting rules, nothing changes for you; this only affects the set Nexus ships with and what **Reset to Defaults** restores.

### Fixed

- **The returning IPv6 rule now matches addresses whose zero-compression reaches the end.** The pattern 2.8.181 told you to paste never matched `fe80::` or `2001:db8::` — every form it knew required a hex group after the final `::`. The rule that ships in this release covers trailing compression as well. The bare all-zeros address `::` stays deliberately unmatched: in terminal output a lone `::` is almost always a C++ or Ruby scope operator, not an address.
- **Reordering a rule while the edit form was open could save the edit onto the wrong rule.** Moving a rule with Up/Down no longer confuses the editor about which rule is being edited — previously, staging the edit after a reorder could overwrite whichever rule had been moved into the edited rule's old position, leaving the rule you were actually editing untouched.
- **The "Unsaved changes" indicator now clears when you undo your changes.** Toggling a rule's checkbox off and back on (or otherwise returning the list to exactly its saved state) no longer leaves the editor claiming there is something to apply.
- **Backups and settings exports/imports made before this release are unaffected.** A highlighting rule saved without `label`/`description`/`enabled` still imports and applies exactly as before; the three fields are additive and optional.

## [2.8.181] — 2026-08-12

### Fixed

- **Typing in a terminal feels immediate again.** Every character a session received was held back for up to a tenth of a second before it was drawn, whether or not there was anything to do with it. Highlighting needs to hold a little output back — a match can be split across two arriving chunks, and colouring only half of an IP address would look worse than not colouring it — but that hold was being applied to *everything*, including a keystroke echoing back to you, and including sessions where highlighting was switched off entirely. That is why turning highlighting off never quite fixed the lag it seemed to cause. Now: with highlighting off, output is drawn the instant it arrives, with nothing in the way. With highlighting on, output is drawn 15 ms after it stops arriving, rather than being held for a flat tenth of a second, and the end of a burst — the shell prompt you are waiting to type at — arrives complete in one go, rather than in two pieces a tenth of a second apart. Output that never stops arriving is drawn anyway: a slow console dribbling out one character at a time, or a device streaming a single unbroken line, is now on the screen within 90 milliseconds of its arrival rather than waiting for a pause that may never come — faster than the tenth of a second the old flat hold gave that pattern. That 90 milliseconds is counted from the oldest character still waiting to be drawn, so a line gets the full allowance from its own first character: at 9600 baud — the slowest console rate in common use — 90 milliseconds is about 86 characters, so an ordinary 80-column line reaches its own line ending and is highlighted whole, and continuous output does not accumulate a split every 90 milliseconds the way an allowance counted from the start of the burst would. A match split across two arriving chunks still highlights correctly whenever both halves are in before that allowance is up; what can still split one is output that runs 90 milliseconds with no line ending at all, and then only the single token that happens to straddle that moment — everything either side of it highlights as usual.
- **A long-running full-screen program no longer makes its terminal slower and slower.** `htop`, `watch`, `vim`, and progress bars that redraw with a carriage return rather than a new line produce output with no line breaks in it at all, and the buffer behind **Copy All** was keeping every byte of it for the life of the session — growing without limit and re-copying itself on every chunk that arrived. A terminal left on a monitoring command for an afternoon could end up spending tens of milliseconds of work per chunk on nothing but that copying, on top of steadily consuming memory. The buffer now keeps the last 64 KB of an unbroken line, which is far more than any real terminal line, and the cost per chunk stays flat no matter how long the session runs. Copy All is unchanged for ordinary output.
- **A session transcript no longer stops recording for good when it fails to roll over to a new file.** When a transcript reaches its size limit it closes the file it has been writing to, shifts the older copies along, and opens a fresh one. If that last step failed — a logs folder that had been moved or deleted mid-session, a network share that dropped for a moment, a backup or antivirus tool holding the file — the transcript was left with no usable handle on the file and never obtained another one. Recording stopped there and stayed stopped for the rest of the session, with nothing said about it, even when the condition cleared seconds later; each subsequent attempt also risked disturbing an unrelated file the extension had open. A failed rollover is now resumed from where it stopped, and the output held back in the meantime is written once the file is available again.
- **Session transcripts no longer write to disk on the terminal's critical path.** Recording a session wrote a chunk to the log file with a blocking call for every chunk that arrived. Writes are now batched and written in the background, flushed at least every quarter second and always when a terminal closes, a session disconnects, or the extension shuts down. The contents of a transcript, its ordering, and where it rotates are unchanged.

### Changed

- **Terminal output is no longer copied verbatim into a diagnostic log by default, and there is now a setting for it.** Every byte of every session — anything you typed, anything the remote echoed back, including passwords and keys — was being written to a plaintext log file inside the extension's storage folder, with no way to turn it off. It also cost a blocking disk write for each chunk, doubling the write volume of a busy session and occasionally stalling the extension for tens of milliseconds when the machine was already busy writing. That trace is now **off by default** and controlled by a new setting, **`nexus.logging.terminalOutputTrace`** — turn it on only if support asks for it. Connection, disconnection, and error logging is untouched and still always on, and session transcripts (`nexus.logging.sessionTranscripts`, on by default) remain the supported way to keep a record of a session.
- **IPv6 addresses and UUIDs are no longer highlighted by default.** Those two highlighting rules cost more than all of the other twenty combined — both have to be attempted at nearly every character of every line, and removing just those two roughly doubled how fast Nexus can colour plain terminal output. Everything else is unchanged: errors, warnings, status keywords, IPv4 addresses, MAC addresses, URLs, and interface counters all still highlight exactly as before. If you want IPv6 or UUID colouring, add it back in the Highlighting Rules editor with **Add Rule**:
  - IPv6 — pattern `\b[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4}){7}\b|\b(?:[0-9a-fA-F]{1,4}:){1,7}:[0-9a-fA-F]{1,4}\b|::(?:[0-9a-fA-F]{1,4}:)*[0-9a-fA-F]{1,4}\b`, colour magenta, flags `g`
  - UUID — pattern `[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}`, colour brightBlue, flags `g`

  If you have already customised your highlighting rules, your rules are yours and nothing changes for you — this only affects the set Nexus ships with, and what **Reset to Defaults** restores.

## [2.8.180] — 2026-08-12

### Fixed

- **Dragging files from a Windows network share (`\\server\share`) onto the File Explorer no longer reports a successful-looking upload while nothing reaches the server.** VS Code blocks file access to network hosts that are not in its `security.allowedUNCHosts` list, and that block was being swallowed and counted as a "skip", producing "Upload completed with skips (uploaded 0, skipped 1)". The block is now named for what it is, with a one-click fix: an error message identifying the host, and an **Allow Host…** action that — only after a confirmation dialog naming the host and the setting — adds it to VS Code's own trusted-hosts list and offers to reload the window if that is required. Nothing is written to that setting unless you confirm.
- **Downloading a file into a network share no longer disconnects every SSH terminal for that server.** The local destination is now checked on our side rather than deep inside the transfer library, so a rejected path fails as a single clear error instead of tearing down the SSH connection that all your terminal tabs share. That check only looks at the destination — it never creates or empties anything. A download no longer empties an existing local file up front; the file is only created or emptied once the remote file has actually been opened for reading. If the remote file is missing, has been rotated away, or the server is unreachable, whatever was already there — including a symbolic link — is left exactly as it was, and a download that fails into a path where you had no file yet creates no empty file at all. A partly downloaded file is always kept.
- **Uploading a file whose size the server reports as `0` no longer changes the permissions of the file it replaces.** Files that report a size of `0` (`/proc` entries, some appliances) take a different upload path, and that path could leave a remote file which only its owner could read or write readable and writable by everyone on that machine. It now leaves an existing file's permissions exactly as they were, and lets the server decide the permissions of a newly created file. Ordinary uploads were never affected.
- **Saving a remote file in the editor no longer rewrites its permissions.** Saving a file that only its owner could read or write — an SSH private key, a credentials file — silently made it readable and writable by everyone on that machine, on every save, and it happened the moment the file was opened for writing, so even a save that then failed had already widened it. Editor saves now leave an existing file's permissions exactly as they were, and let the server decide the permissions of a newly created file. The File Explorer's **New File** command, which shares this path and was creating world-writable files, is fixed with it. A save the server refuses — out of disk, over quota — is now reported as a failure instead of appearing to succeed. A save that stalls past the timeout is ended rather than left running, so it can no longer finish in the background and overwrite the save you made after it; ending it closes the file-browser connection to that server, which reconnects on your next action and leaves terminal tabs untouched.
- **A save-as-root the server refuses no longer wipes the file it was meant to update.** Saving a system file with sudo uploads your changes to a temporary file first, then moves that file into place as root. If the server refused the upload — out of disk, over quota, an appliance rejecting the path — the refusal went unnoticed, and the empty or half-written temporary file was moved over the original, destroying it while the save reported success. The upload is now confirmed before anything is moved, so a refused save fails with the server's own reason and leaves the file exactly as it was.
- **A file whose reported size is wrong can no longer exhaust memory and take down every session.** Files that report a size of `0` (`/proc` entries, some appliances) have to be read to the end to find out how big they really are; that read is now capped. Past the cap the transfer stops with a message naming the limit and the setting that controls it — `nexus.sftp.maxOpenFileSizeMB`, which now covers both opening a remote file in the editor and this kind of transfer. Ordinary uploads and downloads stream and are unaffected.
- **Transfers are verified.** After every upload and download, the destination's size is checked against the source. A transfer that moved no bytes — previously reported as success — now fails with an explicit "verification failed" message. Empty files still transfer normally, and files whose reported size is wrong (`/proc` entries, some appliances) now transfer their real contents instead of arriving empty.
- **Drag-and-drop upload summaries are honest.** Failures are counted as failures (with an error, not a "completed with skips" warning), unreadable files and folders each say why, skipped symlinks and unusable names are reported, and a drop that produced nothing usable now says so instead of doing nothing silently. This now includes failures on the server side too — a folder that could not be checked or created is a failure, not a skip.
- **A blocked network host is only asked about once**, even when the same share was dropped under different capitalisation (`\\NAS\share` and `\\nas\share`) in one operation.
- **The `Upload…` command now rejects file names containing unsupported characters** instead of sending them to the server, matching the drag-and-drop path.
- **Transfers to and from Windows network paths use gentler pipelining** (8 parallel chunks instead of 64), which stops a slow or stalled share from starving the extension host. Local-disk transfers are unchanged.

### Added

- **New "Nexus SSH" output channel.** Records SSH connection errors that were previously discarded — including keepalive timeouts, the usual cause of an unexplained "Connection lost" on every tab — plus connection closes, SFTP channel faults, blocked network-host access, and a per-transfer line with byte counts. No configuration; it is inert until you open it.

## [2.8.177] — 2026-08-10

### Fixed

- **Management-panel polish (Device Templates / Inventory Sources tabs).** A narrow panel no longer clips a source's right-most action — the row's action buttons wrap under the name instead. Re-opening a panel that is already the active tab now refreshes it (so a source's "synced N ago" line is current, not stale). Keyboard focus restores to the exact button you were on after the list refreshes, and clicking a row action whose record was deleted a moment earlier now says so rather than doing nothing silently.

## [2.8.176] — 2026-08-10

### Changed

- **Device Templates and Inventory Sources now open as management tabs, matching Auth Profiles.** `Settings ▸ Device Templates` and `Settings ▸ Inventory Sources` previously dropped into a Quick Pick menu while `Settings ▸ Auth Profiles` opened a proper editor tab — an inconsistency. Both now open a list panel in a tab: every template (or source) is a row showing what it configures, with its actions right there on the row — Edit and Delete for a template; Sync Now, Edit, Template Rules, and Remove for a source. Click a row (or press Enter) to edit it; the destructive action sits apart from the rest to prevent a misclick. The list refreshes live as things change, and every underlying confirmation, busy-check, and sync-plan preview is exactly as before — the panel only presents them. Editing still opens the same form, which still closes and confirms on save. Rows are sorted by name, long names and descriptions are kept on one line with the full text on hover, and the panels are fully keyboard- and screen-reader-navigable.

### Fixed

- **The Auth Profiles editor tab now carries the same header anatomy as the other Settings tabs** — its tab is titled "Auth Profiles" (matching its Settings entry) with a heading at the top, and its **Delete** button is separated from **Save** so the two are not adjacent.

## [2.8.175] — 2026-08-10

### Fixed

- **Saving a macro now visibly confirms the save, matching the auth-profile editor.** The Macro editor keeps its panel open after **Save** (so you can edit several in a row) but, like the auth-profile editor before it, gave no sign the save landed — the same silent re-render that read as "nothing happened," for the same reason (its one success signal was posted after the webview reload and lost the race). Save now shows a green **"✓ Saved"** indicator beside the Save button — baked into the render so it can't be lost — fading after a few seconds or the moment you edit again, plus a notification naming the macro. Save-success feedback is now consistent across every editor reached from Settings: the ones that stay open (auth profiles, macros) show the indicator, and the ones that close on save (device templates, inventory sources) confirm with their existing toast.

## [2.8.174] — 2026-08-10

### Fixed

- **Saving an auth profile now visibly confirms the save.** The Auth Profile editor kept the panel open after **Save** — the right choice for editing several profiles in a row — but gave no sign the save had happened: it re-rendered to an identical clean form, which read as "nothing happened, maybe it's broken." (Under the hood the one success signal it did send was posted *after* a full webview reload, so it raced the reload and never showed.) Save now confirms clearly and still leaves the panel open: a green **"✓ Saved"** indicator appears beside the Save button — baked into the render so it can't be lost to the reload — and fades after a few seconds or the moment you start editing again, alongside a notification naming the profile that was saved.

## [2.8.173] — 2026-08-10

### Added

- **Device templates apply a shared bundle of connection settings to the servers a sync creates.** Until now an inventory sync brought in a device's identity — its address, name, folder, and a single source-wide SSH auth profile — and nothing else, so a proxy, session logging, a multiplexing choice, a legacy-algorithm toggle, or a BMC login had to be set on every synced server by hand. A **device template** is a named, reusable bundle of exactly those settings — **Proxy**, **Auth Profile** (the SSH one), **Multiplexing**, **Legacy Algorithms**, **Session Logging**, **IPMI Auth Profile**, and **IPMI Gateway** (the server ipmitool runs on) — that the sync applies to matched devices and keeps current. Create and edit them with **New Device Template** / **Manage Device Templates** from the Command Palette or the settings hub; each field is tri-state — **Not set**, **Fill** (write only where nothing is set), or **Override** (replace source data and earlier-synced values) — and a template never holds secrets, so a proxy still prompts for its password on first connect. Bind a template to a source's devices with **Edit Template Rules**: a rule is a filter like `role=switch&site=syd` (keys `role, site, location, rack, tenant, status, platform, tag, name`; a repeated key is OR, distinct keys are AND, an empty filter matches every device) pointing at a template, and a source's own form also offers a single **Device Template** select that applies one template to everything it syncs. Where several rules match one device the settings **cascade per field** — the most specific rule wins each setting *it* sets, while broader rules still supply the rest, and the order you added the rules in never decides it. The three ownership rules the out-of-band IP sync already follows hold here too: **your own edits win** (a template never changes a value you set by hand), **clearing a template-applied value opts that server out** so it is not re-applied, and **changes apply on each source's next sync, not immediately**. Deleting a template leaves the values it already applied in place. **Apply Device Template** on a folder's right-click menu applies one to the servers under it straight away, outside a sync — and, because you asked for it there, the values it writes count as your own edits that later syncs will not touch, which is also how you replace a pre-template hand value that Override deliberately leaves alone.
- **A server can carry a second SSH address, and Nexus tries the other one when the first can't be reached.** A new **Alternate host** field (Advanced section of the server form) holds a second address — typically the IPv6 to the primary Host's IPv4, or the reverse, though it is any address at all. When a terminal can't reach the primary Host at the connection level — no route to it, connection refused, timed out, or a name that won't resolve — Nexus retries once against the alternate, and the terminal banner names the address that won. It falls back **only** on those transport-level failures: an authentication, host-key, key, or proxy failure is never retried on the other address, because it would fail there the same way and could cost a second credential prompt or trip a lockout. The scope is the **SSH terminal target only** — tunnels, jump hosts, and the connection pool stay on the primary Host in this release.
- **NetBox sync can choose which IP family is primary, and imports the other as the alternate.** A source's new **Primary IP Family** setting — **Automatic (NetBox primary IP)** (IPv6 when a device has both, matching the previous behaviour), **Prefer IPv4**, or **Prefer IPv6** — decides which address fills a synced server's Host. When a device carries both families, the *other* family's primary IP is written into **Alternate host** automatically, so a synced server arrives ready to fall back from one stack to the other with nothing typed by hand. The alternate is sync-owned exactly like every other synced field: an address you type into Alternate host yourself is never overwritten, clearing it is a per-server opt-out later syncs respect, and a device that stops reporting a second family keeps its last known alternate rather than having it erased. The out-of-band (BMC) address is unaffected by the family choice.

## [2.8.100] — 2026-08-09

### Added

- **BMC credentials come from an auth profile now, and the password never touches a command line.** Servers gain an **IPMI Auth Profile** link beside their IPMI / BMC Host (Advanced section of the server form) — the same auth profiles you already use for SSH, because an IPMI credential is a username and a password and that is exactly what an auth profile holds. One shared BMC account linked from every server is the shape most fleets actually have, and it is now one place to change it. The profile's username fills a new `${profile.ipmiUsername}` token, so `-U` stops being something you retype per macro; only the username and the saved password are read from the link, so a key or agent profile is accepted and simply supplies a username. The password reaches `ipmitool` through the terminal's environment (`IPMITOOL_PASSWORD`/`IPMI_PASSWORD`, which is what `ipmitool -E` reads) rather than through `-P` on the command line, which means it is no longer visible in `ps` on your own machine, in the terminal's scrollback, or in the transcript *Copy All to Clipboard* hands you for a ticket. If no password is stored for the linked profile, Nexus asks for one when the macro runs — masked, used for that run only, never saved.
- **A macro only receives that password if you tick the box.** The macro editor gains **Provide IPMI credentials**, under *Run in* and shown only for local-terminal macros, with a hint that says exactly what it grants and where the value goes. It is off unless you turn it on, and a macro that merely mentions an IPMI token gets nothing — what a macro's text happens to contain is not a decision anyone should be making on your behalf, since every command that macro then runs in that terminal can read the variable. A macro that uses the tokens without the box still runs; `ipmitool` prompts or fails on its own, and the send confirmation names the switch that is missing. The box is also stripped from every macro that arrives from outside this installation — a colleague's share bundle and your own restored backup alike, because nothing in a file on disk can tell those two apart. After restoring a backup, re-tick it on the IPMI macros you trust; that is the whole cost, and what it buys is that a shared macro can never arrive already holding the fleet's BMC password.
- **Two one-click BMC actions on a server's right-click menu.** **Connect BMC Serial Console** opens a local terminal already running the `ipmitool … -E sol activate` line for that server, credentials supplied the same way a ticked macro gets them — the shipped template's flow with the picker taken out. **Open BMC Web Console** opens the card's web interface in your browser; HTTPS by default, with a per-server **BMC Web Protocol** setting for the older iDRAC/iLO cards that serve nothing but plain HTTP (it says in the form what that costs you). Neither hides itself on a server that is not set up for it — a server missing a piece gets an error naming the field and where to set it, with an **Edit Server** button that opens the form with Advanced already expanded.
- **Four IPMI templates instead of one.** **Add Macro From Template** now offers chassis **power status**, **power on** and **power off** alongside the SOL console, all in the same shape: local terminal, `-E`, and the credential box already ticked, since a template is the one place Nexus itself vouches that the command is `ipmitool`. Power off says what it is in its own name — *IPMI Power Off (hard, no OS shutdown)* — because it cuts power rather than shutting anything down cleanly.

### Changed

- **The shipped IPMI SOL console template no longer prompts for anything.** It was two prompts — username, then a masked password — and a `-P` on the command line; it is now `-U ${profile.ipmiUsername} -E`, reading both from the server profile you run it against. Existing macros are untouched: templates are copied when you insert them, so nothing you already saved changes, and nothing already in your list quietly starts receiving the BMC password. The `-P $password` form still works if you prefer it; it is simply no longer what Nexus suggests.
- Sharing a configuration now carries the IPMI auth profile link properly: a profile referenced only as a server's BMC credentials is included in the bundle instead of being left out, and the link is re-pointed at the copy the recipient imports rather than at an id from the sending machine.

## [2.8.97] — 2026-08-09

### Added

- **A NetBox device's out-of-band IP now fills its server's IPMI / BMC Host.** The address was already in NetBox on most fleets — as a device's `oob_ip` — and Nexus was already able to use it, through `${profile.ipmiHost}` in the shipped IPMI SOL console and BMC web console macros; the two just never met, so every synced server needed the same address typed into it by hand a second time. A sync now maps it across, and keeps it current when the BMC is re-addressed at the source. What it will not do is change an address you typed yourself. Nexus records the address each sync writes, and only updates a field that still holds exactly that: a value you entered by hand is never overwritten, whether you typed it before this version existed or edited over a synced one afterwards, and clearing the field on one server is a per-server opt-out that later syncs respect rather than refilling on the next run. There is one thing it does to a hand-typed address, and it changes nothing you can see: where the address you typed is already exactly what the device reports — which is what happens when you copied it out of NetBox in the first place — the sync starts keeping that field current from then on. Nothing is overwritten, because there is nothing to overwrite; what you gain is that the address follows the BMC the next time it is re-addressed at the source, instead of quietly pointing at a machine that has moved. If you would rather it did not, clear the field: that is the same per-server opt-out, and it is permanent. A device that stops reporting an out-of-band IP does not have its address erased either — a missing value at the source is routine data maintenance, not a decision to delete something, so the last known address stays until you clear it. An address NetBox reports that cannot be used as a host at all — a URL, or anything else the macro layer would refuse when the command is actually run — is named in the sync plan's warnings and skipped, at the one moment the value can still be traced back to the device it came from; the device's SSH mapping is unaffected. Removing an inventory source with **Keep Servers** and adding it back later keeps all of this intact — a reclaimed server remembers whether its BMC address was the sync's doing or yours, so it goes on being kept current rather than freezing at whatever it held on the day the source was removed. One caveat if you move between versions: syncing on a build older than this one drops the record of which addresses the sync owns. The addresses themselves survive, and most of those servers repair themselves on the next sync from a current build — any whose address still matches what the device reports simply pick the record back up. The ones that do not are those whose BMC also moved in the meantime; they are treated as hand-typed from then on, and clearing a server's IPMI / BMC Host hands it back to the sync.

## [2.8.96] — 2026-08-09

### Added

- **Re-adding an inventory source can reclaim the servers it made before, instead of duplicating them.** Removing a source and choosing **Keep Servers** used to sever the connection completely: the servers stayed, but nothing recorded where they came from, so adding the same source back created a second copy of every device beside the one already there — with no way to say they were the same machines. Each kept server now remembers the device it was synced from, and a sync that finds them asks once: **Adopt Existing** re-links them, so each keeps its saved credentials and settings while the source takes over its name, address and folder from now on; **Add Separately** leaves them alone and adds the devices as new servers. The question says what else re-linking hands over, because it is the part that arrives late: an adopted server comes under the source's **Removed-Device Policy** like every other server it manages, so a source set to Delete will remove it, and its saved credentials, if that device later disappears from the inventory. Nothing happens until you approve the sync plan, which counts the adoptions and names every server under **Show Warnings**. Your answer covers the servers you were asked about and no others: if which servers can be reclaimed changes while the question is open — another source removed with **Keep Servers**, a restore from backup, a configuration import — the sync stops and asks you to run it again, rather than spending an answer about one set of servers on another. That holds even when the number of them is identical, which is the case where nothing you were shown would have looked any different.
- **A server you made by hand is never adopted, and neither is one kept from a different NetBox.** Only servers a source actually synced and that you kept when it was removed are eligible — a server you created yourself is never taken over, even if it sits at exactly the address a device reports. Each kept server also records *which* NetBox it came from, by that server's URL, and only a source pointed at that same NetBox can reclaim it: a record kept from one instance cannot be claimed by a device of the same id on another, which matters because device ids restart at 1 in every deployment and `10.0.0.1` is nobody's idea of a unique address — running a lab instance beside production was enough for one to quietly take over the other's servers, and the taking source's **Removed-Device Policy** then governed them. That URL is the one the sync that created each server actually read from, not whatever the source's settings happen to say when you remove it — so pointing a source at a second NetBox and removing it before syncing again leaves its servers still claimed by the first, and a source added for the second one adds its devices fresh instead of taking them over. Servers synced by an earlier version carry no such record until their source syncs once more; removing the source with **Keep Servers** before that happens leaves them un-adoptable, and the sync says so rather than reclaiming them on a guess. The URL is compared after normalizing the parts that do not change which server you are talking to (a trailing slash, an `/api` suffix, host capitalization, `:443` on an HTTPS URL), so re-adding the same source spelled slightly differently still reclaims its servers; a genuinely different host, port, path or scheme does not, and the sync names both URLs so you can see which it was. A kept server also remembers whether the auth profile it is still carrying was applied by its old source or chosen by you, so an adopted server behaves like any other one the source manages: if that profile later loses its key file the sync takes the link back off and the server connects again, and a link you clear yourself stays cleared instead of being reattached on the next run — whether you cleared it on the adopted server or on the synced server it used to be, before the source that applied it was ever removed. A kept server the old source never applied a profile to is not opted out of anything and picks one up on the reclaim, exactly as a newly synced server does. A device that moved to a different address while detached is added as a new server rather than adopted, and so is one that two kept records both claim — Nexus will not guess which of them you meant. Either way the sync says which device, and why, instead of leaving you to wonder — including when there was nothing to ask you about in the first place, which is exactly when an unexplained duplicate is hardest to make sense of. Both of those refusals have the same exception, and it is the restored-backup shape again: where the kept server still holds the identifier a new server for its device would need, there is nothing to add that device beside, so it is skipped rather than duplicated — adding it under some other identifier would only leave the next sync computing the same one, finding it taken again, and adding another copy on every run. The sync says that too, rather than reporting the device's own former server as an unrelated one and stopping there: it names that server, both addresses where they differ, and the repair — put it back at the device's address and reclaim it on the next sync, or delete it and let the next sync add the device fresh. Answering **Add Separately** does not quiet it either: the question counts only the servers Nexus can reclaim cleanly, so a device it refused is one you were never asked about, and deciding about the others says nothing about it. Renaming or otherwise editing a kept server leaves it reclaimable; duplicating one does not duplicate the claim. A source restored from a backup that preserves ids can be reconnected the same way: its kept servers already hold the identifiers that source would use for those devices, and that clash no longer stops Nexus from offering to reclaim them — while a device whose identifier is held by an unrelated server is still skipped, exactly as before. In that state the alternative is not an ordinary add, and the question says so rather than promising one: a device whose *own* kept server holds the identifier cannot be added beside it, so the question names those devices instead of leaving a line under **Show Warnings** as the only account of an add that never happened — and where that is true of every server it is asking about, the second button reads **Don't Adopt**, because there is nothing to add separately. Inventory providers from other extensions take part in this only if they report which instance a source points at; one that does not gets no adoption at all rather than a weaker check, and the sync says so.

### Fixed

- **A confirmation that goes stale no longer acts on what it can no longer promise.** Removing a tunnel, a serial profile or a local shell profile sampled what it told you before the confirmation opened and then deleted by id — so anything that changed while you were reading it (a rename, a tunnel starting in another window, the record disappearing) was neither noticed nor mentioned. Each now re-checks under the same lock the rest of the app writes through and refuses if what it would tell you has changed, rather than proceeding on consent you gave to a different situation. **Apply Auth Profile** on a server or folder had the same gap with a worse ending: it wrote whole records captured before the modal, so a concurrent rename was silently overwritten and a profile deleted meanwhile was linked anyway. It now writes only the field it owns, onto records read fresh.
- **Creating a server no longer stores a link to an auth profile that has just been deleted.** The Add form has always mirrored the chosen profile's credentials into its fields, which is what gets saved — but if the profile disappeared while the form was open, the save still recorded a reference to it that nothing would ever resolve.

## [2.8.83] — 2026-08-08

### Added

- **An inventory source can now carry an auth profile, so synced servers connect without hand-editing each one.** Servers created by a NetBox sync were always stamped with agent authentication, which meant that on password or key infrastructure every single one failed to connect with "All configured authentication methods failed" — and every device added at the source later arrived broken the same way. The Add and Edit Inventory Source forms now offer an Auth Profile alongside the default username, including creating a new profile inline without leaving the form, and servers the sync creates are linked to it. Choosing a profile fills in the default username from it and locks the field, and reopening the form shows that profile's current username rather than whatever was stored when you last saved, so the field you are looking at and the value the source keeps can never disagree. One shape of profile is refused here, and only here: a private-key profile that carries no key file. It is a perfectly good profile on a server you set up yourself — that server supplies the key file and the profile supplies the passphrase — but a synced server has no key file of its own to supply, so linking one would have left every device the source has ever created, and every one it creates later, unable to connect at all. Saving such a link is refused with the reason; and if a profile already linked to a source loses its key file afterwards, the sync stops applying it and takes the link back off the servers it had applied it to. Those servers were already unable to connect at that point — the profile was overriding them into key authentication with no key anywhere — so the sync returns them to the SSH agent authentication they were created with, names every one of them in the plan for review before anything is applied, and re-links them on the next sync once the profile has a key file again — including a server whose own key file entry is blank or nothing but spaces, which is the state the form leaves that field in and which the sync counts as no key file at either end, so taking the link off and putting it back stay the same decision. The link comes off every server whose device the source still lists — including the ones this sync can do nothing else with. A device that has lost its IP address is reported by NetBox with nothing to connect to, and one that arrives unnamed or with an unusable port is no more mappable; those are skipped for renames and folder moves exactly as before, and are still never mistaken for devices deleted at the source, but the servers behind them are the ones most likely to be left stranded on a profile that cannot log in, so their links come off with all the others. A server you have linked to that profile yourself, or one you have given its own key file, is left exactly as it is: the first is not the sync's to change, and the second connects through such a profile perfectly well — and the plan says how many servers it kept linked for that reason, rather than reporting that every synced server has fallen back to SSH agent authentication when one of them is still happily using the profile with its own key. A server whose username or authentication type has been changed underneath the link is returned to its own credentials and kept there rather than re-linked — the sync does not undo an edit you made — so use Apply Auth Profile on those if you want them back on the profile.
- **Servers already synced adopt the source's auth profile on the next sync.** Only servers still carrying exactly what the sync gave them are touched — no profile, agent authentication, no key path, and the username the sync itself last wrote onto them. Anything you have edited by hand keeps its own credentials. The switch is listed in the sync plan for review before it is applied, and Show Warnings names every affected server so you can check the whole list before choosing Apply. That list is what gets applied: if the servers it names change while the confirmation is open — because one stopped being eligible and another started — the plan is shown again rather than applied, even when the counts in it are identical. Servers synced by an earlier version carry no record of the username they were given, so for those the comparison falls back to the source's current default username as before; if the auth profile you pick uses a different username than the source's default did, use Apply Auth Profile on the folder for that first batch.
- **Clearing the auth profile on a single synced server is a per-server opt-out that later syncs respect.** Set Auth Profile back to (None) on one server and the sync leaves it alone from then on — including after the source is pointed at a different profile — instead of reattaching the source's profile on the next run. Servers where the sync never applied a profile are unaffected and still adopt one when the source gains it. Deleting the profile itself is not an opt-out: it already clears the link everywhere it was used, and those servers stay eligible for whatever profile the source is given next.
- **Inventory sources are reachable from the Settings panel.** Previously the only way to edit or remove a source was the Command Palette. Settings now lists Inventory Sources alongside Macros and Auth Profiles, opening a hub that lists every configured source and offers Sync Now, Edit, and Remove for each — plus adding the first one when none exist yet.

### Fixed

- **Deleting an auth profile now clears it from inventory sources, not just servers.** The reference was already cleared from every server that used the profile, but a source still pointing at it would have handed a deleted profile to the next sync.
- **The delete confirmation for an auth profile now counts linked inventory sources too.** It only ever mentioned linked servers, so deleting a profile a source depended on looked harmless — while every device that source synced afterwards would have arrived on the default username with SSH agent authentication, with nothing anywhere saying why.
- **An auth profile created from inside a form now fills in and locks its fields immediately**, exactly as picking an existing one already did. This also affects the server form, where the same gap existed.
- **Deleting an auth profile while an inventory source was being saved or synced could put the deleted profile back on that source on disk.** Both operations reported success and the sidebar looked right, because every config write persists the snapshot it took when it started — so the older, still-in-flight write could land after the deletion's and restore the very reference the deletion had just cleared. The next sync then handed a profile that no longer exists to every device it created. Deletion is now serialized against inventory writes, so whichever runs second sees the other's result. The confirmation itself is held to the same standard: if a source is linked to the profile (or the profile is renamed) while you are reading that warning, the deletion is refused rather than going ahead on a warning that has since gone stale — delete it again to see the current one. **Saving** a profile is serialized the same way, which closes the matching race inside the Auth Profile Editor itself: a Save that landed while a deletion was part-way through was discarded without a word — the deletion removed the record it had just written — and one that landed just after re-created the profile you had deleted, under a new identity that nothing was linked to. The editor now says the profile was deleted while you were editing it, and saves nothing. A storage failure part-way through a deletion also no longer restores an inventory source's link to a profile that is already gone; the link stays cleared, which is what every later sync would need it to be.
- **An inventory source held open in the Edit Source form no longer reports itself as syncing.** While that form is open Nexus holds the source, so a sync cannot land in the middle of the change you are making — but it described that hold as a sync in progress, so **Sync Now** (and **Edit** and **Remove**) refused with "is currently syncing" when nothing was syncing at all, and closing the Edit Source tab was the only hint that the two were connected. Each refusal now names what is really holding the source: an open Edit Source tab, a removal still finishing, or a sync genuinely in flight.
- **An auth profile now takes over only the credential fields it actually supplies — everywhere.** A linked profile was treated as owning your username, authentication type and key path outright, whether or not it had a usable value for each. Two shapes of profile break that assumption: one imported from a backup whose username is blank (the profile editor refuses one, but a restored file can carry it), and a key profile with no key path. For those, the form correctly left the affected field editable — but the save handed your stored value straight back the moment you clicked Save, and a connection then replaced the username with the profile's blank one, so the fallback that had been chosen for exactly this case was ignored and the login failed. Which fields a profile owns is now decided in one place that the form, the save and the connection all read: a field it does not fill stays editable, your edit is kept, and the connection uses it. Changing your mind hands your own value back as it goes — pick a different profile, or set Auth Profile back to (None), and every field the profile you just left had filled in returns to what it held before you picked it. Otherwise that profile's username or private key stayed behind in a field that was now editable, looking like something you had typed, and saving adopted it as the server's own: choosing a key profile and then one that carries no key of its own was enough to give the server a private key you never chose for it. Reopening the form on a server that is *already* linked had a sharper version of the same problem, and it destroyed a file rather than adopting one. The form showed the server's own authentication type instead of the profile's, so a server set to password or SSH agent underneath a private-key profile came up reading "Password" — and the Private Key File field only appears for key authentication, so it was not on screen at all. Saving any unrelated change, a rename included, then dropped the key file that server had been given, and the next connection failed with a missing key. That is the exact configuration this feature asks you to create: link a key profile that carries no key file, point the server at its own key, and the save keeps the server's password or agent setting underneath the link. The form now opens showing what the profile will actually use, which puts the key field back on screen holding your file; setting Auth Profile to (None) still hands the server's own username, authentication type and key path back. **The same key file is now equally safe the other way round** — a key-authenticated server with its own key file, linked to a password or SSH-agent profile. That profile hides the Private Key File field, because the form shows the authentication the profile imposes, and a field that is not on screen is not part of what Save sends; the key file was dropped from the record just as surely, so unlinking the profile later left a server that could not connect and nothing to say what it used to point at. Which credentials a save keeps is now one decision rather than a growing list of special cases: a credential is yours only where the form actually offered it — visible and unlocked — and every other one is left exactly as the record already had it. **A save is also refused, rather than guessed at, when the linked profile changes underneath an open form.** If the profile is deleted while you are editing a server, or gains or loses its key file or username, the fields on screen no longer describe what a save would keep — so it could write a deleted profile's identity back onto the server, adopt that profile's private key as the server's own, or throw away the key file you just typed. Nexus now names the profile and asks you to re-select it (or reopen the server) before saving, which is what the Inventory Source form has always done. Nothing is refused there for a profile that merely changed its username or key path while staying the same shape — a linked server stores neither, so those saves go through as before. The Inventory Source form draws that same line in the other place, and for the same reason: a source *does* keep the username its profile supplies, so a username that moves underneath an open form is refused, while a profile switching between password, key and SSH agent — which a source never stores — is not. An auth profile in a restored backup is also checked more closely: one whose key path is not text at all is now skipped on import, instead of being accepted and then breaking the sidebar and every form that lists profiles the moment it was drawn. Skipping it leaves nothing pointing at it: any server that referenced it arrives with that link removed and connects on its own credentials, rather than keeping a link to a profile that is not there — which looked identical on screen to a working one while quietly doing nothing. That holds for a shared configuration as well as a restored backup; only the backup path checked before. Servers are checked the same way, and for a sharper reason: such a row used to survive the load and then abort an entire inventory sync — after the fetch, for every device in it — the first time a sync had to ask whether that server brings a key file of its own. Only hand-editing a backup file can produce either — Nexus has never written anything but a path there. This applies to servers synced from an inventory source too — they connect as the source's default username, which is what the sync writes onto them, while still picking up the authentication type from the profile. Two smaller readers of the same assumption are fixed with it: **Deploy SSH Key** no longer stamps a blank username onto the server it converts, and the sidebar no longer labels such a server "@host" with no account.
- **The Inventory Source form no longer shows one default username while saving another, and a profile you move away from cannot leave its username behind.** Reopening a source whose auth profile had been renamed since the last save showed the *stored* username in Default SSH Username — locked, so there was no way to correct it or even to tell — while Save derived the value from the profile and quietly wrote the new one. The field now opens showing what the profile actually supplies, and setting Auth Profile back to (None) hands the source's own stored username back, exactly as the server form does. Separately, filling that field is a round trip: pick a profile and then pick (None) (or a different profile) before it comes back, and the first profile's answer used to land anyway — dropping its username into the field the change of mind had just unlocked, so a source saved with no profile at all could store the username of the profile you had backed out of. Every answer now names the profile it was composed for and is discarded when that is no longer the one selected. **The same race existed on the SSH server form**, where it cost more: the late answer carries a username, an authentication type and a private key path, so an unlinked save adopted all three — including a private key file you had never chosen for that server. **Saving is now refused, rather than quietly adjusted, when that username changes while the form is open.** Editing the profile in the Auth Profile Editor while an Add or Edit Inventory Source form sat open left the form showing the old username — locked, so there was nothing to correct and nothing to notice — while saving any unrelated change, a rename included, wrote the new one to the source. That value is not cosmetic: it is the username every server the source syncs is stamped with, and the one all of them fall back to if the profile is ever removed. Nexus now names the profile and asks you to re-select it before saving, exactly as the server form does. The same holds in reverse for a profile that supplies no username at all — one that gains a username can no longer replace the fallback you typed yourself, and one that loses its username no longer leaves the field locked against a profile that has stopped filling it.
- **Picking an auth profile whose username is blank no longer makes the Inventory Source form impossible to save.** Such a profile can only reach you through an imported backup — the profile editor refuses a blank username — but selecting one wrote that blank into Default SSH Username and locked the field, so the save was refused for a required field there was no longer any way to fill in, and the profile could not be linked at all. A profile that supplies no username now leaves your own value alone, and a field the linked profile does not fill stays editable — whether it is empty or already held a value of yours, which on Edit Source and on a new source it always does.

## [2.8.79] — 2026-08-06

### Security

- **Dependency updates close advisories in the SSH proxy path and in the packaging toolchain.** `ip-address` (10.2.0 → 10.4.0) is the only one of these that ships inside the extension — it reaches the bundle through `socks`, which handles SOCKS proxying for SSH connections. The rest are build-time only and never leave the repository: `undici` (7.28.0 → 7.29.0) and `fast-uri` (3.1.4 → 3.1.5) arrive via `@vscode/vsce`, and `brace-expansion` (5.0.7 → 5.0.9) fixes two high-severity denial-of-service advisories in the glob matcher `vsce` uses while packaging. No extension code changed; `npm audit` now reports no vulnerabilities in either the runtime or the development tree.

## [2.8.78] — 2026-08-01

### Changed

- **The README and Marketplace listing now open with a demo of multi-hop jump-host connectivity.** The page described chaining through jump hosts but never showed it, and the listing is where most people decide whether this replaces their current client. The recording sets a two-level chain — an access switch reached through an NMS host, which is itself reached through a bastion — then connects, authenticating each hop in turn before the shell lands on the switch. No code changed in this release; the Marketplace only picks up a README change when a new version is published.

## [2.8.77] — 2026-07-31

### Added

- **Drag a script onto a folder to move it there.** 2.8.75 added folders to the Scripts sidebar but no way to put an *existing* script into one — not by drag, not by any command — so the only route was moving the file in VS Code's Explorer. Drop a script on a folder to move it in, on another script to put it in that script's folder, or on empty space to move it back to the root. Because a script folder is a real directory, the drop renames the file: an editor you have open on it follows along, and Undo puts it back. Nexus refuses and says why in three cases — the script is running (stop it first), a file of the same name is already in the target folder (nothing is ever overwritten), or the file is not inside the scripts folder. Folders themselves are not draggable, and one script moves per drag.

### Fixed

- **Open Scripts Folder opened the wrong folder.** It used VS Code's "reveal in OS" action, which reveals its target *inside the containing folder* — so, handed a directory, it opened that directory's parent: `.nexus` rather than `.nexus/scripts`, or the extension's global-storage folder when no workspace is open. Neither contains a script. It now opens the scripts folder itself.

## [2.8.76] — 2026-07-31

### Fixed

- **A macro whose text began with a blank line lost that line whenever the Macro Editor was opened and saved.** The HTML parser discards one newline immediately after a `<textarea>`, so the form came up already missing it, and the editor saves the text exactly as the form returns it — pressing **Save** with no edit at all silently rewrote the macro one line shorter. The editor now emits a newline of its own for the parser to discard.

## [2.8.75] — 2026-07-31

### Added

- **Folders in the Terminal Macros sidebar.** Create one with **New Folder** in the view title, then drag a macro onto it or use **Move to Folder** from its context menu. Folders nest (`Cisco/Access`), sort above macros, and persist even while empty — an empty folder stays until you remove it, so you can set up a structure before filling it. Macros keep their manual order inside a folder, and **Move Up** / **Move Down** now move a macro within its own folder rather than jumping it out. **Remove Folder (keep macros)** never deletes anything: it moves the folder's contents up to its parent, preserving any subfolders. The Macro Editor gained a **Folder** field with suggestions from your existing folders, and the Run/Remove/Assign-Shortcut pickers now show which folder each macro is in, so two macros called `reload` in different folders are no longer indistinguishable.
- **Folders in the Scripts sidebar, backed by real directories.** A folder in the sidebar is an actual directory under your scripts path — nothing is stored separately, so organising scripts on disk and organising them in the sidebar are the same act. **New Folder** creates a directory; **New Script** accepts a path (`cisco/backup`) and creates any directories it needs; folders also offer **New Script** and **Reveal in Explorer**. Subdirectories previously existed on disk but were silently ignored by the sidebar.
- **Connect and Run Script now finds scripts in subfolders.** It previously scanned only the top level of the scripts directory, so a script moved into a folder disappeared from that flow with a misleading "no compatible scripts" message. It now scans recursively and shows each script's folder path.
- A **Refresh** button on the Scripts view, and the file watcher now notices directories being renamed or deleted — previously it only watched `.js` files, so renaming a folder left stale entries in the sidebar with no way to clear them short of reloading the window.

### Changed

- The Scripts sidebar scan is bounded: it stops after 10 levels of nesting or 500 examined entries and shows a note at the top of the tree (clicking it opens the `nexus.scripts.path` setting). This matters because that setting accepts an absolute path, so it can be pointed at a large directory. Dot-directories and `node_modules` are skipped, as is the generated `types/` directory at the scripts root — a folder of your own named `types` deeper in the tree is scanned normally.
- A symlinked (or junctioned) folder inside the scripts directory is scanned and its scripts are listed, but VS Code's file watcher cannot follow links nested inside the folder it watches, so changes made in the link's target do not refresh the view on their own. Those folders now carry a link icon and a hover explaining it — use **Refresh Scripts**. **Connect and Run Script…** rescans every time and is unaffected.

## [2.8.74] — 2026-07-31

### Changed

- **Nexus Terminal now requires VS Code 1.105 or newer** (previously 1.95). VS Code 1.105 was released in October 2025. If you are on an older build, the Marketplace will not offer this update and installing the VSIX by hand will be refused — update VS Code first. The reason is a single API: 1.105 is the first release in which an extension can ask VS Code which secrets it has stored, and that is what makes **Complete Reset** able to remove every macro secret rather than only the ones Nexus had separately written down. See the Complete Reset entry below for what that replaces.

### Fixed

- **Reordering a macro no longer moves another macro's paused/resumed auto-trigger state onto it.** `MacroAutoTrigger` tracked which macros were paused by their position in the list, and **Move Up** / **Move Down** change positions without moving that state — so reordering could silently resume a macro you had paused and pause one you hadn't. With a paused secret macro (a password auto-send, say) sitting next to an active trigger, a single Move Down was enough to make the secret one live again. All auto-trigger state — paused/resumed, interval ownership, cooldown timers — is now keyed to the macro itself, so it follows the macro wherever it moves in the list. Deleting a macro no longer shifts the state of the ones after it either.
- **Two macros that share an internal id no longer auto-trigger at all.** A macro list written by an older Nexus version, or edited by hand, can hold two macros that are indistinguishable to the auto-trigger — pausing one would pause the other, and resuming one could quietly arm a secret macro you never resumed. (No import can create the situation any more: Replace mode re-keys every imported macro, Merge mode drops any whose id you already have, and legacy `nexus.terminal.macros` absorption re-keys an absorbed macro that collides with a stored one.) Nexus now suppresses the auto-trigger for both and flags them in the Macros view with a warning icon and an explanation, rather than guessing which macro is which. **Move Up** / **Move Down** on any macro assigns fresh ids and clears the conflict. The macro editor also now refuses to save or delete a macro whose id is shared, instead of silently overwriting the other one. Existing ids are never rewritten while loading, so a secret macro's stored password is never reassigned or deleted behind your back.
- **Macros no longer fail to load when `nexus.terminal.macros` in `settings.json` contains a malformed entry.** A `null` in that array (or in the stored macro list) threw during startup migration, which aborted extension activation.
- **Startup no longer rewrites macro ids.** The legacy `slot` → `keybinding` migration used to re-save the whole macro list during activation whenever any macro still carried a `slot` — which also assigned fresh ids to any duplicate-id pair, before you had seen the warning about it, and so could arm two secret macros that should both have stayed suppressed. The migration now happens as macros are read, with no write at all; the stored record is updated by the next save you make.
- **A momentary keychain failure can no longer wipe every saved macro secret.** When the OS keyring is unavailable, VS Code's secret storage reports "no value" rather than an error, so every secret macro read back as empty — and the next save of any kind wrote those empty values over the real ones. Nexus now remembers which secrets failed to read and leaves their stored values alone. (While a value is unreadable it also cannot be deliberately cleared; reopen the window once the keyring is available.)
- **A crash mid-save no longer strands a saved macro password where nothing can find it, and neither does a second VS Code window.** **Complete Reset** now asks VS Code directly which secrets this extension has stored and removes every macro secret it finds, so it reaches ones no macro record names any more: a password left behind when a crash, a full disk or a storage error interrupted a save between writing the value and writing the macro list; one re-created by a save in one window at the moment another window was deleting the macro; and one written by an older Nexus version. Nothing else Nexus stores is touched — server passwords, key passphrases, proxy credentials and auth-profile secrets are left alone. A save also still writes a secret's new value before deleting its old one, so a secret being moved to a new id is never deleted from the old one first. Absorbing legacy `nexus.terminal.macros` settings no longer overwrites macro changes made in another VS Code window while it was running — it retries on the next start instead.

  Being able to ask is why this release raises the minimum VS Code version (see above). Until now Nexus kept its own register of which macro secrets it had written — a list in VS Code's shared extension storage — because there was no way to ask. Two VS Code windows adding a secret at the same moment each wrote their own copy of that list, so one of them could be dropped, and a password named by nothing is a password **Complete Reset** cannot remove. That register is gone rather than kept alongside: what VS Code reports is everything the register could have named and everything it could have lost. A leftover copy of the old list in your profile is simply ignored — it is never read, and it cannot cause anything to be deleted or missed — and the next **Complete Reset** removes it along with everything else.
- **The Macro Editor now tells you when a save fails instead of leaving you looking at "Unsaved changes" with no explanation.** The editor panel's messages are handled through a VS Code event, which — unlike a command — reports nothing when the handler fails. So if saving hit a storage error (the unwritable-folder case above, most likely on a roaming or network-backed profile), the editor stayed silent: no notification, no error next to the Save button, and nothing to say the edit had not been written. Failures are now reported in both places, your edit is left in the panel rather than being replaced by what is still stored, and the "Unsaved changes" marker correctly stays on until a save actually succeeds. A failed **delete** is reported as a failed delete rather than as a failed save.
- **Restoring a backup in Replace mode can no longer hand an imported macro one of your existing macros' saved passwords.** A macro's internal id in a backup file is only an id on the machine that wrote it, but Replace mode was matching those ids against local ones. With the OS keyring temporarily unavailable, an imported secret macro whose own password was missing from the backup could take over the vault entry of a local macro that happened to share its id — and then resolve to that local password, with its auto-trigger live, once the keyring came back. Replace mode now assigns every imported macro a fresh id and removes the replaced macros' stored secrets, so nothing is inherited. Merge mode still skips any imported macro whose id you already have, and additionally skips one that matches a macro you already have — see the duplicate-on-merge entry below.
- **Saving a macro now publishes one window's whole view of your macros, secrets included — which stops a second window from silently emptying a secret.** 2.8.73 tried to protect a password edited in another window by not rewriting a secret this window had not changed. That left the two windows' views mixed: if the other window had deleted the macro (or run **Complete Reset**) in the meantime, the macro came back marked as secret with no stored value behind it — an empty secret, reported to nobody. Checking that the value is still there before skipping does not fix it either; VS Code offers no way to check and write as one operation, so the check can be out of date before the write it guards.

  So the rule is now the simplest one that cannot produce that state: a save writes every secret the saving window holds, alongside the macro list it already rewrote in full. **The trade, stated plainly:** if you edit macros in two VS Code windows at once, saving in the window with the older view puts its whole view back — names, triggers, order, and now secret values too. That was already true of everything except the secret value. What is *not* covered: if the other window deletes a secret in the instant between this save writing it and this save committing the macro list, the record can still name a value that is gone. That needs the two saves to overlap, not merely a stale window, and VS Code gives extensions no lock or compare-and-swap to close it. Within a single window it cannot happen at all — **Complete Reset** issued while a macro save is waiting on an OS keychain prompt now runs after that save instead of through it.
- **Merging a backup you had already restored in Replace mode does not duplicate the macros in it.** This is the other half of the Replace-mode fix above and ships with it. Because Replace now gives each imported macro a fresh internal id, none of the ids in that file names anything locally afterwards — so a follow-up Merge of the same file, matching on id alone, would have added a second copy of every macro in it. Two copies with different ids are not caught by the duplicate-macro safeguard, so both would auto-trigger on the same output and a secret macro answering a `Password:` prompt would send the password twice. Merge now also skips an imported macro that already matches one you have in every respect — name, text, secret flag, shortcut, the whole auto-trigger configuration (pattern, scope, target profile, cooldown, repeat interval, start-paused) and every field of every declared variable — exactly as importing a shared macro file already did. The match has to be that complete: anything left out of it would be a field two genuinely different macros can differ in while one of them is dropped from the import without a word.

  It also has to compare what a macro *does* rather than how it happens to be spelled, and three spelling differences are now collapsed. **A macro you have opened in the Macro Editor and saved is no longer re-added when you later merge a backup written before that save** — the editor always records a trigger scope, older files and shared macros often leave it out, and "all terminals" is what both mean; with them treated as different macros you got two copies, both auto-triggering, so a `Password:` responder answered one prompt twice. **A macro whose only difference is a leftover cooldown or interval on a macro with no trigger pattern** is likewise the same macro (those settings do nothing without a pattern). And **a shortcut written in the old `slot` form now matches the same shortcut written the current way** — while two macros on *different* slots are correctly kept apart, which they were not before: the second was silently dropped from the import. In the other direction, **a secret macro saved by a much older version is no longer mistaken for a plain macro with the same text**, which discarded the plain one. A macro you have edited locally is still matched by id, so the backup's older copy does not come back beside it.
  Import itself had to change with it. A trigger timing written in a form Nexus adjusts — a cooldown above the 300-second maximum, a cooldown quoted as text, a repeat interval below one second — is now brought in as the timing the trigger actually runs with, instead of being dropped from the imported copy. Dropping it changed what the macro does (a pinned cooldown silently became "follow the default cooldown setting"), so the imported copy no longer matched the macro it came from and landed beside it as a second copy with its own live trigger. That was reachable without any second machine: exporting your macros to a shareable file and importing that same file back duplicated them. A start-paused flag written as text rather than true/false is honoured for the same reason, and a trigger scope Nexus does not recognise is now treated as the do-nothing it has always been at runtime rather than as a difference between two macros.

- **Absorbing old `nexus.terminal.macros` settings no longer loses macros that differ only in their trigger settings or shortcut slot.** The one-time migration out of `settings.json` compared macros on name, text, trigger pattern and shortcut alone, then cleared the setting — so two auto-triggers differing only in cooldown, repeat interval, start-paused, trigger scope or target profile, or two shortcuts on different legacy slots, were collapsed into one and the other was gone for good. The comparison now covers the whole macro, and re-importing the identical settings (Settings Sync replaying them, for instance) still adds nothing.

## [2.8.73] — 2026-07-29

Adds prompted input variables to macros (#35 follow-up) — the editor, sidebar, and template surface of the feature; the underlying scan/substitution engine and the runtime prompt flow ship in the same release.

### Added

- **Macros can now declare named variables and prompt for them at run time.** Add one or more variables in the Macro Editor's new **Variables** section (name, optional label, optional default, mask-input, remember), reference them in the macro's text as `$name` or `${name}`, and running the macro walks a step-by-step input box for each one actually used — filling in the command before it is sent to the terminal you invoked it from, even if you switch tabs while the prompts are still open. A new **Prompted command** template (Add Macro From Template) builds the `ipmitool ... sol activate` example from the originating feature request end to end, with `host` / `username` / `password` declared and the password masked.
- **Live editor feedback under the Text field** flags an undeclared `$foo` placeholder (with a one-click **Add variable "foo"** fix), a declared-but-unused variable, or confirms `Will prompt for: host, username, password` once the macro is well-formed — plus a live warning, shown immediately next to both the Variables section and the Auto-Trigger Pattern field, the moment a macro carries both a trigger pattern and a variable (they're mutually exclusive: prompting means opening an input box, which cannot happen safely from a background auto-trigger match). A macro that somehow has both renders in the sidebar as a plain, non-triggering macro with an explanatory tooltip rather than dead trigger controls.
- Variable macros get a `⌸` marker and a distinct icon in the Macros sidebar and the Run Macro quick pick, and their sidebar tooltip lists the variable names the macro will actually prompt for.
- `docs/macros.md` gains a **Variables** section: the `$host` / `${host}` syntax table, the worked ipmitool example, the `'${password}'` quoting idiom (Nexus never auto-quotes a value — quoting it automatically would corrupt commands sent to network-device CLIs), the `HISTCONTROL=ignorespace` trick for keeping a value out of the remote shell's own history, and the variables-vs-auto-trigger rule, pointing at Scripts for automated flows that need both prompted input and control flow.

## [2.8.72] — 2026-07-29

Review findings against 2.8.71's directory sync fixes (#35), from a staff-engineer pass over the whole feature.

### Fixed

- **A stale in-flight directory report could clobber a newer one buffered while the File Explorer was busy.** 2.8.71 fixed the busy-buffer drop, but the abandon path that runs when an in-flight `realpath`/`stat` resolves after the explorer has since gone busy wrote into the buffer unconditionally — so an older report resolving late could overwrite an already-buffered newer report, and the explorer would re-root to the stale directory once idle while silently discarding the newest one. Buffering a record now bumps the same generation token the out-of-order-completion fix already uses, and the mid-flight abandon path only writes the buffer when its own generation is still current and the buffer doesn't already hold a same-or-newer report (compared by `updatedAt`). The same fix closes an identical hole on the view-hidden path (a report could be lost, not just buffered, if the File Explorer was hidden rather than busy at the moment an in-flight report resolved).
- **Turning Follow Terminal Directory on could look inert.** If the terminal already had a fresh, applicable directory on record when the toggle was clicked, nothing happened until the next `cd` or focus change — now enabling Follow applies the already-known directory immediately whenever the explorer is idle and visible.
- **"Go to Terminal Directory" from a terminal tab's own right-click menu ignored which tab was clicked**, silently syncing whichever terminal happened to be focused instead. It now targets the terminal the menu was opened on; a tab that isn't a live Nexus SSH session (a plain shell, serial, or already-disconnected tab) is a clean no-op rather than a wrong-terminal sync.
- **A slow "Go to Path" navigation could commit onto the wrong server.** If the File Explorer's active server changed while the input box was open or the path was being validated, the typed path could still land on the explorer — now it's discarded if the active server changed underneath it, matching the same guard "Go to Terminal Directory" already had.
- **"Show Me How" gave zsh users a bash snippet they couldn't use.** The rc hook shown when a host has never reported a directory was bash's `PROMPT_COMMAND=` line followed by a comment naming zsh's `precmd_functions` mechanism without ever supplying it — a zsh user who clicked it ended up exactly where they started. The output channel, README, and functional documentation now all show a real zsh hook alongside the bash one (`precmd_functions+=(__nexus_osc7)`, using `${HOST}` rather than `$HOSTNAME` since zsh sets the former but frequently leaves the latter unset).

## [2.8.71] — 2026-07-29

Two fixes for the directory sync feature shipped in 2.8.70 (#35), from real-world use.

### Fixed

- **Directory sync no longer silently drops a `cd` while the File Explorer is busy.** `cd ..` twice in a row could lose the second hop — not path-dependent, timing-dependent: any tree refresh (the 10s safety-net poll, an inotify event, and especially every successful re-root, which itself triggers a refresh) left a short window where the explorer reported itself busy, and a cwd report arriving in that window was discarded outright with no retry. The busy check exists so a re-root can't land mid-upload or mid-listing (the fallback write target for drag-drop and new file/folder creation) — that safety property is unchanged. What's fixed is what happens to the report: it's now buffered (latest wins) and replayed through full arbitration — following, focus, server match, pin, staleness, visibility, busy — the moment the explorer goes idle, via a new `FileExplorerTreeProvider.onDidChangeBusy()` signal. No polling added.
- **Turning on Follow Terminal Directory for a host with no OSC 7 source now says something.** Previously the only feedback was a small grey line in the File Explorer's title bar (`... — no directory reported`, easy to miss and passive even when noticed) — clicking the toggle on a stock Linux host looked like the feature just didn't work. Turning follow on now shows an actionable, once-per-server notice explaining that Nexus never types into a session (so the shell has to announce its own directory — fish and starship already do; bash/zsh need one rc line), with **Show Me How** (drops the one-liner into the Nexus Directory Sync output channel) and **Go to Terminal Directory** (jumps there manually, immediately) as the two responses. The title-bar text for this state is also more direct now: `shell not reporting a directory` instead of `no directory reported`.

## [2.8.70] — 2026-07-29

Phase 1 of directory sync between the SSH terminal and the File Explorer (#35).

### Added

- **File Explorer can now follow your SSH terminal's directory.** Turn it on from the new toggle at the left of the File Explorer title bar, or from the right-click menu on the `.` row that shows your current directory — never from Settings. On shells that announce their own directory via the `OSC 7` escape sequence (`fish` ≥ 3.x, `starship`, and any prompt framework built on it), this is genuinely continuous: the explorer re-roots itself as you `cd` around, with no polling and nothing written to the terminal. Plain bash and zsh don't announce it by default; add one line to `~/.bashrc` (a zsh equivalent goes in `~/.zshrc`) and they will too:
  ```bash
  PROMPT_COMMAND='printf "\033]7;file://%s%s\033\\" "$HOSTNAME" "$PWD"'"${PROMPT_COMMAND:+; $PROMPT_COMMAND}"
  ```
  For anything else — Cisco IOS, Juniper, FortiOS, and other gear that will never emit that escape sequence — a new **Go to Terminal Directory** command (File Explorer overflow menu, `.` row context menu, and any Nexus terminal tab's right-click menu) does a one-shot sync using a best-effort read of the visible prompt, validated with `realpath` before the explorer moves. Manual navigation (Go to Path, Go Home, `..`) pauses following instead of fighting it; **Resume Following Terminal Directory** jumps straight back. A host that never reports a directory gets one explanatory notice per session, not a dead button. Nexus writes zero bytes to any terminal to make this work in this release — the push direction (having Nexus type `cd` for you) is tracked for a future phase. Addresses #35 (continuous coverage; the issue stays open pending automatic coverage for bash/zsh without a manual rc edit).

## [2.8.69] — 2026-07-27

Follow-up to 2.8.68: one import entry point instead of four, and it is now reachable when the Connectivity Hub already has profiles in it.

### Changed

- **`Nexus: Import Configuration` is now `Nexus: Import…` — one entry point for every import format.** It used to accept only Nexus's own JSON export and reject everything else, including the CSV/plain-text importer it now sits alongside; the reporter of #29 never found any importer at all. It now opens a picker asking what you're importing — **Paste Host List from Clipboard**, **Host List File…**, **MobaXterm INI File…**, **SecureCRT XML Export…**, **SecureCRT Sessions Folder…**, or **Nexus Export File…** (an encrypted backup or a shared config) — then branches into the matching format. It's also newly reachable from the Command Center's `...` overflow menu (next to **New Folder**) so it's available even once the tree isn't empty, not just from the empty-state welcome view. The Data Management section of Settings collapses its two former import rows into this one. If the file you picked doesn't match what you told the picker — say, you chose "Host List File…" but selected a MobaXterm export — Nexus names the mismatch and usually offers a one-click button to re-import it as the format it actually looks like, reusing the same bytes rather than a dead end or a re-opened dialog. `Nexus: Import from MobaXterm`, `Nexus: Import from SecureCRT`, and `Nexus: Import Servers from List (CSV/Text)` remain in the command palette as direct shortcuts into the same pickers, for anyone who already knows what they're importing. One extra keystroke for a keybound or muscle-memory `nexus.config.import` invocation — type-to-filter (e.g. `nex` + Enter) restores near-parity, and Enter-Enter now lands on clipboard paste rather than the JSON importer.

### Fixed

- **A UTF-8 BOM before a MobaXterm export's `[Bookmarks]` header no longer misroutes it as a host list.** The format sniffer's MobaXterm rule only tolerated spaces/tabs before `[`, not a leading BOM, while the MobaXterm parser itself strips one — so a BOM'd export sniffed as `host-list` and `Nexus: Import…` reported "no [Bookmarks] section found" before the parser, which handled the file fine, ever ran. The sniffer now strips a leading BOM once, up front, so every format rule is BOM-agnostic by construction.

## [2.8.68] — 2026-07-27

Closes the two open GitHub issues: bulk connection import and editing root-owned remote files (#29, #30).

### Added

- **Bulk import servers from a device list (CSV or plain text).** Run `Nexus: Import Servers from List (CSV/Text)` and paste from the clipboard or pick a `.csv` / `.txt` / `.tsv` file. Accepts a bare hostname list, positional `host,name,user,port,folder` rows, a header row whose columns are matched by name (`Mgmt IP`, `Device Name`, `Site`, …), tab- or whitespace-separated input, quoted fields containing commas, and `user@host:port` shorthand. Rows that duplicate an existing server (host + port + username, host compared case-insensitively) are skipped, unparsable lines are reported per line with a reason, and folders named in the list are created as groups. Imported servers default to password authentication. Addresses #29.
- **Save remote files that need root (`sudo`).** Editing a root-owned file over SFTP now offers to complete the save with `sudo` on the remote host instead of failing. Two paths: a file the SSH user cannot write prompts **Save as Root** when the save is denied, and a file VS Code marks read-only can be opened for editing with **Edit as Root (sudo)** from the File Explorer context menu. The content is staged to a `0600` temp file and written through the target's existing inode, so owner, mode, ACLs, SELinux context, and hard links are preserved. The `sudo` password is read from stdin (never placed in a command line) and never written to disk or to VS Code's secret storage. Even with `rememberPasswordForSession` off (the default), a 30-second grace window after you enter the password still covers an immediately-following elevated save on the same server — e.g. VS Code's own Save As, which issues two writes for one save — so you aren't prompted twice in a row. New settings: `nexus.sftp.sudo.enabled` (default `true`) and `nexus.sftp.sudo.rememberPasswordForSession` (default `false`). Addresses #30.

### Changed

- **Permission failures for delete, rename, and new-folder on remote files now explain themselves.** These three actions fail on the *parent* directory's write permission, not the file's, and elevated (sudo) saves only ever cover file contents — Nexus now says so directly and points at a terminal on the host as the workaround, instead of surfacing the raw SFTP permission-denied error.
- **`Nexus: Import Configuration` no longer answers a non-Nexus file with a bare "Invalid JSON file."** It now says the file isn't a Nexus JSON export and offers an **Import Servers from List** button to import it as a CSV/plain-text host list instead.

### Fixed

- **Numbered devices now sort in natural numeric order.** Servers, serial and local-shell profiles, tunnels, folders, and remote files previously ordered as `A1, A10, A11, A2` because every comparator used a plain `localeCompare`. All display sorts now use a shared numeric-aware collator, so `A1, A2, A10, A11` — including segment-wise ordering for folder paths (`Site2/Rack1` before `Site10/Rack1`) and for serial device paths (`COM2` before `COM10`). Reported in #29.
- **Four quick pickers now sort at all.** The server picker, tunnel picker, auth-profile picker, and the connected-server picker used for browsing files presented entries in arbitrary snapshot order.
- **Stopped mutating cached tree state while sorting.** The Connectivity Hub sorted its cached child-folder array in place on every refresh.
- **Boolean settings that declare a default of `false` now render correctly unset in the Settings panel.** The renderer ignored the declared default and always showed an unset boolean as enabled; no shipped setting used `default: false` before this release, so the bug had no user-visible effect until `nexus.sftp.sudo.rememberPasswordForSession` (above) needed one.

## [2.8.67] — 2026-07-25

### Fixed

- **SSH auth banners and MFA prompts now appear in the terminal.** Servers using MFA (e.g. Duo) deliver the login banner and option menu ("1. Duo Push / 2. SMS") through the keyboard-interactive `name`/`instructions` fields, which were dropped — users saw only a bare "Passcode or option (1-2)" input box with no context. The sshd `Banner` (USERAUTH_BANNER) was also buffered until after `ready`, so it appeared after login instead of before the prompt. Both are now relayed live to the terminal through every connect path (direct, SSH jump host, SOCKS5, HTTP CONNECT, and pooled), with ANSI and control sequences stripped from the server-controlled text.

## [2.8.66] — 2026-07-01

### Added

- **Maintainer contact and optional funding.** The manifest now carries an `author` contact (`evgeny@netsectech.com.au`), a `bugs` link to GitHub Issues, and a `sponsor` URL so the VS Code Marketplace shows a **Sponsor** button. Added `.github/FUNDING.yml` (Buy Me a Coffee) for the GitHub **Sponsor** button, and **Support** + **Contact** sections to the README. Nexus Terminal stays free and open source — donations are appreciated but never required, and no feature is gated behind them.

## [2.8.65] — 2026-06-30

Dependency and security maintenance release. No user-facing feature or behavior changes.

### Security

- **Cleared all 15 `npm audit` findings (6 high, 8 moderate, 1 low → 0).** Every advisory lived in the `@vscode/vsce` / `ovsx` publish-and-package toolchain (dev-only, never shipped in the VSIX, never processes untrusted input): bumped `@vscode/vsce` to `^3.9.2` (pulls fixed `tmp`, `underscore`, `uuid`, `@azure/*`, `form-data`, `fast-uri`, `linkify-it`, `markdown-it`, `minimatch`, `brace-expansion`, `ip-address`, `js-yaml`, `qs`), `ovsx` to `^1.0.2`, and `esbuild` to `^0.28.1` (clears GHSA-g7r4-m6w7-qqqr, a dev-server file-read issue; esbuild is used only as a library bundler here, never its dev server).

### Changed

- **Batched the open Dependabot updates.** Runtime: `fast-xml-parser` `5.3.7` → `5.9.3` (the SecureCRT XML import dependency; its import tests pass unchanged). Dev/test: `vitest` + `@vitest/coverage-v8` `3.x` → `4.1.9` and the `picomatch` / `undici` / `lodash` transitives. Migrated the test suite for Vitest 4 (constructor mocks must use `function`/`class`, not arrow functions); 116 files / 1759 tests pass.
- **Made the Open VSX publish step idempotent** by adding `--skip-duplicate` to `publish:ovsx`, so re-running a release on an already-published version no longer errors.

### Fixed

- **The VS Code Marketplace version badge in the README no longer shows "retired".** shields.io retired its `visual-studio-marketplace/*` badge family; swapped to `vsmarketplacebadges.dev`, which reads the live published version. The Open VSX badge was unaffected.

## [2.8.64] — 2026-06-23

### Added

- **Open any saved profile from the command line or a link via a `vscode://` URI handler (issue #11).** `code --open-url "vscode://sentriflow.vscode-nexterminal/<name>"` opens the profile named `<name>` — the kind (SSH, Serial, or Local Shell) is auto-detected from whatever the name resolves to. `?sftp` connects an SSH profile and opens the File Explorer; `?id=<uuid>` disambiguates when names collide. The handler acts only on **existing saved profiles** — the URI never carries a host, username, or password (lookup keys only). The README documents bash/zsh and PowerShell `nexterm` aliases, and the `--open-url` vs `--file-uri` distinction.

### Fixed

- **Strip systemd OSC 3008 "context" sequences that garbled the terminal on Ubuntu 26.04 / systemd 258.** The remote shell's `/etc/profile.d/80-systemd-osc-context.sh` emits an OSC 3008 sequence (`…;pid=…;type=shell;cwd=…`) before every prompt; no terminal consumes it (per systemd's docs). Combined with chunked SSH reads and the terminal highlighter splitting the sequence and injecting SGR codes into its payload, it surfaced as literal garbage in front of the prompt (e.g. `<uuid>;pid=…;type=shell;cwd=/home/user user@host:~$`). Nexus now strips OSC 3008 from SSH and Local Shell output before display (with cross-chunk buffering), and the highlighter never emits a slice that ends inside an escape sequence. Servers can also disable the emission with `sudo rm /etc/profile.d/80-systemd-osc-context.sh`.

## [2.8.63] — 2026-06-17

### Fixed

- **Settings Guard recovers ALL Nexus keys together in one direct settings.json write — re-shipped from v2.8.61 with the bundling defect that broke it now fixed.** Whenever any corruption is detected, and on startup and on Resume, the guard recomputes the correct value for every Nexus-required key (`terminal.integrated.commandsToSkipShell`, `nexus.terminal.passthroughKeys`, `nexus.terminal.highlighting.rules`) and persists them with a single surgical, BOM-free edit to settings.json (preserving every other key, comment, and line ending). This direct write is the authoritative persistence — it no longer depends on VS Code's settings writer landing the change — and **Resume now always re-checks state and heals every key.** The write-war rate limiter counts these direct repairs, so a tool that keeps re-corrupting settings.json is still bounded and pauses with a Resume prompt.
- **Root-cause fix for the v2.8.61 "empty Connectivity Hub after auto-update" regression.** v2.8.61 added the `jsonc-parser` dependency for the surgical write, but its UMD build calls `require("./impl/format")` through a runtime-passed `require` that esbuild cannot statically resolve — esbuild kept the UMD wrapper verbatim and the deep require dangled, so the packaged extension threw `Cannot find module './impl/format'` at load and **failed to activate at all** (which presented as a blank hub; profile data in globalState was never touched). The bundler now pins `jsonc-parser` to its ESM build (whose `import` statements esbuild inlines correctly), scoped to that one package so no other dependency's resolution changes.
- **New release smoke test prevents this entire class of bug from shipping again.** `npm run build:production` (the path CI uses for both Marketplace and Open VSX) now loads the production-bundled `dist/extension.js` exactly as the extension host does and fails the build if it throws at load or does not export `activate()`/`deactivate()`. Unit tests and a green esbuild build exercise source against `node_modules`; they never loaded the packaged bundle — which is why v2.8.61 passed CI yet bricked on install.

## [2.8.62] — 2026-06-17

### Reverted

- **Rolled back the v2.8.61 Settings Guard rewrite** (unified all-keys recovery + direct `settings.json` file write + `jsonc-parser` dependency). v2.8.61 was reported to leave the Connectivity Hub empty after auto-update. The Settings Guard reverts to the proven v2.8.60 behavior (in-memory `config.update` heal + BOM strip). Note: Nexus profiles (servers, tunnels, serial) are stored in VS Code's globalState, which the guard never writes — this rollback restores the known-good extension code; existing profile data is unaffected by the guard either way.

## [2.8.61] — 2026-06-16

### Fixed

- **Settings Guard now recovers ALL Nexus keys together, written directly to settings.json in one pass.** Previously the guard healed each key on its own and relied on VS Code's settings writer to persist — which left `nexus.terminal.passthroughKeys` stranded corrupt on disk in some cases (a per-key heal cap could pause one key, `Resume` only re-checked the macro keybinding list, and VS Code's writer races on reload after the BOM is stripped). Now, whenever any corruption is detected — and on startup and on Resume — the guard recomputes the correct value for every Nexus-required key (`terminal.integrated.commandsToSkipShell`, `nexus.terminal.passthroughKeys`, `nexus.terminal.highlighting.rules`) and writes them all with a single surgical, BOM-free edit to settings.json (via `jsonc-parser`, preserving every other key, comment, and line ending). This direct write is the authoritative persistence, so it no longer depends on VS Code's settings writer landing the change. **Resume now always re-checks state and heals every key.** The write-war rate limiter now counts these direct repairs, so a tool that keeps re-corrupting settings.json is still bounded and pauses with a Resume prompt.

## [2.8.60] — 2026-06-16

### Fixed

- **Settings Guard now strips a UTF-8 BOM from settings.json before healing.** The corporate DLP rewrites settings.json as UTF-8-with-BOM (bytes EF BB BF), which caused VS Code's settings writer to silently refuse to persist the guard's repair — the in-memory heal still kept macros working session-wide, but the on-disk file remained corrupt and was re-corrupted again at every save. VS Code's settings writer uses jsonc-parser under the hood, which treats a leading BOM as an `InvalidSymbol` parse error at offset 0 and refuses to write into a file with any parse error. The guard now removes the BOM first (all other bytes, including CRLF line endings and indentation, are preserved exactly), so the subsequent `config.update` repair lands on disk normally and also unblocks future writes by VS Code's own settings UI.

## [2.8.59] — 2026-06-12

### Fixed

- **No more redundant "macro shortcuts are blocked — Fix now?" prompt for the skip-shell list.** Since the Settings Guard now auto-repairs `terminal.integrated.commandsToSkipShell`, the proactive hint no longer warns about that blocker while the guard is enabled. It still appears for the settings the guard does not auto-fix (`terminal.integrated.sendKeybindingsToShell`, `window.enableMenuBarMnemonics`), and still appears for the skip-shell list if you have disabled the guard (`nexus.settingsGuard.enabled`).

## [2.8.58] — 2026-06-12

### Fixed

- **The Settings Guard now recovers `terminal.integrated.commandsToSkipShell` even with no prior backup.** Previously it could only restore the macro skip-shell entries if it had earlier captured a healthy copy — so damage that happened while VS Code was closed (or on a fresh install) left it with nothing to restore and it silently did nothing, and macros stayed dead. It now rebuilds the list from VS Code's own default skip-shell commands plus the Nexus macro commands (`nexus.macro.run` / `nexus.macro.runBinding`), so recovery no longer depends on a snapshot. This only runs when you have macros defined. Unlike `nexus.terminal.passthroughKeys` — which has an all-keys default and therefore self-heals when corrupted — `commandsToSkipShell` has no default containing the Nexus commands, which is why it needs to be written back explicitly.
- **The manual "Fix Macro Keybindings" repair no longer writes corrupted entries back.** When the skip-shell list had been mangled into `[{}, {}]`, the repair preserved those empty-object entries; it now drops all non-string entries before writing.

### Fixed

- **The Settings Guard now recognizes and heals the real corruption signature: array elements replaced with `{}`.** Live observation showed the external tool does not drop array keys — it rewrites them with every element turned into an empty object (`["b","e"]` → `[{},{}]`, consistent with depth-limited JSON re-serialization, e.g. PowerShell `ConvertTo-Json` with a low `-Depth`). Strip detection now counts string entries instead of array length, so these rewrites are classified `external-strip` instead of `external-other`, and a skip-shell list whose entries were all destroyed is restored from the full last-known-good copy.
- **`nexus.terminal.passthroughKeys` and `nexus.terminal.highlighting.rules` are now restored, not just tolerated.** The guard keeps a last-known-good copy of each (globalState `nexus.settingsGuard.lastKnownGoodValues`) and writes it back when the value is destroyed — on live change events as well as at startup. Without a stored copy the corrupt override is removed so package defaults apply. Healing is capped at 3 attempts per setting per session; hitting the cap shows a warning toast with a Resume button. Partially corrupt arrays that still carry user entries are left untouched (only the valid entries are shadowed).
- One forensic `external-strip` event per corruption (previously the report could double-count healable keys), carrying the window-focus marker.

## [2.8.56] — 2026-06-11

### Fixed

- **Settings changed through Nexus's own UI are no longer logged as "external" in the Settings Guard report.** All Nexus write paths (settings panel, reset-to-defaults, backup import, highlight rule editor, the keybinding repair) now register their writes, so the forensic report only flags genuinely external modifications. Remaining external events carry a `{focused}`/`{unfocused}` marker — background agent rewrites typically surface while the window is unfocused, helping IT separate them from interactive edits.
- **Corruption that happened while VS Code was closed is now detected and healed at startup.** A corrupt global override of `nexus.terminal.passthroughKeys` (empty or non-array — e.g. stripped by an external tool overnight) or a type-corrupt `nexus.terminal.highlighting.rules` is logged as evidence and removed so the package defaults apply again. This also fixes the native VS Code settings UI showing an empty passthrough key list that users felt compelled to rebuild by hand. Healing respects `nexus.settingsGuard.enabled`; an empty `highlighting.rules` array is a valid "no rules" choice and is never touched.
- **"Nexus: Show Settings Guard Report" now prints current per-scope values** of the watched settings (VS Code's live view), so a mismatch against the `settings.json` on disk — e.g. corporate folder redirection or an external rewrite race — is diagnosable on the affected machine.

## [2.8.55] — 2026-06-11

### Added

- **Settings Guard: Nexus now self-heals `terminal.integrated.commandsToSkipShell` when an external program strips it.** Some corporate environments run agents (e.g. DLP/endpoint tools) that periodically rewrite `settings.json` and drop array-valued keys, silently breaking Nexus macro shortcuts. Nexus now keeps a last-known-good copy of the skip-shell list and automatically restores it when it detects the strip signature (key vanished, array emptied, or Nexus commands removed) — including damage done while VS Code was closed. Every restore shows an Undo notification; restores are rate-limited (12 per session, max 3 per 10 minutes) and pause with a Resume button if an external tool fights back. Disable via `nexus.settingsGuard.enabled`. Boolean settings (`sendKeybindingsToShell`, `enableMenuBarMnemonics`) are never changed automatically — those keep the existing confirm-gated "Fix Macro Keybindings" repair.
- **New command "Nexus: Show Settings Guard Report"** — a forensic log of external modifications to the watched settings (timestamps, before/after values, kept across restarts). Hand it to your IT team to correlate against endpoint-agent activity logs and identify the tool corrupting `settings.json`.

## [2.8.54] — 2026-06-05

### Added

- **Nexus now warns when VS Code settings block macro keyboard shortcuts.** If `terminal.integrated.sendKeybindingsToShell` is enabled, `terminal.integrated.commandsToSkipShell` is missing the Nexus macro commands (including via workspace overrides), or `window.enableMenuBarMnemonics` intercepts Alt shortcuts, a one-time hint offers a one-click fix via the existing "Fix Macro Keybindings" repair. Detection is read-only — Nexus never changes these settings without your explicit click — and the hint can be permanently dismissed. Background: versions up to v2.8.27 silently rewrote `sendKeybindingsToShell` to `false` on every start; removing those automatic writes in v2.8.28 exposed pre-existing user configurations where macro shortcuts were swallowed by the shell.

## [2.8.53] — 2026-06-05

### Changed

- **Internal code consolidation (no functional changes intended).** Deduplicated ~250 lines across the codebase: shared PTY observer/lock handling (`PtyObserverHub`), shared webview document shell and nonce helpers, a single reset-settings helper, merged MobaXterm/SecureCRT import flows, simplified import/export internals, and the backup settings list is now derived from the settings metadata registry so the two can no longer drift apart. Byte-identity of rendered webview HTML is locked in with snapshot tests.
- **Local Shell input-lock message now matches SSH/serial terminals** ("Terminal is locked while a script is running. Stop the script to send input.").

## [2.8.51] — 2026-06-05

### Fixed

- **Applying a terminal color scheme no longer copies workspace-scoped `workbench.colorCustomizations` entries into your global settings.** The scheme merge now starts from the global-scope value only, and clearing the last scheme removes the key instead of leaving an empty object behind.
- **Terminal Appearance panel re-syncs font fields when settings change outside the panel** (second window, Settings Sync, manual edits), and Apply Font only writes the fields that actually changed — a stale panel can no longer revert an external font change.
- **Corrupt extension storage no longer breaks activation.** If stored profile, group, or macro data has an invalid shape, Nexus now degrades to an empty list instead of failing to activate.
- **Corrupt numeric settings values fall back to safe defaults.** `nexus.sftp.maxOpenFileSizeMB`, `nexus.sftp.autoRefreshInterval`, and `nexus.ssh.multiplexing.idleTimeout` are now range-clamped on read, so a hand-edited or synced-in invalid value can't silently break file opening, auto-refresh, or connection multiplexing.
- **Macro editor saves are now keyed by macro identity, not list position.** If macros change in another window while the editor is open, saving can no longer overwrite or delete the wrong macro; the editor re-syncs and warns instead.

## [2.8.50] — 2026-06-05

### Fixed

- **Settings corruption: `nexus.terminal.passthroughKeys` can no longer be saved or imported as an empty array.** An empty selection is now rejected by validation (the `nexus.terminal.keyboardPassthrough` master toggle is the supported way to disable passthrough), backup import skips a corrupted `[]` value with a warning, and the runtime falls back to the full default key set when the configured value is corrupt — without rewriting your `settings.json`.
- **Settings webview no longer clobbers externally-changed passthrough keys.** Multi-checkbox controls now re-sync when settings change outside the panel (second window, Settings Sync, import, reset), so a later checkbox click can't save a stale key set. Unchecking every key re-selects all keys instead of saving an empty list.
- **Keybinding repair cleans up orphaned `terminal.integrated.commandsToSkipShell` entries.** The confirm-gated "Fix Keybindings" command now removes the stale `nexus.macro.slot` entry left behind by v2.3.1–v2.8.27 auto-repair, only writes when a value actually changes, and applies its settings updates sequentially to avoid write races.

### Changed

- **Refreshed README and Marketplace description/keywords** to better describe the zero-footprint SSH client positioning.

## [2.8.49] — 2026-05-19

### Added

- **SSH profiles can auto-open the File Explorer on first connection.** A new advanced SSH profile checkbox starts SFTP and switches the single Nexus File Explorer to that server after normal Connect when the view is not already showing that server, with only one profile allowed to own the behavior at a time.

## [2.8.48] — 2026-05-18

### Fixed

- **Release builds now include the Local Shell highlighting fix.** This release republishes the Local Shell terminal-highlighting changes with the fixed code on `main` before the release tag is pushed, so tag-triggered builds consume the corrected implementation.

## [2.8.47] — 2026-05-18

### Fixed

- **Local Shell output now participates in terminal highlighting.** Regex highlighting now matches SSH, Serial, and Local Shell terminal output while macro/script observers continue to receive raw Local Shell data.

## [2.8.46] — 2026-05-15

### Fixed

- **Local Shell VS Code profile selection now includes more launchable local profiles.** Nexus maps common VS Code source/autodetected profiles such as PowerShell, Git Bash, Command Prompt, and detected WSL distros to executable-backed Local Shell profiles when possible, and avoids choosing missing `Sysnative` paths when a working `System32` path is available.

## [2.8.44] — 2026-05-15

### Added

- **Nexus Scripts can now run against Local Shell sessions.** `@target-type local`, `session.type === "local"`, quick-run from a focused Local Shell terminal, and Local Shell **Open and Run Script** profile actions are supported alongside SSH and Serial.

### Fixed

- **Local Shell startup failures now leave diagnostics visible without stale active sessions.** Early local process exits unregister the Nexus session while keeping the terminal tab available for reviewing startup output.

## [2.8.41] — 2026-05-13

### Changed

- **The README and Marketplace description now document Local Shell profiles.** The getting started flow and feature list now cover saved Local Shell profiles, VS Code terminal profile selection, custom shell paths and arguments, WSL through `wsl.exe`, multiple local sessions, and the current macros-versus-scripting scope.

## [2.8.40] — 2026-05-13

### Fixed

- **Release builds no longer fail while sanitizing share exports from older callers.** `sanitizeForSharing` accepts both the pre-Local Shell argument shape and the new Local Shell-aware shape.

## [2.8.39] — 2026-05-13

### Added

- **Local Shell profiles can now be saved and opened from the Connectivity Hub.** Profiles can use a saved VS Code terminal profile or a custom local shell path, support multiple simultaneous local sessions, and participate in active-terminal macro sending.

### Changed

- **The profile creation flow now includes Local Shell alongside SSH Server and Serial profiles.** VS Code terminal profiles are shown in an editable dropdown, while WSL and other shells that are not listed can be configured through Custom Shell with `wsl.exe` or another local executable.

## [2.8.38] — 2026-05-11

### Fixed

- **Test Connection icon is no longer shown on connected SSH and serial profiles.** The inline and context-menu test actions are hidden once a profile has an active session — testing is redundant when the connection is already established.
- **Profile creation forms now include a Test Connection button.** Clicking "Test Connection" in the Add SSH Server or Add Profile form runs the same connection test against the in-progress (unsaved) profile data, allowing verification before saving.

## [2.8.37] — 2026-05-10

### Added

- **A dedicated Macro Guide is now available from the extension and docs.** The new guide covers blank vs template macros, newlines, secret macro caveats, auto-trigger scope, cooldowns, intervals, pause/resume behavior, and practical JavaScript regex examples.
- **Terminal Macros now expose a direct guide action.** The Macros view includes an **Open Macro Guide** action and welcome link, including a web-extension fallback that opens the guide externally.

### Changed

- **Macro creation labels now distinguish blank macros from templates.** The command, title-bar actions, empty state, selector, and editor button copy make it clearer when a user is starting from scratch versus a starter template.
- **Macro editor help text is more explicit.** Hints now explain exact newline behavior, regex entry without `/slashes/` or flags, interval ownership, active-terminal start behavior, and safer regex alternatives for rejected patterns.
- **Shared repository-link generation is reused for docs commands.** Script and macro documentation links now use the same helper instead of duplicating GitHub URL construction.

### Fixed

- **The password macro template now starts paused by default.** It stores no sample secret and cannot auto-send an empty response before the user enters, saves, and resumes the secret macro.
- **Macro interval documentation now matches runtime behavior.** Interval macros start only from the active terminal, keep delayed sends on that same session, and do not send again until the pattern matches again.

## [2.8.36] — 2026-05-10

### Added

- **First-time setup is now more guided.** Clean installs show direct welcome actions for adding a generic profile, SSH server, serial profile, scanning serial ports, browsing files, opening settings, and creating script or macro templates.
- **Connection diagnostics are available before connecting.** SSH and serial profiles now have visible row/menu test-connection actions that report actionable success or failure details without starting a full terminal session.
- **Starter templates are available for scripts and macros.** The Scripts and Macros views now include guided template entry points, with documentation refreshed for the new commands.

### Changed

- **Settings are reorganized for first-time users.** Security and backup-related settings are grouped under a clearer Security & Data area, and advanced profile fields are tucked behind advanced sections in the add profile flow.
- **SFTP operations provide clearer progress and summaries.** Upload, download, and delete flows now report per-item progress, conflicts, skipped items, and failures more consistently.

### Fixed

- **Add Profile, Add SSH Server, and Add Serial Profile now open distinct add flows.** The generic action keeps the profile-type selector, while SSH and serial-specific actions open dedicated forms with the intended type selected.

## [2.8.26] — 2026-04-25

### Fixed

- **Password-expired retry through a jump host no longer hangs for 60 seconds.** When an SSH profile used a key-authenticated jump host with a password-authenticated end device, and the saved end-device password was wrong (e.g. expired), the prompted retry would silently hang for the full `ssh2.readyTimeout` (~60s) and any concurrent re-click would hang on the same promise. Root cause was reusing one tunnel stream across both the saved-credential and the prompted-retry SSH handshake — a stream can carry exactly one handshake before it's consumed. `SilentAuthSshFactory` now takes a `sockFactory: () => Promise<Duplex>` instead of a single `sock`, so every internal handshake attempt opens a fresh tunnel / SOCKS5 socket / HTTP CONNECT socket. Failed-attempt socks are explicitly destroyed. Same fix applies to SOCKS5 and HTTP CONNECT proxy paths.
- **A transient credential-vault failure no longer tears down a successfully authenticated SSH session.** In the prompted-retry paths, `connector.connect()` and the post-success `vault.store` / `vault.delete` calls used to share a single try/catch whose catch destroyed the underlying socket. If `SecretStorage` glitched (locked OS keychain, race with another VS Code window) after the SSH handshake had already succeeded, the catch destroyed the sock that backed the live connection. The two stages are now split: connection establishment owns the sock-destroy-on-failure semantics; credential persistence is best-effort and logs failures to `console.error` while returning the live connection. The natural fallback for a missed save is being re-prompted next time, which is strictly better than dropping the session.

## [2.8.25] — 2026-04-24

### Fixed

- **Orphan terminal tabs after extension reload are no longer auto-closed.** 2.8.24 introduced an activate-time sweep that called `terminal.dispose()` on every zombie tab found; that closed the tab AND discarded the last-rendered transcript, which is exactly what users want to preserve (command history, log tails, error output that a reload happened to interrupt). The sweep is now detection-only — it still fires a one-time notification describing how many sessions disconnected and where to reconnect, but the tabs stay open with their last output intact until the user closes them. Module renamed `orphanSweep` → `orphanDetect`, function `sweepOrphanNexusTerminals` → `detectOrphanNexusTerminals`.

## [2.8.24] — 2026-04-24

### Fixed

- **Zombie terminal tabs after extension reload / disable / update are now actively cleaned up.** The in-tab farewell banner shipped in 2.8.23 relied on a write during `deactivate` reaching the terminal renderer, but VS Code's extension-host shutdown wins that race (see microsoft/vscode#122825, #140697), so in practice the tab kept its last-rendered content with no message. The next time the extension activates, Nexus now sweeps `window.terminals` for its own naming patterns, closes any orphans left by the previous host, and shows an information toast: *"Nexus: N session(s) were closed due to an extension reload or restart. Reconnect from the Connectivity Hub when ready."* The 2.8.23 deactivate-time banner is retained as best-effort for the narrow paths where VS Code's IPC happens to flush in time.

## [2.8.23] — 2026-04-24

### Changed

- **Live terminal tabs now print a farewell banner on extension reload / disable / update.** Previously SSH sessions silently hung in a dead tab and serial sessions were silently disposed when the extension host tore down. Every active SSH, Standard Serial, and Smart Follow tab now receives a final `[Nexus …] Nexus extension is shutting down. This session has been closed.` message, stays visible for transcript capture, and is marked `[Disconnected]` / `[Stopped]` in the tab title. Close the tab and reconnect from the Connectivity Hub to start a new session.

## [2.8.22] — 2026-04-22

### Changed

- **Connectivity-hub folder nesting raised from 4 to 10 levels.** Lets you mirror deeper organizational hierarchies (e.g. imports from MobaXterm / SecureCRT that previously got flattened). No data-model change; existing configs are unaffected. Note: at the deepest levels, indentation may crowd folder labels on narrow sidebars.

## [2.8.21] — 2026-04-22

### Security

- **Secret macros now stored in SecretStorage**

  Macros flagged `secret: true` previously stored their value in cleartext in `settings.json`. This release moves macro storage to VS Code's `globalState` + `SecretStorage`:
  - **Secret macro text** → `SecretStorage` (encrypted by the OS credential manager).
  - **Macro metadata** (name, keybinding, trigger pattern) → `globalState` (plain JSON on disk, but outside `settings.json`).

- **Automatic migration.** On first launch, Nexus absorbs any `nexus.terminal.macros` entries from every settings.json scope and clears them. No action required.

- **Clean up synced machines.** If you use VS Code Settings Sync or commit `settings.json` to dotfiles, delete any `nexus.terminal.macros` block so the cleartext values there are removed. If they sync back, Nexus will absorb them again on next launch.

- **Threat model.** `SecretStorage` protects the secret `text`. Macro names, keybindings, and trigger patterns remain in plain globalState on disk — do not encode secrets in macro names. Also note: when a macro's text is sent to a terminal that echoes input, it can appear in terminal output and saved transcripts.

- **Backups still work.** Backups and share-exports continue to round-trip across versions. Imports accept both the new format and pre-2.8.21 backups.

- The `nexus.terminal.macros` setting has been removed from the schema — use the Macros view or Macro Editor.

## [2.8.20] — prior

- See git log for earlier changes.
