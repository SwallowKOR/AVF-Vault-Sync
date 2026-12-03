#!/bin/sh
set -eu
umask 077

fail() { printf '%s\n' "$*" >&2; exit 1; }

case "$(uname -s):$(uname -m)" in
    Linux:aarch64|Linux:arm64) ;;
    *) fail "이 설치 파일은 Debian arm64 게스트에서 실행하세요. 현재 환경: $(uname -s) $(uname -m)" ;;
esac
case "${HOME:-}" in /*) ;; *) fail 'HOME에 사용자 홈의 절대 경로가 필요합니다.' ;; esac
[ "$#" -eq 0 ] || fail '사용법: sh install.sh'

package=$(dirname -- "$(readlink -f -- "$0")")
cd -- "$package"
for name in install.sh avf-vault-sync avfsync-linux-arm64 SHA256SUMS; do
    [ -f "$name" ] && [ ! -L "$name" ] || fail "압축을 푼 패키지에서 $name 파일을 찾을 수 없습니다."
done
# Verify that the manifest actually covers each program we will trust.
awk '
    {
        file=substr($0,67)
        sub(/^\.\//,"",file)
        if (file ~ /^\// || file ~ /(^|\/)\.\.(\/|$)/) exit 1
        count[file]++
    }
    END {
        if (count["install.sh"] != 1 || count["avf-vault-sync"] != 1 || count["avfsync-linux-arm64"] != 1) exit 1
    }
' SHA256SUMS || fail 'SHA256SUMS에 필수 실행 파일 항목이 없거나 경로가 올바르지 않습니다.'
sha256sum --check --strict --quiet SHA256SUMS || fail '패키지 체크섬이 일치하지 않습니다.'
magic=$(od -An -tx1 -N6 avfsync-linux-arm64 | tr -d ' \n')
machine=$(od -An -tx1 -j18 -N2 avfsync-linux-arm64 | tr -d ' \n')
[ "$magic:$machine" = '7f454c460201:b700' ] || fail '패키지 서버가 Linux arm64 ELF 실행 파일이 아닙니다.'

bin="$HOME/.local/bin"
lib="$HOME/.local/lib/avf-vault-sync"
entry="$bin/avf-vault-sync"
entry_target='../lib/avf-vault-sync/current/avf-vault-sync'
digest=$(sha256sum SHA256SUMS)
digest=${digest%% *}
release="$lib/releases/$digest"
mkdir -p -- "$bin" "$lib/releases"
exec 9>"$lib/install.lock"
flock -x 9
if [ -e "$entry" ] || [ -L "$entry" ]; then
    [ -L "$entry" ] && [ "$(readlink -- "$entry")" = "$entry_target" ] || fail "기존 파일을 확인하세요: $entry"
fi
if [ -e "$lib/current" ] && [ ! -L "$lib/current" ]; then
    fail "기존 설치 경로를 확인하세요: $lib/current"
fi

stage=$(mktemp -d "$lib/.install.XXXXXXXX")
cleanup() {
    rm -f -- "$stage/current" "$stage/release/avf-vault-sync" "$stage/release/avfsync-linux-arm64"
    if [ -d "$stage/release" ]; then rmdir -- "$stage/release"; fi
    rmdir -- "$stage"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
if [ -e "$release" ]; then
    cmp -s avfsync-linux-arm64 "$release/avfsync-linux-arm64" && cmp -s avf-vault-sync "$release/avf-vault-sync" ||
        fail "이전에 설치한 버전의 파일이 달라졌습니다: $release"
else
    mkdir -- "$stage/release"
    install -m 700 -- avfsync-linux-arm64 avf-vault-sync "$stage/release/"
    mv -T -- "$stage/release" "$release"
fi
# Switch both executables together. A running server keeps its original image until restart.
ln -s -- "releases/$digest" "$stage/current"
mv -Tf -- "$stage/current" "$lib/current"
if [ ! -L "$entry" ]; then ln -s -- "$entry_target" "$entry"; fi

cat <<'DONE'
설치 완료. 다음 명령으로 서버를 시작하세요.
  "$HOME/.local/bin/avf-vault-sync" start
최초 소유자 등록은 같은 게스트의 다른 셸에서 실행하세요.
  "$HOME/.local/bin/avf-vault-sync" owner VAULT_ID DEVICE_PUBLIC_KEY
DONE
