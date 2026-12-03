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
for name in install.sh update.sh service.sh VERSION avf-vault-sync avfsync-linux-arm64 SHA256SUMS; do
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
        if (count["install.sh"] != 1 || count["avf-vault-sync"] != 1 || count["avfsync-linux-arm64"] != 1 || count["VERSION"] != 1 || count["update.sh"] != 1 || count["service.sh"] != 1) exit 1
    }
' SHA256SUMS || fail 'SHA256SUMS must list each required executable exactly once and use safe relative paths.'
sha256sum --check --strict --quiet SHA256SUMS || fail 'Package checksum verification failed.'
version=$(cat VERSION)
case "$version" in ''|*[!0-9.]*) fail 'Invalid package VERSION.' ;; esac
printf '%s\n' "$version" | LC_ALL=C grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$' || fail 'Invalid package VERSION.'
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
if [ -f "$lib/current/VERSION" ]; then
    current_version=$(cat "$lib/current/VERSION")
    if dpkg --compare-versions "$current_version" gt "$version"; then fail "Installed $current_version is newer than $version."; fi
    if [ "$current_version" = "$version" ] && [ "$(readlink -- "$lib/current")" != "releases/$digest" ]; then
        fail "Release $version is already installed with a different checksum."
    fi
fi

stage=$(mktemp -d "$lib/.install.XXXXXXXX")
cleanup() {
    rm -f -- "$stage/current" "$stage/release/avf-vault-sync" "$stage/release/avfsync-linux-arm64" "$stage/release/update.sh" "$stage/release/service.sh" "$stage/release/VERSION"
    if [ -d "$stage/release" ]; then rmdir -- "$stage/release"; fi
    rmdir -- "$stage"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
if [ -e "$release" ]; then
    for name in avfsync-linux-arm64 avf-vault-sync update.sh service.sh VERSION; do
        cmp -s "$name" "$release/$name" || fail "Files in the previously installed release have changed at $release."
    done
else
    mkdir -- "$stage/release"
    install -m 700 -- avfsync-linux-arm64 avf-vault-sync update.sh service.sh "$stage/release/"
    install -m 600 -- VERSION "$stage/release/"
    mv -T -- "$stage/release" "$release"
fi
# Switch both executables together. A running server keeps its original image until restart.
ln -s -- "releases/$digest" "$stage/current"
mv -Tf -- "$stage/current" "$lib/current"
if [ ! -L "$entry" ]; then ln -s -- "$entry_target" "$entry"; fi

printf 'Installed AVF Vault Sync %s. A running server uses the new version after restart.\n' "$version"
cat <<'DONE'
Start the server with this command.
  "$HOME/.local/bin/avf-vault-sync" start
Paste the private setup code from the server terminal into the Obsidian plugin
within 10 minutes to register the first owner of the personal vault.
To check or install updates, run avf-vault-sync check or avf-vault-sync update
from the same bin directory. Automatic updates are off until enabled.
DONE
