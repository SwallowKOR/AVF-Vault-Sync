#!/bin/sh
# Published as install.sh at the repository root and as update.sh in the kit.
set -eu
umask 077
export LC_ALL=C
fail() { printf '%s\n' "$*" >&2; exit 1; }
case "$(uname -s):$(uname -m)" in Linux:aarch64|Linux:arm64) ;; *) fail 'Run this installer in a Debian arm64 guest.' ;; esac
case "${HOME:-}" in /*) ;; *) fail 'Set HOME to your absolute home directory.' ;; esac
action=${1:-install}
[ "$#" -le 1 ] || fail 'Usage: sh install.sh [check|update]'
case "$action" in install|check|update) ;; *) fail 'Usage: sh install.sh [check|update]' ;; esac

repo=https://github.com/SwallowKOR/self-hosted-obsidian-sync
asset=avf-vault-sync-debian-arm64.tar.gz
stage=$(mktemp -d "${TMPDIR:-/tmp}/avf-download.XXXXXXXX")
cleanup() { case "$stage" in "${TMPDIR:-/tmp}"/avf-download.????????) rm -rf -- "$stage" ;; esac; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

fetch() {
    if command -v curl >/dev/null 2>&1; then
        curl --disable --fail --location --silent --show-error --proto '=https' --proto-redir '=https' \
            --connect-timeout 10 --max-time 300 --retry 1 --output "$2" "$1"
    elif [ -x /usr/lib/apt/apt-helper ]; then
        /usr/lib/apt/apt-helper -o Acquire::https::Timeout=30 -o Acquire::Retries=1 download-file "$1" "$2"
    else
        fail 'Online installation requires curl or the Debian apt-helper. For offline installation use the extracted release kit.'
    fi
}
valid_version() {
    case "$1" in ''|*[!0-9.]*) return 1 ;; esac
    printf '%s\n' "$1" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
}
fetch "$repo/releases/latest/download/VERSION" "$stage/VERSION" || fail 'Could not read the published version. Check guest internet access.'
latest=$(cat "$stage/VERSION")
valid_version "$latest" || fail 'Invalid published version. The installation was not changed.'
current_dir="$HOME/.local/lib/avf-vault-sync/current"
installed='not installed'
if [ -f "$current_dir/VERSION" ]; then
    installed=$(cat "$current_dir/VERSION")
    valid_version "$installed" || fail 'Invalid installed version.'
    if dpkg --compare-versions "$installed" ge "$latest"; then
        printf 'Installed %s. Latest published stable release %s. No update needed.\n' "$installed" "$latest"
        exit 0
    fi
elif [ -d "$current_dir" ]; then
    installed='earlier installation without version metadata'
fi
printf 'Installed: %s. Available: %s.\n' "$installed" "$latest"
[ "$action" != check ] || exit 0

url="$repo/releases/download/$latest"
fetch "$url/SHA256SUMS" "$stage/sums" || fail 'Could not download checksums for the selected release.'
expected=$(awk -v wanted="$asset" '$2==wanted {if (NF!=2 || length($1)!=64 || $1 !~ /^[[:xdigit:]]+$/) exit 1; value=$1; n++} END {if(n!=1)exit 1; print value}' "$stage/sums") || fail 'Missing or ambiguous release archive checksum.'
fetch "$url/$asset" "$stage/archive.tar.gz" || fail 'Could not download the server archive. Current installation preserved.'
(cd "$stage" && printf '%s  archive.tar.gz\n' "$expected" | sha256sum --check --strict --quiet) || fail 'Server archive SHA-256 verification failed.'
# Extract a fresh tree containing only regular files and directories under the kit's prefix.
tar -tzf "$stage/archive.tar.gz" > "$stage/paths" && tar -tvzf "$stage/archive.tar.gz" > "$stage/types" || fail 'Invalid release archive.'
awk '$0 !~ /^avf-vault-sync\/[A-Za-z0-9_.+\/-]*$/ || /(^|\/)\.\.?($|\/)/ || /\/\// || seen[$0]++ {exit 1}' "$stage/paths" || fail 'Unsafe release archive path.'
awk '!/^[-d]/ {exit 1}' "$stage/types" || fail 'Unexpected release archive entry type.'
tar -xzf "$stage/archive.tar.gz" -C "$stage" --no-same-owner --no-same-permissions --keep-old-files || fail 'Could not extract the release.'
kit="$stage/avf-vault-sync"
[ -f "$kit/VERSION" ] && cmp -s "$kit/VERSION" "$stage/VERSION" || fail 'The archive and published versions differ.'
sh "$kit/install.sh"
