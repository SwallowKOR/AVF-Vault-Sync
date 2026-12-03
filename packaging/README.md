# AVF Vault Sync

English · [한국어](./README.ko.md)

Sync notes, Canvas files and attachments between Obsidian vaults on a local network. Each device encrypts file paths and contents before sending changes to a Debian server. Once the software is installed, devices can complete first-time approval and reconnect without an internet account, external DNS or a relay.

This guide targets an arm64 Debian guest running under the Android Virtualization Framework (AVF) on a Galaxy S26+. **A hotspot client must be able to reach the Debian guest over UDP.** Windows Obsidian clients have been tested with a Debian server. Hotspot routing and operation while the phone is locked still need testing on an actual S26+.

## 1. Get the offline kit

From **Releases → the version you want → Assets**, download `avf-vault-sync-debian-arm64.tar.gz` and `SHA256SUMS`. The archive contains the server, installer, Obsidian plugin ZIP and offline web console. A client device can also use the separate `avf-vault-sync-plugin.zip` asset. If you download or distribute the standalone web console, keep `admin.html` together with its accompanying `JS-NOTICES.txt`.

If you used **Code → Download ZIP**, extract the repository ZIP and open its `downloads/` directory. It contains the same server kit and a checksum file for that archive.

Before going offline, set up the Debian guest on the phone and install Obsidian on each client. Copy the archive and its checksum file into an empty directory accessible from the **Debian guest terminal**. In that directory, run the following command and check that the archive name is followed by `OK`.

```sh
sha256sum --check --ignore-missing SHA256SUMS
```

## 2. Install and start the Debian server

In the guest terminal, confirm that `uname -m` reports `aarch64` and `dpkg --print-architecture` reports `arm64`. Install the server under your regular Debian account.

```sh
tar -xzf avf-vault-sync-debian-arm64.tar.gz && cd avf-vault-sync && sh install.sh
```

If you are reading this guide inside the extracted kit, run `sh install.sh` from the directory containing the script. Then start the server under the same account.

```sh
~/.local/bin/avf-vault-sync start
```

Keep the terminal open. The default sync port is **UDP 7777**. If the guest has multiple addresses, run `hostname -I` to list them. Use `~/.local/bin/avf-vault-sync start GUEST_IPV4 7777`, replacing `GUEST_IPV4` with the guest's numeric IPv4 address on the network used by your clients.

Save the **complete address** following `webrtc=` and the **server public key** following `serverKey=` in the startup output. The address includes the certificate fingerprint and Peer ID. Press `Ctrl+C` to stop the server cleanly. Starting it again with the same account and data directory retains its identity, approved devices and history.

## 3. Install the Obsidian plugin

Use **Obsidian 1.11.5 or later** and start with an empty test vault on each device. Install the plugin separately in each vault.

1. Inside the vault's configuration folder (normally `.obsidian/`), create `plugins/avf-vault-sync/`.
2. Extract `avf-vault-sync-plugin.zip` directly into that directory. With the default layout, the entry point is `.obsidian/plugins/avf-vault-sync/main.js`. The same directory must contain `manifest.json` and `LICENSES.txt`.
3. Reopen the vault. Under **Settings → Community plugins**, enable community plugins and then enable the installed **AVF Vault Sync** plugin. Open it from the ribbon or its settings tab. [Obsidian community plugin guide](https://obsidian.md/help/community-plugins)

The plugin uses the Obsidian Vault API to read and write files and apply renames and deletions. Each installation generates its own device keys in Obsidian's secret storage and keeps its encrypted change queue in local IndexedDB. Use the release ZIP to install another device so that it gets a separate identity. Sync requires network access to the server you configure.

## 4. Register the owner and approve another device

The current plugin controls are in Korean. The instructions below give the visible labels alongside their English meanings.

On the device that will own the remote vault, copy **My device public key** (`내 기기 공개 키`). Choose a remote **vault ID** of 1–128 ASCII letters, digits, underscores or hyphens. Run these commands in a second Debian terminal under the server's account. If you have one terminal, stop the server, run the registration command, then start it again.

```sh
printf 'Remote vault ID: '; read -r vault_id
printf 'Owner device public key: '; read -r owner_public
~/.local/bin/avf-vault-sync owner "$vault_id" "$owner_public"
```

In the owner's **Server connection** (`서버 연결`) section, enter the following four values. Select **Save connection** (`접속 정보 저장`), then **Check approval and start sync** (`승인 확인 및 동기화 시작`).

| Field | Value |
| --- | --- |
| Connection address (`접속 주소`) | Complete address following `webrtc=` in the server terminal |
| Server public key (`서버 공개 키`) | Value following `serverKey=` in the same terminal |
| Remote vault ID (`원격 Vault ID`) | ID registered with the `owner` command |
| Owner public key (`소유자 공개 키`) | Public key displayed on the owner device |

On the second device, save the same connection details. The owner can share them using **Show public connection details and QR** (`공개 접속 정보와 QR 보기`).

1. On the second device, show **My device card** (`내 기기 카드`) to the owner. Compare both keys on that screen with the card the owner received. One key signs requests and the other receives the encrypted vault key.
2. On the owner device, paste the full card into **Verified device card** (`확인한 기기 카드`) and select **Approve device** (`기기 승인`).
3. On the second device, select **Check approval and start sync** (`승인 확인 및 동기화 시작`). It can now open the vault key encrypted for that device.
4. Create a new Markdown note on the owner device. Open it on the second device and add a line. Check that the line appears on the first device.

## Manage devices in a browser

On an enrolled device, select **Issue web console code** (`웹 관리 연결 코드 발급`) and **Copy code** (`코드 복사`). Open the release's `admin.html` in a browser and paste the code. Keep the issuing Obsidian window open. An owner session can manage the vault's devices. A member session can view and configure its own device.

The console shows device names and user labels, sync schedules, included and excluded folders, and pause settings. When the applied settings revision matches the requested revision, the device has applied the change. Pausing sync from the web console leaves the management connection available. To test a single device completely offline, select **Pause only this device** (`이 기기만 일시 중지`) in that device's Obsidian plugin.

The server also serves the console at `http://127.0.0.1:7878/manage/` on the **guest's loopback interface**. Use that URL from a browser that can reach the guest's local listener. On a laptop connected to the hotspot, you can open the pre-copied `admin.html` instead. A code delegates the issuing device's management privileges for up to 30 minutes. Select **End web console session** (`웹 관리 세션 종료`) when finished.

## Test the hotspot without internet access

1. Disconnect mobile data, upstream Wi-Fi and remote tunnels. Connect the client to the Galaxy hotspot. To test first-time approval, use a new test device or an empty test vault with a fresh device identity.
2. Start the server in the guest and check the advertised address. **UDP 7777** is the default WebRTC Direct sync port. **TCP 7878** serves the local HTTP interface. Test UDP reachability from the hotspot client separately, even if the phone can open the management page. The AOSP host forwarder binds TCP ports of 1024 and above on Android localhost. [AOSP AVF port forwarder](https://android.googlesource.com/platform/packages/modules/Virtualization/+/refs/heads/main/android/forwarder_host/src/forwarder_host.rs)
3. Approve the new device offline and edit a note in both directions. Restart the server and Obsidian and check that sync resumes with the existing approval. Test screen lock and resume separately on the phone.

If connection fails, check the guest's selected IPv4 address and UDP port, whether UDP traffic from the client reaches the guest, and the plugin's latest error. If only the address changes, compare the server public key, certificate fingerprint and Peer ID with the saved values before updating the connection address. Confirm a changed identity through an already trusted channel.

## Back up, recover and update

On the owner device, select **Show recovery key** (`복구 키 표시`). Store the current vault recovery key separately from the server backup and record the owner's public key. Stop the server cleanly before backing up `server.sqlite`, any remaining SQLite sidecar files and the `server.sqlite.rtc/` directory under `${XDG_DATA_HOME:-$HOME/.local/share}/avf-vault-sync/`. Update the recovery-key backup after a device revocation and key rotation.

To recover to a new owner device, verify its public key directly. Under the account holding the restored database, run `~/.local/bin/avf-vault-sync recover-owner VAULT_ID OLD_DEVICE_PUBLIC_KEY NEW_DEVICE_PUBLIC_KEY` with the actual values. Enter the latest backup key in the new device's **Owner recovery key** (`소유자 복구 키`) field to open the history.

To update the server, extract the new release into a separate directory, run `sh install.sh` as the same Debian user, and restart the server.

## Verification and source builds

Two independent vaults in Windows Obsidian 1.14.5 were tested with a Debian server over WebRTC Direct. The tests covered initial approval, note creation, edits, renames, deletion, attachment and Canvas transfers, offline conflicts, key rotation and restart recovery. The Linux arm64 server binary passed the same workflow under AArch64 user-mode emulation on Debian. Physical S26+ AVF hotspot operation and the Android, iOS, macOS and Linux Obsidian clients still need device testing.

To rebuild the release from source, start at the repository root on a development machine with Go, Node.js, npm and Git.

```sh
cd plugin && npm ci --ignore-scripts && cd .. && node packaging/build-release.mjs
```
