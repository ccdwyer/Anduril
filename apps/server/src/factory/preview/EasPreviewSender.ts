// @effect-diagnostics nodeBuiltinImport:off -- Deterministic SHA-256 readback keys for EAS submissions.
import * as NodeCrypto from "node:crypto";

import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  OutboundSenderRegistryPort,
  type RegisteredOutboundEffectHandler,
} from "../b2/ports/OutboundSenderRegistryPort.ts";
import { type OutboundEffect, OutboundSendError } from "../steering/OutboundEffectSender.ts";

export const EAS_UPDATE_EFFECT_TYPE = "preview.eas_update" as const;
export const EAS_SUBMIT_EFFECT_TYPE = "build.eas_submit" as const;
export const DEFAULT_EAS_PREVIEW_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

const SENSITIVE_QUERY_KEYS = new Set([
  "password",
  "passwd",
  "pass",
  "pwd",
  "token",
  "access_token",
  "secret",
  "api_key",
  "apikey",
]);

/**
 * Strictly validates that an EAS preview/install URL uses `http:` or `https:`, strips any
 * embedded URL credentials (`user:pass@`), and rejects cleartext password/token query parameters.
 */
export function sanitizeEasPreviewUrl(rawUrl: string): Effect.Effect<string, OutboundSendError> {
  return Effect.try({
    try: () => {
      const parsed = new URL(rawUrl.trim());
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(
          `EAS preview URL "${rawUrl}" must use http: or https: (received "${parsed.protocol}").`,
        );
      }
      parsed.username = "";
      parsed.password = "";
      for (const key of Array.from(parsed.searchParams.keys())) {
        if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
          parsed.searchParams.delete(key);
        }
      }
      return parsed.toString();
    },
    catch: (cause) =>
      new OutboundSendError({
        operation: "preview.eas.invalid_url",
        cause,
      }),
  });
}

/**
 * Deterministic client-embedded readback lookup key persisted alongside EAS build/update metadata
 * (`factory-effect-<sha256(effectKey).slice(0,24)>`). Enables post-timeout/crash reconciliation
 * with zero blind retries.
 */
export function computeEasReadbackKey(effectKey: string): string {
  const digest = NodeCrypto.createHash("sha256").update(effectKey).digest("hex").slice(0, 24);
  return `factory-effect-${digest}`;
}

export const EasEffectPayload = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  runId: TrimmedNonEmptyString,
  stepId: TrimmedNonEmptyString,
  testedHead: TrimmedNonEmptyString,
  buildId: TrimmedNonEmptyString,
  runtimeVersion: Schema.NullOr(TrimmedNonEmptyString),
  nativeFingerprint: Schema.NullOr(TrimmedNonEmptyString),
  verifiedOnBinaryId: TrimmedNonEmptyString,
  platform: Schema.optional(Schema.Literals(["ios", "android"])),
  easProjectId: Schema.optional(TrimmedNonEmptyString),
  approvedBinaryId: Schema.optional(TrimmedNonEmptyString),
  targetDeviceRuntimeVersion: Schema.optional(TrimmedNonEmptyString),
  profile: Schema.optional(TrimmedNonEmptyString),
  channel: Schema.optional(TrimmedNonEmptyString),
  ttlMs: Schema.optional(NonNegativeInt),
});
export type EasEffectPayload = typeof EasEffectPayload.Type;

export const EasPreviewProvenance = Schema.Literals([
  "ios_simulator_build",
  "eas_device_build",
  "eas_ota_update",
]);
export type EasPreviewProvenance = typeof EasPreviewProvenance.Type;

export const EasRemoteRefPayload = Schema.Struct({
  kind: Schema.Literals(["ios_device_build", "eas_compatible_update"]),
  easId: TrimmedNonEmptyString,
  readbackKey: TrimmedNonEmptyString,
  previewUrl: TrimmedNonEmptyString,
  expiresAtMs: NonNegativeInt,
  installableBinaryId: Schema.optional(TrimmedNonEmptyString),
  provenance: Schema.optional(EasPreviewProvenance),
  /** Always `false` until physical device install/open readback is confirmed; QR/URL alone never proves install. */
  deviceInstallVerified: Schema.optional(Schema.Boolean),
  runtimeVersion: Schema.optional(TrimmedNonEmptyString),
  updateGroupId: Schema.optional(TrimmedNonEmptyString),
});
export type EasRemoteRefPayload = typeof EasRemoteRefPayload.Type;

const decodeEasPayload = Schema.decodeSync(Schema.fromJsonString(EasEffectPayload));
const encodeEasRemoteRef = Schema.encodeSync(Schema.fromJsonString(EasRemoteRefPayload));

export interface EasSubmissionRecord {
  readonly kind: "ios_device_build" | "eas_compatible_update";
  readonly easId: string;
  readonly readbackKey: string;
  readonly previewUrl: string;
  readonly expiresAtMs: number;
  readonly installableBinaryId?: string;
  readonly provenance?: EasPreviewProvenance;
  /** Physical device installation is NEVER claimed from a submitted build or QR/URL alone. */
  readonly deviceInstallVerified?: boolean;
  readonly runtimeVersion?: string;
  readonly updateGroupId?: string;
}

export interface EasTransport {
  readonly submitBuild: (input: {
    readonly effectKey: string;
    readonly readbackKey: string;
    readonly payload: EasEffectPayload;
  }) => Effect.Effect<
    | { readonly _tag: "Confirmed"; readonly record: EasSubmissionRecord }
    | { readonly _tag: "Rejected" },
    OutboundSendError
  >;
  readonly publishUpdate: (input: {
    readonly effectKey: string;
    readonly readbackKey: string;
    readonly payload: EasEffectPayload;
  }) => Effect.Effect<
    | { readonly _tag: "Confirmed"; readonly record: EasSubmissionRecord }
    | { readonly _tag: "Rejected" },
    OutboundSendError
  >;
  readonly lookupByReadbackKey: (input: {
    readonly readbackKey: string;
    readonly effectType: typeof EAS_SUBMIT_EFFECT_TYPE | typeof EAS_UPDATE_EFFECT_TYPE;
  }) => Effect.Effect<
    | { readonly _tag: "Found"; readonly record: EasSubmissionRecord }
    | { readonly _tag: "NotSent" }
    | { readonly _tag: "Unknown" },
    OutboundSendError
  >;
}

/** Alias exported for Wave 2 wiring symmetry with `WebPreviewTransport`. */
export type EasPreviewTransport = EasTransport;

export type LoopbackEasFailureMode =
  | "none"
  /** Simulates network timeout AFTER remote EAS accepted and created the build/update. */
  | "timeout_after_accept"
  /** Simulates network failure BEFORE remote EAS created anything (readback returns NotSent). */
  | "timeout_before_accept"
  /** Simulates ambiguous failure where readback also remains Unknown until resolved. */
  | "timeout_unknown"
  | "reject";

export interface LoopbackEasTransportHandle {
  readonly transport: EasTransport;
  readonly setFailureMode: (mode: LoopbackEasFailureMode) => void;
  readonly recordsByReadbackKey: () => ReadonlyMap<string, EasSubmissionRecord>;
  readonly submissionCount: (readbackKey?: string) => number;
}

/**
 * Clean loopback/fake EAS transport for automated tests and offline development.
 * Embeds `readbackKey` in recorded metadata and supports simulating post-accept timeouts so
 * reconciliation can be proven with zero duplicate submissions.
 */
export function makeLoopbackEasTransport(options?: {
  readonly baseUrl?: string;
  readonly defaultTtlMs?: number;
  readonly nowMs?: () => number;
  readonly initialFailureMode?: LoopbackEasFailureMode;
}): LoopbackEasTransportHandle {
  const baseUrl = (options?.baseUrl ?? "https://expo.dev/accounts/factory/projects/app").replace(
    /\/+$/,
    "",
  );
  const defaultTtlMs = options?.defaultTtlMs ?? DEFAULT_EAS_PREVIEW_TTL_MS;
  let failureMode: LoopbackEasFailureMode = options?.initialFailureMode ?? "none";
  const records = new Map<string, EasSubmissionRecord>();
  const unknownKeys = new Set<string>();
  const submitCounts = new Map<string, number>();
  let totalSubmissions = 0;

  const bump = (readbackKey: string) => {
    totalSubmissions += 1;
    submitCounts.set(readbackKey, (submitCounts.get(readbackKey) ?? 0) + 1);
  };

  const makeRecord = (
    kind: "ios_device_build" | "eas_compatible_update",
    readbackKey: string,
    payload: EasEffectPayload,
    now: number,
  ): EasSubmissionRecord => {
    const suffix = NodeCrypto.createHash("sha256")
      .update(`${kind}:${readbackKey}:${payload.testedHead}:${payload.buildId}`)
      .digest("hex")
      .slice(0, 12);
    const easId = kind === "ios_device_build" ? `eas-build-${suffix}` : `eas-update-${suffix}`;
    const ttlMs = payload.ttlMs ?? defaultTtlMs;
    const previewUrl =
      kind === "ios_device_build"
        ? `${baseUrl}/builds/${easId}?install=internal`
        : `${baseUrl}/updates/${easId}`;
    return {
      kind,
      easId,
      readbackKey,
      previewUrl,
      expiresAtMs: now + ttlMs,
      provenance: kind === "ios_device_build" ? "eas_device_build" : "eas_ota_update",
      deviceInstallVerified: false,
      ...(payload.runtimeVersion !== null ? { runtimeVersion: payload.runtimeVersion } : {}),
      ...(kind === "ios_device_build" ? { installableBinaryId: easId } : {}),
    };
  };

  const handleSubmit = Effect.fn("LoopbackEasTransport.handleSubmit")(function* (
    kind: "ios_device_build" | "eas_compatible_update",
    readbackKey: string,
    payload: EasEffectPayload,
  ) {
    bump(readbackKey);
    if (failureMode === "reject") {
      return { _tag: "Rejected" } as const;
    }
    const now = options?.nowMs ? options.nowMs() : yield* Clock.currentTimeMillis;
    if (failureMode === "timeout_before_accept") {
      return yield* new OutboundSendError({
        operation: `${kind}:timeout_before_accept`,
      });
    }
    if (failureMode === "timeout_unknown") {
      unknownKeys.add(readbackKey);
      return yield* new OutboundSendError({
        operation: `${kind}:timeout_unknown`,
      });
    }
    const record = makeRecord(kind, readbackKey, payload, now);
    records.set(readbackKey, record);
    if (failureMode === "timeout_after_accept") {
      // Remote accepted & persisted the build under `readbackKey`, then the HTTP response timed out.
      return yield* new OutboundSendError({
        operation: `${kind}:timeout_after_accept`,
      });
    }
    return { _tag: "Confirmed", record } as const;
  });

  const transport: EasTransport = {
    submitBuild: ({ readbackKey, payload }) =>
      handleSubmit("ios_device_build", readbackKey, payload),
    publishUpdate: ({ readbackKey, payload }) =>
      handleSubmit("eas_compatible_update", readbackKey, payload),
    lookupByReadbackKey: ({ readbackKey }) =>
      Effect.sync(() => {
        const found = records.get(readbackKey);
        if (found !== undefined) return { _tag: "Found", record: found } as const;
        if (unknownKeys.has(readbackKey)) return { _tag: "Unknown" } as const;
        return { _tag: "NotSent" } as const;
      }),
  };

  return {
    transport,
    setFailureMode: (mode) => {
      failureMode = mode;
    },
    recordsByReadbackKey: () => records,
    submissionCount: (readbackKey) =>
      readbackKey === undefined ? totalSubmissions : (submitCounts.get(readbackKey) ?? 0),
  };
}

function parseEasEffectPayload(
  effect: OutboundEffect,
): Effect.Effect<EasEffectPayload, OutboundSendError> {
  return Effect.try({
    try: () => decodeEasPayload(effect.payload),
    catch: (cause) =>
      new OutboundSendError({
        operation: `${effect.effectType}.decode_payload`,
        cause,
      }),
  });
}

const serializeEasRemoteRef = Effect.fn("EasPreviewSender.serializeEasRemoteRef")(function* (
  record: EasSubmissionRecord,
) {
  const sanitizedUrl = yield* sanitizeEasPreviewUrl(record.previewUrl);
  return encodeEasRemoteRef({
    kind: record.kind,
    easId: TrimmedNonEmptyString.make(record.easId),
    readbackKey: TrimmedNonEmptyString.make(record.readbackKey),
    previewUrl: TrimmedNonEmptyString.make(sanitizedUrl),
    expiresAtMs: record.expiresAtMs,
    ...(record.installableBinaryId === undefined
      ? {}
      : { installableBinaryId: TrimmedNonEmptyString.make(record.installableBinaryId) }),
    ...(record.provenance === undefined ? {} : { provenance: record.provenance }),
    deviceInstallVerified: record.deviceInstallVerified ?? false,
    ...(record.runtimeVersion === undefined
      ? {}
      : { runtimeVersion: TrimmedNonEmptyString.make(record.runtimeVersion) }),
    ...(record.updateGroupId === undefined
      ? {}
      : { updateGroupId: TrimmedNonEmptyString.make(record.updateGroupId) }),
  });
});

function makeEasHandler(
  effectType: typeof EAS_SUBMIT_EFFECT_TYPE | typeof EAS_UPDATE_EFFECT_TYPE,
  transport: EasTransport,
): RegisteredOutboundEffectHandler {
  return {
    effectType,
    // Non-idempotent: NEVER blind-retry on timeout; always settle via embedded readbackKey!
    capabilities: { idempotent: false, readback: true },
    send: Effect.fn("EasPreviewSender.send")(function* (effect) {
      const payload = yield* parseEasEffectPayload(effect);
      const readbackKey = computeEasReadbackKey(effect.effectKey);
      const result =
        effectType === EAS_SUBMIT_EFFECT_TYPE
          ? yield* transport.submitBuild({ effectKey: effect.effectKey, readbackKey, payload })
          : yield* transport.publishUpdate({ effectKey: effect.effectKey, readbackKey, payload });
      if (result._tag === "Rejected") return { _tag: "Rejected" } as const;
      return {
        _tag: "Confirmed",
        remoteRef: yield* serializeEasRemoteRef(result.record),
      } as const;
    }),
    readback: Effect.fn("EasPreviewSender.readback")(function* (effect) {
      const readbackKey = computeEasReadbackKey(effect.effectKey);
      const result = yield* transport.lookupByReadbackKey({ readbackKey, effectType });
      switch (result._tag) {
        case "Found":
          return {
            _tag: "Sent",
            remoteRef: yield* serializeEasRemoteRef(result.record),
          } as const;
        case "NotSent":
          return { _tag: "NotSent" } as const;
        case "Unknown":
          return { _tag: "Unknown" } as const;
      }
    }),
  };
}

/**
 * Registers both `build.eas_submit` and `preview.eas_update` on `OutboundSenderRegistryPort` with
 * `{ idempotent: false, readback: true }` and deterministic `readbackKey` embedding.
 */
export const registerEasPreviewSenders = Effect.fn("EasPreviewSender.register")(function* (
  transport: EasTransport,
) {
  const registry = yield* OutboundSenderRegistryPort;
  const submitHandler = makeEasHandler(EAS_SUBMIT_EFFECT_TYPE, transport);
  const updateHandler = makeEasHandler(EAS_UPDATE_EFFECT_TYPE, transport);
  yield* registry.register(submitHandler);
  yield* registry.register(updateHandler);
  return { submitHandler, updateHandler };
});
