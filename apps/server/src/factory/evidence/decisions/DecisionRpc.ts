import { detachedReason } from "../../execution/RestoredCandidate.ts";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { type FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import {
  APPROVED_WITHOUT_NOTE,
  FactoryDecisionError,
  type FactoryDecisionsDecideInput,
  type FactoryDecisionsDecideResult,
  type FactoryDecisionsGetInput,
  type FactoryDecisionsGetResult,
  type FactoryDecisionsListForRequestInput,
  type FactoryDecisionsListForRequestResult,
  type DecisionRecordView,
} from "@t3tools/contracts/factoryDecisionsRpc";
import {
  CHAT_RELEASE_STEP_ID,
  chatReleaseDecisionId,
  isChatReleaseDecisionId,
  meetsGateRole,
  decisionGateRole,
  FactoryProjectRole,
} from "@t3tools/contracts/factoryRoles";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { BudgetEnforcementPort } from "../../org/budgets/BudgetEnforcementPort.ts";
import * as BudgetTracker from "../../org/budgets/BudgetTracker.ts";
import * as RunOutcomeLedger from "../../org/budgets/RunOutcomeLedger.ts";
import { reviewTarget, sendBack } from "./SendBack.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { readProjectJudgment } from "../../execution/ProjectJudgment.ts";
import * as Clock from "effect/Clock";
import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { checkCandidateProof, hasLostProof, LOST_PROOF_DETAIL } from "../checkCandidateProof.ts";
import { mobileCoverage } from "../mobileCoverage.ts";
import { ArtifactStorePort } from "../artifacts/ArtifactStorePort.ts";
import { VerdictPort } from "../verdicts/VerdictPort.ts";
import { shownChanges } from "../../verification/ShownChanges.ts";
import type { B2RpcSession } from "../../verification/VerificationGateways.ts";
import { DecisionReadPort, DecisionReadPortError } from "./DecisionReadPort.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { DurableApprovalResumeService } from "../../execution/DurableApprovalResumeService.ts";
import { ExecutionLedgerStore } from "../../execution/ExecutionLedgerStore.ts";
import { ApprovalWakeupBridge } from "../../execution/ExecutionRuntime.ts";
import { FactoryCoordinator } from "../../FactoryCoordinator.ts";
import {
  candidateVerifierSettings,
  SETTINGS_CHANGED_DETAIL,
} from "../../plugins/host/CandidateVerifierPresets.ts";
import type * as SteeringCoordinatorPort from "../../steering/SteeringCoordinatorPort.ts";
import * as SteeringDecisions from "../../steering/SteeringDecisions.ts";
import * as SteeringIdentity from "../../steering/SteeringIdentity.ts";
import {
  FeatureApprovalGate,
  readFeatureMembership,
  type FeatureApproval,
} from "../../features/FeatureScheduler.ts";
import { hasGateRole } from "../../roles/GatePolicy.ts";

/**
 * B2-11 WS RPC handler implementing `FACTORY_DECISION_WS_METHODS`:
 * - `factory.decisions.listForRequest`
 * - `factory.decisions.getDecision`
 * - `factory.decisions.decide` (stamps `actor` from `SteeringIdentity`, never trusts client)
 */
export class DecisionRpc extends Context.Service<
  DecisionRpc,
  {
    readonly listDecisionsForRequest: (
      input: FactoryDecisionsListForRequestInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryDecisionsListForRequestResult, FactoryDecisionError>;
    readonly getDecision: (
      input: FactoryDecisionsGetInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryDecisionsGetResult, FactoryDecisionError>;
    readonly decide: (
      input: FactoryDecisionsDecideInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryDecisionsDecideResult, FactoryDecisionError>;
  }
>()("t3/factory/evidence/decisions/DecisionRpc") {}

const mapSteeringDecisionError = (
  error:
    | SteeringDecisions.SteeringDecisionRefused
    | SteeringDecisions.SteeringDecisionStoreError
    | SteeringCoordinatorPort.SteeringCoordinatorError,
): DecisionReadPortError => {
  switch (error._tag) {
    case "SteeringDecisionRefused":
      return new DecisionReadPortError({
        decisionId: error.decisionId,
        reason: error.reason,
        message: error.message,
      });
    case "SteeringDecisionStoreError":
      return new DecisionReadPortError({
        decisionId: error.decisionId,
        reason: "store",
        message: error.message,
      });
    case "SteeringCoordinatorError":
      return new DecisionReadPortError({
        reason: "store",
        message: error.message,
      });
  }
};

const mapPortError = (error: DecisionReadPortError): FactoryDecisionError =>
  new FactoryDecisionError({
    ...(error.decisionId === undefined ? {} : { decisionId: error.decisionId }),
    reason: error.reason,
    message: error.message,
  });

const makeDecisionReadPort = Effect.gen(function* () {
  const decisions = yield* SteeringDecisions.SteeringDecisions;

  const listForRequest: DecisionReadPort["Service"]["listForRequest"] = Effect.fn(
    "DecisionReadPort.listForRequest",
  )(function* (requestId) {
    return yield* decisions
      .listForRequest(requestId)
      .pipe(Effect.mapError(mapSteeringDecisionError));
  });

  const getDecision: DecisionReadPort["Service"]["getDecision"] = Effect.fn(
    "DecisionReadPort.getDecision",
  )(function* (decisionId) {
    return yield* decisions
      .getDecisionView(decisionId)
      .pipe(Effect.mapError(mapSteeringDecisionError));
  });

  const decide: DecisionReadPort["Service"]["decide"] = Effect.fn("DecisionReadPort.decide")(
    function* (command) {
      const { duplicate } = yield* decisions
        .decide(command)
        .pipe(Effect.mapError(mapSteeringDecisionError));
      const view = yield* decisions
        .getDecisionView(command.decisionId)
        .pipe(Effect.mapError(mapSteeringDecisionError));
      if (Option.isNone(view)) {
        return yield* new DecisionReadPortError({
          decisionId: command.decisionId,
          reason: "not_found",
          message: `Decision ${command.decisionId} not found after settlement.`,
        });
      }
      return { duplicate, decision: view.value };
    },
  );

  const isCommittedReplay: NonNullable<DecisionReadPort["Service"]["isCommittedReplay"]> =
    Effect.fn("DecisionReadPort.isCommittedReplay")(function* (command) {
      return yield* decisions
        .isCommittedReplay(command)
        .pipe(Effect.mapError(mapSteeringDecisionError));
    });

  return DecisionReadPort.of({
    validateDecision: Effect.fn("DecisionReadPort.validateDecision")((command) =>
      decisions
        .validateDecision(command)
        .pipe(Effect.asVoid, Effect.mapError(mapSteeringDecisionError)),
    ),
    listForRequest,
    getDecision,
    decide,
    isCommittedReplay,
  });
});

/** Live Wave 0 `DecisionReadPort` layer backed by `SteeringDecisions`. */
export const decisionReadPortLayer = Layer.effect(DecisionReadPort, makeDecisionReadPort);

const isWaiver = (decisionId: string) =>
  decisionId.startsWith("waiver-v2:") || decisionId.startsWith("waiver-v3:");
const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const isProjectRole = Schema.is(FactoryProjectRole);

const featureRefusal = (approval: Extract<FeatureApproval, { readonly approvable: false }>) => {
  const ticket = approval.ticketId === null ? null : `Ticket ${approval.ticketId}`;
  switch (approval.reason) {
    case "superseded":
      return "This build is no longer the current run for its feature ticket, so it cannot be approved.";
    case "prerequisite_changed":
      return `${ticket ?? "A ticket"}, which this build depends on, changed after it was built. Approve the rebuilt version instead.`;
    case "prerequisite_unverified":
      return `${ticket ?? "A ticket"}, which this build depends on, is not verified, so this build cannot be approved yet.`;
    case "integration_changed":
      return ticket === null
        ? "This build is not the feature's current combined build, so it cannot be approved. Approve the current one."
        : `${ticket} changed after the feature's tickets were combined, so this build cannot be approved. Approve the new combined build.`;
    case "integration_unverified":
      return ticket === null
        ? "The feature's combined build has not passed its checks, so it cannot be approved yet."
        : `The feature's combined build failed its checks after ticket ${approval.ticketId}, so it cannot be approved yet.`;
  }
};

const makeRpc = Effect.gen(function* () {
  const port = yield* DecisionReadPort;
  const budget = yield* BudgetEnforcementPort;
  const sql = yield* SqlClient.SqlClient;
  const constructedCoordinator = yield* Effect.serviceOption(FactoryCoordinator);
  const identity = yield* SteeringIdentity.SteeringIdentity;
  const artifacts = yield* Effect.serviceOption(ArtifactStorePort);
  const verdicts = yield* Effect.serviceOption(VerdictPort);
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);
  const constructedExecutionLedger = yield* Effect.serviceOption(ExecutionLedgerStore);
  const constructedFeatures = yield* Effect.serviceOption(FeatureApprovalGate);
  const constructedResumeService = yield* Effect.serviceOption(DurableApprovalResumeService);
  const constructedWakeupBridge = yield* Effect.serviceOption(ApprovalWakeupBridge);

  const resolveProjectRoles = () =>
    Effect.serviceOption(ProjectRolePort).pipe(
      Effect.map((opt) => Option.orElse(opt, () => constructedProjectRoles)),
    );
  const resolveExecutionLedger = () =>
    Effect.serviceOption(ExecutionLedgerStore).pipe(
      Effect.map((opt) => Option.orElse(opt, () => constructedExecutionLedger)),
    );
  const resolveApprovalResume = Effect.fn("DecisionRpc.resolveApprovalResume")(function* () {
    const direct = yield* Effect.serviceOption(DurableApprovalResumeService);
    if (Option.isSome(direct)) return direct;
    if (Option.isSome(constructedResumeService)) return constructedResumeService;
    const bridgeOpt = yield* Effect.serviceOption(ApprovalWakeupBridge).pipe(
      Effect.map((opt) => Option.orElse(opt, () => constructedWakeupBridge)),
    );
    if (Option.isSome(bridgeOpt)) {
      const delegate = bridgeOpt.value.getDelegate();
      if (delegate !== null) return Option.some(delegate);
    }
    return Option.none();
  });

  const requireRequestRead = Effect.fn("DecisionRpc.requireRequestRead")(function* (
    requestId: FactoryRequestId,
    session: B2RpcSession,
  ) {
    if (!session.scopes.includes(AuthOrchestrationReadScope)) {
      return yield* new FactoryDecisionError({
        reason: "not_permitted",
        message: "Authenticated session lacks orchestration read scope.",
      });
    }
    const projectRoles = yield* resolveProjectRoles();
    if (Option.isNone(projectRoles)) return;
    const principalOpt = yield* projectRoles.value.resolveActor(session).pipe(
      Effect.mapError(
        (error) =>
          new FactoryDecisionError({
            reason: "not_permitted",
            message: `Project role resolution failed: ${error.message}`,
          }),
      ),
    );
    if (Option.isNone(principalOpt)) {
      return yield* new FactoryDecisionError({
        reason: "not_permitted",
        message: "Authenticated session has no registered project principal.",
      });
    }
    const allowed = yield* projectRoles.value
      .canAccessRequest(principalOpt.value.actorId, requestId, "read_request")
      .pipe(
        Effect.mapError(
          (error) =>
            new FactoryDecisionError({
              reason: "not_permitted",
              message: `Project access check failed: ${error.message}`,
            }),
        ),
      );
    if (!allowed) {
      return yield* new FactoryDecisionError({
        reason: "not_permitted",
        message: `Principal ${principalOpt.value.actorId} is not permitted to read decisions for request ${requestId}.`,
      });
    }
  });

  // Tells clients whether to ask for a note. `decide` checks the whole proof again.
  const passedEveryCheck = Effect.fn("DecisionRpc.passedEveryCheck")(function* (
    card: DecisionRecordView,
  ) {
    if (
      Option.isNone(verdicts) ||
      card.state !== "open" ||
      !card.permittedActions.includes("approve") ||
      isWaiver(card.decisionId) ||
      !card.build ||
      !card.headRevision
    )
      return false;
    const [candidate] = yield* sql<{ run_id: string }>`
      SELECT m.run_id FROM factory_candidate_manifests m
      JOIN factory_candidate_jobs j ON j.candidate_id = m.candidate_id
      WHERE m.request_id = ${card.requestId} AND m.project_id = ${card.project}
        AND m.head_sha = ${card.headRevision} AND m.build_id = ${card.build}
        AND j.status IN ('verified','project_checks_passed') AND j.intent_revision = ${card.intentRevision}
      ORDER BY m.created_at_ms DESC LIMIT 1`;
    if (!candidate) return false;
    const { acceptance } = yield* verdicts.value.evaluateRun({
      requestId: card.requestId,
      runId: FactoryRunId.make(candidate.run_id),
      expectedIntentRevision: card.intentRevision,
      expectedHeadRevision: card.headRevision,
      expectedBuildId: card.build,
      disallowExceptions: true,
    });
    return acceptance.accepted;
  });

  const listDecisionsForRequest: DecisionRpc["Service"]["listDecisionsForRequest"] = Effect.fn(
    "DecisionRpc.listDecisionsForRequest",
  )(function* (input, session) {
    yield* requireRequestRead(input.requestId, session);
    const decisions = yield* port
      .listForRequest(input.requestId)
      .pipe(Effect.mapError(mapPortError));
    yield* requireRequestRead(input.requestId, session);
    return {
      decisions: yield* Effect.forEach(decisions, (card) =>
        Effect.all([
          reviewTarget(sql, card, budget).pipe(Effect.orElseSucceed(() => undefined)),
          passedEveryCheck(card).pipe(Effect.orElseSucceed(() => false)),
        ]).pipe(
          Effect.map(([target, approvalNoteOptional]) => ({
            ...card,
            ...(target ? { sendBack: target.view } : {}),
            ...(approvalNoteOptional ? { approvalNoteOptional } : {}),
          })),
        ),
      ),
    };
  });

  const getDecision: DecisionRpc["Service"]["getDecision"] = Effect.fn("DecisionRpc.getDecision")(
    function* (input, session) {
      if (!session.scopes.includes(AuthOrchestrationReadScope)) {
        return yield* new FactoryDecisionError({
          decisionId: input.decisionId,
          reason: "not_permitted",
          message: "Authenticated session lacks orchestration read scope.",
        });
      }
      const found = yield* port.getDecision(input.decisionId).pipe(Effect.mapError(mapPortError));
      if (Option.isSome(found)) {
        yield* requireRequestRead(found.value.requestId, session);
      }
      return { decision: Option.getOrNull(found) };
    },
  );

  const requireReleaseProof = Effect.fn("DecisionRpc.requireReleaseProof")(function* (
    input: FactoryDecisionsDecideInput,
    viewerActorId: SteeringAuthorId,
  ) {
    const card = Option.getOrUndefined(
      yield* port.getDecision(input.decisionId).pipe(Effect.mapError(mapPortError)),
    );
    if (!card) return;
    if (card.sentBackNote) {
      const roles = Option.getOrUndefined(yield* resolveProjectRoles());
      const members = roles
        ? yield* roles
            .listProjectMembers(ProjectId.make(card.project))
            .pipe(Effect.orElseSucceed(() => []))
        : [];
      const name = members.find((member) => member.actorId === card.decidedBy)?.displayName?.trim();
      const who = name && name !== card.decidedBy ? name : "Another reviewer";
      return yield* new FactoryDecisionError({
        reason: "stale_binding",
        decisionId: input.decisionId,
        message: `${who} requested changes. A new version will be ready for review after it passes its checks.`,
      });
    }
    // Approving a card that binds a build approves that build, whatever the gate is called.
    const namedRelease = isChatReleaseDecisionId(card.decisionId);
    if (!namedRelease && card.build === null) {
      if (!card.decisionId.startsWith("gate:")) return;
      // The run's gate check holds a gate's approval to the latest build, so one opened before
      // that build would only fail the run when it resumes.
      const ledger = Option.getOrUndefined(yield* resolveExecutionLedger());
      if (!ledger)
        return yield* new FactoryDecisionError({
          decisionId: input.decisionId,
          reason: "stale_binding",
          message:
            "The build record is unavailable, so this approval cannot be checked against the current build. Try again.",
        });
      const unreadable = (error: { readonly message: string }) =>
        new FactoryDecisionError({
          decisionId: input.decisionId,
          reason: "store",
          message: error.message,
        });
      const corr = Option.getOrUndefined(
        yield* ledger.getCorrelationByRequest(card.requestId).pipe(Effect.mapError(unreadable)),
      );
      if (
        !corr ||
        Option.isNone(
          yield* ledger
            .getLatestCandidateManifest(corr.correlationId)
            .pipe(Effect.mapError(unreadable)),
        )
      )
        return;
      return yield* new FactoryDecisionError({
        decisionId: input.decisionId,
        reason: "stale_binding",
        message:
          "This approval was opened before the current build, so it cannot approve it. Ask for a new review of the current build.",
      });
    }
    const pmOrigin = String(card.sourceThreadId) === String(card.requestId);
    const stale = () =>
      new FactoryDecisionError({
        decisionId: input.decisionId,
        reason: "stale_binding",
        message: "Only the latest verified build for the current request revision can be approved.",
      });
    const storeError = (error: { readonly message: string }) =>
      new FactoryDecisionError({
        decisionId: input.decisionId,
        reason: "store",
        message: error.message,
      });
    // Only the PM release gate can carry a person’s judgment of unchecked criteria.
    const ledger = Option.getOrUndefined(yield* resolveExecutionLedger());
    if (!ledger) return yield* stale();
    const corr = Option.getOrUndefined(
      yield* ledger.getCorrelationByRequest(card.requestId).pipe(Effect.mapError(storeError)),
    );
    if (
      !corr ||
      corr.projectId !== card.project ||
      corr.intentRevision !== card.intentRevision ||
      (namedRelease &&
        (card.stepId !== CHAT_RELEASE_STEP_ID ||
          !corr.interpretedRunId ||
          card.decisionId !== chatReleaseDecisionId(corr.interpretedRunId) ||
          ((pmOrigin || corr.pmThreadId !== null) &&
            (!pmOrigin || corr.pmThreadId !== card.sourceThreadId))))
    )
      return yield* stale();
    const candidate = Option.getOrUndefined(
      yield* ledger
        .getLatestCandidateManifest(corr.correlationId)
        .pipe(Effect.mapError(storeError)),
    );
    if (
      !candidate ||
      candidate.status !== "committed" ||
      candidate.projectId !== corr.projectId ||
      candidate.requestId !== card.requestId ||
      (corr.interpretedRunId !== null && candidate.runId !== corr.interpretedRunId) ||
      candidate.headSha !== card.headRevision ||
      candidate.buildId !== card.build
    )
      return yield* stale();
    const job = yield* ledger
      .getCandidateVerification(candidate.candidateId)
      .pipe(Effect.mapError(storeError));
    if (job?.status !== "verified" && job?.status !== "project_checks_passed")
      return yield* new FactoryDecisionError({
        decisionId: input.decisionId,
        reason: "stale_binding",
        message:
          job?.detail === detachedReason
            ? detachedReason
            : "This build has not been verified, so it cannot be approved. Verify it first.",
      });
    if (job.intentRevision !== card.intentRevision)
      return yield* new FactoryDecisionError({
        decisionId: input.decisionId,
        reason: "stale_binding",
        message:
          "This build was verified for an earlier version of the request, so it cannot be approved. Verify it again.",
      });
    const features = Option.orElse(
      yield* Effect.serviceOption(FeatureApprovalGate),
      () => constructedFeatures,
    );
    if (Option.isNone(features)) {
      // Without the gate neither a child's prerequisites nor a feature's combined build can be checked.
      const membership = yield* readFeatureMembership(card.requestId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(storeError),
      );
      if (String(card.requestId).startsWith("freq:") || membership !== "none")
        return yield* new FactoryDecisionError({
          decisionId: input.decisionId,
          reason: "stale_binding",
          message:
            "This build is part of a feature whose checks are not available here, so it cannot be approved yet.",
        });
    } else {
      const approval = yield* features.value
        .approvalBlocker({
          requestId: card.requestId,
          runId: candidate.runId,
          headSha: candidate.headSha,
        })
        .pipe(Effect.mapError(storeError));
      if (approval.inFeature && !approval.approvable)
        return yield* new FactoryDecisionError({
          decisionId: input.decisionId,
          reason: "stale_binding",
          message: featureRefusal(approval),
        });
    }
    const coordinator = Option.getOrUndefined(
      Option.orElse(yield* Effect.serviceOption(FactoryCoordinator), () => constructedCoordinator),
    );
    if (!coordinator) return yield* stale();
    if (
      (yield* coordinator
        .currentIntentRevision(card.requestId)
        .pipe(Effect.mapError(storeError))) !== card.intentRevision
    )
      return yield* new FactoryDecisionError({
        decisionId: input.decisionId,
        reason: "stale_binding",
        message:
          "The request changed after this build was made, so it cannot be approved. Review the current request.",
      });
    let judged: { candidateId: string; ids: string[]; replaces?: true } | undefined;
    if (job.status === "project_checks_passed") {
      const judgment = yield* readProjectJudgment(sql, candidate);
      // Another gate of the workflow may need the same look first. Only the release records it.
      const lookGate = judgment?.look && !namedRelease;
      const confirmation = input.projectJudgment;
      const ids = judgment?.criteria.map((c) => c.id) ?? [];
      const selected = new Set(confirmation?.criterionIds);
      if (
        (!lookGate && (!namedRelease || !pmOrigin)) ||
        Option.isNone(yield* resolveProjectRoles()) ||
        !judgment?.passed ||
        !ids.length ||
        (!(lookGate && judgment.confirmed) &&
          (!confirmation ||
            confirmation.candidateId !== candidate.candidateId ||
            selected.size !== ids.length ||
            confirmation.criterionIds.length !== ids.length ||
            !ids.every((id) => selected.has(id))))
      )
        return yield* new FactoryDecisionError({
          decisionId: input.decisionId,
          reason: "stale_binding",
          message: judgment?.look
            ? "A person has to look at this build first. Open it in the web app, tick what you see and approve again. If there is nothing to tick, refresh the page or update the app."
            : "Review this build and confirm each unchecked criterion individually.",
        });
      if (!lookGate) judged = { candidateId: candidate.candidateId, ids };
      if (!judgment.look) return { judged, passedEveryCheck: false };
    }
    if (Option.isNone(artifacts) || Option.isNone(verdicts)) return yield* stale();
    const { required } = yield* mobileCoverage(
      sql,
      candidate.projectId,
      candidate.changedPaths,
      candidate,
    ).pipe(Effect.mapError(storeError));
    const proof = yield* checkCandidateProof(
      candidate,
      {
        expectedIntentRevision: card.intentRevision,
        viewerActorId,
        ...(required.length > 0
          ? { previewPlatforms: required.map((requirement) => requirement.platform) }
          : {}),
      },
      verdicts.value,
      artifacts.value,
    ).pipe(Effect.mapError(storeError));
    if (hasLostProof(proof.blockingReasons))
      return yield* new FactoryDecisionError({
        decisionId: input.decisionId,
        reason: "stale_binding",
        message: LOST_PROOF_DETAIL,
      });
    const unchecked = required.find(
      (requirement) => requirement.unavailable || !proof.platforms.includes(requirement.platform),
    );
    // The platform refusal below says what is missing in plain words.
    if (
      proof.blockingReasons.some(
        (reason) => unchecked === undefined || reason !== "candidate_report_mismatch",
      )
    )
      return yield* stale();
    const settings = yield* candidateVerifierSettings(
      sql,
      candidate.projectId,
      candidate.candidateId,
      proof.platforms,
    ).pipe(Effect.mapError(storeError));
    if (settings.changed)
      return yield* new FactoryDecisionError({
        decisionId: input.decisionId,
        reason: "stale_binding",
        message: SETTINGS_CHANGED_DETAIL,
      });
    if (unchecked)
      return yield* new FactoryDecisionError({
        decisionId: input.decisionId,
        reason: "stale_binding",
        message: unchecked.detail,
      });
    // A check that passed before the build too says nothing about it, so a person has to look.
    const unproven =
      job.status === "verified"
        ? (yield* shownChanges(sql, [candidate.candidateId]).pipe(Effect.mapError(storeError))).get(
            candidate.candidateId,
          )?.unproven
        : undefined;
    if (unproven) {
      const ids = unproven.checks.map((check) => check.criterionId);
      const confirmation = input.projectJudgment;
      if (
        confirmation?.candidateId !== candidate.candidateId ||
        !ids.every((id) => confirmation.criterionIds.includes(id))
      )
        return yield* new FactoryDecisionError({
          decisionId: input.decisionId,
          reason: "stale_binding",
          message: unproven.checks.some((check) => check.alreadyTrue)
            ? "The check passed, but this was already true before the build. Open the build in the web app, tick what you see and approve again. If there is nothing to tick, refresh the page or update the app."
            : "The check passed. Factory is still checking whether this was already true before the build. Wait a few minutes and approve again, or open the build in the web app and tick what you see.",
        });
      judged = { candidateId: candidate.candidateId, ids, replaces: true };
    }
    return { judged, passedEveryCheck: proof.waivedCriteriaCount === 0 };
  });

  const decide: DecisionRpc["Service"]["decide"] = Effect.fn("DecisionRpc.decide")(
    function* (input, session) {
      const projectRoles = yield* resolveProjectRoles();
      let actor: SteeringAuthorId | null;
      if (Option.isSome(projectRoles)) {
        if (
          session.subject === MCP_CLIENT_SUBJECT ||
          !session.scopes.includes(AuthOrchestrationOperateScope)
        ) {
          return yield* new FactoryDecisionError({
            decisionId: input.decisionId,
            reason: "not_permitted",
            message: "Authenticated session has no permitted decision actor.",
          });
        }
        const principalOpt = yield* projectRoles.value.resolveActor(session).pipe(
          Effect.mapError(
            (error) =>
              new FactoryDecisionError({
                decisionId: input.decisionId,
                reason: "not_permitted",
                message: `Principal resolution failed: ${error.message}`,
              }),
          ),
        );
        if (Option.isNone(principalOpt)) {
          return yield* new FactoryDecisionError({
            decisionId: input.decisionId,
            reason: "not_permitted",
            message: "Authenticated session is not mapped to a registered project principal.",
          });
        }
        actor = principalOpt.value.actorId;
        const found = yield* port.getDecision(input.decisionId).pipe(Effect.mapError(mapPortError));
        if (Option.isSome(found)) {
          const allowed = yield* projectRoles.value
            .canAccessRequest(actor, found.value.requestId, "approve")
            .pipe(
              Effect.mapError(
                (error) =>
                  new FactoryDecisionError({
                    decisionId: input.decisionId,
                    reason: "not_permitted",
                    message: `Project approval access check failed: ${error.message}`,
                  }),
              ),
            );
          // A PM may approve the specification. The governed starter reserves
          // release for a project owner, even before interpreter wakeup.
          const ownerGate =
            isChatReleaseDecisionId(input.decisionId) &&
            String(found.value.sourceThreadId) === String(found.value.requestId);
          if (
            ownerGate &&
            !principalOpt.value.globalOperator &&
            !principalOpt.value.rolesByProject[ProjectId.make(found.value.project)]?.includes(
              "owner",
            )
          ) {
            return yield* new FactoryDecisionError({
              decisionId: input.decisionId,
              reason: "not_permitted",
              message: "A project owner must decide this release.",
            });
          }
          if (!allowed) {
            return yield* new FactoryDecisionError({
              decisionId: input.decisionId,
              reason: "not_permitted",
              message: `Principal ${actor} is not permitted to decide gates for request ${found.value.requestId}.`,
            });
          }
          const waiver = isWaiver(input.decisionId);
          // The PM who asked for a waiver may withdraw it; that is recorded as their own rejection.
          const withdrawal = waiver && input.action === "reject" && found.value.owner === actor;
          // The card's role is checked before anything about its build is read, so a refusal never
          // tells an under-strength member whether the build is current or verified.
          const projectId = Option.getOrElse(
            yield* projectRoles.value
              .getProjectForRequest(found.value.requestId)
              .pipe(Effect.orElseSucceed(() => Option.none<ProjectId>())),
            () => ProjectId.make(found.value.project),
          );
          const requiredRole =
            decisionGateRole(found.value) ??
            (input.decisionId.startsWith("gate:")
              ? yield* SteeringDecisions.pinnedGateRole(sql, projectId, input.decisionId).pipe(
                  Effect.orElseSucceed(() => undefined),
                )
              : undefined);
          if (requiredRole !== undefined && !withdrawal && !principalOpt.value.globalOperator) {
            const strongEnough =
              isProjectRole(requiredRole) &&
              (yield* hasGateRole(projectRoles.value, projectId, actor, requiredRole).pipe(
                Effect.orElseSucceed(() => false),
              ));
            if (!strongEnough)
              return yield* new FactoryDecisionError({
                decisionId: input.decisionId,
                reason: "not_permitted",
                message:
                  requiredRole === "owner"
                    ? "A project owner must decide this."
                    : requiredRole === "gate_approver"
                      ? "Deciding this needs gate approval rights in this project. Ask a gate approver or the project owner."
                      : `Deciding this needs the ${requiredRole.replace("_", " ")} role or a stronger one in this project.`,
              });
          }
          // A waiver is decided only with the strength a build's gate requires, whoever opened it,
          // except its opener's withdrawal. Cards opened before they carried requiredRole are held here.
          if (
            waiver &&
            !withdrawal &&
            !principalOpt.value.globalOperator &&
            !meetsGateRole(principalOpt.value.rolesByProject[projectId] ?? [], "gate_approver")
          ) {
            return yield* new FactoryDecisionError({
              decisionId: input.decisionId,
              reason: "not_permitted",
              message:
                input.action === "approve"
                  ? "Approving a waiver needs gate approval rights in this project. Ask a gate approver or the project owner."
                  : "Only the person who asked for this waiver, a gate approver or the project owner can reject it.",
            });
          }
        }
      } else {
        actor = identity.actorOf(session);
        if (actor === null) {
          return yield* new FactoryDecisionError({
            decisionId: input.decisionId,
            reason: "not_permitted",
            message: "Authenticated session has no permitted decision actor.",
          });
        }
      }
      const withoutNote = input.action === "approve" && !input.rationale.trim();
      const command = {
        commandId: input.commandId,
        decisionId: input.decisionId,
        actor,
        action: input.action === "send_back" ? ("reject" as const) : input.action,
        seenBinding: input.seenBinding,
        ...(input.projectJudgment ? { projectJudgment: input.projectJudgment } : {}),
        rationale: withoutNote ? APPROVED_WITHOUT_NOTE : input.rationale,
        alternativesConsidered: input.alternativesConsidered,
      };
      const noteRequired = () =>
        new FactoryDecisionError({
          decisionId: input.decisionId,
          reason: "rationale_required",
          message:
            "Write a short note first. Only a build that passed every check can be approved without one.",
        });
      if (input.action === "send_back") {
        if (!port.validateDecision || !input.decisionId.startsWith("gate:"))
          return yield* new FactoryDecisionError({
            reason: "not_permitted",
            message: "Only a current build review can request a fix.",
          });
        const read = port.getDecision(input.decisionId).pipe(
          Effect.mapError(mapPortError),
          Effect.flatMap(
            Effect.fromOption(
              () =>
                new FactoryDecisionError({
                  reason: "not_found",
                  message: "This review is no longer available.",
                }),
            ),
          ),
        );
        return yield* sendBack(
          sql,
          budget,
          input,
          actor,
          read,
          port.validateDecision(command).pipe(Effect.mapError(mapPortError)),
        );
      }
      const settle = port.decide(command).pipe(Effect.mapError(mapPortError));
      // The caller may still decide here, and exactly this command (its actor included) already
      // settled: the reply it never received is the stored one, whatever the build has done since.
      if (
        port.isCommittedReplay &&
        (yield* port.isCommittedReplay(command).pipe(Effect.mapError(mapPortError)))
      )
        return yield* settle;

      const workflowGate = input.decisionId.startsWith("gate:");
      // Waiver approval authorizes grantException for a check, never a workflow resume.
      if (isWaiver(input.decisionId) || (!workflowGate && input.action !== "approve"))
        return yield* withoutNote ? noteRequired() : settle;

      // Rejection also needs to wake the waiting interpreter. Drain only after both writes commit.
      const ledger = Option.getOrUndefined(yield* resolveExecutionLedger());
      const { result, projectId } = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const release =
              input.action === "approve" ? yield* requireReleaseProof(input, actor) : undefined;
            if (withoutNote && !release?.passedEveryCheck) return yield* noteRequired();
            const judgment = release?.judged;
            const result = yield* settle;
            if (result.duplicate) return { result, projectId: null };
            if (judgment)
              // Every approval of a build whose change is unproven has its own ticks. The newest counts.
              yield* sql`INSERT ${judgment.replaces ? sql`OR REPLACE` : sql``} INTO factory_project_judgments(decision_id,candidate_id,actor,at_ms,criteria)
              VALUES(${input.decisionId},${judgment.candidateId},${actor},${yield* Clock.currentTimeMillis},${encodeIds(judgment.ids)})`;
            const correlation =
              ledger &&
              Option.getOrUndefined(
                yield* ledger.getCorrelationByRequest(result.decision.requestId),
              );
            if (!ledger || !correlation?.interpretedRunId) return { result, projectId: null };
            if (workflowGate) {
              const [pending] = yield* sql`
                SELECT 1 FROM factory_interpreter_runs
                WHERE run_id = ${correlation.interpretedRunId}
                  AND project_id = ${correlation.projectId}
                  AND status = 'waiting_approval'
                  AND pending_decision_id = ${input.decisionId}
                  AND 'step:' || current_node_id = ${result.decision.stepId}
              `;
              if (
                !pending ||
                [
                  "cancelled",
                  "failed",
                  "budget_exceeded",
                  "timed_out",
                  "merged",
                  "superseded",
                ].includes(correlation.status) ||
                correlation.projectId !== result.decision.project ||
                correlation.intentRevision !== result.decision.intentRevision
              ) {
                return yield* new FactoryDecisionError({
                  decisionId: input.decisionId,
                  reason: "stale_binding",
                  message:
                    "This decision no longer matches the request or its approval policy. Refresh and review the latest revision.",
                });
              }
            }
            yield* ledger.enqueueApprovalWakeup({
              decisionId: result.decision.decisionId,
              correlationId: correlation.correlationId,
              interpretedRunId: correlation.interpretedRunId,
              gateId: result.decision.decisionId,
              intentRevision: result.decision.intentRevision,
            });
            return { result, projectId: correlation.projectId };
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "FactoryDecisionError"
              ? error
              : new FactoryDecisionError({
                  decisionId: input.decisionId,
                  reason: "store",
                  message: error.message,
                }),
          ),
        );

      if (projectId !== null) {
        const resume = yield* resolveApprovalResume();
        if (Option.isSome(resume)) {
          yield* Effect.forkDetach(
            resume.value
              .processPendingWakeups({
                projectId,
                claimerId: `decision-rpc:${result.decision.decisionId}`,
                limit: 10,
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("DecisionRpc.decide approval wakeup drain failed", {
                    decisionId: result.decision.decisionId,
                    cause,
                  }),
                ),
              ),
          );
        }
      }

      return result;
    },
  );

  return DecisionRpc.of({
    listDecisionsForRequest,
    getDecision,
    decide,
  });
});

export const layer = Layer.effect(DecisionRpc, makeRpc).pipe(
  Layer.provide(BudgetTracker.layer.pipe(Layer.provide(RunOutcomeLedger.layer))),
);
