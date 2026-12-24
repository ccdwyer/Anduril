import {
  type FactoryErrorWatchDecideInput,
  type FactoryErrorWatchDraftDecisionInput,
  type FactoryErrorWatchDraftKey,
  type FactoryErrorWatchDraftView,
  type FactoryErrorWatchListDraftsResult,
  type FactoryErrorWatchItem,
  type FactoryErrorWatchListInput,
  type FactoryErrorWatchListResult,
  FactoryErrorWatchError,
} from "@t3tools/contracts/factoryErrorWatch";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { ProjectRolePort, type ProjectRoleSession } from "../roles/ProjectRolePort.ts";
import { requireProjectOwner } from "./ErrorWatchAccess.ts";
import { ErrorWatchDraftBoard } from "./ErrorWatchDraftBoard.ts";
import { ErrorWatchProposals, type ProposalView } from "./ErrorWatchProposals.ts";
import type { ErrorWatchError } from "./ErrorWatchRecorder.ts";
import { type BlameRow, presentBlame } from "./ErrorWatchView.ts";
import { listLandedChanges } from "./LandedChangeLookup.ts";

interface ItemRow extends BlameRow {
  readonly source: string;
  readonly incident_key: string;
  readonly release: string;
  readonly event_count: number;
  readonly first_seen_at_ms: number;
  readonly last_seen_at_ms: number;
  readonly proposal_status: "proposed" | "accepted" | "declined" | null;
  readonly incident_status: "open" | "resolved" | null;
  readonly resolved_at_ms: number | null;
  readonly recurrence_count: number | null;
  readonly last_recurred_at_ms: number | null;
}

const toRpcError = (cause: { readonly _tag: string }) => {
  if (cause._tag === "FactoryErrorWatchError") return cause as FactoryErrorWatchError;
  if (cause._tag !== "ErrorWatchError") {
    return new FactoryErrorWatchError({
      reason: "store",
      message: "Error watch could not read its records.",
    });
  }
  const error = cause as ErrorWatchError;
  return new FactoryErrorWatchError({ reason: error.reason ?? "store", message: error.message });
};

const proposalOf = (proposal: ProposalView | undefined): FactoryErrorWatchItem["proposal"] =>
  proposal === undefined
    ? null
    : {
        recommended: proposal.recommended,
        why: proposal.why,
        status: proposal.status,
        acceptedKind: proposal.acceptedKind,
        draftRequestId: proposal.draftRequestId,
        decidedBy: proposal.decidedBy,
      };

/**
 * Owner-only view of error watch: what each error was matched to, why, and what was decided.
 * Every call resolves the whole session through the role store before reading anything.
 */
export class ErrorWatchRpc extends Context.Service<
  ErrorWatchRpc,
  {
    readonly list: (
      input: FactoryErrorWatchListInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<FactoryErrorWatchListResult, FactoryErrorWatchError>;
    readonly decide: (
      input: FactoryErrorWatchDecideInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<FactoryErrorWatchItem, FactoryErrorWatchError>;
    readonly listDrafts: (
      input: FactoryErrorWatchListInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<FactoryErrorWatchListDraftsResult, FactoryErrorWatchError>;
    readonly approveDraft: (
      input: FactoryErrorWatchDraftDecisionInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<FactoryErrorWatchDraftView, FactoryErrorWatchError>;
    readonly discardDraft: (
      input: FactoryErrorWatchDraftDecisionInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<FactoryErrorWatchDraftView, FactoryErrorWatchError>;
    readonly reopenDraft: (
      input: FactoryErrorWatchDraftKey,
      session: ProjectRoleSession,
    ) => Effect.Effect<FactoryErrorWatchDraftView, FactoryErrorWatchError>;
  }
>()("t3/factory/errorwatch/ErrorWatchRpc") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const roles = yield* ProjectRolePort;
  const proposals = yield* ErrorWatchProposals;
  const board = yield* ErrorWatchDraftBoard;

  const readItems = Effect.fn("ErrorWatchRpc.readItems")(function* (
    projectId: FactoryErrorWatchListInput["projectId"],
    only?: { readonly source: string; readonly incidentKey: string; readonly release: string },
  ) {
    const rows = yield* sql<ItemRow>`
      SELECT l.source, l.incident_key, l.release, l.event_count, l.first_seen_at_ms,
        l.last_seen_at_ms, l.blame_status, l.blame_reason, l.correlation_id, l.merge_commit_sha,
        l.owner_actor_id, l.confidence_json, l.proposal_status,
        i.status AS incident_status, i.resolved_at_ms, i.recurrence_count, i.last_recurred_at_ms
      FROM factory_error_watch_links l
      LEFT JOIN factory_error_watch_incidents i
        ON i.project_id = l.project_id AND i.source = l.source AND i.incident_key = l.incident_key
      WHERE l.project_id = ${projectId}
        ${only === undefined ? sql`` : sql`AND l.source = ${only.source} AND l.incident_key = ${only.incidentKey} AND l.release = ${only.release}`}
      ORDER BY l.last_seen_at_ms DESC, l.incident_key, l.release
      LIMIT 200
    `;
    const landed = yield* listLandedChanges(sql, projectId);
    const items: FactoryErrorWatchItem[] = [];
    for (const row of rows) {
      const proposal =
        row.proposal_status === null
          ? undefined
          : yield* proposals.readProposal({
              projectId,
              source: row.source,
              incidentKey: row.incident_key,
              release: row.release,
            });
      items.push({
        source: row.source,
        incidentKey: row.incident_key,
        release: row.release,
        eventCount: row.event_count,
        firstSeenAtMs: row.first_seen_at_ms,
        lastSeenAtMs: row.last_seen_at_ms,
        incident: {
          status: row.incident_status ?? "open",
          resolvedAtMs: row.incident_status === "resolved" ? row.resolved_at_ms : null,
          recurrenceCount: row.recurrence_count ?? 0,
          lastRecurredAtMs: row.last_recurred_at_ms,
        },
        blame: presentBlame(row, landed),
        proposal: proposalOf(proposal),
      });
    }
    return items;
  });

  const list = Effect.fn("ErrorWatchRpc.list")(function* (
    input: FactoryErrorWatchListInput,
    session: ProjectRoleSession,
  ) {
    yield* requireProjectOwner(roles, input.projectId, session);
    return { items: yield* readItems(input.projectId) };
  }, Effect.mapError(toRpcError));

  const decide = Effect.fn("ErrorWatchRpc.decide")(function* (
    input: FactoryErrorWatchDecideInput,
    session: ProjectRoleSession,
  ) {
    yield* proposals.decide(input, session);
    const [item] = yield* readItems(input.projectId, input);
    if (item === undefined) {
      return yield* new FactoryErrorWatchError({
        reason: "not_found",
        message: "There is no proposal for this error and release.",
      });
    }
    return item;
  }, Effect.mapError(toRpcError));

  // The board checks the owner itself; these only carry its answers and refusals over the wire.
  const listDrafts = Effect.fn("ErrorWatchRpc.listDrafts")(function* (
    input: FactoryErrorWatchListInput,
    session: ProjectRoleSession,
  ) {
    return { drafts: yield* board.list(input.projectId, session) };
  }, Effect.mapError(toRpcError));
  const approveDraft = Effect.fn("ErrorWatchRpc.approveDraft")(
    (input: FactoryErrorWatchDraftDecisionInput, session: ProjectRoleSession) =>
      board.approve(input, session),
    Effect.mapError(toRpcError),
  );
  const discardDraft = Effect.fn("ErrorWatchRpc.discardDraft")(
    (input: FactoryErrorWatchDraftDecisionInput, session: ProjectRoleSession) =>
      board.discard(input, session),
    Effect.mapError(toRpcError),
  );
  const reopenDraft = Effect.fn("ErrorWatchRpc.reopenDraft")(
    (input: FactoryErrorWatchDraftKey, session: ProjectRoleSession) => board.reopen(input, session),
    Effect.mapError(toRpcError),
  );

  return ErrorWatchRpc.of({ list, decide, listDrafts, approveDraft, discardDraft, reopenDraft });
});

export const layer: Layer.Layer<
  ErrorWatchRpc,
  never,
  SqlClient.SqlClient | ProjectRolePort | ErrorWatchProposals | ErrorWatchDraftBoard
> = Layer.effect(ErrorWatchRpc, make);
