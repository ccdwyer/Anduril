import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import { ErrorWatchError } from "./ErrorWatchRecorder.ts";

const NOTE_RULE = "Keep the note to one line of up to 500 characters, without HTML comments.";

/** An owner's note may end up in a rollback reason, which Delivery takes as one plain line. */
export const checkNote = (note: string) =>
  note.length > 500 || /[\r\n]|<!--|-->/.test(note)
    ? Effect.fail(new ErrorWatchError({ message: NOTE_RULE, reason: "invalid_state" }))
    : Effect.succeed(note.trim());

/** An accepted fix or revert, asked of the board as a draft that an owner still approves. */
export interface ErrorWatchDraftRequest {
  readonly projectId: ProjectId;
  /** One draft per (source, incident, release): a retried accept returns the same draft. */
  readonly idempotencyKey: string;
  readonly kind: "fix" | "revert";
  readonly title: string;
  readonly body: string;
  readonly requestedBy: string;
  /** For a revert, what Delivery's rollback checks before it undoes anything. */
  readonly change: { readonly correlationId: string; readonly mergeCommitSha: string };
  readonly incident: {
    readonly source: string;
    readonly incidentKey: string;
    readonly release: string;
  };
}

/**
 * The board's side of an accepted proposal. Error watch calls it inside its own transaction, so an
 * implementation must write through the ambient SqlClient for a refused accept to leave no draft.
 */
export class ErrorWatchDrafts extends Context.Service<
  ErrorWatchDrafts,
  {
    readonly createDraft: (
      request: ErrorWatchDraftRequest,
    ) => Effect.Effect<{ readonly draftRequestId: string }, ErrorWatchError>;
  }
>()("t3/factory/errorwatch/ErrorWatchDrafts") {}
