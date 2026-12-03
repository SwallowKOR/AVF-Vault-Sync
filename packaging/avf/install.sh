#!/bin/sh
set -eu
umask 077

fail() { printf '%s\n' "$*" >&2; exit 1; }

case "$(uname -s):$(uname -m)" in
    Linux:aarch64|Linux:arm64) ;;
    *) fail "Run this installer in a Debian arm64 guest. Detected $(uname -s) $(uname -m)." ;;
esac
case "${HOME:-}" in /*) ;; *) fail 'Set HOME to the absolute path of your home directory.' ;; esac
[ "$#" -eq 0 ] || fail 'Usage: sh install.sh'

package=$(dirname -- "$(readlink -f -- "$0")")
cd -- "$package"
for name in install.sh avf-vault-sync avfsync-linux-arm64 SHA256SUMS; do
    [ -f "$name" ] && [ ! -L "$name" ] || fail "The extracted package must contain a regular file named $name."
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
' SHA256SUMS || fail 'SHA256SUMS must list each required executable exactly once and use safe relative paths.'
sha256sum --check --strict --quiet SHA256SUMS || fail 'Package checksum verification failed.'
magic=$(od -An -tx1 -N6 avfsync-linux-arm64 | tr -d ' \n')
machine=$(od -An -tx1 -j18 -N2 avfsync-linux-arm64 | tr -d ' \n')
[ "$magic:$machine" = '7f454c460201:b700' ] || fail 'The package must contain a Linux arm64 ELF server executable.'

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
    [ -L "$entry" ] && [ "$(readlink -- "$entry")" = "$entry_target" ] || fail "Check the existing launcher at $entry before installing."
fi
if [ -e "$lib/current" ] && [ ! -L "$lib/current" ]; then
    fail "Check the existing installation path at $lib/current before installing."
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
        fail "Files in the previously installed release have changed at $release."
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
Installation complete. Start the server with this command.
  "$HOME/.local/bin/avf-vault-sync" start
To register the first owner, run this command in another shell in the same guest.
  "$HOME/.local/bin/avf-vault-sync" owner VAULT_ID DEVICE_PUBLIC_KEY
DONE
