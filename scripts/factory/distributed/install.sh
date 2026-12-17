#!/bin/sh
# Sets up an Anduril Factory worker for this account from the command in Connections → Workers:
#   curl --proto '=https' --proto-redir '=https' --max-redirs 0 -fsSL '<server>/api/factory/worker/install.sh' | sh -s -- '<server>' '<setup>'
# It finds Node.js without relying on PATH, downloads the worker from that server and runs it.
# Everything is inside main, so a download cut short runs nothing.
set -eu
umask 077

main() {
  if [ "$(id -u)" = 0 ]; then
    echo "Run this command as your usual account, not as root or with sudo. A worker runs project code, so it must not have administrator rights." >&2
    exit 1
  fi
  if [ "$#" -lt 2 ]; then
    echo "Copy the full command from Connections → Workers and run it again." >&2
    exit 1
  fi
  server=$1
  setup=$2
  shift 2
  # Only an HTTPS server, or this computer's own address, may send the worker. Redirects are refused.
  case $server in
    https://*) protocol='=https' ;;
    http://127.0.0.1:* | "http://[::1]:"*) protocol='=http' ;;
    *)
      echo "The server address must start with https://. Copy the command from Connections → Workers again." >&2
      exit 1
      ;;
  esac

  node=
  for candidate in \
    "$(command -v node 2>/dev/null || true)" \
    /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node \
    "$HOME/.volta/bin/node" "$HOME/.asdf/shims/node" "$HOME/.local/share/mise/shims/node" \
    "$HOME/.local/share/fnm/aliases/default/bin/node" "$HOME/.fnm/aliases/default/bin/node" \
    "$HOME"/.nvm/versions/node/*/bin/node; do
    if [ -n "$candidate" ] && usable "$candidate"; then
      node=$candidate
      break
    fi
  done
  if [ -z "$node" ]; then
    echo "This computer needs Node.js 20 or later. Install the LTS version from https://nodejs.org, then run the same command again." >&2
    exit 1
  fi

  directory="$HOME/.anduril-workers"
  mkdir -p "$directory"
  chmod 700 "$directory"
  # A fresh folder, so workers already running keep their files. The worker keeps it only if setup succeeds.
  download=$(mktemp -d "$directory/download.XXXXXXXX")
  trap 'rm -rf "$download"' EXIT
  trap 'exit 130' INT HUP TERM
  for file in worker.mjs builder.mjs codex-review.mjs; do
    if ! curl --proto "$protocol" --proto-redir "$protocol" --max-redirs 0 -fsSL \
      "$server/api/factory/worker/$file" -o "$download/$file"; then
      echo "Could not download the worker from $server. Check that this computer can reach the server, then run the same command again." >&2
      exit 1
    fi
  done
  status=0
  FACTORY_WORKER_NODE="$node" FACTORY_WORKER_RELEASE="$download" FACTORY_WORKER_SETUP="$setup" \
    "$node" "$download/worker.mjs" --setup "$@" </dev/null || status=$?
  exit "$status"
}

usable() {
  [ -x "$1" ] && "$1" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' 2>/dev/null
}

main "$@"
