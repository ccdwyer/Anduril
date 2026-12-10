# Software Factory — Team Deployment Bill of Materials (`E-8`)

This document defines the exact, self-contained Bill of Materials (BOM) for a **Team / Organization**
deployment supporting multiple projects, role-scoped access control (`E-5`), multi-host worker fleets
(Linux, macOS, Windows, Android), S3-compatible object storage, and enterprise OIDC identity.

## 1. Architecture Overview

- **Single Durable Coordinator:** One active coordinator process owns requests, commands, approvals,
  leases, budgets, and the hash-chained audit ledger (`N12` single-owner invariant).
- **Blob & Evidence Storage:** By default, verification artifacts live on coordinator local disk at
  `<stateDir>/factory/evidence/<sha256>` and ambient snapshots at `<stateDir>/factory/snapshots/<runDir>/<sha256>.png`.
  An **optional** S3-compatible object store backend (`S3CompatibleBlobStore` implementing `BlobStorageBackendPort`,
  using `<prefix>/<sha256[0..1]>/<sha256>` with AWS SigV4 signing and SHA-256 verification) is included for
  custom/programmatic team deployments; it is **not** mounted automatically by default server startup.
- **Distributed Worker Fleet:** Dedicated build/verification hosts enroll via signed worker tokens
  and advertise platform capabilities (`os.linux`, `os.macos`, `os.windows`, `browser.chromium`,
  `ios.simulator`, `android.emulator`).

## 2. Exact Component & Runtime Versions

| Component                                                   | Exact Version / Requirement                                                                                                 | Quantity                                                                 | Sizing (Baseline)                                                                                                    |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| **Coordinator Host**                                        | Linux (Ubuntu 24.04 LTS / Debian 12, x64 or arm64), Node.js `26.13.1`, `pnpm 12.14.0`, SQLite 3 (WAL + `busy_timeout=5000`) | 1 active (+ warm standby via `E-10` backup restore)                      | 4–8 vCPU, 16 GB RAM, 100 GB NVMe SSD (`/var/lib/factory`)                                                            |
| **TLS Reverse Proxy**                                       | Caddy `2.9+` or NGINX `1.26+` with TLS 1.3 + WebSocket upgrade                                                              | 1 (or HA pair)                                                           | 2 vCPU, 2 GB RAM                                                                                                     |
| **S3-Compatible Object Store** (optional / custom wiring)   | MinIO (`RELEASE.2025+`), AWS S3, Cloudflare R2, or Ceph RGW (SigV4 path-style or virtual-host via `S3CompatibleBlobStore`)  | 1 bucket (`factory-org-blobs`) + 1 backup bucket (`factory-org-backups`) | Versioning enabled; SSE-S3 or SSE-KMS enabled; public access blocked (optional; not auto-mounted in default build)   |
| **OIDC / SSO Identity Provider** (external / reverse proxy) | Keycloak `26+`, Okta, Microsoft Entra ID, or Google Workspace (terminated at reverse proxy / identity gateway)              | 1 org tenant                                                             | Maps org groups to Factory project roles (`pm`, `developer`, `gate_approver`, `workflow_admin`, `operator`, `owner`) |
| **Linux Build/Web Worker**                                  | Ubuntu 24.04 LTS, Node `26.13.1`, Git `>= 2.45`, Playwright Chromium `1.64.1`                                               | 1+                                                                       | 4+ vCPU, 16 GB RAM, 80 GB SSD                                                                                        |
| **macOS iOS/Web Worker** (optional)                         | macOS 15+, Node `26.13.1`, Xcode 16+, `agent-device 0.21.41`                                                                | 1+                                                                       | Apple Silicon M2+, 24 GB RAM, 120 GB SSD                                                                             |
| **Windows Browser Worker (`E-3`)** (optional)               | Windows 11 Pro / Server 2022 interactive user session, Node `26.13.1`, PowerShell `7.4+`, Chromium                          | 1+                                                                       | 4+ vCPU, 16 GB RAM, 80 GB SSD                                                                                        |
| **Android Verifier Worker (`E-4`)** (optional)              | Linux/macOS host with KVM/HVF virtualization, Android SDK Platform-Tools, AVD emulator, `agent-device 0.21.41`              | 1+                                                                       | 8 vCPU, 16 GB RAM, 100 GB SSD                                                                                        |

## 3. Exact Network Ports & Firewall Matrix (Team)

| Source                         | Destination                     | Port / Protocol                                     | Exposure                                                   | Purpose                                                                                           |
| ------------------------------ | ------------------------------- | --------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Users (PMs, Admins, Operators) | TLS Reverse Proxy               | `443/tcp` (HTTPS / WSS)                             | Org VPN or Zero-Trust boundary                             | Web Console, WS RPC, `/api/factory/ops/audit/export`, `/api/factory/ops/health/recovery`          |
| TLS Reverse Proxy              | Factory Coordinator             | `3773/tcp` (HTTP / WS)                              | Private host/VPC loopback (`127.0.0.1` or internal subnet) | Upstream coordinator traffic                                                                      |
| Worker Fleet Hosts             | TLS Reverse Proxy / Coordinator | `443/tcp` (WSS outbound)                            | Private org network                                        | Worker heartbeats, lease claims, step execution streams (no inbound ports required on workers)    |
| Coordinator & Workers          | S3-Compatible Object Store      | `443/tcp` or `9000/tcp` (HTTPS)                     | Private VPC / internal network (optional)                  | Content-addressed artifact/checkpoint PUT/GET/HEAD/DELETE when `S3CompatibleBlobStore` is mounted |
| Reverse Proxy / Gateway        | OIDC Identity Provider          | `443/tcp` (HTTPS)                                   | Outbound (external IdP integration)                        | OIDC discovery, JWKS verification, and token exchange at the reverse-proxy / auth gateway layer   |
| Coordinator / Workers          | Configured AI Provider APIs     | `443/tcp` (HTTPS)                                   | Outbound (allow-listed per org policy)                     | Enrolled provider families (`E-2` / `R22`)                                                        |
| Monitoring / Load Balancer     | Coordinator                     | `3773/tcp` (`GET /api/factory/ops/health/recovery`) | Internal health probe only                                 | Returns `200 OK` in `normal` mode, `503 Service Unavailable` in `read_only_recovery` (`E-10`)     |

## 4. Storage Layout, Environment Variables & Optional S3 Configuration

### Coordinator Local Paths (`<stateDir>`, configurable via `T3_FACTORY_STATE_DIR`)

- `<stateDir>/statev2.sqlite` (plus `-wal` / `-shm`) — primary SQLite WAL database
- `<stateDir>/factory-vault.enc.json` (mode `0600`) — AES-256-GCM encrypted credential vault (supply master key externally via `T3_FACTORY_VAULT_MASTER_KEY_HEX` in team deployments rather than relying on local `<stateDir>/factory-vault.key`)
- `<stateDir>/factory-audit-anchor.json` (mode `0600`) — persisted audit hash-chain high-water anchor
- `<stateDir>/factory/evidence/<sha256>` — local content-addressed verification artifacts (`ArtifactStore`)
- `<stateDir>/factory/snapshots/<runDir>/<sha256>.png` — local ambient snapshots (`SnapshotStore`)
- `<stateDir>/backups/` — local staging before uploading atomic `E-10` backup bundles (including `db.sqlite`, `blobs/`, `factory-vault.enc.json`, `config.json`, `manifest.json`) to off-host storage

### Required / Supported Server Environment Variables

```env
T3_FACTORY_STATE_DIR=/var/lib/factory/state
T3_FACTORY_VAULT_MASTER_KEY_HEX=<64-hex-char-32-byte-aes-256-key>
T3_FACTORY_AUDIT_HMAC_KEY=<high-entropy-deployment-hmac-secret>
T3_FACTORY_CREDENTIAL_FINGERPRINT_KEY=<high-entropy-fingerprint-hmac-secret>
T3_FACTORY_SECRETS_DIR=/etc/factory/secrets
```

- `T3_FACTORY_VAULT_MASTER_KEY_HEX`: Escrowed outside `<stateDir>` so backup bundles (`factory-vault.enc.json`) remain useless without the master key.
- `T3_FACTORY_AUDIT_HMAC_KEY`: Keeps the HMAC-SHA256 audit hash chain tamper-evident even against offline SQLite access.
- `T3_FACTORY_SECRETS_DIR`: Must be set to a root-owned/operator-controlled directory before `file:` references in `factory.org.rotateCredential` are accepted. `env:` references are restricted to explicit allowlisted prefixes (`T3_FACTORY_TENANT_SECRET_*`, `FACTORY_INTAKE_*`, `LIVE_TEST_*`).

### Optional S3 Object Key Layout (`S3CompatibleBlobStore`)

> **Note:** `S3CompatibleBlobStore` is an optional programmatic `BlobStorageBackendPort` implementation
> and is not auto-configured via server environment variables in the default build.

- Content-addressed objects: `factory/blobs/<sha256[0..1]>/<sha256>`
- Backup bundles: `factory/backups/<backup-id>/manifest.json`, `db.sqlite`, `config.json`, `factory-vault.enc.json`, `blobs/<sha256>`
- Required IAM permissions for coordinator role: `s3:PutObject`, `s3:GetObject`, `s3:HeadObject`, `s3:DeleteObject` scoped strictly to the configured bucket prefix.
- **Important:** Do **not** configure blind S3 lifecycle deletion rules on `factory/blobs/` if legal holds (`E-11`) are in use; allow `RetentionSweeper` and `CascadingDeleter` to govern deletion so active `factory_legal_holds` are always honored.

## 5. OIDC / External Identity Integration Contract

> **Note:** Native OIDC (`FACTORY_OIDC_*`) is **not** parsed by `apps/server` in this release.
> In team deployments, terminate OIDC/SSO at the TLS reverse proxy or external auth gateway
> (e.g., Caddy/NGINX + OAuth2 Proxy / Keycloak / Okta / Entra ID) and bind authenticated subjects
> to Factory project principals (`ProjectRolePort`).

Project membership and role overrides are enforced strictly server-side (`E-5` `OrgRolePolicyPort`);
an identity token without an explicit project role grants zero read, steer, artifact, or authoring
access to that project. Policy overrides (`factory.org.setProjectPolicy`) are restricted to project
`owner` or `globalOperator`.

## 6. Backup, Upgrade & Stop-Condition Baseline

- **Upgrades (`E-9`):** Always execute schema/binary upgrades through `CrashSafeUpgradeRunner` so a
  pre-upgrade `VACUUM INTO` checkpoint and `factory_upgrade_journal` guarantee clean rollback on crash
  or `SIGKILL`.
- **Backups (`E-10`):** Schedule consistent `BackupBundleCreator` snapshots (hourly or per-release)
  and verify monthly via `RestoreVerifier` into an isolated staging coordinator.
- **SQLite Contention Monitoring (`E-12` / `N12`):** Run `sqliteContentionBench.ts` against target
  org concurrency; remain on embedded SQLite while p95 steering receipt latency stays well below the
  `2,000 ms` (`R8`) target.
