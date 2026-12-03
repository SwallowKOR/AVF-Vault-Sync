# 로컬 서버로 Obsidian 동기화하기

[English](./README.md) · 한국어

**이 프로젝트는 Google의 Android Virtualization Framework(AVF)를 사용합니다. 서버는 Android 휴대폰의 AVF 안에서 실행되는 Debian arm64 게스트에서만 운영하는 것을 전제로 설계했습니다.** 기준 기기는 Galaxy S26+입니다. 태블릿과 컴퓨터에는 Obsidian 플러그인을 설치해 이 서버에 연결합니다. 휴대폰의 Obsidian을 닫아도 AVF 게스트가 실행 중이고 네트워크로 연결되면 다른 기기끼리 동기화할 수 있습니다. [Android 공식 AVF 문서](https://source.android.com/docs/core/virtualization/usecases)

노트북에서 쓴 노트를 휴대폰에서 열고 이어서 편집하세요. Obsidian 플러그인 **AVF Vault Sync**가 기기들을 직접 운영하는 로컬 서버에 연결합니다. 파일 경로와 내용은 기기에서 암호화합니다. 미리 설치하면 인터넷 없이 기기를 처음 승인하고 동기화할 수 있습니다.

**Galaxy S26+ 한 대에서 제한적으로 검증했습니다.** Wi-Fi에서 휴대폰과 Windows의 두 Vault가 폰의 AVF 서버를 통해 편집을 주고받았고, 폰은 동기화를 재개한 뒤 최신 편집을 받았습니다. 장시간 백그라운드 가동, 화면 잠금 후 복구, 인터넷을 끈 핫스팟은 아직 검증하지 않았습니다. [검증 결과](#검증-결과와-소스-빌드)

1. 서버를 실행하고 첫 기기의 플러그인에 서버가 표시한 소유자 설정 코드를 붙여 넣습니다.
2. 소유자 기기의 공개 접속 정보를 두 번째 기기에 전달하고, 두 번째 기기의 카드를 Obsidian 안에서 승인합니다.
3. 태블릿에서 노트를 쓰고 전송을 마치면 앱을 닫아도 됩니다. 나중에 컴퓨터나 휴대폰에서 Obsidian을 열면 각 기기가 서버에서 변경분을 이어받습니다.

동기화 주기, 파일 종류, 충돌, 복구와 제한은 [전체 기능·설정 설명](./FEATURES.ko.md)에서 확인할 수 있습니다.

## Galaxy에 서버 먼저 설치하기

Galaxy에서 **터미널** 앱을 열고 Debian 셸이 뜰 때까지 기다리세요. 지원되는 Android에서는 개발자 옵션의 **Linux 개발 환경**을 켜고, 처음에 이미지 다운로드가 나오면 완료합니다. Android Virtualization Framework(AVF)는 휴대폰의 Obsidian 앱과 독립적으로 Debian을 실행합니다. 아래 명령은 **Debian 안에서 일반 사용자로** 실행하세요. [Android Linux 개발 환경](https://source.android.com/docs/core/virtualization/usecases)

### GitHub에서 자동 설치

인터넷이 연결된 상태에서 아래 명령을 한 번에 붙여 넣으세요. 새 임시 파일로 설치 스크립트를 받은 뒤 홈 디렉터리에 최신 안정 arm64 서버를 설치합니다.

```sh
installer=$(mktemp) &&
curl -fsSL https://github.com/SwallowKOR/AVF-Vault-Sync/releases/latest/download/install.sh -o "$installer" &&
sh "$installer"
```

Debian에 `curl`이 없으면 기본 APT 다운로드 도구를 쓸 수 있습니다.

```sh
installer=$(mktemp -d)/install.sh &&
/usr/lib/apt/apt-helper download-file https://github.com/SwallowKOR/AVF-Vault-Sync/releases/latest/download/install.sh "$installer" &&
sh "$installer"
```

### 수동·오프라인 설치

같은 릴리스에서 `avf-vault-sync-debian-arm64.tar.gz`와 `SHA256SUMS`를 받으세요. Debian에서 접근할 수 있는 새 폴더에 두 파일을 함께 복사하고 그 폴더에서 아래 명령을 실행합니다. GitHub의 **Code → Download ZIP**에도 같은 설치 묶음과 체크섬이 `downloads/`에 들어 있습니다. [릴리스 다운로드](https://github.com/SwallowKOR/AVF-Vault-Sync/releases/latest)

```sh
sha256sum --check --ignore-missing SHA256SUMS &&
tar -xzf avf-vault-sync-debian-arm64.tar.gz &&
(cd avf-vault-sync && sh install.sh)
```

### 다른 기기가 게스트에 직접 닿지 않을 때

먼저 게스트 주소로 연결을 확인하세요. 시험한 S26+ Wi-Fi에서는 Android에서 Debian에 닿았지만 노트북에서 게스트 주소에 직접 닿지 않았습니다. 이 경우 선택형 **Android 게이트웨이**가 휴대폰의 사설 주소 하나에서 받은 WebRTC 패킷을 Debian 게스트의 지정 주소 하나에 전달합니다. Debian이 연결을 인증하고 권한을 검사하고 암호화된 변경을 저장합니다. 게이트웨이에는 Vault 키가 필요하지 않습니다. 개인 LAN·핫스팟에서 사용하세요.

1. Debian에서 `hostname -I`로 게스트 IPv4 주소를 확인합니다. Android 네트워크 상세 정보에서 휴대폰의 Wi-Fi IPv4 주소를 확인하세요. 핫스팟에서는 연결된 PC의 네트워크 정보에 표시된 기본 게이트웨이 주소를 사용합니다.
2. Windows에서 릴리스 또는 오프라인 키트의 `avf-android-gateway.zip`을 새 폴더에 풉니다. USB 디버깅을 켠 휴대폰을 연결하고 이 PC를 승인하세요. 압축을 푼 폴더에서 PowerShell을 열고 다음 두 주소를 실제 숫자로 바꿔 실행합니다. ADB가 PATH에 없으면 `-Adb 'C:\경로\adb.exe'`를 추가합니다.

```powershell
.\install-gateway.ps1 -PhoneIP 휴대폰_IPv4 -GuestIP 게스트_IPv4
```

3. 설정 코드와 공개 접속 정보에 게이트웨이 주소가 들어가도록 Debian에서 다음 명령으로 서버를 시작합니다. 두 주소는 실제 숫자로 바꾸세요. 게이트웨이와 서버의 기본 포트는 UDP 7777입니다.

```sh
AVF_GATEWAY=휴대폰_IPv4:7777 ~/.local/bin/avf-vault-sync start 게스트_IPv4 7777
```

클라이언트는 Debian 서버의 원래 인증서와 Peer ID를 확인합니다. USB는 게이트웨이를 설치할 때 사용하고 동기화 패킷은 Wi-Fi로 이동합니다. 설치 도구가 상태 확인과 종료 명령을 출력합니다. 휴대폰을 재부팅하면 설치 도구를 다시 실행하세요. 네트워크를 바꾸면 두 주소를 확인하고 현재 주소로 게이트웨이를 시작합니다.

### 서버를 실행하고 첫 기기 연결하기

위에서 게이트웨이 주소로 서버를 이미 시작했다면 그대로 두고 플러그인 설치로 넘어가세요. 게스트에 직접 연결할 수 있을 때는 아래 명령으로 실행합니다.

```sh
~/.local/bin/avf-vault-sync start
```

첫 등록이 끝날 때까지 터미널을 열어 두세요. 아래 안내로 첫 기기의 Obsidian에 플러그인을 설치하고, 터미널이 표시하는 `AVF-OWNER-1.` 비공개 코드를 플러그인에 붙여 넣습니다. 게스트 IPv4 주소가 여럿이면 `hostname -I`로 확인하고 `~/.local/bin/avf-vault-sync start 게스트_IPv4 7777`에서 주소를 실제 숫자 주소로 바꿔 실행하세요. 터미널에 WebRTC 주소와 인증서 지문, Peer ID, 서버 공개 키가 표시됩니다.

### 휴대폰의 Obsidian을 닫고 서버 운영하기

첫 소유자를 등록한 뒤 터미널에서 Ctrl+C로 서버를 종료하고 같은 Debian 계정에서 아래 명령을 실행하세요. 사용자 서비스가 바로 시작되며, 이후 Debian 사용자 서비스 관리자가 시작될 때 함께 실행됩니다.

```sh
~/.local/bin/avf-vault-sync service enable
~/.local/bin/avf-vault-sync service status
```

게스트 주소나 포트를 직접 지정했거나 게이트웨이를 사용했다면 서비스에도 같은 값을 전달하세요. 예를 들어 `AVF_GUEST_IPV4=게스트_IPv4 AVF_UDP_PORT=7777 AVF_GATEWAY=휴대폰_IPv4:7777 ~/.local/bin/avf-vault-sync service enable`에서 각 주소를 실제 숫자로 바꿉니다.

이번 세션에서만 실행하려면 `service start`와 `service stop`을 사용하세요. `service disable`은 서비스를 멈추고 자동 시작을 해제합니다. Debian 사용자 systemd가 실행되지 않는 환경에서는 터미널의 `start` 명령을 계속 실행해 두세요. 두 방식 모두 휴대폰의 Obsidian은 닫아도 됩니다. 각 기기가 편집을 보내거나 받을 때 게스트가 실행 중이고 네트워크로 연결되어 있어야 합니다. 전송 전에 앱을 닫았다면 그 기기에서 다시 앱을 열어야 서버에 전달됩니다. 게스트 일시 정지·종료는 Android가 제어합니다.

### 수동 업데이트와 자동 업데이트

원하는 행의 명령 하나를 실행하세요. 업데이트는 내려받은 배포본을 검증한 뒤 프로그램을 교체합니다. 실행 중인 서버에는 다음 재시작 때 적용되며, 서버 DB·기기 승인·키·이력은 같은 데이터 경로에 유지됩니다. 인터넷 없이 새 버전을 적용하려면 새 릴리스를 **새 폴더**에 복사하고 같은 Debian 사용자로 위 수동 설치 명령을 실행하세요.

| 작업 | Debian 명령 |
| --- | --- |
| 최신 안정 버전 확인 | `~/.local/bin/avf-vault-sync check` |
| 지금 최신 안정 버전 설치 | `~/.local/bin/avf-vault-sync update` |
| 자동 확인과 설치 켜기 | `~/.local/bin/avf-vault-sync auto-update on` |
| 자동 업데이트 상태 보기 | `~/.local/bin/avf-vault-sync auto-update status` |
| 자동 업데이트 끄기 | `~/.local/bin/avf-vault-sync auto-update off` |

0.1.0·0.1.1 사용자는 기존 Debian 계정에서 온라인 설치 명령이나 새 오프라인 키트 설치를 한 번 실행하세요. 그 뒤부터 위 업데이트 명령을 쓸 수 있습니다.

자동 업데이트는 선택 사항입니다. Debian 사용자 systemd가 실행 중이고 GitHub에 접속할 수 있어야 합니다. 사용자 systemd가 없는 게스트에서는 수동 업데이트 또는 오프라인 설치 묶음을 사용할 수 있습니다. 노트 동기화는 직접 운영하는 서버로 연결합니다.

## Obsidian 플러그인 설치

**AVF Vault Sync**의 공식 커뮤니티 페이지가 공개됐고, 0.1.5의 공식 자동검사가 완료됐습니다. 2026년 12월 3일 새 Windows Obsidian 1.14.5 Vault의 커뮤니티 플러그인 검색에는 아직 결과가 없었습니다. 아래 저장소 주소로 BRAT에서 0.1.5를 설치했고, Obsidian을 재시작한 뒤에도 플러그인이 작동했습니다. 수동 설치용 ZIP도 제공합니다. [Obsidian 공식 커뮤니티 항목](https://community.obsidian.md/plugins/avf-vault-sync)

Obsidian 안에서 GitHub 배포본을 설치하려면 커뮤니티 플러그인에서 **BRAT**를 설치·활성화하고 BRAT 설정에서 **Add beta plugin**을 선택해 `https://github.com/SwallowKOR/AVF-Vault-Sync`를 입력하세요. 설치된 **AVF Vault Sync**를 활성화합니다. 내려받을 때는 인터넷 연결이 필요하며, 미리 복사한 파일로 설치하려면 아래 절차를 사용합니다. [BRAT 안내](https://github.com/TfTHacker/obsidian42-brat)

각 클라이언트에 Obsidian **1.11.5 이상**을 준비하고 처음에는 빈 테스트 Vault로 시작하세요. 다음 작업을 기기마다 따로 진행합니다.

1. 해당 Vault의 설정 폴더 안에 `plugins/avf-vault-sync/`를 만듭니다. 기본 설정 폴더는 `.obsidian/`입니다.
2. `avf-vault-sync-plugin.zip`을 이 폴더 안에 풉니다. 최종 위치가 `.obsidian/plugins/avf-vault-sync/main.js`인지 확인하세요. 같은 위치에 `manifest.json`과 `LICENSES.txt`도 있어야 합니다.
3. Obsidian에서 Vault를 다시 열고 **설정 → 커뮤니티 플러그인**에서 설치된 **AVF Vault Sync**를 활성화합니다. 리본 또는 플러그인 설정에서 관리 화면을 엽니다. [Obsidian 커뮤니티 플러그인 안내](https://obsidian.md/help/community-plugins)

플러그인은 Obsidian Vault API로 노트와 첨부를 읽고 쓰며, 승인된 삭제와 이름 변경도 반영합니다. 설치마다 만든 기기 키는 Obsidian 비밀 저장소에, 암호화한 변경 대기열은 기기 로컬 IndexedDB에 보관합니다. 다른 기기에는 배포 ZIP만 복사하세요. 동기화에는 입력한 서버로의 네트워크 접근이 필요합니다.

## 첫 소유자와 두 번째 기기 승인

**첫 기기**에서는 서버 첫 실행 시 터미널에 표시되는 `AVF-OWNER-1.`로 시작하는 코드를 플러그인의 **설정 코드 또는 공개 접속 정보**에 붙여 넣고 **이 기기 연결**을 누릅니다. 소유자 가입과 동기화가 시작됩니다. 이 코드는 10분간 한 번 쓸 수 있습니다. 기본 원격 Vault ID는 `personal`이며 다른 새 ID를 원하면 `AVF_PAIR_VAULT=your-vault ~/.local/bin/avf-vault-sync start`로 시작하세요.

**추가 기기**에서는 소유자 화면의 **접속 정보 복사**로 얻은 공개 정보를 같은 입력란에 붙여 넣고 **이 기기 연결**을 누릅니다. **기기 카드 복사**로 두 번째 기기의 카드를 전달하고 소유자가 플러그인에서 승인하면 **승인 확인 및 동기화 시작**을 누릅니다. 소유자용 비공개 설정 코드는 첫 기기에만 입력하세요.

**평소에는** 앱을 열고 포함 폴더의 노트를 편집하면 됩니다. **기기 관리**에서 대기 변경·상태·설정을 보고 필요하면 **지금 동기화**를 누릅니다. 처음 연결할 때 기존 파일은 로컬 기준점으로 기록하며 일괄 업로드하지 않습니다. 새 노트를 쓰거나 기존 파일을 편집하면 변경이 발생합니다. 원격 삭제는 수신 Vault의 휴지통으로 보냅니다. 기존 자료로 처음 시험하려면 별도 복사본을 사용하세요. 플러그인의 **언어 → English**로 영어를 선택할 수 있고, 웹 관리 화면에도 별도 언어 선택이 있습니다.

### 기존 서버에서 수동으로 가입하기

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

## 노트 상단의 동기화 상태와 문제 확인

열린 Markdown 노트 위의 상태 표시를 누르세요. **기존 로컬 노트**는 가입할 때 이미 있었고 아직 서버로 보낸 적이 없는 파일입니다. **동기화 대기**는 이 기기에서 보낼 변경이 남았다는 뜻입니다. **동기화 완료**는 이 노트와 서버 사이에서 반영이 확인됐다는 뜻입니다. 다른 기기가 받았는지는 그 기기의 최근 보고에서 확인하세요. 전송 중·실패·일시 정지·제외도 구분해 표시합니다.

- **동기화 진단**에서 최근 성공, 실패 분류와 활동을 보고 **지금 다시 시도**를 누를 수 있습니다. 앱을 사용하는 동안 최근 50건을 메모리에 유지하며, **익명 진단 복사**는 버전·이벤트 분류·개수·시각을 복사합니다. **노트 상단에 동기화 상태 표시**는 기기별로 끌 수 있습니다.
- 웹 콘솔의 **진단**은 관리 권한이 있는 기기의 최근 보고를 요약합니다. **익명 진단 요약 다운로드**에는 연결 방식과 개수만 들어갑니다. 개별 기기의 최근 보고는 **기기 현황**에서 봅니다.
- Debian의 `~/.local/bin/avf-vault-sync doctor`는 DB 권한·SQLite 무결성·최근 서버 활동·리스닝 포트를 확인합니다. `~/.local/bin/avf-vault-sync logs`로 최근 활동을, `~/.local/bin/avf-vault-sync logs --follow`로 새 요약을 확인하세요. 서버는 최대 24시간을 15분 단위 개수로 집계합니다. 기기 식별자·노트 내용·경로·초대 코드는 이 요약에 들어가지 않습니다.

**기존 노트로 사용하기 전에** Vault를 별도 백업하고 빈 테스트 Vault에서 먼저 왕복을 확인하세요. 다른 기기에서 바로 받아야 할 변경이 있다면 보내는 기기의 전송이 끝난 뒤 앱을 닫으세요. 충돌을 정리할 때는 양쪽 내용을 모두 확인하세요. 소유자의 최신 복구 키는 서버 백업과 별도의 비공개 위치에 보관합니다.

## AVF 게스트 안에서 Docker로 실행하기

AVF 게스트에서 Docker Engine과 Compose v2를 실행할 수 있을 때 선택하는 방식입니다. Galaxy S26+ 실기기에서는 위의 Debian 직접 설치 방식으로 검증했습니다. AVF용 `avf-vault-sync-docker-linux-arm64.tar.gz`와 `SHA256SUMS`를 새 폴더에 받으세요. 별도의 amd64 키트는 다른 Linux 장비에서 개발·검증할 때 사용합니다. 키트 안의 바이너리로 인터넷 없이 빌드할 수 있습니다.

```sh
sha256sum --check --ignore-missing SHA256SUMS &&
tar -xzf avf-vault-sync-docker-linux-arm64.tar.gz &&
cd avf-vault-sync-docker
export AVF_BIND_IP=호스트_IPv4
sh docker-sync.sh pair
```

`호스트_IPv4`는 다른 기기에서 접속할 실제 숫자 주소로 바꾸세요. Obsidian에서 첫 소유자 가입을 마치면 터미널에서 Ctrl+C를 누르고 같은 폴더에서 아래 명령을 사용합니다.

| 작업 | 명령 |
| --- | --- |
| 백그라운드로 시작하거나 재개 | `sh docker-sync.sh start` |
| 컨테이너 상태와 동기화 진단 | `sh docker-sync.sh status`, `sh docker-sync.sh doctor` |
| 개인정보를 뺀 활동 요약 확인 | `sh docker-sync.sh logs` |
| 데이터 보존 후 중지 | `sh docker-sync.sh stop` |
| 새 릴리스 적용 | 새 키트를 새 폴더에 풀고 같은 접속 주소를 지정한 뒤 `sh docker-sync.sh update` |

컨테이너는 일반 사용자, 읽기 전용 이미지, Linux capability를 제거한 상태로 실행되며 이름 있는 전용 볼륨에 데이터를 보관합니다. Linux 호스트 네트워크로 WebRTC UDP를 쓰고 관리 페이지는 루프백에 엽니다. 업데이트할 때 Compose 프로젝트 이름을 유지해야 같은 볼륨을 사용합니다. 볼륨 자체를 삭제하면 DB와 서버 신원이 함께 지워집니다. [Docker 호스트 네트워크 설명](https://docs.docker.com/engine/network/drivers/host/)

## 인터넷 없는 핫스팟에서 확인하기

1. 모바일 데이터, 외부 Wi-Fi와 원격 터널을 끄고 Galaxy 핫스팟에 클라이언트를 연결합니다. 처음 승인을 시험할 때는 아직 가입하지 않은 테스트 기기 또는 빈 테스트 Vault를 사용하세요.
2. 게스트에서 서버를 시작하고 주소를 확인합니다. **UDP 7777**은 WebRTC Direct 동기화에, **TCP 7878**은 기본 로컬 HTTP 리스너에 사용됩니다. 같은 폰에서 관리 페이지가 열려도 노트북의 UDP 경로는 별도로 시험해야 합니다. AOSP 기본 포워더는 Android의 localhost에 1024 이상 TCP 포트를 엽니다. [AOSP AVF 포트 포워더 구현](https://android.googlesource.com/platform/packages/modules/Virtualization/+/refs/heads/main/android/forwarder_host/src/forwarder_host.rs)
3. 위 절차로 새 기기를 승인하고 노트를 왕복 편집합니다. 이후 서버와 Obsidian을 다시 열어 재승인 없이 계속 편집되는지, 화면 잠금과 복귀 후에도 동작하는지 각각 확인하세요.

연결이 안 되면 게스트가 선택한 IPv4·UDP 포트, 핫스팟 클라이언트의 UDP가 게스트에 실제 도착하는지, 플러그인의 최근 오류를 차례로 확인합니다. 주소만 바뀌면 같은 서버 공개 키·인증서 지문·Peer ID를 대조한 뒤 접속 주소를 갱신합니다. 신원 자체가 바뀌면 이미 신뢰하는 경로로 새 값을 확인하세요.

## 백업과 검증 범위

서버 실행 중이나 중지 후에 일관된 로컬 백업을 만들 수 있습니다. 명령이 Debian 홈 아래에 새로 만든 비공개 백업 폴더를 출력합니다. 선택적으로 이미 존재하는 비공개 상위 폴더를 지정할 수 있습니다. 백업에는 서버 서명 키와 WebRTC 키가 들어 있으므로 신뢰하는 저장소에 보관하세요. Vault 복구 키는 별도 보관합니다.

```sh
snapshot=$(~/.local/bin/avf-vault-sync backup) &&
(cd "$snapshot" && sha256sum --check SHA256SUMS)
```

복구 연습은 검증된 백업을 **새 데이터 폴더**에 복사해 진행하세요. 다음 명령이 복원한 서버의 공개 신원을 표시합니다. 같은 신원으로 복원 서버를 시작할 때에는 기존 서버를 먼저 중지하세요.

```sh
restore_root=$(mktemp -d "$HOME/avf-restore.XXXXXXXX") &&
mkdir -m 700 "$restore_root/avf-vault-sync" &&
cp -a "$snapshot/." "$restore_root/avf-vault-sync/" &&
XDG_DATA_HOME="$restore_root" ~/.local/bin/avf-vault-sync identity
```

소유자 화면에서 **복구 키 표시**로 최신 Vault 복구 키를 별도 보관하고 소유자 공개 키도 기록해 두세요. 서버를 정상 종료한 뒤 `${XDG_DATA_HOME:-$HOME/.local/share}/avf-vault-sync/`의 `server.sqlite`, 남아 있는 SQLite 부속 파일, `server.sqlite.rtc/`를 함께 백업합니다. 기기 회수와 키 교체 후에는 복구 키 백업도 갱신합니다.

새 소유자 기기로 복원할 때는 해당 기기의 공개 키를 직접 확인한 후, 백업을 복원한 서버 사용자로 `~/.local/bin/avf-vault-sync recover-owner VAULT_ID OLD_DEVICE_PUBLIC_KEY NEW_DEVICE_PUBLIC_KEY`를 실제 값으로 실행합니다. 새 기기의 **소유자 복구 키** 입력란에 최신 복구 키를 넣어 이력을 엽니다. 서버 업데이트 시에는 새 릴리스를 별도 폴더에 풀어 같은 사용자로 `sh install.sh`를 실행하고 서버를 다시 시작하세요.

## 검증 결과와 소스 빌드

| 환경 | 확인한 결과 |
| --- | --- |
| Galaxy S26+ 한 대에서 AVF 서버와 Android Obsidian을 함께 실행하고 Windows를 Wi-Fi로 연결 | Windows에서 편집한 뒤 휴대폰에서 Obsidian을 열자 같은 폰의 AVF에 저장된 노트를 받았습니다. 폰에서 편집한 내용은 PC 한 대의 독립된 Windows Vault 두 곳에 도착했습니다. 폰 플러그인만 일시정지한 동안에도 Windows끼리 계속 동기화했고, 재개하자 폰도 최신 편집을 받았습니다. 매 단계에서 SHA-256 해시가 일치했습니다. Android는 WebRTC Direct로 Debian에 직접 연결했고, Windows는 폰의 UDP 게이트웨이를 거쳐 같은 서버에 연결했습니다. |
| Galaxy S26+의 Android 플러그인을 0.1.2에서 0.1.5로 업데이트 | 기존 기기 승인이 유지됐고 같은 Vault 키로 기존 노트를 열었습니다. 폰에서 새로 작성한 노트는 Windows Vault 두 곳에 도착했고, Windows의 답장도 폰에 반영됐습니다. 별도 시험에서는 폰의 Obsidian 화면을 나간 사이 Windows끼리 노트와 답장을 주고받았습니다. Android 프로세스는 살아 있었고, 폰에서 다시 Vault를 열었을 때 마지막 Windows 편집과 파일 해시가 같았습니다. |
| Windows Obsidian 1.14.5와 Debian | 두 독립 Vault에서 WebRTC Direct 최초 승인, 노트 생성·수정·이름 변경·삭제, 첨부·Canvas 왕복, 오프라인 충돌, 키 교체와 재시작 복구를 확인했습니다. arm64 서버도 Debian AArch64 에뮬레이션에서 실행했습니다. |
| Galaxy S26+ AVF 실기기 | Debian 13 arm64 게스트의 일반 사용자로 0.1.1을 설치했습니다. 터미널이 전면에 있고 Obsidian이 백그라운드일 때 게스트의 관리 페이지 HTTP 200 응답과 WebRTC Direct UDP 리스너 기동을 확인했습니다. |
| Galaxy S26+의 AVF에서 0.1.2로 업데이트 | 같은 DB·서명 키·인증서·Peer ID를 유지했습니다. 기존에 승인된 두 기기가 다시 연결해 업데이트 전 노트를 복호화했고 원본 내용 해시가 일치했습니다. |
| Galaxy S26+의 AVF에서 0.1.4로 업데이트 | 별도로 승인한 Windows Obsidian 테스트 Vault 두 개가 재연결해 기존 노트를 읽었고 서버 진단도 통과했습니다. 온라인 백업을 새 폴더에 복원해 원래 서버 신원·기기 승인·암호화 이력을 확인했습니다. 다른 Android 앱이 전면에 있는 동안에도 게이트웨이를 통해 원래 서버 신원으로 응답을 받았습니다. |
| Galaxy S26+, Android 17 클라이언트 제한 검증 | 같은 Wi-Fi에서 Galaxy Obsidian과 Windows Obsidian이 새 노트와 편집을 주고받았습니다. 휴대폰 쪽만 일시 정지한 동안에는 편집이 대기했고 재연결 후 반영됐습니다. 이 왕복 시험에서는 Android 호스트의 전용 경로에서 서버를 실행했고 서명된 HTTP로 Vault 암호문을 전송했습니다. |
| Windows 클라이언트 → Wi-Fi → S26+ AVF | 별도로 승인한 Windows Obsidian Vault 두 개가 노트와 편집을 주고받았고 양쪽 내용 해시가 일치했습니다. Android 게이트웨이가 원래 인증서와 Peer ID를 유지한 채 Debian에 UDP를 전달했습니다. 휴대폰 Obsidian은 이 Vault에 가입하지 않은 상태였습니다. |
| 서로 다른 시간에 연 클라이언트 | Windows의 WSL Debian 서버에서 B만 열어 생성·수정을 전송했고, B를 완전히 종료한 뒤 A만 열어 두 변경을 받았습니다. 각 Vault에 미리 있던 노트도 보존됐습니다. |

이후 Wi-Fi 시험 중 게스트가 응답하지 않아 Windows 편집 한 건이 대기열에 남았습니다. USB 디버깅을 다시 연결했을 때 기존 테스트 서버 프로세스는 요청을 처리하지 않았고 Android 게이트웨이도 중지돼 있었습니다. 원래 데이터베이스와 키로 두 프로세스를 다시 시작하자 기존에 승인한 서버 신원으로 연결됐습니다. 대기하던 노트는 두 번째 Windows Vault와 폰에 도착했고 SHA-256 해시도 일치했습니다. 중단 원인은 확인되지 않았습니다.

인터넷을 끈 핫스팟에서 AVF까지 연결하는 경로, Android 백그라운드 안정성, 화면 잠금 후 복구, 장시간 배터리 구동은 아직 검증하지 않았습니다. iOS·macOS·Linux용 Obsidian도 실기기 검증 전입니다.

소스에서 배포 파일을 다시 만들 때는 Go, Node.js, npm, Git이 준비된 개발 PC에서 저장소 루트에서 다음 명령을 실행합니다.

```sh
cd plugin && npm ci --ignore-scripts && cd .. && node packaging/build-release.mjs
```
