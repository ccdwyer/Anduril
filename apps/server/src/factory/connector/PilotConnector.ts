import {
  PilotConnectorConfig,
  type CriterionSpec,
  type PilotConnectorRunRequest,
  type PilotConnectorRunResult,
  type PilotConnectorStatus,
  type PreviewCard,
  type RunAcceptance,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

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
      return config;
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

  const ingested = yield* connector.ingestRequest(config, request);
  diagnostics.push(...ingested.diagnostics);

  const workspace = yield* connector.prepareWorkspace(config, ingested);
  diagnostics.push(...workspace.diagnostics);

  const verification = yield* connector.runVerification(config, ingested, workspace);
  diagnostics.push(...verification.diagnostics);

  if (!verification.acceptance.accepted) {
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

  const published = yield* connector.publishPreview(config, ingested, workspace, verification);
  diagnostics.push(...published.diagnostics);

  const finishedAtMs = yield* Clock.currentTimeMillis;
  const status: PilotConnectorStatus =
    published.previewCards.length > 0 &&
    published.previewCards.every((card) => card.state === "ready")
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
