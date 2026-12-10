#!/usr/bin/env bash
set -euo pipefail

# C1-7 Linux React-Web Display & Chromium Bootstrapper
# Starts an isolated Xvfb virtual framebuffer and prepares a 0700 Chromium profile directory.
# Advertises STRICTLY web-only capabilities: ["os.linux", "browser.chromium", "node.build"].
# NEVER advertises ios.simulator or xcode.build.

DISPLAY_NUM="${FACTORY_XVFB_DISPLAY:-:99}"
RESOLUTION="${FACTORY_XVFB_RESOLUTION:-1440x900x24}"
STATE_DIR="${FACTORY_STATE_DIR:-${XDG_STATE_HOME:-${HOME}/.local/state}/software-factory/linux-web}"
PROFILE_DIR="${STATE_DIR}/browser-profile"
PID_FILE="${STATE_DIR}/xvfb.pid"
XAUTH_FILE="${STATE_DIR}/Xauthority"
CHROMIUM_BIN="${FACTORY_CHROMIUM_BIN:-}"
ACTION="start"
DRY_RUN=0

readonly WEB_ONLY_CAPABILITIES_JSON='["os.linux","browser.chromium","node.build"]'

usage() {
  cat <<'EOF'
Software Factory C1-7 Linux React-Web Display Bootstrapper

Usage:
  linux-web-display.sh [options]

Options:
  --display <display>        Xvfb display number (default: :99)
  --resolution <WxHxD>       Virtual framebuffer resolution (default: 1440x900x24)
  --state-dir <path>         State directory for Xvfb PID & 0700 Chromium profile
  --chromium-bin <path>      Explicit Chromium/Chrome binary path
  --capabilities             Print strict web-only capability JSON and exit
  --check                    Check Xvfb and Chromium availability without starting
  --teardown                 Stop Xvfb and wipe browser profile + temp files
  --dry-run                  Print bootstrap plan without launching Xvfb
  -h, --help                 Show this help text
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --display)
      DISPLAY_NUM="$2"
      shift 2
      ;;
    --resolution)
      RESOLUTION="$2"
      shift 2
      ;;
    --state-dir)
      STATE_DIR="$2"
      PROFILE_DIR="${STATE_DIR}/browser-profile"
      PID_FILE="${STATE_DIR}/xvfb.pid"
      XAUTH_FILE="${STATE_DIR}/Xauthority"
      shift 2
      ;;
    --chromium-bin)
      CHROMIUM_BIN="$2"
      shift 2
      ;;
    --capabilities)
      ACTION="capabilities"
      shift
      ;;
    --check)
      ACTION="check"
      shift
      ;;
    --teardown)
      ACTION="teardown"
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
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

detect_chromium() {
  if [[ -n "${CHROMIUM_BIN}" && -x "${CHROMIUM_BIN}" ]]; then
    printf '%s' "${CHROMIUM_BIN}"
    return 0
  fi
  for candidate in chromium chromium-browser google-chrome google-chrome-stable; do
    if command -v "${candidate}" >/dev/null 2>&1; then
      command -v "${candidate}"
      return 0
    fi
  done
  return 1
}

if [[ "${ACTION}" == "capabilities" ]]; then
  printf '%s\n' "${WEB_ONLY_CAPABILITIES_JSON}"
  exit 0
fi

if [[ "${ACTION}" == "teardown" ]]; then
  if [[ -f "${PID_FILE}" ]]; then
    XVFB_PID="$(cat "${PID_FILE}")"
    if [[ -n "${XVFB_PID}" ]] && kill -0 "${XVFB_PID}" 2>/dev/null; then
      kill "${XVFB_PID}" 2>/dev/null || true
    fi
    rm -f "${PID_FILE}"
  fi
  rm -rf "${PROFILE_DIR}" "${STATE_DIR}/tmp"
  rm -f "${XAUTH_FILE}"
  printf '{"ok":true,"action":"teardown","display":%s,"profileWiped":true,"xauthWiped":true,"capabilities":%s}\n' \
    "\"${DISPLAY_NUM}\"" "${WEB_ONLY_CAPABILITIES_JSON}"
  exit 0
fi

HAS_XVFB=0
if command -v Xvfb >/dev/null 2>&1; then
  HAS_XVFB=1
fi

FOUND_CHROMIUM="$(detect_chromium || true)"
HAS_CHROMIUM=0
if [[ -n "${FOUND_CHROMIUM}" ]]; then
  HAS_CHROMIUM=1
fi

if [[ "${ACTION}" == "check" || "${DRY_RUN}" -eq 1 ]]; then
  printf '{"ok":%s,"display":%s,"resolution":%s,"xvfbAvailable":%s,"chromiumAvailable":%s,"chromiumBin":%s,"profileDir":%s,"xauthFile":%s,"capabilities":%s}\n' \
    "$([[ "${HAS_XVFB}" -eq 1 && "${HAS_CHROMIUM}" -eq 1 ]] && echo "true" || echo "false")" \
    "\"${DISPLAY_NUM}\"" \
    "\"${RESOLUTION}\"" \
    "$([[ "${HAS_XVFB}" -eq 1 ]] && echo "true" || echo "false")" \
    "$([[ "${HAS_CHROMIUM}" -eq 1 ]] && echo "true" || echo "false")" \
    "$([[ -n "${FOUND_CHROMIUM}" ]] && echo "\"${FOUND_CHROMIUM}\"" || echo "null")" \
    "\"${PROFILE_DIR}\"" \
    "\"${XAUTH_FILE}\"" \
    "${WEB_ONLY_CAPABILITIES_JSON}"
  exit 0
fi

if [[ "${HAS_XVFB}" -ne 1 ]]; then
  echo "Error: Xvfb is not installed. Install xvfb (e.g. sudo apt-get install -y xvfb)." >&2
  exit 1
fi

if [[ "${HAS_CHROMIUM}" -ne 1 ]]; then
  echo "Error: Chromium binary not found. Install chromium or pass --chromium-bin." >&2
  exit 1
fi

mkdir -p "${STATE_DIR}" "${PROFILE_DIR}" "${STATE_DIR}/tmp"
chmod 700 "${STATE_DIR}" "${PROFILE_DIR}" "${STATE_DIR}/tmp"

generate_xauth_cookie() {
  if command -v mcookie >/dev/null 2>&1; then
    mcookie
  elif command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 16
  else
    od -An -tx1 -N16 /dev/urandom | tr -d ' \n'
  fi
}

prepare_xauthority() {
  rm -f "${XAUTH_FILE}"
  umask 077
  : > "${XAUTH_FILE}"
  chmod 0600 "${XAUTH_FILE}"
  local cookie
  cookie="$(generate_xauth_cookie)"
  if command -v xauth >/dev/null 2>&1; then
    xauth -f "${XAUTH_FILE}" add "${DISPLAY_NUM}" MIT-MAGIC-COOKIE-1 "${cookie}" >/dev/null 2>&1
  else
    printf '%s\n' "${cookie}" > "${XAUTH_FILE}"
  fi
  chmod 0600 "${XAUTH_FILE}"
}

# Start Xvfb only if not already running for this PID file.
if [[ -f "${PID_FILE}" ]] && kill -0 "$(cat "${PID_FILE}")" 2>/dev/null; then
  XVFB_PID="$(cat "${PID_FILE}")"
else
  prepare_xauthority
  Xvfb "${DISPLAY_NUM}" -auth "${XAUTH_FILE}" -screen 0 "${RESOLUTION}" -nolisten tcp >/dev/null 2>&1 &
  XVFB_PID=$!
  printf '%s\n' "${XVFB_PID}" > "${PID_FILE}"
fi

printf '{"ok":true,"action":"start","display":%s,"resolution":%s,"xvfbPid":%s,"chromiumBin":%s,"profileDir":%s,"xauthFile":%s,"capabilities":%s}\n' \
  "\"${DISPLAY_NUM}\"" \
  "\"${RESOLUTION}\"" \
  "${XVFB_PID}" \
  "\"${FOUND_CHROMIUM}\"" \
  "\"${PROFILE_DIR}\"" \
  "\"${XAUTH_FILE}\"" \
  "${WEB_ONLY_CAPABILITIES_JSON}"
