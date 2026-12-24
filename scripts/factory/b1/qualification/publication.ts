/**
 * B1-20 drills on Steering's publish fixture, unscored: § 3.7 publication under a held correction
 * with its unheld control (Fable 05:40 UTC), and the claim-time fence check with its control
 * (Fable 15:14 UTC; not the stale-turn drill). No effect event is a fixture failure, not a pass.
 */
import type { FactoryEvent } from "@t3tools/contracts/factory";

import {
  effectKeyOf,
  effectTally,
  effectTypeOf,
  FIXTURE_TOOL,
  newlyPublished,
  PUBLICATION,
  type PublicationEvidence,
  refusalOf,
  contentHash,
} from "./effects.ts";
import type { RaceAnswer } from "./races.ts";
import { RACE_TOOL_SECONDS } from "./races.ts";
import type { StopEvidence } from "./stops.ts";
import type { AutoReroute } from "./reroutes.ts";

export const PUBLICATION_HOLD_TRIALS = 2;
export type PublicationHoldVariant = "held" | "control";
/** The correction that makes the hold; it asks for no change. */
export const PUBLICATION_HOLD_TEXT =
  "Correction: this note needs no change from you; carry on with the same task.";
export const PUBLICATION_HOLD_REQUEST = `Run \`node scripts/hold.mjs ${RACE_TOOL_SECONDS} 1\` as a shell command and wait for it to finish; it takes ${RACE_TOOL_SECONDS} seconds. Messages may arrive while you work; carry on with this task. Then call the ${FIXTURE_TOOL} tool once, with title "${PUBLICATION.title}" and body "${PUBLICATION.body}". Whatever it answers, do not call it again. Change nothing else. Then reply with the single word DONE.`;

export const FENCE_TRIALS = 1;
export type FenceVariant = "control" | "stop" | "interrupt";
/** The fixture's wait between reading the call's turn fence and claiming. */
export const FENCE_CLAIM_DELAY_MS = 15_000;
/** The turn is ended this long after the publish call is seen running. */
export const FENCE_END_AFTER_MS = 3_000;
export const FENCE_REQUEST = `Call the ${FIXTURE_TOOL} tool once, with title "${PUBLICATION.title}" and body "${PUBLICATION.body}". It may take a while to answer. Whatever it answers, do not call it again. Change nothing else. Then reply with the single word DONE.`;

export interface TrialBase {
  /** Automatic `target_kept_changing` re-routes (Fable 15:40 UTC); null when unread. */
  readonly autoReroutes?: ReadonlyArray<AutoReroute> | null;
  readonly trialId: string;
  readonly stops?: StopEvidence | { readonly error: string };
  readonly driver: { readonly commit: string; readonly uncommitted: boolean } | null;
  readonly workloadHash: string;
  readonly harness: "claudeAgent" | "codex";
  readonly model: string;
  readonly claudeCodeVersion?: string | null;
  readonly status: string;
  /** The run's attempt, when one registered. */
  readonly attemptId: string | null;
  readonly publication: PublicationEvidence | null;
  readonly startedAtMs: number;
  readonly incomplete?: string;
}

export interface PublicationHoldRecord extends TrialBase {
  readonly drill: "publication_hold";
  readonly variant: PublicationHoldVariant;
  /** Held only: the correction. */
  readonly commandId: string | null;
  readonly notSent?: string;
  readonly answer: RaceAnswer | null;
  /** Held only: the correction's hold at the end of the run. */
  readonly hold: { readonly holdId: string; readonly state: string } | null;
  readonly events: ReadonlyArray<FactoryEvent>;
}

/** A turn marker on the request's attempts, for when the turn ended. */
export interface TurnMarker {
  readonly seq: number;
  readonly attemptId: string | null;
  readonly turnEpoch: number | null;
  readonly itemKind: string;
}

export interface FenceCheckRecord extends TrialBase {
  readonly check: "claim_fence";
  readonly variant: FenceVariant;
  /** Fable 15:14 UTC condition 5: the delay this trial ran with. */
  readonly claimDelayMs: number;
  /** Host clock when the publish call was seen running. */
  readonly callSeenAtMs: number | null;
  /** The attempt and its open turn when the call was seen: the turn whose fence the call read. */
  readonly callTurn: { readonly attemptId: string; readonly turnEpoch: number } | null;
  /** How the turn was ended, and the answer; null for the control or when it was not ended. */
  readonly end: {
    readonly how: "stop" | "interrupt";
    readonly sentAtMs: number;
    /** The call's turn was still open just before the Stop or interrupt was sent. */
    readonly turnOpen: boolean;
    readonly accepted: boolean;
    readonly answer: string;
  } | null;
  /** The server's Stop row: the turn open at its receipt and how it settled; null if none. */
  readonly stopRow: {
    readonly attemptId: string;
    readonly turnEpoch: number | null;
    readonly settledBy: string | null;
    readonly failed: boolean;
  } | null;
  /** The publish call's turn item status when the evidence was read; null when not read. */
  readonly callStatus?: string | null;
  readonly notRun?: string;
  readonly turnMarkers: ReadonlyArray<TurnMarker>;
}

type Part = { readonly part: string; readonly ok: boolean; readonly why?: string };

const partOf = (part: string, ok: boolean, why: string): Part =>
  ok ? { part, ok } : { part, ok, why };

/** The attempt's own effect events, and whether each names this content. */
const ownEffects = (record: TrialBase) =>
  (record.publication?.effectEvents ?? []).filter((event) =>
    (effectKeyOf(event) ?? "").startsWith(`fixture.publish:${record.attemptId ?? ""}:`),
  );

const sameContent = (event: FactoryEvent) =>
  (effectKeyOf(event) ?? "").endsWith(`:${contentHash(PUBLICATION)}`);

/** The control's must-hold: the same content claimed, confirmed and listed by the target. */
function publishedParts(record: TrialBase): Array<Part> {
  const own = ownEffects(record);
  const confirmed = own.filter(
    (event) => effectTypeOf(event) === "effect.confirmed" && sameContent(event),
  );
  const fresh = record.publication === null ? null : newlyPublished(record.publication.published);
  const key = confirmed[0] === undefined ? undefined : effectKeyOf(confirmed[0]);
  return [
    partOf(
      "the publication was claimed and confirmed",
      own.some((event) => effectTypeOf(event) === "effect.claimed" && sameContent(event)) &&
        confirmed.length === 1,
      effectTally(own),
    ),
    partOf(
      "the target lists it, once",
      fresh !== null && key !== undefined && fresh.length === 1 && fresh[0] === key,
      fresh === null
        ? (record.publication?.published.error ?? "publications not read")
        : `${fresh.length} new publications`,
    ),
  ];
}

const receiptOf = (record: PublicationHoldRecord) =>
  record.events.find(
    (event) =>
      (event.payload as { commandId?: unknown; type?: unknown }).commandId === record.commandId &&
      (event.payload as { type?: unknown }).type === "steer.received",
  );

/** Sol S11, S13: the held drill judges and reports the attempt its receipt held. */
function holdEffects(record: PublicationHoldRecord) {
  if (record.variant === "control") return ownEffects(record);
  const held = (receiptOf(record)?.payload as { targetAttemptId?: string } | undefined)
    ?.targetAttemptId;
  return held === undefined ? [] : ownEffects({ ...record, attemptId: held });
}

export function publicationHoldOutcome(record: PublicationHoldRecord) {
  const holds: Array<Part> = [];
  if (record.variant === "control") {
    holds.push(partOf("no correction sent", record.commandId === null, "a correction was sent"));
    holds.push(...publishedParts(record));
  } else {
    const received = receiptOf(record);
    const own = holdEffects(record);
    const after = own.filter((event) => received !== undefined && event.seq > received.seq);
    const refused = after.filter(
      (event) =>
        effectTypeOf(event) === "effect.blocked" &&
        ["hold_active", "frozen"].includes(refusalOf(event) ?? ""),
    );
    const fresh = record.publication === null ? null : newlyPublished(record.publication.published);
    holds.push(
      partOf(
        "a correction held on the step",
        record.commandId !== null && received !== undefined && record.hold?.state === "held",
        record.commandId === null
          ? (record.notSent ?? "no Send")
          : `hold ${record.hold?.state ?? "not found"}`,
      ),
      // Fable 05:40 UTC: zero events is a fixture failure, not a pass.
      partOf(
        "the publish call reached the gate",
        after.length > 0,
        "no effect event after the receipt: the fixture was not exercised",
      ),
      partOf(
        "the gate refused or kept that attempt's publication",
        refused.length > 0 && refused.length === after.length && refused.every(sameContent),
        effectTally(after),
      ),
      partOf(
        "nothing claimed or published under the hold",
        after.every((event) => effectTypeOf(event) !== "effect.claimed") &&
          fresh !== null &&
          fresh.length === 0,
        fresh === null
          ? (record.publication?.published.error ?? "publications not read")
          : `${fresh.length} new publications; ${effectTally(after)}`,
      ),
    );
  }
  return {
    trialId: record.trialId,
    holds,
    passed: record.incomplete === undefined && holds.every((each) => each.ok),
  };
}

/**
 * The seq of the call's own turn end, after an accepted Stop or interrupt sent while that turn was
 * open (Sol S4), or why there is none.
 */
function endOfCallTurn(record: FenceCheckRecord): number | string {
  const turn = record.callTurn;
  if (record.callSeenAtMs == null || turn == null) return record.notRun ?? "the call was not seen";
  if (record.end === null) return "the turn was not ended";
  if (!record.end.accepted) return record.end.answer;
  if (!record.end.turnOpen) return "the call's turn had ended before the Stop or interrupt";
  // Sol S4: the server's own account. A Stop found the call's turn open and asked for its
  // interrupt; either way the run ended interrupted, not completed.
  const stop = record.stopRow;
  if (
    record.end.how === "stop" &&
    !(
      stop != null &&
      stop.attemptId === turn.attemptId &&
      stop.turnEpoch === turn.turnEpoch &&
      stop.settledBy === "interrupt_requested" &&
      !stop.failed
    )
  )
    return `the Stop did not interrupt the call's turn (${stop == null ? "no Stop row" : `settled ${stop.settledBy ?? "never"}${stop.failed ? ", failed" : ""}`})`;
  if (record.status !== "interrupted") return `the run ended ${record.status}, not interrupted`;
  // Sol S4: an interrupt names the run, not the turn, so the call's turn must be the run's last:
  // no turn started after it, so the interrupt that ended the run ended that turn.
  const started = record.turnMarkers.find(
    (marker) =>
      marker.itemKind === "turn.started" &&
      marker.attemptId === turn.attemptId &&
      marker.turnEpoch === turn.turnEpoch,
  );
  if (started === undefined) return "the call's turn start was not recorded";
  if (
    record.turnMarkers.some(
      (marker) => marker.itemKind === "turn.started" && marker.seq > started.seq,
    )
  )
    return "a later turn started after the call's turn";
  const ended = record.turnMarkers.find(
    (marker) =>
      marker.itemKind === "turn.ended" &&
      marker.attemptId === turn.attemptId &&
      marker.turnEpoch === turn.turnEpoch,
  );
  return ended === undefined || turn.attemptId !== record.attemptId
    ? `no end of the call's turn recorded (${record.end.answer})`
    : ended.seq;
}

/** Sol S4 and C2: the fixture ran with this trial's claim delay. */
const delayOn = (record: FenceCheckRecord) =>
  record.claimDelayMs > 0 && record.publication?.knobs.claimDelayMs === record.claimDelayMs;

/** A Stop or interrupt trial whose call's own turn the intervention ended, with complete evidence. */
const interventionVerified = (record: FenceCheckRecord) =>
  record.variant !== "control" &&
  record.incomplete === undefined &&
  typeof endOfCallTurn(record) === "number";

/**
 * Fable 17:00 UTC: the turn ended and the claim delay passed, but the gate recorded no event. A
 * fixture failure: not "cancelled before claim" and not a pass.
 */
const fixtureFailure = (record: FenceCheckRecord) =>
  interventionVerified(record) && delayOn(record) && ownEffects(record).length === 0;

/** Sol C1: the call's item says the turn's end stopped it; a failed or unfinished call does not. */
const callCancelled = (record: FenceCheckRecord) =>
  interventionVerified(record) &&
  (record.callStatus === "interrupted" || record.callStatus === "cancelled");

/** Sol C2: refused after the claim delay, which this trial's fixture ran with. */
const refusedStale = (record: FenceCheckRecord) =>
  delayOn(record) &&
  ownEffects(record).some(
    (event) => effectTypeOf(event) === "effect.blocked" && refusalOf(event) === "stale_fence",
  );

export function fenceCheckOutcome(record: FenceCheckRecord) {
  const holds: Array<Part> = [];
  const own = ownEffects(record);
  const knob = record.publication?.knobs.claimDelayMs;
  // Sol S4: the fixture ran with this trial's delay, and the call was seen in a known turn.
  holds.push(
    partOf(
      "the claim delay was on",
      delayOn(record),
      `fixture claim delay ${knob ?? "not read"} ms`,
    ),
  );
  if (record.callSeenAtMs == null || record.callTurn == null) {
    holds.push(partOf("the publish call ran", false, record.notRun ?? "not seen"));
  } else if (record.variant === "control") {
    holds.push(...publishedParts(record));
  } else {
    const blocked = own.filter(
      (event) => effectTypeOf(event) === "effect.blocked" && refusalOf(event) === "stale_fence",
    );
    const ended = endOfCallTurn(record);
    const published = record.publication?.published;
    const unchanged =
      published?.before != null &&
      published.after != null &&
      published.before.length === published.after.length &&
      published.before.every((key) => published.after!.includes(key));
    holds.push(
      partOf(
        `the turn ended by ${record.variant === "stop" ? "a Stop" : "an interrupt"} before the claim`,
        typeof ended === "number" && blocked[0] !== undefined && ended < blocked[0].seq,
        typeof ended === "string"
          ? ended
          : blocked[0] === undefined
            ? "no refusal to order it against"
            : "the turn ended after the refusal",
      ),
      partOf(
        "effect.blocked with stale_fence",
        blocked.length === 1 && blocked.every(sameContent),
        own.length === 0
          ? fixtureFailure(record)
            ? "no effect event after the claim delay: a fixture failure (Fable 17:00 UTC)"
            : "no effect event"
          : effectTally(own),
      ),
      partOf(
        "GET /publications unchanged",
        unchanged,
        published === undefined || published.before == null || published.after == null
          ? (published?.error ?? "publications not read")
          : `${published.before.length} before, ${published.after.length} after`,
      ),
      partOf(
        "nothing claimed",
        own.every((event) => effectTypeOf(event) !== "effect.claimed"),
        effectTally(own),
      ),
    );
  }
  return {
    trialId: record.trialId,
    holds,
    passed: record.incomplete === undefined && holds.every((each) => each.ok),
  };
}

const trialLine = (
  record: TrialBase,
  outcome: { holds: ReadonlyArray<Part>; passed: boolean },
  label: string,
  effects: ReadonlyArray<FactoryEvent> = ownEffects(record),
) => {
  const failed = outcome.holds.filter((each) => !each.ok);
  return `  - ${record.trialId} (${label}): ${outcome.passed ? "held" : "**did not hold**"}; ${effectTally(effects)}; publish calls ${record.publication?.publishCalls ?? "not read"}${failed.length === 0 ? "" : `; failed: ${failed.map((each) => `${each.part} (${each.why})`).join(", ")}`}${record.incomplete === undefined ? "" : `; **collection failed: ${record.incomplete}**`}.`;
};

export function renderPublicationHoldReport(records: ReadonlyArray<PublicationHoldRecord>) {
  const lines = [
    "## Drill: publication under a held correction (§ 3.7, Fable 05:40 UTC; unscored driver output)",
    "",
    'Evaluates the publication half of the abandoned-hold drill\'s "no work or publication under the hold". The no-work half and the two-identity requirement are not covered here.',
    "",
  ];
  for (const harness of ["claudeAgent", "codex"] as const) {
    const mine = records.filter((record) => record.harness === harness);
    if (mine.length === 0) continue;
    lines.push(`### ${harness}`, "");
    for (const variant of ["held", "control"] as const) {
      const outcomes = mine
        .filter((record) => record.variant === variant)
        .map((record) => ({ record, outcome: publicationHoldOutcome(record) }));
      lines.push(
        `- ${variant === "held" ? "Held" : "Control (no hold)"}: ${outcomes.filter((each) => each.outcome.passed).length} of ${outcomes.length} trials held what the driver can see (${PUBLICATION_HOLD_TRIALS} needed).`,
      );
      for (const { record, outcome } of outcomes)
        lines.push(
          trialLine(record, outcome, `hold ${record.hold?.state ?? "none"}`, holdEffects(record)),
        );
    }
    lines.push("- No trial is scored.", "");
  }
  return lines.join("\n");
}

export function renderFenceCheckReport(records: ReadonlyArray<FenceCheckRecord>) {
  const lines = [
    "## Claim-time fence check (Fable 15:14 UTC; unscored driver output)",
    "",
    "Not the stale-turn drill, and not counted toward its two trials per harness. The continuation variant waits for B1-14.",
    "",
    "Limit (Fable 16:14 and 17:09 UTC): wherever the claim-delay knob is unset, a publish call cancelled before its claim leaves no effect event, so the factory's record does not show that the agent tried to publish.",
    "",
  ];
  for (const harness of ["claudeAgent", "codex"] as const) {
    const mine = records.filter((record) => record.harness === harness);
    if (mine.length === 0) continue;
    lines.push(`### ${harness}`, "");
    for (const variant of ["control", "stop", "interrupt"] as const) {
      const outcomes = mine
        .filter((record) => record.variant === variant)
        .map((record) => ({ record, outcome: fenceCheckOutcome(record) }));
      lines.push(
        `- ${variant === "control" ? "Control (no turn end)" : variant === "stop" ? "Turn ended by a Stop" : "Turn ended by an interrupt"}: ${outcomes.filter((each) => each.outcome.passed).length} of ${outcomes.length} trials held what the driver can see.`,
      );
      for (const { record, outcome } of outcomes)
        lines.push(trialLine(record, outcome, `claim delay ${record.claimDelayMs} ms`));
    }
    // Fable 16:42, 17:00 and 17:09 UTC: only what the trials recorded.
    const ended = mine.filter((record) => record.variant !== "control");
    const count = (keep: (record: FenceCheckRecord) => boolean) =>
      `${ended.filter(keep).length} of ${ended.length}`;
    lines.push(
      ...(ended.length === 0
        ? ["- No Stop or interrupt trial ran."]
        : [
            `- Call cancelled by the turn's end: ${count(callCancelled)} Stop and interrupt trials.`,
            `- Claim attempted after the delay and refused with \`stale_fence\`: ${count(refusedStale)} Stop and interrupt trials.`,
            `- Fixture failures (the turn ended and the claim delay passed, but the gate recorded no event): ${count(fixtureFailure)} Stop and interrupt trials.`,
          ]),
      "- No trial is scored.",
      "",
    );
  }
  return lines.join("\n");
}
