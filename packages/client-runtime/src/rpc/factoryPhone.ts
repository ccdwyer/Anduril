import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  DecisionRecordView,
  FACTORY_DECISION_WS_METHODS,
  FactoryDecisionError,
  FactoryDecisionsGetResult,
  FactoryDecisionsListForRequestResult,
} from "@t3tools/contracts/factoryDecisionsRpc";
import {
  CriterionSpec,
  FACTORY_EVIDENCE_WS_METHODS,
  FactoryEvidenceGetRunReportResult,
  FactoryEvidenceListArtifactsResult,
  VerdictRecord,
  VerificationArtifact,
} from "@t3tools/contracts/factoryEvidence";
import {
  FACTORY_EXECUTION_WS_METHODS,
  FactoryExecutionCandidateManifestView,
  FactoryExecutionCorrelationView,
  FactoryExecutionGetCandidateManifestResult,
  FactoryExecutionGetCorrelationResult,
  FactoryKnownCandidateVerificationStatus,
  FactoryKnownExecutionStatus,
  FactoryKnownManifestStatus,
  ProjectCheck,
  ProjectJudgment,
} from "@t3tools/contracts/factoryExecution";
import {
  FACTORY_IDEATION_WS_METHODS,
  FactoryIdeationEngineerNoteView,
  FactoryIdeationQuestionView,
  FactoryIdeationSessionView,
  FactoryIdeationVersionView,
  FactoryScreenshotAnnotationView,
  FactoryYoloClearedEntryView,
} from "@t3tools/contracts/factoryIdeation";
import {
  FACTORY_INTAKE_WS_METHODS,
  FactoryIntakeListWorkItemsResult,
  FactoryKnownBoardStates,
  FactoryWorkItem,
  FactoryWorkItemOperation,
} from "@t3tools/contracts/factoryIntake";
import {
  FACTORY_MOBILE_DELIVERY_WS_METHODS,
  FactoryMobileDeliveryStatus,
} from "@t3tools/contracts/factoryMobileDelivery";
import {
  FACTORY_PREVIEW_WS_METHODS,
  FactoryPreviewListByRequestResult,
  PreviewCard,
} from "@t3tools/contracts/factoryPreview";
import {
  FACTORY_ROLES_WS_METHODS,
  FactoryProjectRole,
  FactoryRolesListProjectMembersResult,
  ProjectMemberEntry,
  ProjectPrincipal,
} from "@t3tools/contracts/factoryRoles";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as S from "effect/Schema";
import * as Parser from "effect/SchemaParser";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcGroup from "effect/rpc/RpcGroup";
import type * as Rpc from "effect/rpc/Rpc";
import type { WsRpcProtocolClient } from "./protocol.ts";
import { WsRpcClientGroup } from "./clientGroup.ts";

function unavailable<A extends object>(value: A, detail?: string | null) {
  return { ...value, factoryUpdateRequired: detail || "" };
}

// Only successful replies use these projections. The declaration consumes the JSON itself,
// so a future literal cannot fail RPC's outer Exit decoder before we see the other rows.
function fallback<A, B>(strict: S.Decoder<A>, projection: S.Decoder<B>, recover: (value: B) => A) {
  const decode = Parser.decodeUnknownEffect(strict);
  const read = Parser.decodeUnknownEffect(projection);
  // Exit decodes JSON and then validates the decoded value. A second strict decode would
  // strip the warning. Only trust objects produced by this projection, never a wire flag.
  const recovered = new WeakMap<object, A>();
  return S.declareConstructor<A>()(
    [],
    () => (wire, _ast, options) => {
      const previous = wire && typeof wire === "object" ? recovered.get(wire) : undefined;
      if (previous !== undefined) return Effect.succeed(previous);
      return decode(wire, options).pipe(
        Effect.catch(() =>
          Effect.map(read(wire, options), (value) => {
            const result = recover(value);
            if (result && typeof result === "object") recovered.set(result, result);
            return result;
          }),
        ),
      );
    },
    { toCodecJson: () => undefined },
  );
}

function known<A>(schema: S.Decoder<A>, values: readonly unknown[]) {
  const decode = S.decodeUnknownOption(schema);
  return values.flatMap((value) => Option.toArray(decode(value)));
}
const rows = S.Array(S.Unknown);
const item = fallback(
  FactoryWorkItem,
  S.Struct({
    ...FactoryWorkItem.fields,
    trigger: S.String,
    severity: S.String,
    kind: S.optionalKey(S.String),
  }),
  ({ kind: _kind, ...rest }) =>
    unavailable({ ...rest, trigger: "first_seen" as const, severity: "info" as const }),
);

const op = FactoryWorkItemOperation.fields;
const operationIdentity = S.Struct({
  workItemId: op.workItemId,
  projectId: op.projectId,
  requestId: op.requestId,
  updatedAtMs: op.updatedAtMs,
  runError: op.runError,
  startError: op.startError,
});
// These state columns are open strings on the wire. Check them before a known sibling
// (such as a completed run) can win the display or approval rules.
const operation = fallback<FactoryWorkItemOperation, typeof operationIdentity.Type>(
  S.Struct({
    ...op,
    ...FactoryKnownBoardStates.fields,
  }),
  operationIdentity,
  (value) =>
    unavailable(
      {
        ...value,
        chatId: null,
        workflow: null,
        runId: null,
        currentNode: null,
        intake: null,
        attempts: 0,
        run: null,
        execution: null,
        verification: null,
        pendingApprovals: 0,
        approver: null,
        requester: null,
        head: null,
        prNumber: null,
        rollback: null,
        spendUsd: null,
        capUsd: null,
        budgetHold: null,
        needsYou: null,
      },
      value.runError ?? value.startError,
    ),
);

const verdict = fallback(
  VerdictRecord,
  S.Struct({
    ...VerdictRecord.fields,
    verdict: S.String,
    blockedCause: S.NullOr(S.String),
  }),
  (value) =>
    unavailable(
      { ...value, verdict: "blocked" as const, blockedCause: null, valid: false },
      value.observedSummary,
    ),
);

const report = fallback(
  FactoryEvidenceGetRunReportResult,
  S.Struct({
    ...FactoryEvidenceGetRunReportResult.fields,
    criteria: rows,
    verdicts: S.Array(verdict),
  }),
  (value) => {
    const criteria = known(CriterionSpec, value.criteria);
    const ids = new Set(criteria.map((c) => c.criterionId));
    const verdicts = value.verdicts.filter((v) => ids.has(v.criterionId));
    const accounting = {
      ...value.accounting,
      passed: verdicts.filter((v) => v.verdict === "pass").length,
      blocked: Math.max(
        1,
        value.accounting.blocked,
        verdicts.filter((v) => v.verdict === "blocked").length,
      ),
    };
    return unavailable({
      criteria,
      verdicts,
      accounting,
      acceptance: { ...value.acceptance, accepted: false, accounting },
    });
  },
);

const principal = fallback(
  ProjectPrincipal,
  S.Struct({
    ...ProjectPrincipal.fields,
    rolesByProject: S.Record(ProjectId, rows),
  }),
  (value) =>
    unavailable({
      ...value,
      rolesByProject: Object.fromEntries(
        Object.entries(value.rolesByProject).map(([id, roles]) => [
          id,
          known(FactoryProjectRole, roles),
        ]),
      ),
    }),
);

const correlation = fallback(
  S.Struct({
    ...FactoryExecutionGetCorrelationResult.fields,
    correlation: S.Struct({
      ...FactoryExecutionCorrelationView.fields,
      status: FactoryKnownExecutionStatus,
    }),
  }) as S.Decoder<FactoryExecutionGetCorrelationResult>,
  S.Struct({
    correlation: S.Struct({
      ...FactoryExecutionCorrelationView.fields,
      githubObservation: S.optionalKey(S.Unknown),
      pendingDelivery: S.optionalKey(S.Unknown),
      repairReason: S.optionalKey(S.Unknown),
      mergeMethod: S.Unknown,
    }),
  }),
  ({
    correlation: {
      githubObservation: _observation,
      pendingDelivery: _delivery,
      repairReason: _repair,
      ...rest
    },
  }) => ({
    correlation: unavailable({ ...rest, mergeMethod: null, status: "unknown" }),
  }),
);

const candidateFields = FactoryExecutionGetCandidateManifestResult.fields;
const candidate = fallback(
  S.Struct({
    ...candidateFields,
    manifest: S.Struct({
      ...FactoryExecutionCandidateManifestView.fields,
      status: FactoryKnownManifestStatus,
    }),
    verification: S.optional(
      S.Struct({
        ...candidateFields.verification.schema.members[0].fields,
        status: FactoryKnownCandidateVerificationStatus,
      }),
    ),
  }) as S.Decoder<FactoryExecutionGetCandidateManifestResult>,
  S.Struct({
    manifest: S.Struct({
      ...FactoryExecutionCandidateManifestView.fields,
      sensitiveClearedBy: S.Unknown,
    }),
    projectChecks: S.optional(rows),
    secondReviews: S.optional(rows),
    projectJudgment: S.optional(S.Struct({ ...ProjectJudgment.fields, commands: rows })),
    verification: S.optional(S.Struct({ detail: S.NullOr(S.String) })),
  }),
  (value) =>
    unavailable(
      {
        manifest: { ...value.manifest, sensitiveClearedBy: null },
        projectChecks: known(ProjectCheck, value.projectChecks ?? []),
        secondReviews: known(candidateFields.secondReviews.schema.value, value.secondReviews ?? []),
        ...(value.projectJudgment && {
          projectJudgment: {
            ...value.projectJudgment,
            commands: known(ProjectJudgment.fields.commands.value, value.projectJudgment.commands),
          },
        }),
      },
      value.verification?.detail,
    ),
);

const session = fallback(
  FactoryIdeationSessionView,
  S.Struct({
    ...FactoryIdeationSessionView.fields,
    stage: S.String,
    yoloSensitive: rows,
    frozenCriteria: S.NullOr(rows),
    questions: rows,
    versions: rows,
    engineerNotes: rows,
    annotations: rows,
  }),
  (value) =>
    unavailable({
      ...value,
      stage: "discuss" as const,
      yoloSensitive: known(FactoryYoloClearedEntryView, value.yoloSensitive),
      frozenCriteria: null,
      questions: known(FactoryIdeationQuestionView, value.questions),
      versions: known(FactoryIdeationVersionView, value.versions),
      engineerNotes: known(FactoryIdeationEngineerNoteView, value.engineerNotes),
      annotations: known(FactoryScreenshotAnnotationView, value.annotations),
    }),
);
const brief = S.Struct({ session });
const delivery = fallback(
  FactoryMobileDeliveryStatus,
  S.Struct({ state: S.String, reason: S.String }),
  ({ reason }) => unavailable({ state: "not_installed_yet" as const, reason }, reason),
);

const workItemsPage = S.Struct({
  ...FactoryIntakeListWorkItemsResult.fields,
  workItems: S.Array(item),
  operations: S.optional(S.Array(operation)),
});

type ClientRpc = RpcGroup.Rpcs<typeof WsRpcClientGroup>;
type Reply = {
  [Tag in ClientRpc["_tag"]]: [Tag, S.Decoder<Rpc.Success<Extract<ClientRpc, { _tag: Tag }>>>];
}[ClientRpc["_tag"]];
const replies = new Map<string, S.Top>([
  [
    FACTORY_INTAKE_WS_METHODS.listWorkItems,
    fallback(
      workItemsPage,
      S.Struct({ ...workItemsPage.fields, queueUnavailable: S.String }),
      ({ queueUnavailable: _, ...page }) => unavailable(page),
    ),
  ],
  [
    FACTORY_INTAKE_WS_METHODS.submitManualPush,
    S.Struct({ workItem: item, deduplicated: S.Boolean }),
  ],
  [FACTORY_ROLES_WS_METHODS.whoami, S.Struct({ principal })],
  [
    FACTORY_ROLES_WS_METHODS.listProjectMembers,
    fallback(FactoryRolesListProjectMembersResult, S.Struct({ members: rows }), (value) =>
      unavailable({ members: known(ProjectMemberEntry, value.members) }),
    ),
  ],
  [
    FACTORY_DECISION_WS_METHODS.listForRequest,
    fallback(FactoryDecisionsListForRequestResult, S.Struct({ decisions: rows }), (value) =>
      unavailable({ decisions: known(DecisionRecordView, value.decisions) }),
    ),
  ],
  [
    FACTORY_DECISION_WS_METHODS.getDecision,
    fallback(FactoryDecisionsGetResult, S.Struct({ decision: S.ObjectKeyword }), () =>
      unavailable({ decision: null }),
    ),
  ],
  [FACTORY_EXECUTION_WS_METHODS.getCorrelation, correlation],
  [FACTORY_EXECUTION_WS_METHODS.getCandidateManifest, candidate],
  [FACTORY_EVIDENCE_WS_METHODS.getRunReport, report],
  [
    FACTORY_EVIDENCE_WS_METHODS.listArtifacts,
    fallback(
      FactoryEvidenceListArtifactsResult,
      S.Struct({ ...FactoryEvidenceListArtifactsResult.fields, artifacts: rows }),
      (value) => unavailable({ ...value, artifacts: known(VerificationArtifact, value.artifacts) }),
    ),
  ],
  [
    FACTORY_PREVIEW_WS_METHODS.listByRequest,
    fallback(FactoryPreviewListByRequestResult, S.Struct({ cards: rows }), (value) =>
      unavailable({ cards: known(PreviewCard, value.cards) }),
    ),
  ],
  [FACTORY_IDEATION_WS_METHODS.getSession, brief],
  [FACTORY_IDEATION_WS_METHODS.submitAnswers, brief],
  [FACTORY_IDEATION_WS_METHODS.acceptVersion, brief],
  [FACTORY_MOBILE_DELIVERY_WS_METHODS.recordReceipt, delivery],
  [FACTORY_MOBILE_DELIVERY_WS_METHODS.status, delivery],
] satisfies Reply[]);

const decide = FACTORY_DECISION_WS_METHODS.decide;
const decideRpc = WsRpcClientGroup.requests.get(decide) as Extract<
  ClientRpc,
  { _tag: typeof decide }
>;
const acknowledgement = S.Struct({
  duplicate: S.Boolean,
  decision: fallback<DecisionRecordView | null, object>(
    S.NullOr(DecisionRecordView),
    S.ObjectKeyword,
    () => null,
  ),
});

export const phoneGroup = RpcGroup.make(
  ...Array.from(WsRpcClientGroup.requests.values(), (rpc) => {
    const schema = replies.get(rpc._tag);
    return schema ? (rpc.setSuccess(schema) as typeof rpc) : rpc;
  }),
)
  .omit(decide)
  .add(decideRpc.setSuccess(acknowledgement));

// A command might have succeeded. Both phones reconcile a failed acknowledgement by
// reading its command id, without guessing a decision or sending a new command.
export const makePhoneClient = RpcClient.make(phoneGroup).pipe(
  Effect.map((client) => {
    const send = client[decide];
    const checked = ((...args: Parameters<typeof send>) =>
      send(...args).pipe(
        Effect.filterOrFail(
          (value) => !value || value.decision !== null,
          () => new FactoryDecisionError({ reason: "card_conflict", message: "Update required" }),
        ),
      )) as WsRpcProtocolClient[typeof decide];
    return { ...client, [decide]: checked };
  }),
);
