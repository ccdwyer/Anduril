// oxlint-disable-next-line effecttsgo/node-builtin-import -- Signs recorded Bugsnag webhook fixtures deterministically.
import * as NodeCrypto from "node:crypto";

import type { BugsnagErrorPayload, BugsnagWebhookPayload } from "../BugsnagPlugin.ts";

export const BUGSNAG_FIXTURE_PROJECT_ID = "proj-bugsnag-demo";
export const BUGSNAG_FIXTURE_API_BASE = "https://bugsnag.fixture.test";
export const BUGSNAG_FIXTURE_AUTH_TOKEN = "bugsnag_test_token_sanitized";
export const BUGSNAG_FIXTURE_WEBHOOK_SECRET = "bugsnag_whsec_sanitized";

export const signBugsnagWebhookFixture = (
  payload: BugsnagWebhookPayload,
  secret: string,
  algorithm: "sha256" | "sha1" = "sha256",
): { readonly rawBody: Uint8Array; readonly integrityHeader: string } => {
  const rawBody = new TextEncoder().encode(JSON.stringify(payload));
  const digest = NodeCrypto.createHmac(algorithm, secret).update(rawBody).digest("hex");
  return {
    rawBody,
    integrityHeader: `${algorithm}=${digest}`,
  };
};

/**
 * C2-7 Fixture 1: Overlapping events across consecutive poll windows + poll/webhook overlap.
 * `err-overlap-01` appears in poll window 1, poll window 2, and a signed webhook delivery.
 */
export const BUGSNAG_OVERLAP_POLL_WINDOW_1: ReadonlyArray<BugsnagErrorPayload> = [
  {
    id: "err-overlap-01",
    error_class: "TypeError",
    message: "Cannot read properties of undefined (reading 'subtotal')",
    context: "CheckoutController#calculate",
    severity: "error",
    status: "open",
    html_url: "https://app.bugsnag.com/acme-demo/web/errors/err-overlap-01",
    first_seen: "2026-12-08T10:00:00Z",
    last_seen: "2026-12-08T10:05:00Z",
    updated_at: "2026-12-08T10:05:00Z",
    events: 4,
  },
];

export const BUGSNAG_OVERLAP_POLL_WINDOW_2: ReadonlyArray<BugsnagErrorPayload> = [
  {
    id: "err-overlap-01",
    error_class: "TypeError",
    message: "Cannot read properties of undefined (reading 'subtotal')",
    context: "CheckoutController#calculate",
    severity: "error",
    status: "open",
    html_url: "https://app.bugsnag.com/acme-demo/web/errors/err-overlap-01",
    first_seen: "2026-12-08T10:00:00.000Z",
    last_seen: "2026-12-08T10:09:00.000Z",
    updated_at: "2026-12-08T10:09:00.000Z",
    events: 9,
  },
  {
    id: "err-overlap-02",
    error_class: "RangeError",
    message: "Invalid currency code",
    context: "CurrencyFormatter#format",
    severity: "warning",
    status: "open",
    html_url: "https://app.bugsnag.com/acme-demo/web/errors/err-overlap-02",
    first_seen: "2026-12-08T10:08:00Z",
    last_seen: "2026-12-08T10:08:30Z",
    updated_at: "2026-12-08T10:08:30Z",
    events: 1,
  },
];

export const BUGSNAG_OVERLAP_WEBHOOK: BugsnagWebhookPayload = {
  delivery_id: "bugsnag-wh-overlap-01",
  trigger: {
    type: "firstException",
    message: "New error in production",
  },
  project: {
    id: BUGSNAG_FIXTURE_PROJECT_ID,
    name: "acme-web-demo",
  },
  error: {
    id: "err-overlap-01",
    errorClass: "TypeError",
    message: "Cannot read properties of undefined (reading 'subtotal')",
    context: "CheckoutController#calculate",
    severity: "error",
    status: "open",
    url: "https://app.bugsnag.com/acme-demo/web/errors/err-overlap-01",
    firstSeen: "2026-12-08T10:00:00.000Z",
    lastSeen: "2026-12-08T10:06:00.000Z",
  },
};

/** C2-7 Fixture 2: Out-of-order close and reopen (initial -> reopen -> stale close -> poll). */
export const BUGSNAG_OOO_INITIAL_WEBHOOK: BugsnagWebhookPayload = {
  delivery_id: "bugsnag-wh-ooo-1",
  trigger: { type: "firstException", message: "Initial exception" },
  error: {
    id: "err-ooo-99",
    errorClass: "NetworkTimeoutError",
    message: "Upstream payment gateway timed out",
    severity: "error",
    status: "open",
    url: "https://app.bugsnag.com/acme-demo/web/errors/err-ooo-99",
    firstSeen: "2026-12-08T11:00:00Z",
    lastSeen: "2026-12-08T11:01:00Z",
  },
};

export const BUGSNAG_OOO_REOPEN_WEBHOOK: BugsnagWebhookPayload = {
  delivery_id: "bugsnag-wh-ooo-2",
  trigger: { type: "reopened", message: "Error reopened after fix" },
  error: {
    id: "err-ooo-99",
    errorClass: "NetworkTimeoutError",
    message: "Upstream payment gateway timed out",
    severity: "error",
    status: "open",
    url: "https://app.bugsnag.com/acme-demo/web/errors/err-ooo-99",
    firstSeen: "2026-12-08T11:00:00Z",
    reopenedAt: "2026-12-08T11:30:00Z",
    lastSeen: "2026-12-08T11:31:00Z",
  },
};

export const BUGSNAG_OOO_STALE_CLOSE_WEBHOOK: BugsnagWebhookPayload = {
  delivery_id: "bugsnag-wh-ooo-3-stale-close",
  trigger: { type: "fixed", message: "Marked fixed in deploy 14" },
  error: {
    id: "err-ooo-99",
    errorClass: "NetworkTimeoutError",
    message: "Upstream payment gateway timed out",
    severity: "error",
    status: "fixed",
    url: "https://app.bugsnag.com/acme-demo/web/errors/err-ooo-99",
    firstSeen: "2026-12-08T11:00:00Z",
    lastSeen: "2026-12-08T11:10:00Z",
  },
};

export const BUGSNAG_OOO_POST_REOPEN_POLL: ReadonlyArray<BugsnagErrorPayload> = [
  {
    id: "err-ooo-99",
    error_class: "NetworkTimeoutError",
    message: "Upstream payment gateway timed out",
    severity: "error",
    status: "open",
    html_url: "https://app.bugsnag.com/acme-demo/web/errors/err-ooo-99",
    first_seen: "2026-12-08T11:00:00.000Z",
    reopened_at: "2026-12-08T11:30:00.000Z",
    last_seen: "2026-12-08T11:35:00.000Z",
    updated_at: "2026-12-08T11:35:00.000Z",
  },
];

/** C2-7 Fixture 3: Mid-batch page boundary shift across Link pagination + incremental watermark sweep. */
export const BUGSNAG_PAGE_SHIFT_PAGE_1: ReadonlyArray<BugsnagErrorPayload> = [
  {
    id: "err-page-3",
    error_class: "StateError",
    message: "Cart state desync #3",
    severity: "error",
    status: "open",
    html_url: "https://app.bugsnag.com/acme-demo/web/errors/err-page-3",
    first_seen: "2026-12-08T12:03:00Z",
    last_seen: "2026-12-08T12:03:00Z",
    updated_at: "2026-12-08T12:03:00Z",
  },
  {
    id: "err-page-2",
    error_class: "StateError",
    message: "Cart state desync #2",
    severity: "error",
    status: "open",
    html_url: "https://app.bugsnag.com/acme-demo/web/errors/err-page-2",
    first_seen: "2026-12-08T12:02:00Z",
    last_seen: "2026-12-08T12:02:00Z",
    updated_at: "2026-12-08T12:02:00Z",
  },
];

export const BUGSNAG_PAGE_SHIFT_PAGE_2: ReadonlyArray<BugsnagErrorPayload> = [
  {
    id: "err-page-2",
    error_class: "StateError",
    message: "Cart state desync #2",
    severity: "error",
    status: "open",
    html_url: "https://app.bugsnag.com/acme-demo/web/errors/err-page-2",
    first_seen: "2026-12-08T12:02:00Z",
    last_seen: "2026-12-08T12:02:00Z",
    updated_at: "2026-12-08T12:02:00Z",
  },
  {
    id: "err-page-1",
    error_class: "StateError",
    message: "Cart state desync #1",
    severity: "error",
    status: "open",
    html_url: "https://app.bugsnag.com/acme-demo/web/errors/err-page-1",
    first_seen: "2026-12-08T12:01:00Z",
    last_seen: "2026-12-08T12:01:00Z",
    updated_at: "2026-12-08T12:01:00Z",
  },
];

export const BUGSNAG_PAGE_SHIFT_NEXT_SWEEP: ReadonlyArray<BugsnagErrorPayload> = [
  {
    id: "err-page-4",
    error_class: "StateError",
    message: "Cart state desync #4 (arrived mid-batch)",
    severity: "critical",
    status: "open",
    html_url: "https://app.bugsnag.com/acme-demo/web/errors/err-page-4",
    first_seen: "2026-12-08T12:04:00Z",
    last_seen: "2026-12-08T12:04:00Z",
    updated_at: "2026-12-08T12:04:00Z",
  },
  {
    id: "err-page-3",
    error_class: "StateError",
    message: "Cart state desync #3",
    severity: "error",
    status: "open",
    html_url: "https://app.bugsnag.com/acme-demo/web/errors/err-page-3",
    first_seen: "2026-12-08T12:03:00Z",
    last_seen: "2026-12-08T12:03:00Z",
    updated_at: "2026-12-08T12:03:00Z",
  },
];

/**
 * C2-7 Fixture 4: Rate limiting (`429`) + Retry-After backoff + resume from last committed cursor.
 */
export const BUGSNAG_RATELIMIT_PAGE_1: ReadonlyArray<BugsnagErrorPayload> = [
  {
    id: "err-rl-01",
    error_class: "QuotaError",
    message: "Background sync queue overflow #1",
    severity: "error",
    status: "open",
    html_url: "https://app.bugsnag.com/acme-demo/web/errors/err-rl-01",
    first_seen: "2026-12-08T13:02:00Z",
    last_seen: "2026-12-08T13:02:00Z",
    updated_at: "2026-12-08T13:02:00Z",
  },
];

export const BUGSNAG_RATELIMIT_PAGE_2: ReadonlyArray<BugsnagErrorPayload> = [
  {
    id: "err-rl-02",
    error_class: "QuotaError",
    message: "Background sync queue overflow #2",
    severity: "error",
    status: "open",
    html_url: "https://app.bugsnag.com/acme-demo/web/errors/err-rl-02",
    first_seen: "2026-12-08T13:01:00Z",
    last_seen: "2026-12-08T13:01:00Z",
    updated_at: "2026-12-08T13:01:00Z",
  },
];
