#!/usr/bin/env bash
# Disposable-home harness for the A-1 to A-5 runtime experiments.
# Source it from bash (not zsh); every function takes the disposable T3 home first.
# FACTORY_EXTRA_ENV adds NAME=value words to the server environment (dummy values only).
# Nothing here reads or writes ~/.t3. Servers start under `env -i`, so no
# ANDURIL_HOME, thread id or parent-agent variable leaks in from the caller.

FACTORY_REPO="${FACTORY_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../../.." && pwd)}"
FACTORY_BIN="$FACTORY_REPO/apps/server/dist/bin.mjs"
FACTORY_PATH="${FACTORY_PATH:-$HOME/.local/bin:$(dirname "$(command -v node)"):/usr/bin:/bin:/usr/sbin:/sbin}"

t3_env() {
  local home="$1"; shift
  env -i HOME="$HOME" USER="$USER" LANG="${LANG:-en_US.UTF-8}" PATH="$FACTORY_PATH" \
    DO_NOT_TRACK=1 ANDURIL_HOME="$home" ${FACTORY_EXTRA_ENV:-} "$@"
}

t3() {
  local home="$1"; shift
  t3_env "$home" node --no-warnings "$FACTORY_BIN" "$@" --base-dir "$home"
}

# Foreground: run this through a background job runner. `sh` writes its own PID and
# then execs the server, so the PID file names the server process wherever serve is
# called from ($$ would name the parent shell inside a subshell, and macOS bash 3.2
# has no $BASHPID). stop_server only ever signals that PID, never a name.
serve() {
  local home="$1" port="$2"
  mkdir -p "$home/userdata"
  exec env -i HOME="$HOME" USER="$USER" LANG="${LANG:-en_US.UTF-8}" PATH="$FACTORY_PATH" \
    DO_NOT_TRACK=1 ${FACTORY_EXTRA_ENV:-} \
    sh -c 'echo "$$" >"$1/server.pid"; exec node --no-warnings "$2" serve --base-dir "$1" \
      --host 127.0.0.1 --port "$3" --no-browser' sh "$home" "$FACTORY_BIN" "$port"
}

stop_server() {
  local home="$1" signal="${2:-TERM}" pid
  pid="$(cat "$home/server.pid")"
  kill "-$signal" "$pid"
}

# MCP calls: use mcp-driver.ts. /mcp accepts only MCP client sessions, not
# `t3 auth session issue` tokens.
