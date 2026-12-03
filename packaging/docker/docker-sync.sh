#!/bin/sh
# Run from an extracted release on a Linux Docker Engine with Compose v2.
set -eu
cd "$(dirname "$(readlink -f "$0")")"
action=${1:-help}
[ "$#" -le 1 ] || { echo 'Specify one command.' >&2; exit 2; }
case "$action" in
    start|pair|update)
        sha256sum --check --strict --quiet SHA256SUMS
        if [ -z "${AVF_BIND_IP:-}" ]; then
            ips=$(hostname -I | tr ' ' '\n' | awk '/^[0-9]+\./ && !/^127\./ && !seen[$0]++')
            [ "$(printf '%s\n' "$ips" | awk 'NF{n++} END{print n+0}')" = 1 ] || {
                echo 'Set AVF_BIND_IP to the single Linux host IPv4 address reachable from your clients.' >&2; exit 2; }
            AVF_BIND_IP=$ips
        fi
        export AVF_BIND_IP
        docker compose build server
        if [ "$action" = pair ]; then
            [ -z "$(docker compose ps --status running -q server)" ] || {
                echo 'This server is running. Join using its existing owner, or stop it before first-owner setup.' >&2; exit 1; }
            [ -t 0 ] && [ -t 1 ] || { echo 'Open an interactive Linux terminal to pair the first owner.' >&2; exit 2; }
            set -- serve -db /state/private/server.sqlite -listen "127.0.0.1:${AVF_HTTP_PORT:-7878}" \
                -rtc "/ip4/$AVF_BIND_IP/udp/${AVF_UDP_PORT:-7777}/webrtc-direct" -pair-vault "${AVF_PAIR_VAULT:-personal}"
            if [ -n "${AVF_GATEWAY:-}" ]; then set -- "$@" -gateway "$AVF_GATEWAY"; fi
            exec docker compose run --rm --no-deps server "$@"
        fi
        exec docker compose up --no-build -d server
        ;;
    stop) exec docker compose stop server ;;
    status) exec docker compose ps --all server ;;
    doctor|logs) exec docker compose exec -T server /avfsync "$action" -db /state/private/server.sqlite ;;
    *) echo 'Usage: sh docker-sync.sh pair|start|status|doctor|logs|update|stop'; [ "$action" = help ] ;;
esac
