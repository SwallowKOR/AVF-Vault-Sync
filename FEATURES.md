# AVF Vault Sync features and settings

[Korean](FEATURES.ko.md) · [Install and update](README.md)

The intended server environment is exclusively an Android AVF guest. Google’s Android Virtualization Framework runs Debian arm64 on the host phone. Each tablet, computer or phone connects through its own Obsidian plugin.

Each Obsidian installation has its own device identity, local files and change queue. Devices in the same remote vault exchange changes through the server. The plugin opens and encrypts files on each device. The server checks access and keeps the encrypted history in SQLite. With the software installed and a working local route, approval and sync can run offline.

## Connect and approve devices

1. **First owner.** Start `avf-vault-sync start` in the Debian terminal. For a new vault, the foreground terminal displays a private setup code valid for 10 minutes. The default remote vault ID is `personal`. To choose another, use `AVF_PAIR_VAULT=my-vault avf-vault-sync start`. IDs accept 1–128 ASCII letters, digits, underscores or hyphens.
2. In the plugin, open **Set up this device**, paste the complete code into **Setup code or connection details**, and select **Connect this device**. The code provides the address, certificate fingerprint, peer ID and server signing key. The plugin registers this device over the pinned WebRTC Direct connection and creates the vault key locally. A code can register one owner. A foreground restart issues a fresh code if the vault still has no owner. The `owner` CLI command remains available for local administration.
3. **Additional devices.** The owner shares **Show public connection details and QR code**. Paste the public details on the joining device, select **Connect this device**, and show **My device card** to the owner. The owner compares the signing and receiving public keys with the joining device and selects **Approve device**. On the joining device, select **Check approval and start sync**. A public QR can be shared without granting access.

The owner can review active and revoked devices, approve new devices and rotate the vault key. Members can sync eligible content and configure their own devices. **Device owner** is an optional human-readable label. Access follows the device's signed vault membership.

## Choose what and when to sync

Open the plugin's **Device management** panel, select a device, change its settings and select **Save device settings**. An owner can configure every active device in that vault. An offline device applies the requested revision after it reconnects. Matching **Requested revision** and **Applied revision** show that the device has applied the change. If someone else saves first, reload the saved settings or review your edits against the new revision.

| Setting | Behavior |
| --- | --- |
| Device name and device owner | A device name takes 1–80 characters. The owner label accepts up to 80 characters or a blank value. Both reject control characters. |
| Immediate | The default. The open plugin batches nearby edits and listens for remote changes. |
| Periodic | Sync at a whole-number interval of 5–86,400 seconds. The initial interval value is 60 seconds. **Sync now** runs an immediate pass on this device while immediate or periodic sync is active. |
| Paused | Suspends content sync for the selected device. While Obsidian is open and connected, the device can still receive management settings. **Pause only this device** in the plugin also disconnects its management and sync transport. Select **Resume connection** on that device to reconnect. |
| Included and excluded folders | Enter one vault-relative folder per line, up to 64 entries per list and 512 characters per entry. An empty include list selects all eligible folders. An exclusion takes precedence for the named folder and its descendants. For example, include `Projects` and exclude `Projects/Private` to sync the rest of the project tree. |
| File types | Select Markdown notes (`.md`), Canvas files (`.canvas`) and other attachments independently. All three are enabled by default. Keep at least one selected, or choose Paused to suspend content sync. Type controls become editable after the target device reports support from version 0.1.2 or later. Both the folder and file-type selection must match. |
| Language | Select **English** or **한국어** in the plugin panel. Each installation remembers its own preference. |

Filters affect that device's file handling. Existing files in a newly excluded folder stay on disk. Folder rules and type selections apply to normal content from other plugins as well. Hidden path components such as `.git` and `.obsidian`, the vault configuration directory, and names unsafe on supported file systems are excluded. Path comparisons account for case and Unicode normalization.

## Files, conflicts and offline work

- **Markdown** supports creation, edits, renames and deletion. The plugin tracks a stable file ID across a rename. First installation records a baseline of existing files. To verify a new setup, create a note after approval, open it on the second device, edit it there, then check the first device.
- **Canvas and attachments** sync as whole files. The per-file limit is 256 MiB. The plugin encrypts 256 KiB chunks, resumes missing chunks, and verifies integrity before writing the assembled file. Markdown uses a separate limit of 3 MiB minus 24 KiB for the encoded body. JSON escaping can make the encoded size larger than the file on disk. The local panel lists oversized files held from sync.
- **Offline edits** stay in the encrypted local queue. The next successful connection fetches events after the last applied position and sends pending changes. The server acknowledges durable storage and deduplicates a retried change. The plugin rescans on reopen and on return to the foreground. Keep Obsidian open for live updates on mobile.
- **Concurrent changes** use the version each edit started from. If two devices edit the same version, review the original and the sibling with ` (conflict-…)` in the name. Merge the text you want, then delete the spare copy. The same file-level mechanism preserves competing renames and edits. Deletions remain in the history so an offline device can learn about them.

The local panel shows pending changes, last success, recent error, conflict paths and oversized files. Device management shows the last reported state, change cursor, counts of pending changes, conflicts and held files, and the time the server received the report. A report from a closed or disconnected device remains a historical reading.

## Browser management and privacy

All routine device setup and management can be done inside Obsidian. To delegate a temporary browser session, select **Issue web console code** on an enrolled device, open the release's `admin.html`, and paste the private code there. The server also serves the page at `http://127.0.0.1:7878/manage/` inside the guest. Keep the issuing Obsidian instance open. An owner session can configure devices, approve verified cards, revoke members and rotate keys. A member session can manage its own device. The browser receives management data. Note contents and the vault decryption key stay on enrolled devices.

A browser session lasts up to 30 minutes. Issuing a replacement or selecting **End web console session** invalidates the previous session. The first-owner code, public connection details and browser management code each serve a separate step. Keep the two private codes on a trusted channel.

The plugin signs requests and verifies the server signature. Content and paths use end-to-end encryption with AES-GCM. Each device has separate P-256 signing and key-receiving keys in Obsidian secret storage. The server stores encrypted notes, attachments, device settings and status reports. It can see operational metadata including device public keys, vault IDs, file and change IDs, sequence numbers, ciphertext sizes and report times. Local Obsidian files remain readable by the device's user and installed plugins.

## Status, troubleshooting and operation

- **Note status** appears above open Markdown notes in reading and editing views. It distinguishes a pre-existing local baseline, excluded files, paused devices, a pending upload, an active transfer, a confirmed sync and a failure. Select it to open **Sync diagnostics**. The per-device setting can hide it.
- **Client diagnostics** shows the last successful sync, pending count, conflict notices, retry count, plugin version and up to 50 recent events kept in memory. You can retry or copy a report with fixed categories and timestamps. Vault and device identifiers, file contents and paths, addresses, keys and raw error strings are excluded.
- **Web diagnostics** shows the latest reported device counts, pending or held files, conflicts and unapplied settings. Download a summary with counts and transport type. Devices that have stopped reporting are marked separately. An owner sees the devices in that vault and members see their own device.
- **Debian operations** include foreground and systemd user-service operation, a private online database backup, manual and optional daily updates, and local `doctor` and `logs` commands. The optional fixed UDP gateway connects clients to an otherwise unreachable AVF guest. Linux Docker kits include an offline Compose build, a persistent volume and the same diagnostic commands. [Installation and operations](README.md)

## Recovery and deployment limits

Use **Revoke and rotate key** to remove a member and move future changes to a key available to the remaining devices. A former member may retain content and keys already received. After each rotation, back up the latest **Owner recovery key** separately from the server's SQLite files and WebRTC identity directory. Owner replacement requires local database access, the expected old owner public key and the verified replacement key. The installation guide gives the backup paths and recovery command. Change history retention is currently indefinite. [Backup and recovery](README.md#back-up-recover-and-update)

WebRTC Direct requires a reachable UDP path between the client and the advertised server address. A reachable Tailscale address can optionally provide remote access after the tunnel has been set up separately. Opening the guest's loopback management page tests a different path. Reconnection, Android background behavior and operation with the host screen locked depend on the OS and network. See the installation guide for the current device test results and offline hotspot procedure. [Deployment and verification](README.md)
