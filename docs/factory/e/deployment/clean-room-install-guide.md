# Software Factory — Second-Organization Clean-Room Install, Upgrade & Restore Guide (`E-14`)

This runbook is a **self-contained deployment guide** for an independent organization (`example-org`)
installing, upgrading, backing up, and restoring Software Factory strictly from the normative `E-8`
Bills of Materials — with **zero founding-team assistance or private infrastructure dependencies**.

## 1. Normative References (`E-8` BOM)

Before starting, review the three normative `E-8` documents:

- Solo deployment BOM: [`deploy/factory/BOM-solo.md`](../../../deploy/factory/BOM-solo.md)
- Team deployment BOM (S3-compatible store + OIDC + worker fleet): [`deploy/factory/BOM-team.md`](../../../deploy/factory/BOM-team.md)
- Branding, upstream licenses & trademark notices: [`deploy/factory/BRANDING-AND-LICENSES.md`](../../../deploy/factory/BRANDING-AND-LICENSES.md)

## 2. Clean-Room Host Preparation (`example-org`)

Create dedicated service user and filesystem directories with strict ownership:

```bash
sudo useradd --system --home /var/lib/factory --shell /usr/sbin/nologin factory
sudo mkdir -p /var/lib/factory/{state,blobs,snapshots,backups,worktrees,checkpoints} /etc/factory
sudo chown -R factory:factory /var/lib/factory
sudo chmod 0700 /var/lib/factory/{state,blobs,snapshots,backups,checkpoints}
sudo chmod 0750 /etc/factory
```

Verify exact runtime prerequisites from the BOM:

- `node --version` → `v26.13.1`
- `pnpm --version` → `12.14.0`
- `git --version` → `>= 2.45`

## 3. Configuration Files (Generic `example-org` Baseline)

### 3.1 Coordinator Config (`/etc/factory/coordinator.json`)

```json
{
  "organization": "example-org",
  "displayName": "Example Org Software Factory",
  "publicUrl": "https://factory.example.org",
  "bindHost": "127.0.0.1",
  "bindPort": 4173,
  "stateDir": "/var/lib/factory/state",
  "dbPath": "/var/lib/factory/state/coordinator.sqlite",
  "checkpointDir": "/var/lib/factory/checkpoints",
  "backupDir": "/var/lib/factory/backups",
  "blobStorage": {
    "mode": "s3",
    "endpoint": "https://s3.example.org",
    "bucket": "example-org-factory-blobs",
    "region": "us-east-1",
    "keyPrefix": "factory/blobs",
    "forcePathStyle": true
  },
  "sqlite": {
    "journalMode": "WAL",
    "synchronous": "NORMAL",
    "busyTimeoutMs": 5000
  }
}
```

> **Solo installations:** Set `"blobStorage": { "mode": "local", "dir": "/var/lib/factory/blobs" }`
> per `deploy/factory/BOM-solo.md`.

### 3.2 Secret Environment (`/etc/factory/secrets.env`, mode `0600`)

```env
FACTORY_S3_ACCESS_KEY_ID=REPLACE_WITH_ORG_ACCESS_KEY
FACTORY_S3_SECRET_ACCESS_KEY=REPLACE_WITH_ORG_SECRET_KEY
FACTORY_OIDC_ISSUER=https://idp.example.org/realms/engineering
FACTORY_OIDC_CLIENT_ID=software-factory-coordinator
FACTORY_OIDC_CLIENT_SECRET=REPLACE_WITH_OIDC_CLIENT_SECRET
```

## 4. Fresh Install & First Boot

1. Fetch the release bundle or source tree into `/opt/factory` and install dependencies strictly
   from the frozen lockfile:
   ```bash
   cd /opt/factory
   pnpm install --frozen-lockfile
   pnpm run build
   ```
2. Start the coordinator service (`software-factory-coordinator.service`) listening on
   `127.0.0.1:4173` behind your TLS reverse proxy (`https://factory.example.org`).
3. Confirm database migrations applied across all ledgers (including
   `factory_compliance_sql_migrations`) and check recovery health:
   ```bash
   curl -fsS -H "Authorization: Bearer $FACTORY_OPERATOR_TOKEN" \
     https://factory.example.org/api/factory/ops/health/recovery
   ```
   Expected response on a clean install: HTTP `200` with `"mode": "normal"`.
4. Verify audit export integrity:
   ```bash
   curl -fsS -H "Authorization: Bearer $FACTORY_OPERATOR_TOKEN" \
     "https://factory.example.org/api/factory/ops/audit/export?format=ndjson" \
     -D - -o /tmp/audit-export.ndjson
   ```
   Confirm `X-Factory-Audit-Chain-Valid: true` and `X-Factory-Audit-Sha256` matches
   `sha256sum /tmp/audit-export.ndjson`.

## 5. Project Setup, Policies, Credentials & Budgets (`E-5`, `E-6`, `E-7`)

1. Assign initial project roles via `factory.org.setProjectPolicy` using your organization's
   identity subjects (e.g., `pm@example.org` as `pm`, `ops@example.org` as `operator`,
   `owner@example.org` as `owner`).
2. Enroll provider and integration credentials via the configured vault/keychain (`E-6`).
3. Verify hot rotation (`factory.org.rotateCredential`) takes effect on the next call without
   restarting the coordinator.
4. Verify credential revocation (`factory.org.revokeCredential`) immediately blocks new outbound
   claims, terminates active sessions bound to that credential, and reconciles any in-flight
   claimed effects.
5. Configure per-project retention policies (`factory.compliance.setRetentionPolicy`) and per-project
   / per-request budgets (`factory.org.setBudgetCap`).

## 6. Crash-Safe Upgrade Procedure (`E-9`)

1. Quiesce incoming operator mutations (optional for zero-contention maintenance window) and stop
   the running coordinator cleanly (`systemctl stop software-factory-coordinator`).
2. Stage the new release in `/opt/factory-next` and run the `CrashSafeUpgradeRunner`:
   - Takes a consistent `VACUUM INTO` checkpoint in `/var/lib/factory/checkpoints/<upgrade-id>.checkpoint.sqlite`.
   - Records `started -> migrating` in `factory_upgrade_journal` and `/var/lib/factory/state/coordinator.sqlite.upgrade-journal.json`.
   - Applies pending migrations and verifies `PRAGMA integrity_check = ok` before marking `committed`.
3. **If the host crashes or receives `SIGKILL` mid-upgrade:**
   - Restart the upgrade runner's `recoverInterrupted` step before starting the coordinator.
   - The runner verifies the checkpoint SHA-256, removes any torn `-wal`/`-shm` sidecars, restores
     the pre-upgrade checkpoint atomically, marks the interrupted attempt `rolled_back`, and allows
     a clean retry with 100% of open requests, active steering holds, and outbound claims preserved.

## 7. Consistent Backup & F4 Read-Only Restore Procedure (`E-10`)

### 7.1 Creating an Atomic Backup Bundle

Run `BackupBundleCreator` to archive into `/var/lib/factory/backups/<backup-id>/`:

- `db.sqlite` (created via `VACUUM INTO` — transactionally consistent, no torn WAL pages)
- `blobs/<sha256>` (every referenced artifact, ambient snapshot, and checkpoint blob, verified by SHA-256)
- `config.json` and workflow/template version pins
- `manifest.json` (includes `dbSha256`, `configSha256`, every blob's `sha256`, and `manifestSha256`)

Sync `/var/lib/factory/backups/<backup-id>/` off-host to your backup bucket (`example-org-factory-backups`).

### 7.2 Verifying & Restoring a Backup Bundle (F4 Read-Only Recovery)

1. Stop the target coordinator and run `RestoreVerifier.verifyBundle(<bundle-dir>)`:
   - **Any missing or corrupted blob aborts restore loudly** before touching the target DB or blob store.
2. Execute `RestoreVerifier.restoreFromBundle(...)` to restore `coordinator.sqlite` and every blob
   into the configured local or S3-compatible store.
3. Start the restored coordinator. Per the **F4 safety ruling**, it boots strictly in
   `read_only_recovery` mode:
   - `GET /api/factory/ops/health/recovery` returns **HTTP `503`** with `"mode": "read_only_recovery"`.
   - New outbound effects and state mutations are blocked by `ReadOnlyRecoveryGuardPort`.
4. Run automatic readback reconciliation for readback-capable post-snapshot effects (e.g., PR/issue
   creation checked via remote API readback).
5. **Non-readback effects remain locked read-only** — a missing local receipt NEVER proves nothing
   was sent to an external system. Inspect downstream systems manually, then record operator
   reconciliation via `factory.compliance.markManualReconciliationComplete` with an explicit audit note.
6. Once all pending requests are reconciled and `missingBlobCount === 0`, the coordinator
   automatically transitions back to `"mode": "normal"` (`HTTP 200` on `/api/factory/ops/health/recovery`).

## 8. Enrolling Optional Platform Workers (`E-3` Windows, `E-4` Android)

- **Windows Browser Worker (`E-3`):** Not in use yet: the server refuses new Windows workers. The plan is to enroll a Windows 11 / Server 2022 interactive user-session host
  advertising `["os.windows", "browser.chromium", "node.build"]` and run the web verification pack.
- **Android Emulator Verifier (`E-4`):** Enroll an Android emulator host advertising
  `["android.emulator"]` and verify an Android-only check (e.g., hardware/gesture Back navigation)
  producing bound verification evidence (`platform: "android"`).

## 9. Recording Independent Sign-Off

Record every step, command output digest, friction note, and Gate Signer signature in
[`org2-signoff-log-template.md`](./org2-signoff-log-template.md).
