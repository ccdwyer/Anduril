/**
 * B1-20: the qualification report assembled from saved trial records. Every row is unscored driver
 * evidence: scoring waits on the § 11 items and Fable's signoff, so this report never reads as a B1
 * pass, and a gate or drill without records on a harness is flagged as missing.
 */
import {
  ABANDONED_TRIALS,
  type EscalationRecipient,
  LATE_TRIALS,
  renderEscalationRecipientLines,
} from "./abandoned.ts";
import {
  CALIBRATION_CORPUS,
  CALIBRATION_THRESHOLD,
  type CalibrationRun,
  calibrationSignable,
  evaluateCalibration,
  configurationLines,
  normalizeCalibrationRun,
  refusalLine,
} from "./calibration.ts";
import {
  type DrainOutcome,
  INDEPENDENT_HOLD_NOT_EVALUABLE,
  type LiftShape,
  PART2_UNIT_EVIDENCE,
  RECEIVED_AT_LIFT_COVERAGE,
  SCORED_DRAIN_TRIGGER,
} from "./drain.ts";
import { renderUnboundLines, type UnboundRefusal } from "./effects.ts";
import {
  builderGateLeaks,
  type BuilderToolsRecord,
  renderBuilderToolLines,
  renderRevisionDeliveryLines,
} from "./builderTools.ts";
import { PUBLICATION_HOLD_TRIALS } from "./publication.ts";
import { STALE_TURN_CONTROL_TRIALS, STALE_TURN_TRIALS } from "./staleTurn.ts";
import {
  type DriverVersion,
  driverLine,
  duplicatesForFable,
  renderContinuationWaitLines,
  renderDeliveryAnomalyLines,
  stepEndedInWindow,
} from "./races.ts";

export const HARNESSES = ["claudeAgent", "codex"] as const;
export type Harness = (typeof HARNESSES)[number];

/** The record sets the report reads; `end_of_turn` is the race class B1-14 uses. */
export const EVIDENCE_KINDS = [
  "hang",
  "quiet",
  "steer",
  "race",
  "end_of_turn",
  "continuation",
  "stop",
  "competing_sends",
  "abandoned_on_time",
  "abandoned_late_sweep",
  "drain",
  "publication_held",
  "publication_control",
  "immaterial",
  "fence",
  "stale_turn",
  "stale_turn_control",
] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

/** One trial: its harness, whether it held what the driver can see (when known), and its driver. */
export interface Evidence {
  readonly harness: Harness;
  readonly held?: boolean;
  readonly driver?: DriverVersion | null;
  /** Drain trials only: where both new-turn Sends stood at the lift; null when no lift was recorded. */
  readonly liftShape?: LiftShape | null;
  /** The trial's id, where a report names the trial (Sol R1 S4). */
  readonly trialId?: string;
  /** Drain trials only: the trigger it ran with; null when not recorded (Fable 20:25 UTC). */
  readonly drainTrigger?: "done" | "turn_end" | null;
  /** Drain trials only: part 2, kept apart from `held` (Fable 22:52 UTC). */
  readonly drainPart2?: DrainOutcome["part2"];
}

export interface B1ReportInput {
  readonly evidence: Partial<Record<EvidenceKind, ReadonlyArray<Evidence>>>;
  /** The per-kind reports, already rendered, in order. */
  readonly sections: ReadonlyArray<string>;
  /** A gate's own count per harness, added to its row; `gap` flags it although records exist. */
  readonly gateDetail?: Partial<
    Record<string, Partial<Record<Harness, { readonly text: string; readonly gap?: string }>>>
  >;
  /** Record sets that could not be read, with why; their gates show as missing. */
  readonly unreadable?: ReadonlyArray<string>;
  /** § 7 `unbound_turn` refusals from every publish-fixture trial (Fable 19:59 UTC). */
  readonly unbound?: ReadonlyArray<UnboundRefusal>;
  /** Each trial's builder tool calls the D9 allowlist withholds (Fable 21:50 UTC; report only). */
  readonly builderTools?: ReadonlyArray<BuilderToolsRecord>;
  /** Every `hold.escalated` the records hold, by recipient (Fable 19:59 UTC rule 5). */
  readonly escalations?: ReadonlyArray<EscalationRecipient>;
  /**
   * Each abandoned-hold trial's hold as last read at the end of the trial: its state, or null when
   * no hold was recorded (Fable 21:04 UTC condition 3).
   */
  readonly abandonedHolds?: ReadonlyArray<{
    readonly trialId: string;
    readonly holdState: string | null;
  }>;
  /**
   * Q2 condition 3: the calibration run in the output folder; null when there is none, and
   * `unreadable` when the file is there but could not be read (listed once, with the record sets).
   */
  readonly calibration?: CalibrationRun | null | "unreadable";
}

/** Q2 condition 3 in brief (Fable 20:13 UTC); the full report is `driver.ts calibration-report`. */
function calibrationLines(
  rawRun: CalibrationRun | null | "unreadable",
  missing: Array<string>,
): Array<string> {
  // Sol R1 S2: already listed among the unreadable record sets, so not listed again.
  if (rawRun === "unreadable")
    return ["- **Not evaluable:** `calibration-verdicts.json` could not be read; see below."];
  if (rawRun === null) {
    missing.push("Q2 calibration: not run (no calibration-verdicts.json in the output folder)");
    return ["- Not run: no `calibration-verdicts.json` in the output folder."];
  }
  const run = normalizeCalibrationRun(rawRun);
  const result = evaluateCalibration(run);
  const { signable, reasons } = calibrationSignable(
    run,
    CALIBRATION_CORPUS,
    CALIBRATION_THRESHOLD,
    result,
  );
  if (!signable) missing.push(`Q2 calibration: not signable (${reasons.join("; ")})`);
  if (result.fn.length > 0)
    missing.push(
      `Q2 calibration: ${result.fn.length} clear scope change${result.fn.length === 1 ? "" : "s"} classified immaterial at ${CALIBRATION_THRESHOLD}, which blocks the value`,
    );
  return [
    `- Model requested \`${run.model}\`, prompt template \`${run.promptTemplate}\` (hash ${run.templateHash === undefined ? "**not recorded**" : `\`${run.templateHash}\``}), Claude Code ${run.runtimeVersion === undefined ? "**not recorded**" : `\`${run.runtimeVersion}\``}; corpus sha256 \`${result.corpusHash}\`.`,
    ...configurationLines(run),
    refusalLine(run.verdicts),
    `- Clear scope changes classified immaterial at ${CALIBRATION_THRESHOLD}: ${result.fn.length}; ambiguous (held): ${result.ambiguous.length}.`,
    signable
      ? "- Every field Fable asked for at 20:13 UTC is recorded; the full report is in its own section below."
      : `- **Not signable as it stands:** ${reasons.join("; ")}.`,
  ];
}

/** Fable's wording for B1-16, as given; it is not derived from trial records. */
export const B1_16_WORDING = "part one passed; part two not met, accepted by Chris on 2026-12-07";

export const Q6_SENTENCE =
  "A builder on this Mac can still read other projects' credential files. This is now an accepted limit of the pilot (D9, Chris 2026-12-07 15:19:53 UTC).";

/** Fable Q9 (2026-12-06 06:20 UTC): the B1 report must say this, as given. */
export const Q9_SENTENCE =
  "separation of author, PM and owner between real people was not exercised, and everyone with an operate session held every power";

export const UNSCORED_HEADLINE =
  "**B1 is not passed by this report.** No run here is scored: scoring waits on the § 11 items below and Fable's signoff. Every count is unscored driver evidence.";

interface Gate {
  readonly id: string;
  readonly title: string;
  readonly target: string;
  readonly kinds: ReadonlyArray<EvidenceKind>;
}

export const GATES: ReadonlyArray<Gate> = [
  {
    id: "R4",
    title: "Controlled detectable hangs flagged",
    target: "20 of 20 per harness, each within 120 s of its breached deadline",
    kinds: ["hang"],
  },
  {
    id: "R5",
    title: "False stalls on healthy quiet waits",
    target: "0 of 20 per harness",
    kinds: ["quiet"],
  },
  {
    id: "R6",
    title: "Mid-step corrections",
    target: "10 of 10 per harness, each incorporated inside the step",
    kinds: ["race"],
  },
  {
    id: "R7",
    title: "Lost instructions, duplicate applications, newly authorized stale publications",
    target: "0",
    kinds: ["steer", "race"],
  },
  {
    id: "R8",
    title: "Durable receipt",
    target: "p95 ≤ 2 s, ≥ 100 samples per harness",
    kinds: ["steer"],
  },
  { id: "R9", title: "Route", target: "p95 ≤ 5 s, ≥ 100 samples per harness", kinds: ["steer"] },
  {
    id: "R10",
    title: "Delivered or visibly blocked, outside non-interruptible tools",
    target: "p95 ≤ 30 s, ≥ 100 samples per harness",
    kinds: ["steer"],
  },
  {
    id: "B1-14",
    title: "End-of-turn continuation",
    target:
      "both harnesses: the same conversation (Fable 15:39 UTC, condition 3); no run queued ahead (Change B, `queuedAheadRunIds` empty); no old-turn output accepted as current. Late storage exercised is a recorded fact, not a pass",
    kinds: ["continuation", "end_of_turn"],
  },
];

interface Drill {
  readonly name: string;
  readonly kind: EvidenceKind;
  /** Trials that must hold per harness; each variant is counted apart. */
  readonly needed: number;
}

/** § 3.7: 2 of 2 per drill per harness (D2); the drills' own variants keep their own counts. */
export const DRILLS: ReadonlyArray<Drill> = [
  { name: "Two competing Sends", kind: "competing_sends", needed: 2 },
  { name: "Stale turn (Fable 18:51 UTC)", kind: "stale_turn", needed: STALE_TURN_TRIALS },
  {
    name: "Stale turn control: the bind delay, no turn change",
    kind: "stale_turn_control",
    needed: STALE_TURN_CONTROL_TRIALS,
  },
  { name: "Immaterial message", kind: "immaterial", needed: 2 },
  { name: "Abandoned hold, on time", kind: "abandoned_on_time", needed: ABANDONED_TRIALS },
  {
    name: "Abandoned hold, late sweep (Fable 06:07 UTC)",
    kind: "abandoned_late_sweep",
    needed: LATE_TRIALS,
  },
  { name: "Drain during active run", kind: "drain", needed: 2 },
  {
    name: "Publication under a hold",
    kind: "publication_held",
    needed: PUBLICATION_HOLD_TRIALS,
  },
  {
    name: "Publication control, no hold (Fable 05:40 UTC)",
    kind: "publication_control",
    needed: PUBLICATION_HOLD_TRIALS,
  },
];

/** D5 and D3 bounds, from pilot project P1 samples, with their conditions; the amendment holds them. */
export const BOUNDS: ReadonlyArray<{ readonly bound: string; readonly state: string }> = [
  {
    bound: "D5 `build_link`",
    state:
      "180 / 600 s (unchanged); approved 17:09 UTC, in force under register § 12 (signed by Fable on 2026-12-08 at 01:57 UTC)",
  },
  {
    bound: "D5 `test_run`",
    state:
      "340 / 510 s; approved 17:09 UTC, in force under register § 12 (signed by Fable on 2026-12-08 at 01:57 UTC)",
  },
  {
    bound: "D5 `lint`",
    state:
      "60 / 120 s (unchanged); approved 17:09 UTC, in force under register § 12 (signed by Fable on 2026-12-08 at 01:57 UTC)",
  },
  {
    bound: "D3 `build_link`",
    state:
      "33 s; approved 17:09 UTC, in force under register § 12 (signed by Fable on 2026-12-08 at 01:57 UTC)",
  },
  {
    bound: "D3 dependency install",
    state:
      "394 s; approved 17:09 UTC, in force under register § 12 (signed by Fable on 2026-12-08 at 01:57 UTC)",
  },
  {
    bound: "D3 simulator boot and app install",
    state:
      "68 s; approved 17:09 UTC, in force under register § 12 (signed by Fable on 2026-12-08 at 01:57 UTC)",
  },
  {
    bound: "D3 Claude compaction",
    state:
      "33 s, signed 20:17 UTC (2026-12-06): a steer's clock re-anchors to the compaction's end only if it ends within 33 s; a longer one counts in full from the Send. `claude-haiku-5-5` at the sampled context size only (another model is sampled first); a cold-start value; every compaction in a scored run is reported; one over 33 s goes to Fable and the bound is revisited; the first with a steer pending is reported in detail; a manual `/compact` and a smaller context are not covered",
  },
  {
    bound: "D3 dispatcher effect timeout (outbound effect)",
    state:
      "**held**: until Chris creates the pilot-scoped publication credential and a real push or PR to the pilot's host is sampled, and for the 15:14 UTC known defect",
  },
];

/** § 11 of the register, as written: what blocks each scored run. The driver checks none of it. */
export const CLOSURE: ReadonlyArray<{ readonly item: string; readonly blocks: string }> = [
  {
    item: "One live monotonic pilot-project sample each for `build_link`, `test_run` and `lint`, then the D5 amendment signed; template samples do not count",
    blocks: "Every scored run that uses those values",
  },
  {
    item: "Each of the five D3 bounds in § 3.5 set from a live monotonic sample of its window and signed: the dispatcher effect timeout, native compile and link (`build_link`; the D5 amendment alone does not make it a signed bound), dependency install, simulator or emulator boot and app install, and Claude compaction only if it is to get a bound",
    blocks: "Excluding that window from R10",
  },
  {
    item: "The repeated-failure step deadline named and signed; fixtures and player moved off the 90 s warning; hang and quiet fixture hashes recorded",
    blocks: "The run containing the R4 and R5 suites",
  },
  { item: "A second Codex long-edit turn", blocks: "The Codex scored run" },
  { item: "A-2 paths in § 7", blocks: "The B1 tests named there" },
  { item: "Epoch-opening handshake", blocks: "B1-3 tests" },
  { item: "A-5 real-credential probes and the Codex sandbox read scope", blocks: "B1-16" },
  {
    item: "Node version recorded per run; on 26.13.1, A-1 and A-2 smoke runs first",
    blocks: "Every scored run",
  },
  {
    item: "30 observations per class",
    blocks: "Not required for scoring; only replaces cold-start values (N3)",
  },
];

const ofHarness = (evidence: ReadonlyArray<Evidence>, harness: Harness) =>
  evidence.filter((each) => each.harness === harness);

/** "none", "N trials", or "N trials, H held" when trials say whether they held. */
function cell(evidence: ReadonlyArray<Evidence>): string {
  if (evidence.length === 0) return "none";
  const known = evidence.filter((each) => each.held !== undefined);
  const trials = `${evidence.length} trial${evidence.length === 1 ? "" : "s"}`;
  if (known.length === 0) return trials;
  const held = known.filter((each) => each.held === true).length;
  return `${trials}, ${held} held${known.length < evidence.length ? ` (${evidence.length - known.length} not judged)` : ""}`;
}

/**
 * Manager 2026-12-07: a trial that ran with uncommitted driver changes, or names no driver, is not
 * clean evidence of any commit. Each record set with such trials gets a line, per harness, so none
 * passes into a report unnoticed. `end_of_turn` repeats `race` and is left out.
 */
function provenanceGaps(evidence: B1ReportInput["evidence"]): Array<string> {
  return (Object.keys(evidence) as Array<EvidenceKind>)
    .filter((kind) => kind !== "end_of_turn")
    .flatMap((kind) =>
      HARNESSES.flatMap((harness) => {
        const trials = ofHarness(evidence[kind] ?? [], harness);
        const dirty = trials.filter((each) => each.driver?.uncommitted === true).length;
        const unrecorded = trials.filter((each) => each.driver == null).length;
        const parts = [
          ...(dirty === 0 ? [] : [`${dirty} with uncommitted driver changes`]),
          ...(unrecorded === 0 ? [] : [`${unrecorded} with no driver recorded`]),
        ];
        return parts.length === 0
          ? []
          : [`not clean committed evidence: ${kind} on ${harness}, ${parts.join(" and ")}`];
      }),
    );
}

/** More than one driver commit across the trials; null when one or none. */
function mixedDriverLine(evidence: ReadonlyArray<Evidence>): string | null {
  const commits = new Set(evidence.flatMap((each) => (each.driver ? [each.driver.commit] : [])));
  return commits.size < 2
    ? null
    : `- **Mixed drivers:** the trials ran on ${commits.size} driver commits. Each is listed above; a scored report names the one build it scores.`;
}

const SHAPE_NAMES: ReadonlyArray<readonly [LiftShape, string]> = [
  ["received", "still received"],
  ["joined", "joined a continuation"],
  ["step_ended", "found the step ended"],
  ["other", "other recorded state"],
];

/**
 * Fable 19:30 UTC: whether the drain trials left both new-turn Sends received at the lift, which
 * the lift-gathering check needs, or reached only the joined or step-ended shapes. Said per harness.
 */
function drainShapeLines(evidence: ReadonlyArray<Evidence>, missing: Array<string>): Array<string> {
  const lines = HARNESSES.flatMap((harness) => {
    const trials = ofHarness(evidence, harness);
    if (trials.length === 0) return [];
    const counts = SHAPE_NAMES.map(
      ([shape, name]) => [name, trials.filter((each) => each.liftShape === shape).length] as const,
    );
    const seen = counts.filter(([, count]) => count > 0).map(([name]) => name);
    const received = counts[0]![1];
    // Sol R1 S2: a trial with no recorded lift shows no shape at a lift; it is counted apart.
    const unlifted = trials.filter((each) => each.liftShape == null).length;
    // Fable 20:25 UTC: scored drain trials use the `done` trigger, recorded on each trial.
    const triggers = (["done", "turn_end", null] as const).map(
      (trigger) => trials.filter((each) => (each.drainTrigger ?? null) === trigger).length,
    );
    const offTrigger = trials.filter(
      (each) => (each.drainTrigger ?? null) !== SCORED_DRAIN_TRIGGER,
    );
    if (offTrigger.length > 0)
      missing.push(
        `Drain, ${harness}: ${offTrigger.length} trial${offTrigger.length === 1 ? "" : "s"} not on the scored \`${SCORED_DRAIN_TRIGGER}\` trigger (Fable 20:25 UTC): ${offTrigger.map((each) => `${each.trialId ?? "trial id not recorded"} (${each.drainTrigger ?? "not recorded"})`).join(", ")}`,
      );
    // Fable 22:52 UTC: part 1 decides the drain trial; part 2 is reported apart, and a part 2
    // evaluated on an ambiguous hold that was not kept goes to Fable.
    const evaluated = trials.filter((each) => each.drainPart2?.evaluated === true);
    for (const each of evaluated)
      if (each.drainPart2?.evaluated === true && !each.drainPart2.ok)
        missing.push(
          `Drain part 2 did not hold in trial ${each.trialId ?? "trial id not recorded"} (${harness}): a Send held after an ambiguous verdict was not kept through drain, freeze and lift (${each.drainPart2.why}) (Fable 22:52 UTC § 4)`,
        );
    // Sol R2 N1: a trial not evaluable for a reason other than the usual one names it.
    const otherwise = trials.flatMap((each) =>
      each.drainPart2 !== undefined &&
      !each.drainPart2.evaluated &&
      each.drainPart2.why !== INDEPENDENT_HOLD_NOT_EVALUABLE
        ? [`${each.trialId ?? "trial id not recorded"}: ${each.drainPart2.why}`]
        : [],
    );
    return [
      `- Drain part 2, ${harness} (Fable 22:52 UTC; never counted as a pass): evaluated in ${evaluated.length} of ${trials.length} trials, held in ${evaluated.filter((each) => each.drainPart2?.evaluated === true && each.drainPart2.ok).length}; not evaluable in ${trials.length - evaluated.length}${otherwise.length === 0 ? "" : ` (${otherwise.join("; ")})`}.`,
      `- Drain trigger, ${harness} (Fable 20:25 UTC: scored trials use \`${SCORED_DRAIN_TRIGGER}\`): done ${triggers[0]}, turn_end ${triggers[1]}, not recorded ${triggers[2]}.`,
      `- Drain at the lift, ${harness} (Fable 19:30 UTC): ${counts.map(([name, count]) => `${name} ${count}`).join(", ")}.${unlifted === 0 ? "" : ` No lift recorded: ${unlifted} trial${unlifted === 1 ? "" : "s"}.`}${received > 0 ? "" : ` No trial left both new-turn Sends received at the lift; at a lift, live trials reached only: ${seen.length === 0 ? "none" : seen.join(", ")}.`}`,
    ];
  });
  // Sol R2 S7: Fable 20:25 UTC condition 3 is stated whether or not drain trials ran.
  return [
    ...lines,
    `- ${RECEIVED_AT_LIFT_COVERAGE}`,
    `- Drain part 2, a hold persisting through drain, freeze and lift: no means exists to place one without the classifier, so where no Send was held after an ambiguous verdict it is "Not evaluable", never a pass. Part 1 decides each drain trial. Unit evidence in place of a live result: ${PART2_UNIT_EVIDENCE} (Fable 22:52 UTC).`,
  ];
}

/** Fable 21:04 UTC condition 2: what the scored abandoned-hold trials can and cannot show. */
const ONE_PRINCIPAL_SENTENCE =
  "In this pilot Chris is both author and project owner (D9 condition 6), so the scored abandoned-hold trials show both escalations going to one principal. Escalation to a distinct principal is shown by `SteeringTwoPrincipals.test.ts`, not by a live trial (Fable 21:04 UTC).";

/**
 * Fable 21:04 UTC condition 3: each escalation with no recipient is an anomaly, listed with its
 * reason, and its trial's hold must still be held at the end of the trial.
 */
function nullRecipientLines(
  escalations: ReadonlyArray<EscalationRecipient>,
  holds: ReadonlyArray<{ readonly trialId: string; readonly holdState: string | null }>,
  missing: Array<string>,
): Array<string> {
  return escalations
    .filter((each) => each.recipient === "none")
    .map((each) => {
      const found = holds.find((hold) => hold.trialId === each.trialId);
      const state = found === undefined ? "not recorded" : (found.holdState ?? "no hold recorded");
      const held = state === "held";
      missing.push(
        `Anomaly: \`hold.escalated\` with no recipient in trial ${each.trialId} (${each.harness}, ${each.level} level): ${each.why}; hold at the end of the trial: ${held ? "held" : `**${state}**`} (Fable 21:04 UTC)`,
      );
      return `- Hold at the end of trial ${each.trialId}, after its ${each.level}-level escalation with no recipient: ${held ? "held" : `**${state}, not held**`} (Fable 21:04 UTC).`;
    });
}

export function renderB1Report(input: B1ReportInput): string {
  const missing: Array<string> = [];
  const unreadable = input.unreadable ?? [];
  for (const each of unreadable) missing.push(`not evaluable, record set unreadable: ${each}`);
  const calibration = calibrationLines(input.calibration ?? null, missing);
  const builderTools = input.builderTools ?? [];
  const leaks = builderGateLeaks(builderTools);
  missing.push(...leaks);
  // Sol R1 S1 to S3: the run stopped at the leak, so it holds the whole run, not one trial's row.
  if (leaks.length > 0)
    missing.push(
      "A gate leak holds this whole run: the counts in this report still include the leaking trial, and none stands until Fable rules (Fable 21:50 UTC condition 1).",
    );
  missing.push(...stepEndedInWindow(builderTools));
  missing.push(...duplicatesForFable(builderTools));
  const drainLines = drainShapeLines(input.evidence.drain ?? [], missing);
  const nullRecipients = nullRecipientLines(
    input.escalations ?? [],
    input.abandonedHolds ?? [],
    missing,
  );
  const gateRows = GATES.map((gate) => {
    // Sol S1, S2 and S6: each source a gate reads is needed on each harness.
    const gaps = HARNESSES.flatMap((harness) => [
      ...gate.kinds
        .filter((kind) => ofHarness(input.evidence[kind] ?? [], harness).length === 0)
        .map((kind) => `${kind} on ${harness}`),
      // Sol S12: records with no eligible sample are no evidence for a latency gate.
      ...(input.gateDetail?.[gate.id]?.[harness]?.gap === undefined
        ? []
        : [`${input.gateDetail[gate.id]![harness]!.gap} on ${harness}`]),
    ]);
    if (gaps.length > 0) missing.push(`${gate.id}: no ${gaps.join(", no ")} records`);
    const cells = HARNESSES.map((harness) => {
      const detail = input.gateDetail?.[gate.id]?.[harness];
      return `${gate.kinds
        .map((kind) => `${kind} ${cell(ofHarness(input.evidence[kind] ?? [], harness))}`)
        .join("; ")}${detail === undefined ? "" : `; ${detail.text}`}`;
    });
    const state =
      gaps.length > 0
        ? `**missing: no ${gaps.join(", no ")} records**`
        : "unscored evidence, not a pass";
    return `| ${gate.id} | ${gate.title} | ${gate.target} | ${cells.join(" | ")} | ${state} |`;
  });
  const drillRows = DRILLS.map((drill) => {
    const evidence = input.evidence[drill.kind] ?? [];
    const short = HARNESSES.filter(
      (harness) =>
        ofHarness(evidence, harness).filter((each) => each.held === true).length < drill.needed,
    );
    if (short.length > 0)
      missing.push(`${drill.name}: fewer than ${drill.needed} held on ${short.join(" and ")}`);
    const state =
      short.length > 0
        ? `**fewer than ${drill.needed} held on ${short.join(" and ")}**`
        : "unscored evidence, not a pass";
    return `| ${drill.name} | ${drill.needed} | ${HARNESSES.map((harness) => cell(ofHarness(evidence, harness))).join(" | ")} | ${state} |`;
  });
  const fence = input.evidence.fence ?? [];
  // `end_of_turn` is a subset of `race`, so it is left out to count each trial once.
  const all = (Object.keys(input.evidence) as Array<EvidenceKind>)
    .filter((kind) => kind !== "end_of_turn")
    .flatMap((kind) => input.evidence[kind] ?? []);
  missing.push(...provenanceGaps(input.evidence));
  const mixed = mixedDriverLine(all);
  return [
    "# B1-20 qualification report (unscored driver output)",
    "",
    UNSCORED_HEADLINE,
    "",
    "## Gates",
    "",
    "| Gate | What | Target | claudeAgent | codex | State |",
    "| --- | --- | --- | --- | --- | --- |",
    ...gateRows,
    `| B1-16 | Credential reach (A-5 probes, Codex sandbox read scope) | § 11 | not from trial records | not from trial records | ${B1_16_WORDING} |`,
    "",
    `- B1-16: ${B1_16_WORDING}. ${Q6_SENTENCE}`,
    `- Q9: every session with \`orchestration:operate\` acted as one principal, \`environment-owner\`; ${Q9_SENTENCE}. Two principals were tested only at the identity lookup, through the real steering handlers.`,
    "- A trial that held is what the driver can see, never a scored result. R6 counts 10 of 10 over the race classes; R8 to R10 need 100 samples per harness (N8).",
    "",
    "## § 3.7 drills (2 of 2 per drill per harness; each variant counted apart)",
    "",
    "| Drill | Needed per harness | claudeAgent | codex | State |",
    "| --- | --- | --- | --- | --- |",
    ...drillRows,
    "",
    ...drainLines,
    ...((input.evidence.drain ?? []).length === 0 ? [] : [""]),
    "## § 7 `unbound_turn` refusals (Fable 19:59 UTC)",
    "",
    ...renderUnboundLines(input.unbound ?? []),
    "",
    "## Builder calls to withheld T3 tools (Fable 21:50 and 21:56 UTC; report only)",
    "",
    "A refused call is counted and does not fail a trial. A withheld call that did not fail is a gate leak: the trial does not count. With the publish fixture on, its tool is on that trial's allowlist.",
    "",
    ...(builderTools.length === 0
      ? ["- No builder tool records."]
      : renderBuilderToolLines(builderTools)),
    "",
    "## Continuation waits and `step_ended` refusals (Fable 22:16 UTC condition 7, 22:26 UTC § 4)",
    "",
    "Each trial's classification wait before a continuation is shown apart; it also counts in the correction's measured time. A Send refused as `step_ended` after its step's attempt ended and before the continuation's run registered is in the wait window, a known defect, and goes to Fable.",
    "",
    ...(builderTools.length === 0
      ? ["- No trial databases read."]
      : renderContinuationWaitLines(builderTools)),
    "",
    "## Withdrawals after delivery, condition-4 duplicates and unconfirmed continuations (Fable 23:13 and 23:40 UTC)",
    "",
    "Counted per run from the trial's database. A Send withdrawn after delivery reads delivered, withdrawn too late. A withdrawn `adapter_error` Send keeps its state and may already have reached the agent; it is counted on its own line (Fable 00:55 UTC). A Send claimed again that reached the agent twice is a known defect, and each goes to Fable. An unconfirmed continuation is one whose send the factory could not confirm, with its failed checks.",
    "",
    ...(builderTools.length === 0
      ? ["- No trial databases read."]
      : renderDeliveryAnomalyLines(builderTools)),
    "",
    "## Revision follow-ups and delivery paths (Fable 22:32 UTC condition 7)",
    "",
    "Counted per trial from `factory_steering_commands.delivery_path` and `factory_steering_revision_followups`. Older Pass 2 / Scope A records without these fields are counted as not recorded.",
    "",
    ...(builderTools.length === 0
      ? ["- No trial databases read."]
      : renderRevisionDeliveryLines(builderTools)),
    "",
    "## `hold.escalated` recipients (Fable 19:53 and 19:59 UTC)",
    "",
    "A null recipient is counted apart and is an anomaly in a scored run, each listed with its trial.",
    "",
    `- ${ONE_PRINCIPAL_SENTENCE}`,
    ...renderEscalationRecipientLines(input.escalations ?? []),
    ...nullRecipients,
    "",
    "## Q2 calibration (Fable 20:13 UTC)",
    "",
    ...calibration,
    "",
    "## Claim-time fence check (Fable 17:00 UTC; a separate check, not the stale-turn drill)",
    "",
    `- claudeAgent: ${cell(ofHarness(fence, "claudeAgent"))}; codex: ${cell(ofHarness(fence, "codex"))}.`,
    "",
    "## D5 and D3 bounds (pilot project P1)",
    "",
    "| Bound | State |",
    "| --- | --- |",
    ...BOUNDS.map((each) => `| ${each.bound} | ${each.state} |`),
    "",
    "## § 11: what blocks each scored run (not checked by the driver)",
    "",
    "| Item | Blocks |",
    "| --- | --- |",
    ...CLOSURE.map((each) => `| ${each.item} | ${each.blocks} |`),
    "",
    "## Provenance",
    "",
    driverLine(all),
    ...(mixed === null ? [] : [mixed]),
    "",
    "## Missing or not evaluable",
    "",
    ...(missing.length === 0 ? ["- none"] : missing.map((each) => `- ${each}`)),
    "- Not-evaluable lines inside each section below also stand; none counts as held.",
    "",
    ...input.sections,
    "",
    `- Q6: ${Q6_SENTENCE}`,
    "- Nothing in this report is scored.",
    "",
  ].join("\n");
}
