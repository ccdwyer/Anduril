import {
  PilotConnectorConfig,
  type PilotConnectorRunRequest,
  type PilotConnectorRunResult,
  type PilotConnectorStatus,
} from "@t3tools/contracts/factoryConnector";
import { type CriterionSpec, RunAcceptance } from "@t3tools/contracts/factoryEvidence";
import { PreviewCard } from "@t3tools/contracts/factoryPreview";
import { isLocalLoopbackHost, isWildcardHost } from "@t3tools/shared/hostClassification";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { sha256Hex } from "../authoring/registry/CanonicalSerializer.ts";
import {
  proofPlatforms,
  validateBinaryProvenanceSeparation,
} from "../preview/PreviewPublisherService.ts";

export class PilotConnectorError extends Schema.TaggedError<PilotConnectorError>()(
  "PilotConnectorError",
  {
    stage: Schema.Literals([
      "config",
      "ingestRequest",
      "prepareWorkspace",
      "runVerification",
      "publishPreview",
    ]),
    message: Schema.String,
  },
) {}

export interface IngestedPilotRequest {
  readonly request: PilotConnectorRunRequest;
  readonly criteria: ReadonlyArray<CriterionSpec>;
  readonly diagnostics: ReadonlyArray<string>;
}

export interface PreparedPilotWorkspace {
  readonly repoPath: string;
  readonly headRevision: string;
  readonly buildId: string;
  readonly diagnostics: ReadonlyArray<string>;
}

export interface PilotVerificationStageResult {
  readonly acceptance: RunAcceptance;
  readonly diagnostics: ReadonlyArray<string>;
}

export interface PilotPublishStageResult {
  readonly previewCards: ReadonlyArray<PreviewCard>;
  readonly diagnostics: ReadonlyArray<string>;
}

/**
 * B2-13: vendor-agnostic pilot connector contract for connecting an external repository to the
 * intake -> workspace -> verification -> preview pipeline without storing raw secrets.
 */
export interface PilotConnector {
  readonly ingestRequest: (
    config: PilotConnectorConfig,
    request: PilotConnectorRunRequest,
  ) => Effect.Effect<IngestedPilotRequest, PilotConnectorError>;
  readonly prepareWorkspace: (
    config: PilotConnectorConfig,
    ingested: IngestedPilotRequest,
  ) => Effect.Effect<PreparedPilotWorkspace, PilotConnectorError>;
  readonly runVerification: (
    config: PilotConnectorConfig,
    ingested: IngestedPilotRequest,
    workspace: PreparedPilotWorkspace,
  ) => Effect.Effect<PilotVerificationStageResult, PilotConnectorError>;
  readonly publishPreview: (
    config: PilotConnectorConfig,
    ingested: IngestedPilotRequest,
    workspace: PreparedPilotWorkspace,
    verification: PilotVerificationStageResult,
  ) => Effect.Effect<PilotPublishStageResult, PilotConnectorError>;
}

const decodeConfig = Schema.decodeUnknownSync(PilotConnectorConfig);
const isPilotConnectorError = Schema.is(PilotConnectorError);
const isRunAcceptance = Schema.is(RunAcceptance);
const isPreviewCard = Schema.is(PreviewCard);

function isUsableWebPreview(card: PreviewCard): boolean {
  const url = card.previewUrl && URL.parse(card.previewUrl);
  return (
    !!url &&
    !url.username &&
    !url.password &&
    !isWildcardHost(url.hostname) &&
    (url.protocol === "https:" ||
      (url.protocol === "http:" && isLocalLoopbackHost(url.hostname))) &&
    card.expiresAtMs !== null &&
    card.expiresAtMs <= 8.64e15 &&
    card.binaryProvenance.verifiedOnBinaryId === card.buildId
  );
}

const SECRET_NAME_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;
const EMBEDDED_URL_CREDS = /^[a-z]+:\/\/[^/\s:@]+:[^/\s@]+@/i;
const FORBIDDEN_HARDCODED_HOST_PATHS = ["/Users/factory-agent", "/Users/Shared/factory-tools"];

/**
 * Validates `PilotConnectorConfig` strictly:
 * - Only uppercase environment/vault secret names are allowed in `secretNames` (zero raw secrets).
 * - Rejects embedded credentials in `repoPathOrUrl`.
 * - Rejects host-specific hardcoded paths.
 */
export const validatePilotConnectorConfig = (
  raw: unknown,
): Effect.Effect<PilotConnectorConfig, PilotConnectorError> =>
  Effect.try({
    try: () => {
      const config = decodeConfig(raw);
      if (EMBEDDED_URL_CREDS.test(config.repoPathOrUrl)) {
        throw new PilotConnectorError({
          stage: "config",
          message: "PilotConnectorConfig.repoPathOrUrl must not embed credentials.",
        });
      }
      for (const forbidden of FORBIDDEN_HARDCODED_HOST_PATHS) {
        if (config.repoPathOrUrl.includes(forbidden)) {
          throw new PilotConnectorError({
            stage: "config",
            message: `PilotConnectorConfig.repoPathOrUrl must not hardcode host path ${forbidden}.`,
          });
        }
      }
      for (const secretName of config.secretNames) {
        if (!SECRET_NAME_PATTERN.test(secretName)) {
          throw new PilotConnectorError({
            stage: "config",
            message: `PilotConnectorConfig.secretNames entry "${secretName}" must be an uppercase secret reference name, never a raw secret value.`,
          });
        }
      }
      return { ...config, previewTargetKinds: [...new Set(config.previewTargetKinds)] };
    },
    catch: (error) =>
      isPilotConnectorError(error)
        ? error
        : new PilotConnectorError({
            stage: "config",
            message: `Invalid PilotConnectorConfig: ${String(error)}`,
          }),
  });

/** Runs the full 4-stage connector pipeline, refusing preview publication unless verified. */
export const runPilotConnectorPipeline = Effect.fn("PilotConnector.runPipeline")(function* (
  connector: PilotConnector,
  rawConfig: PilotConnectorConfig,
  request: PilotConnectorRunRequest,
) {
  const startedAtMs = yield* Clock.currentTimeMillis;
  const config = yield* validatePilotConnectorConfig(rawConfig);
  const diagnostics: Array<string> = [];
  if (config.connectorId !== request.connectorId) {
    return yield* new PilotConnectorError({
      stage: "config",
      message: "Connector does not match the requested pilot.",
    });
  }

  const ingested = yield* connector.ingestRequest(config, request);
  if (
    !Equal.equals(ingested.request, request) ||
    new Set(ingested.criteria.map((criterion) => criterion.criterionId)).size !==
      ingested.criteria.length ||
    ingested.criteria.some(
      (criterion) =>
        criterion.requestId !== request.requestId ||
        criterion.intentRevision !== request.intentRevision ||
        !criterion.scopeStepIds.includes(request.stepId) ||
        criterion.textSha256 !== sha256Hex(criterion.expectationText),
    )
  ) {
    return yield* new PilotConnectorError({
      stage: "ingestRequest",
      message: "Ingested request or criteria do not match the requested pilot.",
    });
  }
  diagnostics.push(...ingested.diagnostics);

  const workspace = yield* connector.prepareWorkspace(config, ingested);
  if (workspace.headRevision !== request.headRevision || workspace.buildId !== request.buildId) {
    return yield* new PilotConnectorError({
      stage: "prepareWorkspace",
      message: "Prepared workspace does not match the requested head and build.",
    });
  }
  diagnostics.push(...workspace.diagnostics);

  const verification = yield* connector.runVerification(config, ingested, workspace);
  diagnostics.push(...verification.diagnostics);

  const { acceptance } = verification;
  if (
    !isRunAcceptance(acceptance) ||
    acceptance.requestId !== request.requestId ||
    acceptance.runId !== request.runId ||
    acceptance.intentRevision !== request.intentRevision
  ) {
    return yield* new PilotConnectorError({
      stage: "runVerification",
      message: "Invalid acceptance for the requested pilot run and revision.",
    });
  }
  if (!acceptance.accepted) {
    const finishedAtMs = yield* Clock.currentTimeMillis;
    diagnostics.push("Verification not accepted; preview publication skipped.");
    return {
      connectorId: config.connectorId,
      requestId: request.requestId,
      runId: request.runId,
      status: "blocked" satisfies PilotConnectorStatus,
      acceptance: verification.acceptance,
      previewCards: [],
      diagnostics,
      startedAtMs,
      finishedAtMs,
    } satisfies PilotConnectorRunResult;
  }

  const { total, passed, executed, failed, blocked, excepted } = acceptance.accounting;
  if (
    total === 0 ||
    total !== ingested.criteria.length ||
    failed !== 0 ||
    blocked !== 0 ||
    passed + excepted !== total ||
    executed < passed ||
    executed > total ||
    acceptance.blockingReasons.length > 0
  ) {
    return yield* new PilotConnectorError({
      stage: "runVerification",
      message: "Verification accounting does not support acceptance of the ingested criteria.",
    });
  }

  const previewTargetKinds = config.previewTargetKinds.filter((kind) =>
    ingested.criteria.some((criterion) => proofPlatforms(kind).includes(criterion.platform)),
  );
  if (config.previewTargetKinds.length && !previewTargetKinds.length)
    return yield* new PilotConnectorError({
      stage: "runVerification",
      message: "No verified criteria cover the requested preview platforms.",
    });
  const published = yield* connector.publishPreview(
    { ...config, previewTargetKinds },
    ingested,
    workspace,
    verification,
  );
  diagnostics.push(...published.diagnostics);

  const finishedAtMs = yield* Clock.currentTimeMillis;
  for (const card of published.previewCards) {
    if (
      !isPreviewCard(card) ||
      card.requestId !== request.requestId ||
      card.runId !== request.runId ||
      card.intentRevision !== request.intentRevision ||
      card.stepId !== request.stepId ||
      card.testedHead !== workspace.headRevision ||
      card.buildId !== workspace.buildId ||
      !previewTargetKinds.includes(card.artifactKind) ||
      (card.state === "ready" &&
        (card.blockedReason !== undefined ||
          validateBinaryProvenanceSeparation(card.artifactKind, card.binaryProvenance) !== null ||
          (card.artifactKind === "web_preview" && !isUsableWebPreview(card)) ||
          (card.expiresAtMs !== null && card.expiresAtMs <= finishedAtMs)))
    ) {
      return yield* new PilotConnectorError({
        stage: "publishPreview",
        message: "Invalid preview receipt for the verified pilot run and build.",
      });
    }
  }
  const status: PilotConnectorStatus =
    published.previewCards.length > 0 &&
    published.previewCards.every((card) => card.state === "ready") &&
    config.previewTargetKinds.every((kind) =>
      published.previewCards.some((card) => card.artifactKind === kind),
    )
      ? "preview_ready"
      : "verified";

  return {
    connectorId: config.connectorId,
    requestId: request.requestId,
    runId: request.runId,
    status,
    acceptance: verification.acceptance,
    previewCards: [...published.previewCards],
    diagnostics,
    startedAtMs,
    finishedAtMs,
  } satisfies PilotConnectorRunResult;
});

/** Effect service wrapping a configured `PilotConnector`. */
export class PilotConnectorService extends Context.Service<
  PilotConnectorService,
  {
    readonly run: (
      config: PilotConnectorConfig,
      request: PilotConnectorRunRequest,
    ) => Effect.Effect<PilotConnectorRunResult, PilotConnectorError>;
  }
>()("t3/factory/connector/PilotConnector/PilotConnectorService") {}

export const layerFromConnector = (connector: PilotConnector) =>
  Layer.succeed(
    PilotConnectorService,
    PilotConnectorService.of({
      run: Effect.fn("PilotConnectorService.run")(
        (config: PilotConnectorConfig, request: PilotConnectorRunRequest) =>
          runPilotConnectorPipeline(connector, config, request),
      ),
    }),
  );
