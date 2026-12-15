# OpenFile

[![VS Marketplace downloads](https://vsmarketplacebadges.dev/downloads-short/venkateshkamat.openfile.svg?label=VS%20Marketplace%20downloads)](https://marketplace.visualstudio.com/items?itemName=venkateshkamat.openfile)
[![Open VSX downloads](https://img.shields.io/open-vsx/dt/venkateshkamat/openfile?label=Open%20VSX%20downloads&color=a60ee5)](https://open-vsx.org/extension/venkateshkamat/openfile)
[![Release](https://img.shields.io/github/v/release/Venkateshkamat/openfile?label=release)](https://github.com/Venkateshkamat/openfile/releases/latest)
[![License: MIT](https://img.shields.io/github/license/Venkateshkamat/openfile)](LICENSE)

> Send files and folders to someone on the same Wi-Fi, straight from VS Code or Cursor. Encrypted, and they have to accept.

<p align="center">
  <img src="media/screenshots/main.png" width="300" alt="The OpenFile sidebar: your name, a drop zone, three people nearby and the Recent list">
  &nbsp;&nbsp;
  <img src="media/screenshots/request.png" width="300" alt="An incoming request with the files, a 6-digit code and Decline and Accept buttons">
</p>

## What it does

- Lists people nearby who have OpenFile open, and sends them files and folders in one go (up to 2 GB and 10,000 items).
- Three ways to send: drop files on the sidebar, run **OpenFile: Send Files…**, or right-click in the Explorer and choose **Send with OpenFile…**.
- Nothing is written until the receiver accepts. Requests expire after 5 minutes.
- End-to-end encrypted. The first time two people connect, both screens show the same 6-digit code to compare; after that the devices are remembered.
- Received files go to Downloads (or `openfile.saveLocation`) and never overwrite anything. **Recent** offers Reveal and Open.
- No account, no server, no telemetry. Everything stays on your local network.
- Light on CPU: nothing runs while idle. Works in VS Code and Cursor on macOS, Windows and Linux.

## Getting started

Click the **OpenFile** icon in the Activity Bar and set your name. People on the same network with OpenFile open appear under **Nearby**. Drop files on the panel and press **Send** next to a person. If someone doesn't show up, open **Can't see someone?** at the bottom of the panel and use **Connect by IP**.

All commands are under **OpenFile** in the command palette: Open, Send Files…, Change Name, Toggle Discoverable and Connect by IP….

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `openfile.discoverable` | `true` | Let people on the same network see you and send you files. Off means fully off: no network activity at all. |
| `openfile.saveLocation` | Downloads | Folder for received files. |

## Security and privacy

- Transfers go directly between the two computers over your LAN, encrypted with X25519 and AES-256-GCM. Each device has an Ed25519 identity key, kept in the editor's secret storage.
- The 6-digit code proves nobody is in the middle. OpenFile warns you if a known device comes back with a different key.
- While Discoverable is on, people on your network can see your name, computer name and editor. File names and contents go only to the person you pick, after they accept.

## Troubleshooting

- Both computers must be on the same network. Guest and café Wi-Fi often block devices from seeing each other (AP isolation); use **Connect by IP**, or another network.
- macOS: allow your editor under **System Settings › Privacy & Security › Local Network**.
- Windows: allow the editor through the firewall on **Private networks**, and set the Wi-Fi to Private.

## Development

```sh
npm ci
npm run compile
npm test                    # unit tests
npm run test:integration    # in a real VS Code
npm run test:e2e            # drives a real editor
npm run vsix
```

The design and the security checklist are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Releasing

Creating a GitHub release publishes to the VS Code Marketplace and Open VSX and attaches the `.vsix`.

1. Bump `version` in `package.json`, date the `CHANGELOG.md` entry, run all tests locally, push to `main`.
2. Create a release tagged `vX.Y.Z` (must match `version`). Pre-releases publish nothing.

Needs repository secrets `VSCE_PAT` (Marketplace) and `OVSX_PAT` (Open VSX).

## License

MIT, see [LICENSE](LICENSE).

![VS Code 1.90+](https://img.shields.io/badge/VS%20Code-1.90%2B-0078d7)
![Cursor supported](https://img.shields.io/badge/Cursor-supported-000000)
