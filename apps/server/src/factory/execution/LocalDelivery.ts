import * as Schema from "effect/Schema";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { type FactoryWorkItem, nextIntakeRestartKey } from "@t3tools/contracts/factoryIntake";
import { CHAT_RELEASE_DECISION_SUFFIX } from "@t3tools/contracts/factoryRoles";
import { nameWorkItems } from "../intake/core/RequestName.ts";
import { ReadOnlyRecoveryGuardPort } from "../ops/backup/ReadOnlyRecoveryGuardPort.ts";
import { localDeliveryIntent } from "./LocalDeliveryIntent.ts";
import type { ExecutionCorrelationRecord, ExecutionLedgerStore } from "./ExecutionLedgerStore.ts";
import {
  createLocalUndo,
  localUndoPaths,
  conflictingLocalTip,
  prepareLocalCheckout,
  undoBranchMoved,
  CheckoutRefusal,
  isCheckoutRefusal,
} from "./LocalCheckout.ts";
import {
  GitHubPrDeliveryError,
  candidateMatchesExecution,
  type DeliverMergedPrInput,
  type EligibilityCheckResult,
} from "./GitHubPrDeliveryModel.ts";
import { resolveServerProjectWorkspaceBinding } from "./ProjectWorkspaceBinding.ts";

export const movedLocalBase = Effect.fn("LocalDelivery.movedBase")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  candidateId: string,
) {
  const rows = yield* sql<{
    previousKey: string | null;
    currentKey: string | null;
    intake: string | null;
    settled: number;
    superseded: number;
    repoPath: string;
    baseBranch: string;
    baseSha: string;
    headSha: string;
    workItemId: string | null;
  }>`
    SELECT c.repo_path AS repoPath, c.base_branch AS baseBranch, m.base_sha AS baseSha, m.head_sha AS headSha,
      s.idempotency_key AS previousKey, w.idempotency_key AS currentKey, o.status AS intake,
      c.status='superseded' AS superseded,
      (SELECT action FROM factory_intake_settlements WHERE outbox_id=o.outbox_id ORDER BY revision DESC LIMIT 1) IS 'settle' AS settled,
      CASE WHEN c.status='completed' AND s.status='completed' AND o.status='dispatched'
        AND o.dispatched_run_id=s.run_id
        AND w.source='manual' AND json_type(o.payload_json,'$.reviewCorrection') IS NULL AND j.status IN ('verified','project_checks_passed')
        AND NOT EXISTS (SELECT 1 FROM factory_feature_runs f WHERE f.request_id=c.request_id AND f.retired=0)
        AND EXISTS (SELECT 1 FROM factory_steering_decisions d WHERE d.request_id=c.request_id
          AND d.decision_id='gate:'||m.run_id||${CHAT_RELEASE_DECISION_SUFFIX} AND d.action='approve' AND d.superseded_by IS NULL AND d.card_json->>'$.binding.headRevision'=m.head_sha
          AND d.card_json->>'$.binding.build'=m.build_id)
        THEN w.work_item_id END AS workItemId
    FROM factory_candidate_manifests m JOIN factory_execution_correlations c ON c.correlation_id=m.correlation_id
      AND c.interpreted_run_id=m.run_id AND m.base_sha=c.base_sha AND m.request_id=c.request_id
    JOIN factory_candidate_jobs j ON j.candidate_id=m.candidate_id AND j.intent_revision=c.intent_revision
    LEFT JOIN factory_workflow_starter_runs s ON s.run_id=c.outer_run_id AND s.project_id=c.project_id
    LEFT JOIN factory_work_items w ON w.request_id=c.request_id AND w.project_id=c.project_id
      AND (c.status='superseded' OR w.idempotency_key=s.idempotency_key)
    LEFT JOIN factory_intake_outbox o ON o.work_item_id=w.work_item_id AND o.project_id=w.project_id AND o.idempotency_key=w.idempotency_key
    WHERE m.candidate_id=${candidateId} AND c.project_id=${projectId} AND c.repo IS NULL AND c.repo_path IS NOT NULL
      AND c.base_branch IS NOT NULL AND c.local_delivery IS NULL AND c.pending_delivery IS NULL
      AND c.pr_number IS NULL AND c.merge_commit_sha IS NULL
      AND NOT EXISTS (SELECT 1 FROM factory_candidate_manifests n WHERE n.correlation_id=c.correlation_id
        AND n.candidate_id<>m.candidate_id AND n.created_at_ms>=m.created_at_ms)`;
  // Until dispatch, the correlation still points at the previous run but intake has advanced its key.
  const row = rows.find(
    (r) => !r.superseded || (r.previousKey && r.currentKey === nextIntakeRestartKey(r.previousKey)),
  );
  if (!row) return;
  if (row.superseded) {
    if (!row.intake) return;
    const restartStatus = row.settled
      ? ("settled" as const)
      : row.intake === "failed"
        ? ("start_failed" as const)
        : ("queued" as const);
    return { workItemId: null, title: null, restartStatus };
  }
  const binding = yield* resolveServerProjectWorkspaceBinding(projectId, Option.some(sql));
  if (
    !binding ||
    binding.requiresConfirmation ||
    binding.repo ||
    binding.repoPath !== row.repoPath ||
    binding.baseBranch !== row.baseBranch
  )
    return;
  const tip = yield* Effect.promise(() => conflictingLocalTip(row).catch(() => undefined));
  if (!tip) return;
  const added = yield* sql<Pick<FactoryWorkItem, "idempotencyKey" | "source" | "redactedSummary">>`
    SELECT w.idempotency_key AS idempotencyKey,w.source,w.redacted_summary AS redactedSummary FROM factory_execution_correlations c
    JOIN factory_work_items w ON w.project_id=c.project_id AND w.request_id=c.request_id
    WHERE c.project_id=${projectId} AND c.status='merged' AND c.local_delivery IS NOT NULL
      AND c.merge_commit_sha=${tip} AND c.base_branch=${row.baseBranch} LIMIT 1`;
  const title = (yield* nameWorkItems(sql, added))[0]?.name ?? null;
  if (row.settled) return { workItemId: null, title, restartStatus: "settled" as const };
  return { workItemId: row.workItemId, title };
});

const refused = (message: string) =>
  new GitHubPrDeliveryError({ reason: "eligibility_failed", message });
const changed = "This build or its approval changed. Refresh and review the latest build.";
const unknown = "Delivery could not be confirmed. Check your project files before trying again.";

type Intent = typeof localDeliveryIntent.Type;
const encodeIntent = Schema.encodeEffect(localDeliveryIntent);
const prepare = (intent: Intent, undo: "new" | "pending" = "pending") =>
  Effect.tryPromise({
    try: () => prepareLocalCheckout({ ...intent, ...intent.undo }, intent.undo ? undo : undefined),
    catch: (error) => refused(isCheckoutRefusal(error) ? error.message : unknown),
  });
type Prepared = Awaited<ReturnType<typeof prepareLocalCheckout>>;
const originalReceipt = ({ undo: _undo, ...original }: Intent) => encodeIntent(original);
const finish = Effect.fn("LocalDelivery.finish")(function* (
  sql: SqlClient.SqlClient,
  id: string,
  intent: Intent,
  raw: string,
  checkout: Prepared,
  mode: "recover" | "retry" | "add",
) {
  const result = yield* Effect.tryPromise({
    try: async () => {
      const first = await checkout(mode !== "add");
      return mode === "retry" && first === "cancelled" ? checkout(false) : first;
    },
    catch: (error) =>
      isCheckoutRefusal(error) ? error : new CheckoutRefusal({ message: unknown, uncertain: true }),
  }).pipe(Effect.result);
  if (result._tag === "Failure") {
    const { message, uncertain } = result.failure;
    yield* sql`UPDATE factory_execution_correlations SET local_delivery=${mode !== "add" || uncertain ? raw : intent.undo ? yield* originalReceipt(intent) : null},local_delivery_issue=${message}
      WHERE correlation_id=${id} AND local_delivery=${raw}`;
    return message;
  }
  if (result.success === "cancelled" || result.success === "superseded") {
    yield* sql`UPDATE factory_execution_correlations SET local_delivery=${intent.undo ? yield* originalReceipt(intent) : null},local_delivery_issue=NULL
      WHERE correlation_id=${id} AND local_delivery=${raw}`;
    return result.success === "superseded" && mode === "retry" ? undoBranchMoved : null;
  }
  const now = yield* Clock.currentTimeMillis;
  if (intent.undo) {
    const receipt = yield* encodeIntent({ ...intent, undo: { ...intent.undo, completed: true } });
    const saved =
      yield* sql`UPDATE factory_execution_correlations SET local_delivery=${receipt},local_delivery_issue=NULL,updated_at_ms=${now}
      WHERE correlation_id=${id} AND local_delivery=${raw} AND status='merged' RETURNING correlation_id`;
    return saved.length === 1 ? null : unknown;
  }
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
  const checkout = yield* prepare(intent);
  const [prior] = yield* sql<{
    local_delivery: string | null;
  }>`SELECT local_delivery FROM factory_execution_correlations WHERE correlation_id=${id}`;
  const pending = prior?.local_delivery ?? null;
  // A new verified candidate supersedes an abandoned intent. The checkout still refuses
  // overlapping files left by the prior attempt, and the CAS cannot displace a concurrent claim.
  const claim =
    yield* sql`UPDATE factory_execution_correlations SET local_delivery=${raw},local_delivery_issue=NULL
    WHERE correlation_id=${id} AND status NOT IN ('merged','superseded','cancelled') AND pr_number IS NULL AND pending_delivery IS NULL
      AND interpreted_run_id=(SELECT run_id FROM factory_candidate_manifests WHERE candidate_id=${intent.candidateId})
      AND local_delivery IS ${pending} AND intent_revision=${intent.revision} AND base_sha=${intent.baseSha} RETURNING correlation_id`;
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
      return yield* finish(sql, id, intent, raw, checkout, pending === raw ? "retry" : "add");
    }),
  );
  if (issue) return yield* refused(issue);
});

export const recoverLocalDeliveries = Effect.fn("LocalDelivery.recover")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const guard = yield* ReadOnlyRecoveryGuardPort;
  const pending = yield* sql<{
    correlation_id: string;
    local_delivery: string;
    project_id: string;
    request_id: string;
  }>`SELECT correlation_id,local_delivery,project_id,request_id FROM factory_execution_correlations
    WHERE local_delivery IS NOT NULL AND (status<>'merged' OR CASE WHEN json_valid(local_delivery) THEN json_extract(local_delivery,'$.undo.completed')=0 END) AND pr_number IS NULL AND repo IS NULL AND pending_delivery IS NULL`;
  for (const row of pending) {
    yield* Effect.gen(function* () {
      const { correlation_id: id, local_delivery: raw } = row;
      const intent = yield* Schema.decodeEffect(localDeliveryIntent)(raw);
      if (intent.undo?.completed) return;
      const allowed = Effect.gen(function* () {
        if (!(yield* guard.assertWriteAllowed(FactoryRequestId.make(row.request_id))).allowed)
          return false;
        const binding = yield* resolveServerProjectWorkspaceBinding(
          row.project_id,
          Option.some(sql),
        );
        return (
          binding &&
          !binding.requiresConfirmation &&
          !binding.repo &&
          binding.repoPath === intent.repoPath &&
          binding.baseBranch === intent.baseBranch
        );
      });
      if (!(yield* allowed)) return;
      const prepared = yield* Effect.result(prepare(intent));
      if (prepared._tag === "Failure") {
        yield* sql`UPDATE factory_execution_correlations SET local_delivery_issue=${prepared.failure.message}
          WHERE correlation_id=${id} AND local_delivery=${raw}`;
        return;
      }
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const locked =
            yield* sql`UPDATE factory_execution_correlations SET local_delivery=local_delivery
          WHERE correlation_id=${id} AND (CASE WHEN ${Number(!!intent.undo)} THEN status='merged' AND merge_commit_sha=${intent.headSha} AND landed_base_sha=${intent.baseSha} ELSE status<>'merged' END) AND local_delivery=${raw}
            AND project_id=${row.project_id} AND request_id=${row.request_id} AND repo_path=${intent.repoPath}
            AND base_branch=${intent.baseBranch} AND base_sha=${intent.baseSha}
            AND pr_number IS NULL AND repo IS NULL AND pending_delivery IS NULL RETURNING correlation_id`;
          if (!locked.length || !(yield* allowed)) return;
          yield* finish(sql, id, intent, raw, prepared.success, "recover");
        }),
      );
    }).pipe(Effect.catchCause(() => Effect.logWarning("factory.local-delivery.recovery-failed")));
  }
});

const receiptFor = Effect.fn("LocalDelivery.receiptFor")(function* (
  sql: SqlClient.SqlClient,
  c: ExecutionCorrelationRecord,
  viewOnly = false,
) {
  const [row] = yield* sql<{
    local_delivery: string;
  }>`SELECT local_delivery FROM factory_execution_correlations
    WHERE correlation_id=${c.correlationId} AND project_id=${c.projectId} AND request_id=${c.requestId}
    AND status='merged' AND repo IS NULL AND pr_number IS NULL AND pending_delivery IS NULL AND local_delivery IS NOT NULL`;
  if (!row) return yield* refused(changed);
  const receipt = yield* Schema.decodeEffect(localDeliveryIntent)(row.local_delivery, {
    onExcessProperty: "error",
  });
  if (
    (receipt.repoPath !== c.repoPath &&
      !(viewOnly && receipt.undo?.completed && receipt.repoPath === "" && c.repoPath === null)) ||
    receipt.baseBranch !== c.baseBranch ||
    receipt.revision !== c.intentRevision ||
    receipt.headSha !== c.mergeCommitSha ||
    receipt.baseSha !== c.baseSha ||
    receipt.baseSha !== c.landedBaseSha
  )
    return yield* refused(changed);
  return { raw: row.local_delivery, receipt };
});

export const localUndoView = Effect.fn("LocalDelivery.undoView")(
  function* (sql: SqlClient.SqlClient, c: ExecutionCorrelationRecord) {
    const { receipt } = yield* receiptFor(sql, c, true);
    if (receipt.undo?.completed) return { completed: true, title: "", paths: [] };
    const binding = yield* resolveServerProjectWorkspaceBinding(c.projectId, Option.some(sql));
    if (
      !binding ||
      binding.requiresConfirmation ||
      binding.repo ||
      binding.repoPath !== receipt.repoPath ||
      binding.baseBranch !== receipt.baseBranch
    )
      return yield* refused(changed);
    const [item] = yield* sql<{
      title: string;
    }>`SELECT redacted_summary AS title FROM factory_work_items WHERE project_id=${c.projectId} AND request_id=${c.requestId} LIMIT 1`;
    const paths = yield* Effect.tryPromise({
      try: () => localUndoPaths(receipt),
      catch: (error) => refused(isCheckoutRefusal(error) ? error.message : unknown),
    });
    return { completed: false, title: item?.title ?? "", paths };
  },
  Effect.catch((error) =>
    Effect.succeed({
      completed: false,
      title: "",
      paths: [],
      issue: error._tag === "GitHubPrDeliveryError" ? error.message : unknown,
    }),
  ),
);

export const undoLocal = Effect.fn("LocalDelivery.undo")(function* (
  sql: SqlClient.SqlClient,
  ledger: ExecutionLedgerStore["Service"],
  guard: ReadOnlyRecoveryGuardPort["Service"],
  input: DeliverMergedPrInput,
  paths: readonly string[],
) {
  const id = input.correlationId;
  const read = Effect.gen(function* () {
    const current = yield* ledger.getCorrelationById(id);
    if (Option.isNone(current) || !input.checkAccess || !input.humanDelivery)
      return yield* refused(changed);
    const c = current.value;
    yield* input.checkAccess(c);
    const access = yield* guard.assertWriteAllowed(FactoryRequestId.make(c.requestId));
    if (!access.allowed)
      return yield* refused(
        access.reason ?? "This project is read-only. Try again after recovery.",
      );
    const saved = yield* receiptFor(sql, c);
    const r = saved.receipt;
    if (
      r.decisionId !== input.decisionId ||
      r.headSha !== input.expectedHeadSha ||
      r.buildId !== input.expectedBuildId ||
      r.revision !== input.expectedIntentRevision
    )
      return yield* refused(changed);
    return saved;
  });
  const { raw, receipt } = yield* read;
  const undo = yield* Effect.tryPromise({
    try: async () => {
      if (!receipt.undo) return createLocalUndo(receipt, paths);
      await localUndoPaths(receipt, paths);
      return receipt.undo;
    },
    catch: (error) => refused(isCheckoutRefusal(error) ? error.message : unknown),
  });
  if (receipt.undo?.completed) return;
  const intent = {
    ...receipt,
    undo: { baseSha: undo.baseSha, headSha: undo.headSha, completed: false },
  };
  const pending = yield* encodeIntent(intent);
  const checkout = yield* prepare(intent, receipt.undo ? "pending" : "new");
  const claim =
    yield* sql`UPDATE factory_execution_correlations SET local_delivery=${pending},local_delivery_issue=NULL
    WHERE correlation_id=${id} AND status='merged' AND local_delivery=${raw} RETURNING correlation_id`;
  if (!claim.length) return yield* refused(changed);
  const issue = yield* sql.withTransaction(
    Effect.gen(function* () {
      const locked =
        yield* sql`UPDATE factory_execution_correlations SET local_delivery=local_delivery
      WHERE correlation_id=${id} AND local_delivery=${pending} AND status='merged' RETURNING correlation_id`;
      if (!locked.length) return changed;
      const fresh = yield* Effect.result(read);
      if (fresh._tag === "Failure" || fresh.success.raw !== pending) {
        yield* sql`UPDATE factory_execution_correlations SET local_delivery=${raw} WHERE correlation_id=${id} AND local_delivery=${pending}`;
        return changed;
      }
      return yield* finish(sql, id, intent, pending, checkout, receipt.undo ? "retry" : "add");
    }),
  );
  if (issue) return yield* refused(issue);
});
