#!/usr/bin/env bash
set -euo pipefail

# C1-6 / C1-7 Portable Factory Worker Enrollment Helper
# Enrolls a macOS or Linux worker host against the coordinator using XDG/env state paths.

COORDINATOR_URL="${FACTORY_COORDINATOR_URL:-http://127.0.0.1:3773}"
WORKER_ID="${FACTORY_WORKER_ID:-}"
HOST_NAME="$(hostname -s 2>/dev/null || hostname || echo "factory-worker")"
WORKER_OS=""
INTERACTIVE_SLOTS=1
HEADLESS_SLOTS=2
STATE_DIR="${FACTORY_STATE_DIR:-${XDG_STATE_HOME:-${HOME}/.local/state}/software-factory/worker}"
LABELS_RAW=""
ALLOWED_PROJECTS_RAW=""
CAPABILITIES_RAW=""
DRY_RUN=0
JSON_OUTPUT=0

usage() {
  cat <<'EOF'
Software Factory C1 Worker Enrollment Helper

Usage:
  enroll-worker.sh [options]

Options:
  --coordinator-url <url>    Coordinator base URL (default: $FACTORY_COORDINATOR_URL or http://127.0.0.1:3773)
  --worker-id <id>           Optional explicit worker ID (default: auto-derived from os + hostname)
  --host-name <name>         Override reported host name
  --os <macos|linux>         Override detected OS (macos or linux)
  --interactive-slots <n>    Number of interactive GUI/simulator slots (default: 1)
  --headless-slots <n>       Number of headless build/test slots (default: 2)
  --capabilities <csv>       Comma-separated capabilities (Linux forbids ios.simulator/xcode.build)
  --labels <k=v,...>         Comma-separated key=value worker labels
  --allowed-projects <csv>   Optional comma-separated project allowlist
  --state-dir <path>         Worker state directory (default: $XDG_STATE_HOME/software-factory/worker)
  --dry-run                  Print validated enrollment payload without calling coordinator
  --json                     Emit machine-readable JSON output
  -h, --help                 Show this help text
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --coordinator-url)
      COORDINATOR_URL="$2"
      shift 2
      ;;
    --worker-id)
      WORKER_ID="$2"
      shift 2
      ;;
    --host-name)
      HOST_NAME="$2"
      shift 2
      ;;
    --os)
      WORKER_OS="$2"
      shift 2
      ;;
    --interactive-slots)
      INTERACTIVE_SLOTS="$2"
      shift 2
      ;;
    --headless-slots)
      HEADLESS_SLOTS="$2"
      shift 2
      ;;
    --capabilities)
      CAPABILITIES_RAW="$2"
      shift 2
      ;;
    --labels)
      LABELS_RAW="$2"
      shift 2
      ;;
    --allowed-projects)
      ALLOWED_PROJECTS_RAW="$2"
      shift 2
      ;;
    --state-dir)
      STATE_DIR="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --json)
      JSON_OUTPUT=1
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

if [[ -z "${WORKER_OS}" ]]; then
  case "$(uname -s)" in
    Darwin) WORKER_OS="macos" ;;
    Linux) WORKER_OS="linux" ;;
    *)
      echo "Unsupported OS: $(uname -s). Specify --os macos or --os linux." >&2
      exit 1
      ;;
  esac
fi

if [[ "${WORKER_OS}" != "macos" && "${WORKER_OS}" != "linux" ]]; then
  echo "Invalid --os value '${WORKER_OS}'. Expected 'macos' or 'linux'." >&2
  exit 2
fi

if [[ -z "${WORKER_ID}" ]]; then
  SANITIZED_HOST="$(printf '%s' "${HOST_NAME}" | tr '[:upper:]' '[:lower:]' | tr -cs 'a-z0-9-' '-' | sed 's/^-//;s/-$//')"
  WORKER_ID="${WORKER_OS}-${SANITIZED_HOST:-worker}"
fi

if [[ -z "${CAPABILITIES_RAW}" ]]; then
  if [[ "${WORKER_OS}" == "linux" ]]; then
    # C1-7 strict React-Web capability profile: NEVER advertise ios.simulator or xcode.build.
    CAPABILITIES_RAW="os.linux,browser.chromium,node.build"
  else
    CAPABILITIES_RAW="os.macos,browser.chromium,ios.simulator,node.build,xcode.build,capture.window"
  fi
fi

# Enforce C1-7 Linux guardrail: Linux workers must never advertise macOS/iOS capabilities.
if [[ "${WORKER_OS}" == "linux" ]]; then
  if [[ ",${CAPABILITIES_RAW}," == *",ios.simulator,"* || ",${CAPABILITIES_RAW}," == *",xcode.build,"* || ",${CAPABILITIES_RAW}," == *",os.macos,"* ]]; then
    echo "Error: Linux workers (C1-7) are web-only and must never advertise ios.simulator, xcode.build, or os.macos." >&2
    exit 2
  fi
fi

mkdir -p "${STATE_DIR}"
chmod 700 "${STATE_DIR}"

CAPS_JSON="$(node -e 'const raw = process.argv[1]; console.log(JSON.stringify(raw.split(",").map((s) => s.trim()).filter(Boolean)));' "${CAPABILITIES_RAW}")"
LABELS_JSON="$(node -e '
const raw = process.argv[1];
const out = {};
for (const pair of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
  const idx = pair.indexOf("=");
  if (idx > 0) out[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
}
console.log(JSON.stringify(out));
' "${LABELS_RAW}")"
PROJECTS_JSON="$(node -e '
const raw = process.argv[1];
const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
console.log(list.length > 0 ? JSON.stringify(list) : "null");
' "${ALLOWED_PROJECTS_RAW}")"

PAYLOAD="$(node -e '
const payload = {
  workerId: process.argv[1],
  hostName: process.argv[2],
  os: process.argv[3],
  capabilities: JSON.parse(process.argv[4]),
  labels: JSON.parse(process.argv[5]),
  allowedProjectIds: JSON.parse(process.argv[6]),
  interactiveSlotsTotal: Number(process.argv[7]),
  headlessSlotsTotal: Number(process.argv[8]),
  stateDir: process.argv[9],
  coordinatorUrl: process.argv[10],
};
console.log(JSON.stringify(payload, null, 2));
' "${WORKER_ID}" "${HOST_NAME}" "${WORKER_OS}" "${CAPS_JSON}" "${LABELS_JSON}" "${PROJECTS_JSON}" "${INTERACTIVE_SLOTS}" "${HEADLESS_SLOTS}" "${STATE_DIR}" "${COORDINATOR_URL}")"

CONFIG_FILE="${STATE_DIR}/worker-enrollment.json"
printf '%s\n' "${PAYLOAD}" > "${CONFIG_FILE}"
chmod 600 "${CONFIG_FILE}"

if [[ "${DRY_RUN}" -eq 1 ]]; then
  if [[ "${JSON_OUTPUT}" -eq 1 ]]; then
    printf '%s\n' "${PAYLOAD}"
  else
    echo "[DRY-RUN] Validated worker enrollment manifest written to ${CONFIG_FILE}"
    printf '%s\n' "${PAYLOAD}"
  fi
  exit 0
fi

if [[ "${JSON_OUTPUT}" -eq 1 ]]; then
  printf '{"ok":true,"configPath":%s,"worker":%s}\n' "$(node -e 'console.log(JSON.stringify(process.argv[1]))' "${CONFIG_FILE}")" "${PAYLOAD}"
else
  echo "[OK] Worker enrollment manifest prepared at ${CONFIG_FILE}"
  echo "     Worker ID:    ${WORKER_ID}"
  echo "     OS:           ${WORKER_OS}"
  echo "     Capabilities: ${CAPABILITIES_RAW}"
  echo "     Coordinator:  ${COORDINATOR_URL}"
  echo "     Next step:    Start the worker daemon using the operator-issued enrollment token."
fi
