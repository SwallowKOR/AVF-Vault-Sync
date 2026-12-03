#!/system/bin/sh
# Run on the Android host, from the same directory as avf-gateway-arm64.
set -eu
umask 077
dir=$(dirname "$(readlink -f "$0")")
program="$dir/avf-gateway-arm64"
pidfile="$dir/gateway.pid"
for file in "$pidfile" "$dir/gateway.log"; do
    if [ -L "$file" ] || { [ -e "$file" ] && [ ! -f "$file" ]; }; then
        echo 'Unexpected gateway state file.' >&2; exit 1
    fi
done
running() {
    [ -f "$pidfile" ] || return 1
    pid=$(cat "$pidfile")
    case "$pid" in ''|*[!0-9]*) return 1 ;; esac
    [ "$(readlink "/proc/$pid/exe" 2>/dev/null)" = "$program" ]
}
case "${1:-}" in
    start)
        [ "$#" -eq 3 ] || { echo 'Usage: sh gateway.sh start PHONE_IPV4:PORT GUEST_IPV4:PORT' >&2; exit 2; }
        [ -x "$program" ] || { echo 'Set executable permission on avf-gateway-arm64 first.' >&2; exit 1; }
        if running; then echo 'Gateway already running. Stop it to change addresses.'; exit 0; fi
        nohup "$program" -listen "$2" -guest "$3" </dev/null >>"$dir/gateway.log" 2>&1 &
        child=$!
        sleep 1
        if ! kill -0 "$child" 2>/dev/null; then cat "$dir/gateway.log" >&2; exit 1; fi
        printf '%s\n' "$child" >"$pidfile"
        echo 'Gateway started.'
        ;;
    status)
        if running; then echo 'Gateway running.'; else echo 'Gateway stopped.'; fi
        ;;
    stop)
        if running; then kill "$pid"; fi
        ;;
    *) echo 'Usage: sh gateway.sh start PHONE_IPV4:PORT GUEST_IPV4:PORT | status | stop' >&2; exit 2 ;;
esac
