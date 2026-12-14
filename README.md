# OpenFile

[![VS Marketplace downloads](https://vsmarketplacebadges.dev/downloads-short/venkateshkamat.openfile.svg?label=VS%20Marketplace%20downloads)](https://marketplace.visualstudio.com/items?itemName=venkateshkamat.openfile)
[![Open VSX downloads](https://img.shields.io/open-vsx/dt/venkateshkamat/openfile?label=Open%20VSX%20downloads&color=a60ee5)](https://open-vsx.org/extension/venkateshkamat/openfile)
[![Release](https://img.shields.io/github/v/release/Venkateshkamat/openfile?label=release)](https://github.com/Venkateshkamat/openfile/releases/latest)
[![License: MIT](https://img.shields.io/github/license/Venkateshkamat/openfile)](LICENSE)

> Send files and folders to someone on the same Wi-Fi, straight from VS Code or Cursor. End-to-end encrypted, and they have to accept.

<p align="center">
  <img src="media/screenshots/main.png" width="300" alt="The OpenFile sidebar: your name, a drop zone, three people nearby and the Recent list">
  &nbsp;&nbsp;
  <img src="media/screenshots/request.png" width="300" alt="An incoming request with the files, a 6-digit code and Decline and Accept buttons">
</p>

## What it does

- Finds people on the same Wi-Fi or LAN who have OpenFile open, and lists them in the **Nearby** section of the OpenFile sidebar.
- Sends **files and folders**, in any mix, in one go. The folder structure is rebuilt on the other side.
- **End-to-end encrypted.** Both screens show the same 6-digit code, so you can tell nobody is in the middle.
- **Nothing is written until the receiver accepts.** A request expires after 5 minutes.
- Remembers devices after a verified transfer, and warns you loudly if a device you trust shows up with a different key.
- **Recent** keeps the last 20 transfers, with **Reveal** (Finder, Explorer) and **Open** (a single file, in the editor).
- No account, no server, no cloud. Everything stays on your local network.
- Light on CPU: no polling while idle, and the discovery refresh runs only while the panel is visible and the window is focused.
- Works in VS Code and Cursor, on macOS, Windows and Linux.

<p align="center">
  <img src="media/screenshots/send-light.png" width="300" alt="Files staged in the sidebar in the light theme, with a Send button for each person nearby">
</p>

## Getting started

1. Click the **OpenFile** icon in the Activity Bar. On first run, a notification says **Set your name to start sharing**: press **Set Name** (or just type it into the name card in the sidebar). Until you pick a name, OpenFile is invisible on the network.
2. People nearby appear under **Nearby**, each with a device label such as `Sams-ThinkPad · Cursor`. They need OpenFile open too, with a name set and **Discoverable** on.
3. Send something, any of these ways:
   - **Drop** files or folders on the drop zone, then press **Send** next to a person. (You can add more with **Add…** and remove items with the **×**.)
   - Run **OpenFile: Send Files…** from the command palette, choose files or a folder, then pick a person.
   - **Right-click** files or folders in the Explorer (several at once is fine) and choose **Send with OpenFile…**. Dragging from the editor's own Explorer onto the panel does not deliver files; use the right-click menu for that.
4. **First time with someone:** your screen asks "Does Sam's screen show **482 913**?". Check it against theirs, then press **Yes**. They see your file names only after that.
5. Watch the progress in their row. You can cancel at any time with the **×**.

Can't see someone? Open **Can't see someone?** at the bottom of the sidebar. It shows your own IP addresses and a **Connect by IP** field: enter their IPv4 address (for example `192.168.1.20`, or `192.168.1.20:41917` for another port) or run **OpenFile: Connect by IP…**. They show up under Nearby, tagged **added by IP**.

Only files on your own computer can be sent. In remote and virtual windows (SSH, WSL, containers, virtual workspaces) the Explorer menu is hidden and files from the remote side are refused; dropping local files still works. Symbolic links and special files are skipped, and OpenFile tells you how many.

## Receiving

- A request appears as a banner at the top of the sidebar with who it is from, the first few items, the total size and a code. A status bar item (`OpenFile request`) shows in every window while one is pending, and if the panel is not visible you also get a notification in the editor. VS Code cannot raise an operating system alert, so you see requests when you are in the editor. They expire after 5 minutes.
- **First contact with a person:** compare the 6-digit code with the one on the sender's screen. If they match, press **Accept · code matches**; if not, press **Decline**. The notification offers only **Details** and **Decline** for a new sender, because accepting needs the code comparison in the panel.
- **After that:** once a transfer between you has been verified, both devices are remembered. Later requests from that person show a plain **Accept**, and neither side checks the code again.
- If a device you trusted shows up with a **⚠ New identity** warning, its name and computer match a device you know but its key is different. Only accept if the codes match and you expect it. A verified transfer with it replaces the old key. To make OpenFile forget a device, use the **⋯** menu on its row, then **Forget device**.
- **Where files go:** your **Downloads** folder, or the folder in `openfile.saveLocation`. If a name is taken, the new file becomes `name (1).ext`, and OpenFile never overwrites anything. When it finishes you get a notification with **Reveal in Finder** (**Show in Explorer** on Windows), plus **Open** for a single file, which opens it in the editor, never in another app.
- Received files are marked as downloaded (the macOS quarantine attribute, the Windows Mark of the Web), so Gatekeeper and SmartScreen treat them like any other download.
- The receiving computer needs free space for the whole transfer plus 10 MB; if it is short, the sender is told "Not enough space on the other device".
- A declined or expired request puts that sender on a 30-second cooldown; during it they are told you are busy.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `openfile.discoverable` | `true` | Let people on the same Wi-Fi see this computer and send you files. **Off means fully off:** OpenFile opens no network sockets and shows no one nearby, so you can neither send nor receive. Also flipped by the **Discoverable** switch in the sidebar or **OpenFile: Toggle Discoverable**. |
| `openfile.saveLocation` | empty (Downloads) | Folder where received files are saved. Use an absolute path (a leading `~` is expanded to your home folder). If the folder does not exist it is created; if it can't be used, OpenFile falls back to Downloads and tells you. Not synced between computers. |

Both are application-level settings, so they apply to every window and workspace.

## Commands

All commands are under **OpenFile** in the command palette.

| Command | What it does |
| --- | --- |
| **OpenFile: Open** | Shows the OpenFile sidebar. |
| **OpenFile: Send Files…** | Choose files or a folder, then pick who to send them to. |
| **OpenFile: Change Name** | Changes the name people see. 1 to 32 characters. |
| **OpenFile: Toggle Discoverable** | Turns OpenFile on or off on the network. |
| **OpenFile: Connect by IP…** | Adds a person by IPv4 address when discovery can't see them. |
| **Send with OpenFile…** | In the Explorer right-click menu, for the selected files and folders. |

Every command tells you what is missing (no name yet, Discoverable off, still starting) and offers the fix.

## Limits

- **2 GB per send** (2,000,000,000 bytes; sizes are shown in SI units, like Finder) and **at most 10,000 items** (files and folders together). Both sides enforce them, and the sidebar tells you when a selection is over the limit.
- Paths longer than 1,024 bytes, or folders nested more than 64 levels deep, are refused.
- A receiver handles one request from you at a time, and only a few at once overall. More are answered "busy", and you can try again in a moment.
- On Windows, the received file paths must stay under 250 characters; if they would not, the receiver is told to choose a shorter save location.

## Security and privacy

- **No servers.** There is no account, cloud relay, or telemetry. OpenFile talks only to other computers on your local network, directly.
- **LAN only.** Discovery uses small signed UDP announcements on the local network (multicast group `239.255.70.70`, port `41917`, TTL 1). Transfers are a direct TCP connection to the other computer on a port the receiver picks at random.
- **Encrypted.** Each transfer does an X25519 key exchange and is encrypted with AES-256-GCM, with a separate key for each direction. Both devices prove who they are with an Ed25519 identity key, and the sender only connects if the key matches the device it picked.
- **Verification code.** The 6-digit code is derived from the key exchange. If someone is relaying the connection, the two screens show different codes. It is fixed before either side's identity is revealed, so it can't be steered.
- **You decide.** A receiver sees nothing and writes nothing until they press Accept. On first contact the sender confirms the code before any file names are sent. Files are written to a hidden temporary folder (`.openfile-…`) inside the destination and moved into place when the transfer is complete.
- **Device pinning.** After a verified transfer, each side remembers the other's key, and flags a known name and computer that comes back with a different key.
- **Your private key** is kept in the editor's secret storage (your system keychain). If that is not available, OpenFile keeps it in a private file in the extension's storage and warns you once.
- **What is shared, and with whom.** While Discoverable is on and you have a name, everyone on the same network can see your display name, computer name, editor, operating system, and public key. File contents go only to the person you picked, and only after they accept. File and folder names go only after any code check. Your folder paths are never sent, only the names inside what you send, and OpenFile reads nothing you did not choose.
- **Off means off.** With **Discoverable** off, OpenFile opens no sockets and announces nothing.

OpenFile is a local-network tool, not a way to reach people across the internet. On a network you do not trust, leave Discoverable off and compare the code every time.

## Requirements

- VS Code 1.90 or later, or Cursor. Desktop editors only (OpenFile runs on your computer, even from a remote window).
- macOS, Windows or Linux, on a network where devices can reach each other.
- OpenFile open, named and Discoverable on both computers.

## Troubleshooting

- **Both computers on the same network.** Same Wi-Fi or same LAN segment. A phone hotspot, a VPN that routes everything, or two separate subnets will not find each other by discovery.
- **macOS: Local Network permission.** The first time, macOS asks whether the editor may find devices on your local network. Choose **Allow**. If you said no, enable it for your editor under **System Settings › Privacy & Security › Local Network**, then restart the editor. OpenFile shows this hint itself when discovery looks blocked.
- **Firewall prompts (macOS and Windows).** Allow the editor through the firewall when asked. On Windows, tick **Private networks**, and make sure the Wi-Fi is set to a **Private** network (Settings › Network & internet), because Windows blocks incoming connections on a Public one. On macOS, check **System Settings › Network › Firewall** if you blocked it before. On Linux, allow UDP port `41917` and incoming TCP from your local network.
- **AP / client isolation.** Guest, hotel, café and some office Wi-Fi stop devices from talking to each other. If your router offers it, turn **AP isolation** (client isolation) off, or use a network that allows it. OpenFile cannot work around it.
- **Still nothing under Nearby?** Use **Connect by IP**: on the other computer, open **Can't see someone?** to read its address, then enter it on yours. It only helps when the two computers can reach each other directly. Add `:port` if the other side is not on 41917, and if it runs both VS Code and Cursor, only one of them will answer.
- **Different editors and profiles are different devices.** VS Code, Cursor and separate profiles each have their own name and key.
- **Discovery unavailable (port 41917 in use).** Another program is using OpenFile's discovery port, so nothing can be found (Connect by IP needs it too). Close that program and restart the editor.

## Development

```sh
npm ci
npm run compile
npm test                    # unit tests
npm run test:integration    # drives a real VS Code
npm run test:e2e            # the UI suites against a real editor
npm run vsix
```

The design and the security checklist are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Releasing

Creating a GitHub release publishes to the VS Code Marketplace and Open VSX and attaches the `.vsix`.

1. Bump `version` in `package.json`, date the `CHANGELOG.md` entry, run all tests locally, push to `main`.
2. Create a release tagged `vX.Y.Z` (must match `version`). Pre-releases publish nothing.
3. Needs repository secrets `VSCE_PAT` (Marketplace) and `OVSX_PAT` (Open VSX).

## License

MIT, see [LICENSE](LICENSE).

![VS Code 1.90+](https://img.shields.io/badge/VS%20Code-1.90%2B-0078d7)
![Cursor supported](https://img.shields.io/badge/Cursor-supported-000000)
