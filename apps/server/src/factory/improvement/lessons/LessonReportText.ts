import { MIN_INDEPENDENT_RUNS } from "./LessonCandidates.ts";
import type { LessonReport } from "./LessonService.ts";

const DROP_LABELS: Record<string, string> = {
  other_project: "belongs to another project",
  unlinked: "missing the failing head, the fix or the passing rerun",
  classifier_error: "classifier failed, so it was dropped",
  no_verdict: "classifier gave no verdict, so it was dropped",
  not_reusable: "not reusable",
  widens_authority: "would widen a builder's authority or loosen a check",
  run_cap: "too many observations from one run",
  repeat_in_run: "repeats a lesson already counted for that run",
};

/** Plain-text dry-run report for the project owner. */
export const formatLessonReport = (report: LessonReport): string => {
  const lines = [`Builder lessons for project ${report.projectId} (dry run, nothing changed)`, ""];
  const ready = report.groups.filter((group) => group.ready);
  lines.push(
    `Candidates: ${report.groups.length} (${ready.length} with ${MIN_INDEPENDENT_RUNS}+ independent runs). Dropped observations: ${report.dropped.length}. Stored lessons: ${report.lessons.length}.`,
  );
  for (const group of report.groups) {
    lines.push(
      "",
      `[${group.status}] ${group.text}`,
      `  failure: ${group.signature}`,
      `  independent runs: ${group.independentRuns}${group.ready ? " (ready to propose)" : ` (needs ${MIN_INDEPENDENT_RUNS})`}`,
    );
    for (const observation of group.observations) {
      lines.push(
        `  - ${observation.sourceKind}: run ${observation.failingRunId} failed at ${observation.failingHeadSha.slice(0, 12)}, fixed by ${observation.correctiveHeadSha.slice(0, 12)}, passed in run ${observation.passingRunId}`,
      );
    }
  }
  if (report.dropped.length > 0) {
    lines.push("", "Dropped:");
    for (const item of report.dropped) {
      const label = DROP_LABELS[item.reason] ?? item.reason;
      lines.push(
        `  - run ${item.observation.failingRunId}: ${label}${item.detail ? ` (${item.detail})` : ""}`,
      );
    }
  }
  const stored = report.lessons.filter((lesson) => lesson.status !== "proposed");
  if (stored.length > 0) {
    lines.push("", "Decided lessons:");
    for (const lesson of stored) {
      lines.push(
        `  - [${lesson.status}] ${lesson.text}${lesson.flaggedReason ? ` (${lesson.flaggedReason})` : ""}`,
      );
    }
  }
  return lines.join("\n");
};
