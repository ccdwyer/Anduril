import * as Schema from "effect/Schema";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { FactoryRequestId } from "@t3tools/contracts";
import { ReadOnlyRecoveryGuardPort } from "../ops/backup/ReadOnlyRecoveryGuardPort.ts";
import { applyLocalCheckout, CheckoutRefusal, isCheckoutRefusal } from "./LocalCheckout.ts";
import {
  GitHubPrDeliveryError,
  candidateMatchesExecution,
  type DeliverMergedPrInput,
  type EligibilityCheckResult,
} from "./GitHubPrDeliveryModel.ts";
import { resolveServerProjectWorkspaceBinding } from "./ProjectWorkspaceBinding.ts";

const refused = (message: string) =>
  new GitHubPrDeliveryError({ reason: "eligibility_failed", message });
const changed = "This build or its approval changed. Refresh and review the latest build.";
const unknown = "Delivery could not be confirmed. Check your project files before trying again.";

const intentCodec = Schema.fromJsonString(
  Schema.Struct({
    repoPath: Schema.String,
    baseBranch: Schema.String,
    baseSha: Schema.String,
    headSha: Schema.String,
    decisionId: Schema.String,
    candidateId: Schema.String,
    buildId: Schema.String,
    revision: Schema.Number,
  }),
);
type Intent = typeof intentCodec.Type;
const encodeIntent = Schema.encodeEffect(intentCodec);
const finish = Effect.fn("LocalDelivery.finish")(function* (
  sql: SqlClient.SqlClient,
  id: string,
  intent: Intent,
  raw: string,
  recover: boolean,
) {
  const result = yield* Effect.tryPromise({
    try: () => applyLocalCheckout(intent, recover),
    catch: (error) =>
      isCheckoutRefusal(error) ? error : new CheckoutRefusal({ message: unknown, uncertain: true }),
  }).pipe(Effect.result);
  if (result._tag === "Failure") {
    const { message, uncertain } = result.failure;
    yield* sql`UPDATE factory_execution_correlations SET local_delivery=${recover || uncertain ? raw : null},local_delivery_issue=${message}
      WHERE correlation_id=${id} AND local_delivery=${raw}`;
    return message;
  }
  if (result.success === "cancelled") {
    yield* sql`UPDATE factory_execution_correlations SET local_delivery=NULL,local_delivery_issue=NULL
      WHERE correlation_id=${id} AND local_delivery=${raw}`;
    return null;
  }
  const now = yield* Clock.currentTimeMillis;
  const rows =
    yield* sql`UPDATE factory_execution_correlations SET status='merged',merge_commit_sha=${intent.headSha},
    landed_base_sha=${intent.baseSha},local_delivery_issue=NULL,updated_at_ms=${now}
    WHERE correlation_id=${id} AND local_delivery=${raw} RETURNING correlation_id`;
  return rows.length === 1 ? null : unknown;
});

export const deliverLocal = Effect.fn("LocalDelivery.deliver")(function* (
  sql: SqlClient.SqlClient,
  input: DeliverMergedPrInput,
  eligible: Effect.Effect<EligibilityCheckResult, GitHubPrDeliveryError>,
) {
  const id = input.correlationId;
  const read = Effect.gen(function* () {
    const { correlation: c, manifest: m } = yield* eligible;
    if (
      !c.repoPath ||
      !c.baseSha ||
      !c.baseBranch ||
      c.repo ||
      c.prNumber !== null ||
      c.prUrl ||
      c.pendingDelivery ||
      c.mergeCommitSha ||
      c.status === "merged" ||
      !candidateMatchesExecution(m, c) ||
      m.branchName === c.baseBranch ||
      !input.checkAccess
    )
      return yield* refused(changed);
    yield* input.checkAccess(c);
    return {
      repoPath: c.repoPath,
      baseSha: c.baseSha,
      baseBranch: c.baseBranch,
      headSha: m.headSha,
      decisionId: input.decisionId,
      candidateId: m.candidateId,
      buildId: m.buildId,
      revision: c.intentRevision,
    };
  });
  const intent = yield* read;
  const raw = yield* encodeIntent(intent);
  const claim =
    yield* sql`UPDATE factory_execution_correlations SET local_delivery=${raw},local_delivery_issue=NULL
    WHERE correlation_id=${id} AND status<>'merged' AND pr_number IS NULL AND pending_delivery IS NULL
      AND (local_delivery IS NULL OR local_delivery=${raw}) RETURNING correlation_id`;
  if (!claim.length) return yield* refused(changed);
  // Take the SQLite writer lock before rereading approvals. The intent above must survive
  // a process exit even if the transaction that writes the receipt never commits.
  const issue = yield* sql.withTransaction(
    Effect.gen(function* () {
      const locked = yield* sql`UPDATE factory_execution_correlations SET local_delivery=${raw}
      WHERE correlation_id=${id} AND local_delivery=${raw} AND status<>'merged' RETURNING correlation_id`;
      if (!locked.length) return changed;
      const fresh = yield* Effect.result(read);
      if (fresh._tag === "Failure" || (yield* encodeIntent(fresh.success)) !== raw) {
        yield* sql`UPDATE factory_execution_correlations SET local_delivery=NULL WHERE correlation_id=${id} AND local_delivery=${raw}`;
        return changed;
      }
      return yield* finish(sql, id, intent, raw, false);
    }),
  );
  if (issue) return yield* refused(issue);
});

export const recoverLocalDeliveries = Effect.fn("LocalDelivery.recover")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const guard = yield* ReadOnlyRecoveryGuardPort;
  const pending = yield* sql<{
    correlation_id: string;
  }>`SELECT correlation_id FROM factory_execution_correlations
    WHERE local_delivery IS NOT NULL AND status<>'merged'`;
  for (const { correlation_id: id } of pending) {
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [row] = yield* sql<{
            local_delivery: string;
            project_id: string;
            request_id: string;
            repo_path: string;
            base_branch: string;
            base_sha: string;
          }>`
        UPDATE factory_execution_correlations SET local_delivery=local_delivery
        WHERE correlation_id=${id} AND status<>'merged' AND local_delivery IS NOT NULL
          AND pr_number IS NULL AND repo IS NULL AND pending_delivery IS NULL
        RETURNING local_delivery,project_id,request_id,repo_path,base_branch,base_sha`;
          if (
            !row ||
            !(yield* guard.assertWriteAllowed(FactoryRequestId.make(row.request_id))).allowed
          )
            return;
          const binding = yield* resolveServerProjectWorkspaceBinding(
            row.project_id,
            Option.some(sql),
          );
          const intent = yield* Schema.decodeEffect(intentCodec)(row.local_delivery);
          if (
            !binding ||
            binding.requiresConfirmation ||
            binding.repo ||
            binding.repoPath !== row.repo_path ||
            binding.baseBranch !== row.base_branch ||
            intent.repoPath !== row.repo_path ||
            intent.baseBranch !== row.base_branch ||
            intent.baseSha !== row.base_sha
          )
            return;
          yield* finish(sql, id, intent, row.local_delivery, true);
        }),
      )
      .pipe(Effect.catchCause(() => Effect.logWarning("factory.local-delivery.recovery-failed")));
  }
});
