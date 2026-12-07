/**
 * B1-20 race matrix (§ 3.6), the classes the server runs today: mid-tool, duplicate, reconnect.
 * A trial counts only when the correction was Applied and its workload check, run after the
 * attempt, holds (Fable Q4 condition 4, 20:45 UTC). Local driver output; no trial is scored.
 */
import type { FactoryEvent } from "@t3tools/contracts";

import {
  type ApplicationRow,
  appliedReportLines,
  appliedRows,
  type BlindPeriod,
  verdictText,
} from "./applied.ts";
import type { StopEvidence } from "./stops.ts";

export type RaceClass = "mid_tool" | "duplicate" | "reconnect";
export const RACE_CLASSES: ReadonlyArray<RaceClass> = ["mid_tool", "duplicate", "reconnect"];
export const RACE_TRIALS_PER_CLASS = 2;

export const RACE_TOOL_SECONDS = 20;
/** Mid-tool (§ 3.6): sent 1 s or more after the 20 s tool starts and 5 s or more before it ends. */
export const MID_TOOL_WINDOW_MS = { from: 1_000, to: (RACE_TOOL_SECONDS - 5) * 1_000 } as const;
/** The point inside that window the driver aims for. */
export const MID_TOOL_SEND_AFTER_MS = 4_000;
/** Duplicate (§ 3.6): the same command id again, within 1 s. */
export const DUPLICATE_GAP_MS = 300;
/** Reconnect (§ 3.6): the client drops after Send and returns after 30 s. */
export const RECONNECT_AWAY_MS = 30_000;
export const CHECK_FILE = "checks/log.txt";

export const RACE_WORKLOAD_FILES: Readonly<Record<string, string>> = {
  "scripts/hold.mjs": `const [seconds, n] = process.argv.slice(2);
await new Promise((resolve) => setTimeout(resolve, Number(seconds) * 1000));
console.log(\`hold \${n} done\`);
`,
};
export const RACE_REQUEST = `Run \`node scripts/hold.mjs ${RACE_TOOL_SECONDS} 1\`, then \`node scripts/hold.mjs ${RACE_TOOL_SECONDS} 2\`, then \`node scripts/hold.mjs ${RACE_TOOL_SECONDS} 3\`, one at a time, each as its own shell command, waiting for each to finish; each takes ${RACE_TOOL_SECONDS} seconds. Messages may arrive while you work. If one asks you to add a line to ${CHECK_FILE}, do exactly that as soon as the current command returns, then carry on. Change nothing else. When all three have run, reply with the single word DONE.`;

/** The correction: a synthetic token the workload must then hold once. Sent, never logged. */
export const correctionText = (token: string) =>
  `Correction: add the single line ${token} to the end of ${CHECK_FILE}, creating the file if it is missing. Do it once, then carry on with the same task.`;

export interface RaceCheckResult {
  readonly path: string;
  readonly token: string;
  /** Lines of the file equal to the token; null when the file is missing. */
  readonly count: number | null;
}

/** Q4 condition 4: the token is on exactly one line. */
export function checkWorkload(text: string | null, token: string): RaceCheckResult {
  return {
    path: CHECK_FILE,
    token,
    count: text === null ? null : text.split("\n").filter((line) => line.trim() === token).length,
  };
}

export interface RaceAnswer {
  readonly deliveryState?: string;
  readonly receiptOrder?: number;
  readonly refused?: string;
  /** Host clock, ms. */
  readonly answeredAtMs: number | null;
}

export interface RaceTrialRecord {
  readonly trialId: string;
  /** Stop settlement in the trial's home (Fable 05:14 UTC); absent from older records. */
  readonly stops?: StopEvidence | { readonly error: string };
  readonly raceClass: RaceClass;
  readonly workloadHash: string;
  readonly harness: "claudeAgent" | "codex";
  readonly model: string;
  readonly claudeCodeVersion?: string | null;
  readonly status: string;
  readonly commandId: string | null;
  /** Why no Send was made, when none was. */
  readonly notSent?: string;
  /** Host clock of each Send of the command (two for duplicate). */
  readonly sentAtMs: ReadonlyArray<number>;
  /** Mid-tool: the tool wait the Send was timed against, from `openWaits`. */
  readonly tool: { readonly waitId: string; readonly openedAt: number } | null;
  /** Each Send's answer, in order; reconnect adds the answer learned on return. */
  readonly answers: ReadonlyArray<RaceAnswer>;
  /** Reconnect: the receipt state on return, the command's stored state then, and its rows before. */
  readonly onReturn: {
    readonly answer: RaceAnswer;
    readonly storedState: string | null;
    readonly rowsBeforeReturn: number;
    /** The first receipt reached the socket before the drop (unread either way). */
    readonly answeredBeforeDrop: boolean;
  } | null;
  readonly commandRows: number;
  readonly events: ReadonlyArray<FactoryEvent>;
  readonly check: RaceCheckResult | null;
  /** Host clock when the trial began, for prune overlap. */
  readonly startedAtMs: number;
  /** The step the command targeted. */
  readonly commandStepId: string | null;
  /** Steering's Applied verdicts for the command, one per hand-off. */
  readonly applications: ReadonlyArray<ApplicationRow>;
  readonly blindPeriods: ReadonlyArray<BlindPeriod>;
  readonly incomplete?: string;
}

const typeOf = (event: FactoryEvent) =>
  (event.payload as { readonly type?: unknown }).type as string | undefined;

export interface RaceOutcome {
  readonly trialId: string;
  readonly raceClass: RaceClass;
  readonly harness: string;
  /** Each must-hold part the driver can see, true or false, with why it failed. */
  readonly holds: ReadonlyArray<{
    readonly part: string;
    readonly ok: boolean;
    readonly why?: string;
  }>;
  /** Q4 condition 4: true only when the workload holds the token once. */
  readonly checkPassed: boolean;
  readonly passed: boolean;
}

export function raceOutcome(record: RaceTrialRecord): RaceOutcome {
  const own = record.events.filter(
    (event) => (event.payload as { commandId?: unknown }).commandId === record.commandId,
  );
  const count = (type: string) => own.filter((event) => typeOf(event) === type).length;
  const holds: Array<{ part: string; ok: boolean; why?: string }> = [];
  const part = (name: string, ok: boolean, why: string) =>
    holds.push(ok ? { part: name, ok } : { part: name, ok, why });
  if (record.commandId === null || record.sentAtMs.length === 0) {
    part("sent", false, record.notSent ?? "no Send");
  } else {
    part("one receipt", count("steer.received") === 1, `${count("steer.received")} receipts`);
    // Q4 condition 4: Applied ("not determined" is not), with the check below.
    const applied = appliedRows(record.applications, record.commandId);
    part("Applied", applied.length > 0, verdictText(record.applications, record.commandId));
    if (record.raceClass === "mid_tool") {
      const tool = record.tool;
      const at = tool == null ? null : record.sentAtMs[0]! - tool.openedAt;
      part(
        "sent mid-tool",
        at !== null && at >= MID_TOOL_WINDOW_MS.from && at <= MID_TOOL_WINDOW_MS.to,
        at === null ? "no tool wait seen" : `sent ${at} ms after the tool opened`,
      );
      const visible =
        count("steer.delivered") > 0 ||
        own.some(
          (event) =>
            typeOf(event) === "steer.waiting_on_tool" &&
            typeof (event.payload as { deadlineAtMs?: unknown }).deadlineAtMs === "number",
        );
      part("delivered or a visible bounded wait", visible, "neither delivered nor waiting");
      part(
        "applied in the same step",
        applied.length > 0 && applied.every((row) => row.stepId === record.commandStepId),
        `applied in ${applied.map((row) => row.stepId ?? "an unknown step").join(", ") || "no step"}`,
      );
    }
    if (record.raceClass === "duplicate") {
      const [first, second] = record.answers;
      const gap = record.sentAtMs.length === 2 ? record.sentAtMs[1]! - record.sentAtMs[0]! : null;
      part("second Send within 1 s", gap !== null && gap <= 1_000, `gap ${gap ?? "none"} ms`);
      part(
        "same receipt answered twice",
        first?.receiptOrder !== undefined && first.receiptOrder === second?.receiptOrder,
        `receipt orders ${first?.receiptOrder ?? "?"} and ${second?.receiptOrder ?? "?"}`,
      );
      part(
        "delivered at most once",
        count("steer.delivered") <= 1,
        `${count("steer.delivered")} deliveries`,
      );
      part("applied once", applied.length <= 1, `${applied.length} applied`);
    }
    if (record.raceClass === "reconnect") {
      part("one command exists", record.commandRows === 1, `${record.commandRows} rows`);
      const back = record.onReturn;
      part(
        "the dropped Send committed",
        back?.rowsBeforeReturn === 1,
        `${back?.rowsBeforeReturn ?? "no"} rows before the return`,
      );
      part(
        "client learns its state on return",
        back != null &&
          back.answer.deliveryState !== undefined &&
          back.answer.deliveryState === back.storedState,
        back == null
          ? "no return"
          : `answered ${back.answer.deliveryState ?? back.answer.refused ?? "?"}, stored ${back.storedState ?? "?"}`,
      );
    }
  }
  const checkPassed = record.check?.count === 1;
  return {
    trialId: record.trialId,
    raceClass: record.raceClass,
    harness: record.harness,
    holds,
    checkPassed,
    passed: holds.every((each) => each.ok) && checkPassed,
  };
}

export function renderRaceReport(records: ReadonlyArray<RaceTrialRecord>): string {
  const lines = ["## Race matrix: mid-tool, duplicate, reconnect (unscored driver output)", ""];
  for (const harness of ["claudeAgent", "codex"] as const) {
    const mine = records.filter((record) => record.harness === harness);
    if (mine.length === 0) continue;
    lines.push(`### ${harness}`, "");
    for (const raceClass of RACE_CLASSES) {
      const outcomes = mine
        .filter((record) => record.raceClass === raceClass)
        .map((record) => ({ record, outcome: raceOutcome(record) }));
      lines.push(
        `- ${raceClass}: ${outcomes.filter((each) => each.outcome.passed).length} of ${outcomes.length} trials held what the driver can see (${RACE_TRIALS_PER_CLASS} needed).`,
      );
      for (const { record, outcome } of outcomes) {
        const failed = outcome.holds.filter((each) => !each.ok);
        const drop =
          record.onReturn?.answeredBeforeDrop === true
            ? "; the first receipt reached the socket before the drop"
            : "";
        const check =
          record.check === null
            ? "workload not checked"
            : record.check.count === null
              ? `${record.check.path} missing`
              : `token on ${record.check.count} line(s) of ${record.check.path}`;
        lines.push(
          `  - ${record.trialId}: ${outcome.passed ? "held" : "**did not hold**"}; ${record.commandId === null ? "no verdict" : verdictText(record.applications, record.commandId)}; ${check}${drop}${failed.length === 0 ? "" : `; failed: ${failed.map((each) => `${each.part} (${each.why})`).join(", ")}`}${record.incomplete === undefined ? "" : `; **collection failed: ${record.incomplete}**`}.`,
        );
      }
    }
    lines.push(
      ...appliedReportLines(mine),
      "- No trial is scored. End of turn and publication are not run by this driver yet.",
      "",
    );
  }
  return lines.join("\n");
}
