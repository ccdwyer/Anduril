#!/usr/bin/env bash
# B1-19 pilot preset: one isolated, factory-enabled T3 runtime in a home this preset creates.
# Source it from bash (not zsh). The helpers write only inside a home that pilot_setup created
# (Fable, 2026-12-06 06:18 UTC): never ~/.anduril, never a path the operator typed. Servers start under
# `env -i`, so no thread id or parent-agent variable leaks in. Providers keep their own sign-in.
#
#   pilot_setup                          prints a new home: workload, provider settings, CPU helper
#   pilot_serve <home> <port>            foreground server with ANDURIL_FACTORY=1 (use a job runner);
#                                        passes on ANDURIL_FACTORY_STEERING_ESCALATION_{AUTHOR,OWNER}_MS
#                                        when set, for the abandoned-hold drill, the
#                                        ANDURIL_FACTORY_PUBLISH_FIXTURE* settings when set, and
#                                        ANDURIL_FACTORY_STEERING_CLASSIFIER when set (unset: no
#                                        classifier, every hold stays ambiguous)
#   pilot_t3 <home> <args...>            the T3 CLI against that home
#   pilot_stop <home>                    signals only the PID the server wrote
#   pilot_clean <home>                   removes the home

PILOT_REPO="${PILOT_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)}"
PILOT_BIN="$PILOT_REPO/apps/server/src/bin.ts"
PILOT_HERE="$PILOT_REPO/docs/factory/b1/pilot"
PILOT_PATH="${PILOT_PATH:-$HOME/.local/bin:$(dirname "$(command -v node)"):/usr/bin:/bin:/usr/sbin:/sbin}"
PILOT_MARKER=pilot-marker

# A home pilot_setup made: the exact mktemp pattern, its own realpath, a directory (not a link)
# the current user owns, not ~/.anduril or around it, and no symlink or hard-linked file inside (one scan
# that cannot read the whole tree fails; an entry removed mid-scan is skipped, never retried). Every
# helper also needs its random-token marker.
pilot_home_shape_ok() {
  [[ "$1" =~ ^/private/tmp/t3-pilot\.[A-Za-z0-9]{8}$ ]] &&
    [ -d "$1" ] && [ ! -L "$1" ] && [ -O "$1" ] &&
    [ "$(cd -P -- "$1" 2>/dev/null && pwd -P)" = "$1" ] &&
    python3 -I "$PILOT_HERE/outside-t3.py" "$1" &&
    python3 -I "$PILOT_HERE/no-links-inside.py" "$1"
}

pilot_home_ok() {
  if pilot_home_shape_ok "$1" && [ -f "$1/$PILOT_MARKER" ] && [ -O "$1/$PILOT_MARKER" ] &&
    [[ "$(cat "$1/$PILOT_MARKER")" =~ ^[0-9a-f]{32}$ ]]; then
    return 0
  fi
  echo "pilot: \"$1\" is not a home pilot_setup created" >&2
  return 1
}

pilot_setup() {
  local home
  home="$(mktemp -d /private/tmp/t3-pilot.XXXXXXXX)" || return 1
  pilot_home_shape_ok "$home" || { echo "pilot_setup: mktemp gave an unusable $home" >&2; return 1; }
  python3 -I -c 'import secrets; print(secrets.token_hex(16))' >"$home/$PILOT_MARKER" || return 1
  pilot_home_ok "$home" || return 1
  mkdir "$home/userdata" || return 1
  bash "$PILOT_HERE/make-workload.sh" "$home/workload" || return 1
  # B1-4 CPU signal: without the helper, CPU probes are recorded as unknown, never as no progress.
  sh "$PILOT_REPO/apps/server/scripts/factory-cpu-helper/build.sh" "$home/bin/factory-cpu-helper" ||
    echo "pilot_setup: CPU helper not built; CPU probes will be unknown" >&2
  # A-2 isolation: no user hooks, no personal MCP servers, no Codex plugins, apps, memories or
  # notify. Codex server names are read at setup time and never written to the repository.
  # claude-nohooks.json (--settings) applies to stock threads only; factory builder sessions drop
  # --settings under D9 Condition 3 (ee816c607e). Builder sessions exclude user hooks via
  # settingSources: ["project", "local"] (the synthetic pilot workload has no .claude/ directory)
  # and receive BASH_DEFAULT_TIMEOUT_MS=1200000 and BASH_MAX_TIMEOUT_MS=1200000 as factory
  # constants from builderEnvironment (BuilderIsolation.ts, B1-20 / Fable 2026-12-08 06:15 UTC).
  printf '{"disableAllHooks": true}\n' >"$home/claude-nohooks.json" || return 1
  # Listed with the same flags the server passes: with plugins off, plugin-provided servers are
  # gone, and naming one in `-c mcp_servers.<name>.enabled=false` makes an entry with no transport.
  local codex_flags="--disable hooks --disable plugins --disable apps --disable memories"
  local codex_mcp codex_list
  # shellcheck disable=SC2086
  codex_list="$(env -i HOME="$HOME" PATH="$PILOT_PATH" codex mcp list --json $codex_flags)" || {
    echo "pilot_setup: could not list Codex MCP servers" >&2
    return 1
  }
  # Any failure here stops setup: a missed server would stay enabled in the pilot.
  codex_mcp="$(printf '%s' "$codex_list" | python3 -I -c 'import json,sys
servers = json.load(sys.stdin)
assert isinstance(servers, list) and all(isinstance(s.get("name"), str) for s in servers)
print(" ".join("-c mcp_servers.%s.enabled=false" % s["name"] for s in servers))')" || {
    echo "pilot_setup: unexpected Codex MCP server list" >&2
    return 1
  }
  python3 -I - "$home" "$codex_flags" "$codex_mcp" <<'EOF' || return 1
import json, sys
home, codex_flags, codex_mcp = sys.argv[1], sys.argv[2], sys.argv[3]
settings = {
    "providerInstances": {
        "claudeAgent": {
            "driver": "claudeAgent",
            "config": {"launchArgs": f"--settings {home}/claude-nohooks.json --strict-mcp-config"},
        },
        "codex": {
            "driver": "codex",
            "config": {
                "launchArgs": " ".join(
                    filter(
                        None,
                        [
                            codex_flags,
                            "-c notify=[]",
                            codex_mcp,
                        ],
                    )
                )
            },
        },
    }
}
with open(f"{home}/userdata/settings.json", "x") as handle:
    json.dump(settings, handle, indent=2)
EOF
  echo "$home"
}

# `sh` writes its own PID and then execs the server, so the PID file names the server process.
# ANDURIL_HOME and --base-dir both name the validated home, so nothing can fall back to ~/.anduril.
pilot_serve() {
  local home="$1" port="$2" name passed=()
  pilot_home_ok "$home" || return 1
  # Only when set: the abandoned-hold drill's shortened hold-escalation deadlines (Fable 03:16 UTC),
  # and Steering's disposable publish fixture, its port, its fabricated bearer value and its
  # timing knobs (§ 3.7 drills; the server refuses the knobs outside a pilot home), and the steering
  # classifier's instance and model (Q2, Fable 20:13 UTC).
  for name in ANDURIL_FACTORY_STEERING_ESCALATION_AUTHOR_MS ANDURIL_FACTORY_STEERING_ESCALATION_OWNER_MS \
    ANDURIL_FACTORY_STEERING_CLASSIFIER \
    ANDURIL_FACTORY_PUBLISH_FIXTURE ANDURIL_FACTORY_PUBLISH_FIXTURE_PORT \
    ANDURIL_FACTORY_PUBLISH_FIXTURE_TOKEN ANDURIL_FACTORY_PUBLISH_FIXTURE_DELAY_MS \
    ANDURIL_FACTORY_PUBLISH_FIXTURE_CLAIM_DELAY_MS ANDURIL_FACTORY_PUBLISH_FIXTURE_BIND_DELAY_MS; do
    [ -n "${!name}" ] && passed+=("$name=${!name}")
  done
  exec env -i HOME="$HOME" USER="$USER" LANG="${LANG:-en_US.UTF-8}" PATH="$PILOT_PATH" \
    DO_NOT_TRACK=1 ANDURIL_FACTORY=1 ANDURIL_HOME="$home" \
    ANDURIL_FACTORY_CPU_HELPER="$home/bin/factory-cpu-helper" \
    GH_CONFIG_DIR="$home/gh" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
    ${passed[@]+"${passed[@]}"} \
    sh -c 'echo "$$" >"$1/server.pid" || exit 1; exec node --no-warnings "$2" serve --base-dir "$1" \
      --host 127.0.0.1 --port "$3" --no-browser' sh "$home" "$PILOT_BIN" "$port"
}

pilot_t3() {
  local home="$1"; shift
  pilot_home_ok "$home" || return 1
  env -i HOME="$HOME" USER="$USER" LANG="${LANG:-en_US.UTF-8}" PATH="$PILOT_PATH" \
    DO_NOT_TRACK=1 ANDURIL_HOME="$home" node --no-warnings "$PILOT_BIN" "$@" --base-dir "$home"
}

pilot_stop() {
  local home="$1" pid
  pilot_home_ok "$home" || return 1
  pid="$(cat "$home/server.pid" 2>/dev/null)"
  case "$pid" in "" | *[!0-9]*) echo "pilot_stop: no server PID for $home" >&2; return 1 ;; esac
  # The PID may have been reused since the server exited; signal it only if it is still ours.
  case "$(ps -o command= -p "$pid" 2>/dev/null)" in
    "node --no-warnings $PILOT_BIN serve --base-dir $home --host "*) kill -TERM "$pid" && rm -f "$home/server.pid" ;;
    *) echo "pilot_stop: PID $pid is not this home's server" >&2; return 1 ;;
  esac
}

pilot_clean() {
  pilot_home_ok "$1" || return 1
  rm -rf -- "$1"
}
