# Nexus Terminal demos

Expand a title to watch one of 30 captioned demos and follow the link inside for step-by-step instructions. To try Nexus Terminal without a remote server, start with a local shell.

[Getting started](#getting-started) · [Connections and authentication](#connections-and-authentication) · [Files and forwarding](#files-and-forwarding) · [Fleet and inventory](#fleet-and-inventory) · [Terminal and automation](#terminal-and-automation) · [Lab services](#lab-services) · [Development and architecture](#development-and-architecture) · [Bonus](#bonus)

## Getting started

<details>
<summary>Find the Get Started walkthrough in VS Code</summary>

Open the [Nexus Terminal walkthrough](README.md) from the Command Palette and go straight to the local shell form.

![The walkthrough picker opens Get Started with Nexus Terminal, where Add Local Shell Profile opens a form.](demos/get-started.gif)

</details>

<details>
<summary>Find a device in the Connectivity Hub</summary>

Use the [Connectivity Hub filter](connectivity-hub.md) to narrow a folder to matching profiles, then clear it to see the whole fleet again.

![Filtering for Core leaves two devices in the Campus folder. Clearing the filter restores the other devices.](demos/connectivity-hub.gif)

</details>

<details>
<summary>Review transcript and SSH settings</summary>

Find the [settings](settings.md) that control timestamps in new transcripts and whether SSH sessions can share a connection.

![Nexus Settings shows transcript timestamp options and the SSH multiplexing control.](../media/walkthrough/settings.gif)

</details>

<details>
<summary>Open a saved profile from the command line</summary>

Pass a [profile URI](open-from-command-line.md) to `code --open-url` to launch a shell by name.

![The URI encodes the space in Project Shell as %20. Approving the request opens a terminal tab.](demos/open-from-command-line.gif)

</details>

## Connections and authentication

<details>
<summary>Launch a local Bash shell</summary>

Save a [local shell profile](local-shells.md) so you can open the same shell again from the sidebar.

![Project Shell starts /bin/bash and prints a greeting in a new terminal tab.](../media/walkthrough/local-shells.gif)

</details>

<details>
<summary>Save an SSH profile and connect</summary>

[Add a server](ssh-and-telnet.md#add-a-server) with a custom SSH port and run a command on the remote host.

![Edge Router connects over SSH on port 2222 and lists files in the terminal.](../media/walkthrough/ssh-and-telnet.gif)

</details>

<details>
<summary>Configure a Telnet console</summary>

Choose [Telnet](ssh-and-telnet.md#telnet) for a console that requires it. Use a trusted network because Telnet traffic is unencrypted.

![A Telnet profile points to port 2001 on a console server.](demos/telnet.gif)

</details>

<details>
<summary>Set up a serial console</summary>

Match a [serial profile](serial.md) to the port and baud rate of the device on your bench.

![Bench Console uses /dev/ttyUSB0 at 115200 baud with additional serial options under Advanced.](demos/serial.gif)

</details>

<details>
<summary>Reference SSH credentials in 1Password</summary>

Configure an External Program profile to retrieve credentials using the [1Password CLI](1password.md).

![The profile passes an adapter script, the op executable and two secret references as separate arguments.](demos/1password.gif)

</details>

<details>
<summary>Compare Vault, AWS and Azure credential providers</summary>

See how the [external provider arguments](vault-providers.md) change with your team's secret store.

![The same profile shows argument lists for HashiCorp Vault KV v2, AWS Secrets Manager and Azure Key Vault.](demos/vault-providers.gif)

</details>

## Files and forwarding

<details>
<summary>Browse remote files over SFTP</summary>

Open the [File Explorer](file-explorer.md) from a connected server and find the actions available for a configuration file.

![Browse Files opens the remote home directory. Expanding configs reveals edge-01.conf and its file actions.](../media/walkthrough/file-explorer.gif)

</details>

<details>
<summary>Reach a private dashboard through an SSH tunnel</summary>

Set up [local port forwarding](port-forwarding.md) so a browser on your machine can reach a dashboard through an SSH server.

![A loopback listener on port 8443 forwards traffic through Edge Router to the dashboard on port 443.](../media/walkthrough/port-forwarding.gif)

</details>

## Fleet and inventory

<details>
<summary>Import devices and choose an export format</summary>

[Import a CSV](import-export.md), then compare a copy for sharing with an encrypted backup that keeps saved credentials.

![Two imported profiles appear in Campus. The export menu offers Export for Sharing and Encrypted Backup.](demos/import-export.gif)

</details>

<details>
<summary>Set up inventory sync</summary>

Choose an [inventory source](inventory/README.md), a destination folder and the default SSH username for new devices.

![A NetBox source targets the Demo Lab folder and supplies a username for new profiles.](../media/walkthrough/inventory.gif)

</details>

<details>
<summary>Filter NetBox devices by site and status</summary>

Limit a [NetBox import](inventory/netbox.md) to active devices at one site and group them by rack.

![A device filter selects active devices at site syd. The folder template uses site and rack.](demos/netbox.gif)

</details>

<details>
<summary>Choose which EVE-NG labs to include</summary>

Filter [EVE-NG](inventory/eve-ng.md) by lab path and include stopped nodes so they stay in your inventory.

![The lab filter matches campus and Include Stopped Nodes is selected.](demos/eve-ng.gif)

</details>

<details>
<summary>Group Proxmox guests by node and type</summary>

Use a [Proxmox VE folder template](inventory/proxmox.md) to separate virtual machines and containers on each node.

![The Proxmox source uses API port 8006 and the folder template {node}/{type}.](demos/proxmox.gif)

</details>

<details>
<summary>Limit GNS3 discovery to selected projects</summary>

Set the [GNS3 server URL](inventory/gns3.md) and match projects by name before importing their nodes.

![The server URL includes the API port and Project Filter selects names containing campus.](demos/gns3.gif)

</details>

<details>
<summary>Choose where Containerlab discovery runs</summary>

Review the runner and executable paths for [Containerlab discovery](inventory/containerlab.md) on a local Linux host.

![The Containerlab source form shows local discovery, CLI runner choices and executable paths.](demos/containerlab.gif)

</details>

<details>
<summary>Fill missing settings with a device template</summary>

Use **Fill** in a [device template](inventory/device-templates.md) to supply defaults while keeping existing connection choices.

![The Branch defaults template sets the SSH multiplexing mode to Fill.](demos/device-templates.gif)

</details>

## Terminal and automation

<details>
<summary>Highlight errors in terminal output</summary>

Copy a [highlight profile](terminal.md#highlighting) and preview a rule before applying it.

![The Bench copy of Default previews an error pattern before Stage Rule and Apply save the change.](demos/terminal.gif)

</details>

<details>
<summary>Send a command with a macro</summary>

Add a newline to a [macro](macros.md) so one click runs the command in the active terminal.

![Running a macro sends ls followed by a newline and lists files in the SSH tab.](../media/walkthrough/macros.gif)

</details>

<details>
<summary>Check command output with a script</summary>

Run a [Nexus script](scripting.md) that waits for a specific filename, then check the script log for a match.

![The script sends ls, waits for inventory.txt and reports success in Nexus Scripts Output.](../media/walkthrough/scripting.gif)

</details>

<details>
<summary>Read the Hello script example</summary>

Follow the [Hello example](../examples/scripts/README.md) to see how a script uses the shell prompt to tell when a command has finished.

![The Hello script waits for an SSH prompt, sends uname -a and reads the output up to the next prompt.](../media/script-examples.gif)

</details>

## Lab services

<details>
<summary>Review TFTP and DHCP settings before startup</summary>

Check the staging directory, network interface and lease pool for the [embedded network servers](network-servers.md) before serving lab devices.

![The TFTP and DHCP forms show their settings while both services remain stopped.](demos/network-servers.gif)

</details>

<details>
<summary>Start and stop a local preview server</summary>

Run a Python HTTP server from a [local server profile](local-servers.md) and stop it when you're done.

![The server prints its loopback address in a terminal and the profile offers Stop.](demos/local-servers.gif)

</details>

## Development and architecture

<details>
<summary>Build and launch the extension</summary>

Check the production build and follow the [development setup](../CONTRIBUTING.md#development-setup) to launch a second VS Code window for testing.

![The build log confirms the bundle loads. Run Extension opens a Development Host with Add Profile in the Nexus sidebar.](demos/development.gif)

</details>

<details>
<summary>Trace a profile save through NexusCore</summary>

Follow the [extension architecture](architecture.md) from saving a server to refreshing the Connectivity Hub.

![Saving Edge Router writes to globalState. NexusCore then sends an updated snapshot to observers.](demos/architecture.gif)

</details>

<details>
<summary>Follow a shared SSH connection</summary>

See [how connection sharing works](functional-documentation.md) when a terminal closes while an SFTP browser and tunnel are still active.

![Three clients share one SSH connection. Closing the terminal releases one lease and leaves two active.](demos/functional-documentation.gif)

</details>

<details>
<summary>Trace a network server daemon request</summary>

Match a `list` request to its response using the [daemon protocol](network-server-daemon-protocol.md).

![After ready, the host sends list on stdin. Response ID 1 on stdout reports TFTP and DHCP stopped.](demos/network-server-daemon-protocol.gif)

</details>

## Bonus

<details>
<summary>Reach a switch through two SSH jump hosts</summary>

[Chain two jump hosts](ssh-and-telnet.md#reaching-a-device-two-hops-away) so a single connection opens a shell on a switch behind a bastion and a management server.

![Nexus Terminal authenticates through the bastion and the NMS host in turn, then opens a shell on the access switch.](../media/demo-jump-host.gif)

</details>
