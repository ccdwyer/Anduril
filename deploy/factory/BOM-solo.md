# Software Factory — Solo Deployment Bill of Materials (`E-8`)

This document defines the exact, self-contained Bill of Materials (BOM) for a **Solo** deployment
(single operator workstation or single dedicated host). Every component version, port, storage path,
and prerequisite below is normative for independent installs (`E-14`).

## 1. Host & Runtime Requirements

| Component         | Exact Version / Requirement                                                          | Notes                                                                                               |
| ----------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| Operating System  | macOS 15+ (Apple Silicon / x64) or Linux (Ubuntu 24.04 LTS / Debian 12, x64 / arm64) | Interactive desktop session required if running headed web/iOS verifiers locally                    |
| Node.js Runtime   | `26.13.1`                                                                            | Required for native `node:sqlite`, ESM loader, and server runtime                                   |
| Package Manager   | `pnpm 12.14.0`                                                                       | Frozen lockfile install (`pnpm install --frozen-lockfile`)                                          |
| Embedded Database | SQLite 3 (bundled via Node `26.13.1` `node:sqlite`)                                  | WAL mode (`PRAGMA journal_mode = WAL`, `PRAGMA busy_timeout = 5000`, `PRAGMA synchronous = NORMAL`) |
| Git               | `>= 2.45`                                                                            | Required for isolated worker worktrees                                                              |
| Minimum Hardware  | 4 vCPU, 8 GB RAM, 40 GB SSD free                                                     | Add 20 GB+ if retaining 30 days of verification artifacts and ambient snapshots                     |

## 2. Core Service Components

| Component                             | Package / Role                                                                           | Storage / State Path                                            | Default Bind & Port                                            |
| ------------------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------- |
| **Factory Coordinator**               | `apps/server` (single durable owner of requests, commands, approvals, leases, audit log) | `<stateDir>/statev2.sqlite` (plus `-wal` / `-shm`)              | `127.0.0.1:3773` (HTTP + WS RPC)                               |
| **Web Console (Admin & PM UI)**       | `apps/web` (served statically by coordinator or behind local reverse proxy)              | Bundled static assets                                           | Served on coordinator port `3773`                              |
| **Local Verification Artifact Store** | Local FS `ArtifactStore` (optional `BlobStorageBackendPort` override)                    | `<stateDir>/factory/evidence/<sha256>` (flat content-addressed) | Local filesystem (`0700` permissions)                          |
| **Local Ambient Snapshot Store**      | Local FS `SnapshotStore` directory                                                       | `<stateDir>/factory/snapshots/<runDir>/<sha256>.png`            | Local filesystem (swept by `RetentionSweeper`)                 |
| **Local Worker Agent**                | `apps/server` worker runtime (co-located)                                                | `<stateDir>/worktrees/`                                         | Outbound WS to `127.0.0.1:3773` (no extra inbound port)        |
| **Backup Staging Directory**          | Local backup bundles (`E-10` `VACUUM INTO` + blobs + vault + manifest)                   | `<stateDir>/backups/`                                           | Sync off-host via operator cron (`rsync` / `restic` / S3 sync) |

## 3. Network Ports & Firewall Matrix (Solo)

| Port       | Protocol         | Direction | Exposure                                                      | Purpose                                                                                                              |
| ---------- | ---------------- | --------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `3773/tcp` | HTTP / WebSocket | Inbound   | Loopback `127.0.0.1` only (or TLS reverse proxy on `443/tcp`) | Coordinator UI, WS RPC (`FACTORY_*_WS_METHODS`), `/api/factory/ops/health/recovery`, `/api/factory/ops/audit/export` |
| `443/tcp`  | HTTPS            | Outbound  | External (allow-listed)                                       | Configured AI provider APIs & source-control / issue-tracker webhooks (optional)                                     |

> **Security baseline:** Never bind port `3773` directly to `0.0.0.0` without TLS termination and
> authenticated session tokens.

## 4. Identity, Secret Storage & Environment Variables (Solo)

| Concern                            | Supported Mechanisms                                                                                                        | Configuration                                                                                                                                                                 |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Operator / PM Authentication       | Local bearer token + pairing session (`apps/server` built-in auth)                                                          | Stored hashed in `<stateDir>/statev2.sqlite`                                                                                                                                  |
| Provider & Integration Credentials | Default AES-256-GCM encrypted file vault at `<stateDir>/factory-vault.enc.json` (mode `0600`); optional OS keychain adapter | Key via `T3_FACTORY_VAULT_MASTER_KEY_HEX` (recommended) or `<stateDir>/factory-vault.key` (mode `0600`); hot-rotatable via `factory.org.rotateCredential` (`E-6`)             |
| Audit Trail                        | Append-only HMAC hash-chained SQLite table `factory_audit_log` + `<stateDir>/factory-audit-anchor.json` (`E-11`)            | HMAC key via `T3_FACTORY_AUDIT_HMAC_KEY` (recommended) or `<stateDir>/factory-audit-hmac.key` (mode `0600`); exportable via `GET /api/factory/ops/audit/export?format=ndjson` |

### Supported Server Environment Variables

| Variable                                | Required    | Purpose                                                                                                                                                              |
| --------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `T3_FACTORY_STATE_DIR`                  | Optional    | Overrides coordinator `<stateDir>` where `statev2.sqlite`, `factory-vault.enc.json`, `factory/evidence/`, and `factory/snapshots/` are stored.                       |
| `T3_FACTORY_VAULT_MASTER_KEY_HEX`       | Recommended | 64-character hex (32-byte) AES-256-GCM master key for `<stateDir>/factory-vault.enc.json`. If unset, auto-persisted at `<stateDir>/factory-vault.key` (mode `0600`). |
| `T3_FACTORY_AUDIT_HMAC_KEY`             | Recommended | Deployment secret key for HMAC-SHA256 audit hash chaining. If unset, auto-persisted at `<stateDir>/factory-audit-hmac.key` (mode `0600`).                            |
| `T3_FACTORY_CREDENTIAL_FINGERPRINT_KEY` | Optional    | Deployment HMAC key for credential fingerprints. If unset, derived from the vault master key or persisted at `<stateDir>/factory-vault-fingerprint.key`.             |
| `T3_FACTORY_SECRETS_DIR`                | Optional    | Explicit root directory required before `file:` references in `factory.org.rotateCredential` are accepted (strict realpath containment + 64 KiB cap).                |

## 5. Optional Local Verifier Add-Ons

| Capability                                     | Requirement                                                        | Notes                                           |
| ---------------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------- |
| Web Browser Verifier (`browser.chromium`)      | Playwright Chromium (`playwright-core 1.64.1`)                     | Runs headed or headless in local worker session |
| iOS Simulator Verifier (`ios.simulator`)       | macOS + Xcode 16+ + `agent-device 0.21.41`                         | macOS hosts only                                |
| Android Emulator Verifier (`android.emulator`) | Android SDK Platform-Tools + AVD emulator + `agent-device 0.21.41` | Verified separately from iOS (`E-4`)            |

## 6. Operational Guarantees Included in Solo BOM

- **Crash-Safe Upgrades (`E-9`):** Pre-upgrade `VACUUM INTO` checkpoint + `factory_upgrade_journal` state machine (`started -> migrating -> committed | rolled_back`).
- **Consistent Backups & F4 Read-Only Restore (`E-10`):** Atomic DB + blob + config + version-pin bundle with SHA-256 verification; restored coordinator boots in `read_only_recovery` (`HTTP 503` on `/api/factory/ops/health/recovery`) until post-snapshot effects are reconciled.
- **Compliance & Retention (`E-11`):** Hash-chained audit log, scheduled ambient snapshot expiry, legal holds blocking deletion, and cascading tombstones.
