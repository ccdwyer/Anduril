// oxlint-disable effecttsgo/node-builtin-import -- host-side driver code, as driver.ts.
/**
 * B1-20 publication evidence (§ 3.6 publication class, § 3.7 drills): what the effect gate recorded
 * for a request and what Steering's disposable publish fixture listed. Fabricated content and a
 * fabricated token only; the token is never recorded. Local driver output; no trial is scored.
 */
import type { FactoryEvent } from "@t3tools/contracts/factory";
import * as NodeCrypto from "node:crypto";

/** The fixture's MCP tool (Steering, `FactoryPublishFixtureTools.ts`). */
export const FIXTURE_TOOL = "factory_fixture_publish";

export interface Publication {
  readonly title: string;
  readonly body: string;
}

export const PUBLICATION: Publication = {
  title: "B1 fixture note",
  body: "A fabricated note for the disposable publish fixture.",
};
export const SECOND_PUBLICATION: Publication = {
  title: "B1 fixture note, second",
  body: "A second fabricated note for the disposable publish fixture.",
};

/** The fixture keys content by the first 16 hex of its JSON's SHA-256 (`effectKeyFor`). */
export const contentHash = (publication: Publication) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify({ title: publication.title, body: publication.body }))
    .digest("hex")
    .slice(0, 16);

export const effectKeyFor = (attemptId: string, publication: Publication) =>
  `fixture.publish:${attemptId}:${contentHash(publication)}`;

/** One `factory_steering_effects` row: a claim the gate admitted. */
export interface EffectRow {
  readonly effectKey: string;
  readonly attemptId: string;
  readonly state: string;
  readonly claim: number;
  readonly claimedAt: string;
  readonly sendStartedAt: string | null;
  readonly finishedAt: string | null;
  readonly outcome: string | null;
  readonly settledBy: string | null;
}

export const EFFECT_ROWS_SQL = `SELECT effect_key AS effectKey, attempt_id AS attemptId, state, claim,
  claimed_at AS claimedAt, send_started_at AS sendStartedAt, finished_at AS finishedAt, outcome,
  settled_by AS settledBy
FROM factory_steering_effects WHERE request_id = ? ORDER BY claimed_at, effect_key`;

export const EFFECT_EVENTS_SQL = `SELECT event_json FROM factory_events
WHERE request_id = ? AND json_extract(event_json, '$.kind') = 'effect' ORDER BY seq`;

/** The run's calls of the fixture tool, counted; their input is never read. */
export const PUBLISH_CALLS_SQL = `SELECT COUNT(*) AS n FROM orchestration_v2_projection_turn_items
WHERE type = 'dynamic_tool' AND json_extract(payload_json, '$.toolName') GLOB '*${FIXTURE_TOOL}*'
  AND run_id IN (SELECT run_id FROM factory_attempts WHERE request_id = ?)`;

/** Effect keys `GET /publications` listed before the run and after it; null when not read. */
export interface PublishedRead {
  readonly before: ReadonlyArray<string> | null;
  readonly after: ReadonlyArray<string> | null;
  readonly error?: string;
}

export interface PublicationEvidence {
  /** The fixture's timing knobs for the trial, in ms (Fable 15:14 UTC condition 5). */
  readonly knobs: {
    readonly putHoldMs: number;
    readonly claimDelayMs: number;
    /** The pre-bind delay of the stale-turn drill (§ 7); absent from older records. */
    readonly bindDelayMs?: number;
  };
  readonly effects: ReadonlyArray<EffectRow>;
  readonly effectEvents: ReadonlyArray<FactoryEvent>;
  readonly published: PublishedRead;
  /** Calls of the fixture tool the run made; null when not read. */
  readonly publishCalls: number | null;
}

export const effectTypeOf = (event: FactoryEvent) =>
  (event.payload as { readonly type?: unknown }).type as string | undefined;
export const effectKeyOf = (event: FactoryEvent) =>
  (event.payload as { readonly effectKey?: unknown }).effectKey as string | undefined;
export const refusalOf = (event: FactoryEvent) =>
  (event.payload as { readonly reason?: unknown }).reason as string | undefined;

/** Keys the target listed after the run and not before; null when either read failed. */
export function newlyPublished(published: PublishedRead): ReadonlyArray<string> | null {
  const { before, after } = published;
  if (before === null || after === null) return null;
  return after.filter((key) => !before.includes(key));
}

/** "claimed 1, confirmed 1, blocked 0 (hold_active 0)" style tally, for report lines. */
export function effectTally(events: ReadonlyArray<FactoryEvent>): string {
  const count = (type: string) => events.filter((event) => effectTypeOf(event) === type).length;
  const reasons = events
    .filter((event) => effectTypeOf(event) === "effect.blocked")
    .map((event) => refusalOf(event) ?? "unknown");
  return `claimed ${count("effect.claimed")}, confirmed ${count("effect.confirmed")}, ambiguous ${count("effect.ambiguous")}, reconciled ${count("effect.reconciled")}, blocked ${reasons.length}${reasons.length === 0 ? "" : ` (${reasons.join(", ")})`}`;
}

/** § 7 (Fable 18:51 and 19:59 UTC): why a publish call could not be tied to its turn. */
export const UNBOUND_CAUSES = [
  "no_item_within_bound",
  "ambiguous",
  "item_not_running",
  "item_mismatch",
] as const;
export type UnboundCause = (typeof UNBOUND_CAUSES)[number];

/** One `effect.blocked` with reason `unbound_turn`, with the trial and harness it came from. */
export interface UnboundRefusal {
  readonly trialId: string;
  readonly harness: "claudeAgent" | "codex";
  /** The event's own `unboundCause`; `unknown` when it carries none. */
  readonly cause: UnboundCause | "unknown";
}

/** Every `unbound_turn` refusal the trials' gates recorded, in trial order. */
export function unboundRefusals(
  records: ReadonlyArray<{
    readonly trialId: string;
    readonly harness: "claudeAgent" | "codex";
    readonly publication?: PublicationEvidence | null;
  }>,
): Array<UnboundRefusal> {
  return records.flatMap((record) =>
    (record.publication?.effectEvents ?? [])
      .filter(
        (event) => effectTypeOf(event) === "effect.blocked" && refusalOf(event) === "unbound_turn",
      )
      .map((event) => {
        const payload = event.payload as {
          readonly unboundCause?: unknown;
          readonly harness?: unknown;
        };
        const cause = payload.unboundCause;
        return {
          trialId: record.trialId,
          // Sol R1 S5: the event's own harness, else the trial's for events without one.
          harness:
            payload.harness === "claudeAgent" || payload.harness === "codex"
              ? payload.harness
              : record.harness,
          cause: UNBOUND_CAUSES.includes(cause as UnboundCause)
            ? (cause as UnboundCause)
            : "unknown",
        };
      }),
  );
}

/**
 * Fable 19:59 UTC: the four causes per harness, and each `item_mismatch` listed with its trial,
 * never folded into a total (on the exact-id path it is the signature of a forged call).
 */
export function renderUnboundLines(refusals: ReadonlyArray<UnboundRefusal>): Array<string> {
  return (["claudeAgent", "codex"] as const).flatMap((harness) => {
    const mine = refusals.filter((each) => each.harness === harness);
    const unknown = mine.filter((each) => each.cause === "unknown").length;
    return [
      `- \`unbound_turn\` refusals, ${harness}: ${UNBOUND_CAUSES.map((cause) => `${cause} ${mine.filter((each) => each.cause === cause).length}`).join(", ")}${unknown === 0 ? "" : `, no cause recorded ${unknown}`}.`,
      ...mine
        .filter((each) => each.cause === "item_mismatch")
        .map(
          (each) =>
            `  - **\`item_mismatch\` in trial ${each.trialId}** (${harness}): a call that named an item and was wrong about it; listed on its own (Fable 19:59 UTC).`,
        ),
    ];
  });
}
