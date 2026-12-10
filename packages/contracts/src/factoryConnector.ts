import * as Schema from "effect/Schema";

import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "./factory.ts";
import { RunAcceptance } from "./factoryEvidence.ts";
import { PreviewArtifactKind, PreviewCard } from "./factoryPreview.ts";
import { SteeringAuthorId } from "./factorySteering.ts";

/**
 * B2-13: vendor-agnostic pilot connector contract for connecting an external repository to the
 * intake -> verification -> preview pipeline without storing raw secrets in config or DB.
 */

export const PilotConnectorStatus = Schema.Literals([
  "idle",
  "ingested",
  "workspace_ready",
  "verifying",
  "verified",
  "publishing",
  "preview_ready",
  "blocked",
  "failed",
]);
export type PilotConnectorStatus = typeof PilotConnectorStatus.Type;

export const PilotConnectorConfig = Schema.Struct({
  connectorId: TrimmedNonEmptyString,
  projectId: ProjectId,
  displayName: TrimmedNonEmptyString,
  repoPathOrUrl: TrimmedNonEmptyString,
  defaultBranch: TrimmedNonEmptyString,
  verifierPlugins: Schema.Array(TrimmedNonEmptyString),
  previewTargetKinds: Schema.Array(PreviewArtifactKind),
  secretNames: Schema.Array(TrimmedNonEmptyString),
  presetPaths: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type PilotConnectorConfig = typeof PilotConnectorConfig.Type;

export const PilotConnectorRunRequest = Schema.Struct({
  connectorId: TrimmedNonEmptyString,
  requestId: FactoryRequestId,
  runId: FactoryRunId,
  stepId: FactoryStepId,
  attemptId: FactoryAttemptId,
  intentRevision: FactoryIntentRevision,
  headRevision: TrimmedNonEmptyString,
  buildId: TrimmedNonEmptyString,
  pmRequestText: TrimmedNonEmptyString,
  viewers: Schema.NonEmptyArray(SteeringAuthorId),
});
export type PilotConnectorRunRequest = typeof PilotConnectorRunRequest.Type;

export const PilotConnectorRunResult = Schema.Struct({
  connectorId: TrimmedNonEmptyString,
  requestId: FactoryRequestId,
  runId: FactoryRunId,
  status: PilotConnectorStatus,
  acceptance: Schema.NullOr(RunAcceptance),
  previewCards: Schema.Array(PreviewCard),
  diagnostics: Schema.Array(Schema.String),
  startedAtMs: NonNegativeInt,
  finishedAtMs: NonNegativeInt,
});
export type PilotConnectorRunResult = typeof PilotConnectorRunResult.Type;
