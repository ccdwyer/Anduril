import {
  type DecisionRecordView,
  type FactoryRequestId,
  NonNegativeInt,
  ProjectId,
  type ScopedDecisionItem,
  SteeringDecide,
  SteeringDecisionCard,
  SteeringDecisionId,
  type SteeringDecisionBinding,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { ProjectRolePort } from "../c1/ports/ProjectRolePort.ts";
import { DecisionRetrievalPort } from "../f/ports/DecisionRetrievalPort.ts";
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
      "stale_binding",
    ]),
  },
) {
  override get message(): string {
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
 * B1-7: typed, version-bound decisions. Only a SteeringDecide from the card's owner settles a
 * card; no text does. Approval validity is derived from the binding and the revision log.
 */
export class SteeringDecisions extends Context.Service<
  SteeringDecisions,
  {
    readonly open: (
      card: SteeringDecisionCard,
    ) => Effect.Effect<{ readonly duplicate: boolean }, DecisionError>;
    readonly decide: (
      command: SteeringDecide,
    ) => Effect.Effect<{ readonly duplicate: boolean }, DecisionError>;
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
const encodeDecideJson = Schema.encodeSync(decideJson);
const decodeDecideJson = Schema.decodeSync(decideJson);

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

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const appendEvent = yield* makeAppendSteeringEvent;
  const constructedDecisionRetrieval = yield* Effect.serviceOption(DecisionRetrievalPort);
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);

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
              if (existing.card_json !== json) {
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
              if (older !== undefined && older.superseded_by === null) {
                yield* sql`
                  UPDATE factory_steering_decisions
                  SET superseded_by = ${card.decisionId},
                      state = 'closed',
                      action = CASE WHEN state = 'open' THEN 'superseded' ELSE action END
                  WHERE decision_id = ${card.supersedes}
                `;
                const olderCard = decodeCardJson(older.card_json);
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
                if (older.decide_json !== null) {
                  const olderDecide = decodeDecideJson(older.decide_json);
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
            const [row] = yield* readRow(command.decisionId);
            if (row === undefined) return yield* refuseThis("not_found");
            const card = decodeCardJson(row.card_json);
            if (row.state !== "open") return yield* refuseThis("not_open");
            const projectRoles = yield* resolveProjectRoles();
            if (Option.isSome(projectRoles)) {
              let allowed = yield* projectRoles.value
                .canAccessRequest(command.actor, card.requestId, "approve")
                .pipe(Effect.orElseSucceed(() => false));
              if (!allowed && card.projectId !== "factory") {
                const boundProject = yield* projectRoles.value
                  .getProjectForRequest(card.requestId)
                  .pipe(Effect.orElseSucceed(() => Option.none<ProjectId>()));
                if (Option.isNone(boundProject)) {
                  allowed = yield* projectRoles.value
                    .canAccessProject({
                      actorId: command.actor,
                      projectId: ProjectId.make(card.projectId),
                      action: "approve",
                    })
                    .pipe(Effect.orElseSucceed(() => false));
                }
              }
              if (!allowed) return yield* refuseThis("not_permitted");
            } else if (command.actor !== card.owner) {
              return yield* refuseThis("not_permitted");
            }
            if (!card.permittedActions.includes(command.action)) {
              return yield* refuseThis("action_not_permitted");
            }
            if (!sameBinding(command.seenBinding, card.binding) || !(yield* bindingCurrent(card))) {
              return yield* refuseThis("stale_binding");
            }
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
            const rationaleText =
              command.rationale.trim().length > 0 ? command.rationale.trim() : card.title.trim();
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
        decide: row.decide_json === null ? null : decodeDecideJson(row.decide_json),
        supersededBy:
          row.superseded_by === null ? null : SteeringDecisionId.make(row.superseded_by),
      } satisfies SteeringDecisionRecord);
    },
  );

  const viewOfRow = Effect.fn("SteeringDecisions.viewOfRow")(function* (row: DecisionRow) {
    const card = decodeCardJson(row.card_json);
    const decide = row.decide_json === null ? null : decodeDecideJson(row.decide_json);
    const isApprovalValid =
      row.action === "approve" && row.superseded_by === null
        ? yield* bindingCurrent(card).pipe(
            Effect.catchTags({ SqlError: storeError(card.decisionId) }),
          )
        : false;
    return {
      decisionId: card.decisionId,
      requestId: card.requestId,
      project: card.projectId,
      stepId: card.stepId,
      title: card.title,
      owner: card.owner,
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
      approvalValid: isApprovalValid,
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
    if (card.binding.headRevision !== input.headRevision || card.binding.build !== input.build) {
      return false;
    }
    return yield* bindingCurrent(card).pipe(
      Effect.catchTags({ SqlError: storeError(input.decisionId) }),
    );
  });

  return SteeringDecisions.of({
    open,
    decide,
    get,
    listForRequest,
    getDecisionView,
    approvalValid,
  });
});

export const layer = Layer.effect(SteeringDecisions, make);
