// oxlint-disable-next-line effecttsgo/node-builtin-import -- Constant-time HMAC verification for Bugsnag-Integrity webhook signatures.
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

export const BUGSNAG_PLUGIN_NAME = "factory.intake.bugsnag";
export const BUGSNAG_SOURCE_NAME = "bugsnag";
export const BUGSNAG_DEFAULT_API_BASE_URL = "https://api.bugsnag.com";
const DEFAULT_RATE_LIMIT_RETRY_AFTER_MS = 60_000;
const PROACTIVE_RATE_LIMIT_RETRY_AFTER_MS = 30_000;
const MIN_RATE_LIMIT_RETRY_AFTER_MS = 1_000;
const POLL_TIMEOUT_MS = 15_000;
const MAX_POLL_RESPONSE_BYTES = 4 * 1024 * 1024;

export interface BugsnagPluginOptions {
  readonly apiBaseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
}

export interface BugsnagCursorState {
  readonly scopeDigest?: string;
  readonly nextUrl: string | null;
  readonly watermarkUpdatedAt: string | null;
  readonly pendingWatermarkUpdatedAt: string | null;
}

export interface BugsnagErrorPayload {
  readonly id?: unknown;
  readonly errorId?: unknown;
  readonly error_id?: unknown;
  readonly error_class?: unknown;
  readonly errorClass?: unknown;
  readonly exceptionClass?: unknown;
  readonly exception_class?: unknown;
  readonly message?: unknown;
  readonly context?: unknown;
  readonly severity?: unknown;
  readonly status?: unknown;
  readonly url?: unknown;
  readonly html_url?: unknown;
  readonly first_seen?: unknown;
  readonly firstSeen?: unknown;
  readonly firstReceived?: unknown;
  readonly first_received?: unknown;
  readonly last_seen?: unknown;
  readonly lastSeen?: unknown;
  readonly receivedAt?: unknown;
  readonly received_at?: unknown;
  readonly updated_at?: unknown;
  readonly updatedAt?: unknown;
  readonly reopened_at?: unknown;
  readonly reopenedAt?: unknown;
  readonly regressed_at?: unknown;
  readonly regressedAt?: unknown;
  readonly unignored_at?: unknown;
  readonly unignoredAt?: unknown;
  readonly state_changed_at?: unknown;
  readonly stateChangedAt?: unknown;
  readonly times_reopened?: unknown;
  readonly timesReopened?: unknown;
  readonly times_regressed?: unknown;
  readonly timesRegressed?: unknown;
  readonly reopen_count?: unknown;
  readonly reopenCount?: unknown;
  readonly events?: unknown;
  readonly release_stages?: unknown;
  readonly release_stage?: unknown;
  readonly [key: string]: unknown;
}

export interface BugsnagWebhookPayload {
  readonly trigger?: {
    readonly type?: unknown;
    readonly message?: unknown;
  };
  readonly error?: BugsnagErrorPayload;
  readonly project?: {
    readonly id?: unknown;
    readonly name?: unknown;
    readonly url?: unknown;
  };
  readonly delivery_id?: unknown;
  readonly [key: string]: unknown;
}

export interface BugsnagDerivedKeys {
  readonly incidentKey: string;
  readonly occurrenceKey: string;
  readonly trigger: Extract<IntakeSdkTriggerKind, "first_seen" | "reopened">;
  readonly firstSeenAtMs: number;
  readonly observedAtMs: number;
}

const NON_ACTIONABLE_STATUSES = new Set(["fixed", "resolved", "ignored", "snoozed"]);
const NON_ACTIONABLE_TRIGGERS = new Set([
  "fixed",
  "resolved",
  "ignored",
  "snoozed",
  "comment",
  "errorstatemanualchange",
  "error_state_manual_change",
]);
const REOPEN_TRIGGERS = new Set(["reopened", "regressed", "unignored", "errorreopened"]);

const readNonEmptyString = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const formatUtcIso = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms));

const parseIsoTimestamp = (
  value: unknown,
): { readonly iso: string; readonly ms: number } | null => {
  const raw = readNonEmptyString(value);
  if (raw === null) return null;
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

/** Parses durable JSON cursor token persisted by `IntakeStorePort`. */
export const parseBugsnagCursor = (cursorToken: string | null): BugsnagCursorState => {
  if (cursorToken === null || cursorToken.trim().length === 0) {
    return { nextUrl: null, watermarkUpdatedAt: null, pendingWatermarkUpdatedAt: null };
  }
  try {
    const parsed = JSON.parse(cursorToken) as Record<string, unknown>;
    return {
      ...(typeof parsed.scopeDigest === "string" ? { scopeDigest: parsed.scopeDigest } : {}),
      nextUrl: readNonEmptyString(parsed.nextUrl),
      watermarkUpdatedAt: parseIsoTimestamp(parsed.watermarkUpdatedAt)?.iso ?? null,
      pendingWatermarkUpdatedAt: parseIsoTimestamp(parsed.pendingWatermarkUpdatedAt)?.iso ?? null,
    };
  } catch {
    return { nextUrl: null, watermarkUpdatedAt: null, pendingWatermarkUpdatedAt: null };
  }
};

/** Encodes durable cursor state into a compact JSON string. */
export const encodeBugsnagCursor = (state: BugsnagCursorState): string =>
  JSON.stringify({
    scopeDigest: state.scopeDigest,
    nextUrl: state.nextUrl,
    watermarkUpdatedAt: state.watermarkUpdatedAt,
    pendingWatermarkUpdatedAt: state.pendingWatermarkUpdatedAt,
  });

/** Parses RFC 5988 `Link: <...>; rel="next"` header returned by Bugsnag Data Access API. */
export const parseBugsnagLinkHeader = (headerValue: string | null): string | null => {
  if (headerValue === null || headerValue.trim().length === 0) return null;
  for (const segment of headerValue.split(",")) {
    const trimmed = segment.trim();
    const match = /^<([^>]+)>(.*)$/.exec(trimmed);
    if (match === null) continue;
    const url = match[1]?.trim();
    const params = match[2] ?? "";
    if (url !== undefined && url.length > 0 && /;\s*rel="?next"?(?:\s*;|$)/i.test(params)) {
      return url;
    }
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

const parseRateLimitHint = (
  headers: Headers,
  status: number,
  nowMs: number,
): IntakeRateLimitHint | undefined => {
  const remainingHeader = headers.get("x-ratelimit-remaining");
  const remainingParsed =
    remainingHeader !== null && remainingHeader.trim().length > 0 ? Number(remainingHeader) : NaN;
  const remaining =
    Number.isFinite(remainingParsed) && remainingParsed >= 0
      ? Math.floor(remainingParsed)
      : undefined;

  const retryAfterMs = parseRetryAfterMs(headers.get("retry-after"), nowMs);
  const resetHeader = headers.get("x-ratelimit-reset");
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
      retryAfterMs: retryAfterMs ?? resetDelayMs ?? DEFAULT_RATE_LIMIT_RETRY_AFTER_MS,
      remaining: 0,
    };
  }
  if (remaining === 0) {
    return {
      retryAfterMs: retryAfterMs ?? resetDelayMs ?? PROACTIVE_RATE_LIMIT_RETRY_AFTER_MS,
      remaining: 0,
    };
  }
  return undefined;
};

const mapBugsnagSeverity = (raw: unknown): IntakeSdkSeverity => {
  const normalized = readNonEmptyString(raw)?.toLowerCase();
  switch (normalized) {
    case "critical":
    case "fatal":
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
      return "info";
    default:
      return "high";
  }
};

/**
 * Verifies Bugsnag `Bugsnag-Integrity` header (SHA-256 only: `sha256=<64-hex>`) over raw request
 * bytes before JSON parsing or store writes. Rejects deprecated `sha1=` signatures (S2-23).
 */
export const verifyBugsnagIntegrityHeader = (
  request: Pick<IntakeWebhookRequest, "headers" | "rawBody" | "secrets">,
): IntakeWebhookVerifyResult => {
  const secret = readNonEmptyString(request.secrets.BUGSNAG_WEBHOOK_SECRET);
  if (secret === null) {
    return {
      verified: false,
      status: 403,
      reason: "missing_webhook_secret",
    };
  }

  const headerValue = lookupHeaderCaseInsensitive(request.headers, "bugsnag-integrity");
  if (headerValue === undefined || headerValue.trim().length === 0) {
    return {
      verified: false,
      status: 401,
      reason: "missing_signature",
    };
  }

  const match = /^sha256=([0-9a-f]+)$/i.exec(headerValue.trim());
  if (match === null) {
    return {
      verified: false,
      status: 403,
      reason: "invalid_signature_format",
    };
  }

  const providedHex = match[1]!;
  if (providedHex.length !== 64) {
    return {
      verified: false,
      status: 403,
      reason: "invalid_signature_length",
    };
  }

  const expectedHex = NodeCrypto.createHmac("sha256", secret).update(request.rawBody).digest("hex");
  if (!constantTimeEqualHex(providedHex, expectedHex)) {
    return {
      verified: false,
      status: 403,
      reason: "invalid_signature",
    };
  }

  return { verified: true };
};

/**
 * Deterministic vendor-sovereign key derivation for Bugsnag errors (`C2-4`).
 * Returns `null` for non-actionable terminal close/resolve/ignore events so out-of-order closes
 * never create phantom work items.
 */
export const deriveBugsnagKeys = (
  error: BugsnagErrorPayload,
  options?: {
    readonly triggerType?: string | null;
    readonly fallbackNowMs: number;
  },
): BugsnagDerivedKeys | null => {
  const incidentKey =
    readNonEmptyString(error.errorId) ??
    readNonEmptyString(error.error_id) ??
    readNonEmptyString(error.id);
  if (incidentKey === null) return null;

  const normalizedTrigger = readNonEmptyString(options?.triggerType)?.toLowerCase() ?? null;
  const normalizedStatus = readNonEmptyString(error.status)?.toLowerCase() ?? null;

  if (normalizedTrigger !== null && NON_ACTIONABLE_TRIGGERS.has(normalizedTrigger)) {
    return null;
  }
  if (
    normalizedStatus !== null &&
    NON_ACTIONABLE_STATUSES.has(normalizedStatus) &&
    (normalizedTrigger === null || !REOPEN_TRIGGERS.has(normalizedTrigger))
  ) {
    return null;
  }

  const fallbackNowMs = options?.fallbackNowMs ?? 0;
  // S2-13 & R2-S2-15: Support both Data Access API (`first_seen`) and documented webhook (`firstReceived`/`receivedAt`).
  const explicitFirstSeen =
    parseIsoTimestamp(error.first_seen) ??
    parseIsoTimestamp(error.firstSeen) ??
    parseIsoTimestamp(error.firstReceived) ??
    parseIsoTimestamp(error.first_received);

  const explicitLastSeen =
    parseIsoTimestamp(error.last_seen) ??
    parseIsoTimestamp(error.lastSeen) ??
    parseIsoTimestamp(error.receivedAt) ??
    parseIsoTimestamp(error.received_at) ??
    parseIsoTimestamp(error.updated_at) ??
    parseIsoTimestamp(error.updatedAt);

  const lastSeen = explicitLastSeen ??
    explicitFirstSeen ?? {
      iso: formatUtcIso(fallbackNowMs),
      ms: fallbackNowMs,
    };
  const firstSeenMs = explicitFirstSeen?.ms ?? lastSeen.ms;

  const explicitReopen =
    parseIsoTimestamp(error.reopened_at) ??
    parseIsoTimestamp(error.reopenedAt) ??
    parseIsoTimestamp(error.regressed_at) ??
    parseIsoTimestamp(error.regressedAt) ??
    parseIsoTimestamp(error.unignored_at) ??
    parseIsoTimestamp(error.unignoredAt) ??
    parseIsoTimestamp(error.state_changed_at) ??
    parseIsoTimestamp(error.stateChangedAt);

  const rawReopenCount =
    error.timesReopened ??
    error.times_reopened ??
    error.timesRegressed ??
    error.times_regressed ??
    error.reopenCount ??
    error.reopen_count;
  const parsedReopenCount =
    typeof rawReopenCount === "number" && Number.isInteger(rawReopenCount) && rawReopenCount > 0
      ? rawReopenCount
      : typeof rawReopenCount === "string" && /^[1-9]\d*$/.test(rawReopenCount.trim())
        ? Number.parseInt(rawReopenCount.trim(), 10)
        : null;

  const isReopenTrigger = normalizedTrigger !== null && REOPEN_TRIGGERS.has(normalizedTrigger);
  if (explicitReopen !== null || parsedReopenCount !== null || isReopenTrigger) {
    // R2-S2-14: Derive a monotonic reopen key using explicit timestamp, reopen counter, or
    // discrete webhook event timestamp so 2nd+ reopens create new work items.
    const reopenBoundary =
      explicitReopen?.iso ??
      (parsedReopenCount !== null ? `count:${parsedReopenCount}` : null) ??
      (isReopenTrigger ? (explicitLastSeen?.iso ?? formatUtcIso(fallbackNowMs)) : null) ??
      `error:${incidentKey}`;
    const reopenMs = explicitReopen?.ms ?? lastSeen.ms;
    return {
      incidentKey,
      occurrenceKey: `reopen:${reopenBoundary}`,
      trigger: "reopened",
      firstSeenAtMs: firstSeenMs,
      observedAtMs: Math.max(reopenMs, lastSeen.ms),
    };
  }

  return {
    incidentKey,
    occurrenceKey:
      explicitFirstSeen !== null
        ? `initial:${explicitFirstSeen.iso}`
        : `initial:error:${incidentKey}`,
    trigger: "first_seen",
    firstSeenAtMs: firstSeenMs,
    observedAtMs: Math.max(firstSeenMs, lastSeen.ms),
  };
};

const buildBugsnagSummary = (error: BugsnagErrorPayload, incidentKey: string): string => {
  const errorClass =
    readNonEmptyString(error.exceptionClass) ??
    readNonEmptyString(error.exception_class) ??
    readNonEmptyString(error.error_class) ??
    readNonEmptyString(error.errorClass);
  const message = readNonEmptyString(error.message);
  const context = readNonEmptyString(error.context);

  const head =
    errorClass !== null && message !== null
      ? `${errorClass}: ${message}`
      : (errorClass ?? message ?? `Bugsnag error ${incidentKey}`);
  return (context !== null ? `${head} (${context})` : head).slice(0, 2_048);
};

const normalizeBugsnagError = (
  error: BugsnagErrorPayload,
  options: {
    readonly triggerType?: string | null;
    readonly fallbackNowMs: number;
    readonly vendorEventId: string | null;
    readonly rawPayload: Readonly<Record<string, unknown>>;
  },
): IntakeNormalizedEvent | null => {
  const derived = deriveBugsnagKeys(error, {
    ...(options.triggerType === undefined ? {} : { triggerType: options.triggerType }),
    fallbackNowMs: options.fallbackNowMs,
  });
  if (derived === null) return null;

  const sourceRecordUrl = readNonEmptyString(error.html_url) ?? readNonEmptyString(error.url);
  return {
    source: BUGSNAG_SOURCE_NAME,
    incidentKey: derived.incidentKey,
    occurrenceKey: derived.occurrenceKey,
    trigger: derived.trigger,
    summary: buildBugsnagSummary(error, derived.incidentKey),
    sourceRecordUrl,
    severity: mapBugsnagSeverity(error.severity),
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
    throw new Error("Invalid Bugsnag apiBaseUrl.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Bugsnag apiBaseUrl must use https:// (got "${parsed.protocol}").`);
  }
  if (parsed.search || parsed.hash)
    throw new Error("API base URL must not contain a query or fragment.");
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error("Bugsnag apiBaseUrl must not contain embedded credentials.");
  }
  if (isBlockedIntakeHostname(parsed.hostname)) {
    throw new Error(
      `Bugsnag apiBaseUrl host "${parsed.hostname}" is blocked (loopback/private/link-local).`,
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
        `Bugsnag API poll response exceeds ${maxBytes} byte limit (${declared} bytes).`,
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
            throw new Error(`Bugsnag API poll response exceeds ${maxBytes} byte limit.`);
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
    throw new Error(`Bugsnag API poll response exceeds ${maxBytes} byte limit.`);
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
  bugsnagProjectId: string,
  perPage: number,
  watermarkUpdatedAt: string | null,
  releaseStages: ReadonlyArray<string>,
): string => {
  const base = apiBaseUrl.replace(/\/+$/, "");
  const url = new URL(`${base}/projects/${encodeURIComponent(bugsnagProjectId)}/errors`);
  url.searchParams.set("sort", "last_seen");
  url.searchParams.set("direction", "desc");
  url.searchParams.set("per_page", String(perPage));
  if (watermarkUpdatedAt !== null) {
    url.searchParams.set("filters[event.since][][type]", "eq");
    url.searchParams.set("filters[event.since][][value]", watermarkUpdatedAt);
  }
  for (const stage of releaseStages) {
    url.searchParams.append("filters[app.release_stage][][type]", "eq");
    url.searchParams.append("filters[app.release_stage][][value]", stage);
  }
  return url.toString();
};

const resolveReleaseStages = (config: Readonly<Record<string, unknown>>): ReadonlyArray<string> => {
  const raw = config.releaseStages;
  if (!Array.isArray(raw)) return [];
  const stages: Array<string> = [];
  for (const item of raw) {
    const str = readNonEmptyString(item);
    if (str !== null) stages.push(str);
  }
  return stages;
};

/**
 * Creates a Bugsnag pull + signed webhook intake plugin built via `@t3tools/factory-intake-sdk`.
 * Exported as a factory for Wave 2 `C2Runtime.ts` wiring and deterministic test injection.
 */
export const createBugsnagIntakePlugin = (
  options?: BugsnagPluginOptions,
): IntakePluginDefinition => {
  const defaultApiBaseUrl = options?.apiBaseUrl ?? BUGSNAG_DEFAULT_API_BASE_URL;
  const defaultFetch = options?.fetch;

  return defineIntakePlugin({
    manifest: {
      name: BUGSNAG_PLUGIN_NAME,
      version: "1.0.0",
      kind: "intake",
      capabilities: ["intake.poll", "intake.webhook"],
      secretNames: ["BUGSNAG_AUTH_TOKEN", "BUGSNAG_WEBHOOK_SECRET"],
      configSchema: {
        type: "object",
        additionalProperties: true,
        properties: {
          bugsnagProjectId: { type: "string" },
          apiBaseUrl: { type: "string" },
          releaseStages: { type: "array", items: { type: "string" } },
          perPage: { type: "integer", minimum: 1 },
        },
      },
    },
    keyDerivation: {
      incidentKeyField: "error.id",
      incidentKeyRule: "Stable Bugsnag Error ID (error.id) within the configured Bugsnag project.",
      occurrenceKeyRule:
        "Deterministic Bugsnag lifecycle epoch: 'reopen:<reopened_at_iso>' when Bugsnag reports a reopen/regression timestamp (reopened_at, regressed_at, unignored_at, or trigger.type === 'reopened'), else 'initial:<first_seen_iso>'. Timestamps are normalized to UTC ISO-8601 so poll and webhook payloads converge.",
      triggerRules: {
        first_seen: "Emitted for open Bugsnag errors without a reopen/regression epoch.",
        reopened: "Emitted when Bugsnag reports a reopened/regressed error epoch.",
        manual: "Not emitted by automated Bugsnag poll or webhook deliveries.",
      },
      outOfOrderNotes:
        "Stale close/resolve/ignore/snooze events arriving after a reopen are ignored as non-actionable. A reopen arriving before a delayed close deterministically anchors on (error.id, reopen:<reopened_at_iso>) so neither order creates phantom duplicates.",
    },
    signatureScheme: {
      kind: "custom_verifier",
      secretName: "BUGSNAG_WEBHOOK_SECRET",
      description:
        "Verifies Bugsnag-Integrity HMAC header (sha256=<hex> or sha1=<hex>) over exact raw request bytes via constant-time comparison.",
    },

    poll: async (context: IntakePollContext): Promise<IntakePollPage> => {
      const authToken = readNonEmptyString(context.secrets.BUGSNAG_AUTH_TOKEN);
      if (authToken === null) {
        throw new Error("Missing required BUGSNAG_AUTH_TOKEN secret for Bugsnag polling.");
      }

      const fetchImpl = context.fetch ?? defaultFetch ?? globalThis.fetch;
      const apiBaseUrl = readNonEmptyString(context.config.apiBaseUrl) ?? defaultApiBaseUrl;
      const validatedBase = parseValidatedHttpsBaseUrl(apiBaseUrl);
      const bugsnagProjectId =
        readNonEmptyString(context.config.bugsnagProjectId) ?? context.projectId;
      if ([bugsnagProjectId].some((part) => part === "." || part === ".."))
        throw new Error("Invalid project path segment.");
      const configuredPerPage =
        typeof context.config.perPage === "number" && Number.isFinite(context.config.perPage)
          ? Math.floor(context.config.perPage)
          : context.maxItems;
      const perPage = Math.max(1, Math.min(100, Math.min(configuredPerPage, context.maxItems)));

      const releaseStages = resolveReleaseStages(context.config);
      const scopeDigest = NodeCrypto.createHash("sha256")
        .update(JSON.stringify([validatedBase.href, bugsnagProjectId, releaseStages]))
        .digest("hex");
      const stored = parseBugsnagCursor(context.cursorToken);
      const cursor =
        stored.scopeDigest && stored.scopeDigest !== scopeDigest
          ? parseBugsnagCursor(null)
          : stored;
      const initialUrl = buildInitialPollUrl(
        apiBaseUrl,
        bugsnagProjectId,
        perPage,
        cursor.watermarkUpdatedAt,
        releaseStages,
      );

      const requestUrl =
        cursor.nextUrl && isPollPage(cursor.nextUrl, initialUrl) ? cursor.nextUrl : initialUrl;
      const response = await fetchImpl(requestUrl, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(POLL_TIMEOUT_MS),
        headers: {
          Authorization: `token ${authToken}`,
          Accept: "application/json",
          "X-Version": "2",
        },
      });

      const rateLimit = parseRateLimitHint(response.headers, response.status, context.nowMs);
      if (response.status === 429) {
        return {
          events: [],
          nextCursorToken: context.cursorToken,
          hasMore: true,
          ...(rateLimit === undefined ? {} : { rateLimit }),
        };
      }

      if (!response.ok) {
        throw new Error(`Bugsnag API poll failed with HTTP ${response.status}.`);
      }

      const body = await readBoundedJsonResponse(response, MAX_POLL_RESPONSE_BYTES);
      if (!Array.isArray(body)) {
        throw new Error("Bugsnag API poll returned a non-array payload.");
      }

      const events: Array<IntakeNormalizedEvent> = [];
      let pageMaxUpdatedAt = cursor.pendingWatermarkUpdatedAt;

      for (const entry of body) {
        if (entry === null || typeof entry !== "object") continue;
        const errorRecord = entry as BugsnagErrorPayload;
        const entryUpdatedAt =
          parseIsoTimestamp(errorRecord.updated_at)?.iso ??
          parseIsoTimestamp(errorRecord.updatedAt)?.iso ??
          parseIsoTimestamp(errorRecord.last_seen)?.iso ??
          parseIsoTimestamp(errorRecord.lastSeen)?.iso ??
          null;
        pageMaxUpdatedAt = maxIsoTimestamp(pageMaxUpdatedAt, entryUpdatedAt);

        const normalized = normalizeBugsnagError(errorRecord, {
          fallbackNowMs: context.nowMs,
          vendorEventId: readNonEmptyString(errorRecord.id),
          rawPayload: errorRecord,
        });
        if (normalized !== null) {
          events.push(normalized);
        }
      }

      const rawNextUrl = parseBugsnagLinkHeader(response.headers.get("link"));
      // S2-14: Reject cross-origin or non-HTTPS Link next-page URLs before storing or following.
      const nextUrl = rawNextUrl !== null && isPollPage(rawNextUrl, initialUrl) ? rawNextUrl : null;
      const nextCursor: BugsnagCursorState =
        nextUrl !== null
          ? {
              nextUrl,
              watermarkUpdatedAt: cursor.watermarkUpdatedAt,
              pendingWatermarkUpdatedAt: pageMaxUpdatedAt,
            }
          : {
              nextUrl: null,
              watermarkUpdatedAt: maxIsoTimestamp(cursor.watermarkUpdatedAt, pageMaxUpdatedAt),
              pendingWatermarkUpdatedAt: null,
            };

      return {
        events,
        nextCursorToken: encodeBugsnagCursor({ ...nextCursor, scopeDigest }),
        hasMore: nextUrl !== null,
        ...(rateLimit === undefined ? {} : { rateLimit }),
      };
    },

    verifyWebhook: (request: IntakeWebhookRequest): IntakeWebhookVerifyResult =>
      verifyBugsnagIntegrityHeader(request),

    parseWebhook: (request: IntakeWebhookRequest): ReadonlyArray<IntakeNormalizedEvent> => {
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(request.rawBody);
      const payload = JSON.parse(decoded) as BugsnagWebhookPayload;
      if (payload === null || typeof payload !== "object" || payload.error === undefined) {
        return [];
      }

      const triggerType = readNonEmptyString(payload.trigger?.type);
      const deliveryId =
        readNonEmptyString(payload.delivery_id) ??
        readNonEmptyString(payload.error.id) ??
        readNonEmptyString(payload.error.errorId) ??
        readNonEmptyString(payload.error.error_id);

      const normalized = normalizeBugsnagError(payload.error, {
        triggerType,
        fallbackNowMs: request.receivedAtMs,
        vendorEventId: deliveryId,
        rawPayload: payload,
      });
      return normalized === null ? [] : [normalized];
    },
  });
};

/** Default Bugsnag intake plugin instance ready for Wave 2 registration. */
export const BugsnagIntakePlugin: IntakePluginDefinition = createBugsnagIntakePlugin();
