# Sentry Intake Connector (`C2-5`, `C2-7`)

**Plugin Name:** `factory.intake.sentry`  
**Kind:** `intake` (`@t3tools/factory-intake-sdk`)  
**Source Code:** `apps/server/src/factory/plugins/intake/sentry/SentryPlugin.ts`  
**Fixtures & Tests:** `apps/server/src/factory/plugins/intake/sentry/SentryPlugin.test.ts`

---

## 1. Manifest & Required Project-Bound Secrets

| Field                   | Value                                                                                                           |
| ----------------------- | --------------------------------------------------------------------------------------------------------------- |
| `manifest.name`         | `factory.intake.sentry`                                                                                         |
| `manifest.kind`         | `intake`                                                                                                        |
| `manifest.capabilities` | `["intake.poll", "intake.webhook"]`                                                                             |
| `manifest.secretNames`  | `["SENTRY_AUTH_TOKEN", "SENTRY_CLIENT_SECRET"]`                                                                 |
| `manifest.configSchema` | `{ organizationSlug: "string", projectSlug: "string", apiBaseUrl: "string", query: "string", limit: "number" }` |

Secrets are stored project-scoped via the B2 plugin secret store and are never persisted in `FactoryWorkItem` rows or checkpoint manifests.

---

## 2. Vendor-Sovereign Key Derivation Rules

Per Milestone C2 vendor key sovereignty, core intake (`apps/server/src/factory/intake/core/`) contains zero Sentry-specific branches or fields. `factory.intake.sentry` derives deterministic keys strictly from Sentry's issue payload:

| Key Component   | Derivation Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source`        | `"sentry"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `incidentKey`   | `String(issue.id).trim()` (stable Sentry Issue ID within the project)                                                                                                                                                                                                                                                                                                                                                                                                             |
| `occurrenceKey` | • **`regressed:<regressedAtIso\|substatus_epoch>`** when Sentry reports a regression/reopen boundary (`issue.regressedAt`, `issue.regressed_at`, `issue.statusDetails.regressedAt`, `issue.statusDetails.reopenedAt`, `issue.substatus_epoch`, `issue.substatus === "regressed"`, or webhook `action` in `{"regressed", "reopened", "unresolved"}`, falling back to normalized `lastSeen` if no explicit boundary field is present).<br>• **`initial:<firstSeenIso>`** otherwise. |
| `trigger`       | `"reopened"` when a regression/reopen boundary is present; `"first_seen"` for initial unresolved issues (`"manual"` is never emitted by Sentry).                                                                                                                                                                                                                                                                                                                                  |

All timestamps are normalized to canonical UTC ISO-8601 (`new Date(ms).toISOString()`) so Sentry REST API responses and Custom Integration webhooks converge on the exact same `occurrenceKey` and N11 idempotency key:

```text
<installationId>/<projectId>/sentry/<issue.id>/initial:<firstSeenIso>/first_seen
<installationId>/<projectId>/sentry/<issue.id>/regressed:<regressedAtIso|substatus_epoch>/reopened
```

### Out-of-Order Close / Regression Handling

- Non-actionable terminal deliveries (`action` in `{"resolved", "ignored", "archived", "deleted"}` or `issue.status` in `{"resolved", "ignored", "archived"}` without an active regression signal) emit **zero** work items.
- When a `regressed` webhook arrives **before** a delayed `resolved` webhook, or a stale `resolved` webhook arrives **after** a regression, the resolved notification is ignored and all regressed deliveries (webhook + poll) anchor deterministically on `(issue.id, regressed:<boundary>)`.

---

## 3. Webhook Signature Verification (`C2-6`)

- **Scheme:** `hmac_sha256_header`
- **Header:** `Sentry-Hook-Signature` (matched case-insensitively)
- **Secret:** `SENTRY_CLIENT_SECRET`
- **Format:** 64-character lowercase hex HMAC-SHA256 digest (no prefix) over the exact raw request body bytes.
- **Verification Order:** Runs on raw HTTP bytes **before** JSON parsing or database writes via constant-time `crypto.timingSafeEqual`.
- **Failure Responses:**
  - Missing `Sentry-Hook-Signature` header → `401 missing_signature`
  - Missing `SENTRY_CLIENT_SECRET` → `403 missing_webhook_secret`
  - Malformed or mismatched digest → `403 invalid_signature`

---

## 4. Link Cursor Pagination, Mid-Batch Page Shifts & Rate-Limit Handling (`C2-7`)

### Durable Cursor State

The plugin parses Sentry's RFC 5988 `Link` header honoring both `rel="next"` and Sentry's `results="true"|"false"` attribute (since Sentry always emits a `rel="next"` link even on the final page):

```json
{
  "nextUrl": "https://sentry.io/api/0/projects/<org>/<proj>/issues/?cursor=0:100:0",
  "nextCursor": "0:100:0",
  "watermarkLastSeen": "2026-12-08T16:03:00.000Z",
  "pendingWatermarkLastSeen": "2026-12-08T16:03:00.000Z"
}
```

- While `rel="next"` carries `results="true"`, `nextUrl` is followed verbatim while `pendingWatermarkLastSeen` tracks the max `lastSeen` across pages.
- When `results="false"` (or no next link), the sweep commits `watermarkLastSeen = max(watermarkLastSeen, pendingWatermarkLastSeen)` and clears `nextUrl`.
- Subsequent incremental sweeps query `lastSeen:>=<watermarkLastSeen>`, ensuring items shifted across page boundaries deduplicate cleanly and newly arrived items are never missed.

### Rate-Limit Backoff (`429`, `X-Sentry-Rate-Limits` & `Retry-After`)

- Parses `X-Sentry-Rate-Limits` buckets (`<retry_after>:<categories>:<scope>[:<reason_code>]`, taking the maximum bucket retry delay), `Retry-After`, `X-Sentry-Rate-Limit-Remaining`, and `X-Sentry-Rate-Limit-Reset`.
- On HTTP `429`, returns `events: []`, **preserves the exact last committed `cursorToken`**, and returns `rateLimit: { retryAfterMs, remaining: 0 }` so core records backoff via `IntakeStorePort.recordRateLimitBackoff` and resumes cleanly without loss or duplication.

---

## 5. External Pilot Confirmation Steps (`PENDING_EXTERNAL`)

Live credentialed Sentry verification is required before C2 exit gate sign-off and remains **`PENDING_EXTERNAL`** until executed against a real Sentry sandbox/pilot project:

1. Create a Sentry Internal Integration scoped to the pilot project with `Issue & Event: Read` and webhook subscriptions for `issue` (`created`, `regressed`, `resolved`).
2. Store `SENTRY_AUTH_TOKEN` and `SENTRY_CLIENT_SECRET` in the pilot project's plugin secret store and configure webhook URL `POST /api/factory/intake/webhooks/factory.intake.sentry/<projectId>`.
3. Trigger a fresh issue in the pilot app and confirm signed webhook (`202`) + poll convergence (`occurrenceCount >= 2`, `1` work item, `1` workflow run).
4. Resolve the issue in Sentry, trigger a regression, and empirically confirm Sentry's exact live regression fields (`substatus`, `statusDetails`, `regressedAt` / `substatus_epoch`) match § 2 above.
5. Attach sanitized convergence logs and obtain Gate Signer signature in the § 3.8 Gate Evidence Table.
