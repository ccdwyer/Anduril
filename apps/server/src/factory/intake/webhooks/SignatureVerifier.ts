// oxlint-disable-next-line effecttsgo/node-builtin-import -- Constant-time HMAC-SHA256 verification via node:crypto.
import * as NodeCrypto from "node:crypto";

import type { IntakePluginDefinition, IntakeWebhookRequest } from "@t3tools/factory-intake-sdk";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const DEFAULT_MAX_AGE_SECONDS = 300;

export type SignatureVerifyOutcome =
  | { readonly verified: true }
  | {
      readonly verified: false;
      readonly status: 401 | 403;
      readonly code: string;
      readonly message: string;
    };

export interface VerifyWebhookSignatureInput {
  readonly adapter: IntakePluginDefinition;
  readonly request: IntakeWebhookRequest;
}

/** Case-insensitive HTTP header lookup returning trimmed value or undefined. */
export const lookupHeaderCaseInsensitive = (
  headers: Readonly<Record<string, string | undefined>>,
  headerName: string,
): string | undefined => {
  const needle = headerName.toLowerCase();
  const matches = Object.keys(headers).filter((key) => key.toLowerCase() === needle);
  return matches.length === 1 ? headers[matches[0]!]?.trim() : undefined;
};

/** Constant-time string equality backed by `crypto.timingSafeEqual`. */
export const constantTimeEqualUtf8 = (left: string, right: string): boolean => {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  if (leftBuf.byteLength !== rightBuf.byteLength) return false;
  return NodeCrypto.timingSafeEqual(leftBuf, rightBuf);
};

/** Computes raw-byte HMAC-SHA256 digest in hex or base64 encoding. */
export const computeHmacSha256 = (
  rawBody: Uint8Array,
  secret: string,
  encoding: "hex" | "base64" = "hex",
): string => NodeCrypto.createHmac("sha256", secret).update(rawBody).digest(encoding);

/** Computes HMAC-SHA256 over `timestamp + "." + rawBody` for timestamp-bound replay protection (S2-23). */
export const computeTimestampedHmacSha256 = (
  timestamp: string,
  rawBody: Uint8Array,
  secret: string,
  encoding: "hex" | "base64" = "hex",
): string =>
  NodeCrypto.createHmac("sha256", secret)
    .update(`${timestamp.trim()}.`, "utf8")
    .update(rawBody)
    .digest(encoding);

const parseWebhookTimestampMs = (raw: string): number | null => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric)) return null;
    // Heuristic: values >= 1e12 are already Unix milliseconds; smaller values are Unix seconds.
    return Math.trunc(numeric >= 1_000_000_000_000 ? numeric : numeric * 1_000);
  }
  const parsedDate = Date.parse(trimmed);
  return Number.isFinite(parsedDate) ? parsedDate : null;
};

/**
 * Verifies raw webhook request bytes according to the plugin's declared `IntakeSignatureScheme`
 * (constant-time HMAC-SHA256 + optional timestamp replay window, or plugin custom verifier).
 * Never parses JSON and never writes to storage.
 */
export const verifyWebhookSignature = Effect.fn("SignatureVerifier.verifyWebhookSignature")(
  function* (input: VerifyWebhookSignatureInput): Effect.fn.Return<SignatureVerifyOutcome> {
    const { adapter, request } = input;
    const scheme = adapter.signatureScheme;

    if (scheme.kind === "none") {
      return {
        verified: false,
        status: 403,
        code: "unsigned_webhook_forbidden",
        message: `Intake plugin "${adapter.manifest.name}" does not allow unsigned webhooks.`,
      };
    }

    if (scheme.kind === "custom_verifier") {
      const secret = request.secrets[scheme.secretName];
      if (secret === undefined || secret.trim().length === 0) {
        return {
          verified: false,
          status: 403,
          code: "missing_webhook_secret",
          message: `Required webhook secret "${scheme.secretName}" is not configured.`,
        };
      }
      if (adapter.verifyWebhook === undefined) {
        return {
          verified: false,
          status: 403,
          code: "missing_custom_verifier",
          message: `Intake plugin "${adapter.manifest.name}" declares custom_verifier without verifyWebhook().`,
        };
      }
      const outcome = yield* Effect.tryPromise({
        try: () => Promise.resolve(adapter.verifyWebhook!(request)),
        catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
      }).pipe(
        Effect.map((res) => ({ ok: true as const, res })),
        Effect.catch((message) => Effect.succeed({ ok: false as const, message })),
      );
      if (!outcome.ok) {
        return {
          verified: false,
          status: 403,
          code: "verifier_error",
          message: "Custom webhook verification failed.",
        };
      }
      if (!outcome.res.verified) {
        return {
          verified: false,
          status: outcome.res.status,
          code: outcome.res.reason,
          message: `Webhook signature verification failed (${outcome.res.reason}).`,
        };
      }
      return { verified: true };
    }

    // `hmac_sha256_header`
    const signatureHeader = lookupHeaderCaseInsensitive(request.headers, scheme.headerName);
    if (signatureHeader === undefined || signatureHeader.trim().length === 0) {
      return {
        verified: false,
        status: 401,
        code: "missing_signature",
        message: `Missing required webhook signature header "${scheme.headerName}".`,
      };
    }

    let verifiedTimestampRaw: string | null = null;
    if (scheme.timestampHeaderName !== undefined && scheme.timestampHeaderName.trim().length > 0) {
      const timestampHeader = lookupHeaderCaseInsensitive(
        request.headers,
        scheme.timestampHeaderName,
      );
      if (timestampHeader === undefined || timestampHeader.trim().length === 0) {
        return {
          verified: false,
          status: 401,
          code: "missing_timestamp",
          message: `Missing required webhook timestamp header "${scheme.timestampHeaderName}".`,
        };
      }
      const timestampMs = parseWebhookTimestampMs(timestampHeader);
      if (timestampMs === null) {
        return {
          verified: false,
          status: 401,
          code: "invalid_timestamp",
          message: `Malformed webhook timestamp header "${scheme.timestampHeaderName}".`,
        };
      }
      const maxAgeSeconds = Math.max(1, scheme.maxAgeSeconds ?? DEFAULT_MAX_AGE_SECONDS);
      if (Math.abs(request.receivedAtMs - timestampMs) > maxAgeSeconds * 1_000) {
        return {
          verified: false,
          status: 403,
          code: "stale_timestamp",
          message: `Webhook timestamp outside allowed ${maxAgeSeconds}s replay window.`,
        };
      }
      verifiedTimestampRaw = timestampHeader.trim();
    }

    const secret = request.secrets[scheme.secretName];
    if (secret === undefined || secret.trim().length === 0) {
      return {
        verified: false,
        status: 403,
        code: "missing_webhook_secret",
        message: `Required webhook secret "${scheme.secretName}" is not configured.`,
      };
    }

    const encoding = scheme.encoding ?? "hex";
    const prefix = scheme.prefix ?? "";
    const provided = signatureHeader.trim();
    if (prefix.length > 0 && !provided.startsWith(prefix)) {
      return {
        verified: false,
        status: 403,
        code: "invalid_signature",
        message: `Webhook signature header "${scheme.headerName}" lacks required prefix "${prefix}".`,
      };
    }

    // S2-23: When a timestamp header is configured, bind the HMAC to `timestamp + "." + rawBody`.
    const expectedDigest =
      verifiedTimestampRaw !== null
        ? computeTimestampedHmacSha256(verifiedTimestampRaw, request.rawBody, secret, encoding)
        : computeHmacSha256(request.rawBody, secret, encoding);
    const providedDigest = provided.slice(prefix.length);
    const normalizedProvided = encoding === "hex" ? providedDigest.toLowerCase() : providedDigest;
    const normalizedExpected = encoding === "hex" ? expectedDigest.toLowerCase() : expectedDigest;

    if (!constantTimeEqualUtf8(normalizedProvided, normalizedExpected)) {
      return {
        verified: false,
        status: 403,
        code: "invalid_signature",
        message: "Webhook HMAC-SHA256 signature verification failed.",
      };
    }

    return { verified: true };
  },
);

/** Effect service for C2-6 raw-byte webhook signature & replay-window verification. */
export class SignatureVerifier extends Context.Service<
  SignatureVerifier,
  {
    readonly verify: (input: VerifyWebhookSignatureInput) => Effect.Effect<SignatureVerifyOutcome>;
  }
>()("t3/factory/intake/webhooks/SignatureVerifier") {}

export const layer = Layer.succeed(
  SignatureVerifier,
  SignatureVerifier.of({
    verify: verifyWebhookSignature,
  }),
);
