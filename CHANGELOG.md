# Changelog

All notable changes to OpenFile are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.1.0] - Unreleased

First release.

### Added

- **Send files and folders to people on the same Wi-Fi or LAN**, from VS Code or Cursor, in any mix and in one go. The folder structure is rebuilt on the other side. Up to 2 GB and 10,000 items per send.
- **The OpenFile sidebar**, a monospace "schematic" panel with red dotted and dashed ink that follows the editor theme (dark, light and high contrast): your name, a Discoverable switch, a drop zone, a small diagram of the people **Nearby** above the list with a Send button per person, and a **Recent** list of the last 20 transfers.
- **Three ways to send.** Drop files or folders on the sidebar, run **OpenFile: Send Files…**, or right-click files in the Explorer and choose **Send with OpenFile…**.
- **Nobody receives anything without saying yes.** The receiver gets a banner (and a status bar item, and a notification when the panel is hidden) and nothing is written until they press **Accept**. Requests expire after 5 minutes.
- **End-to-end encryption and a verification code.** Transfers are encrypted between the two computers. On first contact both screens show the same 6-digit code: the sender confirms it before any file names are sent, and the receiver accepts with **Accept · code matches**.
- **Device pinning.** Devices are remembered after a verified transfer, so later transfers skip the code check and show no code. A device that comes back under a known name with a different key is flagged with **⚠ New identity**. **Forget device** is in each person's ⋯ menu.
- **Connect by IP**, for networks that block discovery: the **Can't see someone?** section of the sidebar and **OpenFile: Connect by IP…** add a person by IPv4 address.
- **Received files** go to your Downloads folder, or the folder in `openfile.saveLocation`. Name clashes become `name (1).ext`. A notification offers **Reveal in Finder** (**Show in Explorer** on Windows) and, for a single file, **Open** in the editor. Files are marked as downloaded (macOS quarantine, Windows Mark of the Web).
- **Discoverable on or off.** `openfile.discoverable` (on by default) or **OpenFile: Toggle Discoverable**. Off means fully off: no sockets and no one nearby.
- **Your name.** A first-run notification asks you to set one, and **OpenFile: Change Name** changes it. Under each name is the computer name and the editor, for example `Sams-ThinkPad · Cursor`.
- **Network hints.** When discovery looks blocked, the sidebar suggests the macOS Local Network permission or the Windows firewall, and shows your own IP addresses.
- **Commands.** Open, Send Files…, Change Name, Toggle Discoverable and Connect by IP…, all under the **OpenFile** category.
- **Works in VS Code 1.90 and later and in Cursor**, on macOS, Windows and Linux.

### Performance

- **Close to no CPU when idle.** No timers run while nothing is happening; the discovery refresh runs only while the panel is visible and the window is focused, and the idle sockets wake only for OpenFile's own traffic. Windows of the same editor profile share one engine.
- **Streaming transfers.** Files are streamed with backpressure at every hop, so large sends never sit in memory.
