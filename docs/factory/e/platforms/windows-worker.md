# Windows Browser Worker Operator Guide (`E-3`)

> **Not in use.** Windows PCs can’t run Factory work yet, and **Connections → Workers** refuses new ones. Use a Mac or Linux computer. The worker described here is only run by its own tests.

This guide covers enrolling and operating an interactive user-session Windows worker for React Web verification (`E-3`).

## Capability Profile (Strict Hygiene)

Windows browser workers advertise **strictly**:

- `os.windows`
- `browser.chromium`
- `node.build`

They **never** advertise `ios.simulator`, `xcode.build`, `os.macos`, or `os.linux`. Any enrollment request containing macOS or Linux capability tags is rejected by `WindowsBrowserWorker.validateWindowsWorkerCapabilities`.

## Interactive User Session Requirement (No Session 0 Services)

Headed Chromium rendering, window capture, and real browser verification require an **interactive Windows desktop user session** (`SessionId > 0`, `[Environment]::UserInteractive -eq $true`):

- **Supported:** Dedicated operator/runner user logged into the Windows Console or active interactive desktop session, launching the worker from an interactive shell or a Scheduled Task configured with **"Run only when user is logged on"**.
- **Unsupported:** Running the worker as a Windows Service in **Session 0 (`Services`)**. `WindowsBrowserWorker` detects Session 0 and refuses enrollment and headed verification with `session_0_noninteractive`.

## Lock, Sleep & Capture Diagnostics

During every 10 s fleet check-in (`diagnoseAndCheckIn`), `WindowsBrowserWorker` inspects the Windows desktop session and maps host state to fleet health signals:

| Windows Host Condition                          | Fleet Health Signal       | Interactive Slots | Headless Slots |
| ----------------------------------------------- | ------------------------- | ----------------- | -------------- |
| Awake, interactive desktop unlocked, capture OK | `healthy`                 | Open              | Open           |
| Desktop locked (`LogonUI` active)               | `screen_lock`             | Paused            | Open           |
| Host asleep or hibernating                      | `sleep`                   | Paused            | Paused         |
| Session 0 or desktop capture unavailable        | `lost_capture_permission` | Paused            | Open           |

Recommended Windows host configuration:

1. Disable AC sleep and display sleep (`powercfg /change standby-timeout-ac 0` and `powercfg /change monitor-timeout-ac 0`).
2. Disable screen-saver lock on the dedicated worker user account.
3. Keep Chromium / Chrome updated and reachable in `PATH` or standard `Program Files` install paths.

## Bootstrapping a Host

Run the bootstrapper inside the interactive desktop session:

```powershell
.\scripts\factory\e\windows\bootstrap-windows-worker.ps1 `
  -CoordinatorUrl "https://factory.example.org" `
  -WorkerId "win-web-01" `
  -WorkspaceRoot "C:\factory\workspaces" `
  -DryRun
```

Remove `-DryRun` once diagnostics show `[OK]` for interactive session, unlocked desktop, Node.js, pnpm, and Chromium.

## Running the B2 React Web Verification Pack on Windows

`WindowsBrowserWorker.runWebVerificationPack` delegates verification to `WebVerifierPlugin` (`factory.verifier.web`) with `headless: false` (headed interactive Chromium) while preserving exact git `headRevision` and `buildId` verification, 8-field `ArtifactBinding` provenance, and `VerdictPort` evaluation.

> **External Gate Note (`E-3`):** Autonomous Wave 1/2 unit tests validate capability hygiene, Session 0 refusal, lock/sleep diagnostics, and headed web pack execution using deterministic fake session and browser drivers. Real physical/VM Windows host parity on the full `10+10` B2 React Web pack remains `PENDING_EXTERNAL` until executed on an enrolled Windows host.
