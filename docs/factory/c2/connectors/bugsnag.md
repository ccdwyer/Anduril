# Bugsnag Intake Connector (`C2-4`, `C2-7`)

**Plugin Name:** `factory.intake.bugsnag`  
**Kind:** `intake` (`@t3tools/factory-intake-sdk`)  
**Source Code:** `apps/server/src/factory/plugins/intake/bugsnag/BugsnagPlugin.ts`  
**Fixtures & Tests:** `apps/server/src/factory/plugins/intake/bugsnag/BugsnagPlugin.test.ts`

---

## 1. Manifest & Required Project-Bound Secrets

| Field                   | Value                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------- |
| `manifest.name`         | `factory.intake.bugsnag`                                                                          |
| `manifest.kind`         | `intake`                                                                                          |
| `manifest.capabilities` | `["intake.poll", "intake.webhook"]`                                                               |
| `manifest.secretNames`  | `["BUGSNAG_AUTH_TOKEN", "BUGSNAG_WEBHOOK_SECRET"]`                                                |
| `manifest.configSchema` | `{ bugsnagProjectId: "string", apiBaseUrl: "string", releaseStages: "array", perPage: "number" }` |

Secrets are stored project-scoped via the B2 plugin secret store and are never persisted in `FactoryWorkItem` rows or checkpoint manifests.

---

## 2. Vendor-Sovereign Key Derivation Rules

Per Milestone C2 vendor key sovereignty, core intake (`apps/server/src/factory/intake/core/`) assumes no shared recurrence field across vendors. `factory.intake.bugsnag` derives deterministic keys strictly from Bugsnag's error payload:

| Key Component   | Derivation Rule                                                                                                                                                                                                                                                                                                                                                         |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source`        | `"bugsnag"`                                                                                                                                                                                                                                                                                                                                                             |
| `incidentKey`   | `error.id` (trimmed stable Bugsnag Error ID within the project)                                                                                                                                                                                                                                                                                                         |
| `occurrenceKey` | • **`reopen:<reopened_at_iso>`** when Bugsnag reports a reopen/regression epoch (`error.reopened_at`, `error.reopenedAt`, `error.regressed_at`, `error.unignored_at`, or webhook `trigger.type` in `{"reopened", "regressed"}`, falling back to normalized `last_seen` if a reopen trigger omits an explicit timestamp).<br>• **`initial:<first_seen_iso>`** otherwise. |
| `trigger`       | `"reopened"` when a reopen/regression epoch is present; `"first_seen"` for initial open errors (`"manual"` is never emitted by Bugsnag).                                                                                                                                                                                                                                |

All timestamps are normalized to canonical UTC ISO-8601 (`new Date(ms).toISOString()`) so REST API payloads (`2026-12-08T10:00:00Z`) and webhook payloads (`2026-12-08T10:00:00.000Z`) produce the exact same `occurrenceKey` and N11 idempotency key:

```text
<installationId>/<projectId>/bugsnag/<error.id>/initial:<first_seen_iso>/first_seen
<installationId>/<projectId>/bugsnag/<error.id>/reopen:<reopened_at_iso>/reopened
```

### Out-of-Order Close / Reopen Handling

- Terminal non-actionable notifications (`trigger.type` in `{"fixed", "resolved", "ignored", "snoozed", "comment"}` or `error.status` in `{"fixed", "resolved", "ignored", "snoozed"}` without an active reopen trigger) emit **zero** work items.
- If a reopen webhook arrives **before** a delayed close notification, or if a stale close arrives **after** a reopen, the close event is ignored and all open/reopen deliveries anchor deterministically on `(error.id, reopen:<reopened_at_iso>)`.
- Subsequent poll observations of the reopened error converge onto the exact same `FactoryWorkItem` (incrementing `occurrenceCount`, creating `0` duplicate work items or workflow runs).

---

## 3. Webhook Signature Verification (`C2-6`)

- **Header:** `Bugsnag-Integrity` (matched case-insensitively)
- **Secret:** `BUGSNAG_WEBHOOK_SECRET`
- **Format:** `sha256=<64-hex>` or legacy `sha1=<40-hex>`
- **Verification Order:** Runs on exact raw HTTP request bytes **before** JSON parsing or any database writes, using constant-time `crypto.timingSafeEqual`.
- **Failure Responses:**
  - Missing `Bugsnag-Integrity` header → `401 missing_signature`
  - Missing `BUGSNAG_WEBHOOK_SECRET` → `403 missing_webhook_secret`
  - Malformed prefix/length or mismatched HMAC digest → `403 invalid_signature` / `invalid_signature_format`

---

## 4. Cursor Pagination, Mid-Batch Page Shifts & Rate-Limit Handling (`C2-7`)

### Durable Cursor State

The plugin persists a compact JSON cursor through `IntakeStorePort`:

```json
{
  "nextUrl": "https://api.bugsnag.com/projects/<id>/errors?offset=...",
  "watermarkUpdatedAt": "2026-12-08T12:03:00.000Z",
  "pendingWatermarkUpdatedAt": "2026-12-08T12:03:00.000Z"
}
```

- While `Link: <...>; rel="next"` is present, `nextUrl` is followed verbatim and `pendingWatermarkUpdatedAt` tracks the highest `updated_at` / `last_seen` seen in the active sweep.
- When `rel="next"` is absent, the sweep commits `watermarkUpdatedAt = max(watermarkUpdatedAt, pendingWatermarkUpdatedAt)` and clears `nextUrl`.
- If a new error arrives at the top of page 1 mid-sweep and shifts an earlier error onto page 2, the shifted error deduplicates cleanly via `IntakeStorePort.ingestBatchAtomic`, and the newly arrived error is captured on the next incremental sweep (`filters[event.since]` ≥ `watermarkUpdatedAt`). Zero items are skipped or duplicated.

### Rate-Limit Backoff (`429` & `X-RateLimit-Remaining`)

- On HTTP `429`, the plugin parses `Retry-After` (integer seconds or HTTP-date) or `X-RateLimit-Reset` (fallback `60_000 ms`), returns `events: []`, **preserves the exact last committed `cursorToken`**, and returns `rateLimit: { retryAfterMs, remaining: 0 }` so core calls `IntakeStorePort.recordRateLimitBackoff`.
- On HTTP `200` with `X-RateLimit-Remaining: 0`, the plugin returns the page's events and advances the cursor while also attaching a proactive `rateLimit` hint.

---

## 5. External Pilot Confirmation Steps (`PENDING_EXTERNAL`)

Live credentialed Bugsnag verification is required before C2 exit gate sign-off and remains **`PENDING_EXTERNAL`** until executed against a real Bugsnag sandbox/pilot project:

1. Provision a project-scoped `BUGSNAG_AUTH_TOKEN` (Data Access API read scope) and `BUGSNAG_WEBHOOK_SECRET` in the pilot project's plugin secret store.
2. Configure Bugsnag Data Forwarding webhook pointing to `POST /api/factory/intake/webhooks/factory.intake.bugsnag/<projectId>` with `Bugsnag-Integrity` enabled.
3. Trigger a fresh error in the pilot app, verify signed webhook receipt (`202`) + subsequent poll convergence (`occurrenceCount >= 2`, `1` work item, `1` workflow run).
4. Mark the error fixed in Bugsnag, trigger a regression/reopen, and empirically confirm the live payload's reopen timestamp fields (`reopened_at` / `trigger.type`) match § 2 above.
5. Attach sanitized convergence logs and obtain Gate Signer signature in the § 3.8 Gate Evidence Table.
