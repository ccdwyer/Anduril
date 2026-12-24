import { approvalProject, hasGateRole } from "../roles/GatePolicy.ts";
import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { DecisionRecordView } from "@t3tools/contracts/factoryDecisionsRpc";
import type { ScopedDecisionItem } from "@t3tools/contracts/factoryMemory";
import { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import {
  SteeringDecide,
  SteeringDecisionCard,
  SteeringDecisionId,
  type SteeringDecisionBinding,
} from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { DecisionRetrievalPort } from "../memory/DecisionRetrievalPort.ts";
import { ExecutionLedgerStore } from "../execution/ExecutionLedgerStore.ts";
import { makeRevisionsLeaveSteps } from "./revisionScope.ts";
import * as SteeringCoordinatorPort from "./SteeringCoordinatorPort.ts";
import { makeAppendSteeringEvent } from "./steeringEvents.ts";

export class SteeringDecisionRefused extends Schema.TaggedError<SteeringDecisionRefused>()(
  "SteeringDecisionRefused",
  {
    decisionId: SteeringDecisionId,
    reason: Schema.Literals([
      "not_found",
      "card_conflict",
      "command_id_reused",
      "not_open",
      "not_permitted",
      "action_not_permitted",
      "rationale_required",
      "stale_binding",
    ]),
  },
) {
  override get message(): string {
    if (this.reason === "not_permitted")
      return "You cannot decide this card. Ask a project approver with the required role to review it.";
    if (this.reason === "stale_binding")
      return "This decision no longer matches the request or its approval policy. Refresh and review the latest revision.";
    if (this.reason === "rationale_required") return "Explain your decision before submitting it.";
    if (this.reason === "not_open")
      return "This decision has closed. Refresh to see the outcome or its replacement.";
    return `Decision ${this.decisionId} was refused (${this.reason}).`;
  }
}

export class SteeringDecisionStoreError extends Schema.TaggedError<SteeringDecisionStoreError>()(
  "SteeringDecisionStoreError",
  { decisionId: SteeringDecisionId, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Steering decision store failed for ${this.decisionId}.`;
  }
}

type DecisionError =
  | SteeringDecisionRefused
  | SteeringDecisionStoreError
  | SteeringCoordinatorPort.SteeringCoordinatorError;

/** A card and, once decided, its plan 3.7 record. */
export interface SteeringDecisionRecord {
  readonly card: SteeringDecisionCard;
  readonly state: "open" | "closed";
  readonly action: "approve" | "reject" | "superseded" | null;
  readonly decide: SteeringDecide | null;
  readonly supersededBy: SteeringDecisionId | null;
}

/**
 * The owner routes the card. Settlement checks the actor against current project access
 * and the gate policy, with direct ownership for single-principal environments.
 */
export class SteeringDecisions extends Context.Service<
  SteeringDecisions,
  {
    readonly open: (
      card: SteeringDecisionCard,
    ) => Effect.Effect<{ readonly duplicate: boolean }, DecisionError>;
    readonly validateDecision: (
      command: SteeringDecide,
    ) => Effect.Effect<SteeringDecisionCard, DecisionError>;
    readonly decide: (
      command: SteeringDecide,
    ) => Effect.Effect<{ readonly duplicate: boolean }, DecisionError>;
    /** Whether exactly this command, actor included, has already settled its decision. */
    readonly isCommittedReplay: (command: SteeringDecide) => Effect.Effect<boolean, DecisionError>;
    readonly get: (
      decisionId: SteeringDecisionId,
    ) => Effect.Effect<Option.Option<SteeringDecisionRecord>, DecisionError>;
    /** B2-11: chronological list of reason-bearing decision records for a request. */
    readonly listForRequest: (
      requestId: FactoryRequestId,
    ) => Effect.Effect<ReadonlyArray<DecisionRecordView>, DecisionError>;
    /** B2-11: read one decision record in its PM-facing view with live `approvalValid`. */
    readonly getDecisionView: (
      decisionId: SteeringDecisionId,
    ) => Effect.Effect<Option.Option<DecisionRecordView>, DecisionError>;
    /**
     * True only for an approval that is not superseded, whose head revision and build match, and
     * whose intent revision is current or changed since only by steps outside its scope.
     */
    readonly approvalValid: (input: {
      readonly decisionId: SteeringDecisionId;
      readonly headRevision: string | null;
      readonly build: string | null;
    }) => Effect.Effect<boolean, DecisionError>;
  }
>()("t3/factory/steering/SteeringDecisions") {}

const cardJson = Schema.fromJsonString(SteeringDecisionCard);
const encodeCardJson = Schema.encodeSync(cardJson);
const decodeCardJson = Schema.decodeSync(cardJson);
const decideJson = Schema.fromJsonString(SteeringDecide);
const isGateRole = Schema.is(FactoryProjectRole);

/** Cards opened before requiredRole was persisted keep the role pinned in the run waiting on them. */
export const pinnedGateRole = Effect.fn("SteeringDecisions.pinnedGateRole")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  decisionId: string,
) {
  const pins = yield* sql<{ role: string }>`
    SELECT json_extract(n.value,'$.approvalGate.requiredRole') AS role
    FROM factory_interpreter_runs r, json_each(r.definition_snapshot_json,'$.nodes') n
    WHERE r.project_id=${projectId} AND r.pending_decision_id=${decisionId}
    AND r.status='waiting_approval' AND r.current_node_id=json_extract(n.value,'$.nodeId')
    AND json_extract(n.value,'$.kind')='approval_gate'
    AND 'gate:'||r.run_id||':'||r.current_node_id||':'||json_extract(n.value,'$.approvalGate.gateId')=${decisionId}`;
  const role = pins.length === 1 ? pins[0]?.role : undefined;
  return isGateRole(role) ? role : undefined;
});
const encodeDecideJson = Schema.encodeSync(decideJson);
const decodeDecideJson = Schema.decodeOption(decideJson);
const decodeSendBack = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      action: Schema.Literal("send_back"),
      actor: SteeringDecide.fields.actor,
      commandId: SteeringDecide.fields.commandId,
      decisionId: SteeringDecisionId,
      rationale: Schema.String.check(Schema.isMaxLength(1000)),
    }),
  ),
);
const readReceipt = (json: string | null) =>
  json === null ? null : Option.getOrNull(decodeDecideJson(json));

interface DecisionRow {
  readonly decision_id: string;
  readonly card_json: string;
  readonly state: "open" | "closed";
  readonly opened_at: string;
  readonly action: "approve" | "reject" | "superseded" | null;
  readonly decide_json: string | null;
  readonly decided_at: string | null;
  readonly superseded_by: string | null;
}

const sameBinding = (a: SteeringDecisionBinding, b: SteeringDecisionBinding) =>
  a.intentRevision === b.intentRevision && a.headRevision === b.headRevision && a.build === b.build;

export const matchesDecisionReceipt = (
  card: SteeringDecisionCard,
  action: DecisionRow["action"],
  decide: SteeringDecide | null,
) =>
  decide !== null &&
  decide.decisionId === card.decisionId &&
  decide.action === action &&
  card.permittedActions.includes(decide.action) &&
  sameBinding(decide.seenBinding, card.binding);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const appendEvent = yield* makeAppendSteeringEvent;
  const constructedDecisionRetrieval = yield* Effect.serviceOption(DecisionRetrievalPort);
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);
  const constructedLedger = yield* Effect.serviceOption(ExecutionLedgerStore);

  const resolveProjectRoles = () =>
    Effect.serviceOption(ProjectRolePort).pipe(
      Effect.map((opt) => Option.orElse(opt, () => constructedProjectRoles)),
    );

  const indexDecisionInMemoryAfterCommit = Effect.fn(
    "SteeringDecisions.indexDecisionInMemoryAfterCommit",
  )(function* (item: ScopedDecisionItem) {
    const retrievalOpt = Option.orElse(
      yield* Effect.serviceOption(DecisionRetrievalPort),
      () => constructedDecisionRetrieval,
    );
    if (Option.isNone(retrievalOpt)) return;
    yield* sql.afterCommit(
      retrievalOpt.value.indexDecision(item).pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logWarning("factory.steering.decision-memory-index-failed", {
            decisionId: item.decisionId,
            projectId: item.projectId,
            cause,
          }),
        ),
      ),
    );
  });

  const storeError = (decisionId: SteeringDecisionId) => (cause: SqlError.SqlError) =>
    new SteeringDecisionStoreError({ decisionId, cause });
  const refuse = (decisionId: SteeringDecisionId, reason: SteeringDecisionRefused["reason"]) =>
    new SteeringDecisionRefused({ decisionId, reason });

  const readRow = (decisionId: string) => sql<DecisionRow>`
    SELECT decision_id, card_json, state, opened_at, action, decide_json, decided_at, superseded_by
    FROM factory_steering_decisions WHERE decision_id = ${decisionId}
  `;

  const epochMillis = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));

  const revisionsLeaveSteps = yield* makeRevisionsLeaveSteps;
  const bindingCurrent = (card: SteeringDecisionCard) =>
    revisionsLeaveSteps({
      requestId: card.requestId,
      from: card.binding.intentRevision,
      stepIds: card.scopeStepIds,
    });

  const open: SteeringDecisions["Service"]["open"] = Effect.fn("SteeringDecisions.open")(
    function* (card) {
      const json = encodeCardJson(card);
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const [existing] = yield* readRow(card.decisionId);
            if (existing !== undefined) {
              // A restart can replay a gate created before role pinning. The old card
              // remains authoritative and settlement resolves its immutable run snapshot.
              const prior = decodeCardJson(existing.card_json);
              const legacy =
                prior.requiredRole === undefined &&
                card.requiredRole !== undefined &&
                card.decisionId.startsWith("gate:") &&
                encodeCardJson({ ...prior, requiredRole: card.requiredRole }) === json;
              if (existing.card_json !== json && !legacy) {
                return yield* refuse(card.decisionId, "card_conflict");
              }
              return { duplicate: true };
            }
            const now = DateTime.formatIso(yield* DateTime.now);
            yield* sql`
              INSERT INTO factory_steering_decisions (
                decision_id, request_id, card_json, state, opened_at
              ) VALUES (${card.decisionId}, ${card.requestId}, ${json}, 'open', ${now})
            `;
            const event = { requestId: card.requestId, stepId: card.stepId, attemptId: null };
            if (card.supersedes !== null) {
              const [older] = yield* readRow(card.supersedes);
              if (!older || older.superseded_by !== null || card.supersedes === card.decisionId)
                return yield* refuse(card.decisionId, "card_conflict");
              const olderCard = decodeCardJson(older.card_json);
              if (
                olderCard.requestId !== card.requestId ||
                olderCard.projectId !== card.projectId ||
                olderCard.binding.intentRevision > card.binding.intentRevision
              )
                return yield* refuse(card.decisionId, "card_conflict");

              yield* sql`
                  UPDATE factory_steering_decisions
                  SET superseded_by = ${card.decisionId},
                      state = 'closed',
                      action = CASE WHEN state = 'open' THEN 'superseded' ELSE action END
                  WHERE decision_id = ${card.supersedes}
                `;

              if (older.state === "open") {
                yield* appendEvent({
                  requestId: olderCard.requestId,
                  stepId: olderCard.stepId,
                  attemptId: null,
                  payload: {
                    type: "decision.closed",
                    decisionId: card.supersedes,
                    action: "superseded",
                    commandId: null,
                  },
                });
              }
              const olderDecide = readReceipt(older.decide_json);
              if (olderDecide && matchesDecisionReceipt(olderCard, older.action, olderDecide)) {
                const olderRationale =
                  olderDecide.rationale.trim().length > 0
                    ? olderDecide.rationale.trim()
                    : olderCard.title.trim();
                const olderDecidedAtMs =
                  older.decided_at !== null
                    ? Math.max(0, epochMillis(older.decided_at))
                    : Math.max(0, epochMillis(now));
                yield* indexDecisionInMemoryAfterCommit({
                  decisionId: olderCard.decisionId,
                  projectId: ProjectId.make(olderCard.projectId),
                  ownerId: olderCard.owner,
                  rationale: TrimmedNonEmptyString.make(olderRationale),
                  alternativesConsidered: [...olderDecide.alternativesConsidered],
                  scopeKeys: [...new Set([olderCard.stepId, ...olderCard.scopeStepIds])],
                  sourceThreadId: olderCard.sourceThreadId,
                  intentRevision: olderCard.binding.intentRevision,
                  protectionLevel: "project_standard",
                  state: "superseded",
                  supersededBy: card.decisionId,
                  conflictGroupKey: null,
                  decidedAtMs: NonNegativeInt.make(olderDecidedAtMs),
                });
              }
            }
            yield* appendEvent({
              ...event,
              payload: {
                type: "decision.opened",
                decisionId: card.decisionId,
                owner: card.owner,
                permittedActions: card.permittedActions,
              },
            });
            return { duplicate: false };
          }),
        )
        .pipe(Effect.catchTags({ SqlError: storeError(card.decisionId) }));
    },
  );

  const isCommittedReplay: SteeringDecisions["Service"]["isCommittedReplay"] = Effect.fn(
    "SteeringDecisions.isCommittedReplay",
  )(function* (command) {
    const [used] = yield* sql<{ readonly decide_json: string | null }>`
      SELECT decide_json FROM factory_steering_decisions WHERE command_id = ${command.commandId}
    `.pipe(Effect.catchTags({ SqlError: storeError(command.decisionId) }));
    return used !== undefined && used.decide_json === encodeDecideJson(command);
  });

  const validateDecision = Effect.fn("SteeringDecisions.validateDecision")(
    function* (command: SteeringDecide) {
      const refuseThis = (reason: SteeringDecisionRefused["reason"]) =>
        refuse(command.decisionId, reason);
      const [row] = yield* readRow(command.decisionId);
      if (row === undefined) return yield* refuseThis("not_found");
      const card = decodeCardJson(row.card_json);
      if (row.state !== "open") return yield* refuseThis("not_open");
      const projectRoles = yield* resolveProjectRoles();
      if (Option.isSome(projectRoles)) {
        const roles = projectRoles.value;
        const projectId = yield* approvalProject(roles, card, command.actor).pipe(
          Effect.mapError(() => refuseThis("not_permitted")),
        );
        if (projectId === null) return yield* refuseThis("not_permitted");
        let required = card.requiredRole;
        if (!required && card.decisionId.startsWith("gate:")) {
          const pinned = yield* pinnedGateRole(sql, projectId, card.decisionId);
          if (pinned === undefined) return yield* refuseThis("stale_binding");
          required = pinned;
        }
        if (!required && card.owner.startsWith("role:")) {
          const role = card.owner.slice(5);
          if (!isGateRole(role)) return yield* refuseThis("not_permitted");
          required = role;
        }
        // The PM who asked for a waiver may withdraw it.
        const withdrawal =
          (card.decisionId.startsWith("waiver-v2:") || card.decisionId.startsWith("waiver-v3:")) &&
          command.action === "reject" &&
          command.actor === card.owner;
        if (
          required &&
          !withdrawal &&
          !(yield* hasGateRole(roles, projectId, command.actor, required).pipe(
            Effect.orElseSucceed(() => false),
          ))
        )
          return yield* refuseThis("not_permitted");
      } else if (command.actor !== card.owner || card.owner.startsWith("role:")) {
        return yield* refuseThis("not_permitted");
      }
      if (!card.permittedActions.includes(command.action)) {
        return yield* refuseThis("action_not_permitted");
      }
      if (!command.rationale.trim()) return yield* refuseThis("rationale_required");
      if (!sameBinding(command.seenBinding, card.binding) || !(yield* bindingCurrent(card))) {
        return yield* refuseThis("stale_binding");
      }
      return card;
    },
    (effect, command) =>
      effect.pipe(Effect.catchTags({ SqlError: storeError(command.decisionId) })),
  );

  const decide: SteeringDecisions["Service"]["decide"] = Effect.fn("SteeringDecisions.decide")(
    function* (command) {
      const json = encodeDecideJson(command);
      const refuseThis = (reason: SteeringDecisionRefused["reason"]) =>
        refuse(command.decisionId, reason);
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const [used] = yield* sql<{ readonly decide_json: string | null }>`
              SELECT decide_json FROM factory_steering_decisions
              WHERE command_id = ${command.commandId}
            `;
            if (used !== undefined) {
              if (used.decide_json !== json) return yield* refuseThis("command_id_reused");
              return { duplicate: true };
            }
            const card = yield* validateDecision(command);
            const now = DateTime.formatIso(yield* DateTime.now);
            yield* sql`
              UPDATE factory_steering_decisions
              SET state = 'closed', action = ${command.action}, command_id = ${command.commandId},
                  decide_json = ${json}, decided_at = ${now}
              WHERE decision_id = ${command.decisionId}
            `;
            yield* appendEvent({
              requestId: card.requestId,
              stepId: card.stepId,
              attemptId: null,
              payload: {
                type: "decision.closed",
                decisionId: command.decisionId,
                action: command.action,
                commandId: command.commandId,
              },
            });
            // S4-06: Index committed steering decision into Milestone F scoped decision memory.
            const rationaleText = command.rationale.trim();
            yield* indexDecisionInMemoryAfterCommit({
              decisionId: card.decisionId,
              projectId: ProjectId.make(card.projectId),
              ownerId: card.owner.startsWith("role:") ? command.actor : card.owner,
              rationale: TrimmedNonEmptyString.make(rationaleText),
              alternativesConsidered: [...command.alternativesConsidered],
              scopeKeys: [...new Set([card.stepId, ...card.scopeStepIds])],
              sourceThreadId: card.sourceThreadId,
              intentRevision: card.binding.intentRevision,
              protectionLevel: "project_standard",
              state: "current",
              supersededBy: null,
              conflictGroupKey: null,
              decidedAtMs: NonNegativeInt.make(Math.max(0, epochMillis(now))),
            });
            return { duplicate: false };
          }),
        )
        .pipe(Effect.catchTags({ SqlError: storeError(command.decisionId) }));
    },
  );

  const get: SteeringDecisions["Service"]["get"] = Effect.fn("SteeringDecisions.get")(
    function* (decisionId) {
      const [row] = yield* readRow(decisionId).pipe(
        Effect.catchTags({ SqlError: storeError(decisionId) }),
      );
      if (row === undefined) return Option.none();
      return Option.some({
        card: decodeCardJson(row.card_json),
        state: row.state,
        action: row.action,
        decide: readReceipt(row.decide_json),
        supersededBy:
          row.superseded_by === null ? null : SteeringDecisionId.make(row.superseded_by),
      } satisfies SteeringDecisionRecord);
    },
  );

  // Mirrors StepGovernance.checkApprovalGate: a gate's approval, or one that binds a build,
  // covers only the request's latest build once one exists. A failed read counts as not covered.
  const coversLatestBuild = Effect.fn("SteeringDecisions.coversLatestBuild")(
    function* (card: SteeringDecisionCard) {
      if (card.binding.build === null && !card.decisionId.startsWith("gate:")) return true;
      const ledger = Option.getOrUndefined(
        Option.orElse(yield* Effect.serviceOption(ExecutionLedgerStore), () => constructedLedger),
      );
      if (!ledger) return false;
      const corr = Option.getOrUndefined(yield* ledger.getCorrelationByRequest(card.requestId));
      if (!corr) return true;
      const latest = Option.getOrUndefined(
        yield* ledger.getLatestCandidateManifest(corr.correlationId),
      );
      return (
        !latest ||
        (card.binding.headRevision === latest.headSha && card.binding.build === latest.buildId)
      );
    },
    Effect.orElseSucceed(() => false),
  );

  const viewOfRow = Effect.fn("SteeringDecisions.viewOfRow")(function* (row: DecisionRow) {
    const card = decodeCardJson(row.card_json);
    const receipt = readReceipt(row.decide_json);
    const decide = matchesDecisionReceipt(card, row.action, receipt) ? receipt : null;
    const correction =
      row.action === "superseded" && row.decide_json
        ? Option.getOrNull(decodeSendBack(row.decide_json))
        : null;
    const settledBy = correction?.decisionId === card.decisionId ? correction : decide;
    const isApprovalValid =
      row.state === "closed" &&
      row.action === "approve" &&
      row.superseded_by === null &&
      decide !== null
        ? (yield* bindingCurrent(card).pipe(
            Effect.catchTags({ SqlError: storeError(card.decisionId) }),
          )) && (yield* coversLatestBuild(card))
        : false;
    return {
      decisionId: card.decisionId,
      requestId: card.requestId,
      project: card.projectId,
      stepId: card.stepId,
      title: card.title,
      owner: card.owner,
      ...(card.requiredRole ? { requiredRole: card.requiredRole } : {}),
      permittedActions: card.permittedActions,
      rationale: decide === null ? null : decide.rationale,
      alternativesConsidered: decide === null ? [] : [...decide.alternativesConsidered],
      scopeStepIds: card.scopeStepIds,
      sourceThreadId: card.sourceThreadId,
      intentRevision: card.binding.intentRevision,
      headRevision: card.binding.headRevision,
      build: card.binding.build,
      supersedes: card.supersedes,
      supersededBy: row.superseded_by === null ? null : SteeringDecisionId.make(row.superseded_by),
      state: row.state,
      action: row.action,
      openedAtMs: epochMillis(row.opened_at),
      decidedAt: row.decided_at === null ? null : epochMillis(row.decided_at),
      decidedBy: settledBy?.actor ?? null,
      commandId: settledBy?.commandId ?? null,
      approvalValid: isApprovalValid,
      ...(correction?.decisionId === card.decisionId ? { sentBackNote: correction.rationale } : {}),
    } satisfies DecisionRecordView;
  });

  const listForRequest: SteeringDecisions["Service"]["listForRequest"] = Effect.fn(
    "SteeringDecisions.listForRequest",
  )(function* (requestId) {
    const rows = yield* sql<DecisionRow>`
      SELECT decision_id, card_json, state, opened_at, action, decide_json, decided_at,
             superseded_by
      FROM factory_steering_decisions
      WHERE request_id = ${requestId}
      ORDER BY opened_at ASC, decision_id ASC
    `.pipe(
      Effect.catchTags({
        SqlError: storeError(SteeringDecisionId.make(`request:${requestId}`)),
      }),
    );
    return yield* Effect.forEach(rows, viewOfRow);
  });

  const getDecisionView: SteeringDecisions["Service"]["getDecisionView"] = Effect.fn(
    "SteeringDecisions.getDecisionView",
  )(function* (decisionId) {
    const [row] = yield* readRow(decisionId).pipe(
      Effect.catchTags({ SqlError: storeError(decisionId) }),
    );
    if (row === undefined) return Option.none();
    return Option.some(yield* viewOfRow(row));
  });

  const approvalValid: SteeringDecisions["Service"]["approvalValid"] = Effect.fn(
    "SteeringDecisions.approvalValid",
  )(function* (input) {
    const [row] = yield* readRow(input.decisionId).pipe(
      Effect.catchTags({ SqlError: storeError(input.decisionId) }),
    );
    if (row === undefined || row.action !== "approve" || row.superseded_by !== null) return false;
    const card = decodeCardJson(row.card_json);
    if (
      row.state !== "closed" ||
      !matchesDecisionReceipt(card, row.action, readReceipt(row.decide_json))
    )
      return false;
    if (card.binding.headRevision !== input.headRevision || card.binding.build !== input.build) {
      return false;
    }
    return yield* bindingCurrent(card).pipe(
      Effect.catchTags({ SqlError: storeError(input.decisionId) }),
    );
  });

  return SteeringDecisions.of({
    open,
    validateDecision,
    decide,
    isCommittedReplay,
    get,
    listForRequest,
    getDecisionView,
    approvalValid,
  });
});

export const layer = Layer.effect(SteeringDecisions, make);
