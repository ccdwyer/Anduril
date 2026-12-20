import {
  FactoryNeedsYou,
  type FactoryEvidenceGetRunReportResult,
  type VerificationArtifact,
  type FactoryIntakeListWorkItemsResult,
  type FactoryWorkItem,
  type FactoryWorkItemOperation,
  type ProjectId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import {
  type BoardLane,
  classifyOperation as classify,
  ticketOperation,
} from "./factoryBoardStatus.ts";

// Match the ledger precision so positive charges remain visible.
export const requestCost = new Intl.NumberFormat(undefined, {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});

export type Ticket = {
  item: FactoryWorkItem;
  operation: FactoryWorkItemOperation | null;
  lane: BoardLane;
  reason: ReturnType<typeof classify>["reason"];
};

export function projectTickets(
  data: FactoryIntakeListWorkItemsResult,
  projectId: ProjectId | undefined,
): Ticket[] {
  const ops = new Map<string, FactoryWorkItemOperation | null>();
  for (const row of data.operations ?? []) {
    if (projectId !== undefined && row.projectId !== projectId) continue;
    ops.set(row.workItemId, ops.has(row.workItemId) ? null : row);
  }
  const tickets: Ticket[] = [];
  const seen = new Set<string>();
  for (const item of data.workItems) {
    if ((projectId !== undefined && item.projectId !== projectId) || seen.has(item.workItemId))
      continue;
    seen.add(item.workItemId);
    const operation = ticketOperation(item, ops.get(item.workItemId) ?? null);
    tickets.push({ item, operation, ...classify(operation) });
  }
  return tickets;
}

export const PAGE = 200;
export type Row = Ticket & { readonly needsYou: FactoryNeedsYou };

// Intake adds `needsYou` to the operation; until then, or from an older server, there is none.
const isNeedsYou = Schema.is(FactoryNeedsYou);
const needsYouOf = (op: Ticket["operation"]) => {
  const value: unknown = op ? (op as { readonly needsYou?: unknown }).needsYou : undefined;
  return isNeedsYou(value) ? value : null;
};

// Rows with a recorded start first, oldest first; the server orders them the same way.
export const bySince = (a: Row, b: Row) =>
  (a.needsYou.sinceMs ?? Infinity) - (b.needsYou.sinceMs ?? Infinity) || 0;

export function inboxRows(data: FactoryIntakeListWorkItemsResult) {
  return projectTickets(data, undefined)
    .flatMap((ticket): Row[] => {
      const needsYou = needsYouOf(ticket.operation);
      return needsYou ? [{ ...ticket, needsYou }] : [];
    })
    .sort(bySince);
}
export function checkReportedProof(
  report: FactoryEvidenceGetRunReportResult,
  artifacts: ReadonlyArray<VerificationArtifact> | undefined,
) {
  // The artifact list can return a newer invalidation than the server-checked report.
  const proofById =
    artifacts && new Map(artifacts.map((artifact) => [artifact.artifactId, artifact]));
  let changed = false;
  const verdicts = report.verdicts.map((record) => {
    if (record.verdict === "blocked") return record;
    let blockedCause = record.blockedCause;
    if (!record.valid || record.invalidatedAtMs !== null) blockedCause = "invalidated";
    else if (!record.executed && record.verdict !== "exception") blockedCause = "no_check_executed";
    else if (
      (!record.artifactIds.length && record.verdict !== "exception") ||
      (proofById &&
        record.artifactIds.some((id) => {
          const proof = proofById.get(id);
          return (
            !proof?.valid ||
            proof.invalidatedAtMs !== null ||
            proof.requestId !== record.requestId ||
            proof.runId !== record.runId ||
            proof.binding.intentRevision !== record.intentRevision ||
            proof.binding.attemptId !== record.attemptId ||
            proof.binding.criterionId !== record.criterionId ||
            proof.binding.headRevision !== record.headRevision ||
            proof.binding.buildId !== record.buildId
          );
        }))
    )
      blockedCause = "missing_artifact";
    if (!blockedCause) return record;
    changed = true;
    return { ...record, verdict: "blocked" as const, blockedCause, observedSummary: "" };
  });
  if (!changed) return report;
  const accounting = {
    ...report.accounting,
    passed: verdicts.filter((record) => record.verdict === "pass").length,
    failed: verdicts.filter((record) => record.verdict === "fail").length,
    excepted: verdicts.filter((record) => record.verdict === "exception").length,
    executed: verdicts.filter(
      (record) => record.valid && record.invalidatedAtMs === null && record.executed,
    ).length,
    blocked: Math.max(
      report.accounting.blocked,
      verdicts.filter((record) => record.verdict === "blocked").length,
    ),
  };
  return { ...report, verdicts, accounting };
}

export function matchesAcceptedChecks({
  criteria,
  verdicts,
  acceptance,
  accounting,
}: FactoryEvidenceGetRunReportResult) {
  const reviewed = new Set(verdicts.map((record) => record.criterionId));
  const passed = verdicts.filter((record) => record.verdict === "pass").length;
  const executed = verdicts.filter((record) => record.executed).length;
  return (
    acceptance.blockingReasons.length === 0 &&
    reviewed.size > 0 &&
    reviewed.size === verdicts.length &&
    reviewed.size === criteria.length &&
    criteria.every(
      (criterion) =>
        criterion.requestId === acceptance.requestId &&
        criterion.intentRevision === acceptance.intentRevision &&
        reviewed.delete(criterion.criterionId),
    ) &&
    [accounting, acceptance.accounting ?? accounting].every(
      (counts) =>
        counts.total === verdicts.length &&
        counts.failed === 0 &&
        counts.blocked === 0 &&
        counts.executed === executed &&
        counts.passed === passed &&
        counts.excepted === verdicts.length - passed,
    )
  );
}

export const inboxKind = {
  hold: msg("Hold"),
  blocked: msg("Blocked command"),
  stop: msg("Work restarted after Stop"),
  approval: msg("Approval requested"),
  budget: msg("Budget hold"),
  charge: msg("Budget charge pending"),
};

export function reconcileLabel(operation: Ticket["operation"]) {
  switch (operation?.dispatchHold) {
    case "review_builds":
    case "review_started":
    case "second_review":
      return msg("Second review on hold");
    case "debit_pending":
      return inboxKind.charge;
    case "outcome_unknown":
      return msg("Provider result unconfirmed");
    default:
      return msg("Could not resume after review");
  }
}
