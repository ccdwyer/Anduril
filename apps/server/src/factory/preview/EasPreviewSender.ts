// oxlint-disable effecttsgo/node-builtin-import -- Deterministic SHA-256 readback keys for EAS submissions.
import * as NodeCrypto from "node:crypto";

import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  OutboundSenderRegistryPort,
  type RegisteredOutboundEffectHandler,
} from "../steering/OutboundSenderRegistryPort.ts";
import { ExecutionLedgerStore } from "../execution/ExecutionLedgerStore.ts";
import { currentVerifiedPreview } from "./CandidatePreviewTurn.ts";
import { type OutboundEffect, OutboundSendError } from "../steering/OutboundEffectSender.ts";

export const EAS_UPDATE_EFFECT_TYPE = "preview.eas_update" as const;
export const EAS_SUBMIT_EFFECT_TYPE = "build.eas_submit" as const;
export const DEFAULT_EAS_PREVIEW_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

/** Persist only Expo dashboard links and the internal-install hint. */
export function sanitizeEasPreviewUrl(rawUrl: string): Effect.Effect<string, OutboundSendError> {
  return Effect.try({
    try: () => {
      const parsed = new URL(rawUrl.trim());
      if (parsed.origin !== "https://expo.dev") throw new Error("Invalid Expo origin");
      parsed.username = "";
      parsed.password = "";
      parsed.hash = "";
      parsed.search = parsed.searchParams.get("install") === "internal" ? "?install=internal" : "";
      return parsed.toString();
    },
    catch: () =>
      new OutboundSendError({
        operation: "preview.eas.invalid_url",
        cause: new Error("Use an HTTPS Expo dashboard link."),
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

type DeviceBuild = Pick<
  EasEffectPayload,
  "requestId" | "runId" | "stepId" | "testedHead" | "buildId"
>;

export function computeEasEffectKey(effectType: string, input: DeviceBuild, candidateId?: string) {
  if (!candidateId)
    return `${effectType}:${input.requestId}:${input.stepId}:${input.testedHead}:${input.buildId}`;
  const identity = [
    input.requestId,
    input.runId,
    input.stepId,
    input.testedHead,
    input.buildId,
    candidateId,
  ];
  const digest = NodeCrypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  return `${effectType}:candidate:${digest}`;
}

export function matchesDeviceCandidate(
  input: DeviceBuild & ({ attemptId: string } | { effectKey: string }),
  current: Effect.Success<ReturnType<typeof currentVerifiedPreview>>,
  revision = current?.revision,
  effectType?: string,
) {
  if (current === null)
    return "attemptId" in input || !/:candidate:[a-f0-9]{64}$/.test(input.effectKey);
  return (
    current !== undefined &&
    current.revision === revision &&
    current.manifest.runId === input.runId &&
    current.manifest.headSha === input.testedHead &&
    current.manifest.buildId === input.buildId &&
    ("attemptId" in input
      ? input.attemptId === current.manifest.attemptId
      : effectType !== undefined &&
        input.effectKey === computeEasEffectKey(effectType, input, current.manifest.candidateId))
  );
}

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
    readonly payload: EasEffectPayload;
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
      ...(kind === "ios_device_build"
        ? { installableBinaryId: easId }
        : payload.approvedBinaryId
          ? { installableBinaryId: payload.approvedBinaryId }
          : {}),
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
    try: () => {
      const payload = decodeEasPayload(effect.payload);
      if (payload.requestId !== effect.requestId || payload.stepId !== effect.stepId) {
        throw new Error("Preview payload does not belong to this request and step.");
      }
      return payload;
    },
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
    deviceInstallVerified: false,
    ...(record.runtimeVersion === undefined
      ? {}
      : { runtimeVersion: TrimmedNonEmptyString.make(record.runtimeVersion) }),
    ...(record.updateGroupId === undefined
      ? {}
      : { updateGroupId: TrimmedNonEmptyString.make(record.updateGroupId) }),
  });
});

export function matchesEasReceipt(
  record: EasSubmissionRecord | EasRemoteRefPayload,
  payload: EasEffectPayload,
) {
  const build = record.kind === "ios_device_build";
  const url = URL.parse(record.previewUrl);
  return (
    (!build || record.installableBinaryId === record.easId) &&
    url?.origin === "https://expo.dev" &&
    url.pathname.endsWith(
      build
        ? `/builds/${encodeURIComponent(record.easId)}`
        : `/updates/${encodeURIComponent(record.updateGroupId ?? record.easId)}`,
    ) &&
    (record.provenance === undefined ||
      record.provenance === (build ? "eas_device_build" : "eas_ota_update")) &&
    (payload.runtimeVersion === null || record.runtimeVersion === payload.runtimeVersion) &&
    (payload.approvedBinaryId === undefined ||
      record.installableBinaryId === payload.approvedBinaryId) &&
    record.installableBinaryId !== payload.verifiedOnBinaryId
  );
}

function makeEasHandler(
  effectType: typeof EAS_SUBMIT_EFFECT_TYPE | typeof EAS_UPDATE_EFFECT_TYPE,
  transport: EasTransport,
  ledger?: ExecutionLedgerStore["Service"],
): RegisteredOutboundEffectHandler {
  const build = effectType === EAS_SUBMIT_EFFECT_TYPE;
  const matches = (record: EasSubmissionRecord, readbackKey: string, payload: EasEffectPayload) =>
    record.readbackKey === readbackKey &&
    record.kind === (build ? "ios_device_build" : "eas_compatible_update") &&
    matchesEasReceipt(record, payload);

  return {
    effectType,
    // Non-idempotent: NEVER blind-retry on timeout; always settle via embedded readbackKey!
    capabilities: { idempotent: false, readback: true },
    send: Effect.fn("EasPreviewSender.send")(function* (effect) {
      const payload = yield* parseEasEffectPayload(effect);
      const current = ledger
        ? yield* currentVerifiedPreview(ledger, effect.requestId, payload.runId).pipe(
            Effect.mapError(
              (cause) => new OutboundSendError({ operation: "preview.eas.verify", cause }),
            ),
          )
        : null;
      if (
        !matchesDeviceCandidate(
          { ...payload, effectKey: effect.effectKey },
          current,
          current?.revision,
          effectType,
        )
      )
        return { _tag: "Rejected" } as const;
      const readbackKey = computeEasReadbackKey(effect.effectKey);
      const result = build
        ? yield* transport.submitBuild({ effectKey: effect.effectKey, readbackKey, payload })
        : yield* transport.publishUpdate({ effectKey: effect.effectKey, readbackKey, payload });
      if (result._tag === "Rejected") return { _tag: "Rejected" } as const;
      if (!matches(result.record, readbackKey, payload))
        return yield* new OutboundSendError({ operation: "preview.eas.receipt_mismatch" });
      return {
        _tag: "Confirmed",
        remoteRef: yield* serializeEasRemoteRef(result.record),
      } as const;
    }),
    readback: Effect.fn("EasPreviewSender.readback")(function* (effect) {
      const readbackKey = computeEasReadbackKey(effect.effectKey);
      const payload = yield* parseEasEffectPayload(effect);
      const result = yield* transport.lookupByReadbackKey({ readbackKey, effectType, payload });
      switch (result._tag) {
        case "Found":
          if (!matches(result.record, readbackKey, payload)) return { _tag: "Unknown" } as const;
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
  const ledger = Option.getOrUndefined(yield* Effect.serviceOption(ExecutionLedgerStore));
  const submitHandler = makeEasHandler(EAS_SUBMIT_EFFECT_TYPE, transport, ledger);
  const updateHandler = makeEasHandler(EAS_UPDATE_EFFECT_TYPE, transport, ledger);
  yield* registry.register(submitHandler);
  yield* registry.register(updateHandler);
  return { submitHandler, updateHandler };
});
