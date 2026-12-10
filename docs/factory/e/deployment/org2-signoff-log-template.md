# Milestone E (`E-14`) — Second-Organization Clean-Room Sign-Off Log Template

> **Certification Status:** `PENDING_EXTERNAL`
> This template is for an independent second organization (`example-org`) executing a clean-room
> deployment without founding-team intervention. Completion of this log is required for the
> external Milestone E Exit Gate (`§ 3.8`).

## 1. Deployment Metadata

| Field                                | Operator Entry                                                            |
| ------------------------------------ | ------------------------------------------------------------------------- |
| Organization Identifier (sanitized)  | `example-org`                                                             |
| Install Date (UTC)                   | `YYYY-MM-DD`                                                              |
| BOM Profile Selected                 | `[ ] Solo (BOM-solo.md)` / `[ ] Team + S3 (BOM-team.md)`                  |
| Coordinator OS & Arch                | e.g., `Ubuntu 24.04 LTS (x64)`                                            |
| Node.js Version                      | `26.13.1`                                                                 |
| pnpm Version                         | `12.14.0`                                                                 |
| Release Commit / Tag Installed       | `<git-sha-or-release-tag>`                                                |
| Blob Storage Backend                 | `[ ] Local FS (/var/lib/factory/blobs)` / `[ ] S3-Compatible (<vendor>)`  |
| Identity Provider (Team)             | e.g., `Keycloak 26 / Okta / Entra ID / Local Token`                       |
| Founding-Team Intervention Required? | `[ ] None (clean-room)` / `[ ] Yes (list below — blocks clean-room pass)` |

## 2. Mandatory Clean-Room Verification Checklist (`E-14` / `§ 3.8`)

| Check ID  | Requirement                                                                                                                                                                                                                                                                                                                                              | Command / Evidence Reference                 | Result                  | Operator Initials |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ----------------------- | ----------------- |
| `E-14.1`  | **Fresh Install strictly from `E-8` BOM** — coordinator boots, `/api/factory/ops/health/recovery` returns `200 normal`, distinct branding & license notices verified                                                                                                                                                                                     | Health JSON + UI screenshot digest           | `[ ] PASS` / `[ ] FAIL` |                   |
| `E-14.2`  | **S3 / Blob Store Integrity (`E-8`)** — verification artifact written, read back with SHA-256 verification, and tamper-detection verified                                                                                                                                                                                                                | Blob key + SHA-256 log                       | `[ ] PASS` / `[ ] FAIL` |                   |
| `E-14.3`  | **Project-Role Boundary & Audit Chain (`E-5`, `E-11`)** — PM access stops at project boundary; `GET /api/factory/ops/audit/export?format=ndjson` returns `X-Factory-Audit-Chain-Valid: true`                                                                                                                                                             | Audit export SHA-256                         | `[ ] PASS` / `[ ] FAIL` |                   |
| `E-14.4`  | **Credential Rotation & Active-Session Revocation (`E-6`)** — hot rotation succeeds without restart; revoked key blocks next outbound claim & terminates active session                                                                                                                                                                                  | Audit event seq IDs                          | `[ ] PASS` / `[ ] FAIL` |                   |
| `E-14.5`  | **Crash-Safe Upgrade (`E-9`)** — upgrade executed via `CrashSafeUpgradeRunner`; pre-upgrade checkpoint verified; open requests, active holds, and outbound claims preserved                                                                                                                                                                              | Upgrade journal ID + checkpoint SHA-256      | `[ ] PASS` / `[ ] FAIL` |                   |
| `E-14.6`  | **Consistent Backup & F4 Read-Only Restore (`E-10`)** — missing-blob negative test fails loudly; clean restore boots in `read_only_recovery` (`HTTP 503`); readback-capable effect reconciles; non-readback effect stays locked until `markManualReconciliationComplete`; transitions back to `normal` (`HTTP 200`) with open requests & evidence intact | Backup ID + manifest SHA-256 + audit seq IDs | `[ ] PASS` / `[ ] FAIL` |                   |
| `E-14.7`  | **Retention & Legal Hold (`E-11`)** — expired ambient snapshot swept; held target strictly skipped until legal hold released; cascading tombstone recorded                                                                                                                                                                                               | Sweep & tombstone log                        | `[ ] PASS` / `[ ] FAIL` |                   |
| `E-14.8`  | **N12 Backend Stop-Condition Benchmark (`E-12`)** — target-concurrency SQLite WAL p95 latency recorded vs `R8` (`2,000 ms`) & workflow recovery verified                                                                                                                                                                                                 | p50 / p95 / max ms + N12 decision            | `[ ] PASS` / `[ ] FAIL` |                   |
| `E-14.9`  | **Windows Browser Worker Job (`E-3`)** — interactive Windows worker completes web verification job with bound artifacts                                                                                                                                                                                                                                  | Run ID + verdict digest                      | `[ ] PASS` / `[ ] FAIL` |                   |
| `E-14.10` | **Android-Only Verifier Check (`E-4`)** — Android emulator verifier completes Android-only check with `platform: "android"` bound evidence                                                                                                                                                                                                               | Run ID + verdict digest                      | `[ ] PASS` / `[ ] FAIL` |                   |

## 3. Observed Metrics & Evidence Digests

- **Backup Bundle Manifest SHA-256:** `<64-hex>`
- **Audit Export NDJSON SHA-256:** `<64-hex>` (Chain Valid: `true | false`)
- **Pre-Upgrade Checkpoint SHA-256:** `<64-hex>`
- **SQLite Contention Latency (`E-12`):** `p50 = ___ ms`, `p95 = ___ ms`, `max = ___ ms` (`R8 <= 2,000 ms`)

## 4. Friction, Documentation Gaps & Unplanned Steps Log

Record every ambiguity, missing instruction, or manual workaround encountered during the clean-room
install. Any founding-team escalation MUST be documented here and resolved in the guide before final sign-off.

| #   | Guide Section | Issue / Question Encountered | Resolution | Doc Fix Required?    |
| --- | ------------- | ---------------------------- | ---------- | -------------------- |
| 1   |               |                              |            | `[ ] Yes` / `[ ] No` |
| 2   |               |                              |            | `[ ] Yes` / `[ ] No` |

## 5. Independent Operator & Gate Signer Ratification

| Role                  | Name / Handle | Organization  | Date (UTC)   | Decision                                |
| --------------------- | ------------- | ------------- | ------------ | --------------------------------------- |
| Installing Operator   |               | `example-org` | `YYYY-MM-DD` | `[ ] PENDING_EXTERNAL` / `[ ] VERIFIED` |
| Gate Signer (`§ 3.8`) |               |               | `YYYY-MM-DD` | `[ ] PENDING_EXTERNAL` / `[ ] SIGNED`   |
