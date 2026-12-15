// oxlint-disable-next-line effecttsgo/node-builtin-import -- Constant-time HMAC-SHA256 verification for Sentry-Hook-Signature webhooks.
import * as NodeCrypto from "node:crypto";

import {
  defineIntakePlugin,
  type IntakeNormalizedEvent,
  type IntakePluginDefinition,
  type IntakePollContext,
  type IntakePollPage,
  type IntakeRateLimitHint,
  type IntakeSdkSeverity,
  type IntakeSdkTriggerKind,
  type IntakeWebhookRequest,
  type IntakeWebhookVerifyResult,
} from "@t3tools/factory-intake-sdk";
import * as DateTime from "effect/DateTime";

import { lookupHeaderCaseInsensitive } from "../../../intake/webhooks/SignatureVerifier.ts";

export const SENTRY_PLUGIN_NAME = "factory.intake.sentry";
export const SENTRY_SOURCE_NAME = "sentry";
export const SENTRY_DEFAULT_API_BASE_URL = "https://sentry.io/api/0";
const DEFAULT_RATE_LIMIT_RETRY_AFTER_MS = 60_000;
const PROACTIVE_RATE_LIMIT_RETRY_AFTER_MS = 30_000;
const MIN_RATE_LIMIT_RETRY_AFTER_MS = 1_000;
const POLL_TIMEOUT_MS = 15_000;
const MAX_POLL_RESPONSE_BYTES = 4 * 1024 * 1024;

export interface SentryPluginOptions {
  readonly apiBaseUrl?: string;
  readonly organizationSlug?: string;
  readonly projectSlug?: string;
  readonly fetch?: typeof globalThis.fetch;
}

export interface SentryCursorState {
  readonly scopeDigest?: string;
  readonly nextUrl: string | null;
  readonly nextCursor: string | null;
  readonly watermarkLastSeen: string | null;
  readonly pendingWatermarkLastSeen: string | null;
}

export interface SentryStatusDetails {
  readonly regressedAt?: unknown;
  readonly regressed_at?: unknown;
  readonly reopenedAt?: unknown;
  readonly reopened_at?: unknown;
  readonly statusChangedAt?: unknown;
  readonly status_changed_at?: unknown;
  readonly lastStatusChange?: unknown;
  readonly last_status_change?: unknown;
  readonly substatusEpoch?: unknown;
  readonly substatus_epoch?: unknown;
  readonly timesRegressed?: unknown;
  readonly times_regressed?: unknown;
  readonly regressionCount?: unknown;
  readonly regression_count?: unknown;
  readonly [key: string]: unknown;
}

export interface SentryIssuePayload {
  readonly id?: unknown;
  readonly shortId?: unknown;
  readonly title?: unknown;
  readonly culprit?: unknown;
  readonly level?: unknown;
  readonly status?: unknown;
  readonly substatus?: unknown;
  readonly statusDetails?: SentryStatusDetails;
  readonly permalink?: unknown;
  readonly url?: unknown;
  readonly firstSeen?: unknown;
  readonly first_seen?: unknown;
  readonly lastSeen?: unknown;
  readonly last_seen?: unknown;
  readonly regressedAt?: unknown;
  readonly regressed_at?: unknown;
  readonly statusChangedAt?: unknown;
  readonly status_changed_at?: unknown;
  readonly substatusEpoch?: unknown;
  readonly substatus_epoch?: unknown;
  readonly timesRegressed?: unknown;
  readonly times_regressed?: unknown;
  readonly regressionCount?: unknown;
  readonly regression_count?: unknown;
  readonly count?: unknown;
  readonly metadata?: {
    readonly type?: unknown;
    readonly value?: unknown;
  };
  readonly [key: string]: unknown;
}

export interface SentryWebhookPayload {
  readonly action?: unknown;
  readonly installation?: {
    readonly uuid?: unknown;
  };
  readonly data?: {
    readonly issue?: SentryIssuePayload;
    readonly event?: {
      readonly event_id?: unknown;
      readonly issue_id?: unknown;
      readonly title?: unknown;
      readonly web_url?: unknown;
      readonly level?: unknown;
      readonly datetime?: unknown;
      readonly timestamp?: unknown;
      readonly [key: string]: unknown;
    };
  };
  readonly [key: string]: unknown;
}

export interface SentryLinkNext {
  readonly url: string;
  readonly cursor: string | null;
  readonly hasResults: boolean;
}

export interface SentryDerivedKeys {
  readonly incidentKey: string;
  readonly occurrenceKey: string;
  readonly trigger: Extract<IntakeSdkTriggerKind, "first_seen" | "reopened">;
  readonly firstSeenAtMs: number;
  readonly observedAtMs: number;
}

const NON_ACTIONABLE_STATUSES = new Set(["resolved", "ignored", "archived"]);
const NON_ACTIONABLE_ACTIONS = new Set(["resolved", "ignored", "archived", "deleted"]);
const REGRESSION_ACTIONS = new Set(["regressed", "reopened", "unresolved"]);

const readNonEmptyString = (value: unknown): string | null => {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const formatUtcIso = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms));

const parseIsoTimestamp = (
  value: unknown,
): { readonly iso: string; readonly ms: number } | null => {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    const ms = value > 1_000_000_000_000 ? Math.floor(value) : Math.floor(value * 1_000);
    return { iso: formatUtcIso(ms), ms };
  }
  const raw = readNonEmptyString(value);
  if (raw === null) return null;
  const numeric = Number(raw);
  if (Number.isFinite(numeric) && /^\d+(?:\.\d+)?$/.test(raw)) {
    const ms = numeric > 1_000_000_000_000 ? Math.floor(numeric) : Math.floor(numeric * 1_000);
    return { iso: formatUtcIso(ms), ms };
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms) || ms < 0) return null;
  return { iso: formatUtcIso(ms), ms };
};

const maxIsoTimestamp = (left: string | null, right: string | null): string | null => {
  if (left === null) return right;
  if (right === null) return left;
  return Date.parse(right) > Date.parse(left) ? right : left;
};

const constantTimeEqualHex = (left: string, right: string): boolean => {
  const leftBuf = Buffer.from(left.toLowerCase(), "utf8");
  const rightBuf = Buffer.from(right.toLowerCase(), "utf8");
  if (leftBuf.byteLength !== rightBuf.byteLength) return false;
  return NodeCrypto.timingSafeEqual(leftBuf, rightBuf);
};

/** Parses durable Sentry JSON cursor persisted by `IntakeStorePort`. */
export const parseSentryCursor = (cursorToken: string | null): SentryCursorState => {
  if (cursorToken === null || cursorToken.trim().length === 0) {
    return {
      nextUrl: null,
      nextCursor: null,
      watermarkLastSeen: null,
      pendingWatermarkLastSeen: null,
    };
  }
  try {
    const parsed = JSON.parse(cursorToken) as Record<string, unknown>;
    return {
      ...(typeof parsed.scopeDigest === "string" ? { scopeDigest: parsed.scopeDigest } : {}),
      nextUrl: readNonEmptyString(parsed.nextUrl),
      nextCursor: readNonEmptyString(parsed.nextCursor),
      watermarkLastSeen: parseIsoTimestamp(parsed.watermarkLastSeen)?.iso ?? null,
      pendingWatermarkLastSeen: parseIsoTimestamp(parsed.pendingWatermarkLastSeen)?.iso ?? null,
    };
  } catch {
    return {
      nextUrl: null,
      nextCursor: null,
      watermarkLastSeen: null,
      pendingWatermarkLastSeen: null,
    };
  }
};

/** Encodes durable Sentry cursor state into a compact JSON string. */
export const encodeSentryCursor = (state: SentryCursorState): string =>
  JSON.stringify({
    scopeDigest: state.scopeDigest,
    nextUrl: state.nextUrl,
    nextCursor: state.nextCursor,
    watermarkLastSeen: state.watermarkLastSeen,
    pendingWatermarkLastSeen: state.pendingWatermarkLastSeen,
  });

/**
 * Parses Sentry RFC 5988 `Link` header honoring both `rel="next"` and `results="true"`.
 * Sentry always includes a `rel="next"` link even on the final page, setting `results="false"`.
 */
export const parseSentryLinkHeader = (headerValue: string | null): SentryLinkNext | null => {
  if (headerValue === null || headerValue.trim().length === 0) return null;
  for (const segment of headerValue.split(",")) {
    const trimmed = segment.trim();
    const match = /^<([^>]+)>(.*)$/.exec(trimmed);
    if (match === null) continue;
    const url = match[1]?.trim();
    const params = match[2] ?? "";
    if (url === undefined || url.length === 0) continue;
    if (!/;\s*rel="?next"?(?:\s*;|$)/i.test(params)) continue;

    const resultsMatch = /;\s*results="?(true|false)"?(?:\s*;|$)/i.exec(params);
    const hasResults = resultsMatch === null ? true : resultsMatch[1]!.toLowerCase() === "true";
    const cursorMatch = /;\s*cursor="?([^";\s]+)"?/i.exec(params);
    return {
      url,
      cursor: cursorMatch?.[1] ?? null,
      hasResults,
    };
  }
  return null;
};

const parseRetryAfterMs = (headerValue: string | null, nowMs: number): number | null => {
  if (headerValue === null) return null;
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.max(MIN_RATE_LIMIT_RETRY_AFTER_MS, Math.ceil(seconds * 1_000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(MIN_RATE_LIMIT_RETRY_AFTER_MS, dateMs - nowMs);
  }
  return null;
};

/**
 * Parses Sentry `X-Sentry-Rate-Limits`, `Retry-After`, `X-Sentry-Rate-Limit-Remaining`, and
 * `X-Sentry-Rate-Limit-Reset` headers into a normalized `IntakeRateLimitHint`.
 */
export const parseSentryRateLimitHeaders = (
  headers: Headers,
  status: number,
  nowMs: number,
): IntakeRateLimitHint | undefined => {
  const remainingHeader = headers.get("x-sentry-rate-limit-remaining");
  const remainingParsed =
    remainingHeader !== null && remainingHeader.trim().length > 0 ? Number(remainingHeader) : NaN;
  const remaining =
    Number.isFinite(remainingParsed) && remainingParsed >= 0
      ? Math.floor(remainingParsed)
      : undefined;

  let sentryHeaderRetryMs: number | null = null;
  const sentryRateLimits = headers.get("x-sentry-rate-limits");
  if (sentryRateLimits !== null && sentryRateLimits.trim().length > 0) {
    for (const bucket of sentryRateLimits.split(",")) {
      const parts = bucket.trim().split(":");
      const retrySeconds = Number(parts[0]?.trim());
      if (Number.isFinite(retrySeconds) && retrySeconds > 0) {
        const candidateMs = Math.max(
          MIN_RATE_LIMIT_RETRY_AFTER_MS,
          Math.ceil(retrySeconds * 1_000),
        );
        sentryHeaderRetryMs =
          sentryHeaderRetryMs === null ? candidateMs : Math.max(sentryHeaderRetryMs, candidateMs);
      }
    }
  }

  const retryAfterMs = parseRetryAfterMs(headers.get("retry-after"), nowMs);
  const resetHeader = headers.get("x-sentry-rate-limit-reset");
  const resetParsed =
    resetHeader !== null && resetHeader.trim().length > 0 ? Number(resetHeader) : NaN;
  const resetDelayMs =
    Number.isFinite(resetParsed) && resetParsed > 0
      ? Math.max(
          MIN_RATE_LIMIT_RETRY_AFTER_MS,
          resetParsed > 1_000_000_000_000 ? resetParsed - nowMs : resetParsed * 1_000 - nowMs,
        )
      : null;

  if (status === 429) {
    return {
      retryAfterMs:
        sentryHeaderRetryMs ?? retryAfterMs ?? resetDelayMs ?? DEFAULT_RATE_LIMIT_RETRY_AFTER_MS,
      remaining: 0,
    };
  }
  if (remaining === 0 || sentryHeaderRetryMs !== null) {
    return {
      retryAfterMs:
        sentryHeaderRetryMs ?? retryAfterMs ?? resetDelayMs ?? PROACTIVE_RATE_LIMIT_RETRY_AFTER_MS,
      remaining: remaining ?? 0,
    };
  }
  return undefined;
};

const mapSentryLevel = (raw: unknown): IntakeSdkSeverity => {
  const normalized = readNonEmptyString(raw)?.toLowerCase();
  switch (normalized) {
    case "fatal":
    case "critical":
      return "critical";
    case "error":
    case "high":
      return "high";
    case "warning":
    case "medium":
      return "medium";
    case "low":
      return "low";
    case "info":
    case "debug":
      return "info";
    default:
      return "high";
  }
};

/**
 * Verifies Sentry `Sentry-Hook-Signature` (HMAC-SHA256 hex digest with `SENTRY_CLIENT_SECRET`)
 * over exact raw request bytes using constant-time comparison.
 */
export const verifySentrySignature = (
  request: Pick<IntakeWebhookRequest, "headers" | "rawBody" | "secrets">,
): IntakeWebhookVerifyResult => {
  const secret = readNonEmptyString(request.secrets.SENTRY_CLIENT_SECRET);
  if (secret === null) {
    return {
      verified: false,
      status: 403,
      reason: "missing_webhook_secret",
    };
  }

  const signature = lookupHeaderCaseInsensitive(request.headers, "sentry-hook-signature");
  if (signature === undefined || signature.trim().length === 0) {
    return {
      verified: false,
      status: 401,
      reason: "missing_signature",
    };
  }

  const trimmed = signature.trim();
  if (!/^[0-9a-f]{64}$/i.test(trimmed)) {
    return {
      verified: false,
      status: 403,
      reason: "invalid_signature",
    };
  }

  const expected = NodeCrypto.createHmac("sha256", secret).update(request.rawBody).digest("hex");
  if (!constantTimeEqualHex(trimmed, expected)) {
    return {
      verified: false,
      status: 403,
      reason: "invalid_signature",
    };
  }

  return { verified: true };
};

/**
 * Deterministic vendor-sovereign key derivation for Sentry issues (`C2-5`).
 * Returns `null` for non-actionable resolved/ignored/archived notifications so stale closes
 * arriving out of order never spawn phantom work items.
 */
export const deriveSentryKeys = (
  issue: SentryIssuePayload,
  options?: {
    readonly action?: string | null;
    readonly fallbackNowMs: number;
  },
): SentryDerivedKeys | null => {
  const incidentKey = readNonEmptyString(issue.id);
  if (incidentKey === null) return null;

  const normalizedAction = readNonEmptyString(options?.action)?.toLowerCase() ?? null;
  const normalizedStatus = readNonEmptyString(issue.status)?.toLowerCase() ?? null;
  const normalizedSubstatus = readNonEmptyString(issue.substatus)?.toLowerCase() ?? null;

  if (normalizedAction !== null && NON_ACTIONABLE_ACTIONS.has(normalizedAction)) {
    return null;
  }
  if (
    normalizedStatus !== null &&
    NON_ACTIONABLE_STATUSES.has(normalizedStatus) &&
    normalizedSubstatus !== "regressed" &&
    (normalizedAction === null || !REGRESSION_ACTIONS.has(normalizedAction))
  ) {
    return null;
  }

  const fallbackNowMs = options?.fallbackNowMs ?? 0;
  // S2-13: Never derive occurrence keys from moving lastSeen or fallbackNowMs.
  const explicitFirstSeen =
    parseIsoTimestamp(issue.firstSeen) ?? parseIsoTimestamp(issue.first_seen);
  const lastSeen = parseIsoTimestamp(issue.lastSeen) ??
    parseIsoTimestamp(issue.last_seen) ??
    explicitFirstSeen ?? {
      iso: formatUtcIso(fallbackNowMs),
      ms: fallbackNowMs,
    };
  const firstSeenMs = explicitFirstSeen?.ms ?? lastSeen.ms;

  const regressedTimestamp =
    parseIsoTimestamp(issue.regressedAt) ??
    parseIsoTimestamp(issue.regressed_at) ??
    parseIsoTimestamp(issue.statusChangedAt) ??
    parseIsoTimestamp(issue.status_changed_at) ??
    parseIsoTimestamp(issue.statusDetails?.regressedAt) ??
    parseIsoTimestamp(issue.statusDetails?.regressed_at) ??
    parseIsoTimestamp(issue.statusDetails?.reopenedAt) ??
    parseIsoTimestamp(issue.statusDetails?.reopened_at) ??
    parseIsoTimestamp(issue.statusDetails?.statusChangedAt) ??
    parseIsoTimestamp(issue.statusDetails?.status_changed_at) ??
    parseIsoTimestamp(issue.statusDetails?.lastStatusChange) ??
    parseIsoTimestamp(issue.statusDetails?.last_status_change);

  const substatusEpochString =
    readNonEmptyString(issue.substatusEpoch) ??
    readNonEmptyString(issue.substatus_epoch) ??
    readNonEmptyString(issue.statusDetails?.substatusEpoch) ??
    readNonEmptyString(issue.statusDetails?.substatus_epoch);
  const substatusEpochTs = parseIsoTimestamp(substatusEpochString);

  const rawTimesRegressed =
    issue.timesRegressed ??
    issue.times_regressed ??
    issue.regressionCount ??
    issue.regression_count ??
    issue.statusDetails?.timesRegressed ??
    issue.statusDetails?.times_regressed ??
    issue.statusDetails?.regressionCount ??
    issue.statusDetails?.regression_count;
  const parsedTimesRegressed =
    typeof rawTimesRegressed === "number" &&
    Number.isInteger(rawTimesRegressed) &&
    rawTimesRegressed > 0
      ? rawTimesRegressed
      : typeof rawTimesRegressed === "string" && /^[1-9]\d*$/.test(rawTimesRegressed.trim())
        ? Number.parseInt(rawTimesRegressed.trim(), 10)
        : null;

  const isRegressionWebhookAction =
    normalizedAction !== null && REGRESSION_ACTIONS.has(normalizedAction);

  const isRegression =
    regressedTimestamp !== null ||
    substatusEpochString !== null ||
    parsedTimesRegressed !== null ||
    normalizedSubstatus === "regressed" ||
    isRegressionWebhookAction;

  if (isRegression) {
    // R2-S2-14: Derive a monotonic regression boundary from explicit regressedAt / substatusEpoch /
    // timesRegressed, or (for discrete regression webhook events) lastSeen / event timestamp so 2nd+
    // regressions create new work items while repeated polls of an active regressed issue stay stable.
    const explicitLastSeen =
      parseIsoTimestamp(issue.lastSeen) ?? parseIsoTimestamp(issue.last_seen);
    const boundary =
      regressedTimestamp?.iso ??
      substatusEpochTs?.iso ??
      substatusEpochString ??
      (parsedTimesRegressed !== null ? `count:${parsedTimesRegressed}` : null) ??
      (isRegressionWebhookAction ? (explicitLastSeen?.iso ?? formatUtcIso(fallbackNowMs)) : null) ??
      `issue:${incidentKey}`;
    const boundaryMs = regressedTimestamp?.ms ?? substatusEpochTs?.ms ?? lastSeen.ms;
    return {
      incidentKey,
      occurrenceKey: `regressed:${boundary}`,
      trigger: "reopened",
      firstSeenAtMs: firstSeenMs,
      observedAtMs: Math.max(boundaryMs, lastSeen.ms),
    };
  }

  return {
    incidentKey,
    occurrenceKey:
      explicitFirstSeen !== null
        ? `initial:${explicitFirstSeen.iso}`
        : `initial:issue:${incidentKey}`,
    trigger: "first_seen",
    firstSeenAtMs: firstSeenMs,
    observedAtMs: Math.max(firstSeenMs, lastSeen.ms),
  };
};

const buildSentrySummary = (issue: SentryIssuePayload, incidentKey: string): string => {
  const title = readNonEmptyString(issue.title);
  const metaType = readNonEmptyString(issue.metadata?.type);
  const metaValue = readNonEmptyString(issue.metadata?.value);
  const culprit = readNonEmptyString(issue.culprit);
  const shortId = readNonEmptyString(issue.shortId);

  const head =
    title ??
    (metaType !== null && metaValue !== null
      ? `${metaType}: ${metaValue}`
      : (metaType ?? metaValue ?? `Sentry issue ${shortId ?? incidentKey}`));
  return (culprit !== null ? `${head} (${culprit})` : head).slice(0, 2_048);
};

const normalizeSentryIssue = (
  issue: SentryIssuePayload,
  options: {
    readonly action?: string | null;
    readonly fallbackNowMs: number;
    readonly vendorEventId: string | null;
    readonly rawPayload: Readonly<Record<string, unknown>>;
  },
): IntakeNormalizedEvent | null => {
  const derived = deriveSentryKeys(issue, {
    ...(options.action === undefined ? {} : { action: options.action }),
    fallbackNowMs: options.fallbackNowMs,
  });
  if (derived === null) return null;

  const sourceRecordUrl = readNonEmptyString(issue.permalink) ?? readNonEmptyString(issue.url);
  return {
    source: SENTRY_SOURCE_NAME,
    incidentKey: derived.incidentKey,
    occurrenceKey: derived.occurrenceKey,
    trigger: derived.trigger,
    summary: buildSentrySummary(issue, derived.incidentKey),
    sourceRecordUrl,
    severity: mapSentryLevel(issue.level),
    observedAtMs: derived.observedAtMs,
    firstSeenAtMs: derived.firstSeenAtMs,
    vendorEventId: options.vendorEventId,
    rawPayload: options.rawPayload,
  };
};

const isBlockedIpv4Octets = (a: number, b: number): boolean =>
  a === 0 ||
  a === 10 ||
  a === 127 ||
  (a === 100 && b >= 64 && b <= 127) ||
  (a === 169 && b === 254) ||
  (a === 172 && b >= 16 && b <= 31) ||
  (a === 192 && b === 168) ||
  a >= 224;

const isBlockedIntakeHostname = (rawHostname: string): boolean => {
  const host = rawHostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (host.length === 0) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match !== null) {
    const octets = ipv4Match.slice(1).map((part) => Number.parseInt(part, 10));
    if (octets.some((n) => n < 0 || n > 255)) return true;
    return isBlockedIpv4Octets(octets[0]!, octets[1]!);
  }
  if (host.includes(":")) {
    if (
      host === "::" ||
      host === "::1" ||
      host === "0:0:0:0:0:0:0:1" ||
      host === "0:0:0:0:0:0:0:0"
    ) {
      return true;
    }
    const v4MappedDotted = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (v4MappedDotted !== null) {
      return isBlockedIpv4Octets(
        Number.parseInt(v4MappedDotted[1]!, 10),
        Number.parseInt(v4MappedDotted[2]!, 10),
      );
    }
    const v4MappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (v4MappedHex !== null) {
      const hi = Number.parseInt(v4MappedHex[1]!, 16);
      return isBlockedIpv4Octets((hi >> 8) & 0xff, hi & 0xff);
    }
    if (/^(?:fc|fd|fe[89ab]|ff)[0-9a-f]{0,2}:/.test(host)) {
      return true;
    }
  }
  return false;
};

const parseValidatedHttpsBaseUrl = (rawBaseUrl: string): URL => {
  let parsed: URL;
  try {
    parsed = new URL(rawBaseUrl);
  } catch {
    throw new Error("Invalid Sentry apiBaseUrl.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Sentry apiBaseUrl must use https:// (got "${parsed.protocol}").`);
  }
  if (parsed.search || parsed.hash)
    throw new Error("API base URL must not contain a query or fragment.");
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error("Sentry apiBaseUrl must not contain embedded credentials.");
  }
  if (isBlockedIntakeHostname(parsed.hostname)) {
    throw new Error(
      `Sentry apiBaseUrl host "${parsed.hostname}" is blocked (loopback/private/link-local).`,
    );
  }
  return parsed;
};

const readBoundedJsonResponse = async (response: Response, maxBytes: number): Promise<unknown> => {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(
        `Sentry API poll response exceeds ${maxBytes} byte limit (${declared} bytes).`,
      );
    }
  }
  if (response.body !== null) {
    const reader = response.body.getReader();
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value !== undefined) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel();
            throw new Error(`Sentry API poll response exceeds ${maxBytes} byte limit.`);
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder().decode(merged)) as unknown;
  }
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    throw new Error(`Sentry API poll response exceeds ${maxBytes} byte limit.`);
  }
  return JSON.parse(new TextDecoder().decode(buffer)) as unknown;
};

const isPollPage = (candidateUrl: string, initialUrl: string): boolean => {
  try {
    const parsed = new URL(candidateUrl);
    const initial = new URL(initialUrl);
    return (
      parsed.protocol === "https:" &&
      parsed.origin === initial.origin &&
      parsed.pathname === initial.pathname &&
      !parsed.username &&
      !parsed.password &&
      !parsed.hash
    );
  } catch {
    return false;
  }
};

const buildInitialPollUrl = (
  apiBaseUrl: string,
  organizationSlug: string,
  projectSlug: string,
  limit: number,
  query: string,
  watermarkLastSeen: string | null,
): string => {
  const base = apiBaseUrl.replace(/\/+$/, "");
  const url = new URL(
    `${base}/projects/${encodeURIComponent(organizationSlug)}/${encodeURIComponent(projectSlug)}/issues/`,
  );
  url.searchParams.set("sort", "date");
  url.searchParams.set("limit", String(limit));
  const fullQuery =
    watermarkLastSeen !== null ? `${query} lastSeen:>=${watermarkLastSeen}`.trim() : query;
  if (fullQuery.length > 0) {
    url.searchParams.set("query", fullQuery);
  }
  return url.toString();
};

/**
 * Creates a Sentry pull + signed webhook intake plugin built via `@t3tools/factory-intake-sdk`.
 * Exported as a factory for Wave 2 `C2Runtime.ts` wiring and deterministic test injection.
 */
export const createSentryIntakePlugin = (options?: SentryPluginOptions): IntakePluginDefinition => {
  const defaultApiBaseUrl = options?.apiBaseUrl ?? SENTRY_DEFAULT_API_BASE_URL;
  const defaultOrgSlug = options?.organizationSlug ?? "default-org";
  const defaultProjectSlug = options?.projectSlug;
  const defaultFetch = options?.fetch;

  return defineIntakePlugin({
    manifest: {
      name: SENTRY_PLUGIN_NAME,
      version: "1.0.0",
      kind: "intake",
      capabilities: ["intake.poll", "intake.webhook"],
      secretNames: ["SENTRY_AUTH_TOKEN", "SENTRY_CLIENT_SECRET"],
      configSchema: {
        type: "object",
        additionalProperties: true,
        properties: {
          organizationSlug: { type: "string" },
          projectSlug: { type: "string" },
          apiBaseUrl: { type: "string" },
          query: { type: "string" },
          limit: { type: "integer", minimum: 1 },
        },
      },
    },
    keyDerivation: {
      incidentKeyField: "issue.id",
      incidentKeyRule:
        "Stable Sentry Issue ID (String(issue.id).trim()) within the Sentry project.",
      occurrenceKeyRule:
        "Deterministic Sentry regression/reopen boundary: 'regressed:<regressedAtIso|substatus_epoch>' when Sentry reports a regression/reopen (regressedAt, statusDetails.regressedAt, substatus_epoch, substatus === 'regressed', or webhook action in {'regressed','reopened','unresolved'}), else 'initial:<firstSeenIso>'.",
      triggerRules: {
        first_seen: "Emitted for unresolved Sentry issues without a regression/reopen boundary.",
        reopened: "Emitted when Sentry reports a regressed or reopened issue boundary.",
        manual: "Not emitted by automated Sentry poll or webhook deliveries.",
      },
      outOfOrderNotes:
        "Resolved, ignored, and archived notifications without an active regression do not emit work items. Stale close deliveries arriving after a regression or regressions arriving before delayed closes deterministically anchor on (issue.id, regressed:<boundary>).",
    },
    signatureScheme: {
      kind: "hmac_sha256_header",
      headerName: "sentry-hook-signature",
      secretName: "SENTRY_CLIENT_SECRET",
      encoding: "hex",
    },

    poll: async (context: IntakePollContext): Promise<IntakePollPage> => {
      const authToken = readNonEmptyString(context.secrets.SENTRY_AUTH_TOKEN);
      if (authToken === null) {
        throw new Error("Missing required SENTRY_AUTH_TOKEN secret for Sentry polling.");
      }

      const fetchImpl = context.fetch ?? defaultFetch ?? globalThis.fetch;
      const apiBaseUrl = readNonEmptyString(context.config.apiBaseUrl) ?? defaultApiBaseUrl;
      const validatedBase = parseValidatedHttpsBaseUrl(apiBaseUrl);
      const organizationSlug =
        readNonEmptyString(context.config.organizationSlug) ?? defaultOrgSlug;
      const projectSlug =
        readNonEmptyString(context.config.projectSlug) ?? defaultProjectSlug ?? context.projectId;
      const query = readNonEmptyString(context.config.query) ?? "is:unresolved";
      if ([organizationSlug, projectSlug].some((part) => part === "." || part === ".."))
        throw new Error("Invalid project path segment.");
      const configuredLimit =
        typeof context.config.limit === "number" && Number.isFinite(context.config.limit)
          ? Math.floor(context.config.limit)
          : context.maxItems;
      const limit = Math.max(1, Math.min(100, Math.min(configuredLimit, context.maxItems)));

      const scopeDigest = NodeCrypto.createHash("sha256")
        .update(JSON.stringify([validatedBase.href, organizationSlug, projectSlug, query]))
        .digest("hex");
      const stored = parseSentryCursor(context.cursorToken);
      const cursor =
        stored.scopeDigest && stored.scopeDigest !== scopeDigest ? parseSentryCursor(null) : stored;
      const initialUrl = buildInitialPollUrl(
        apiBaseUrl,
        organizationSlug,
        projectSlug,
        limit,
        query,
        cursor.watermarkLastSeen,
      );

      const requestUrl =
        cursor.nextUrl && isPollPage(cursor.nextUrl, initialUrl) ? cursor.nextUrl : initialUrl;
      const response = await fetchImpl(requestUrl, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(POLL_TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${authToken}`,
          Accept: "application/json",
        },
      });

      const rateLimit = parseSentryRateLimitHeaders(
        response.headers,
        response.status,
        context.nowMs,
      );
      if (response.status === 429) {
        return {
          events: [],
          nextCursorToken: context.cursorToken,
          hasMore: true,
          ...(rateLimit === undefined ? {} : { rateLimit }),
        };
      }

      if (!response.ok) {
        throw new Error(`Sentry API poll failed with HTTP ${response.status}.`);
      }

      const body = await readBoundedJsonResponse(response, MAX_POLL_RESPONSE_BYTES);
      if (!Array.isArray(body)) {
        throw new Error("Sentry API poll returned a non-array payload.");
      }

      const events: Array<IntakeNormalizedEvent> = [];
      let pageMaxLastSeen = cursor.pendingWatermarkLastSeen;

      for (const entry of body) {
        if (entry === null || typeof entry !== "object") continue;
        const issue = entry as SentryIssuePayload;
        const issueLastSeen =
          parseIsoTimestamp(issue.lastSeen)?.iso ?? parseIsoTimestamp(issue.last_seen)?.iso ?? null;
        pageMaxLastSeen = maxIsoTimestamp(pageMaxLastSeen, issueLastSeen);

        const normalized = normalizeSentryIssue(issue, {
          fallbackNowMs: context.nowMs,
          vendorEventId: readNonEmptyString(issue.id),
          rawPayload: issue,
        });
        if (normalized !== null) {
          events.push(normalized);
        }
      }

      const nextLink = parseSentryLinkHeader(response.headers.get("link"));
      // S2-14: Reject cross-origin or non-HTTPS Link next-page URLs before storing or following.
      const safeNextLink =
        nextLink !== null && nextLink.hasResults && isPollPage(nextLink.url, initialUrl)
          ? nextLink
          : null;
      const hasMore = safeNextLink !== null;
      const nextCursor: SentryCursorState = hasMore
        ? {
            nextUrl: safeNextLink.url,
            nextCursor: safeNextLink.cursor,
            watermarkLastSeen: cursor.watermarkLastSeen,
            pendingWatermarkLastSeen: pageMaxLastSeen,
          }
        : {
            nextUrl: null,
            nextCursor: null,
            watermarkLastSeen: maxIsoTimestamp(cursor.watermarkLastSeen, pageMaxLastSeen),
            pendingWatermarkLastSeen: null,
          };

      return {
        events,
        nextCursorToken: encodeSentryCursor({ ...nextCursor, scopeDigest }),
        hasMore,
        ...(rateLimit === undefined ? {} : { rateLimit }),
      };
    },

    verifyWebhook: (request: IntakeWebhookRequest): IntakeWebhookVerifyResult =>
      verifySentrySignature(request),

    parseWebhook: (request: IntakeWebhookRequest): ReadonlyArray<IntakeNormalizedEvent> => {
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(request.rawBody);
      const payload = JSON.parse(decoded) as SentryWebhookPayload;
      if (payload === null || typeof payload !== "object" || payload.data === undefined) {
        return [];
      }

      const action = readNonEmptyString(payload.action);
      const issue = payload.data.issue;
      if (issue !== undefined && typeof issue === "object") {
        const normalized = normalizeSentryIssue(issue, {
          action,
          fallbackNowMs: request.receivedAtMs,
          vendorEventId: readNonEmptyString(issue.id),
          rawPayload: payload,
        });
        return normalized === null ? [] : [normalized];
      }

      const event = payload.data.event;
      if (event !== undefined && typeof event === "object") {
        const issueId = readNonEmptyString(event.issue_id);
        if (issueId === null) return [];
        // S2-13: Omit firstSeen on event webhooks so occurrenceKey anchors stably on `initial:issue:<issueId>`
        // and coalesces with other event webhooks and Sentry poll items into a single work item.
        const syntheticIssue: SentryIssuePayload = {
          id: issueId,
          title: event.title,
          level: event.level,
          status: "unresolved",
          permalink: event.web_url,
          lastSeen: event.datetime ?? event.timestamp,
        };
        const normalized = normalizeSentryIssue(syntheticIssue, {
          action,
          fallbackNowMs: request.receivedAtMs,
          vendorEventId: readNonEmptyString(event.event_id) ?? issueId,
          rawPayload: payload,
        });
        return normalized === null ? [] : [normalized];
      }

      return [];
    },
  });
};

/** Default Sentry intake plugin instance ready for Wave 2 registration. */
export const SentryIntakePlugin: IntakePluginDefinition = createSentryIntakePlugin();
