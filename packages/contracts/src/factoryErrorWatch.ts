import * as Schema from "effect/Schema";

import { ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Error watch (M7-1): errors from Sentry or Bugsnag linked to the landed change they may come from,
 * with blame, a proposal and drafts that only a project owner sees and decides.
 */
export const FACTORY_ERROR_WATCH_WS_METHODS = {
  list: "factory.errorWatch.list",
  decide: "factory.errorWatch.decide",
  listDrafts: "factory.errorWatch.listDrafts",
  approveDraft: "factory.errorWatch.approveDraft",
  discardDraft: "factory.errorWatch.discardDraft",
  reopenDraft: "factory.errorWatch.reopenDraft",
} as const;

const Text = Schema.String.check(Schema.isMaxLength(200));

export const FactoryErrorWatchLinkKey = Schema.Struct({
  projectId: ProjectId,
  source: TrimmedNonEmptyString.check(Schema.isMaxLength(40)),
  incidentKey: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  release: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
});
export type FactoryErrorWatchLinkKey = typeof FactoryErrorWatchLinkKey.Type;

export const FactoryErrorWatchEvidence = Schema.Struct({
  name: Schema.String,
  value: Schema.String,
});
export type FactoryErrorWatchEvidence = typeof FactoryErrorWatchEvidence.Type;

export const FactoryErrorWatchChange = Schema.Struct({
  correlationId: Schema.String,
  mergeCommitSha: Schema.String,
  label: Schema.String,
  ownerActorId: Schema.NullOr(Schema.String),
});

/**
 * Only `caused_by` states a cause, and only for high-confidence blame whose change is still on
 * Delivery's landed record. Every other kind is a suggestion or an open question.
 */
export const FactoryErrorWatchBlameView = Schema.Union([
  Schema.TaggedStruct("pending", { headline: Schema.String }),
  Schema.TaggedStruct("unassigned", {
    headline: Schema.String,
    reason: Schema.String,
    evidence: Schema.Array(FactoryErrorWatchEvidence),
  }),
  Schema.TaggedStruct("suggested", {
    headline: Schema.String,
    change: FactoryErrorWatchChange,
    level: Schema.Literals(["high", "medium", "low"]),
    evidence: Schema.Array(FactoryErrorWatchEvidence),
  }),
  Schema.TaggedStruct("caused_by", {
    headline: Schema.String,
    change: FactoryErrorWatchChange,
    level: Schema.Literal("high"),
    evidence: Schema.Array(FactoryErrorWatchEvidence),
  }),
]);
export type FactoryErrorWatchBlameView = typeof FactoryErrorWatchBlameView.Type;

export const FactoryErrorWatchProposalView = Schema.Struct({
  recommended: Schema.Literals(["fix", "revert"]),
  why: Schema.String,
  status: Schema.Literals(["proposed", "accepted", "declined"]),
  acceptedKind: Schema.NullOr(Schema.Literals(["fix", "revert"])),
  draftRequestId: Schema.NullOr(Schema.String),
  decidedBy: Schema.NullOr(Schema.String),
});
export type FactoryErrorWatchProposalView = typeof FactoryErrorWatchProposalView.Type;

export const FactoryErrorWatchItem = Schema.Struct({
  source: Schema.String,
  incidentKey: Schema.String,
  release: Schema.String,
  eventCount: Schema.Number,
  firstSeenAtMs: Schema.Number,
  lastSeenAtMs: Schema.Number,
  incident: Schema.Struct({
    status: Schema.Literals(["open", "resolved"]),
    resolvedAtMs: Schema.NullOr(Schema.Number),
    recurrenceCount: Schema.Number,
    lastRecurredAtMs: Schema.NullOr(Schema.Number),
  }),
  blame: FactoryErrorWatchBlameView,
  proposal: Schema.NullOr(FactoryErrorWatchProposalView),
});
export type FactoryErrorWatchItem = typeof FactoryErrorWatchItem.Type;

export const FactoryErrorWatchListInput = Schema.Struct({ projectId: ProjectId });
export type FactoryErrorWatchListInput = typeof FactoryErrorWatchListInput.Type;

export const FactoryErrorWatchListResult = Schema.Struct({
  items: Schema.Array(FactoryErrorWatchItem),
});
export type FactoryErrorWatchListResult = typeof FactoryErrorWatchListResult.Type;

export const FactoryErrorWatchDecideInput = Schema.Struct({
  ...FactoryErrorWatchLinkKey.fields,
  choice: Schema.Literals(["fix", "revert", "decline", "reopen"]),
  reason: Text,
});
export type FactoryErrorWatchDecideInput = typeof FactoryErrorWatchDecideInput.Type;

/**
 * An approved revert as Delivery's ledger records it, read each time the draft is shown.
 * `canRetry`: approving again resumes the same rollback. `releasableBy`: who can release a held one.
 */
export const FactoryErrorWatchRevertView = Schema.Struct({
  revertId: Schema.String,
  phase: Schema.Literals([
    "unconfirmed",
    "not_created",
    "conflict",
    "held",
    "pr_open",
    "merged",
    "restored",
    "failed",
    "missing",
  ]),
  prNumber: Schema.NullOr(Schema.Number),
  prUrl: Schema.NullOr(Schema.String),
  detail: Schema.NullOr(Schema.String),
  canRetry: Schema.Boolean,
  releasableBy: Schema.NullOr(Schema.Literal("owner")),
});
export type FactoryErrorWatchRevertView = typeof FactoryErrorWatchRevertView.Type;

/**
 * `starting`: an approval claimed it and is handing it to Delivery. `in_delivery`: Delivery holds a
 * rollback record for it; `revert` says what that rollback actually did.
 */
export const FactoryErrorWatchDraftView = Schema.Struct({
  draftId: Schema.String,
  kind: Schema.Literals(["fix", "revert"]),
  title: Schema.String,
  body: Schema.String,
  state: Schema.Literals(["draft", "starting", "in_delivery", "discarded"]),
  requestedBy: Schema.String,
  change: Schema.Struct({ correlationId: Schema.String, mergeCommitSha: Schema.String }),
  incident: Schema.Struct({
    source: Schema.String,
    incidentKey: Schema.String,
    release: Schema.String,
  }),
  decidedBy: Schema.NullOr(Schema.String),
  decidedAtMs: Schema.NullOr(Schema.Number),
  workItemId: Schema.NullOr(Schema.String),
  revert: Schema.NullOr(FactoryErrorWatchRevertView),
  createdAtMs: Schema.Number,
  /** Why approve is not offered (a fix needs a spec approved in chat); null when it is. */
  approveBlocked: Schema.NullOr(Schema.String),
});
export type FactoryErrorWatchDraftView = typeof FactoryErrorWatchDraftView.Type;

export const FactoryErrorWatchListDraftsResult = Schema.Struct({
  drafts: Schema.Array(FactoryErrorWatchDraftView),
});
export type FactoryErrorWatchListDraftsResult = typeof FactoryErrorWatchListDraftsResult.Type;

export const FactoryErrorWatchDraftKey = Schema.Struct({
  projectId: ProjectId,
  draftId: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
});
export type FactoryErrorWatchDraftKey = typeof FactoryErrorWatchDraftKey.Type;

export const FactoryErrorWatchDraftDecisionInput = Schema.Struct({
  ...FactoryErrorWatchDraftKey.fields,
  reason: Text,
});
export type FactoryErrorWatchDraftDecisionInput = typeof FactoryErrorWatchDraftDecisionInput.Type;

export class FactoryErrorWatchError extends Schema.TaggedError<FactoryErrorWatchError>()(
  "FactoryErrorWatchError",
  {
    reason: Schema.Literals(["not_permitted", "not_found", "invalid_state", "store"]),
    message: Schema.String,
  },
) {}
