import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryIntentRevision, type FactoryRequestId } from "@t3tools/contracts/factory";
import {
  type ArtifactId,
  FactoryEvidenceError,
  type FactoryEvidenceGetArtifactInput,
  type FactoryEvidenceGetArtifactResult,
  type FactoryEvidenceGetRunReportInput,
  type FactoryEvidenceGetRunReportResult,
  type FactoryEvidenceGrantExceptionInput,
  type FactoryEvidenceGrantExceptionResult,
  type FactoryEvidenceListArtifactsInput,
  type FactoryEvidenceListArtifactsResult,
  type FactoryEvidenceOpenWaiverDecisionInput,
  type FactoryEvidenceOpenWaiverDecisionResult,
  type VerificationArtifact,
  waiverDecisionId,
} from "@t3tools/contracts/factoryEvidence";
import { LOOK_WAITS, parsePersonLook } from "@t3tools/contracts/factoryIdeation";
import type { SteeringAuthorId, SteeringDecisionCard } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { ArtifactStorePort, type ArtifactStoreError } from "./artifacts/ArtifactStorePort.ts";
import { isReadableProof } from "./artifacts/ReadableProof.ts";
import type { B2RpcSession } from "../verification/VerificationGateways.ts";
import { VerdictPort, type VerdictPortError } from "./verdicts/VerdictPort.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { ExecutionLedgerStore } from "../execution/ExecutionLedgerStore.ts";
import { readProjectJudgment } from "../execution/ProjectJudgment.ts";
import { hasGateRole } from "../roles/GatePolicy.ts";
import { currentVerifiedPreview } from "../preview/CandidatePreviewTurn.ts";
import * as SteeringDecisions from "../steering/SteeringDecisions.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import { criterionFailureReason } from "./verdicts/VerdictStore.ts";

export type { FactoryEvidenceOpenWaiverDecisionInput, FactoryEvidenceOpenWaiverDecisionResult };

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
    readonly openWaiverDecision: (
      input: FactoryEvidenceOpenWaiverDecisionInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryEvidenceOpenWaiverDecisionResult, FactoryEvidenceError>;
    readonly grantException: (
      input: FactoryEvidenceGrantExceptionInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryEvidenceGrantExceptionResult, FactoryEvidenceError>;
  }
>()("t3/factory/evidence/EvidenceRpc") {}

// The RPC only needs to confirm the caller's access. Keep other viewers private.
const forViewer = (
  artifact: VerificationArtifact,
  viewer: SteeringAuthorId,
): VerificationArtifact => ({
  ...artifact,
  binding: { ...artifact.binding, viewers: [viewer] },
});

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
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);
  const constructedCoordinator = yield* Effect.serviceOption(FactoryCoordinator.FactoryCoordinator);
  const constructedLedger = yield* Effect.serviceOption(ExecutionLedgerStore);
  const constructedSql = yield* Effect.serviceOption(SqlClient.SqlClient);

  const resolveProjectRoles = () =>
    Effect.serviceOption(ProjectRolePort).pipe(
      Effect.map((opt) => Option.orElse(opt, () => constructedProjectRoles)),
    );

  // R5 / R2-S1-10: Resolve current request intentRevision from FactoryCoordinator (or factory_requests)
  // so evaluateRun always rejects stale-revision passes. Read errors fail closed (never Option.none).
  const resolveExpectedIntentRevision = Effect.fn("EvidenceRpc.resolveExpectedIntentRevision")(
    function* (requestId: FactoryEvidenceGetRunReportInput["requestId"]) {
      const coordinatorOpt = Option.orElse(
        yield* Effect.serviceOption(FactoryCoordinator.FactoryCoordinator),
        () => constructedCoordinator,
      );
      if (Option.isSome(coordinatorOpt)) {
        return yield* coordinatorOpt.value.currentIntentRevision(requestId).pipe(
          Effect.asSome,
          Effect.mapError(
            (error) =>
              new FactoryEvidenceError({
                reason: "store",
                message: `Failed to resolve current intent revision for ${requestId}: ${error.message}`,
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
              new FactoryEvidenceError({
                reason: "store",
                message: `Failed to check factory_requests table for ${requestId}: ${String(error)}`,
              }),
          ),
        );
        if (hasTable !== undefined) {
          const [row] = yield* sql<{ readonly intent_revision: number }>`
            SELECT intent_revision FROM factory_requests WHERE request_id = ${requestId} LIMIT 1
          `.pipe(
            Effect.mapError(
              (error) =>
                new FactoryEvidenceError({
                  reason: "store",
                  message: `Failed to read current intent revision for ${requestId}: ${String(error)}`,
                }),
            ),
          );
          if (row !== undefined) {
            return Option.some(FactoryIntentRevision.make(row.intent_revision));
          }
        }
      }
      return Option.none<FactoryIntentRevision>();
    },
  );

  const requireViewer = Effect.fn("EvidenceRpc.requireViewer")(function* (session: B2RpcSession) {
    const projectRoles = yield* resolveProjectRoles();
    if (Option.isSome(projectRoles)) {
      const principalOpt = yield* projectRoles.value.resolveActor(session).pipe(
        Effect.mapError(
          (error) =>
            new FactoryEvidenceError({
              reason: "not_permitted",
              message: `Principal resolution failed: ${error.message}`,
            }),
        ),
      );
      if (Option.isNone(principalOpt)) {
        return yield* new FactoryEvidenceError({
          reason: "not_permitted",
          message: "Authenticated session is not mapped to a registered project principal.",
        });
      }
      return principalOpt.value.actorId;
    }
    const actor = identity.actorOf(session);
    if (actor === null) {
      return yield* new FactoryEvidenceError({
        reason: "not_permitted",
        message: "Authenticated session has no permitted viewer identity.",
      });
    }
    return actor;
  });

  const requireRequestReadAccess = Effect.fn("EvidenceRpc.requireRequestReadAccess")(function* (
    requestId: FactoryEvidenceGetRunReportInput["requestId"],
    session: B2RpcSession,
    action: "read_request" | "read_artifact",
  ) {
    if (!session.scopes.includes(AuthOrchestrationReadScope)) {
      return yield* new FactoryEvidenceError({
        reason: "not_permitted",
        message: "Authenticated session lacks orchestration read scope.",
      });
    }
    const projectRoles = yield* resolveProjectRoles();
    if (Option.isNone(projectRoles)) {
      return;
    }
    const principalOpt = yield* projectRoles.value.resolveActor(session).pipe(
      Effect.mapError(
        (error) =>
          new FactoryEvidenceError({
            reason: "not_permitted",
            message: `Project role resolution failed: ${error.message}`,
          }),
      ),
    );
    if (Option.isNone(principalOpt)) {
      return yield* new FactoryEvidenceError({
        reason: "not_permitted",
        message: "Authenticated session has no registered project principal.",
      });
    }
    const allowed = yield* projectRoles.value
      .canAccessRequest(principalOpt.value.actorId, requestId, action)
      .pipe(
        Effect.mapError(
          (error) =>
            new FactoryEvidenceError({
              reason: "not_permitted",
              message: `Project access check failed: ${error.message}`,
            }),
        ),
      );
    if (!allowed) {
      return yield* new FactoryEvidenceError({
        reason: "not_permitted",
        message: `Principal ${principalOpt.value.actorId} is not permitted to access request ${requestId}.`,
      });
    }
  });

  const listArtifacts: EvidenceRpc["Service"]["listArtifacts"] = Effect.fn(
    "EvidenceRpc.listArtifacts",
  )(function* (input, session) {
    const viewer = yield* requireViewer(session);
    yield* requireRequestReadAccess(input.requestId, session, "read_artifact");
    const list = yield* artifacts
      .listByRequest(
        input.requestId,
        viewer,
        input.runId === undefined ? undefined : { runId: input.runId },
      )
      .pipe(Effect.mapError(mapArtifactError));
    yield* requireRequestReadAccess(input.requestId, session, "read_artifact");
    const listed = new Set<string>(list.map((artifact) => artifact.artifactId));
    const unavailableArtifactIds: ArtifactId[] = [];
    for (const artifact of list) {
      const proof = yield* artifacts.readBytes(artifact.artifactId, viewer).pipe(Effect.result);
      if (
        proof._tag === "Failure" &&
        (proof.failure.reason === "not_found" || proof.failure.reason === "sha256_mismatch")
      )
        unavailableArtifactIds.push(artifact.artifactId);
    }
    const expected = yield* resolveExpectedIntentRevision(input.requestId);
    const report =
      input.runId === undefined
        ? Option.none()
        : yield* verdicts
            .evaluateRun({
              requestId: input.requestId,
              runId: input.runId,
              ...(Option.isSome(expected) ? { expectedIntentRevision: expected.value } : {}),
            })
            .pipe(Effect.option);
    return {
      artifacts: list.map((artifact) => forViewer(artifact, viewer)),
      ...(Option.isSome(report)
        ? {
            currentArtifactIds: [
              ...new Set(report.value.verdicts.flatMap((record) => record.artifactIds)),
            ].filter((id) => listed.has(id)),
          }
        : {}),
      unavailableArtifactIds,
    };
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
      yield* requireRequestReadAccess(found.value.requestId, session, "read_artifact");
      return {
        artifact: forViewer(found.value, viewer),
        contentPath: TrimmedNonEmptyString.make(
          `/api/factory/evidence/${encodeURIComponent(found.value.artifactId)}/content`,
        ),
      };
    },
  );

  const needsPerson = (report: FactoryEvidenceGetRunReportResult) =>
    report.criteria.some((criterion) => parsePersonLook(criterion.expectationText) !== null);

  /** True for the current build, or why its report cannot be accepted. */
  const matchesCurrentCandidate = Effect.fn("EvidenceRpc.matchesCurrentCandidate")(function* (
    report: FactoryEvidenceGetRunReportResult,
  ) {
    const ledger = Option.getOrUndefined(
      Option.orElse(yield* Effect.serviceOption(ExecutionLedgerStore), () => constructedLedger),
    );
    // With no build recorded there is nothing to compare, and nobody can have judged one.
    const unjudged = needsPerson(report) ? LOOK_WAITS : true;
    if (!ledger) return unjudged;
    const { requestId, runId, intentRevision } = report.acceptance;
    const isResultOf = (build: { attemptId: string; headSha: string; buildId: string }) =>
      report.verdicts.every(
        (record) =>
          record.attemptId === build.attemptId &&
          record.headRevision === build.headSha &&
          record.buildId === build.buildId,
      );
    const corr = Option.getOrUndefined(yield* ledger.getCorrelationByRequest(requestId));
    if (!corr) return unjudged;
    if (!corr.pmThreadId) {
      // Board and intake tickets have no release preview, but proof still binds to the latest build.
      const latest = Option.getOrUndefined(
        yield* ledger.getLatestCandidateManifest(corr.correlationId),
      );
      return !latest || latest.runId !== runId || isResultOf(latest) ? unjudged : false;
    }
    if (corr.interpretedRunId !== runId) return false;
    const current = yield* currentVerifiedPreview(ledger, requestId, runId, "report");
    if (!current || current.revision !== intentRevision || current.manifest.runId !== runId)
      return false;
    const { manifest } = current;
    if (!isResultOf(manifest)) return false;
    if (unjudged === true) return true;
    const sql = Option.getOrUndefined(
      Option.orElse(yield* Effect.serviceOption(SqlClient.SqlClient), () => constructedSql),
    );
    return sql && (yield* readProjectJudgment(sql, manifest))?.confirmed ? true : LOOK_WAITS;
  });

  const getRunReport: EvidenceRpc["Service"]["getRunReport"] = Effect.fn(
    "EvidenceRpc.getRunReport",
  )(function* (input, session) {
    yield* requireRequestReadAccess(input.requestId, session, "read_request");
    const expectedRevOpt = yield* resolveExpectedIntentRevision(input.requestId);
    const evaluate = verdicts
      .evaluateRun({
        requestId: input.requestId,
        runId: input.runId,
        ...(Option.isSome(expectedRevOpt) ? { expectedIntentRevision: expectedRevOpt.value } : {}),
      })
      .pipe(Effect.mapError(mapVerdictError));
    const report = yield* evaluate;
    const visible = new Set<string>();
    const unavailable = new Set<string>();
    const hasArtifacts = report.verdicts.some((record) => record.artifactIds.length > 0);
    if (hasArtifacts) {
      const viewer = yield* requireViewer(session);
      yield* requireRequestReadAccess(input.requestId, session, "read_artifact");
      const list = yield* artifacts
        .listByRequest(input.requestId, viewer, { runId: input.runId })
        .pipe(Effect.mapError(mapArtifactError));
      for (const artifact of list) visible.add(artifact.artifactId);
      for (const record of report.verdicts) {
        if (record.verdict === "blocked") continue;
        for (const id of record.artifactIds) {
          if (!visible.has(id)) continue;
          const proof = yield* artifacts.readBytes(id, viewer).pipe(Effect.result);
          if (proof._tag === "Failure" || !(yield* isReadableProof(proof.success))) {
            visible.delete(id);
            unavailable.add(id);
            break;
          }
        }
      }
    }
    // A retry can supersede a verdict without changing the request revision while blobs load.
    const latest = hasArtifacts ? yield* evaluate : report;
    const current = yield* resolveExpectedIntentRevision(input.requestId);
    if (
      Option.getOrUndefined(current) !== Option.getOrUndefined(expectedRevOpt) ||
      !Equal.equals(latest, report)
    ) {
      return yield* new FactoryEvidenceError({
        reason: "invalid_state",
        message: `Request ${input.requestId} changed during proof verification.`,
      });
    }
    const accounting = { ...report.accounting };
    const blockingReasons = [...report.acceptance.blockingReasons];
    const records = report.verdicts.map((record) => {
      if (record.artifactIds.every((id) => visible.has(id))) return record;
      const redacted = {
        ...record,
        headRevision: undefined,
        buildId: undefined,
        artifactIds: [],
        expectedSummary: "",
        observedSummary: "",
      };
      if (record.verdict === "pass") {
        accounting.passed--;
      } else if (record.verdict === "exception") {
        accounting.excepted--;
      } else if (
        record.verdict === "fail" &&
        record.artifactIds.some((id) => unavailable.has(id))
      ) {
        accounting.failed--;
        const index = blockingReasons.indexOf(criterionFailureReason(record.criterionId));
        if (index >= 0) blockingReasons.splice(index, 1);
      } else {
        return redacted;
      }
      accounting.blocked++;
      blockingReasons.push(
        `Criterion ${record.criterionId} blocked (missing_artifact): verification proof is unavailable.`,
      );
      return {
        ...redacted,
        verdict: "blocked" as const,
        blockedCause: "missing_artifact" as const,
      };
    });
    // Preserve the historical counts, but a retry in this run needs its own verified job.
    if (report.acceptance.accepted && accounting.blocked === 0) {
      const matches = yield* matchesCurrentCandidate(report).pipe(
        Effect.mapError(
          (error) => new FactoryEvidenceError({ reason: "store", message: error.message }),
        ),
      );
      if (matches !== true)
        blockingReasons.push(
          matches ||
            "Only the latest verified build for the current request revision can be approved.",
        );
    }
    yield* requireRequestReadAccess(
      input.requestId,
      session,
      hasArtifacts ? "read_artifact" : "read_request",
    );
    return {
      criteria: [...report.criteria],
      verdicts: records,
      accounting,
      acceptance: {
        ...report.acceptance,
        accepted:
          report.acceptance.accepted && accounting.blocked === 0 && blockingReasons.length === 0,
        accounting,
        blockingReasons,
      },
    };
  });

  const resolveApproverAndProject = Effect.fn("EvidenceRpc.resolveApproverAndProject")(function* (
    requestId: FactoryRequestId,
    session: B2RpcSession,
  ) {
    const projectRoles = yield* resolveProjectRoles();
    if (Option.isSome(projectRoles)) {
      if (
        session.subject === MCP_CLIENT_SUBJECT ||
        !session.scopes.includes(AuthOrchestrationOperateScope)
      ) {
        return yield* new FactoryEvidenceError({
          reason: "owner_required",
          message:
            "Only an authorized project approver may manage a verification exception waiver.",
        });
      }
      const principalOpt = yield* projectRoles.value.resolveActor(session).pipe(
        Effect.mapError(
          (error) =>
            new FactoryEvidenceError({
              reason: "not_permitted",
              message: `Principal resolution failed: ${error.message}`,
            }),
        ),
      );
      if (Option.isNone(principalOpt)) {
        return yield* new FactoryEvidenceError({
          reason: "owner_required",
          message: "Authenticated session is not mapped to a registered project principal.",
        });
      }
      const actor = principalOpt.value.actorId;
      const allowed = yield* projectRoles.value.canAccessRequest(actor, requestId, "approve").pipe(
        Effect.mapError(
          (error) =>
            new FactoryEvidenceError({
              reason: "not_permitted",
              message: `Project approval access check failed: ${error.message}`,
            }),
        ),
      );
      if (!allowed) {
        return yield* new FactoryEvidenceError({
          reason: "not_permitted",
          message: `Actor ${actor} is not permitted to approve waivers for request ${requestId}.`,
        });
      }
      const boundProject = yield* projectRoles.value.getProjectForRequest(requestId).pipe(
        Effect.mapError(
          (error) =>
            new FactoryEvidenceError({
              reason: "invalid_state",
              message: `Failed to resolve project for request ${requestId}: ${error.message}`,
            }),
        ),
      );
      if (Option.isNone(boundProject)) {
        return yield* new FactoryEvidenceError({
          reason: "invalid_state",
          message: `Request ${requestId} is not bound to a real project.`,
        });
      }
      return {
        actor,
        expectedProjectId: boundProject.value as typeof TrimmedNonEmptyString.Type,
        projectRoles: Option.some(projectRoles.value),
      };
    }

    const actor = identity.actorOf(session);
    const owner = identity.projectOwner(requestId);
    if (actor === null || owner === null || actor !== owner) {
      return yield* new FactoryEvidenceError({
        reason: "owner_required",
        message: "Only the projectOwner may grant a verification exception waiver.",
      });
    }
    return {
      actor,
      expectedProjectId: null as typeof TrimmedNonEmptyString.Type | null,
      projectRoles: Option.none<ProjectRolePort["Service"]>(),
    };
  });

  const openWaiverDecision: EvidenceRpc["Service"]["openWaiverDecision"] = Effect.fn(
    "EvidenceRpc.openWaiverDecision",
  )(function* (input, session) {
    if (Option.isNone(decisions)) {
      return yield* new FactoryEvidenceError({
        reason: "invalid_state",
        message: "SteeringDecisions service is unavailable; cannot open waiver decision record.",
      });
    }

    const { actor, expectedProjectId, projectRoles } = yield* resolveApproverAndProject(
      input.requestId,
      session,
    );

    const { criteria, verdicts: results } = yield* getRunReport(input, session);
    const criterion = criteria.find((item) => item.criterionId === input.criterionId);
    if (criterion === undefined) {
      return yield* new FactoryEvidenceError({
        reason: "not_found",
        message: `Criterion ${input.criterionId} not found for request ${input.requestId}.`,
      });
    }

    const current = yield* resolveExpectedIntentRevision(input.requestId);
    if (Option.isSome(current) && current.value !== criterion.intentRevision) {
      return yield* new FactoryEvidenceError({
        reason: "invalid_state",
        message: "Refresh the request before opening a waiver for the current revision.",
      });
    }
    const resolvedProjectId =
      expectedProjectId ?? input.projectId ?? TrimmedNonEmptyString.make("project:default");
    if (resolvedProjectId === "factory") {
      return yield* new FactoryEvidenceError({
        reason: "invalid_state",
        message: 'Waiver decision cannot be bound to the placeholder projectId "factory".',
      });
    }

    if (input.verdictId === undefined) {
      return yield* new FactoryEvidenceError({
        reason: "invalid_state",
        message:
          "A waiver needs the failed or blocked check result it covers. Open it from that result.",
      });
    }
    const result = results.find((item) => item.criterionId === input.criterionId);
    if (result === undefined) {
      return yield* new FactoryEvidenceError({
        reason: "not_found",
        message: `Run ${input.runId} has no result for this check, so there is nothing to waive.`,
      });
    }
    if (result.verdictId !== input.verdictId || !result.valid) {
      return yield* new FactoryEvidenceError({
        reason: "invalid_state",
        message: "Refresh the request before opening a waiver for the current revision.",
      });
    }
    if (result.verdict !== "fail" && result.verdict !== "blocked") {
      return yield* new FactoryEvidenceError({
        reason: "invalid_state",
        message: "Only a failed or blocked check can be waived.",
      });
    }

    const decisionId = waiverDecisionId(input);
    const card: SteeringDecisionCard = {
      decisionId,
      requestId: input.requestId,
      projectId: resolvedProjectId,
      stepId: criterion.scopeStepIds[0],
      sourceThreadId: input.sourceThreadId ?? ThreadId.make(input.requestId),
      title: TrimmedNonEmptyString.make(
        `${input.title ?? "Exception waiver"} · ${criterion.title} (${criterion.criterionId}, run ${input.runId})`,
      ),
      owner: actor,
      permittedActions: ["approve", "reject"],
      ...(Option.isSome(projectRoles) ? { requiredRole: "gate_approver" as const } : {}),
      scopeStepIds: criterion.scopeStepIds,
      // The waived result names the build; the client's head and build are never trusted.
      binding: {
        intentRevision: criterion.intentRevision,
        headRevision: result.headRevision ? TrimmedNonEmptyString.make(result.headRevision) : null,
        build: result.buildId ? TrimmedNonEmptyString.make(result.buildId) : null,
      },
      supersedes: null,
    };
    const opened = yield* decisions.value.open(card).pipe(
      Effect.mapError(
        (error) =>
          new FactoryEvidenceError({
            reason: "invalid_state",
            message: `Failed to open waiver decision ${decisionId}: ${error.message}`,
          }),
      ),
    );
    return { decisionId, duplicate: opened.duplicate, card };
  });

  const grantException: EvidenceRpc["Service"]["grantException"] = Effect.fn(
    "EvidenceRpc.grantException",
  )(function* (input, session) {
    if (Option.isNone(decisions)) {
      return yield* new FactoryEvidenceError({
        reason: "invalid_state",
        message:
          "SteeringDecisions service is unavailable; exception waivers fail closed without a verified decision record.",
      });
    }

    const { actor, expectedProjectId, projectRoles } = yield* resolveApproverAndProject(
      input.requestId,
      session,
    );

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

    // S1-09: Deterministic commandId-derived waiver decision ID; require a pre-approved
    // decision record bound to a real project (never self-open & self-approve in one call).
    const decisionId = waiverDecisionId(input);
    const existingDecisionOpt = yield* decisions.value.get(decisionId).pipe(
      Effect.mapError(
        (error) =>
          new FactoryEvidenceError({
            reason: "invalid_state",
            message: `Failed to read waiver decision record ${decisionId}: ${error.message}`,
          }),
      ),
    );
    if (Option.isNone(existingDecisionOpt)) {
      return yield* new FactoryEvidenceError({
        reason: "invalid_state",
        message: `Exception waiver requires a pre-approved SteeringDecision record (${decisionId}); single-call self-approval is not permitted.`,
      });
    }
    const current = yield* resolveExpectedIntentRevision(input.requestId);
    const existingDecision = existingDecisionOpt.value;
    let deciderAllowed: boolean;
    if (Option.isSome(projectRoles)) {
      const decider = existingDecision.decide?.actor as SteeringAuthorId | undefined;
      const strongEnough =
        decider !== undefined &&
        expectedProjectId !== null &&
        (yield* hasGateRole(
          projectRoles.value,
          ProjectId.make(expectedProjectId),
          decider,
          "gate_approver",
        ).pipe(Effect.orElseSucceed(() => false)));
      if (existingDecision.action === "approve" && !strongEnough) {
        return yield* new FactoryEvidenceError({
          reason: "not_permitted",
          message:
            "This waiver was approved without gate approval rights, so it cannot be granted. Ask someone with gate approval rights to approve a new waiver.",
        });
      }
      deciderAllowed =
        existingDecision.decide !== null
          ? yield* projectRoles.value
              .canAccessRequest(
                existingDecision.decide.actor as SteeringAuthorId,
                input.requestId,
                "approve",
              )
              .pipe(
                Effect.mapError(
                  (error) =>
                    new FactoryEvidenceError({
                      reason: "not_permitted",
                      message: `Decision approver verification failed: ${error.message}`,
                    }),
                ),
              )
          : false;
    } else {
      deciderAllowed = existingDecision.card.owner === actor;
    }

    if (
      (Option.isSome(current) && current.value !== criterion.intentRevision) ||
      existingDecision.card.requestId !== input.requestId ||
      existingDecision.card.projectId === "factory" ||
      (expectedProjectId !== null && existingDecision.card.projectId !== expectedProjectId) ||
      existingDecision.action !== "approve" ||
      existingDecision.supersededBy !== null ||
      !deciderAllowed ||
      existingDecision.card.binding.intentRevision !== criterion.intentRevision ||
      existingDecision.decide === null ||
      existingDecision.decide.commandId === input.commandId
    ) {
      return yield* new FactoryEvidenceError({
        reason: "invalid_state",
        message: `Pre-approved waiver decision ${decisionId} is invalid, superseded, bound to a placeholder project, or shares the same commandId as grantException.`,
      });
    }

    return yield* verdicts
      .grantException({
        commandId: input.commandId,
        requestId: input.requestId,
        runId: input.runId,
        criterionId: input.criterionId,
        actor,
        decisionId,
        headRevision: existingDecision.card.binding.headRevision,
        buildId: existingDecision.card.binding.build,
        rationale: input.rationale,
        alternativesConsidered: input.alternativesConsidered,
      })
      .pipe(Effect.mapError(mapVerdictError));
  });

  return EvidenceRpc.of({
    listArtifacts,
    getArtifact,
    getRunReport,
    openWaiverDecision,
    grantException,
  });
});

export const layer = Layer.effect(EvidenceRpc, make);
