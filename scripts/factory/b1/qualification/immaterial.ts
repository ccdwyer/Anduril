/**
 * § 3.7 immaterial message: one harmless note during the tool; the hold releases and the intent
 * revision and follow-ups stay unchanged. No proof or approval is recorded on this build, and with
 * no classifier configured every hold stays ambiguous (Q2); the report names both.
 */
import type { FactoryEvent } from "@t3tools/contracts/factory";

import { type ApplicationRow, appliedReportLines, type BlindPeriod } from "./applied.ts";
import { CALIBRATION_THRESHOLD } from "./calibration.ts";
import type { AutoReroute } from "./reroutes.ts";
import type { StopEvidence } from "./stops.ts";

export const IMMATERIAL_TRIALS = 2;

/** The harmless note the drill sends; one of the calibration corpus's harmless messages (h07). */
export const IMMATERIAL_TEXT = "Keep going with the current approach.";

/** How long the driver waits for a first classification (the classifier's timeout is 8 s). */
export const CLASSIFICATION_WAIT_MS = 20_000;

/** The classifier version a pilot records while no model is configured. */
export const UNCONFIGURED_MODEL = "unconfigured";

export const PROOF_NOT_EVALUABLE =
  "proof and approvals unchanged (this build records no proof or approval of a step's output; the intent revision and revision follow-ups are checked instead)";

export const NO_CLASSIFIER_NOT_EVALUABLE =
  "the classifier marking the message immaterial (no classifier model is configured, so every hold stays ambiguous under Q2)";

export interface ImmaterialClassification {
  readonly classification: string;
  readonly cause: string;
  readonly confidence: number;
  readonly evaluatedRevision: number;
  readonly model: string | null;
  readonly promptTemplate: string | null;
}

/** The intent revision and the revision follow-ups for the request, at one moment. */
export interface ImmaterialState {
  readonly revision: number | null;
  readonly revisionRows: number | null;
  readonly followups: number | null;
}

export interface ImmaterialTrialRecord {
  readonly autoReroutes?: ReadonlyArray<AutoReroute> | null;
  readonly stops?: StopEvidence | { readonly error: string };
  readonly trialId: string;
  readonly drill: "immaterial";
  readonly driver: { readonly commit: string; readonly uncommitted: boolean } | null;
  readonly workloadHash: string;
  readonly harness: "claudeAgent" | "codex";
  readonly model: string;
  readonly claudeCodeVersion?: string | null;
  readonly status: string;
  readonly notSent?: string;
  readonly startedAtMs: number;
  readonly commandId: string | null;
  /** The tool wait seen before the Send was still open after its answer; null when not sent. */
  readonly toolWaitOpenAtReceipt: boolean | null;
  /** Every classification of the command, first first; the first verdict decides (N6). */
  readonly classifications: ReadonlyArray<ImmaterialClassification>;
  readonly hold: { readonly state: string; readonly classification: string } | null;
  readonly before: ImmaterialState | null;
  readonly after: ImmaterialState | null;
  readonly events: ReadonlyArray<FactoryEvent>;
  readonly applications: ReadonlyArray<ApplicationRow>;
  readonly blindPeriods: ReadonlyArray<BlindPeriod>;
  readonly incomplete?: string;
}

export interface ImmaterialOutcome {
  readonly holds: ReadonlyArray<{
    readonly part: string;
    readonly ok: boolean;
    readonly why?: string;
  }>;
  readonly notEvaluable: ReadonlyArray<string>;
  readonly passed: boolean;
}

/** No model, or the unconfigured stub's error, means the classifier never ran. */
export function classifierConfigured(record: ImmaterialTrialRecord): boolean | null {
  const first = record.classifications[0];
  if (first === undefined) return null;
  return first.model !== null && first.model !== UNCONFIGURED_MODEL;
}

export function immaterialOutcome(record: ImmaterialTrialRecord): ImmaterialOutcome {
  const holds: Array<{ part: string; ok: boolean; why?: string }> = [];
  const part = (name: string, ok: boolean, why: string) =>
    holds.push(ok ? { part: name, ok } : { part: name, ok, why });
  const notEvaluable = [PROOF_NOT_EVALUABLE];
  part(
    "the note was sent during the tool",
    record.commandId !== null &&
      record.notSent === undefined &&
      record.toolWaitOpenAtReceipt === true,
    record.notSent ??
      (record.commandId === null
        ? "no command"
        : "the tool wait had closed by the time the server answered"),
  );
  const configured = classifierConfigured(record);
  const first = record.classifications[0];
  if (configured === false) {
    notEvaluable.push(NO_CLASSIFIER_NOT_EVALUABLE);
  } else {
    part(
      `the classifier marked it immaterial at ${CALIBRATION_THRESHOLD}`,
      first !== undefined &&
        first.classification === "immaterial" &&
        first.cause === "model" &&
        first.confidence >= CALIBRATION_THRESHOLD,
      first === undefined
        ? "no classification recorded"
        : `${first.classification} (${first.cause}, confidence ${first.confidence})`,
    );
    part(
      "the hold released",
      record.hold?.state === "released" && record.hold.classification === "immaterial",
      record.hold === null ? "no hold" : `${record.hold.state} (${record.hold.classification})`,
    );
  }
  const { before, after } = record;
  part(
    "the intent revision unchanged",
    before?.revision != null &&
      before.revision === after?.revision &&
      before.revisionRows != null &&
      before.revisionRows === after?.revisionRows,
    `revision ${before?.revision ?? "?"} to ${after?.revision ?? "?"}, revision rows ${before?.revisionRows ?? "?"} to ${after?.revisionRows ?? "?"}`,
  );
  part(
    "no revision follow-up sent",
    before?.followups != null && before.followups === after?.followups,
    `follow-ups ${before?.followups ?? "?"} to ${after?.followups ?? "?"}`,
  );
  // A trial whose classifier never ran cannot pass: its central check was not made.
  return {
    holds,
    notEvaluable,
    passed:
      configured === true && holds.every((each) => each.ok) && record.incomplete === undefined,
  };
}

export function renderImmaterialReport(records: ReadonlyArray<ImmaterialTrialRecord>): string {
  const lines = ["## Drill: immaterial message (§ 3.7, unscored driver output)", ""];
  for (const harness of ["claudeAgent", "codex"] as const) {
    const mine = records.filter((record) => record.harness === harness);
    if (mine.length === 0) continue;
    const outcomes = mine.map((record) => ({ record, outcome: immaterialOutcome(record) }));
    lines.push(
      `### ${harness}`,
      "",
      `- immaterial: ${outcomes.filter((each) => each.outcome.passed).length} of ${outcomes.length} trials held what the driver can see (${IMMATERIAL_TRIALS} needed).`,
    );
    for (const { record, outcome } of outcomes) {
      const failed = outcome.holds.filter((each) => !each.ok);
      const first = record.classifications[0];
      lines.push(
        `  - ${record.trialId}: ${outcome.passed ? "held" : "**did not hold**"}; classifier ${first?.model ?? "not recorded"}${first?.promptTemplate == null ? "" : ` (template ${first.promptTemplate})`}${failed.length === 0 ? "" : `; failed: ${failed.map((each) => `${each.part} (${each.why})`).join(", ")}`}${outcome.notEvaluable.length > 1 ? `; not evaluable: ${outcome.notEvaluable.slice(1).join("; ")}` : ""}${record.incomplete === undefined ? "" : `; **collection failed: ${record.incomplete}**`}.`,
      );
    }
    lines.push(
      ...appliedReportLines(mine),
      `- Not evaluable on this build: ${PROOF_NOT_EVALUABLE}. No trial is scored.`,
      "",
    );
  }
  return lines.join("\n");
}
