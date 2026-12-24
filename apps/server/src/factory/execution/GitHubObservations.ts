import type { FactoryGitHubObservation } from "@t3tools/contracts/factoryExecution";
import type { ExecutionCorrelationRecord } from "./ExecutionLedgerStore.ts";

// Only the RPC read model consumes this. Delivery always reads GitHub.
export const makeGitHubObservations = () => {
  const rows = new Map<string, { key: string; value: FactoryGitHubObservation }>();
  const key = (row: ExecutionCorrelationRecord) =>
    JSON.stringify([
      row.projectId,
      row.requestId,
      row.prHost,
      row.repo,
      row.prNumber,
      row.prUrl,
      row.prHeadSha,
      row.status,
      row.repairReason,
      row.pendingDelivery,
    ]);
  const read = (row: ExecutionCorrelationRecord) => {
    const entry = rows.get(row.correlationId);
    return entry?.key === key(row) ? entry.value : undefined;
  };
  const put = (row: ExecutionCorrelationRecord, value: FactoryGitHubObservation) => {
    if (!row.prNumber || !row.prHeadSha) return;
    rows.delete(row.correlationId);
    if (rows.size >= 500) rows.delete(rows.keys().next().value!);
    rows.set(row.correlationId, { key: key(row), value });
  };
  return {
    read,
    change(before: ExecutionCorrelationRecord, after: ExecutionCorrelationRecord) {
      if (key(before) !== key(after)) rows.delete(before.correlationId);
    },
    success(
      row: ExecutionCorrelationRecord,
      checkedAt: number,
      names?: {
        readonly checks?: readonly string[] | undefined;
        readonly reviewers?: readonly string[] | undefined;
      },
    ) {
      put(row, {
        checkedAt,
        failed: false,
        checks: names?.checks ?? [],
        reviewers: names?.reviewers ?? [],
      });
    },
    failed(
      row: ExecutionCorrelationRecord,
      previous = read(row),
      landing?: FactoryGitHubObservation["landing"],
    ) {
      put(row, {
        checkedAt: null,
        checks: [],
        reviewers: [],
        ...previous,
        failed: true,
        ...(landing ? { landing } : {}),
      });
    },
  };
};
