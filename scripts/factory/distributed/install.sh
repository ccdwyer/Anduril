#!/bin/sh
# Sets up an Anduril Factory worker for this account from the command in Connections → Workers:
#   curl -q --globoff --proto '=https' --proto-redir '=https' --max-redirs 0 -fsSL '<server>/api/factory/worker/install.sh' | FACTORY_WORKER_SETUP='<setup>' sh -s -- '<server>'
# The setup code comes in the environment, which other accounts can't read, never in the arguments.
# It finds Node.js without relying on PATH, downloads the worker from that server and runs it.
# Everything is inside main, so a download cut short runs nothing.
set -eu
umask 077

main() {
  if [ "$(id -u)" = 0 ]; then
    echo "Run this command as your usual account, not as root or with sudo. A worker runs project code, so it must not have administrator rights." >&2
    exit 1
  fi
  setup=${FACTORY_WORKER_SETUP-}
  unset FACTORY_WORKER_SETUP
  if [ "$#" -lt 1 ] || [ -z "$setup" ]; then
    echo "Copy the full command from Connections → Workers and run it again." >&2
    exit 1
  fi
  server=$1
  shift
  # Only an HTTPS server, or this computer's own address, may send the worker. Redirects are refused.
  # The address is the scheme, host and port only: no user name, path, query or fragment.
  case $server in
    https://*) address=${server#https://} protocol='=https' ;;
    http://*) address=${server#http://} protocol='=http' ;;
    *) address= protocol= ;;
  esac
  case $address in
    '' | :* | *: | *[!A-Za-z0-9.:\[\]-]*) protocol= ;;
  esac
  if [ "$protocol" = '=http' ]; then
    case $address in
      127.0.0.1:*) port=${address#127.0.0.1:} ;;
      '[::1]:'*) port=${address#'[::1]:'} ;;
      *) port= ;;
    esac
    case $port in
      '' | *[!0-9]*) protocol= ;;
    esac
  fi
  if [ -z "$protocol" ]; then
    echo "The server address must start with https:// and name only the server. Copy the command from Connections → Workers again." >&2
    exit 1
  fi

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
  # Once setup succeeds the worker has moved the folder into place, so nothing is left to delete.
  trap 'if [ "${status:-1}" != 0 ] || [ -e "$download/worker.mjs" ]; then rm -rf "$download"; fi' EXIT
  trap 'exit 130' INT HUP TERM
  for file in worker.mjs builder.mjs codex-review.mjs; do
    if ! curl -q --globoff --proto "$protocol" --proto-redir "$protocol" --max-redirs 0 -fsSL \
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
