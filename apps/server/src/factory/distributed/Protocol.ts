import * as Schema from "effect/Schema";

const id = Schema.NonEmptyString.check(
  Schema.isMaxLength(512),
  Schema.isPattern(/^[^\p{Cc}\s]+$/u),
  Schema.makeFilter((text) => text.isWellFormed()),
);
const digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const version = Schema.Int.check(Schema.isGreaterThan(0));
export const JobSpec = Schema.Struct({
  jobId: id,
  projectId: id,
  requestId: id,
  runId: id,
  stepId: id,
  actionId: id,
  contentSha256: digest,
  revision: Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)),
  capability: id,
  version,
  timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 900000 })),
});
export type JobSpec = typeof JobSpec.Type;
const model = Schema.NonEmptyString.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/));
const tokens = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100_000_000 }));
export const ReviewInput = Schema.Struct({
  model,
  prompt: Schema.NonEmptyString.check(
    Schema.isMaxLength(32000),
    Schema.makeFilter((text) => text.isWellFormed() && text.trim().length > 0),
  ),
  workerId: id,
});
export type ReviewInput = typeof ReviewInput.Type;
export const ReviewResult = Schema.Struct({
  patch: Schema.optionalKey(
    Schema.NonEmptyString.check(
      Schema.isMaxLength(262144),
      Schema.makeFilter(
        (text) => text.isWellFormed() && new TextEncoder().encode(text).length <= 262144,
      ),
    ),
  ),
  text: Schema.NonEmptyString.check(
    Schema.isMaxLength(16000),
    Schema.makeFilter((text) => text.isWellFormed() && text.trim().length > 0),
  ),
  usage: Schema.Struct({ inputTokens: tokens, outputTokens: tokens, cachedInputTokens: tokens }),
}).check(
  Schema.makeFilter(
    ({ usage }) =>
      usage.inputTokens > 0 &&
      usage.outputTokens > 0 &&
      usage.cachedInputTokens <= usage.inputTokens,
  ),
);
export type ReviewResult = typeof ReviewResult.Type;
export const ActionPin = Schema.Struct({
  projectId: id,
  actionId: id,
  contentSha256: digest,
  version,
  capabilities: Schema.Array(id),
  model: Schema.optionalKey(model),
});
export type ActionPin = typeof ActionPin.Type;
export const WorkerOffer = Schema.Struct({
  workerId: id,
  slots: Schema.Int.check(Schema.isGreaterThan(0)),
  actions: Schema.Array(ActionPin),
});
export type WorkerOffer = typeof WorkerOffer.Type;
export const Receipt = Schema.Struct({
  ok: Schema.Boolean,
  exitCode: Schema.NullOr(Schema.Int),
  outputSha256: digest,
  review: Schema.optionalKey(ReviewResult),
}).check(Schema.makeFilter((r) => r.ok === (r.exitCode === 0)));
export type Receipt = typeof Receipt.Type;
export const Claim = Schema.Struct({
  job: JobSpec,
  leaseToken: id,
  leaseUntilMs: Schema.Int,
  leaseDurationMs: Schema.Int,
  review: Schema.optionalKey(Schema.Struct({ model, prompt: ReviewInput.fields.prompt })),
});
export type Claim = typeof Claim.Type;
// Snapshot problems a worker reports instead of a verdict. Nothing ran.
export const IndeterminateReason = Schema.Literals([
  "snapshot_integrity",
  "snapshot_too_large",
  "snapshot_missing",
]);
export type IndeterminateReason = typeof IndeterminateReason.Type;
// Why a worker could not run a check. Never for an agent, whose start may be billed.
export const CheckNotRunReason = Schema.Literals([
  "check_changed",
  "source_unavailable",
  "source_refused",
  "worker_problem",
  "check_not_started",
  "check_tool_missing",
]);
export type CheckNotRunReason = typeof CheckNotRunReason.Type;
// The worker reads this from output the checked code can write, so only a plain file name passes.
export const ProgramName = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._+@-]{0,63}$/),
);
export const JobView = Schema.Struct({
  job: JobSpec,
  state: Schema.Literals(["queued", "running", "passed", "failed", "cancelled", "indeterminate"]),
  workerId: Schema.NullOr(id),
  receipt: Schema.NullOr(Receipt),
  indeterminateReason: Schema.optionalKey(IndeterminateReason),
  checkNotRun: Schema.optionalKey(
    Schema.Struct({ reason: CheckNotRunReason, program: Schema.optionalKey(ProgramName) }),
  ),
  createdAtMs: Schema.Int,
  updatedAtMs: Schema.Int,
});
export type JobView = typeof JobView.Type;
