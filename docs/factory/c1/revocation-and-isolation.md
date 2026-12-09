# C1 Revocation & OS Isolation Architecture (N10, C1-1, C1-5)

This document defines the Milestone C1 host isolation boundary, empirical fallback behavior, and honest worker revocation guarantees.

## 1. OS Isolation Model (N10 & C1-5)

A git worktree is **not** a security boundary. Milestone C1 enforces two complementary boundaries via `IsolationProbePort`:

### Headless Jobs (`poolKind: "headless"`)

- Assigned a dedicated per-project OS user (`factory-proj-<slug>`).
- Project workspace and home directories are created with strict `0700` permissions (`rwx------`).
- Credential and secret environment variables (`AWS_*`, `GITHUB_TOKEN`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `EXPO_TOKEN`, `SSH_AUTH_SOCK`, and any `*_TOKEN` / `*_SECRET` / `*_PASSWORD` / `*_API_KEY` variable) are scrubbed prior to launching project processes.
- Short-lived credentials are minted per-project by the coordinator and denied to workers whose `allowedProjectIds` exclude the project.

### Interactive Slots (`poolKind: "interactive"`)

- Leased exclusively to **one project at a time**.
- **Pre-lease clean boot:** `prepareProjectBoundary(projectId, "interactive")` removes stale browser profile directories, temp scratch, simulator scratch data, and clears clipboard before the lease starts.
- **Post-lease teardown:** `teardownInteractiveSlot(slotId)` wipes:
  1. Browser profile directory (`browser-profile/`)
  2. Simulator data (`xcrun simctl erase` on macOS when a simulator UDID is bound + `simulator-data/`)
  3. Host clipboard (`pbcopy` on macOS, `xclip`/`xsel` on Linux)
  4. Slot temporary directory (`tmp/`)
- If any teardown step fails or residue remains, `teardownInteractiveSlot` fails with `IsolationProbeError({ reason: "teardown_failed" })` so the slot is not quietly reused by another project.

### Empirical Host Probe & Automatic Fallback

`IsolationProbe.probeHost(os)` empirically verifies:

1. Non-interactive per-project OS user switching (`sudo -n -l` + `dscl` on macOS; `root` + `runuser` or `sudo -n -l` on Linux).
2. Strict `0700` directory creation, clipboard clear tooling, and simulator teardown tooling (`xcrun simctl` on macOS).

If **either** capability is unavailable on a host, `probeHost(os)` automatically recommends:

```text
isolationMode: "one_worker_per_project"
```

Operators pin single-project workers using `allowedProjectIds: ["<project-id>"]` so cross-project execution cannot occur on hosts without OS user switching.

## 2. Cross-Project Verification Suite (`R14`)

Run the cross-project isolation probe suite:

```bash
node scripts/factory/c1/drills/cross-project-suite.ts --os macos
node scripts/factory/c1/drills/cross-project-suite.ts --os linux
```

The suite launches concurrent `project-alpha` and `project-beta` workloads and actively tests:

- Filesystem `0700` traversal boundaries (both directions)
- Runtime environment and credential scrubbing
- Reused interactive slot browser cookies, simulator state, clipboard, and temp residue
- Loopback HTTP artifact and checkpoint bundle ACL enforcement (cross-project and revoked workers)

**Pass requirement (`R14`):** `0` cross-project accesses.

## 3. Honest Worker Revocation Guarantees (`C1-1`)

When an operator revokes a worker (`factory.fleet.revokeWorker`):

1. **Immediate server-side denial:**
   - The worker status transitions immediately to `revoked`.
   - Every active lease owned by the worker is immediately revoked; its monotonic `FactoryLeaseFence` is rejected by `OutboundDispatcher`, `ArtifactStore`, `CheckpointPort`, and `FactoryCoordinator`.
   - Future check-ins fail with `403 worker_revoked`.
   - Future short-lived credential minting and artifact/checkpoint bundle reads are refused immediately.
2. **Reachable workspace wipe:**
   - The coordinator queues a workspace wipe directive (`wipePending: true`).
   - When the revoked worker is reachable and checks in (or receives the wipe command), `WorkerAgent.handleRevocationWipe` tears down active interactive slots, removes tracked project workspaces, clears its local bearer token, and posts a wipe confirmation (`recordWorkspaceWipe`) to the audit log.
3. **Honest cryptographic boundary:**
   - **Bytes already downloaded to a compromised or offline host prior to revocation cannot be cryptographically recalled.**
   - Revocation stops all future coordinator access, lease renewals, credential minting, and external effects, and wipes reachable workspaces—it does not claim remote erasure of offline disks.
   - Operators must rotate any project secrets that were exposed to a compromised host before revocation.
