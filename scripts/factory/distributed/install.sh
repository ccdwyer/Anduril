#!/bin/sh
# Sets up an Anduril Factory worker for this account from the command in Connections → Workers:
#   curl -fsSL <server>/api/factory/worker/install.sh | sh -s -- <server> <setup>
# It finds Node.js without relying on PATH, downloads the worker from that server and runs it.
set -eu
umask 077

if [ "$#" -lt 2 ]; then
  echo "Copy the full command from Connections → Workers and run it again." >&2
  exit 1
fi
server=$1
setup=$2
shift 2
case $server in
  https://* | http://127.0.0.1:* | "http://[::1]:"*) ;;
  *)
    echo "The server address must start with https://. Copy the command from Connections → Workers again." >&2
    exit 1
    ;;
esac

usable() {
  [ -x "$1" ] && "$1" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' 2>/dev/null
}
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
mkdir -p "$directory/bin"
chmod 700 "$directory" "$directory/bin"
for file in worker.mjs builder.mjs codex-review.mjs; do
  if ! curl -fsSL "$server/api/factory/worker/$file" -o "$directory/bin/$file.download"; then
    rm -f "$directory/bin/$file.download"
    echo "Could not download the worker from $server. Check that this computer can reach the server, then run the same command again." >&2
    exit 1
  fi
  mv -f "$directory/bin/$file.download" "$directory/bin/$file"
done
export FACTORY_WORKER_NODE="$node"
exec "$node" "$directory/bin/worker.mjs" --setup "$setup" "$@" </dev/null
