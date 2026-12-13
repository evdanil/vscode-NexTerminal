# Port Forwarding

TCP tunnels through an SSH server, managed from the **Port Forwarding** section of the Nexus sidebar.

## Tunnel Modes

Three tunnel modes:

- **Local (-L)** — Forward a local port to a remote host through SSH.
- **Reverse (-R)** — Forward a remote port back to a local target.
- **Dynamic SOCKS5 (-D)** — Run a local SOCKS5 proxy that routes traffic to any destination through SSH.

All modes support configurable local bind addresses (localhost, LAN, or all interfaces), auto-start/auto-stop with server connections, live traffic counters, and a browser URL shortcut for quick access.

## Set Up a Tunnel

<details>
<summary>Watch · Forward a local port through an SSH profile</summary>

![A local forward binds port 8443 on loopback and targets port 443 on a dashboard via Edge Router.](../media/walkthrough/port-forwarding.gif)

</details>

1. Switch to the **Port Forwarding** section in the sidebar
2. Click `+` to add a tunnel profile and choose the type:
   - **Local Forward (-L)**: specify local port, remote host, and remote port
   - **Reverse Forward (-R)**: specify remote bind address/port and local target host/port
   - **Dynamic SOCKS5 (-D)**: specify local port (default 1080) — routes traffic to any destination through SSH
3. Assign an SSH server to the tunnel, or leave it unassigned to choose at start time
4. Right-click the tunnel and select **Start**

The **Start** and **Stop** buttons on a tunnel's row act on that tunnel; the ones in the Port Forwarding title bar ask which tunnel to start, or which running tunnel to stop, whichever row you clicked last.

You can also drag a tunnel profile onto a server in the [Connectivity Hub](connectivity-hub.md) to start it immediately.

## Canceling and Stopping

If the tunnel profile or its server is removed, or its connection settings (address, user name, authentication method and key file as they end up after the linked auth profile is applied, so editing that profile also cancels; proxy or jump host, including the jump host's own connection settings; ports, bind addresses, tunnel type or mode) actually change, while a start is in progress, Nexus cancels the start and says so. The tunnel is checked after the remote-owner check and the shared-mode login (including its password prompt) and again when the tunnel manager finishes starting, so an edit during the tunnel handshake stops the tunnel as soon as that start returns rather than interrupting the handshake. The notice offers **Retry** on the same server and the current settings when the profile still exists. If that server was removed before you press Retry, Nexus says so and does not start the tunnel on a different server. Saving without changes, renaming a folder, editing notes, or refreshing after another window saved, does not cancel it. These checks compare the saved configuration; a saved password, key passphrase or proxy password changed in the secret store does not cancel a pending start, and the new value is used at the next login.

Stopping a shared tunnel while its SSH connection is still opening cancels that start; it cannot later be announced as running. A client arriving during that login joins the same connection attempt, and another start request waits for the tunnel to be announced before it returns. If the shared SSH connection closes later, Nexus releases its lease, including any jump-host lease. Each forwarded connection is closed at both ends together. A client that drops or resets its connection closes its forwarding channel, and the connection to the destination behind it, at once, leaving the other clients on the same shared connection running. A client that closes its connection normally has what it sent forwarded first, in isolated mode too: the channel stays open while the server keeps accepting data, and is closed only after 2 minutes in which the server accepts none. A server accepts data in steps (with some servers, a megabyte at a time), each once the destination has taken the previous one, so only a destination that cannot take one step in 2 minutes is cut off. In isolated mode the client's SSH connection then stays open until the server confirms the channel closed (OpenSSH does so once it has passed the data on to the destination), or for up to 2 more minutes if it never does. When the SSH server closes a forwarding channel, Nexus finishes sending the client what the server sent, then closes the client's connection once the client hangs up, or once 30 seconds pass without Nexus sending it anything more; anything the client sends in the meantime is discarded, as there is no channel left to carry it. In isolated mode the client's SSH connection is closed as soon as the server closes the channel, without waiting for the client. Reverse tunnels treat the connection to the local target the same way. Stopping the tunnel closes all of these at once. If the SSH server refuses a reverse bind, startup fails and Nexus releases only that tunnel's lease on a pooled SSH connection, leaving other terminal and SFTP leases intact.

For a running reverse tunnel, Stop asks the SSH server to remove its remote listener and waits about one second for an answer before finishing local cleanup. If the peer does not answer, Nexus cannot confirm removal; the remote listener may remain until the SSH transport closes. Nexus retires that transport from the shared pool and keeps a hidden reservation in the cross-window registry until cancellation is confirmed or the transport closes. A replacement on the same SSH route and remote port waits for that reservation to clear, including starts from other VS Code windows. If a reverse start is stopped while its remote-bind request is unanswered, Nexus holds another start on the same SSH route and remote port until the earlier request is refused or withdrawn, or its SSH connection closes. When the requested port was `0`, a late grant moves that hold to the allocated port, allowing another automatic allocation while starts targeting the allocated port still wait for the old connection to close.

If Nexus cannot write that reservation when you stop a reverse tunnel (for example, the extension's storage folder is not writable), Stop still finishes, and Nexus shows a warning once per window naming the remote port. Other VS Code windows are then not told that the port may still be bound on the server, so a reverse tunnel started there on the same route and port can collide with the old listener. To release it, close this server's terminals, SFTP views and tunnels, or reload this window, and wait before starting the same reverse tunnel elsewhere.

During extension shutdown, Nexus closes retired SSH transports even if another session still holds a lease, waits up to two seconds for their close confirmation, and completes removal of any fence whose closure is confirmed during that wait. If closure cannot be confirmed before the host exits, the other window ignores the stale reservation after about 30 seconds.

## Which Servers Can Carry a Tunnel

A tunnel that arrives in a shared export starts with **Auto-start** off, no local listener address (it listens on `127.0.0.1` until you pick another interface in Edit), a loopback-only remote bind address, and no login typed into its browser URL. Turn Auto-start back on in Edit if you want it.

A tunnel reaches its server the way a terminal does — through the server's [jump host or proxy](ssh-and-telnet.md#jump-hosts-and-proxies) when it has one — in shared and isolated mode alike. In isolated mode each client gets its own connection to the server, but a jump-host hop underneath it is shared through [connection multiplexing](ssh-and-telnet.md#connection-multiplexing), as a terminal's is.

Each isolated client logs in to the server on its own, but a password is not asked for per client. The server's password or key passphrase, or a SOCKS5 or HTTP proxy's password, is asked for once, and clients that arrive while you answer it — or before the first login using it has finished — use the same answer. A server password or passphrase you chose not to save is asked for again by the next client after that. The exception is a server behind a jump host with [multiplexing](ssh-and-telnet.md#connection-multiplexing) turned off: each client then reaches the server over a jump connection of its own and is asked for the server password separately, and the prompts appear one after another — save the password, or keep multiplexing on for the jump host, to be asked only once.

If several isolated clients were waiting on one credential prompt and you cancel it, Nexus shows one tunnel error notification for that group, even when the clients use different tunnel profiles or the prompt was for a jump host. A later connection attempt can prompt and report its own cancellation again.

A tunnel that opens its own connection always dials the server's primary Host — the [Alternate host](ssh-and-telnet.md#alternate-host) fallback is the terminal's own. A shared-mode tunnel that rides a terminal's existing multiplexed connection uses whichever address that connection reached. Port forwarding isn't available on a [telnet](ssh-and-telnet.md#telnet) server.

## Related settings

Tunnel connection mode, reverse-tunnel bind address and SOCKS5 handshake timeout: [settings.md#port-forwarding](settings.md#port-forwarding).

## See also

- [SSH and Telnet](ssh-and-telnet.md) — the servers a tunnel runs through, including [connection multiplexing](ssh-and-telnet.md#connection-multiplexing), which shares one SSH connection across terminals, tunnels and SFTP
- [Connectivity Hub](connectivity-hub.md) — drag a tunnel onto a server
