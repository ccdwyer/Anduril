// @effect-diagnostics-next-line nodeBuiltinImport:off -- UUIDs for waiver decision cards.
import * as NodeCrypto from "node:crypto";

import {
  FactoryEvidenceError,
  type FactoryEvidenceGetArtifactInput,
  type FactoryEvidenceGetArtifactResult,
  type FactoryEvidenceGetRunReportInput,
  type FactoryEvidenceGetRunReportResult,
  type FactoryEvidenceGrantExceptionInput,
  type FactoryEvidenceGrantExceptionResult,
  type FactoryEvidenceListArtifactsInput,
  type FactoryEvidenceListArtifactsResult,
  SteeringDecisionId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { ArtifactStorePort, type ArtifactStoreError } from "../b2/ports/ArtifactStorePort.ts";
import type { B2RpcSession } from "../b2/ports/B2Gateways.ts";
import { VerdictPort, type VerdictPortError } from "../b2/ports/VerdictPort.ts";
import * as SteeringDecisions from "../steering/SteeringDecisions.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";

/** B2-2 / B2-3 WS RPC handler implementing `FACTORY_EVIDENCE_WS_METHODS`. */
export class EvidenceRpc extends Context.Service<
  EvidenceRpc,
  {
    readonly listArtifacts: (
      input: FactoryEvidenceListArtifactsInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryEvidenceListArtifactsResult, FactoryEvidenceError>;
    readonly getArtifact: (
      input: FactoryEvidenceGetArtifactInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryEvidenceGetArtifactResult, FactoryEvidenceError>;
    readonly getRunReport: (
      input: FactoryEvidenceGetRunReportInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryEvidenceGetRunReportResult, FactoryEvidenceError>;
    readonly grantException: (
      input: FactoryEvidenceGrantExceptionInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryEvidenceGrantExceptionResult, FactoryEvidenceError>;
  }
>()("t3/factory/evidence/EvidenceRpc") {}

const mapArtifactError = (error: ArtifactStoreError): FactoryEvidenceError => {
  switch (error.reason) {
    case "not_permitted":
      return new FactoryEvidenceError({ reason: "not_permitted", message: error.message });
    case "not_found":
      return new FactoryEvidenceError({ reason: "not_found", message: error.message });
    case "ambient_snapshot_forbidden":
      return new FactoryEvidenceError({
        reason: "ambient_snapshot_forbidden",
        message: error.message,
      });
    case "missing_binding":
    case "invalid_sha256":
    case "sha256_mismatch":
      return new FactoryEvidenceError({ reason: "missing_binding", message: error.message });
    case "store":
      return new FactoryEvidenceError({ reason: "store", message: error.message });
  }
};

const mapVerdictError = (error: VerdictPortError): FactoryEvidenceError => {
  switch (error.reason) {
    case "criterion_not_found":
      return new FactoryEvidenceError({ reason: "not_found", message: error.message });
    case "owner_required":
      return new FactoryEvidenceError({ reason: "owner_required", message: error.message });
    case "artifact_not_found_in_verification_store":
      return new FactoryEvidenceError({
        reason: "ambient_snapshot_forbidden",
        message: error.message,
      });
    case "invalid_artifact_binding":
      return new FactoryEvidenceError({ reason: "missing_binding", message: error.message });
    case "criteria_already_frozen":
    case "invalid_state":
      return new FactoryEvidenceError({ reason: "invalid_state", message: error.message });
    case "store":
      return new FactoryEvidenceError({ reason: "store", message: error.message });
  }
};

const make = Effect.gen(function* () {
  const artifacts = yield* ArtifactStorePort;
  const verdicts = yield* VerdictPort;
  const identity = yield* SteeringIdentity.SteeringIdentity;
  const decisions = yield* Effect.serviceOption(SteeringDecisions.SteeringDecisions);

  const requireViewer = (session: B2RpcSession) => {
    const actor = identity.actorOf(session);
    if (actor === null) {
      return Effect.fail(
        new FactoryEvidenceError({
          reason: "not_permitted",
          message: "Authenticated session has no permitted viewer identity.",
        }),
      );
    }
    return Effect.succeed(actor);
  };

  const listArtifacts: EvidenceRpc["Service"]["listArtifacts"] = Effect.fn(
    "EvidenceRpc.listArtifacts",
  )(function* (input, session) {
    const viewer = yield* requireViewer(session);
    const list = yield* artifacts
      .listByRequest(
        input.requestId,
        viewer,
        input.runId === undefined ? undefined : { runId: input.runId },
      )
      .pipe(Effect.mapError(mapArtifactError));
    return { artifacts: [...list] };
  });

  const getArtifact: EvidenceRpc["Service"]["getArtifact"] = Effect.fn("EvidenceRpc.getArtifact")(
    function* (input, session) {
      const viewer = yield* requireViewer(session);
      const found = yield* artifacts
        .get(input.artifactId, viewer)
        .pipe(Effect.mapError(mapArtifactError));
      if (Option.isNone(found)) {
        return yield* new FactoryEvidenceError({
          reason: "not_found",
          message: `Verification artifact ${input.artifactId} not found.`,
        });
      }
      return {
        artifact: found.value,
        contentPath: TrimmedNonEmptyString.make(
          `/api/factory/evidence/${encodeURIComponent(found.value.artifactId)}/content`,
        ),
      };
    },
  );

  const getRunReport: EvidenceRpc["Service"]["getRunReport"] = Effect.fn(
    "EvidenceRpc.getRunReport",
  )(function* (input, _session) {
    const report = yield* verdicts
      .evaluateRun({
        requestId: input.requestId,
        runId: input.runId,
      })
      .pipe(Effect.mapError(mapVerdictError));
    return {
      criteria: [...report.criteria],
      verdicts: [...report.verdicts],
      accounting: report.accounting,
      acceptance: report.acceptance,
    };
  });

  const grantException: EvidenceRpc["Service"]["grantException"] = Effect.fn(
    "EvidenceRpc.grantException",
  )(function* (input, session) {
    const actor = identity.actorOf(session);
    const owner = identity.projectOwner(input.requestId);
    if (actor === null || owner === null || actor !== owner) {
      return yield* new FactoryEvidenceError({
        reason: "owner_required",
        message: "Only the projectOwner may grant a verification exception waiver.",
      });
    }

    const criteria = yield* verdicts
      .listCriteria(input.requestId)
      .pipe(Effect.mapError(mapVerdictError));
    const criterion = criteria.find((item) => item.criterionId === input.criterionId);
    if (criterion === undefined) {
      return yield* new FactoryEvidenceError({
        reason: "not_found",
        message: `Criterion ${input.criterionId} not found for request ${input.requestId}.`,
      });
    }

    const decisionId = SteeringDecisionId.make(
      `waiver:${input.commandId}:${NodeCrypto.randomUUID().slice(0, 8)}`,
    );
    if (Option.isSome(decisions)) {
      const binding = {
        intentRevision: criterion.intentRevision,
        headRevision: null,
        build: null,
      };
      yield* decisions.value
        .open({
          decisionId,
          requestId: input.requestId,
          projectId: TrimmedNonEmptyString.make("factory"),
          stepId: criterion.scopeStepIds[0],
          sourceThreadId: ThreadId.make(input.requestId),
          title: TrimmedNonEmptyString.make(`Exception waiver: ${criterion.title}`),
          owner,
          permittedActions: ["approve", "reject"],
          scopeStepIds: criterion.scopeStepIds,
          binding,
          supersedes: null,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new FactoryEvidenceError({
                reason: "invalid_state",
                message: `Failed to open waiver decision record: ${error.message}`,
              }),
          ),
        );
      yield* decisions.value
        .decide({
          commandId: input.commandId,
          decisionId,
          actor,
          action: "approve",
          seenBinding: binding,
          rationale: input.rationale,
          alternativesConsidered: [...input.alternativesConsidered],
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new FactoryEvidenceError({
                reason: "invalid_state",
                message: `Failed to record waiver decision: ${error.message}`,
              }),
          ),
        );
    }

    return yield* verdicts
      .grantException({
        commandId: input.commandId,
        requestId: input.requestId,
        runId: input.runId,
        criterionId: input.criterionId,
        actor,
        decisionId,
        rationale: input.rationale,
        alternativesConsidered: input.alternativesConsidered,
      })
      .pipe(Effect.mapError(mapVerdictError));
  });

  return EvidenceRpc.of({
    listArtifacts,
    getArtifact,
    getRunReport,
    grantException,
  });
});

export const layer = Layer.effect(EvidenceRpc, make);
