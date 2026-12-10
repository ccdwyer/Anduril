// @effect-diagnostics nodeBuiltinImport:off -- Deterministic card and effect identifiers.
import * as NodeCrypto from "node:crypto";

import {
  FactoryIntentRevision,
  FactoryPreviewError,
  PreviewCardId,
  SteeringEffectKey,
  TrimmedNonEmptyString,
  type FactoryRequestId,
  type PreviewArtifactKind,
  type PreviewBinaryProvenance,
  type PreviewCard,
  type PreviewPublishInput,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { OutboundSenderRegistryPort } from "../b2/ports/OutboundSenderRegistryPort.ts";
import { PreviewStorePort } from "../b2/ports/PreviewStorePort.ts";
import { VerdictPort } from "../b2/ports/VerdictPort.ts";
import * as OutboundDispatcher from "../steering/OutboundDispatcher.ts";
import type { OutboundEffect } from "../steering/OutboundEffectSender.ts";
import {
  computeEasReadbackKey,
  EAS_SUBMIT_EFFECT_TYPE,
  EAS_UPDATE_EFFECT_TYPE,
  EasRemoteRefPayload,
} from "./EasPreviewSender.ts";
import { NativeChangeDetector, type NativeFingerprintInputs } from "./NativeChangeDetector.ts";
import { WEB_PREVIEW_EFFECT_TYPE, WebPreviewRemoteRefPayload } from "./WebPreviewSender.ts";

export interface PreviewPublishOptions {
  /** Base device binary fingerprint for `eas_compatible_update` checks (defaults to latest ready device build card). */
  readonly baseNativeFingerprint?: string | null;
  readonly baseNativeInputs?: NativeFingerprintInputs | null;
  readonly currentNativeInputs?: NativeFingerprintInputs | null;
  readonly workspaceDir?: string;
  readonly ttlMs?: number;
  readonly profile?: string;
  readonly channel?: string;
  /** Overrides service default acceptance check when explicitly supplied. */
  readonly enforceAcceptance?: boolean;
}

export interface PreviewPublisherConfig {
  /** Require `VerdictPort.evaluateRun` acceptance before publishing previews (default: true). */
  readonly enforceAcceptance?: boolean;
  /** Optional default workspace directory for native fingerprint scans. */
  readonly workspaceDir?: string;
}

interface ParsedRemoteMetadata {
  readonly remoteRef: string;
  readonly previewUrl: string | null;
  readonly expiresAtMs: number | null;
  readonly artifactIdentity: string | null;
  readonly installableBinaryId?: string;
}

const decodeWebRemoteRef = Schema.decodeUnknownOption(
  Schema.fromJsonString(WebPreviewRemoteRefPayload),
);
const decodeEasRemoteRef = Schema.decodeUnknownOption(Schema.fromJsonString(EasRemoteRefPayload));

function parseRemoteRefMetadata(raw: string): ParsedRemoteMetadata {
  const web = decodeWebRemoteRef(raw);
  if (Option.isSome(web)) {
    return {
      remoteRef: web.value.deploymentId,
      previewUrl: web.value.previewUrl,
      expiresAtMs: web.value.expiresAtMs,
      artifactIdentity: web.value.deploymentId,
    };
  }
  const eas = decodeEasRemoteRef(raw);
  if (Option.isSome(eas)) {
    return {
      remoteRef: eas.value.easId,
      previewUrl: eas.value.previewUrl,
      expiresAtMs: eas.value.expiresAtMs,
      artifactIdentity: eas.value.easId,
      ...(eas.value.installableBinaryId === undefined
        ? {}
        : { installableBinaryId: eas.value.installableBinaryId }),
    };
  }
  return {
    remoteRef: raw,
    previewUrl: null,
    expiresAtMs: null,
    artifactIdentity: raw,
  };
}

/**
 * Enforces the B2-9 binary provenance invariant: simulator evidence binaries and installable
 * device binaries are NEVER conflated.
 */
export function validateBinaryProvenanceSeparation(
  targetKind: PreviewArtifactKind,
  provenance: PreviewBinaryProvenance,
): string | null {
  switch (targetKind) {
    case "web_preview":
      if (provenance.environment !== "web") {
        return `Web preview requires binaryProvenance.environment="web" (got "${provenance.environment}").`;
      }
      if (provenance.installableBinaryId !== undefined) {
        return "Web preview must not set an iOS installableBinaryId.";
      }
      return null;

    case "ios_simulator_build":
      if (provenance.environment !== "simulator") {
        return `iOS simulator build requires binaryProvenance.environment="simulator" (got "${provenance.environment}").`;
      }
      if (provenance.installableBinaryId !== undefined) {
        return "Simulator binary must NEVER be labeled as an installable device binary (installableBinaryId must be omitted).";
      }
      return null;

    case "ios_device_build":
      if (provenance.environment === "web") {
        return 'iOS device build cannot use binaryProvenance.environment="web".';
      }
      if (
        provenance.installableBinaryId !== undefined &&
        provenance.installableBinaryId === provenance.verifiedOnBinaryId &&
        provenance.environment === "simulator"
      ) {
        return `Simulator binary (${provenance.verifiedOnBinaryId}) must NEVER be conflated with installable device binary (${provenance.installableBinaryId}).`;
      }
      return null;

    case "eas_compatible_update":
      if (provenance.environment === "web") {
        return 'EAS update cannot use binaryProvenance.environment="web".';
      }
      if (
        provenance.installableBinaryId !== undefined &&
        provenance.installableBinaryId === provenance.verifiedOnBinaryId &&
        provenance.environment === "simulator"
      ) {
        return `Simulator binary (${provenance.verifiedOnBinaryId}) must NEVER be conflated with installable device binary (${provenance.installableBinaryId}).`;
      }
      return null;
  }
}

function effectTypeForTargetKind(targetKind: PreviewArtifactKind): string {
  switch (targetKind) {
    case "web_preview":
      return WEB_PREVIEW_EFFECT_TYPE;
    case "eas_compatible_update":
      return EAS_UPDATE_EFFECT_TYPE;
    case "ios_device_build":
    case "ios_simulator_build":
      return EAS_SUBMIT_EFFECT_TYPE;
  }
}

function makeEffectKey(input: PreviewPublishInput, effectType: string): SteeringEffectKey {
  const raw = `${effectType}:${input.requestId}:${input.stepId}:${input.testedHead}:${input.buildId}`;
  return SteeringEffectKey.make(raw);
}

function makeCardId(effectKey: string): PreviewCardId {
  const hash = NodeCrypto.createHash("sha256").update(effectKey).digest("hex").slice(0, 16);
  return PreviewCardId.make(`preview-card:${hash}`);
}

function buildEffectPayload(
  input: PreviewPublishInput,
  effectType: string,
  options?: PreviewPublishOptions,
): string {
  if (effectType === WEB_PREVIEW_EFFECT_TYPE) {
    return JSON.stringify({
      requestId: input.requestId,
      runId: input.runId,
      stepId: input.stepId,
      testedHead: input.testedHead,
      buildId: input.buildId,
      ...(options?.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
    });
  }
  return JSON.stringify({
    requestId: input.requestId,
    runId: input.runId,
    stepId: input.stepId,
    testedHead: input.testedHead,
    buildId: input.buildId,
    runtimeVersion: input.binaryProvenance.runtimeVersion,
    nativeFingerprint: input.binaryProvenance.nativeFingerprint,
    verifiedOnBinaryId: input.binaryProvenance.verifiedOnBinaryId,
    ...(options?.profile === undefined ? {} : { profile: options.profile }),
    ...(options?.channel === undefined ? {} : { channel: options.channel }),
    ...(options?.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
  });
}

function mapDispatcherRefusal(reason: string): FactoryPreviewError {
  switch (reason) {
    case "hold_active":
      return new FactoryPreviewError({
        reason: "hold_active",
        message: "Preview publish refused: an active steering hold blocks this step.",
      });
    case "stale_intent":
      return new FactoryPreviewError({
        reason: "stale_intent",
        message: "Preview publish refused: intent revision has moved since this attempt started.",
      });
    case "stale_fence":
    case "attempt_mismatch":
      return new FactoryPreviewError({
        reason: "stale_fence",
        message: `Preview publish refused: stale attempt or fence (${reason}).`,
      });
    case "frozen":
      return new FactoryPreviewError({
        reason: "frozen",
        message: "Preview publish refused: factory control mode is frozen.",
      });
    default:
      return new FactoryPreviewError({
        reason: "store",
        message: `Preview publish refused by outbound dispatcher (${reason}).`,
      });
  }
}

/**
 * B2-9 / B2-10 service: publishes web and EAS previews strictly through `OutboundDispatcher`,
 * enforces simulator-vs-device binary identity separation, detects native changes
 * (`needs_fresh_binary`), transitions expired links (`link_expired`), and reconciles ambiguous
 * submissions (`submission_ambiguous`) via deterministic readback keys without duplicate sends.
 */
export class PreviewPublisherService extends Context.Service<
  PreviewPublisherService,
  {
    readonly listByRequest: (
      requestId: FactoryRequestId,
    ) => Effect.Effect<ReadonlyArray<PreviewCard>, FactoryPreviewError>;
    readonly getCard: (
      cardId: PreviewCardId,
    ) => Effect.Effect<Option.Option<PreviewCard>, FactoryPreviewError>;
    readonly publish: (
      input: PreviewPublishInput,
      options?: PreviewPublishOptions,
    ) => Effect.Effect<PreviewCard, FactoryPreviewError>;
    readonly reconcile: (
      cardId: PreviewCardId,
    ) => Effect.Effect<
      { readonly card: PreviewCard; readonly reconciled: boolean },
      FactoryPreviewError
    >;
  }
>()("t3/factory/preview/PreviewPublisherService") {}

const makeWith = Effect.fn("PreviewPublisherService.make")(function* (
  config: PreviewPublisherConfig = {},
) {
  const store = yield* PreviewStorePort;
  const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
  const senderRegistry = yield* OutboundSenderRegistryPort;
  const verdicts = yield* VerdictPort;
  const nativeDetector = yield* NativeChangeDetector;
  const constructedCoordinator = yield* Effect.serviceOption(FactoryCoordinator.FactoryCoordinator);
  const constructedSql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const defaultEnforceAcceptance = config.enforceAcceptance ?? true;

  const mapStoreError = (error: { readonly reason?: string; readonly message: string }) =>
    new FactoryPreviewError({
      reason: error.reason === "not_found" ? "not_found" : "store",
      message: error.message,
    });

  const applyExpiryView = (card: PreviewCard, nowMs: number): PreviewCard => {
    if (card.state !== "ready" || card.expiresAtMs === null || nowMs < card.expiresAtMs) {
      return card;
    }
    return {
      ...card,
      state: "link_expired",
      edgeDetail: "Preview link expired. Request a fresh preview.",
    };
  };

  // S1-18: Compute link_expired on read without mutating the database.
  const listByRequest: PreviewPublisherService["Service"]["listByRequest"] = Effect.fn(
    "PreviewPublisherService.listByRequest",
  )(function* (requestId) {
    const nowMs = yield* Clock.currentTimeMillis;
    const cards = yield* store.listByRequest(requestId).pipe(Effect.mapError(mapStoreError));
    return cards.map((card) => applyExpiryView(card, nowMs));
  });

  const getCard: PreviewPublisherService["Service"]["getCard"] = Effect.fn(
    "PreviewPublisherService.getCard",
  )(function* (cardId) {
    const nowMs = yield* Clock.currentTimeMillis;
    const existing = yield* store.getCard(cardId).pipe(Effect.mapError(mapStoreError));
    if (Option.isNone(existing)) return Option.none();
    return Option.some(applyExpiryView(existing.value, nowMs));
  });

  // R5 / R2-S1-10: Fail closed when resolving current intentRevision fails (never convert errors
  // to Option.none() which would accept stale-revision evidence).
  const resolveCurrentExpectedIntentRevision = Effect.fn(
    "PreviewPublisherService.resolveCurrentExpectedIntentRevision",
  )(function* (requestId: FactoryRequestId) {
    const coordinatorOpt = Option.orElse(
      yield* Effect.serviceOption(FactoryCoordinator.FactoryCoordinator),
      () => constructedCoordinator,
    );
    if (Option.isSome(coordinatorOpt)) {
      return yield* coordinatorOpt.value.currentIntentRevision(requestId).pipe(
        Effect.asSome,
        Effect.mapError(
          (error) =>
            new FactoryPreviewError({
              reason: "not_accepted",
              message: `Cannot publish preview: failed to resolve current intent revision for ${requestId}: ${error.message}`,
            }),
        ),
      );
    }
    const sqlOpt = Option.orElse(
      yield* Effect.serviceOption(SqlClient.SqlClient),
      () => constructedSql,
    );
    if (Option.isSome(sqlOpt)) {
      const sql = sqlOpt.value;
      const [hasTable] = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_requests'
      `.pipe(
        Effect.mapError(
          (error) =>
            new FactoryPreviewError({
              reason: "not_accepted",
              message: `Cannot publish preview: failed to inspect factory_requests for ${requestId}: ${String(error)}`,
            }),
        ),
      );
      if (hasTable !== undefined) {
        const [row] = yield* sql<{ readonly intent_revision: number }>`
          SELECT intent_revision FROM factory_requests WHERE request_id = ${requestId} LIMIT 1
        `.pipe(
          Effect.mapError(
            (error) =>
              new FactoryPreviewError({
                reason: "not_accepted",
                message: `Cannot publish preview: failed to read current intent revision for ${requestId}: ${String(error)}`,
              }),
          ),
        );
        if (row !== undefined) {
          return Option.some(FactoryIntentRevision.make(row.intent_revision));
        }
      }
    }
    return Option.none<FactoryIntentRevision>();
  });

  const resolveIntentRevision = Effect.fn("PreviewPublisherService.resolveIntentRevision")(
    function* (input: PreviewPublishInput, enforceAcceptance: boolean) {
      // R5 & S1-06: Pass current coordinator intentRevision, testedHead, and buildId into evaluateRun
      // so stale passes from an earlier intent revision or build cannot gate publishing.
      const expectedRevOpt = yield* resolveCurrentExpectedIntentRevision(input.requestId);
      const evaluated = yield* verdicts
        .evaluateRun({
          requestId: input.requestId,
          runId: input.runId,
          ...(Option.isSome(expectedRevOpt)
            ? { expectedIntentRevision: expectedRevOpt.value }
            : {}),
          expectedHeadRevision: input.testedHead,
          expectedBuildId: input.buildId,
        })
        .pipe(
          Effect.mapError(
            (error) => new FactoryPreviewError({ reason: "store", message: error.message }),
          ),
        );
      if (enforceAcceptance && !evaluated.acceptance.accepted) {
        const detail =
          evaluated.acceptance.blockingReasons.length > 0
            ? evaluated.acceptance.blockingReasons.join("; ")
            : "Verification run is not accepted.";
        return yield* new FactoryPreviewError({
          reason: "not_accepted",
          message: `Cannot publish preview before verification acceptance: ${detail}`,
        });
      }
      return Option.isSome(expectedRevOpt)
        ? expectedRevOpt.value
        : evaluated.acceptance.intentRevision;
    },
  );

  const findLatestCompatibleDeviceBase = Effect.fn(
    "PreviewPublisherService.findLatestCompatibleDeviceBase",
  )(function* (requestId: FactoryRequestId, runtimeVersion: string | null) {
    const cards = yield* store.listByRequest(requestId).pipe(Effect.mapError(mapStoreError));
    const deviceCards = cards.filter(
      (card) =>
        card.artifactKind === "ios_device_build" &&
        card.state === "ready" &&
        (runtimeVersion === null || card.binaryProvenance.runtimeVersion === runtimeVersion),
    );
    return deviceCards.length > 0 ? deviceCards[deviceCards.length - 1] : undefined;
  });

  const buildNormalizedProvenance = (
    targetKind: PreviewArtifactKind,
    inputProvenance: PreviewBinaryProvenance,
    parsed: ParsedRemoteMetadata,
    baseDeviceCard?: PreviewCard,
  ): Effect.Effect<PreviewBinaryProvenance, FactoryPreviewError> =>
    Effect.suspend(() => {
      if (targetKind === "ios_device_build") {
        const installable =
          parsed.installableBinaryId ??
          inputProvenance.installableBinaryId ??
          parsed.artifactIdentity ??
          undefined;
        if (installable !== undefined && installable === inputProvenance.verifiedOnBinaryId) {
          return Effect.fail(
            new FactoryPreviewError({
              reason: "store",
              message: `Refused to conflate simulator binary (${inputProvenance.verifiedOnBinaryId}) with installable device binary (${installable}).`,
            }),
          );
        }
        return Effect.succeed({
          environment: "device" as const,
          runtimeVersion: inputProvenance.runtimeVersion,
          nativeFingerprint: inputProvenance.nativeFingerprint,
          verifiedOnBinaryId: inputProvenance.verifiedOnBinaryId,
          ...(installable === undefined
            ? {}
            : { installableBinaryId: TrimmedNonEmptyString.make(installable) }),
        });
      }
      if (targetKind === "eas_compatible_update") {
        const installable =
          inputProvenance.installableBinaryId ??
          baseDeviceCard?.binaryProvenance.installableBinaryId ??
          baseDeviceCard?.artifactIdentity;
        if (installable !== undefined && installable === inputProvenance.verifiedOnBinaryId) {
          return Effect.fail(
            new FactoryPreviewError({
              reason: "store",
              message: `Refused to conflate simulator binary (${inputProvenance.verifiedOnBinaryId}) with installable device binary (${installable}).`,
            }),
          );
        }
        return Effect.succeed({
          environment: "device" as const,
          runtimeVersion:
            inputProvenance.runtimeVersion ??
            baseDeviceCard?.binaryProvenance.runtimeVersion ??
            null,
          nativeFingerprint:
            inputProvenance.nativeFingerprint ??
            baseDeviceCard?.binaryProvenance.nativeFingerprint ??
            null,
          verifiedOnBinaryId: inputProvenance.verifiedOnBinaryId,
          ...(installable === undefined
            ? {}
            : { installableBinaryId: TrimmedNonEmptyString.make(installable) }),
        });
      }
      return Effect.succeed(inputProvenance);
    });

  const publish: PreviewPublisherService["Service"]["publish"] = Effect.fn(
    "PreviewPublisherService.publish",
  )(function* (input, options) {
    const provenanceError = validateBinaryProvenanceSeparation(
      input.targetKind,
      input.binaryProvenance,
    );
    if (provenanceError !== null) {
      return yield* new FactoryPreviewError({
        reason: "store",
        message: provenanceError,
      });
    }

    const enforceAcceptance = options?.enforceAcceptance ?? defaultEnforceAcceptance;
    const intentRevision = yield* resolveIntentRevision(input, enforceAcceptance);

    // Local simulator build is verification-only metadata; it does not dispatch to EAS device distribution.
    if (input.targetKind === "ios_simulator_build") {
      const nowMs = yield* Clock.currentTimeMillis;
      const effectKey = makeEffectKey(input, "preview.ios_simulator");
      const card: PreviewCard = {
        cardId: makeCardId(effectKey),
        requestId: input.requestId,
        runId: input.runId,
        stepId: input.stepId,
        intentRevision,
        artifactKind: "ios_simulator_build",
        artifactIdentity: input.binaryProvenance.verifiedOnBinaryId,
        testedHead: input.testedHead,
        buildId: input.buildId,
        binaryProvenance: input.binaryProvenance,
        effectKey,
        state: "ready",
        remoteRef: null,
        previewUrl: null,
        expiresAtMs: null,
        edgeDetail: "Simulator binary only (not installable on a physical iOS device).",
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      return yield* store.upsertCard(card).pipe(Effect.mapError(mapStoreError));
    }

    const effectType = effectTypeForTargetKind(input.targetKind);
    const effectKey = makeEffectKey(input, effectType);
    const cardId = makeCardId(effectKey);
    const nowMs = yield* Clock.currentTimeMillis;

    // S1-04: Fail/block cleanly when no real preview transport is configured (never fake ready).
    const registeredSender = yield* senderRegistry.get(effectType);
    if (Option.isNone(registeredSender)) {
      const unconfiguredCard: PreviewCard = {
        cardId,
        requestId: input.requestId,
        runId: input.runId,
        stepId: input.stepId,
        intentRevision,
        artifactKind: input.targetKind,
        artifactIdentity: TrimmedNonEmptyString.make(`unconfigured:${input.buildId}`),
        testedHead: input.testedHead,
        buildId: input.buildId,
        binaryProvenance: input.binaryProvenance,
        effectKey,
        state: "blocked",
        remoteRef: null,
        previewUrl: null,
        expiresAtMs: null,
        edgeDetail: `unconfigured_transport: no preview transport is configured for ${effectType}.`,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      return yield* store.upsertCard(unconfiguredCard).pipe(Effect.mapError(mapStoreError));
    }

    let baseDeviceCard: PreviewCard | undefined;
    // B2-10 Edge Case 1: native changes refuse `preview.eas_update` BEFORE claim!
    if (input.targetKind === "eas_compatible_update") {
      baseDeviceCard = yield* findLatestCompatibleDeviceBase(
        input.requestId,
        input.binaryProvenance.runtimeVersion,
      );
      const baseFingerprint =
        options?.baseNativeFingerprint !== undefined
          ? options.baseNativeFingerprint
          : (baseDeviceCard?.binaryProvenance.nativeFingerprint ?? null);

      const compat = yield* nativeDetector
        .checkCompatibility({
          baseFingerprint,
          baseInputs: options?.baseNativeInputs ?? null,
          currentFingerprint:
            options?.currentNativeInputs === undefined
              ? input.binaryProvenance.nativeFingerprint
              : null,
          currentInputs: options?.currentNativeInputs ?? null,
          ...((options?.workspaceDir ?? config.workspaceDir)
            ? { workspaceDir: options?.workspaceDir ?? config.workspaceDir }
            : {}),
        })
        .pipe(
          Effect.mapError(
            (error) => new FactoryPreviewError({ reason: "store", message: error.message }),
          ),
        );

      if (!compat.compatible) {
        const needsFreshCard: PreviewCard = {
          cardId,
          requestId: input.requestId,
          runId: input.runId,
          stepId: input.stepId,
          intentRevision,
          artifactKind: "eas_compatible_update",
          artifactIdentity: TrimmedNonEmptyString.make(`blocked-ota:${input.buildId}`),
          testedHead: input.testedHead,
          buildId: input.buildId,
          binaryProvenance: {
            environment: "device",
            runtimeVersion: input.binaryProvenance.runtimeVersion,
            nativeFingerprint: TrimmedNonEmptyString.make(compat.currentFingerprint),
            verifiedOnBinaryId: input.binaryProvenance.verifiedOnBinaryId,
            ...(baseDeviceCard?.binaryProvenance.installableBinaryId === undefined
              ? {}
              : { installableBinaryId: baseDeviceCard.binaryProvenance.installableBinaryId }),
          },
          effectKey,
          state: "needs_fresh_binary",
          remoteRef: null,
          previewUrl: null,
          expiresAtMs: null,
          edgeDetail: compat.summary,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        };
        return yield* store.upsertCard(needsFreshCard).pipe(Effect.mapError(mapStoreError));
      }
    }

    const payloadJson = buildEffectPayload(input, effectType, options);
    const isEasEffect =
      effectType === EAS_SUBMIT_EFFECT_TYPE || effectType === EAS_UPDATE_EFFECT_TYPE;
    const readbackKey = isEasEffect ? computeEasReadbackKey(effectKey) : null;

    const claimOutcome = yield* dispatcher
      .claim({
        effectKey,
        effectType,
        requestId: input.requestId,
        stepId: input.stepId,
        attemptId: input.attemptId,
        fence: input.fence,
        payload: payloadJson,
        readbackKey: readbackKey ?? effectKey,
      })
      .pipe(
        Effect.mapError(
          (error) => new FactoryPreviewError({ reason: "store", message: error.message }),
        ),
      );

    const makePendingAmbiguousCard = (detail: string): PreviewCard => ({
      cardId,
      requestId: input.requestId,
      runId: input.runId,
      stepId: input.stepId,
      intentRevision,
      artifactKind: input.targetKind,
      artifactIdentity: TrimmedNonEmptyString.make(readbackKey ?? `ambiguous:${input.buildId}`),
      testedHead: input.testedHead,
      buildId: input.buildId,
      binaryProvenance:
        input.targetKind === "ios_device_build" || input.targetKind === "eas_compatible_update"
          ? {
              environment: "device",
              runtimeVersion: input.binaryProvenance.runtimeVersion,
              nativeFingerprint: input.binaryProvenance.nativeFingerprint,
              verifiedOnBinaryId: input.binaryProvenance.verifiedOnBinaryId,
              ...(baseDeviceCard?.binaryProvenance.installableBinaryId === undefined
                ? {}
                : { installableBinaryId: baseDeviceCard.binaryProvenance.installableBinaryId }),
            }
          : input.binaryProvenance,
      effectKey,
      state: "submission_ambiguous",
      remoteRef: readbackKey === null ? null : TrimmedNonEmptyString.make(readbackKey),
      previewUrl: null,
      expiresAtMs: null,
      edgeDetail: detail,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    });

    const rebuildMissingCardFromEffect = Effect.fn(
      "PreviewPublisherService.rebuildMissingCardFromEffect",
    )(function* () {
      const effectOpt = yield* dispatcher
        .getEffect(effectKey)
        .pipe(
          Effect.mapError(
            (error) => new FactoryPreviewError({ reason: "store", message: error.message }),
          ),
        );
      if (Option.isNone(effectOpt)) {
        return Option.none<PreviewCard>();
      }
      const effect = effectOpt.value;
      if (
        (effect.state === "confirmed" ||
          (effect.state === "reconciled" && effect.outcome === "sent")) &&
        effect.remoteRef !== null
      ) {
        const parsed = parseRemoteRefMetadata(effect.remoteRef);
        const normalizedProvenance = yield* buildNormalizedProvenance(
          input.targetKind,
          input.binaryProvenance,
          parsed,
          baseDeviceCard,
        );
        const rebuilt: PreviewCard = {
          cardId,
          requestId: input.requestId,
          runId: input.runId,
          stepId: input.stepId,
          intentRevision,
          artifactKind: input.targetKind,
          artifactIdentity: TrimmedNonEmptyString.make(parsed.artifactIdentity ?? input.buildId),
          testedHead: input.testedHead,
          buildId: input.buildId,
          binaryProvenance: normalizedProvenance,
          effectKey,
          state: "ready",
          remoteRef: TrimmedNonEmptyString.make(parsed.remoteRef),
          previewUrl:
            parsed.previewUrl === null ? null : TrimmedNonEmptyString.make(parsed.previewUrl),
          expiresAtMs: parsed.expiresAtMs,
          edgeDetail: null,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        };
        const persisted = yield* store.upsertCard(rebuilt).pipe(Effect.mapError(mapStoreError));
        return Option.some(applyExpiryView(persisted, nowMs));
      }
      if (effect.state === "reconciled" && effect.outcome === "not_sent") {
        const blockedRebuilt: PreviewCard = {
          ...makePendingAmbiguousCard("Outbound preview effect settled as not_sent."),
          state: "blocked",
          remoteRef: null,
        };
        const persisted = yield* store
          .upsertCard(blockedRebuilt)
          .pipe(Effect.mapError(mapStoreError));
        return Option.some(persisted);
      }
      const ambigRebuilt = makePendingAmbiguousCard(
        readbackKey !== null
          ? `Recovered in-flight/ambiguous submission from outbound effect ledger; reconcile with readback key ${readbackKey}.`
          : "Recovered in-flight/ambiguous submission from outbound effect ledger; run Reconcile.",
      );
      const persisted = yield* store.upsertCard(ambigRebuilt).pipe(Effect.mapError(mapStoreError));
      return Option.some(persisted);
    });

    if (claimOutcome._tag === "Refused") {
      return yield* mapDispatcherRefusal(claimOutcome.reason);
    }
    if (claimOutcome._tag === "KeyConflict") {
      return yield* new FactoryPreviewError({
        reason: "store",
        message: `Effect key ${effectKey} conflicted with an existing outbound effect.`,
      });
    }
    if (claimOutcome._tag === "Duplicate" && claimOutcome.state !== "claimed") {
      const existing = yield* store.getCard(cardId).pipe(Effect.mapError(mapStoreError));
      if (Option.isSome(existing)) {
        return applyExpiryView(existing.value, nowMs);
      }
      const rebuilt = yield* rebuildMissingCardFromEffect();
      if (Option.isSome(rebuilt)) {
        return rebuilt.value;
      }
    }

    // S1-12: Persist submission_ambiguous preview card BEFORE dispatch so a crash mid-send leaves
    // a durable card that reconcile(cardId) can resolve without blind retry.
    const preDispatchDetail =
      readbackKey !== null
        ? `Preview publish claimed and in progress; reconcile with readback key ${readbackKey} if interrupted.`
        : "Preview publish claimed and in progress; run Reconcile if interrupted.";
    yield* store
      .upsertCard(makePendingAmbiguousCard(preDispatchDetail))
      .pipe(Effect.mapError(mapStoreError));

    const dispatchOutcome = yield* dispatcher
      .dispatch(effectKey)
      .pipe(
        Effect.mapError(
          (error) => new FactoryPreviewError({ reason: "store", message: error.message }),
        ),
      );

    switch (dispatchOutcome._tag) {
      case "Confirmed": {
        const parsed = parseRemoteRefMetadata(dispatchOutcome.remoteRef);
        const normalizedProvenance = yield* buildNormalizedProvenance(
          input.targetKind,
          input.binaryProvenance,
          parsed,
          baseDeviceCard,
        );
        const card: PreviewCard = {
          cardId,
          requestId: input.requestId,
          runId: input.runId,
          stepId: input.stepId,
          intentRevision,
          artifactKind: input.targetKind,
          artifactIdentity: TrimmedNonEmptyString.make(parsed.artifactIdentity ?? input.buildId),
          testedHead: input.testedHead,
          buildId: input.buildId,
          binaryProvenance: normalizedProvenance,
          effectKey,
          state: "ready",
          remoteRef: TrimmedNonEmptyString.make(parsed.remoteRef),
          previewUrl:
            parsed.previewUrl === null ? null : TrimmedNonEmptyString.make(parsed.previewUrl),
          expiresAtMs: parsed.expiresAtMs,
          edgeDetail: null,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        };
        const persisted = yield* store.upsertCard(card).pipe(Effect.mapError(mapStoreError));
        return applyExpiryView(persisted, nowMs);
      }

      case "Ambiguous": {
        // B2-10 Edge Case 3: timeout/crash after claim -> submission_ambiguous, zero blind retry!
        const detail =
          readbackKey !== null
            ? `Submission timed out or was interrupted; do not retry blindly. Reconcile with readback key ${readbackKey}.`
            : "Preview publish timed out or was interrupted; run Reconcile to check remote status.";
        return yield* store
          .upsertCard(makePendingAmbiguousCard(detail))
          .pipe(Effect.mapError(mapStoreError));
      }

      case "Refused":
        return yield* mapDispatcherRefusal(dispatchOutcome.reason);

      case "Rejected": {
        const blockedCard: PreviewCard = {
          cardId,
          requestId: input.requestId,
          runId: input.runId,
          stepId: input.stepId,
          intentRevision,
          artifactKind: input.targetKind,
          artifactIdentity: TrimmedNonEmptyString.make(`rejected:${input.buildId}`),
          testedHead: input.testedHead,
          buildId: input.buildId,
          binaryProvenance: input.binaryProvenance,
          effectKey,
          state: "blocked",
          remoteRef: null,
          previewUrl: null,
          expiresAtMs: null,
          edgeDetail: "Remote preview target rejected the submission.",
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        };
        return yield* store.upsertCard(blockedCard).pipe(Effect.mapError(mapStoreError));
      }

      case "NotDispatchable": {
        const existing = yield* store.getCard(cardId).pipe(Effect.mapError(mapStoreError));
        if (Option.isSome(existing)) {
          return applyExpiryView(existing.value, nowMs);
        }
        const rebuilt = yield* rebuildMissingCardFromEffect();
        if (Option.isSome(rebuilt)) {
          return rebuilt.value;
        }
        return yield* new FactoryPreviewError({
          reason: "store",
          message: `Effect ${effectKey} is not dispatchable (state=${String(dispatchOutcome.state)}).`,
        });
      }
    }
  });

  const makeReadbackEffect = (card: PreviewCard): OutboundEffect => {
    const effectType = effectTypeForTargetKind(card.artifactKind);
    const payload =
      effectType === WEB_PREVIEW_EFFECT_TYPE
        ? JSON.stringify({
            requestId: card.requestId,
            runId: card.runId,
            stepId: card.stepId,
            testedHead: card.testedHead,
            buildId: card.buildId,
          })
        : JSON.stringify({
            requestId: card.requestId,
            runId: card.runId,
            stepId: card.stepId,
            testedHead: card.testedHead,
            buildId: card.buildId,
            runtimeVersion: card.binaryProvenance.runtimeVersion,
            nativeFingerprint: card.binaryProvenance.nativeFingerprint,
            verifiedOnBinaryId: card.binaryProvenance.verifiedOnBinaryId,
          });
    return {
      effectKey: card.effectKey,
      effectType,
      requestId: card.requestId,
      stepId: card.stepId,
      payload,
    };
  };

  const reconcile: PreviewPublisherService["Service"]["reconcile"] = Effect.fn(
    "PreviewPublisherService.reconcile",
  )(function* (cardId) {
    const existingOpt = yield* store.getCard(cardId).pipe(Effect.mapError(mapStoreError));
    if (Option.isNone(existingOpt)) {
      return yield* new FactoryPreviewError({
        reason: "not_found",
        message: `Preview card ${cardId} not found.`,
      });
    }
    const nowMsBefore = yield* Clock.currentTimeMillis;
    const card = applyExpiryView(existingOpt.value, nowMsBefore);
    if (card.state !== "submission_ambiguous") {
      return { card, reconciled: false };
    }

    const outcome = yield* dispatcher
      .reconcile(card.effectKey)
      .pipe(
        Effect.mapError(
          (error) => new FactoryPreviewError({ reason: "store", message: error.message }),
        ),
      );
    const nowMs = yield* Clock.currentTimeMillis;

    switch (outcome._tag) {
      case "Reconciled": {
        if (outcome.outcome === "sent") {
          const readback = yield* senderRegistry.sender.readback(makeReadbackEffect(card)).pipe(
            Effect.catchTags({
              OutboundSendError: () => Effect.succeed({ _tag: "Unknown" } as const),
            }),
          );
          const parsed =
            readback._tag === "Sent" ? parseRemoteRefMetadata(readback.remoteRef) : null;
          const nextPreviewUrl =
            parsed?.previewUrl === undefined || parsed.previewUrl === null
              ? card.previewUrl
              : TrimmedNonEmptyString.make(parsed.previewUrl);

          // S1-18: When readback is Unknown (no previewUrl resolved), keep submission_ambiguous
          // rather than marking ready with a null previewUrl.
          if (readback._tag !== "Sent" && nextPreviewUrl === null) {
            const stillAmbiguous = yield* store
              .markEdgeState({
                cardId: card.cardId,
                state: "submission_ambiguous",
                detail: `Remote readback returned ${readback._tag} without a preview URL for ${card.remoteRef ?? card.effectKey}; retry Reconcile once remote status is available.`,
                updatedAtMs: nowMs,
              })
              .pipe(Effect.mapError(mapStoreError));
            return { card: stillAmbiguous, reconciled: false };
          }

          const nextProvenance: PreviewBinaryProvenance =
            parsed?.installableBinaryId !== undefined &&
            parsed.installableBinaryId !== card.binaryProvenance.verifiedOnBinaryId
              ? {
                  ...card.binaryProvenance,
                  installableBinaryId: TrimmedNonEmptyString.make(parsed.installableBinaryId),
                }
              : card.binaryProvenance;
          const settledCard: PreviewCard = {
            ...card,
            artifactIdentity: TrimmedNonEmptyString.make(
              parsed?.artifactIdentity ?? card.artifactIdentity,
            ),
            binaryProvenance: nextProvenance,
            state: "ready",
            remoteRef:
              parsed === null ? card.remoteRef : TrimmedNonEmptyString.make(parsed.remoteRef),
            previewUrl: nextPreviewUrl,
            expiresAtMs: parsed?.expiresAtMs ?? card.expiresAtMs,
            edgeDetail: null,
            updatedAtMs: nowMs,
          };
          const persisted = yield* store
            .upsertCard(settledCard)
            .pipe(Effect.mapError(mapStoreError));
          return { card: applyExpiryView(persisted, nowMs), reconciled: true };
        }
        const notSent = yield* store
          .markEdgeState({
            cardId: card.cardId,
            state: "blocked",
            detail: "Readback confirmed no remote build/preview was created.",
            updatedAtMs: nowMs,
          })
          .pipe(Effect.mapError(mapStoreError));
        return { card: notSent, reconciled: true };
      }

      case "Reclaimed": {
        // Readback proved NotSent and dispatcher checks still pass; dispatch the single reclaimed claim.
        const redispatch = yield* dispatcher
          .dispatch(card.effectKey)
          .pipe(
            Effect.mapError(
              (error) => new FactoryPreviewError({ reason: "store", message: error.message }),
            ),
          );
        if (redispatch._tag === "Confirmed") {
          const parsed = parseRemoteRefMetadata(redispatch.remoteRef);
          const nextProvenance: PreviewBinaryProvenance =
            parsed.installableBinaryId !== undefined &&
            parsed.installableBinaryId !== card.binaryProvenance.verifiedOnBinaryId
              ? {
                  ...card.binaryProvenance,
                  installableBinaryId: TrimmedNonEmptyString.make(parsed.installableBinaryId),
                }
              : card.binaryProvenance;
          const settled: PreviewCard = {
            ...card,
            artifactIdentity: TrimmedNonEmptyString.make(
              parsed.artifactIdentity ?? card.artifactIdentity,
            ),
            binaryProvenance: nextProvenance,
            state: "ready",
            remoteRef: TrimmedNonEmptyString.make(parsed.remoteRef),
            previewUrl:
              parsed.previewUrl === null ? null : TrimmedNonEmptyString.make(parsed.previewUrl),
            expiresAtMs: parsed.expiresAtMs,
            edgeDetail: null,
            updatedAtMs: nowMs,
          };
          const persisted = yield* store.upsertCard(settled).pipe(Effect.mapError(mapStoreError));
          return { card: applyExpiryView(persisted, nowMs), reconciled: true };
        }
        const kept = yield* store
          .markEdgeState({
            cardId: card.cardId,
            state: redispatch._tag === "Ambiguous" ? "submission_ambiguous" : "blocked",
            detail: `Reclaimed dispatch ended in ${redispatch._tag}.`,
            updatedAtMs: nowMs,
          })
          .pipe(Effect.mapError(mapStoreError));
        return { card: kept, reconciled: false };
      }

      case "StillAmbiguous": {
        const updated = yield* store
          .markEdgeState({
            cardId: card.cardId,
            state: "submission_ambiguous",
            detail: `Readback is still inconclusive for ${card.remoteRef ?? card.effectKey}; check EAS dashboard or retry Reconcile later.`,
            updatedAtMs: nowMs,
          })
          .pipe(Effect.mapError(mapStoreError));
        return { card: updated, reconciled: false };
      }

      case "NeedsPerson": {
        const updated = yield* store
          .markEdgeState({
            cardId: card.cardId,
            state: "submission_ambiguous",
            detail: `Manual resolution required${outcome.refusal ? ` (${outcome.refusal})` : ""} for ${card.remoteRef ?? card.effectKey}.`,
            updatedAtMs: nowMs,
          })
          .pipe(Effect.mapError(mapStoreError));
        return { card: updated, reconciled: false };
      }

      case "Frozen": {
        const updated = yield* store
          .markEdgeState({
            cardId: card.cardId,
            state: "submission_ambiguous",
            detail: "Factory is frozen; readback-only reconciliation waits for lift.",
            updatedAtMs: nowMs,
          })
          .pipe(Effect.mapError(mapStoreError));
        return { card: updated, reconciled: false };
      }

      case "NotAmbiguous":
        return { card, reconciled: false };
    }
  });

  return PreviewPublisherService.of({
    listByRequest,
    getCard,
    publish,
    reconcile,
  });
});

export const layerWith = (config: PreviewPublisherConfig = {}) =>
  Layer.effect(PreviewPublisherService, makeWith(config));

export const layer = layerWith();
