# AVF Vault Sync

[English](./README.md) · 한국어

Galaxy S26+의 AVF에서 Debian 서버를 실행하고, 같은 로컬 네트워크에 연결한 기기의 Obsidian Vault 사이에서 노트·Canvas·첨부 파일을 동기화합니다. 파일 이름과 내용은 각 기기에서 암호화합니다. 프로그램을 미리 설치하면 최초 기기 승인과 이후 동기화에 인터넷 계정, 외부 DNS, 릴레이가 필요하지 않습니다.

**실제 Galaxy 핫스팟을 쓰려면 클라이언트에서 Debian 게스트의 UDP 포트까지 도달해야 합니다.** Windows Obsidian과 Debian 서버 사이의 동기화는 검증했습니다. S26+ 실기기의 핫스팟 경로와 화면 잠금 중 서버 가동은 현장에서 확인해야 합니다.

## 1. 설치 파일 준비

**Releases → 사용할 버전 → Assets**에서 `avf-vault-sync-debian-arm64.tar.gz`와 `SHA256SUMS`를 받습니다. 압축 파일 하나에 서버, 설치 스크립트, Obsidian 플러그인 ZIP, 오프라인 웹 관리 화면 `admin.html`이 들어 있습니다. 클라이언트에는 같은 릴리스의 `avf-vault-sync-plugin.zip`을 따로 받아도 됩니다. 독립 웹 관리 파일 `admin.html`을 별도로 받거나 배포할 때는 함께 제공하는 라이선스 고지 파일 `JS-NOTICES.txt`도 보관하세요.

**Code → Download ZIP**으로 전체 저장소를 받았으면 ZIP을 풀고 그 안의 `downloads/` 폴더를 엽니다. 여기에 있는 `avf-vault-sync-debian-arm64.tar.gz`와 `SHA256SUMS`로 아래와 같이 설치할 수 있습니다.

이 안내는 Galaxy에서 AVF 기반 Debian 터미널이 이미 열리는 환경을 대상으로 합니다. 인터넷을 끄기 전에 게스트와 각 기기의 Obsidian 설치를 마치세요. 서버 압축 파일은 **게스트 터미널에서 읽을 수 있는 빈 폴더**로 복사합니다. 릴리스의 `SHA256SUMS`도 받았다면 그 폴더에서 `sha256sum --check --ignore-missing SHA256SUMS`를 실행하고, 받은 압축 파일 이름 옆에 `OK`가 표시되는지 확인하세요.

## 2. Debian arm64에 서버 설치

다음 명령은 Galaxy의 **Debian 게스트 터미널**에서 실행합니다. `uname -m`이 `aarch64`이고 `dpkg --print-architecture`가 `arm64`인지 먼저 확인하세요. 설치에는 일반 사용자 권한을 사용합니다.

```sh
tar -xzf avf-vault-sync-debian-arm64.tar.gz && cd avf-vault-sync && sh install.sh
```

이미 압축을 풀고 이 안내를 읽고 있다면 `install.sh`가 있는 폴더에서 `sh install.sh`만 실행합니다.

이후 같은 Debian 사용자로 다음 명령을 실행합니다.

```sh
~/.local/bin/avf-vault-sync start
```

서버가 실행되는 동안 터미널을 열어 두세요. 기본 동기화 포트는 **UDP 7777**입니다. 게스트에 주소가 여러 개라면 `hostname -I`로 확인한 뒤 `~/.local/bin/avf-vault-sync start 게스트_IPv4 7777`에서 `게스트_IPv4`를 실제 숫자 주소로 바꿔 실행합니다.

콘솔에 표시되는 `webrtc=` 뒤의 **전체 주소**와 `serverKey=` 뒤의 **서버 공개 키**를 보관합니다. 전체 주소에는 인증서 지문과 Peer ID가 들어 있습니다. `Ctrl+C`로 서버를 정상 종료할 수 있고, 같은 명령으로 다시 열면 기기 승인과 기록이 유지됩니다.

## 3. Obsidian 플러그인 설치

각 클라이언트에 Obsidian **1.11.5 이상**을 준비하고 처음에는 빈 테스트 Vault로 시작하세요. 다음 작업을 기기마다 따로 진행합니다.

1. 해당 Vault의 설정 폴더 안에 `plugins/avf-vault-sync/`를 만듭니다. 기본 설정 폴더는 `.obsidian/`입니다.
2. `avf-vault-sync-plugin.zip`을 이 폴더 안에 풉니다. 최종 위치가 `.obsidian/plugins/avf-vault-sync/main.js`인지 확인하세요. 같은 위치에 `manifest.json`과 `LICENSES.txt`도 있어야 합니다.
3. Obsidian에서 Vault를 다시 열고 **설정 → 커뮤니티 플러그인**에서 설치된 **AVF Vault Sync**를 활성화합니다. 리본 또는 플러그인 설정에서 관리 화면을 엽니다. [Obsidian 커뮤니티 플러그인 안내](https://obsidian.md/help/community-plugins)

플러그인은 Obsidian Vault API로 노트와 첨부를 읽고 쓰며, 승인된 삭제와 이름 변경도 반영합니다. 설치마다 만든 기기 키는 Obsidian 비밀 저장소에, 암호화한 변경 대기열은 기기 로컬 IndexedDB에 보관합니다. 다른 기기에는 배포 ZIP만 복사하세요. 동기화에는 입력한 서버로의 네트워크 접근이 필요합니다.

## 4. 첫 소유자와 두 번째 기기 승인

**소유자 기기**에서 플러그인 화면의 **내 기기 공개 키**를 복사합니다. 서버에서 사용할 **원격 Vault ID**도 하나 정합니다. 영문자·숫자·밑줄·하이픈으로 1~128자까지 사용할 수 있습니다.

Debian의 두 번째 터미널에서 아래 명령을 실행합니다. 터미널을 하나만 쓸 수 있으면 서버를 정상 종료하고 등록한 뒤 다시 시작하세요.

```sh
printf '원격 Vault ID: '; read -r vault_id
printf '소유자 기기의 공개 키: '; read -r owner_public
~/.local/bin/avf-vault-sync owner "$vault_id" "$owner_public"
```

소유자 기기의 **서버 연결**에 다음 네 값을 입력하고 **접속 정보 저장 → 승인 확인 및 동기화 시작**을 누릅니다.

| 입력란 | 입력할 값 |
| --- | --- |
| 접속 주소 | 서버 콘솔의 `webrtc=` 뒤 전체 주소 |
| 서버 공개 키 | 같은 콘솔의 `serverKey=` 뒤 값 |
| 원격 Vault ID | 방금 등록한 ID |
| 소유자 공개 키 | 소유자 기기의 **내 기기 공개 키** |

**두 번째 기기**에는 같은 접속 정보를 넣습니다. 소유자 화면의 **공개 접속 정보와 QR 보기**로 전달할 수도 있습니다. 이후 다음 순서로 승인하세요.

1. 두 번째 기기의 **내 기기 카드**를 소유자에게 보여 줍니다. 소유자는 카드 안의 서명 공개 키와 수신 공개 키를 해당 기기 화면에서 대조합니다.
2. 소유자 화면의 **확인한 기기 카드**에 카드 전체를 붙여 넣고 **기기 승인**을 누릅니다.
3. 두 번째 기기에서 **승인 확인 및 동기화 시작**을 누릅니다. 승인된 기기는 소유자가 이 기기용으로 암호화한 Vault 키를 받아 노트를 열 수 있습니다.
4. 소유자 기기에서 새 Markdown 노트를 쓰고, 두 번째 기기에서 열어 한 줄을 추가합니다. 처음 기기에 그 줄이 나타나면 양방향 동기화가 확인된 것입니다.

## 웹에서 상태와 기기 설정 보기

가입한 기기의 리본에서 **웹 관리 연결 코드 발급 → 코드 복사**를 누릅니다. 브라우저에서 릴리스에 포함된 `admin.html`을 열고 코드를 붙여 넣으세요. 코드를 발급한 Obsidian을 열어 둡니다. 소유자는 Vault의 기기를 관리할 수 있고, 일반 기기는 자신의 상태와 설정을 볼 수 있습니다.

웹 화면에서 기기별 이름·사용자 표시, 동기화 주기, 포함·제외 폴더, 일시 중지를 설정합니다. 요청한 버전과 해당 기기가 적용한 버전이 같아지면 새 설정이 반영된 것입니다. 웹에서 일시 중지한 기기는 관리 설정을 계속 받습니다. 현장에서 한 기기를 완전히 오프라인으로 시험할 때는 그 기기의 Obsidian에서 **이 기기만 일시 중지**를 사용하세요.

기본 서버는 관리 페이지를 `http://127.0.0.1:7878/manage/`에서도 제공합니다. 이 주소는 **Debian 게스트의 루프백**이므로 사용 중인 브라우저에서 그곳까지 연결되는 경우에만 열립니다. 핫스팟에 연결된 노트북에서는 미리 복사한 `admin.html`을 사용할 수 있습니다. 연결 코드는 발급 기기의 관리 권한을 최대 30분간 위임합니다. 사용을 마치면 **웹 관리 세션 종료**를 누르세요.

## 인터넷 없는 핫스팟에서 확인하기

1. 모바일 데이터, 외부 Wi-Fi와 원격 터널을 끄고 Galaxy 핫스팟에 클라이언트를 연결합니다. 처음 승인을 시험할 때는 아직 가입하지 않은 테스트 기기 또는 빈 테스트 Vault를 사용하세요.
2. 게스트에서 서버를 시작하고 주소를 확인합니다. **UDP 7777**은 WebRTC Direct 동기화에, **TCP 7878**은 기본 로컬 HTTP 리스너에 사용됩니다. 같은 폰에서 관리 페이지가 열려도 노트북의 UDP 경로는 별도로 시험해야 합니다. AOSP 기본 포워더는 Android의 localhost에 1024 이상 TCP 포트를 엽니다. [AOSP AVF 포트 포워더 구현](https://android.googlesource.com/platform/packages/modules/Virtualization/+/refs/heads/main/android/forwarder_host/src/forwarder_host.rs)
3. 위 절차로 새 기기를 승인하고 노트를 왕복 편집합니다. 이후 서버와 Obsidian을 다시 열어 재승인 없이 계속 편집되는지, 화면 잠금과 복귀 후에도 동작하는지 각각 확인하세요.

연결이 안 되면 게스트가 선택한 IPv4·UDP 포트, 핫스팟 클라이언트의 UDP가 게스트에 실제 도착하는지, 플러그인의 최근 오류를 차례로 확인합니다. 주소만 바뀌면 같은 서버 공개 키·인증서 지문·Peer ID를 대조한 뒤 접속 주소를 갱신합니다. 신원 자체가 바뀌면 이미 신뢰하는 경로로 새 값을 확인하세요.

## 백업과 검증 범위

소유자 화면에서 **복구 키 표시**로 최신 Vault 복구 키를 별도 보관하고 소유자 공개 키도 기록해 두세요. 서버를 정상 종료한 뒤 `${XDG_DATA_HOME:-$HOME/.local/share}/avf-vault-sync/`의 `server.sqlite`, 남아 있는 SQLite 부속 파일, `server.sqlite.rtc/`를 함께 백업합니다. 기기 회수와 키 교체 후에는 복구 키 백업도 갱신합니다.

새 소유자 기기로 복원할 때는 해당 기기의 공개 키를 직접 확인한 후, 백업을 복원한 서버 사용자로 `~/.local/bin/avf-vault-sync recover-owner VAULT_ID OLD_DEVICE_PUBLIC_KEY NEW_DEVICE_PUBLIC_KEY`를 실제 값으로 실행합니다. 새 기기의 **소유자 복구 키** 입력란에 최신 복구 키를 넣어 이력을 엽니다. 서버 업데이트 시에는 새 릴리스를 별도 폴더에 풀어 같은 사용자로 `sh install.sh`를 실행하고 서버를 다시 시작하세요.

Windows Obsidian 1.14.5의 독립 Vault 두 개와 Debian 서버에서 WebRTC Direct 최초 승인, 노트 생성·수정·이름 변경·삭제, 첨부·Canvas 왕복, 오프라인 충돌, 키 교체와 재시작 복구를 확인했습니다. Linux arm64 서버 바이너리는 Debian의 AArch64 사용자 모드 에뮬레이션에서도 같은 경로로 시험했습니다. S26+ AVF 핫스팟 실기기, Android·iOS·macOS·Linux용 Obsidian의 실기기 호환성은 아직 확인되지 않았습니다.

소스에서 배포 파일을 다시 만들 때는 Go, Node.js, npm, Git이 준비된 개발 PC에서 저장소 루트에서 다음 명령을 실행합니다.

```sh
cd plugin && npm ci --ignore-scripts && cd .. && node packaging/build-release.mjs
```
