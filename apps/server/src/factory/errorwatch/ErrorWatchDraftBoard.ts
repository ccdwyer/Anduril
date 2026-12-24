// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 turns the per-link idempotency key into a stable draft id.
import * as NodeCrypto from "node:crypto";

import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryErrorWatchRevertView } from "@t3tools/contracts/factoryErrorWatch";
import { REVERT_HELD_UNOPENED, REVERT_PR_NOT_CREATED } from "@t3tools/contracts/factoryExecution";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { ProjectRolePort, type ProjectRoleSession } from "../roles/ProjectRolePort.ts";
import {
  ExecutionLedgerStore,
  type RevertOperationRecord,
} from "../execution/ExecutionLedgerStore.ts";
import { ExecutionRpc } from "../execution/ExecutionRpc.ts";
import { requireProjectOwner } from "./ErrorWatchAccess.ts";
import { checkNote, ErrorWatchDrafts, type ErrorWatchDraftRequest } from "./ErrorWatchDrafts.ts";
import { ErrorWatchError } from "./ErrorWatchRecorder.ts";

/** As stored. `approved` means Delivery holds a rollback record for the draft. */
type StoredState = "draft" | "starting" | "approved" | "discarded";
export type DraftState = "draft" | "starting" | "in_delivery" | "discarded";

export interface DraftView {
  readonly draftId: string;
  readonly kind: "fix" | "revert";
  readonly title: string;
  readonly body: string;
  readonly state: DraftState;
  readonly requestedBy: string;
  readonly change: { readonly correlationId: string; readonly mergeCommitSha: string };
  readonly incident: {
    readonly source: string;
    readonly incidentKey: string;
    readonly release: string;
  };
  readonly decidedBy: string | null;
  readonly decidedAtMs: number | null;
  readonly workItemId: string | null;
  readonly revert: FactoryErrorWatchRevertView | null;
  readonly createdAtMs: number;
  /** Why approve is not offered; null when it is. */
  readonly approveBlocked: string | null;
}

export interface DraftKey {
  readonly projectId: ProjectId;
  readonly draftId: string;
}

interface DraftRow {
  readonly draft_id: string;
  readonly project_id: ProjectId;
  readonly kind: "fix" | "revert";
  readonly title: string;
  readonly body: string;
  readonly state: StoredState;
  readonly requested_by: string;
  readonly correlation_id: string;
  readonly merge_commit_sha: string;
  readonly source: string;
  readonly incident_key: string;
  readonly release: string;
  readonly decided_by: string | null;
  readonly decided_at_ms: number | null;
  readonly work_item_id: string | null;
  readonly revert_id: string | null;
  readonly created_at_ms: number;
}

/** Until Intake can open a request that waits for a spec, a fix is never started from here. */
const FIX_NEEDS_SPEC =
  "A fix needs a specification approved in chat. Approving a fix from error watch is not built yet.";

/** What Delivery's rollback actually did, in the same reading as its own rollback view. */
const revertView = (
  revertId: string,
  operation: RevertOperationRecord | undefined,
): FactoryErrorWatchRevertView => {
  if (operation === undefined) {
    return {
      revertId,
      phase: "missing",
      prNumber: null,
      prUrl: null,
      detail: "Delivery has no record of this rollback.",
      canRetry: false,
      releasableBy: null,
    };
  }
  const message = operation.errorMessage;
  const phase: FactoryErrorWatchRevertView["phase"] =
    operation.status === "verified_restored"
      ? "restored"
      : operation.status === "conflict_parked"
        ? "conflict"
        : operation.status === "failed"
          ? "failed"
          : operation.status === "merged"
            ? "merged"
            : operation.revertPrNumber !== null
              ? "pr_open"
              : message?.includes(REVERT_HELD_UNOPENED)
                ? "held"
                : message?.startsWith(REVERT_PR_NOT_CREATED)
                  ? "not_created"
                  : "unconfirmed";
  return {
    revertId,
    phase,
    prNumber: operation.revertPrNumber,
    prUrl: operation.revertPrUrl,
    detail: message,
    canRetry: RETRYABLE.has(phase),
    releasableBy: phase === "held" ? "owner" : null,
  };
};

/** Approving again resumes the same rollback; Delivery re-reads GitHub before it does anything. */
const RETRYABLE = new Set<FactoryErrorWatchRevertView["phase"]>([
  "unconfirmed",
  "not_created",
  "pr_open",
  "merged",
]);

const NOT_RETRYABLE: Partial<Record<FactoryErrorWatchRevertView["phase"], string>> = {
  restored: "This rollback already finished.",
  conflict: "Delivery stopped this rollback on a conflict and will not retry it.",
  held: "This rollback is held. A project owner can release it where the request shows its rollback.",
  failed: "This rollback failed and needs investigation.",
  missing: "Delivery has no record of this rollback.",
};

/** A record that still stands for something: an open or merged PR, or a rollback not given up. */
const holdsSomething = (operation: RevertOperationRecord) =>
  operation.revertPrNumber !== null || operation.status !== "failed";

const oneLine = (text: string) =>
  text
    .replace(/[\r\n]+/g, " ")
    .replaceAll("<!--", "")
    .replaceAll("-->", "")
    .trim();

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;

/**
 * Delivery takes one plain line of up to 500 characters. Names are vendor data of any length, so
 * they give way first; the owner's note, already one line of up to 500, is clipped only past that.
 */
const revertReason = (
  row: { readonly source: string; readonly incident_key: string; readonly release: string },
  note: string,
) => {
  const said = oneLine(note);
  const tail = said === "" ? "" : ` Owner's note: ${said}`;
  const room = Math.min(300, Math.max(60, 500 - 38 - tail.length));
  const head = `Error watch: ${clip(oneLine(row.source), Math.floor(room * 0.2))} error ${clip(
    oneLine(row.incident_key),
    Math.floor(room * 0.45),
  )} in release ${clip(oneLine(row.release), Math.floor(room * 0.35))}.`;
  return clip(`${head}${tail}`, 500);
};

const toView = (row: DraftRow, operation: RevertOperationRecord | undefined): DraftView => ({
  draftId: row.draft_id,
  kind: row.kind,
  title: row.title,
  body: row.body,
  state: row.state === "approved" ? "in_delivery" : row.state,
  requestedBy: row.requested_by,
  change: { correlationId: row.correlation_id, mergeCommitSha: row.merge_commit_sha },
  incident: { source: row.source, incidentKey: row.incident_key, release: row.release },
  decidedBy: row.decided_by,
  decidedAtMs: row.decided_at_ms,
  workItemId: row.work_item_id,
  revert: row.revert_id === null ? null : revertView(row.revert_id, operation),
  createdAtMs: row.created_at_ms,
  approveBlocked: row.kind === "fix" ? FIX_NEEDS_SPEC : null,
});

/** Short and free of anything a redactor would take for a secret or a person, so Intake keeps it. */
const draftIdFor = (idempotencyKey: string) =>
  `ewd-${NodeCrypto.createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 24)}`;

const refuse = (message: string, reason?: ErrorWatchError["reason"]) =>
  new ErrorWatchError({ message, ...(reason === undefined ? {} : { reason }) });

const asError = (cause: { readonly _tag: string }) =>
  cause._tag === "ErrorWatchError"
    ? (cause as ErrorWatchError)
    : refuse("Error watch could not read its drafts.");

const NOT_FOUND = "There is no such draft in this project.";

/**
 * The owner's side of an accepted fix or revert. A draft starts nothing until a project owner
 * approves it, and an approved revert goes to Delivery's checked undo with the approver's session.
 * A fix stays a visible draft that cannot be approved: Intake's build path needs a spec approved in
 * chat, which error watch never bypasses.
 */
export class ErrorWatchDraftBoard extends Context.Service<
  ErrorWatchDraftBoard,
  {
    /** Waiting drafts first, oldest first; then decided ones, newest first; at most 200. */
    readonly list: (
      projectId: ProjectId,
      session: ProjectRoleSession,
    ) => Effect.Effect<ReadonlyArray<DraftView>, ErrorWatchError>;
    readonly approve: (
      input: DraftKey & { readonly reason: string },
      session: ProjectRoleSession,
    ) => Effect.Effect<DraftView, ErrorWatchError>;
    readonly discard: (
      input: DraftKey & { readonly reason: string },
      session: ProjectRoleSession,
    ) => Effect.Effect<DraftView, ErrorWatchError>;
    readonly reopen: (
      input: DraftKey,
      session: ProjectRoleSession,
    ) => Effect.Effect<DraftView, ErrorWatchError>;
  }
>()("t3/factory/errorwatch/ErrorWatchDraftBoard") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const roles = yield* ProjectRolePort;
  const execution = yield* ExecutionRpc;
  const ledger = yield* ExecutionLedgerStore;
  // Approvals running in this process. A `starting` draft that is not here was cut off and may resume.
  const inFlight = new Set<string>();

  const read = (key: DraftKey) =>
    sql<DraftRow>`
      SELECT * FROM factory_error_watch_drafts
      WHERE project_id = ${key.projectId} AND draft_id = ${key.draftId}
    `.pipe(Effect.map((rows) => rows[0]));

  const readExisting = Effect.fn("ErrorWatchDraftBoard.readExisting")(function* (key: DraftKey) {
    const row = yield* read(key);
    if (row === undefined) return yield* refuse(NOT_FOUND, "not_found");
    return row;
  });

  const operationOf = (revertId: string | null) =>
    revertId === null
      ? Effect.undefined
      : ledger.getRevertOperation(revertId).pipe(Effect.map(Option.getOrUndefined));

  const show = (row: DraftRow) =>
    operationOf(row.revert_id).pipe(Effect.map((operation) => toView(row, operation)));

  const createDraft = Effect.fn("ErrorWatchDraftBoard.createDraft")(function* (
    request: ErrorWatchDraftRequest,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    // Scoped by project: two projects can watch the same vendor incident and release.
    const key = `${request.projectId}/${request.idempotencyKey}`;
    const draftId = draftIdFor(key);
    yield* sql`
      INSERT INTO factory_error_watch_drafts (
        draft_id, project_id, idempotency_key, kind, title, body, requested_by, correlation_id,
        merge_commit_sha, source, incident_key, release, state, created_at_ms, updated_at_ms
      ) VALUES (
        ${draftId}, ${request.projectId}, ${key}, ${request.kind},
        ${request.title.slice(0, 300)}, ${request.body.slice(0, 2048)}, ${request.requestedBy},
        ${request.change.correlationId}, ${request.change.mergeCommitSha}, ${request.incident.source},
        ${request.incident.incidentKey}, ${request.incident.release}, 'draft', ${nowMs}, ${nowMs}
      )
      ON CONFLICT (idempotency_key) DO NOTHING
    `;
    const [row] = yield* sql<{ draft_id: string }>`
      SELECT draft_id FROM factory_error_watch_drafts WHERE idempotency_key = ${key}
    `;
    if (row === undefined) {
      return yield* refuse("The draft could not be stored.");
    }
    return { draftRequestId: row.draft_id };
  }, Effect.mapError(asError));

  const list = Effect.fn("ErrorWatchDraftBoard.list")(function* (
    projectId: ProjectId,
    session: ProjectRoleSession,
  ) {
    yield* requireProjectOwner(roles, projectId, session);
    const rows = yield* sql<DraftRow>`
      SELECT * FROM factory_error_watch_drafts WHERE project_id = ${projectId}
      ORDER BY
        CASE WHEN state IN ('draft', 'starting') THEN 0 ELSE 1 END,
        CASE WHEN state IN ('draft', 'starting') THEN created_at_ms ELSE -created_at_ms END,
        draft_id
      LIMIT 200
    `;
    return yield* Effect.forEach(rows, show);
  }, Effect.mapError(asError));

  const startRevert = (row: DraftRow, session: ProjectRoleSession, note: string) =>
    execution
      .revertRun(
        {
          sourceCorrelationId: row.correlation_id,
          expectedMergeCommitSha: row.merge_commit_sha,
          reason: revertReason(row, note),
        },
        session,
      )
      .pipe(Effect.map((result) => result.revert.operation.revertId));

  const approve = Effect.fn("ErrorWatchDraftBoard.approve")(function* (
    input: DraftKey & { readonly reason: string },
    session: ProjectRoleSession,
  ) {
    const principal = yield* requireProjectOwner(roles, input.projectId, session);
    const note = yield* checkNote(input.reason);
    const row = yield* readExisting(input);
    if (row.state === "discarded") {
      return yield* refuse("Reopen the draft before approving it.", "invalid_state");
    }
    if (row.kind === "fix") return yield* refuse(FIX_NEEDS_SPEC, "invalid_state");
    const retry = row.state === "approved" && row.revert_id !== null;
    if (retry) {
      const current = revertView(row.revert_id!, yield* operationOf(row.revert_id));
      if (!current.canRetry) {
        return yield* refuse(
          NOT_RETRYABLE[current.phase] ?? "This draft was already approved.",
          "invalid_state",
        );
      }
    }
    const approveClaimed = Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      if (!retry) {
        // Committed before the action, so a discard can no longer slip in behind it.
        const taken = yield* sql<{ draft_id: string }>`
          UPDATE factory_error_watch_drafts SET state = 'starting', decided_by = ${principal.actorId},
            decided_at_ms = ${nowMs}, decision_note = ${note}, updated_at_ms = ${nowMs}
          WHERE project_id = ${input.projectId} AND draft_id = ${input.draftId}
            AND state IN ('draft', 'starting')
          RETURNING draft_id
        `;
        if (taken.length === 0) {
          return yield* refuse("This draft was already decided.", "invalid_state");
        }
      }
      const started = yield* Effect.result(startRevert(row, session, note));
      // Delivery may record a rollback and still fail later, so its ledger, not the reply, decides.
      const operation =
        started._tag === "Success"
          ? yield* operationOf(started.success)
          : Option.getOrUndefined(yield* ledger.findRevertBySourceCorrelation(row.correlation_id));
      const linked =
        operation !== undefined
          ? holdsSomething(operation)
            ? operation.revertId
            : null
          : started._tag === "Success"
            ? started.success
            : null;
      const doneMs = yield* Clock.currentTimeMillis;
      if (linked === null) {
        yield* sql`
          UPDATE factory_error_watch_drafts SET state = 'draft', decided_by = NULL,
            decided_at_ms = NULL, decision_note = NULL, revert_id = NULL, updated_at_ms = ${doneMs}
          WHERE project_id = ${input.projectId} AND draft_id = ${input.draftId}
            AND state IN ('starting', 'approved')
        `;
        const why =
          started._tag === "Failure"
            ? started.failure.message
            : (operation?.errorMessage ?? "Delivery gave the rollback up.");
        return yield* refuse(`The rollback was not started: ${why}`, "invalid_state");
      }
      yield* sql`
        UPDATE factory_error_watch_drafts SET state = 'approved', revert_id = ${linked},
          updated_at_ms = ${doneMs}
        WHERE project_id = ${input.projectId} AND draft_id = ${input.draftId}
          AND state IN ('starting', 'approved')
      `;
      if (started._tag === "Failure") {
        return yield* refuse(
          `The rollback did not finish: ${started.failure.message}`,
          "invalid_state",
        );
      }
      return yield* show(yield* readExisting(input));
    });
    // Claim and release are one bracket, so an interrupted approval can never keep the claim.
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        if (inFlight.has(row.draft_id)) return false;
        inFlight.add(row.draft_id);
        return true;
      }),
      (claimed) =>
        claimed ? approveClaimed : refuse("This draft is being approved.", "invalid_state"),
      (claimed) => (claimed ? Effect.sync(() => inFlight.delete(row.draft_id)) : Effect.void),
    );
  }, Effect.mapError(asError));

  const discard = Effect.fn("ErrorWatchDraftBoard.discard")(function* (
    input: DraftKey & { readonly reason: string },
    session: ProjectRoleSession,
  ) {
    const principal = yield* requireProjectOwner(roles, input.projectId, session);
    const note = yield* checkNote(input.reason);
    yield* readExisting(input);
    const nowMs = yield* Clock.currentTimeMillis;
    const moved = yield* sql<{ draft_id: string }>`
      UPDATE factory_error_watch_drafts SET state = 'discarded', decided_by = ${principal.actorId},
        decided_at_ms = ${nowMs}, decision_note = ${note}, updated_at_ms = ${nowMs}
      WHERE project_id = ${input.projectId} AND draft_id = ${input.draftId} AND state = 'draft'
      RETURNING draft_id
    `;
    if (moved.length === 0) {
      return yield* refuse("Only a draft that is still waiting can be discarded.", "invalid_state");
    }
    return yield* show(yield* readExisting(input));
  }, Effect.mapError(asError));

  const reopen = Effect.fn("ErrorWatchDraftBoard.reopen")(function* (
    input: DraftKey,
    session: ProjectRoleSession,
  ) {
    yield* requireProjectOwner(roles, input.projectId, session);
    yield* readExisting(input);
    const nowMs = yield* Clock.currentTimeMillis;
    const moved = yield* sql<{ draft_id: string }>`
      UPDATE factory_error_watch_drafts SET state = 'draft', decided_by = NULL,
        decided_at_ms = NULL, decision_note = NULL, updated_at_ms = ${nowMs}
      WHERE project_id = ${input.projectId} AND draft_id = ${input.draftId} AND state = 'discarded'
      RETURNING draft_id
    `;
    if (moved.length === 0) {
      return yield* refuse("Only a discarded draft can be reopened.", "invalid_state");
    }
    return yield* show(yield* readExisting(input));
  }, Effect.mapError(asError));

  return {
    board: ErrorWatchDraftBoard.of({ list, approve, discard, reopen }),
    drafts: ErrorWatchDrafts.of({ createDraft }),
  };
});

/** Provides both the owner's board and the port error watch opens drafts through. */
export const layer: Layer.Layer<
  ErrorWatchDraftBoard | ErrorWatchDrafts,
  never,
  SqlClient.SqlClient | ProjectRolePort | ExecutionRpc | ExecutionLedgerStore
> = Layer.effectContext(
  Effect.map(make, ({ board, drafts }) =>
    Context.make(ErrorWatchDraftBoard, board).pipe(Context.add(ErrorWatchDrafts, drafts)),
  ),
);
