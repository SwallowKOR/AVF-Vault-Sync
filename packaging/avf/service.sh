#!/bin/sh
# Per-user systemd controls for a Debian guest. The foreground server needs none of these.
set -eu
umask 077
fail() { printf '%s\n' "$*" >&2; exit 1; }
[ "$#" -eq 2 ] || fail 'Use avf-vault-sync service or auto-update with a subcommand.'
kind=$1
verb=$2
case "$kind/$verb" in
    service/start|service/stop|service/enable|service/disable|service/status) unit=avf-vault-sync.service ;;
    auto-update/on|auto-update/off|auto-update/status) unit=avf-vault-sync-update.timer ;;
    *) fail 'Use service start|stop|status|enable|disable or auto-update on|off|status.' ;;
esac
case "${HOME:-}" in /*) ;; *) fail 'Set HOME to your absolute home directory.' ;; esac
lib="$HOME/.local/lib/avf-vault-sync"
case "${XDG_CONFIG_HOME:-}" in /*) config=$XDG_CONFIG_HOME ;; *) config="$HOME/.config" ;; esac
units="$config/systemd/user"
if ! command -v systemctl >/dev/null 2>&1 || ! systemctl --user show-environment >/dev/null 2>&1; then
    fail 'The Debian systemd user manager is unavailable. Run avf-vault-sync start in an open guest terminal and use avf-vault-sync update manually.'
fi
if [ "$verb" = status ]; then
    active=$(systemctl --user is-active "$unit" 2>/dev/null) || :
    enabled=$(systemctl --user is-enabled "$unit" 2>/dev/null) || :
    printf '%s: %s; autostart: %s\n' "$unit" "${active:-inactive}" "${enabled:-not installed}"
    if [ "$kind" = auto-update ] && [ "$active" = active ]; then systemctl --user list-timers "$unit" --no-pager; fi
    exit 0
fi
mkdir -p -- "$units"
exec 8>"$lib/service-management.lock"
flock -x 8
tmp=$(mktemp -d "$lib/.units.XXXXXXXX")
cleanup() { case "$tmp" in "$lib"/.units.????????) rm -rf -- "$tmp" ;; esac; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

if [ "$kind" = service ]; then
    cat >"$tmp/$unit" <<'UNIT'
[Unit]
Description=AVF Vault Sync server

[Service]
Type=exec
EnvironmentFile=-%h/.local/lib/avf-vault-sync/service.env
ExecStart="%h/.local/bin/avf-vault-sync" start
Restart=on-abnormal
RestartSec=10s
UMask=0077

[Install]
WantedBy=default.target
UNIT
    needed=$unit
else
    cat >"$tmp/avf-vault-sync-update.service" <<'UNIT'
[Unit]
Description=Check for and install the stable AVF Vault Sync release

[Service]
Type=oneshot
ExecStart="%h/.local/bin/avf-vault-sync" update
UMask=0077
UNIT
    cat >"$tmp/$unit" <<'UNIT'
[Unit]
Description=Check for AVF Vault Sync updates daily

[Timer]
OnCalendar=daily
RandomizedDelaySec=30m
Persistent=true

[Install]
WantedBy=timers.target
UNIT
    needed="avf-vault-sync-update.service $unit"
fi
for file in $needed; do
    dest="$units/$file"
    if [ -L "$dest" ] || { [ -e "$dest" ] && ! cmp -s "$tmp/$file" "$dest"; }; then
        fail "Existing systemd unit differs from the packaged unit: $dest"
    fi
done
case "$verb" in
    off|stop|disable)
        [ -f "$units/$unit" ] || { printf '%s is not installed.\n' "$unit"; exit 0; }
        if [ "$verb" = stop ]; then systemctl --user stop "$unit"; else systemctl --user disable --now "$unit"; fi
        exit 0 ;;
esac

if [ "$kind" = service ]; then
    case "${XDG_DATA_HOME:-}" in /*) data=$XDG_DATA_HOME ;; *) data="$HOME/.local/share" ;; esac
    if ! systemctl --user is-active --quiet "$unit" && [ -f "$data/avf-vault-sync/server.lock" ] && ! flock -n "$data/avf-vault-sync/server.lock" true; then
        fail 'A foreground server already holds this data directory. Stop it with Ctrl+C before starting the service.'
    fi
    # Capture the same storage path and explicit address as an interactive start.
    # systemd reads this as literal EnvironmentFile data. No shell sources it.
    saved="$lib/service.env"
    if [ ! -f "$saved" ] || [ "${AVF_GUEST_IPV4+x}${AVF_UDP_PORT+x}${AVF_GATEWAY+x}${XDG_DATA_HOME+x}" != '' ]; then
        previous=/dev/null
        if [ -f "$saved" ]; then previous=$saved; fi
        ip=${AVF_GUEST_IPV4-$(sed -n 's/^AVF_GUEST_IPV4=//p' "$previous")}
        port=${AVF_UDP_PORT-$(sed -n 's/^AVF_UDP_PORT=//p' "$previous")}
        gateway=${AVF_GATEWAY-$(sed -n 's/^AVF_GATEWAY=//p' "$previous")}
        port=${port:-7777}
        case "$ip$gateway" in *[!0-9.:]*) fail 'The bind and gateway addresses require numeric IPv4 values.' ;; esac
        valid_ip() {
            printf '%s' "$1" | awk -F. 'NR==1 && NF==4 && $1>0 && $1<224 {ok=1;for(i=1;i<=4;i++)if($i!~/^[0-9]+$/||$i~/^0[0-9]/||length($i)>3||$i+0>255)ok=0} END{exit !(ok&&NR==1)}'
        }
        if [ -n "$ip" ]; then valid_ip "$ip" || fail 'Invalid AVF_GUEST_IPV4.'; fi
        case "$port" in ''|0*|*[!0-9]*) fail 'Invalid AVF_UDP_PORT.' ;; esac
        [ "${#port}" -le 5 ] && [ "$port" -le 65535 ] || fail 'Invalid AVF_UDP_PORT.'
        if [ -n "$gateway" ]; then
            host=${gateway%:*}; udp=${gateway##*:}
            case "$host" in 10.*|192.168.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*) ;; *) fail 'AVF_GATEWAY requires a private IPv4 address.' ;; esac
            valid_ip "$host" || fail 'Invalid AVF_GATEWAY address.'
            case "$udp" in ''|0*|*[!0-9]*) fail 'Invalid AVF_GATEWAY port.' ;; esac
            [ "${#udp}" -le 5 ] && [ "$udp" -ge 1024 ] && [ "$udp" -le 65535 ] || fail 'Invalid AVF_GATEWAY port.'
        fi
        case "$data" in *'
'*) fail 'The service data directory must fit on one line.' ;; esac
        quoted=$(printf '%s' "$data" | sed 's/[\\"]/\\&/g')
        if [ -f "$saved" ] && [ -z "${XDG_DATA_HOME+x}" ]; then sed -n '/^XDG_DATA_HOME=/p' "$saved" > "$tmp/env"; else printf 'XDG_DATA_HOME="%s"\n' "$quoted" > "$tmp/env"; fi
        printf 'AVF_GUEST_IPV4=%s\nAVF_UDP_PORT=%s\nAVF_GATEWAY=%s\n' "$ip" "$port" "$gateway" >> "$tmp/env"
        mv -Tf -- "$tmp/env" "$saved"
    fi
fi
for file in $needed; do
    if [ ! -e "$units/$file" ]; then install -m 600 -- "$tmp/$file" "$units/$file"; fi
done
systemctl --user daemon-reload || fail 'The systemd user manager could not reload the unit files.'
if [ "$verb" = start ]; then systemctl --user start "$unit"; else systemctl --user enable --now "$unit"; fi
printf 'Inspect the result with avf-vault-sync %s status.\n' "$kind"
