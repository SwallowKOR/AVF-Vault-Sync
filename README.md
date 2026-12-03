# AVF Vault Sync

English · [Korean](./README.ko.md)

**This project uses Google’s Android Virtualization Framework (AVF). Its only intended server deployment is a Debian arm64 guest running under AVF on an Android phone.** The reference device is the Galaxy S26+. Tablets and computers run the Obsidian plugin and connect to that server. They can sync while the phone’s Obsidian app is closed, as long as the AVF guest is running and reachable. [Android documentation on AVF](https://source.android.com/docs/core/virtualization/usecases)

Self-host Obsidian sync on your local network. Write a note on your laptop and open it on your phone. **AVF Vault Sync** connects both devices to your own server and encrypts paths and contents before sending changes. Once installed, the server and plugin work offline, including when approving a new device.

**Tested on one Galaxy S26+.** On Wi-Fi, the phone and two Windows vaults exchanged edits through the phone’s AVF server. The phone also caught up after a pause. Long-term background operation, screen-lock recovery and a hotspot with internet turned off still need testing. [Verification results](#verification-and-source-builds)

1. Start the server and paste its first-owner setup code into the plugin on your first device.
2. Share that device's public connection details with the second device, then approve its device card inside Obsidian.
3. Edit a note on your tablet and let it finish syncing. You can close the tablet and open Obsidian on your computer or phone later. Each client catches up from the server independently.

For schedules, file types, conflicts, recovery and limits, see the [feature and settings reference](./FEATURES.md).

## Install the server on the Galaxy first

Open **Terminal** on the Galaxy and wait for the Debian shell. On supported Android builds, enable **Linux development environment** in Developer options and complete the first-time image download if prompted. Android’s Virtualization Framework (AVF) runs the Debian guest separately from the phone’s Obsidian app. Run the commands below as your regular user **inside Debian**. [Android Linux development environment](https://source.android.com/docs/core/virtualization/usecases)

### Automatic installation from GitHub

With internet available, paste this block into Debian. It downloads the release installer into a fresh temporary file and installs the stable arm64 server in your home directory.

```sh
installer=$(mktemp) &&
curl -fsSL https://github.com/SwallowKOR/AVF-Vault-Sync/releases/latest/download/install.sh -o "$installer" &&
sh "$installer"
```

If Debian has no `curl`, use its APT downloader instead.

```sh
installer=$(mktemp -d)/install.sh &&
/usr/lib/apt/apt-helper download-file https://github.com/SwallowKOR/AVF-Vault-Sync/releases/latest/download/install.sh "$installer" &&
sh "$installer"
```

### Manual installation, including offline

Download `avf-vault-sync-debian-arm64.tar.gz` and `SHA256SUMS` from the same release. Copy them into a new directory you can open in Debian. The GitHub **Code → Download ZIP** also contains the offline kit and its checksum in `downloads/`. Open a terminal in that directory and run the whole block. [Release downloads](https://github.com/SwallowKOR/AVF-Vault-Sync/releases/latest)

```sh
sha256sum --check --ignore-missing SHA256SUMS &&
tar -xzf avf-vault-sync-debian-arm64.tar.gz &&
(cd avf-vault-sync && sh install.sh)
```

### Connect other devices when they cannot reach the guest

First try the guest address directly. On the tested S26+ Wi-Fi setup, Android could reach Debian but the laptop could not. The optional **Android gateway** listens on one private phone address and sends WebRTC datagrams to one private guest address. The Debian server still terminates the connection, checks permissions and stores encrypted changes. The gateway needs no vault keys. Only use it on your own LAN or hotspot.

1. On Debian run `hostname -I` to find the guest IPv4 address. Find the phone’s Wi-Fi IPv4 address in Android network details. When using its hotspot, use the phone’s hotspot gateway address shown by the connected client.
2. On Windows, extract `avf-android-gateway.zip` from the release or offline kit into a new folder. Connect the phone over USB, enable USB debugging and approve this PC. Open PowerShell in that folder. Replace the two placeholders with numeric addresses. Pass `-Adb 'C:\path\to\adb.exe'` if ADB is outside PATH.

```powershell
.\install-gateway.ps1 -PhoneIP PHONE_IPV4 -GuestIP GUEST_IPV4
```

3. Start the Debian server using the gateway address for the setup code and public contact. Substitute the actual phone and guest addresses. The gateway and server default to UDP 7777.

```sh
AVF_GATEWAY=PHONE_IPV4:7777 ~/.local/bin/avf-vault-sync start GUEST_IPV4 7777
```

The client still checks Debian’s original certificate and peer ID. USB is used to install the gateway. Sync traffic travels over Wi-Fi. The helper prints commands to check and stop the gateway. After a phone reboot, rerun the helper. If the network changes, check both addresses and start the gateway with the current ones.

### Start the server and connect your first device

If the server is already running with the gateway command above, leave it open and continue to the plugin. For a directly reachable guest, start it with the following command.

```sh
~/.local/bin/avf-vault-sync start
```

Keep this first terminal open. Install the plugin as described below, then paste the private `AVF-OWNER-1.` code into your first Obsidian client. If Debian has several IPv4 addresses, run `hostname -I` and start with `~/.local/bin/avf-vault-sync start GUEST_IPV4 7777`, replacing `GUEST_IPV4` with the reachable numeric address. The terminal prints the WebRTC address, certificate fingerprint, peer ID and server public key.

### Keep serving while the phone's Obsidian is closed

After first-owner setup, stop the foreground server with Ctrl+C. In the same Debian account, run the following to start the user service and enable it on future user-manager starts.

```sh
~/.local/bin/avf-vault-sync service enable
~/.local/bin/avf-vault-sync service status
```

For an explicit guest address, custom port or gateway, supply those values when enabling the service. For example, use `AVF_GUEST_IPV4=GUEST_IPV4 AVF_UDP_PORT=7777 AVF_GATEWAY=PHONE_IPV4:7777 ~/.local/bin/avf-vault-sync service enable` with your numeric addresses.

For a single session use `service start` and `service stop`. Use `service disable` to stop it and turn off automatic startup. On guests without a running systemd user manager, keep the foreground `start` command running. Phone Obsidian can stay closed in either mode. The guest must remain running and reachable while each client sends or receives. An edit queued on a closed client reaches the server when that client opens and reconnects. Android controls when the guest is suspended or stopped.

### Check for updates or install them automatically

Run each command separately. The updater verifies the downloaded kit and switches the installed program. The running server adopts it on its next restart. The server database, device approvals, keys and sync history remain in the same data directory. When installing a previously downloaded release offline, use the manual installation block in a **new** extraction directory under the same Debian user.

Upgrading from 0.1.0 or 0.1.1? Run the online installer or install the new offline kit once under the original Debian user. The launcher will then have the following update commands.

| Task | Debian command |
| --- | --- |
| Check the latest stable release | `~/.local/bin/avf-vault-sync check` |
| Install the latest stable release now | `~/.local/bin/avf-vault-sync update` |
| Enable automatic update checks and installation | `~/.local/bin/avf-vault-sync auto-update on` |
| Show automatic update status | `~/.local/bin/avf-vault-sync auto-update status` |
| Disable automatic updates | `~/.local/bin/avf-vault-sync auto-update off` |

Automatic updates are opt-in. They require a running Debian user systemd manager and internet access to GitHub. The offline kit and manual update commands remain available on guests without a user manager. Synchronizing notes uses your own server.

## Install the Obsidian plugin

The official **AVF Vault Sync** page is public. The directory completed its review of release 0.1.5. On December 3, 2026, a fresh Windows Obsidian 1.14.5 vault still returned no result in Community plugins. BRAT installed 0.1.5 from the repository below, and the plugin stayed active after restarting Obsidian. A manual ZIP is also available. [Obsidian Community listing](https://community.obsidian.md/plugins/avf-vault-sync)

Use **Obsidian 1.11.5 or later** and start with a new empty test vault on each device. To install the GitHub release from inside Obsidian, enable **BRAT** from Community plugins, open its settings, choose **Add beta plugin**, and enter `https://github.com/SwallowKOR/AVF-Vault-Sync`. Then enable **AVF Vault Sync**. BRAT needs internet for the download. The manual method below also works with files you copied before going offline. [BRAT documentation](https://github.com/TfTHacker/obsidian42-brat)

1. Inside the vault's configuration folder (normally `.obsidian/`), create `plugins/avf-vault-sync/`.
2. Extract `avf-vault-sync-plugin.zip` directly into that directory. With the default layout, the entry point is `.obsidian/plugins/avf-vault-sync/main.js`. The same directory must contain `manifest.json` and `LICENSES.txt`.
3. Reopen the vault. Under **Settings → Community plugins**, enable community plugins and then enable the installed **AVF Vault Sync** plugin. Open it from the ribbon or its settings tab. [Obsidian community plugin guide](https://obsidian.md/help/community-plugins)

The plugin uses the Obsidian Vault API to read and write files and apply renames and deletions. Each installation generates its own device keys in Obsidian's secret storage and keeps its encrypted change queue in local IndexedDB. Use the release ZIP to install another device so that it gets a separate identity. Sync requires network access to the server you configure.

## Register the owner and approve another device

Open AVF Vault Sync from the ribbon or plugin settings and select **English**. The web console has its own language selector.

**First device.** On the server's first interactive start, copy the private code beginning with `AVF-OWNER-1.`. Paste it into **Setup code or connection details** and select **Connect this device**. This enrolls the first owner and starts sync. The code is single-use and expires after ten minutes. The default remote vault ID is `personal`. For a new custom ID, start the server with `AVF_PAIR_VAULT=your-vault ~/.local/bin/avf-vault-sync start`.

**Other devices.** On the owner device, use **Copy connection details**. Paste those public details into the same setup field on the new device and select **Connect this device**. Give its **device card** to the owner for approval in the plugin. On the new device select **Check approval and start sync**. Each device keeps its own identity. The private first-owner code is for the owner alone.

**Everyday use.** Edit a note in an included folder while Obsidian is open. **Device management** shows pending changes, recent status and settings. Set a schedule or select **Sync now** on this device. Newly enrolled vaults record their existing files as a baseline. Existing files are not automatically bulk uploaded; editing a tracked file or creating a new note initiates a change. Remote deletes go to the receiving vault's trash. Start with copies if you are evaluating the plugin with existing notes.

### Manual enrollment for an existing server

On the device that will own the remote vault, copy **My device public key**. Choose a remote **vault ID** of 1–128 ASCII letters, digits, underscores or hyphens. Run these commands in a second Debian terminal under the server's account. If you have one terminal, stop the server, run the registration command, then start it again.

```sh
printf 'Remote vault ID: '; read -r vault_id
printf 'Owner device public key: '; read -r owner_public
~/.local/bin/avf-vault-sync owner "$vault_id" "$owner_public"
```

In the owner's **Server connection** section, enter the following four values. Select **Save connection**, then **Check approval and start sync**.

| Field | Value |
| --- | --- |
| Connection address | Complete address following `webrtc=` in the server terminal |
| Server public key | Value following `serverKey=` in the same terminal |
| Remote vault ID | ID registered with the `owner` command |
| Owner public key | Public key displayed on the owner device |

On the second device, save the same connection details. The owner can share them using **Show public connection details and QR**.

1. On the second device, show **My device card** to the owner. Compare both keys on that screen with the card the owner received. One key signs requests and the other receives the encrypted vault key.
2. On the owner device, paste the full card into **Verified device card** and select **Approve device**.
3. On the second device, select **Check approval and start sync**. It can now open the vault key encrypted for that device.
4. Create a new Markdown note on the owner device. Open it on the second device and add a line. Check that the line appears on the first device.

## Manage devices in a browser

On an enrolled device, select **Issue web console code** and **Copy code**. Open the release's `admin.html` in a browser and paste the code. Keep the issuing Obsidian window open. An owner session can manage the vault's devices. A member session can view and configure its own device.

The console shows device names and user labels, sync schedules, included and excluded folders, and pause settings. When the applied settings revision matches the requested revision, the device has applied the change. Pausing sync from the web console leaves the management connection available. To test a single device completely offline, select **Pause only this device** in that device's Obsidian plugin.

The server also serves the console at `http://127.0.0.1:7878/manage/` on the **guest's loopback interface**. Use that URL from a browser that can reach the guest's local listener. On a laptop connected to the hotspot, you can open the pre-copied `admin.html` instead. A code delegates the issuing device's management privileges for up to 30 minutes. Select **End web console session** when finished.

## Sync status and troubleshooting

Select the status above an open Markdown note. **Local baseline** marks a file that was present at enrollment and has never been sent. **Pending sync** means the device still has work to send. **Synced** means the plugin confirmed this note with the server. To check another device, look at that device’s most recent report. The status also distinguishes active transfer, an error, a paused device and a file excluded by its rules.

- Open **Sync diagnostics** to see recent activity, the last successful sync and a classified failure. **Retry now** uses the current policy. The last 50 events stay in memory while Obsidian is running. **Copy anonymous diagnostics** shares version, event categories, counts and times. The setting **Show sync status above notes** controls the header on this device.
- In the web console, **Diagnostics** summarizes the devices your session can manage. **Download anonymous summary** exports only the connection type and counts. Open **Devices** for a specific device’s last report.
- In Debian, run `~/.local/bin/avf-vault-sync doctor` to check local database permissions, SQLite integrity, recent server activity and listener ports. Run `~/.local/bin/avf-vault-sync logs` for recent activity or `~/.local/bin/avf-vault-sync logs --follow` to watch new summaries. The server keeps up to 24 hours of counters in 15-minute windows. No device identifiers, note content, paths or invitations are included in these summaries.

**Before using existing notes.** Make a separate backup of your vault. Use a fresh test vault for the first round trip. Allow pending changes to reach the server before closing a client that other devices depend on. Keep both copies when reviewing a conflict. Store the owner's current recovery key privately and separately from the server backup.

## Optional Docker in the AVF guest

Use this option only if your AVF guest can run Docker Engine and Compose v2. The direct Debian installer above is the tested path on the Galaxy S26+. For an AVF guest, download `avf-vault-sync-docker-linux-arm64.tar.gz` and `SHA256SUMS` into a new directory. The amd64 kit is provided for development and testing on a separate Linux machine. The kit builds offline from the included binary.

```sh
sha256sum --check --ignore-missing SHA256SUMS &&
tar -xzf avf-vault-sync-docker-linux-arm64.tar.gz &&
cd avf-vault-sync-docker
export AVF_BIND_IP=HOST_IPV4
sh docker-sync.sh pair
```

Replace `HOST_IPV4` with the host’s reachable numeric IPv4 address. Complete the first-owner pairing in Obsidian and press Ctrl+C in the terminal. Use these commands in the same directory.

| Task | Command |
| --- | --- |
| Start or resume in the background | `sh docker-sync.sh start` |
| Show container and sync health | `sh docker-sync.sh status` and `sh docker-sync.sh doctor` |
| See privacy-preserving activity | `sh docker-sync.sh logs` |
| Stop while retaining data | `sh docker-sync.sh stop` |
| Apply a new release | Extract its kit into a new directory, export the same bind address and run `sh docker-sync.sh update` |

Docker uses a non-root process, a read-only image, dropped capabilities and a dedicated named volume. The Linux host network carries WebRTC UDP. The management page binds to loopback. Keep the Compose project name across releases to reuse the same volume. Deleting the volume removes the stored database and server identity. [Docker host networking](https://docs.docker.com/engine/network/drivers/host/)

## Test the hotspot without internet access

1. Disconnect mobile data, upstream Wi-Fi and remote tunnels. Connect the client to the Galaxy hotspot. To test first-time approval, use a new test device or an empty test vault with a fresh device identity.
2. Start the server in the guest and check the advertised address. **UDP 7777** is the default WebRTC Direct sync port. **TCP 7878** serves the local HTTP interface. Test UDP reachability from the hotspot client separately, even if the phone can open the management page. The AOSP host forwarder binds TCP ports of 1024 and above on Android localhost. [AOSP AVF port forwarder](https://android.googlesource.com/platform/packages/modules/Virtualization/+/refs/heads/main/android/forwarder_host/src/forwarder_host.rs)
3. Approve the new device offline and edit a note in both directions. Restart the server and Obsidian and check that sync resumes with the existing approval. Test screen lock and resume separately on the phone.

If connection fails, check the guest's selected IPv4 address and UDP port, whether UDP traffic from the client reaches the guest, and the plugin's latest error. If only the address changes, compare the server public key, certificate fingerprint and Peer ID with the saved values before updating the connection address. Confirm a changed identity through an already trusted channel.

## Back up, recover and update

Create a consistent local backup while the server is running or stopped. The command prints the new private snapshot directory under your Debian home. You can supply another existing private parent directory. Keep backups on trusted storage. They contain the server’s signing and WebRTC keys. Keep the vault recovery key separately.

```sh
snapshot=$(~/.local/bin/avf-vault-sync backup) &&
(cd "$snapshot" && sha256sum --check SHA256SUMS)
```

For a restore rehearsal, copy the verified snapshot into a **new** data directory. Keep the original server stopped when running the restored instance with the same identity. These commands display the restored identity so you can compare it with the saved one before startup.

```sh
restore_root=$(mktemp -d "$HOME/avf-restore.XXXXXXXX") &&
mkdir -m 700 "$restore_root/avf-vault-sync" &&
cp -a "$snapshot/." "$restore_root/avf-vault-sync/" &&
XDG_DATA_HOME="$restore_root" ~/.local/bin/avf-vault-sync identity
```

On the owner device, select **Show recovery key**. Store the current vault recovery key separately from the server backup and record the owner's public key. Stop the server cleanly before backing up `server.sqlite`, any remaining SQLite sidecar files and the `server.sqlite.rtc/` directory under `${XDG_DATA_HOME:-$HOME/.local/share}/avf-vault-sync/`. Update the recovery-key backup after a device revocation and key rotation.

To recover to a new owner device, verify its public key directly. Under the account holding the restored database, run `~/.local/bin/avf-vault-sync recover-owner VAULT_ID OLD_DEVICE_PUBLIC_KEY NEW_DEVICE_PUBLIC_KEY` with the actual values. Enter the latest backup key in the new device's **Owner recovery key** field to open the history.

After updating, use Ctrl+C and `start` for the foreground server, or `service stop` followed by `service start` for the managed server. Keep the same Debian user and data directory.

## Verification and source builds

| Environment | Observed result |
| --- | --- |
| Galaxy S26+ hosting the server and running the Android client, with Windows on Wi-Fi | The phone opened Obsidian after a Windows edit and received the saved note from its own AVF guest. An edit on the phone reached two independent Windows vaults on one PC. While only the phone plugin was paused, the Windows vaults continued syncing. On resume the phone received their latest edit. SHA-256 hashes matched at each step. Android connected directly to Debian over WebRTC Direct. Windows reached the same Debian server through the phone’s UDP gateway. |
| Galaxy S26+, Android plugin upgrade from 0.1.2 to 0.1.5 | The existing device remained approved, opened the same vault key and retained its note. A new phone note reached both Windows vaults, and their reply reached the phone. In a separate check, Windows exchanged a note and a reply while Obsidian was off screen on the phone. The Android process stayed alive. When the test vault reopened, its file hash matched the latest Windows edit. |
| Windows Obsidian 1.14.5 and Debian | Two independent vaults exchanged notes, renames, deletions, attachments and Canvas files over WebRTC Direct. Initial approval, offline conflicts, key rotation and restart recovery passed. The arm64 build also ran under Debian AArch64 emulation. |
| Galaxy S26+, AVF guest | Installed the 0.1.1 release as a regular user in Debian 13 arm64. With Terminal in front and Obsidian in the background, the guest’s management page returned HTTP 200 and its WebRTC Direct UDP listener opened. |
| Galaxy S26+, AVF upgrade to 0.1.2 | Kept the same database, signing key, certificate and peer ID. Two previously approved clients reconnected and decrypted the pre-upgrade note with the original content hash. |
| Galaxy S26+, AVF upgrade to 0.1.4 | Two previously approved Windows clients reconnected and read the original note. Server diagnostics passed. An online backup was verified and restored to a new directory with the original server identity, device approvals and encrypted history. The gateway also returned a pinned server response while another Android app was in front. |
| Galaxy S26+, Android 17, limited client verification | Galaxy Obsidian and Windows Obsidian exchanged a new note and an edit over Wi-Fi. Pausing only the phone held an edit until reconnect. The server for this round trip ran in an Android host test directory using signed HTTP and encrypted vault data. |
| Windows clients on Wi-Fi → S26+ AVF | Two separately approved Windows Obsidian vaults exchanged a note and an edit, with matching content hashes. The Android gateway forwarded UDP to Debian using its original certificate and peer ID. The phone's Obsidian was not enrolled in this vault. |
| Clients opened at different times | With a Debian server on Windows/WSL, only B was open while uploading a new note and an edit. After B exited, only A opened and received both. Existing local notes in both vaults were preserved. |

During a later Wi-Fi check, a Windows edit stayed queued and the guest stopped answering. After USB debugging reconnected, the previous test server process was no longer serving and the Android gateway was stopped. Restarting both with the existing database and keys restored the pinned connection. The pending note reached the second Windows vault and the phone with the same SHA-256 hash. The cause of the interruption is unknown.

The WAN-off hotspot path into AVF, Android background stability, screen-lock recovery and prolonged battery operation remain unverified. iOS, macOS and Linux Obsidian clients also await physical testing.

To rebuild the release from source, start at the repository root on a development machine with Go, Node.js, npm and Git.

```sh
cd plugin && npm ci --ignore-scripts && cd .. && node packaging/build-release.mjs
```
