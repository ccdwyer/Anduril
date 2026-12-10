# C1-7 Linux React-Web Worker Setup Guide

This guide documents how to provision, enroll, verify, and operate a **Linux React-Web worker** in a Milestone C1 shared machine fleet.

## Capability Contract (Web-Only Guardrail)

A Linux worker advertises **strictly web-only capabilities**:

```json
["os.linux", "browser.chromium", "node.build"]
```

- A Linux worker **must never** advertise `ios.simulator`, `xcode.build`, or `os.macos`.
- Both `WorkerAgent.enroll` and `scripts/factory/c1/worker/enroll-worker.sh` reject any Linux configuration that includes iOS/macOS capabilities.
- If all Linux web workers are drained or revoked, web jobs wait visibly in `scheduler_slot` wait rather than silently falling back onto an incompatible host.

## Prerequisites (Debian / Ubuntu)

Install Node.js 25+, pnpm, Xvfb, Chromium, and clipboard/font packages:

```bash
sudo apt-get update
sudo apt-get install -y \
  xvfb \
  chromium \
  xclip \
  fonts-liberation \
  libnss3 \
  libatk-bridge2.0-0 \
  libgtk-3-0 \
  libgbm1
```

Verify the display and capability profile without mutating host state:

```bash
./scripts/factory/c1/worker/linux-web-display.sh --check
./scripts/factory/c1/worker/linux-web-display.sh --capabilities
```

## Enrollment & State Directory

Prepare the enrollment manifest (uses `$XDG_STATE_HOME/software-factory/worker` or `$HOME/.local/state/software-factory/worker` by default with `0700` permissions):

```bash
./scripts/factory/c1/worker/enroll-worker.sh \
  --coordinator-url "https://<coordinator-host>:3773" \
  --os linux \
  --interactive-slots 1 \
  --headless-slots 2 \
  --labels "pool=linux-web,region=us-east"
```

Pass `--allowed-projects "project-alpha"` when running in `one_worker_per_project` fallback mode.

## Systemd Service Setup

Create a dedicated non-login service user (`factory-worker`) and two systemd units (display + worker agent).

### 1. Xvfb Display Unit (`/etc/systemd/system/factory-web-display.service`)

```ini
[Unit]
Description=Software Factory C1 Linux Xvfb Display
After=network-online.target

[Service]
Type=simple
User=factory-worker
Environment=FACTORY_XVFB_DISPLAY=:99
Environment=FACTORY_XVFB_RESOLUTION=1440x900x24
Environment=FACTORY_STATE_DIR=/var/lib/software-factory/linux-web
ExecStart=/usr/bin/Xvfb :99 -screen 0 1440x900x24 -nolisten tcp
ExecStopPost=/opt/software-factory/scripts/factory/c1/worker/linux-web-display.sh --teardown --state-dir /var/lib/software-factory/linux-web
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

### 2. Worker Agent Unit (`/etc/systemd/system/factory-worker-agent.service`)

```ini
[Unit]
Description=Software Factory C1 Linux React-Web Worker Agent
After=network-online.target factory-web-display.service
Requires=factory-web-display.service

[Service]
Type=simple
User=factory-worker
Environment=DISPLAY=:99
Environment=FACTORY_COORDINATOR_URL=https://<coordinator-host>:3773
Environment=FACTORY_STATE_DIR=/var/lib/software-factory/worker
Environment=FACTORY_ISOLATION_ROOT=/var/lib/software-factory/isolation
ExecStart=/usr/bin/node /opt/software-factory/apps/server/dist/worker-agent.mjs
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

Enable and start both services:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now factory-web-display.service factory-worker-agent.service
```

## Verification & B2 Web Parity Checklist

Before signing off C1-7 on a real Linux host:

1. Confirm `linux-web-display.sh --capabilities` outputs `["os.linux","browser.chromium","node.build"]`.
2. Confirm the worker appears in `FleetStatusPanel` as `active` with `os: linux` and zero iOS capabilities.
3. Run the C1-5 cross-project suite on the host:
   ```bash
   node scripts/factory/c1/drills/cross-project-suite.ts --os linux
   ```
4. Execute the B2 React-Web seeded verification suite (`10 + 10` web cases) on the Linux worker and confirm identical verdicts to macOS.
5. Verify rollback: drain or revoke the Linux worker in `WorkerAdminDrawer` and confirm queued Linux-only web jobs wait visibly in `scheduler_slot` wait instead of silently falling back to a Mac.
