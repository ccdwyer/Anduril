import * as C from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as S from "effect/Schema";
import * as Parser from "effect/SchemaParser";
import { RpcClient, RpcGroup, type Rpc } from "effect/rpc";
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
  C.FactoryWorkItem,
  S.Struct({
    ...C.FactoryWorkItem.fields,
    trigger: S.String,
    severity: S.String,
    kind: S.optionalKey(S.String),
  }),
  ({ kind: _kind, ...rest }) =>
    unavailable({ ...rest, trigger: "first_seen" as const, severity: "info" as const }),
);

const op = C.FactoryWorkItemOperation.fields;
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
const run = S.Literals([...C.FactoryExecutionInterpretedStatus.literals, "pending", "timed_out"]);
const execution = S.Literals([
  ...run.literals,
  "admitted",
  "superseded",
  "remote_unknown_parked",
  "pr_opened",
  "pr_changes_requested",
  "pr_ci_failed",
  "pr_pending_review",
  "pr_pending_checks",
  "pr_conflict",
  "pr_closed",
  "pr_blocked",
  "merged",
]);
const verification = S.Literals([...C.FactoryVerifyHeadStatus.literals, "project_checks_passed"]);
const operation = fallback<C.FactoryWorkItemOperation, typeof operationIdentity.Type>(
  S.Struct({
    ...op,
    intake: S.NullOr(
      S.Literals([
        "brief_changed",
        "settled",
        "quarantined",
        "retry_pending",
        "pending",
        "claimed",
        "dispatched",
        "failed",
      ]),
    ),
    run: S.NullOr(run),
    execution: S.NullOr(execution),
    verification: S.NullOr(verification),
    rollback: S.NullOr(
      S.Literals([...C.FactoryExecutionRevertStatus.literals, "remote_unknown_parked"]),
    ),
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
  C.VerdictRecord,
  S.Struct({
    ...C.VerdictRecord.fields,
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
  C.FactoryEvidenceGetRunReportResult,
  S.Struct({
    ...C.FactoryEvidenceGetRunReportResult.fields,
    criteria: rows,
    verdicts: S.Array(verdict),
  }),
  (value) => {
    const criteria = known(C.CriterionSpec, value.criteria);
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
  C.ProjectPrincipal,
  S.Struct({
    ...C.ProjectPrincipal.fields,
    rolesByProject: S.Record(C.ProjectId, rows),
  }),
  (value) =>
    unavailable({
      ...value,
      rolesByProject: Object.fromEntries(
        Object.entries(value.rolesByProject).map(([id, roles]) => [
          id,
          known(C.FactoryProjectRole, roles),
        ]),
      ),
    }),
);

const correlation = fallback(
  S.Struct({
    ...C.FactoryExecutionGetCorrelationResult.fields,
    correlation: S.Struct({ ...C.FactoryExecutionCorrelationView.fields, status: execution }),
  }) as S.Decoder<C.FactoryExecutionGetCorrelationResult>,
  S.Struct({
    correlation: S.Struct({
      ...C.FactoryExecutionCorrelationView.fields,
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

const candidateFields = C.FactoryExecutionGetCandidateManifestResult.fields;
const candidate = fallback(
  S.Struct({
    ...candidateFields,
    manifest: S.Struct({
      ...C.FactoryExecutionCandidateManifestView.fields,
      status: S.Literal("committed"),
    }),
    verification: S.optional(
      S.Struct({ ...candidateFields.verification.schema.members[0].fields, status: verification }),
    ),
  }) as S.Decoder<C.FactoryExecutionGetCandidateManifestResult>,
  S.Struct({
    manifest: S.Struct({
      ...C.FactoryExecutionCandidateManifestView.fields,
      sensitiveClearedBy: S.Unknown,
    }),
    projectChecks: S.optional(rows),
    secondReviews: S.optional(rows),
    projectJudgment: S.optional(S.Struct({ ...C.ProjectJudgment.fields, commands: rows })),
    verification: S.optional(S.Struct({ detail: S.NullOr(S.String) })),
  }),
  (value) =>
    unavailable(
      {
        manifest: { ...value.manifest, sensitiveClearedBy: null },
        projectChecks: known(C.ProjectCheck, value.projectChecks ?? []),
        secondReviews: known(candidateFields.secondReviews.schema.value, value.secondReviews ?? []),
        ...(value.projectJudgment && {
          projectJudgment: {
            ...value.projectJudgment,
            commands: known(
              C.ProjectJudgment.fields.commands.value,
              value.projectJudgment.commands,
            ),
          },
        }),
      },
      value.verification?.detail,
    ),
);

const session = fallback(
  C.FactoryIdeationSessionView,
  S.Struct({
    ...C.FactoryIdeationSessionView.fields,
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
      yoloSensitive: known(C.FactoryYoloClearedEntryView, value.yoloSensitive),
      frozenCriteria: null,
      questions: known(C.FactoryIdeationQuestionView, value.questions),
      versions: known(C.FactoryIdeationVersionView, value.versions),
      engineerNotes: known(C.FactoryIdeationEngineerNoteView, value.engineerNotes),
      annotations: known(C.FactoryScreenshotAnnotationView, value.annotations),
    }),
);
const brief = S.Struct({ session });
const delivery = fallback(
  C.FactoryMobileDeliveryStatus,
  S.Struct({ state: S.String, reason: S.String }),
  ({ reason }) => unavailable({ state: "not_installed_yet" as const, reason }, reason),
);

type ClientRpc = RpcGroup.Rpcs<typeof WsRpcClientGroup>;
type Reply = {
  [Tag in ClientRpc["_tag"]]: [Tag, S.Decoder<Rpc.Success<Extract<ClientRpc, { _tag: Tag }>>>];
}[ClientRpc["_tag"]];
const replies = new Map<string, S.Top>([
  [
    C.FACTORY_INTAKE_WS_METHODS.listWorkItems,
    S.Struct({
      ...C.FactoryIntakeListWorkItemsResult.fields,
      workItems: S.Array(item),
      operations: S.optional(S.Array(operation)),
    }),
  ],
  [
    C.FACTORY_INTAKE_WS_METHODS.submitManualPush,
    S.Struct({ workItem: item, deduplicated: S.Boolean }),
  ],
  [C.FACTORY_ROLES_WS_METHODS.whoami, S.Struct({ principal })],
  [
    C.FACTORY_ROLES_WS_METHODS.listProjectMembers,
    fallback(C.FactoryRolesListProjectMembersResult, S.Struct({ members: rows }), (value) =>
      unavailable({ members: known(C.ProjectMemberEntry, value.members) }),
    ),
  ],
  [
    C.FACTORY_DECISION_WS_METHODS.listForRequest,
    fallback(C.FactoryDecisionsListForRequestResult, S.Struct({ decisions: rows }), (value) =>
      unavailable({ decisions: known(C.DecisionRecordView, value.decisions) }),
    ),
  ],
  [
    C.FACTORY_DECISION_WS_METHODS.getDecision,
    fallback(C.FactoryDecisionsGetResult, S.Struct({ decision: S.ObjectKeyword }), () =>
      unavailable({ decision: null }),
    ),
  ],
  [C.FACTORY_EXECUTION_WS_METHODS.getCorrelation, correlation],
  [C.FACTORY_EXECUTION_WS_METHODS.getCandidateManifest, candidate],
  [C.FACTORY_EVIDENCE_WS_METHODS.getRunReport, report],
  [
    C.FACTORY_EVIDENCE_WS_METHODS.listArtifacts,
    fallback(
      C.FactoryEvidenceListArtifactsResult,
      S.Struct({ ...C.FactoryEvidenceListArtifactsResult.fields, artifacts: rows }),
      (value) =>
        unavailable({ ...value, artifacts: known(C.VerificationArtifact, value.artifacts) }),
    ),
  ],
  [
    C.FACTORY_PREVIEW_WS_METHODS.listByRequest,
    fallback(C.FactoryPreviewListByRequestResult, S.Struct({ cards: rows }), (value) =>
      unavailable({ cards: known(C.PreviewCard, value.cards) }),
    ),
  ],
  [C.FACTORY_IDEATION_WS_METHODS.getSession, brief],
  [C.FACTORY_IDEATION_WS_METHODS.submitAnswers, brief],
  [C.FACTORY_IDEATION_WS_METHODS.acceptVersion, brief],
  [C.FACTORY_MOBILE_DELIVERY_WS_METHODS.recordReceipt, delivery],
  [C.FACTORY_MOBILE_DELIVERY_WS_METHODS.status, delivery],
] satisfies Reply[]);

const decide = C.FACTORY_DECISION_WS_METHODS.decide;
const decideRpc = WsRpcClientGroup.requests.get(decide) as Extract<
  ClientRpc,
  { _tag: typeof decide }
>;
const acknowledgement = S.Struct({
  duplicate: S.Boolean,
  decision: fallback<C.DecisionRecordView | null, object>(
    S.NullOr(C.DecisionRecordView),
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
          () => new C.FactoryDecisionError({ reason: "card_conflict", message: "Update required" }),
        ),
      )) as WsRpcProtocolClient[typeof decide];
    return { ...client, [decide]: checked };
  }),
);
