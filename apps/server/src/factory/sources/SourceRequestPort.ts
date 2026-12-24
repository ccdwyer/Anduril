import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** not_permitted is final and never retried; unavailable means try again later. */
export class SourceRequestPortError extends Schema.TaggedError<SourceRequestPortError>()(
  "SourceRequestPortError",
  {
    reason: Schema.Literals(["not_permitted", "unavailable"]),
    message: Schema.String,
  },
) {}

export class SourceRequestStale extends Schema.TaggedError<SourceRequestStale>()(
  "SourceRequestStale",
  { current: Schema.Number },
) {}

/** What the source asked for, as recorded at intake (redacted). */
export interface SourceIntent {
  readonly title: string | null;
  readonly body: string;
  readonly sourceUrl: string | null;
}

/**
 * How Sources reaches request intake (M1). Sources decides when a request opens or its scope
 * changes; the implementation owns the request, its spec and its approvals.
 */
export class SourceRequestPort extends Context.Service<
  SourceRequestPort,
  {
    /**
     * Opens the request for a source thread, owned by the member who opened the thread. Idempotent
     * by requestId: a repeat returns the request's current intent revision and changes nothing.
     */
    readonly openRequest: (input: {
      readonly projectId: ProjectId;
      readonly requestId: string;
      readonly actorId: string;
      readonly intent: SourceIntent;
    }) => Effect.Effect<{ readonly intentRevision: number }, SourceRequestPortError>;
    /**
     * Stores a new version and advances the revision, staling older approvals; never edits in
     * place. Idempotent by commandId, checked before expectedIntentRevision. An unchanged intent
     * may return the current revision without advancing.
     */
    readonly reviseIntent: (input: {
      readonly projectId: ProjectId;
      readonly requestId: string;
      readonly actorId: string;
      readonly expectedIntentRevision: number;
      readonly intent: SourceIntent;
      readonly reason: string;
      readonly commandId: string;
    }) => Effect.Effect<
      { readonly intentRevision: number },
      SourceRequestPortError | SourceRequestStale
    >;
  }
>()("t3/factory/sources/SourceRequestPort") {}
