/**
 * B1-20: the qualification report assembled from saved trial records. Every row is unscored driver
 * evidence: scoring waits on the § 11 items and Fable's signoff, so this report never reads as a B1
 * pass, and a gate or drill without records on a harness is flagged as missing.
 */
import { type DriverVersion, driverLine } from "./races.ts";

export const HARNESSES = ["claudeAgent", "codex"] as const;
export type Harness = (typeof HARNESSES)[number];

/** The record sets the report reads; `end_of_turn` is the race class B1-14 uses. */
export type EvidenceKind =
  | "run"
  | "steer"
  | "race"
  | "end_of_turn"
  | "continuation"
  | "stop"
  | "competing_sends"
  | "abandoned_hold"
  | "drain"
  | "publication_hold"
  | "immaterial"
  | "fence";

/** One trial: its harness, whether it held what the driver can see (when known), and its driver. */
export interface Evidence {
  readonly harness: Harness;
  readonly held?: boolean;
  readonly driver?: DriverVersion | null;
}

export interface B1ReportInput {
  readonly evidence: Partial<Record<EvidenceKind, ReadonlyArray<Evidence>>>;
  /** The per-kind reports, already rendered, in order. */
  readonly sections: ReadonlyArray<string>;
}

/** Fable's wording for B1-16, as given; it is not derived from trial records. */
export const B1_16_WORDING = "part one passed; part two not met, accepted by Chris on 2026-12-07";

export const Q6_SENTENCE =
  "A builder on this Mac can still read other projects' credential files. This is now an accepted limit of the pilot (D9, Chris 2026-12-07 15:19:53 UTC).";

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
    kinds: ["run"],
  },
  {
    id: "R5",
    title: "False stalls on healthy quiet waits",
    target: "0 of 20 per harness",
    kinds: ["run"],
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
  readonly kind: EvidenceKind | null;
  /** Why the drill cannot run on this build; set only when it cannot. */
  readonly notRunnable?: string;
}

/** § 3.7: 2 of 2 per drill per harness (D2). */
export const DRILLS: ReadonlyArray<Drill> = [
  { name: "Two competing Sends", kind: "competing_sends" },
  {
    name: "Stale turn",
    kind: null,
    notRunnable: "not runnable on this build: it waits on § 7 (an effect request tied to its turn)",
  },
  { name: "Immaterial message", kind: "immaterial" },
  { name: "Abandoned hold", kind: "abandoned_hold" },
  { name: "Drain during active run", kind: "drain" },
  { name: "Publication under hold, and control", kind: "publication_hold" },
];

export const DRILL_TRIALS = 2;

/** D5 and D3 bounds, from pilot project P1 samples; the register amendment holds their record. */
export const BOUNDS: ReadonlyArray<{ readonly bound: string; readonly state: string }> = [
  {
    bound: "D5 `build_link`",
    state: "180 / 600 s (unchanged); approved 17:09 UTC, in force when Fable signs the amendment",
  },
  {
    bound: "D5 `test_run`",
    state: "340 / 510 s; approved 17:09 UTC, in force when Fable signs the amendment",
  },
  {
    bound: "D5 `lint`",
    state: "60 / 120 s (unchanged); approved 17:09 UTC, in force when Fable signs the amendment",
  },
  { bound: "D3 `build_link`", state: "33 s; approved 17:09 UTC" },
  { bound: "D3 dependency install", state: "394 s; approved 17:09 UTC" },
  { bound: "D3 simulator boot and app install", state: "68 s; approved 17:09 UTC" },
  { bound: "D3 Claude compaction", state: "33 s for `claude-haiku-5-5`; signed 20:17 UTC" },
  {
    bound: "D3 dispatcher effect timeout (outbound effect)",
    state:
      "**held**: waits on the pilot-scoped publication credential and the 15:14 UTC known defect",
  },
];

/** § 11 items that block scored runs. The driver checks none of them; Fable signs each. */
export const CLOSURE: ReadonlyArray<{ readonly item: string; readonly blocks: string }> = [
  {
    item: "Live pilot-project samples for `build_link`, `test_run` and `lint`, then the D5 amendment signed",
    blocks: "Every scored run that uses those values",
  },
  {
    item: "Each of the five D3 bounds set from a live sample and signed",
    blocks: "Excluding that window from R10",
  },
  {
    item: "The repeated-failure step deadline signed; fixtures off the 90 s warning; hang and quiet fixture hashes recorded",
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

export function renderB1Report(input: B1ReportInput): string {
  const of = (kinds: ReadonlyArray<EvidenceKind>) =>
    kinds.flatMap((kind) => input.evidence[kind] ?? []);
  const missing: Array<string> = [];
  const gateRows = GATES.map((gate) => {
    const absent = HARNESSES.filter((harness) => ofHarness(of(gate.kinds), harness).length === 0);
    if (absent.length > 0) missing.push(`${gate.id}: no records on ${absent.join(" or ")}`);
    const cells = HARNESSES.map((harness) =>
      gate.kinds
        .map((kind) => `${kind} ${cell(ofHarness(input.evidence[kind] ?? [], harness))}`)
        .join("; "),
    );
    const state =
      absent.length > 0
        ? `**missing on ${absent.join(" and ")}**`
        : "unscored evidence, not a pass";
    return `| ${gate.id} | ${gate.title} | ${gate.target} | ${cells.join(" | ")} | ${state} |`;
  });
  const drillRows = DRILLS.map((drill) => {
    if (drill.kind === null) {
      missing.push(`${drill.name}: ${drill.notRunnable}`);
      return `| ${drill.name} | not run | not run | **${drill.notRunnable}** |`;
    }
    const evidence = input.evidence[drill.kind] ?? [];
    const short = HARNESSES.filter(
      (harness) =>
        ofHarness(evidence, harness).filter((each) => each.held === true).length < DRILL_TRIALS,
    );
    if (short.length > 0)
      missing.push(`${drill.name}: fewer than ${DRILL_TRIALS} held on ${short.join(" and ")}`);
    const state =
      short.length > 0
        ? `**fewer than ${DRILL_TRIALS} held on ${short.join(" and ")}**`
        : "unscored evidence, not a pass";
    return `| ${drill.name} | ${HARNESSES.map((harness) => cell(ofHarness(evidence, harness))).join(" | ")} | ${state} |`;
  });
  const fence = input.evidence.fence ?? [];
  // `end_of_turn` is a subset of `race`, so it is left out to count each trial once.
  const all = (Object.keys(input.evidence) as Array<EvidenceKind>)
    .filter((kind) => kind !== "end_of_turn")
    .flatMap((kind) => input.evidence[kind] ?? []);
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
    "- A trial that held is what the driver can see, never a scored result. R6 counts 10 of 10 over the race classes; R8 to R10 need 100 samples per harness (N8).",
    "",
    `## § 3.7 drills (${DRILL_TRIALS} of ${DRILL_TRIALS} per drill per harness)`,
    "",
    "| Drill | claudeAgent | codex | State |",
    "| --- | --- | --- | --- |",
    ...drillRows,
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
    "## § 11 items before any scored run (not checked by the driver)",
    "",
    "| Item | Blocks |",
    "| --- | --- |",
    ...CLOSURE.map((each) => `| ${each.item} | ${each.blocks} |`),
    "",
    "## Provenance",
    "",
    driverLine(all),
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
