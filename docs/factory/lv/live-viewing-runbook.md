# Optional Release — Live Viewing Operational & Security Runbook (`LV-1`–`LV-5`)

> **Governance Status:** `LOCAL_ONLY` — Autonomous unit, integration, and Chromium browser tests verify local invariants only. Real WAN/TURN relay latency trials, real macOS/Linux/Windows OS screen-capture hardware drills (permission loss, sleep/lock, source change), and independent Gate Signer (`§ 3.8`) sign-off remain `PENDING_EXTERNAL`. No milestone or release gate is claimed as passed by this document.

---

## 1. Scope & Non-Blocking Guarantee (`LV-5`)

Live Viewing is an **Optional Release** feature providing ambient, viewer-only visual observation of active runs.

- **Off by Default Per Project:** Every project defaults to `LiveViewingProjectSetting.enabled === false`. While disabled:
  - The browser UI renders a calm `"Live viewing is off for this project"` state and opens **zero** session queries or HTTP stream connections.
  - Server endpoints reject grant issuance and session starts with `FactoryLiveViewingError(reason: "disabled_by_project")`.
- **Zero Dependency From Core Gates (`A`–`F`):** Core factory execution, steering, verification (`B2`), isolation (`C1`), workflows (`D`), governance (`E`), and scoped memory/improvement (`F`) have zero runtime dependency on Live Viewing. Live Viewing can be omitted or disabled at any time without affecting core run completion or gate verdicts.
- **Instant Per-Project Rollback:** Authorized project administrators (`owner`, `operator`, `workflow_admin`) can disable Live Viewing for a single project immediately via `factory.liveViewing.setProjectEnabled({ projectId, enabled: false })` or the viewer panel toggle:
  1. Persists `enabled: false` for `projectId` without altering any other project.
  2. Broadcasts a `project_disabled` event through `LiveViewingPolicyPort.subscribeRevocations`.
  3. Terminates all active viewing sessions for `projectId` immediately and returns `terminatedSessionCount`.
  4. Re-enabling requires an explicit administrator action (`enabled: true`) and fresh short-lived viewer grants.

---

### Sharing a window or display

1. Open **Ambient Live Viewing** on a request with a linked workflow run. An owner, operator or workflow admin enables viewing and uses **Manage viewers for this run** to allow the recipient’s authenticated viewer ID.
2. The recipient opens the same run, selects a route, gives consent and starts watching. Direct delivery goes through the Factory server. Relayed delivery additionally sends each JPEG through the [configured HTTPS receiver](../../../scripts/factory/lv/relay/README.md) and back to the server for verification. Both services can read the images. This is an HTTP relay, separate from TURN. Missing relay configuration blocks relayed delivery.
3. On the host, select **Find viewers**, verify each viewer ID, route and session suffix, then select up to 16 waiting sessions and choose a source once. The server distributes each upload to the selected sessions. **Find more viewers** adds recipients during a share. **Remove** stops one session while the others continue. Server acknowledgement does not prove a person is watching. Use the desktop app or a supported browser on HTTPS or localhost. Choose a disposable window for testing. Sharing a display can expose notifications and other windows. The stream carries up to two JPEGs per second at up to 1280 × 720, without audio or input control.
4. Recipients can select **Add view** for up to four independent sessions on a run. Give consent for each one and tell the host which session suffix to select. Closing one tile leaves other sessions connected.
5. Select **Stop sharing** before changing sources. Closing the panel stops local capture. If the stop request is lost, the server expires the publisher after 30 seconds of inactivity on the next evaluation. Start a new session with fresh consent and choose a source again. Revoke run access to prevent new sessions.

For a local drill with Playwright Chromium installed, run `cd scripts && FACTORY_TEST_TAB_CAPTURE=1 pnpm exec vp test run factory/lv/` from the checkout. The fixture selects a synthetic tab, decodes red and blue images and verifies track shutdown. It replays those images through authenticated loopback handlers using test identities and checks exact viewer bytes, disconnects and retirement. Timing excludes capture and rendering. This does not qualify a physical display, cross-machine connection or external relay.

## 2. Viewer-Only & Grant Security Model (`LV-1`)

### 2.1 Per-Run Viewer Authorization & Short-Lived Single-Use Grants

1. **Run-Scoped Authorization:** Before issuing a media grant, `LiveViewingPolicyPort` verifies that the project has Live Viewing enabled (`LV-5`) and that the requesting `viewerId` is authorized for `(projectId, runId)`. Unauthorized viewers are rejected with `viewer_not_authorized_for_run`.
2. **Short-Lived Single-Use HMAC Grants:** `factory.liveViewing.issueViewerGrant` issues a `LiveViewingGrant` bound strictly to `(projectId, runId, viewerId, networkPath)` with `viewerOnly: true`:
   - Default TTL: `60_000 ms` (`60 s`); maximum TTL: `300_000 ms` (`300 s`).
   - Single-use consumption: starting a session consumes the grant atomically (`usedAtMs`); replay attempts fail with `grant_already_used`.
   - Expired or tampered tokens fail with `grant_expired` or `grant_invalid`.
3. **No Plaintext Secret Persistence or DOM Exposure:**
   - Raw `accessToken` strings are NEVER persisted in plaintext in SQLite (only cryptographic digest / HMAC verification material is stored).
   - Browser UI components (`LiveViewingViewerPanel`) NEVER render, reflect, or embed raw `accessToken` strings in DOM text, data attributes, or logs; only safe grant metadata (`grantId`, `networkPath`, `expiresAtMs`) is displayed.

### 2.2 Immediate Mid-Stream Revocation

1. An operator or project owner invokes `factory.liveViewing.revokeViewer({ projectId, runId?, viewerId, reason? })`.
2. `LiveViewingPolicyPort` marks matching unconsumed grants revoked (`revokedGrantCount`) and fans out a `viewer_revoked` event to active stream managers.
3. Matching active sessions transition immediately to `state: "revoked"` (`terminatedSessionCount`), close active stream transport, and emit an immutable audit record.
4. The browser panel clears live playback immediately, displays the `"Viewer access revoked"` alert banner (`data-lv-state="revoked"`), and preserves the non-media Run Activity Panel.

### 2.3 Strict Viewer-Only Input Rejection

- **Browser UI Layer:** The media viewport renders an explicit `"Viewer-only"` badge and non-interactive `<img>` element (`tabIndex={-1}`, `draggable={false}`, `pointer-events-none`, zero keyboard/mouse/pointer/touch input forwarding handlers).
- **Server & HTTP Gateway Layer:** Any viewer attempt to submit keyboard, pointer, click, or control input against a live-viewing session is rejected with HTTP `403` and `FactoryLiveViewingError(reason: "viewer_input_forbidden")`.

---

## 3. Network Paths & `§ 3.8` Latency Measurement Recipe (`LV-2`)

Live Viewing supports two independent delivery paths that MUST be measured, aggregated, and reported separately:

- `local`: Delivery through the connected Factory server without an additional media relay.
- `relayed`: An authenticated HTTPS media round trip before delivery through the Factory server. The separate WAN/TURN qualification remains open.

### 3.1 Measurement Protocol (`LiveViewingRelayPort.measurePathLatency`)

| Parameter                | Requirement                                                                                                                                                             |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Independent path runs    | Measure `local` and `relayed` separately; NEVER combine samples across paths into one p95                                                                               |
| Minimum sample count     | `>= 100` included samples per path (`includedSamples >= 100`)                                                                                                           |
| Latency target           | Nearest-rank `p95 < 3000 ms` (`LIVE_VIEWING_TRIAL_TARGET_P95_MS = 3000`) on each path                                                                                   |
| Clock offset calibration | Measure and record per-session `clockOffsetMs` before computing `latencyMs = displayedFrameAtMs - visibleActionAtMs - clockOffsetMs`                                    |
| Exclusion accounting     | Every excluded trial MUST set `excluded: true`, specify a non-empty `exclusionReason`, and increment `excludedCount` and `exclusionsByReason[reason]` (no silent drops) |
| Miss trace reporting     | Every included sample with `latencyMs >= targetP95Ms` MUST be recorded with its `traceId` in `misses` (`missCount = misses.length`)                                     |

### 3.2 Nearest-Rank p95 Definition

Given `N` sorted non-excluded latency samples `L[1] <= L[2] <= ... <= L[N]`:

```text
rank = ceil(0.95 * N)
p95Ms = L[rank]
passed = (includedSamples >= 100) && (p95Ms < targetP95Ms)
```

---

## 4. Failure-State Catalog & Fallback Behavior (`LV-3`, `LV-4`)

### 4.1 Complete Stream Lifecycle & Named Failure States

| `LiveViewingStreamState`  | ARIA Role | UI Banner Heading                      | Live Viewport              | Fallback & Recovery Behavior                                                                                                                                                                                        |
| ------------------------- | --------- | -------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `active`                  | `status`  | Live stream active                     | Active viewer-only `<img>` | Normal ambient frame updates; Activity Panel visible                                                                                                                                                                |
| `lost_capture_permission` | `alert`   | Capture permission lost                | Stopped                    | Renders **Last timestamped frame** (`Fallback · Not live`) + Activity Panel until OS permission is restored                                                                                                         |
| `source_asleep`           | `alert`   | Capture host asleep                    | Stopped                    | Renders **Last timestamped frame** (`Fallback · Not live`) + Activity Panel until host wakes                                                                                                                        |
| `reconnecting`            | `status`  | Reconnecting live stream               | Stopped                    | Renders **Last timestamped frame** (`Fallback · Not live`) + Activity Panel while transport reconnects                                                                                                              |
| `source_change_stopped`   | `alert`   | Stream stopped: capture source changed | Hard stopped               | Blocks all frames from `pendingCaptureSourceId`; shows `"Authorize New Source"` action for authorized operators; fallback card shows only the last frame from `authorizedCaptureSourceId` (if any) + Activity Panel |
| `frozen_not_updating`     | `alert`   | **Not updating**                       | Static frame with warning  | Displays `repeatedFrameCount` and `lastChangedFrameAtMs`; Activity Panel remains visible                                                                                                                            |
| `disconnected_fallback`   | `alert`   | Stream disconnected — showing fallback | Stopped                    | Renders **Last timestamped frame** (`Fallback · Not live`) + Activity Panel                                                                                                                                         |
| `revoked`                 | `alert`   | Viewer access revoked                  | Cleared immediately        | Clears both live and fallback frame playback; displays `endReason`; Activity Panel remains readable                                                                                                                 |
| `disabled_by_project`     | `status`  | Live viewing is off for this project   | None                       | Zero active stream connections; admin toggle to re-enable                                                                                                                                                           |

### 4.2 Capture-Source Change Hard Stop (`source_change_stopped`)

The built-in publisher ends the session when the track ends, mutes or signals a source change. The recipient needs a fresh session. A session’s source ID identifies the host selection slot and contains no native window title or hardware identifier. The following rules apply to integrations that report a pending source explicitly.

1. If the capture host reports a display, window or target switch (`capture_source_changed`), the server transitions the session immediately to `source_change_stopped` and records `pendingCaptureSourceId`.
2. Any incoming frames tagged with `pendingCaptureSourceId` are rejected with `source_change_requires_authorization` and are NEVER rendered in the viewer UI.
3. Playback resumes ONLY after an authorized operator (`owner`, `operator`, `workflow_admin`) explicitly invokes `factory.liveViewing.authorizeCaptureSource({ sessionId, captureSourceId })` (or clicks `"Authorize New Source"` in the panel).

### 4.3 Frozen-Stream Detection (`frozen_not_updating`)

- When `DEFAULT_STATIC_FRAME_THRESHOLD` (`3`) or more consecutive frames share an identical `contentSha256`, the session transitions to `frozen_not_updating` with `isFrozen: true`, incrementing `repeatedFrameCount` while preserving `lastChangedFrameAtMs`.
- The viewer panel renders an explicit **"Not updating"** alert banner displaying `repeatedFrameCount` and the UTC timestamp of `lastChangedFrameAtMs`.

### 4.4 `LV-4` Fallback Preservation & B2 Verification Boundary

Whenever a stream drops or degrades (`reconnecting`, `disconnected_fallback`, `lost_capture_permission`, `source_asleep`, `source_change_stopped`), the panel guarantees two intact fallbacks:

1. **Last Timestamped Frame Card (`data-testid="lv-last-frame-fallback"`):**
   - Explicitly badged `"Fallback · Not live"`.
   - Displays exact UTC `capturedAtMs`, `frameSeq`, `contentSha256` prefix, capture dimensions, and `captureSourceId`.
   - Never displays a frame captured from an unauthorized `pendingCaptureSourceId`.
2. **Run Activity Panel (`data-testid="lv-activity-panel"`, `activityPanelPreserved: true`):**
   - Continues displaying timestamped run activity entries cleanly regardless of stream health.

> **Strict `B2` Verification Boundary:** Live-viewing frames (`LiveViewingFrameMeta`) are strictly **ambient-only** observability aids. They are NEVER verification proof, NEVER admitted as `B2` evidence artifacts, and NEVER used to justify passing a quality or release gate.

---

## 5. Control & Transport Surface Reference

### 5.1 WebSocket RPC Methods (`FACTORY_LIVE_VIEWING_WS_METHODS`)

| Method                                       | Kind    | Purpose                                                                    |
| -------------------------------------------- | ------- | -------------------------------------------------------------------------- |
| `factory.liveViewing.getProjectSetting`      | Query   | Read per-project opt-in status (`LV-5`)                                    |
| `factory.liveViewing.setProjectEnabled`      | Command | Enable or immediately disable Live Viewing per project (`LV-5`)            |
| `factory.liveViewing.issueViewerGrant`       | Command | Issue a short-lived single-use viewer-only grant (`LV-1`)                  |
| `factory.liveViewing.revokeViewer`           | Command | Revoke viewer grants and terminate active sessions immediately (`LV-1`)    |
| `factory.liveViewing.startSession`           | Command | Consume a single-use grant and start a viewer-only session (`LV-1`)        |
| `factory.liveViewing.authorizeCaptureSource` | Command | Explicitly authorize a pending capture source after source change (`LV-3`) |
| `factory.liveViewing.reportStreamEvent`      | Command | Report capture/transport lifecycle events (`LV-3`, `LV-4`)                 |
| `factory.liveViewing.getSessionState`        | Query   | Read the current `LiveViewingSessionView` snapshot                         |

### 5.2 HTTP Gateway Endpoints (`FACTORY_LIVE_VIEWING_HTTP_PREFIX`)

All endpoints under `/api/factory/live-viewing` enforce `Cache-Control: private, no-store` and `X-Content-Type-Options: nosniff`:

- `GET /api/factory/live-viewing/sessions/:sessionId/stream` — Viewer-only ambient media stream.
- `GET /api/factory/live-viewing/publishable?projectId=…&runId=…` lists waiting recipients for authorized hosts.
- `POST /api/factory/live-viewing/sessions/:sessionId/frames` and `POST /api/factory/live-viewing/sessions/:sessionId/stop` use the same publisher UUID and authenticated host.
- `GET /api/factory/live-viewing/sessions/:sessionId/last-frame` — Last authorized timestamped fallback frame (`LV-4`).
- `GET /api/factory/live-viewing/sessions/:sessionId/state` — Current session state snapshot.
- Any viewer input submission endpoint returns HTTP `403` (`viewer_input_forbidden`).

---

## 6. `§ 3.8` External Sign-Off Checklist (`PENDING_EXTERNAL`)

| Check ID   | Requirement                                                                                                                                                                                                   | Required Evidence                                            | Status             | Signer |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------ | ------ |
| `LV-EXT-1` | Real WAN/TURN relay latency trials (`>= 100` `local` + `>= 100` `relayed` samples measured independently, nearest-rank `p95 < 3000 ms`, session `clockOffsetMs`, exclusion counts, and miss `traceId` report) | Sanitized `LiveViewingPathMeasurement` JSON bundle + SHA-256 | `PENDING_EXTERNAL` |        |
| `LV-EXT-2` | Real macOS Screen Recording permission revocation and recovery drill (`lost_capture_permission` banner + `LV-4` fallback)                                                                                     | Operator drill log + sanitized state trace                   | `PENDING_EXTERNAL` |        |
| `LV-EXT-3` | Real Linux and Windows OS screen-capture permission, host sleep/lock (`source_asleep`), and monitor/window switch (`source_change_stopped` hard stop + re-authorization) hardware drills                      | Cross-OS drill log + sanitized state traces                  | `PENDING_EXTERNAL` |        |
| `LV-EXT-4` | Real mid-stream viewer revocation (`LV-1`) and per-project disable rollback (`LV-5`) verified against active browser sessions                                                                                 | Audit log sequence IDs + session termination counts          | `PENDING_EXTERNAL` |        |
| `LV-EXT-5` | Frozen/static frame `"Not updating"` labeling (`LV-3`) and stream-drop fallback preserving last timestamped frame + Run Activity Panel (`LV-4`) verified in live pilot                                        | Sanitized session snapshots + operator verification notes    | `PENDING_EXTERNAL` |        |
| `LV-EXT-6` | Independent Gate Signer (`§ 3.8`) review of sanitized Optional Release evidence bundle confirming non-blocking core gate isolation                                                                            | Signed gate log                                              | `PENDING_EXTERNAL` |        |
