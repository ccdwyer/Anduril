// oxlint-disable-next-line effecttsgo/node-builtin-import -- Signs recorded Sentry webhook fixtures deterministically.
import * as NodeCrypto from "node:crypto";

import type { SentryIssuePayload, SentryWebhookPayload } from "../SentryPlugin.ts";

export const SENTRY_FIXTURE_ORG_SLUG = "acme-demo";
export const SENTRY_FIXTURE_PROJECT_ID = "proj-sentry-demo";
export const SENTRY_FIXTURE_API_BASE = "https://sentry.fixture.test/api/0";
export const SENTRY_FIXTURE_AUTH_TOKEN = "sntrys_sanitized_test_token";
export const SENTRY_FIXTURE_CLIENT_SECRET = "sentry_client_secret_sanitized";

export const signSentryWebhookFixture = (
  payload: SentryWebhookPayload,
  clientSecret: string,
): { readonly rawBody: Uint8Array; readonly signatureHeader: string } => {
  const rawBody = new TextEncoder().encode(JSON.stringify(payload));
  const signatureHeader = NodeCrypto.createHmac("sha256", clientSecret)
    .update(rawBody)
    .digest("hex");
  return { rawBody, signatureHeader };
};

/**
 * C2-7 Fixture 1: Overlapping issues across poll windows + poll/webhook convergence.
 */
export const SENTRY_OVERLAP_POLL_WINDOW_1: ReadonlyArray<SentryIssuePayload> = [
  {
    id: "9001001",
    shortId: "WEB-101",
    title: "ReferenceError: checkoutSession is not defined",
    culprit: "src/checkout/submitOrder.ts",
    level: "error",
    status: "unresolved",
    substatus: "new",
    permalink: "https://sentry.io/organizations/acme-demo/issues/9001001/",
    firstSeen: "2026-12-08T14:00:00Z",
    lastSeen: "2026-12-08T14:04:00Z",
    count: "3",
  },
];

export const SENTRY_OVERLAP_POLL_WINDOW_2: ReadonlyArray<SentryIssuePayload> = [
  {
    id: "9001001",
    shortId: "WEB-101",
    title: "ReferenceError: checkoutSession is not defined",
    culprit: "src/checkout/submitOrder.ts",
    level: "error",
    status: "unresolved",
    substatus: "ongoing",
    permalink: "https://sentry.io/organizations/acme-demo/issues/9001001/",
    firstSeen: "2026-12-08T14:00:00.000Z",
    lastSeen: "2026-12-08T14:09:00.000Z",
    count: "8",
  },
  {
    id: "9001002",
    shortId: "WEB-102",
    title: "SyntaxError: Unexpected token in promo response",
    culprit: "src/checkout/promoClient.ts",
    level: "warning",
    status: "unresolved",
    substatus: "new",
    permalink: "https://sentry.io/organizations/acme-demo/issues/9001002/",
    firstSeen: "2026-12-08T14:07:00Z",
    lastSeen: "2026-12-08T14:07:30Z",
    count: "1",
  },
];

export const SENTRY_OVERLAP_WEBHOOK: SentryWebhookPayload = {
  action: "created",
  installation: { uuid: "inst-sentry-demo" },
  data: {
    issue: {
      id: "9001001",
      shortId: "WEB-101",
      title: "ReferenceError: checkoutSession is not defined",
      culprit: "src/checkout/submitOrder.ts",
      level: "error",
      status: "unresolved",
      substatus: "new",
      permalink: "https://sentry.io/organizations/acme-demo/issues/9001001/",
      firstSeen: "2026-12-08T14:00:00.000Z",
      lastSeen: "2026-12-08T14:05:00.000Z",
    },
  },
};

/** C2-7 Fixture 2: Out-of-order close and regression/reopen (created -> regressed -> stale resolved -> poll). */
export const SENTRY_OOO_INITIAL_WEBHOOK: SentryWebhookPayload = {
  action: "created",
  data: {
    issue: {
      id: "9002099",
      shortId: "API-209",
      title: "PostgresPoolExhaustedError: connection acquire timeout",
      level: "fatal",
      status: "unresolved",
      substatus: "new",
      permalink: "https://sentry.io/organizations/acme-demo/issues/9002099/",
      firstSeen: "2026-12-08T15:00:00Z",
      lastSeen: "2026-12-08T15:01:00Z",
    },
  },
};

export const SENTRY_OOO_REGRESSED_WEBHOOK: SentryWebhookPayload = {
  action: "regressed",
  data: {
    issue: {
      id: "9002099",
      shortId: "API-209",
      title: "PostgresPoolExhaustedError: connection acquire timeout",
      level: "fatal",
      status: "unresolved",
      substatus: "regressed",
      regressedAt: "2026-12-08T15:45:00Z",
      permalink: "https://sentry.io/organizations/acme-demo/issues/9002099/",
      firstSeen: "2026-12-08T15:00:00Z",
      lastSeen: "2026-12-08T15:46:00Z",
    },
  },
};

export const SENTRY_OOO_STALE_RESOLVED_WEBHOOK: SentryWebhookPayload = {
  action: "resolved",
  data: {
    issue: {
      id: "9002099",
      shortId: "API-209",
      title: "PostgresPoolExhaustedError: connection acquire timeout",
      level: "fatal",
      status: "resolved",
      permalink: "https://sentry.io/organizations/acme-demo/issues/9002099/",
      firstSeen: "2026-12-08T15:00:00Z",
      lastSeen: "2026-12-08T15:10:00Z",
    },
  },
};

export const SENTRY_OOO_POST_REGRESSION_POLL: ReadonlyArray<SentryIssuePayload> = [
  {
    id: "9002099",
    shortId: "API-209",
    title: "PostgresPoolExhaustedError: connection acquire timeout",
    level: "fatal",
    status: "unresolved",
    substatus: "regressed",
    statusDetails: {
      regressedAt: "2026-12-08T15:45:00.000Z",
    },
    permalink: "https://sentry.io/organizations/acme-demo/issues/9002099/",
    firstSeen: "2026-12-08T15:00:00.000Z",
    lastSeen: "2026-12-08T15:50:00.000Z",
  },
];

/**
 * C2-7 Fixture 3: Page boundary shifting mid-batch across Sentry Link cursor pagination.
 */
export const SENTRY_PAGE_SHIFT_PAGE_1: ReadonlyArray<SentryIssuePayload> = [
  {
    id: "9003003",
    shortId: "WEB-303",
    title: "Worker crash #3",
    level: "error",
    status: "unresolved",
    permalink: "https://sentry.io/organizations/acme-demo/issues/9003003/",
    firstSeen: "2026-12-08T16:03:00Z",
    lastSeen: "2026-12-08T16:03:00Z",
  },
  {
    id: "9003002",
    shortId: "WEB-302",
    title: "Worker crash #2",
    level: "error",
    status: "unresolved",
    permalink: "https://sentry.io/organizations/acme-demo/issues/9003002/",
    firstSeen: "2026-12-08T16:02:00Z",
    lastSeen: "2026-12-08T16:02:00Z",
  },
];

export const SENTRY_PAGE_SHIFT_PAGE_2: ReadonlyArray<SentryIssuePayload> = [
  {
    id: "9003002",
    shortId: "WEB-302",
    title: "Worker crash #2",
    level: "error",
    status: "unresolved",
    permalink: "https://sentry.io/organizations/acme-demo/issues/9003002/",
    firstSeen: "2026-12-08T16:02:00Z",
    lastSeen: "2026-12-08T16:02:00Z",
  },
  {
    id: "9003001",
    shortId: "WEB-301",
    title: "Worker crash #1",
    level: "error",
    status: "unresolved",
    permalink: "https://sentry.io/organizations/acme-demo/issues/9003001/",
    firstSeen: "2026-12-08T16:01:00Z",
    lastSeen: "2026-12-08T16:01:00Z",
  },
];

export const SENTRY_PAGE_SHIFT_NEXT_SWEEP: ReadonlyArray<SentryIssuePayload> = [
  {
    id: "9003004",
    shortId: "WEB-304",
    title: "Worker crash #4 (arrived mid-batch)",
    level: "fatal",
    status: "unresolved",
    permalink: "https://sentry.io/organizations/acme-demo/issues/9003004/",
    firstSeen: "2026-12-08T16:04:00Z",
    lastSeen: "2026-12-08T16:04:00Z",
  },
  {
    id: "9003003",
    shortId: "WEB-303",
    title: "Worker crash #3",
    level: "error",
    status: "unresolved",
    permalink: "https://sentry.io/organizations/acme-demo/issues/9003003/",
    firstSeen: "2026-12-08T16:03:00Z",
    lastSeen: "2026-12-08T16:03:00Z",
  },
];

/**
 * C2-7 Fixture 4: Rate limiting (`429`) with `X-Sentry-Rate-Limits` + `Retry-After` and clean resume.
 */
export const SENTRY_RATELIMIT_PAGE_1: ReadonlyArray<SentryIssuePayload> = [
  {
    id: "9004001",
    shortId: "WEB-401",
    title: "Rate limit resume item #1",
    level: "error",
    status: "unresolved",
    permalink: "https://sentry.io/organizations/acme-demo/issues/9004001/",
    firstSeen: "2026-12-08T17:02:00Z",
    lastSeen: "2026-12-08T17:02:00Z",
  },
];

export const SENTRY_RATELIMIT_PAGE_2: ReadonlyArray<SentryIssuePayload> = [
  {
    id: "9004002",
    shortId: "WEB-402",
    title: "Rate limit resume item #2",
    level: "error",
    status: "unresolved",
    permalink: "https://sentry.io/organizations/acme-demo/issues/9004002/",
    firstSeen: "2026-12-08T17:01:00Z",
    lastSeen: "2026-12-08T17:01:00Z",
  },
];
