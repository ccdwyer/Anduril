#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/../../../.." && pwd)"
PREFLIGHT_SCRIPT="${SCRIPT_DIR}/preflight.ts"

PREFLIGHT_ONLY=0
JSON_OUTPUT=0
REQUIRE_DEVICE_PREVIEW=0
SKIP_INSTALL=0
STATE_DIR="${FACTORY_STATE_DIR:-${XDG_STATE_HOME:-${HOME}/.local/state}/software-factory}"

usage() {
  cat <<'EOF'
Software Factory B2 Starter Installer

Usage:
  install.sh [options]

Options:
  --preflight-only          Run prerequisite checks only; do not install dependencies
  --json                    Emit structured JSON preflight output
  --state-dir <path>        Override factory state directory (default: $HOME/.local/state/software-factory)
  --require-device-preview  Treat Apple signing, eas-cli, and EXPO_TOKEN checks as required
  --skip-install            Skip `pnpm install --frozen-lockfile` after preflight passes
  -h, --help                Show this help text
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --preflight-only)
      PREFLIGHT_ONLY=1
      shift
      ;;
    --json)
      JSON_OUTPUT=1
      shift
      ;;
    --require-device-preview)
      REQUIRE_DEVICE_PREVIEW=1
      shift
      ;;
    --skip-install)
      SKIP_INSTALL=1
      shift
      ;;
    --state-dir)
      if [[ $# -lt 2 ]]; then
        echo "Error: --state-dir requires a directory path" >&2
        exit 2
      fi
      STATE_DIR="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  if [[ "${JSON_OUTPUT}" -eq 1 ]]; then
    printf '{"ok":false,"missingRequired":["node: Node.js (>=25)"],"checks":[{"id":"node","name":"Node.js (>=25)","status":"fail","detail":"Node.js binary not found on PATH.","remediation":"Install Node.js 25+ (e.g. brew install node)."}]}\n'
  else
    echo "[FAIL] Node.js (>=25) is not installed on PATH. Install Node.js 25+ and re-run." >&2
  fi
  exit 1
fi

PREFLIGHT_ARGS=(--state-dir "${STATE_DIR}")
if [[ "${JSON_OUTPUT}" -eq 1 ]]; then
  PREFLIGHT_ARGS+=(--json)
fi
if [[ "${REQUIRE_DEVICE_PREVIEW}" -eq 1 ]]; then
  PREFLIGHT_ARGS+=(--require-device-preview)
fi

if [[ "${PREFLIGHT_ONLY}" -eq 1 ]]; then
  exec node "${PREFLIGHT_SCRIPT}" "${PREFLIGHT_ARGS[@]}"
fi

if ! node "${PREFLIGHT_SCRIPT}" "${PREFLIGHT_ARGS[@]}"; then
  exit 1
fi

mkdir -p "${STATE_DIR}/factory/evidence" "${STATE_DIR}/factory/snapshots"

if [[ "${SKIP_INSTALL}" -eq 0 ]]; then
  if [[ "${JSON_OUTPUT}" -eq 0 ]]; then
    echo ""
    echo "Installing workspace dependencies in ${REPO_ROOT}..."
  fi
  (cd "${REPO_ROOT}" && pnpm install --frozen-lockfile)
fi

if [[ "${JSON_OUTPUT}" -eq 0 ]]; then
  cat <<EOF

Software Factory B2 starter installation complete.

State directory: ${STATE_DIR}

Next steps (see docs/factory/b2/install-guide.md):
  1. Export FACTORY_STATE_DIR="${STATE_DIR}"
  2. Verify the React Web preset (docs/factory/b2/presets/react-web-vite.preset.json)
  3. Verify the Expo iOS Simulator preset (docs/factory/b2/presets/expo-ios-blank.preset.json)
  4. Optional: configure Apple signing + EXPO_TOKEN and re-run with --preflight-only --require-device-preview
EOF
fi
