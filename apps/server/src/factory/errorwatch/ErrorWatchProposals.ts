import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { ProjectRolePort, type ProjectRoleSession } from "../roles/ProjectRolePort.ts";
import { requireProjectOwner } from "./ErrorWatchAccess.ts";
import { checkNote, ErrorWatchDrafts, type ErrorWatchDraftRequest } from "./ErrorWatchDrafts.ts";
import { ErrorWatchError } from "./ErrorWatchRecorder.ts";

export interface LinkKey {
  readonly projectId: ProjectId;
  readonly source: string;
  readonly incidentKey: string;
  readonly release: string;
}

export interface ProposalView extends LinkKey {
  readonly ownerActorId: string;
  readonly correlationId: string;
  readonly mergeCommitSha: string;
  readonly recommended: "fix" | "revert";
  readonly why: string;
  readonly status: "proposed" | "accepted" | "declined";
  readonly acceptedKind: "fix" | "revert" | null;
  readonly draftRequestId: string | null;
  readonly decidedBy: string | null;
}

export type ProposalChoice = "fix" | "revert" | "decline" | "reopen";

interface LinkRow {
  readonly source: string;
  readonly incident_key: string;
  readonly release: string;
  readonly correlation_id: string;
  readonly merge_commit_sha: string;
  readonly owner_actor_id: string | null;
  readonly confidence_json: string;
  readonly proposal_kind: "fix" | "revert" | null;
  readonly proposal_status: "proposed" | "accepted" | "declined" | null;
  readonly proposal_json: string | null;
}

interface StoredProposal {
  readonly recommended?: "fix" | "revert";
  readonly why?: string;
  readonly owner?: string;
  readonly decidedBy?: string;
  readonly draftRequestId?: string;
  readonly note?: string;
}

const parseObject = (json: string | null): Record<string, unknown> => {
  if (json === null) return {};
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

const confidenceLevel = (json: string): string => {
  const level = parseObject(json).level;
  return typeof level === "string" ? level : "unknown";
};

const readStored = (json: string | null): StoredProposal => parseObject(json) as StoredProposal;

const encodeStored = (stored: StoredProposal): string => JSON.stringify(stored);

/** High confidence makes the checked revert the quicker safe path; otherwise the owner confirms the cause with a fix. */
const recommend = (level: string): { readonly kind: "fix" | "revert"; readonly why: string } =>
  level === "high"
    ? {
        kind: "revert",
        why: "Blame is high confidence, so a checked revert can restore the earlier release quickly.",
      }
    : {
        kind: "fix",
        why: `Blame is ${level} confidence, so a fix lets the owner confirm the cause first.`,
      };

const refuse = (message: string, reason?: ErrorWatchError["reason"]) =>
  new ErrorWatchError({ message, ...(reason === undefined ? {} : { reason }) });

const asError = (cause: { readonly _tag: string }) =>
  cause._tag === "ErrorWatchError"
    ? (cause as ErrorWatchError)
    : refuse("Error watch could not read its records.");

const draftRequest = (
  projectId: ProjectId,
  row: LinkRow,
  kind: "fix" | "revert",
  requestedBy: string,
  note: string,
): ErrorWatchDraftRequest => {
  const what = `${row.source} error ${row.incident_key} in release ${row.release}`;
  return {
    projectId,
    idempotencyKey: `error-watch:${row.source}:${row.incident_key}:${row.release}`,
    kind,
    title: `${kind === "revert" ? "Revert" : "Fix"} ${row.correlation_id}: ${what}`,
    body: `Error watch: ${what}.${note.trim() === "" ? "" : ` Owner's note: ${note.trim()}`}`,
    requestedBy,
    change: { correlationId: row.correlation_id, mergeCommitSha: row.merge_commit_sha },
    incident: { source: row.source, incidentKey: row.incident_key, release: row.release },
  };
};

const view = (projectId: ProjectId, row: LinkRow): ProposalView => {
  const stored = readStored(row.proposal_json);
  const advice = recommend(confidenceLevel(row.confidence_json));
  const status = row.proposal_status ?? "proposed";
  return {
    projectId,
    source: row.source,
    incidentKey: row.incident_key,
    release: row.release,
    ownerActorId: row.owner_actor_id ?? "",
    correlationId: row.correlation_id,
    mergeCommitSha: row.merge_commit_sha,
    recommended: stored.recommended ?? advice.kind,
    why: stored.why ?? advice.why,
    status,
    acceptedKind: status === "accepted" ? (row.proposal_kind ?? null) : null,
    draftRequestId: stored.draftRequestId ?? null,
    decidedBy: stored.decidedBy ?? null,
  };
};

const proposeAssignedWith = (sql: SqlClient.SqlClient) =>
  Effect.fn("ErrorWatchProposer.proposeAssigned")(function* (projectId: ProjectId) {
    const rows = yield* sql<LinkRow>`
    SELECT source, incident_key, release, correlation_id, merge_commit_sha, owner_actor_id,
      confidence_json, proposal_kind, proposal_status, proposal_json
    FROM factory_error_watch_links
    WHERE project_id = ${projectId} AND blame_status = 'assigned' AND proposal_status IS NULL
      AND owner_actor_id IS NOT NULL
    ORDER BY first_seen_at_ms, incident_key, release
  `;
    const made: ProposalView[] = [];
    for (const row of rows) {
      const proposal = view(projectId, row);
      const nowMs = yield* Clock.currentTimeMillis;
      const stored = encodeStored({
        recommended: proposal.recommended,
        why: proposal.why,
        owner: proposal.ownerActorId,
      });
      const updated = yield* sql<{ incident_key: string }>`
      UPDATE factory_error_watch_links SET
        proposal_kind = ${proposal.recommended},
        proposal_status = 'proposed',
        proposal_json = ${stored},
        updated_at_ms = ${nowMs}
      WHERE project_id = ${projectId} AND source = ${row.source}
        AND incident_key = ${row.incident_key} AND release = ${row.release}
        AND proposal_status IS NULL
      RETURNING incident_key
    `;
      if (updated.length > 0) made.push(proposal);
    }
    return made;
  }, Effect.mapError(asError));

/**
 * Makes proposals for newly assigned errors. It needs only the store, so the delivery follow-up can
 * run it beside blame without reaching the board or Delivery.
 */
export class ErrorWatchProposer extends Context.Service<
  ErrorWatchProposer,
  {
    readonly proposeAssigned: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<ProposalView>, ErrorWatchError>;
  }
>()("t3/factory/errorwatch/ErrorWatchProposals/ErrorWatchProposer") {}

export const proposerLayer: Layer.Layer<ErrorWatchProposer, never, SqlClient.SqlClient> =
  Layer.effect(
    ErrorWatchProposer,
    Effect.map(SqlClient.SqlClient, (sql) =>
      ErrorWatchProposer.of({ proposeAssigned: proposeAssignedWith(sql) }),
    ),
  );

/**
 * Proposes a fix or a revert to the owner of an assigned error. Neither a proposal nor a decision
 * starts work: an accepted one opens a draft request that a project owner approves on the board,
 * and an approved revert then runs through Delivery's rollback path.
 */
export class ErrorWatchProposals extends Context.Service<
  ErrorWatchProposals,
  {
    readonly proposeAssigned: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<ProposalView>, ErrorWatchError>;
    readonly decide: (
      input: LinkKey & { readonly choice: ProposalChoice; readonly reason: string },
      session: ProjectRoleSession,
    ) => Effect.Effect<ProposalView, ErrorWatchError>;
    /** No access check: callers have already confirmed the project owner. */
    readonly readProposal: (
      key: LinkKey,
    ) => Effect.Effect<ProposalView | undefined, ErrorWatchError>;
  }
>()("t3/factory/errorwatch/ErrorWatchProposals") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const roles = yield* ProjectRolePort;
  const drafts = yield* ErrorWatchDrafts;

  const readLink = (key: LinkKey) =>
    sql<LinkRow>`
      SELECT source, incident_key, release, correlation_id, merge_commit_sha, owner_actor_id,
        confidence_json, proposal_kind, proposal_status, proposal_json
      FROM factory_error_watch_links
      WHERE project_id = ${key.projectId} AND source = ${key.source}
        AND incident_key = ${key.incidentKey} AND release = ${key.release}
        AND blame_status = 'assigned'
    `.pipe(Effect.map((rows) => rows[0]));

  const proposeAssigned = proposeAssignedWith(sql);

  /** Moves the proposal only from the state the caller saw, so a race decides it once. */
  const setDecision = Effect.fn("ErrorWatchProposals.setDecision")(function* (
    key: LinkKey,
    from: "proposed" | "declined",
    to: { readonly kind: "fix" | "revert"; readonly status: "proposed" | "accepted" | "declined" },
    stored: StoredProposal,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const json = encodeStored(stored);
    const updated = yield* sql<{ incident_key: string }>`
        UPDATE factory_error_watch_links SET
          proposal_kind = ${to.kind}, proposal_status = ${to.status},
          proposal_json = ${json}, updated_at_ms = ${nowMs}
        WHERE project_id = ${key.projectId} AND source = ${key.source}
          AND incident_key = ${key.incidentKey} AND release = ${key.release}
          AND proposal_status = ${from}
        RETURNING incident_key
      `;
    if (updated.length === 0) {
      return yield* refuse("This proposal was already decided.", "invalid_state");
    }
  });

  const decide = Effect.fn("ErrorWatchProposals.decide")(function* (
    input: LinkKey & { readonly choice: ProposalChoice; readonly reason: string },
    session: ProjectRoleSession,
  ) {
    const principal = yield* requireProjectOwner(roles, input.projectId, session);
    const note = yield* checkNote(input.reason);
    const row = yield* readLink(input);
    if (row === undefined || row.proposal_status === null) {
      return yield* refuse("There is no proposal for this error and release.", "not_found");
    }
    const expected = input.choice === "reopen" ? "declined" : "proposed";
    if (row.proposal_status !== expected) {
      return yield* refuse(
        input.choice === "reopen"
          ? "Only a declined proposal can be reopened."
          : "This proposal was already decided.",
        "invalid_state",
      );
    }
    const decided: StoredProposal = {
      ...readStored(row.proposal_json),
      decidedBy: principal.actorId,
      note,
    };

    if (input.choice === "fix" || input.choice === "revert") {
      const kind = input.choice;
      // Winning the proposal first means only one accept ever reaches the board; a refused draft rolls it back.
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* setDecision(input, "proposed", { kind, status: "accepted" }, decided);
          const draft = yield* drafts
            .createDraft(draftRequest(input.projectId, row, kind, principal.actorId, note))
            .pipe(
              Effect.mapError((error) =>
                refuse(`The draft request was not opened: ${error.message}`),
              ),
            );
          const nowMs = yield* Clock.currentTimeMillis;
          const json = encodeStored({ ...decided, draftRequestId: draft.draftRequestId });
          yield* sql`
            UPDATE factory_error_watch_links SET proposal_json = ${json}, updated_at_ms = ${nowMs}
            WHERE project_id = ${input.projectId} AND source = ${input.source}
              AND incident_key = ${input.incidentKey} AND release = ${input.release}
          `;
        }),
      );
    } else {
      const kind = row.proposal_kind ?? "fix";
      const status = input.choice === "decline" ? "declined" : "proposed";
      yield* setDecision(input, expected, { kind, status }, decided);
    }
    const after = yield* readLink(input);
    return view(input.projectId, after ?? row);
  }, Effect.mapError(asError));

  const readProposal = Effect.fn("ErrorWatchProposals.readProposal")(function* (key: LinkKey) {
    const row = yield* readLink(key);
    return row === undefined || row.proposal_status === null ? undefined : view(key.projectId, row);
  }, Effect.mapError(asError));

  return ErrorWatchProposals.of({ proposeAssigned, decide, readProposal });
});

export const layer: Layer.Layer<
  ErrorWatchProposals,
  never,
  SqlClient.SqlClient | ProjectRolePort | ErrorWatchDrafts
> = Layer.effect(ErrorWatchProposals, make);
