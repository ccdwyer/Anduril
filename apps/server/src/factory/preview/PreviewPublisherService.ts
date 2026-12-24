// oxlint-disable effecttsgo/node-builtin-import -- Deterministic card and effect identifiers.
import * as NodeCrypto from "node:crypto";

import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryIntentRevision, type FactoryRequestId } from "@t3tools/contracts/factory";
import type { CriterionPlatform } from "@t3tools/contracts/factoryEvidence";
import {
  FactoryPreviewError,
  PreviewCardId,
  type PreviewArtifactKind,
  type PreviewBinaryProvenance,
  type PreviewCard,
  type PreviewPublishInput,
} from "@t3tools/contracts/factoryPreview";
import {
  SteeringEffectKey,
  type SteeringAuthorId,
  type SteeringEffectState,
} from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";
import { OutboundSenderRegistryPort } from "../steering/OutboundSenderRegistryPort.ts";
import { PreviewStorePort } from "./PreviewStorePort.ts";
import { VerdictPort } from "../evidence/verdicts/VerdictPort.ts";
import { checkCandidateProof } from "../evidence/checkCandidateProof.ts";
import { ExecutionLedgerStore } from "../execution/ExecutionLedgerStore.ts";
import * as OutboundDispatcher from "../steering/OutboundDispatcher.ts";
import { currentVerifiedPreview } from "./CandidatePreviewTurn.ts";
import {
  computeEasEffectKey,
  computeEasReadbackKey,
  EAS_SUBMIT_EFFECT_TYPE,
  EAS_UPDATE_EFFECT_TYPE,
  EasEffectPayload,
  EasRemoteRefPayload,
  matchesDeviceCandidate,
  matchesEasReceipt,
} from "./EasPreviewSender.ts";
import { NativeChangeDetector, type NativeFingerprintInputs } from "./NativeChangeDetector.ts";
import {
  computeWebPreviewEffectKey,
  matchesCandidate,
  WEB_PREVIEW_EFFECT_TYPE,
  WebPreviewEffectPayload,
  WebPreviewRemoteRefPayload,
} from "./WebPreviewSender.ts";

export interface PreviewPublishOptions {
  readonly authorize?: Effect.Effect<void, FactoryPreviewError>;
  readonly candidateProof?: {
    readonly producerAttemptId: string;
    readonly intentRevision?: FactoryIntentRevision;
    readonly viewerActorId: SteeringAuthorId;
  };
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

const decodeWebEffect = Schema.decodeUnknownOption(Schema.fromJsonString(WebPreviewEffectPayload));
const decodeWebRemoteRef = Schema.decodeUnknownOption(
  Schema.fromJsonString(WebPreviewRemoteRefPayload),
);
const decodeEasEffect = Schema.decodeUnknownOption(Schema.fromJsonString(EasEffectPayload));
const decodeEasRemoteRef = Schema.decodeUnknownOption(Schema.fromJsonString(EasRemoteRefPayload));

const inconclusiveReadback = (key: string) =>
  `Readback is still inconclusive for ${key}; check the provider status or retry Reconcile later.`;

function matchesEasInput(card: PreviewCard, raw: string, receipt?: EasRemoteRefPayload) {
  const payload = Option.getOrUndefined(decodeEasEffect(raw));
  return (
    payload !== undefined &&
    (receipt === undefined || matchesEasReceipt(receipt, payload)) &&
    payload.requestId === card.requestId &&
    payload.stepId === card.stepId &&
    payload.runId === card.runId &&
    payload.testedHead === card.testedHead &&
    payload.buildId === card.buildId &&
    payload.runtimeVersion === card.binaryProvenance.runtimeVersion &&
    payload.nativeFingerprint === card.binaryProvenance.nativeFingerprint &&
    payload.verifiedOnBinaryId === card.binaryProvenance.verifiedOnBinaryId
  );
}

function matchesPreviewEffect(
  card: PreviewCard,
  effect: OutboundDispatcher.OutboundEffectRecord,
  receipt?: EasRemoteRefPayload,
) {
  if (
    effect.requestId !== card.requestId ||
    effect.stepId !== card.stepId ||
    effect.intentRevision !== card.intentRevision ||
    effect.effectType !== effectTypeForTargetKind(card.artifactKind)
  )
    return false;
  if (card.artifactKind !== "web_preview") return matchesEasInput(card, effect.payload, receipt);
  const payload = Option.getOrUndefined(decodeWebEffect(effect.payload));
  return (
    payload?.requestId === card.requestId &&
    payload.stepId === card.stepId &&
    payload.runId === card.runId &&
    payload.testedHead === card.testedHead &&
    payload.buildId === card.buildId
  );
}

function matchingEasExpiry(stored: string, observed: string): number | null {
  const before = Option.getOrUndefined(decodeEasRemoteRef(stored));
  const after = Option.getOrUndefined(decodeEasRemoteRef(observed));
  return before !== undefined &&
    after !== undefined &&
    before.kind === after.kind &&
    before.readbackKey === after.readbackKey &&
    before.easId === after.easId &&
    before.installableBinaryId === after.installableBinaryId &&
    before.updateGroupId === after.updateGroupId &&
    before.runtimeVersion === after.runtimeVersion
    ? Math.min(before.expiresAtMs, after.expiresAtMs)
    : null;
}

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

export function proofPlatforms(kind: PreviewArtifactKind): ReadonlyArray<CriterionPlatform> {
  if (kind === "web_preview") return ["web"];
  // The publisher selects an ios_device_build as the compatible update’s install target.
  return [easBuildPlatform()];
}

/** Every EAS kind is an iOS artifact; an Android one needs its own kind and Android criteria. */
function easBuildPlatform(): "ios" {
  return "ios";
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

function makeEffectKey(
  input: PreviewPublishInput,
  effectType: string,
  candidateId?: string,
): SteeringEffectKey {
  const raw =
    effectType === WEB_PREVIEW_EFFECT_TYPE
      ? computeWebPreviewEffectKey(input, candidateId)
      : computeEasEffectKey(effectType, input, candidateId);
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
  approvedBinaryId?: string,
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
    // Build for the platform the proof was read for, never a transport default.
    platform: easBuildPlatform(),
    runtimeVersion: input.binaryProvenance.runtimeVersion,
    nativeFingerprint: input.binaryProvenance.nativeFingerprint,
    verifiedOnBinaryId: input.binaryProvenance.verifiedOnBinaryId,
    ...(approvedBinaryId === undefined ? {} : { approvedBinaryId }),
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
      viewerActorId?: SteeringAuthorId,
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
      authorize?: (
        requestId: FactoryRequestId,
      ) => Effect.Effect<SteeringAuthorId, FactoryPreviewError>,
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
  const artifacts = yield* Effect.serviceOption(ArtifactStorePort);
  const ledger = Option.getOrUndefined(yield* Effect.serviceOption(ExecutionLedgerStore));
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
      previewUrl: null,
      edgeDetail: "Preview link expired. Request a fresh preview.",
    };
  };

  const blockedDeployment = (card: PreviewCard): PreviewCard => ({
    ...card,
    state: "blocked",
    previewUrl: null,
    edgeDetail:
      "This deployment could not be confirmed. Refresh previews and use the latest verified build.",
  });

  const readDeployment = Effect.fn("PreviewPublisherService.readDeployment")(function* (
    card: PreviewCard,
    mode: "live" | "stored" = "live",
  ) {
    if (card.state !== "ready" || card.artifactKind === "ios_simulator_build") return card;
    const effect = Option.getOrUndefined(
      yield* dispatcher.getEffect(card.effectKey).pipe(Effect.orElseSucceed(() => Option.none())),
    );
    if (
      !effect?.remoteRef ||
      !(
        effect.state === "confirmed" ||
        (effect.state === "reconciled" && effect.outcome === "sent")
      ) ||
      card.remoteRef !== card.artifactIdentity
    )
      return blockedDeployment(card);
    if (card.artifactKind !== "web_preview") {
      const receipt = Option.getOrUndefined(decodeEasRemoteRef(effect.remoteRef));
      if (
        !receipt ||
        !matchesPreviewEffect(card, effect, receipt) ||
        receipt.kind !== card.artifactKind ||
        receipt.readbackKey !== computeEasReadbackKey(card.effectKey) ||
        receipt.easId !== card.artifactIdentity ||
        receipt.previewUrl !== card.previewUrl ||
        receipt.installableBinaryId !== card.binaryProvenance.installableBinaryId ||
        card.expiresAtMs === null ||
        card.expiresAtMs > receipt.expiresAtMs
      )
        return blockedDeployment(card);
      return card;
    }
    const stored = Option.getOrUndefined(decodeWebRemoteRef(effect.remoteRef));
    if (
      !stored ||
      !matchesPreviewEffect(card, effect) ||
      stored.deploymentId !== card.artifactIdentity ||
      stored.previewUrl !== card.previewUrl ||
      stored.expiresAtMs !== card.expiresAtMs
    )
      return blockedDeployment(card);
    if (mode === "stored") return card;
    const readback = yield* senderRegistry.sender
      .readback(effect)
      .pipe(Effect.orElseSucceed(() => ({ _tag: "Unknown" }) as const));
    const receipt =
      readback._tag === "Sent"
        ? decodeWebRemoteRef(readback.remoteRef)
        : Option.none<WebPreviewRemoteRefPayload>();
    if (
      Option.isNone(receipt) ||
      receipt.value.previewUrl !== card.previewUrl ||
      receipt.value.deploymentId !== card.artifactIdentity ||
      receipt.value.expiresAtMs !== card.expiresAtMs ||
      card.binaryProvenance.verifiedOnBinaryId !== card.buildId
    ) {
      return blockedDeployment(card);
    }
    return card;
  });

  const candidateWeb = (card: PreviewCard) =>
    card.artifactKind === "web_preview" && card.stepId.startsWith("preview:");

  const blockedProof = (card: PreviewCard): PreviewCard => ({
    ...card,
    state: "blocked",
    blockedReason: "proof_unavailable",
    previewUrl: null,
    edgeDetail: null,
  });

  const currentCards = Effect.fn("PreviewPublisherService.currentCards")(function* (
    views: readonly PreviewCard[],
    needsCheck: (card: PreviewCard) => boolean,
  ) {
    const active = views.find(needsCheck);
    const revision = active
      ? yield* resolveCurrentExpectedIntentRevision(active.requestId)
      : Option.none();
    const current =
      ledger && active && views.some((card) => card.artifactKind !== "ios_simulator_build")
        ? yield* currentVerifiedPreview(ledger, active.requestId, undefined, "web").pipe(
            Effect.mapError(mapStoreError),
          )
        : null;
    const reassigned = new Set<string>();
    if (ledger && active && current === null) {
      for (const runId of new Set(views.filter(needsCheck).map((card) => card.runId))) {
        const owner = yield* ledger
          .getCorrelationByInterpretedRun(runId)
          .pipe(Effect.mapError(mapStoreError));
        if (Option.isSome(owner) && owner.value.requestId !== active.requestId)
          reassigned.add(runId);
      }
    }
    const completedAt = yield* Clock.currentTimeMillis;
    const cards = views.map((stored) => {
      const card = applyExpiryView(stored, completedAt);
      if (needsCheck(card)) {
        if (
          reassigned.has(card.runId) ||
          (Option.isSome(revision) && card.intentRevision !== revision.value)
        )
          return blockedDeployment(card);
        if (
          card.artifactKind === "web_preview"
            ? !matchesCandidate(card, current, card.intentRevision)
            : card.artifactKind !== "ios_simulator_build" &&
              !matchesDeviceCandidate(
                card,
                current,
                card.intentRevision,
                effectTypeForTargetKind(card.artifactKind),
              )
        )
          return blockedDeployment(card);
      }
      return card.state !== "ready" && card.previewUrl !== null
        ? { ...card, previewUrl: null }
        : card;
    });
    return { current, cards };
  });

  const viewCards = Effect.fn("PreviewPublisherService.viewCards")(function* (
    cards: readonly PreviewCard[],
    nowMs: number,
    viewerActorId?: SteeringAuthorId,
  ) {
    // Reconcile can dispatch a replacement if the original send never arrived.
    const needsCheck = (card: PreviewCard) =>
      card.state === "ready" ||
      (viewerActorId !== undefined &&
        card.state === "submission_ambiguous" &&
        card.artifactKind !== "ios_simulator_build");
    const { current, cards: eligible } = yield* currentCards(
      cards.map((card) => applyExpiryView(card, nowMs)),
      needsCheck,
    );
    if (!eligible.some((card) => card.artifactKind !== "ios_simulator_build" && needsCheck(card)))
      return eligible;

    // Read proof once after deployment lookup, then fence both reads against a changed candidate.
    let views = yield* Effect.forEach(eligible, (card) => readDeployment(card));
    if (viewerActorId && defaultEnforceAcceptance) {
      for (const [index, card] of views.entries()) {
        if (card.artifactKind === "ios_simulator_build" || candidateWeb(card) || !needsCheck(card))
          continue;
        // A worker publishes under the producing attempt. Only the dispatch ledger retains its ID.
        const effect = Option.getOrUndefined(
          yield* dispatcher
            .getEffect(card.effectKey)
            .pipe(Effect.orElseSucceed(() => Option.none())),
        );
        if (
          !effect ||
          !matchesPreviewEffect(card, effect) ||
          !(yield* Effect.isSuccess(
            resolveIntentRevision(card, card.artifactKind, true, {
              viewerActorId,
              producerAttemptId: effect.attemptId,
              intentRevision: card.intentRevision,
            }),
          ))
        )
          views[index] = blockedProof(card);
      }
    }
    if (current && viewerActorId && views.some((card) => candidateWeb(card) && needsCheck(card))) {
      const proof = Option.isSome(artifacts)
        ? yield* checkCandidateProof(
            current.manifest,
            {
              viewerActorId,
              expectedIntentRevision: FactoryIntentRevision.make(current.revision),
              previewPlatforms: ["web"],
              disallowExceptions: true,
            },
            verdicts,
            artifacts.value,
          ).pipe(Effect.option)
        : Option.none();
      if (Option.isNone(proof) || proof.value.blockingReasons.length > 0) {
        views = views.map((card) =>
          candidateWeb(card) && needsCheck(card) ? blockedProof(card) : card,
        );
      }
    }
    // A later deployment or proof lookup can outlast an earlier card's receipt.
    const confirmed = yield* Effect.forEach(views, (card) => readDeployment(card, "stored"));
    return (yield* currentCards(confirmed, needsCheck)).cards;
  });

  const viewCard = (card: PreviewCard, nowMs: number, viewerActorId?: SteeringAuthorId) =>
    viewCards([card], nowMs, viewerActorId).pipe(Effect.map((views) => views[0]!));

  // S1-18: Compute link_expired on read without mutating the database.
  const listByRequest: PreviewPublisherService["Service"]["listByRequest"] = Effect.fn(
    "PreviewPublisherService.listByRequest",
  )(function* (requestId, viewerActorId) {
    const nowMs = yield* Clock.currentTimeMillis;
    const cards = yield* store.listByRequest(requestId).pipe(Effect.mapError(mapStoreError));
    return yield* viewCards(cards, nowMs, viewerActorId);
  });

  const getCard: PreviewPublisherService["Service"]["getCard"] = Effect.fn(
    "PreviewPublisherService.getCard",
  )(function* (cardId) {
    const nowMs = yield* Clock.currentTimeMillis;
    const existing = yield* store.getCard(cardId).pipe(Effect.mapError(mapStoreError));
    if (Option.isNone(existing)) return Option.none();
    return Option.some(yield* viewCard(existing.value, nowMs));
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
    function* (
      input: Pick<PreviewPublishInput, "requestId" | "runId" | "testedHead" | "buildId">,
      targetKind: PreviewArtifactKind,
      enforceAcceptance: boolean,
      candidate?: PreviewPublishOptions["candidateProof"],
    ) {
      // R5 & S1-06: Pass current coordinator intentRevision, testedHead, and buildId into evaluateRun
      // so stale passes from an earlier intent revision or build cannot gate publishing.
      const expectedRevOpt = yield* resolveCurrentExpectedIntentRevision(input.requestId);
      if (candidate) {
        const revision = candidate.intentRevision ?? Option.getOrUndefined(expectedRevOpt);
        if (
          Option.isNone(artifacts) ||
          revision === undefined ||
          (Option.isSome(expectedRevOpt) && expectedRevOpt.value !== revision)
        ) {
          return yield* new FactoryPreviewError({
            reason: "not_accepted",
            message: "A current, independently verified candidate is required for a web preview.",
          });
        }
        const proof = yield* checkCandidateProof(
          {
            requestId: input.requestId,
            runId: input.runId,
            attemptId: candidate.producerAttemptId,
            headSha: input.testedHead,
            buildId: input.buildId,
          },
          {
            viewerActorId: candidate.viewerActorId,
            expectedIntentRevision: revision,
            previewPlatforms: proofPlatforms(targetKind),
            disallowExceptions: true,
          },
          verdicts,
          artifacts.value,
        ).pipe(Effect.mapError(mapStoreError));
        if (proof.blockingReasons.length > 0) {
          return yield* new FactoryPreviewError({
            reason: "not_accepted",
            message: `Cannot publish preview before verification acceptance: ${proof.blockingReasons.join("; ")}`,
          });
        }
        return revision;
      }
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
    const now = yield* Clock.currentTimeMillis;
    const deviceCards = cards.filter(
      (card) =>
        card.artifactKind === "ios_device_build" &&
        card.state === "ready" &&
        card.expiresAtMs !== null &&
        card.expiresAtMs > now &&
        card.binaryProvenance.installableBinaryId === card.artifactIdentity &&
        (runtimeVersion === null || card.binaryProvenance.runtimeVersion === runtimeVersion),
    );
    for (const device of deviceCards.reverse()) {
      if ((yield* readDeployment(device)).state === "ready") return device;
    }
    return undefined;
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
        const installable = parsed.installableBinaryId;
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

    if (
      input.targetKind === "web_preview" &&
      input.buildId !== input.binaryProvenance.verifiedOnBinaryId
    ) {
      return yield* new FactoryPreviewError({
        reason: "not_accepted",
        message: "Web preview build must match the verified binary.",
      });
    }
    const enforceAcceptance = options?.enforceAcceptance ?? defaultEnforceAcceptance;
    const intentRevision = yield* resolveIntentRevision(
      input,
      input.targetKind,
      enforceAcceptance,
      enforceAcceptance || input.targetKind === "web_preview" ? options?.candidateProof : undefined,
    );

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
      if (options?.authorize) yield* options.authorize;
      return yield* store.upsertCard(card).pipe(Effect.mapError(mapStoreError));
    }

    const current = ledger
      ? yield* currentVerifiedPreview(
          ledger,
          input.requestId,
          input.runId,
          input.targetKind === "web_preview" ? "web" : "preview",
        ).pipe(Effect.mapError(mapStoreError))
      : null;
    const candidateId = current?.manifest.candidateId;
    if (
      input.targetKind === "web_preview"
        ? !matchesCandidate(input, current, intentRevision)
        : !matchesDeviceCandidate(input, current, intentRevision)
    ) {
      return yield* new FactoryPreviewError({
        reason: "not_accepted",
        message:
          input.targetKind === "web_preview"
            ? "A current, independently verified candidate is required for a web preview."
            : "This deployment could not be confirmed. Refresh previews and use the latest verified build.",
      });
    }

    const effectType = effectTypeForTargetKind(input.targetKind);
    const nowMs = yield* Clock.currentTimeMillis;
    let effectKey = makeEffectKey(input, effectType, candidateId);
    if (input.targetKind === "web_preview") {
      // A retry shares its predecessor's renewal key, even across a crash before dispatch.
      const history = yield* store
        .listByRequest(input.requestId)
        .pipe(Effect.mapError(mapStoreError));
      const expired = history.findLast(
        (card) =>
          card.artifactKind === "web_preview" &&
          card.effectKey.split(":renew:", 1)[0] === effectKey &&
          card.runId === input.runId &&
          card.stepId === input.stepId &&
          card.testedHead === input.testedHead &&
          card.buildId === input.buildId &&
          card.expiresAtMs !== null &&
          card.expiresAtMs <= nowMs,
      );
      if (expired) effectKey = SteeringEffectKey.make(`${effectKey}:renew:${expired.cardId}`);
    } else if (candidateId) {
      // Older device submissions used a key without the candidate. Never retry a paid build
      // under a second key when the first one may already have reached the provider.
      const previous = Option.getOrUndefined(
        yield* dispatcher
          .getEffect(makeEffectKey(input, effectType))
          .pipe(Effect.mapError(mapStoreError)),
      );
      if (previous?.attemptId === input.attemptId && previous.outcome !== "not_sent")
        return yield* new FactoryPreviewError({
          reason: "not_accepted",
          message:
            "This preview is stale or its Expo inputs changed. Refresh the request, verify the latest revision in a clean workspace and publish that candidate.",
        });
    }
    const cardId = makeCardId(effectKey);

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
      // A temporary outage must not overwrite a receipt or mask a missing card on recovery.
      const existingEffect = yield* dispatcher
        .getEffect(effectKey)
        .pipe(Effect.mapError(mapStoreError));
      if (Option.isSome(existingEffect)) return unconfiguredCard;
      if (options?.authorize) yield* options.authorize;
      return yield* store.upsertCard(unconfiguredCard).pipe(Effect.mapError(mapStoreError));
    }

    let baseDeviceCard: PreviewCard | undefined;
    // B2-10 Edge Case 1: native changes refuse `preview.eas_update` BEFORE claim!
    if (input.targetKind === "eas_compatible_update") {
      baseDeviceCard = yield* findLatestCompatibleDeviceBase(
        input.requestId,
        input.binaryProvenance.runtimeVersion,
      );
      const baseFingerprint = baseDeviceCard
        ? baseDeviceCard.binaryProvenance.nativeFingerprint
        : (options?.baseNativeFingerprint ?? null);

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
        if (options?.authorize) yield* options.authorize;
        return yield* store.upsertCard(needsFreshCard).pipe(Effect.mapError(mapStoreError));
      }
    }

    const payloadJson = buildEffectPayload(
      input,
      effectType,
      options,
      baseDeviceCard?.binaryProvenance.installableBinaryId,
    );
    const isEasEffect =
      effectType === EAS_SUBMIT_EFFECT_TYPE || effectType === EAS_UPDATE_EFFECT_TYPE;
    const readbackKey = isEasEffect ? computeEasReadbackKey(effectKey) : null;

    if (options?.authorize) yield* options.authorize;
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

    const viewerActorId = options?.candidateProof?.viewerActorId;
    const recoverCard = Effect.fn("PreviewPublisherService.recoverCard")(function* (
      state: SteeringEffectState | null,
    ) {
      const existing = yield* store.getCard(cardId).pipe(Effect.mapError(mapStoreError));
      if (Option.isSome(existing)) {
        const recoverReceipt =
          existing.value.state === "submission_ambiguous" &&
          (state === "confirmed" || state === "reconciled");
        if (!recoverReceipt)
          return Option.some(yield* viewCard(existing.value, nowMs, viewerActorId));
      }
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
      if (effect.intentRevision !== intentRevision) {
        return yield* mapDispatcherRefusal("stale_intent");
      }
      if (
        (effect.state === "confirmed" ||
          (effect.state === "reconciled" && effect.outcome === "sent")) &&
        effect.remoteRef !== null
      ) {
        if (input.targetKind !== "web_preview") {
          if (Option.isNone(existing)) {
            yield* store
              .upsertCard(makePendingAmbiguousCard(inconclusiveReadback(readbackKey ?? effectKey)))
              .pipe(Effect.mapError(mapStoreError));
          }
          return Option.some((yield* reconcile(cardId)).card);
        }
        const parsed = parseRemoteRefMetadata(effect.remoteRef);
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
          binaryProvenance: input.binaryProvenance,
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
        return Option.some(
          yield* viewCard(persisted, yield* Clock.currentTimeMillis, viewerActorId),
        );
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
      const rebuilt = yield* recoverCard(claimOutcome.state);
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
        return yield* viewCard(persisted, yield* Clock.currentTimeMillis, viewerActorId);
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
        const rebuilt = yield* recoverCard(dispatchOutcome.state);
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

  const reconcile: PreviewPublisherService["Service"]["reconcile"] = Effect.fn(
    "PreviewPublisherService.reconcile",
  )(function* (cardId, authorize) {
    const existingOpt = yield* store.getCard(cardId).pipe(Effect.mapError(mapStoreError));
    if (Option.isNone(existingOpt)) {
      return yield* new FactoryPreviewError({
        reason: "not_found",
        message: `Preview card ${cardId} not found.`,
      });
    }
    const viewerActorId = authorize ? yield* authorize(existingOpt.value.requestId) : undefined;
    const nowMsBefore = yield* Clock.currentTimeMillis;
    const card = yield* viewCard(existingOpt.value, nowMsBefore, viewerActorId);
    if (card.state !== "submission_ambiguous") {
      return { card, reconciled: false };
    }

    const pending = Option.getOrUndefined(
      yield* dispatcher.getEffect(card.effectKey).pipe(Effect.mapError(mapStoreError)),
    );
    if (!pending || !matchesPreviewEffect(card, pending)) return { card, reconciled: false };

    // Startup recovery can dispatch a reclaimed claim. Recheck proof and access before claiming it.
    const mayReclaim = authorize
      ? Effect.gen(function* () {
          const view = yield* viewCard(card, nowMsBefore, viewerActorId);
          if (view.state !== "submission_ambiguous") return false;
          return (yield* authorize(card.requestId)) === viewerActorId;
        }).pipe(Effect.orElseSucceed(() => false))
      : undefined;
    const outcome = yield* dispatcher
      .reconcile(card.effectKey, mayReclaim)
      .pipe(
        Effect.mapError(
          (error) => new FactoryPreviewError({ reason: "store", message: error.message }),
        ),
      );
    const nowMs = yield* Clock.currentTimeMillis;

    switch (outcome._tag) {
      case "NotAmbiguous":
      case "Reconciled": {
        // The dispatcher commits before the card. A retry after interruption only needs readback.
        const settled = Option.getOrUndefined(
          yield* dispatcher.getEffect(card.effectKey).pipe(Effect.mapError(mapStoreError)),
        );
        if (
          !settled ||
          !matchesPreviewEffect(card, settled) ||
          (settled.state !== "confirmed" && settled.state !== "reconciled")
        )
          return { card, reconciled: false };
        if (settled.state === "confirmed" || settled.outcome === "sent") {
          const readback = yield* senderRegistry.sender.readback(settled).pipe(
            Effect.catchTags({
              OutboundSendError: () => Effect.succeed({ _tag: "Unknown" } as const),
            }),
          );
          const parsed =
            readback._tag === "Sent"
              ? parseRemoteRefMetadata(settled.remoteRef ?? readback.remoteRef)
              : null;
          const nextPreviewUrl = parsed?.previewUrl
            ? TrimmedNonEmptyString.make(parsed.previewUrl)
            : null;
          const expiresAtMs =
            card.artifactKind !== "web_preview" &&
            settled.remoteRef !== null &&
            readback._tag === "Sent"
              ? matchingEasExpiry(settled.remoteRef, readback.remoteRef)
              : parsed?.expiresAtMs;

          // S1-18: When readback is Unknown (no previewUrl resolved), keep submission_ambiguous
          // rather than marking ready with a null previewUrl.
          if (
            nextPreviewUrl === null ||
            expiresAtMs == null ||
            readback._tag !== "Sent" ||
            (card.artifactKind === "web_preview" &&
              (Option.isNone(decodeWebRemoteRef(readback.remoteRef)) ||
                (settled.remoteRef !== null && settled.remoteRef !== readback.remoteRef)))
          ) {
            const stillAmbiguous = yield* store
              .markEdgeState({
                cardId: card.cardId,
                state: "submission_ambiguous",
                detail: inconclusiveReadback(card.remoteRef ?? card.effectKey),
                previewUrl: null,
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
            expiresAtMs,
            edgeDetail: null,
            updatedAtMs: nowMs,
          };
          const persisted = yield* store
            .upsertCard(settledCard)
            .pipe(Effect.mapError(mapStoreError));
          return {
            card: yield* viewCard(persisted, yield* Clock.currentTimeMillis, viewerActorId),
            reconciled: true,
          };
        }
        if (settled.outcome !== "not_sent") return { card, reconciled: false };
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
          return {
            card: yield* viewCard(persisted, yield* Clock.currentTimeMillis, viewerActorId),
            reconciled: true,
          };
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
            detail: inconclusiveReadback(card.remoteRef ?? card.effectKey),
            updatedAtMs: nowMs,
          })
          .pipe(Effect.mapError(mapStoreError));
        return { card: yield* viewCard(updated, nowMs, viewerActorId), reconciled: false };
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
