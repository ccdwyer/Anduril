import type { FactoryActivityClientState } from "@t3tools/client-runtime/state/factory-activity";
import type { FactoryEvent, FactoryWaitClass } from "@t3tools/contracts";
import { FACTORY_TURN_STARTED, foldFactoryEvents } from "@t3tools/shared/factoryActivity";

import deadWorkerCaptureJson from "../../../../../scripts/factory/baseline/replay/captures/worker/dead-worker.json";
import guiInteractionCaptureJson from "../../../../../scripts/factory/baseline/replay/captures/worker/gui-interaction.json";
import quietBuildCaptureJson from "../../../../../scripts/factory/baseline/replay/captures/worker/quiet-build.json";

/**
 * Fable 2026-12-08 06:23 UTC (#7): both scored captures render strictly at `anchor_ms + 120_000`
 * with a frozen clock that never ticks with wall time.
 */
export const R17_FIXED_OFFSET_MS = 120_000;

/**
 * Constant epoch shift so capture monotonic ms map to realistic ISO timestamps while preserving
 * every relative elapsed duration, wait age, and clock offset to the exact millisecond.
 */
const CAPTURE_BASE_EPOCH_MS = Date.UTC(2026, 11, 5, 12, 0, 0);

export type R17ScoredCaptureId = "quiet-build" | "dead-worker";
export type R17PracticeCaptureId = "gui-interaction";
export type R17CaptureId = R17ScoredCaptureId | R17PracticeCaptureId;

export interface RawWorkerCaptureEvent {
  readonly event_id: string;
  readonly step_id: string;
  readonly attempt_id: string;
  readonly turn_epoch: number;
  readonly emitter_id: string;
  readonly emitter_epoch: number;
  readonly source_seq: number;
  readonly observed_at: number;
  readonly received_at: number;
  readonly replayed?: boolean;
  readonly kind: string;
  readonly label: string;
  readonly clock_offset_ms?: number | null;
  readonly wait?: {
    readonly id: string;
    readonly class: string;
    readonly unblocker: string;
    readonly warn_ms: number;
    readonly deadline_ms: number | null;
  };
  readonly wait_id?: string;
  readonly probe?: "progress" | "no_progress" | "unknown";
  readonly failure_signature?: string;
}

export interface RawWorkerCapture {
  readonly id: string;
  readonly description: string;
  readonly anchor_ms: number;
  readonly end_ms: number;
  readonly events: ReadonlyArray<RawWorkerCaptureEvent>;
}

export interface R17CaptureSnapshot {
  readonly captureId: R17CaptureId;
  readonly capturePath: string;
  readonly anchorMs: number;
  readonly offsetMs: number;
  readonly evaluatedAtMs: number;
  readonly fixedNowMs: number;
  readonly clientState: FactoryActivityClientState;
}

export interface R17ScenarioAnswers {
  readonly lastAction: string;
  readonly currentState: string;
  readonly whetherToIntervene: string;
}

export interface R17ScenarioResult {
  readonly slot: "Scenario A" | "Scenario B";
  readonly captureId: R17ScoredCaptureId;
  readonly capturePath: string;
  readonly anchorMs: number;
  readonly evaluatedAtMs: number;
  readonly windowSize: string;
  readonly elapsed: string;
  readonly elapsedMs: number;
  readonly answers: R17ScenarioAnswers;
}

export type R17KeyboardCheckVerdict = "pass" | "fail" | "not_recorded";

export interface R17WalkthroughRecord {
  readonly commitSha: string;
  readonly recordedAtIso: string;
  readonly browserUserAgent: string;
  readonly windowSize: string;
  readonly fixedOffsetMs: number;
  readonly practiceRevealUsed: boolean;
  readonly practiceCaptureId: R17PracticeCaptureId;
  readonly practiceCapturePath: string;
  readonly practiceElapsed: string | null;
  readonly practiceElapsedMs: number | null;
  readonly randomizedOrder: {
    readonly scenarioA: R17ScoredCaptureId;
    readonly scenarioB: R17ScoredCaptureId;
  };
  readonly scenarios: readonly [R17ScenarioResult, R17ScenarioResult];
  readonly keyboardCheck: R17KeyboardCheckVerdict;
}

const VALID_WAIT_CLASSES = new Set<string>([
  "build_link",
  "test_run",
  "lint",
  "dependency_install",
  "tool",
  "approval",
  "user_input",
  "unclassified",
]);

function normalizeWaitClass(raw: string): FactoryWaitClass {
  return VALID_WAIT_CLASSES.has(raw) ? (raw as FactoryWaitClass) : "unclassified";
}

const CAPTURE_REGISTRY: Readonly<
  Record<R17CaptureId, { readonly capture: RawWorkerCapture; readonly path: string }>
> = {
  "quiet-build": {
    capture: quietBuildCaptureJson as RawWorkerCapture,
    path: "scripts/factory/baseline/replay/captures/worker/quiet-build.json",
  },
  "dead-worker": {
    capture: deadWorkerCaptureJson as RawWorkerCapture,
    path: "scripts/factory/baseline/replay/captures/worker/dead-worker.json",
  },
  "gui-interaction": {
    capture: guiInteractionCaptureJson as RawWorkerCapture,
    path: "scripts/factory/baseline/replay/captures/worker/gui-interaction.json",
  },
};

/**
 * Adapts an unmodified A-gate live worker capture up to `upToMs` into sequenced `FactoryEvent`
 * envelopes for `foldFactoryEvents` (Sol N1: a captured check-in carrying a `probe` splits into a
 * `liveness` check-in event plus a `liveness` probe event, and the first action of an attempt maps
 * to `FACTORY_TURN_STARTED` so the fold tracks turn state faithfully from the captured timestamps).
 */
function adaptCaptureToFactoryEvents(
  capture: RawWorkerCapture,
  upToMs: number,
): ReadonlyArray<FactoryEvent> {
  const ordered = capture.events
    .filter((event) => event.received_at <= upToMs)
    .toSorted((left, right) => left.received_at - right.received_at);

  const handshakenEpochs = new Set<string>();
  const startedAttempts = new Set<string>();
  const openWaitIds: string[] = [];
  const out: FactoryEvent[] = [];
  let seq = 0;

  for (const event of ordered) {
    const receivedAt = CAPTURE_BASE_EPOCH_MS + event.received_at;
    const observedAt = CAPTURE_BASE_EPOCH_MS + event.observed_at;
    const base = {
      requestId: `r17-${capture.id}`,
      runId: `run-${capture.id}`,
      stepId: event.step_id,
      attemptId: event.attempt_id,
      turnEpoch: event.turn_epoch,
      leaseFence: 1,
      emitterId: event.emitter_id,
      emitterEpoch: event.emitter_epoch,
      sourceSeq: event.source_seq,
      observedAt,
      receivedAt,
      replayed: event.replayed ?? false,
      label: event.label,
      intentRevision: 0,
      late: false,
    };

    if (event.kind === "liveness") {
      const epochKey = `${event.emitter_id}#${event.emitter_epoch}`;
      const isHandshake = !handshakenEpochs.has(epochKey);
      handshakenEpochs.add(epochKey);
      seq += 1;
      out.push({
        ...base,
        eventId: event.event_id,
        seq,
        kind: "liveness",
        payload: {
          type: isHandshake ? "handshake" : "check_in",
          ...(event.clock_offset_ms === undefined
            ? {}
            : { clockOffsetMs: event.clock_offset_ms, clockUncertaintyMs: 0 }),
        },
      } as unknown as FactoryEvent);

      const activeWaitId = openWaitIds.at(-1);
      if (event.probe !== undefined && activeWaitId !== undefined) {
        seq += 1;
        out.push({
          ...base,
          eventId: `${event.event_id}:probe`,
          seq,
          kind: "liveness",
          payload: {
            type: "probe",
            waitId: activeWaitId,
            probe: event.probe,
          },
        } as unknown as FactoryEvent);
      }
      continue;
    }

    if (event.kind === "wait_opened" && event.wait !== undefined) {
      openWaitIds.push(event.wait.id);
      seq += 1;
      out.push({
        ...base,
        eventId: event.event_id,
        seq,
        kind: "wait_opened",
        payload: {
          type: "wait_opened",
          waitId: event.wait.id,
          waitClass: normalizeWaitClass(event.wait.class),
          unblocker: event.wait.unblocker,
          warnMs: event.wait.warn_ms,
          deadlineMs: event.wait.deadline_ms,
        },
      } as unknown as FactoryEvent);
      continue;
    }

    if (event.kind === "wait_closed" && event.wait_id !== undefined) {
      const index = openWaitIds.lastIndexOf(event.wait_id);
      if (index !== -1) openWaitIds.splice(index, 1);
      seq += 1;
      out.push({
        ...base,
        eventId: event.event_id,
        seq,
        kind: "wait_closed",
        payload: {
          type: "wait_closed",
          waitId: event.wait_id,
          outcome: event.failure_signature === undefined ? "completed" : "failed",
          ...(event.failure_signature === undefined
            ? {}
            : { failureSignature: event.failure_signature }),
        },
      } as unknown as FactoryEvent);
      continue;
    }

    if (event.kind === "action") {
      // First real action of an attempt opens activeTurns without inserting any synthetic row.
      const attemptKey = event.attempt_id || event.emitter_id;
      const itemKind = startedAttempts.has(attemptKey) ? "command_execution" : FACTORY_TURN_STARTED;
      startedAttempts.add(attemptKey);
      seq += 1;
      out.push({
        ...base,
        eventId: event.event_id,
        seq,
        kind: "action",
        payload: { type: "action", itemKind },
      } as unknown as FactoryEvent);
      continue;
    }

    if (event.kind === "evidence") {
      seq += 1;
      out.push({
        ...base,
        eventId: event.event_id,
        seq,
        kind: "evidence",
        payload: { type: "evidence", artifactRef: event.event_id },
      } as unknown as FactoryEvent);
    }
  }

  return out;
}

/**
 * Builds a deterministic, frozen `FactoryActivityClientState` for one unmodified A-gate capture
 * at `capture.anchor_ms + offsetMs`. Defaults to Fable's fixed `120_000` ms offset.
 */
export function buildWalkthroughSnapshot(
  captureId: R17CaptureId,
  offsetMs: number = R17_FIXED_OFFSET_MS,
): R17CaptureSnapshot {
  const { capture, path } = CAPTURE_REGISTRY[captureId];
  const evaluatedAtMs = capture.anchor_ms + offsetMs;
  const fixedNowMs = CAPTURE_BASE_EPOCH_MS + evaluatedAtMs;
  const events = adaptCaptureToFactoryEvents(capture, evaluatedAtMs);
  const projection = foldFactoryEvents(events);
  return {
    captureId,
    capturePath: path,
    anchorMs: capture.anchor_ms,
    offsetMs,
    evaluatedAtMs,
    fixedNowMs,
    clientState: {
      projection,
      serverOffsetMs: 0,
      receivedAt: fixedNowMs,
    },
  };
}

/**
 * Fable 2026-12-08 06:23 UTC (#1): format elapsed time to 0.1 s with NO rounding (truncation).
 */
export function formatElapsedTenthsNoRound(elapsedMs: number): string {
  const clampedMs = Math.max(0, elapsedMs);
  const tenths = Math.floor(clampedMs / 100);
  const wholeSeconds = Math.floor(tenths / 10);
  const remainderTenths = tenths % 10;
  return `${wholeSeconds}.${remainderTenths} s`;
}

/**
 * Fable 2026-12-08 06:23 UTC (#4): randomize Scenario A and Scenario B order at session start.
 */
export function pickRandomizedScoredOrder(
  randomBit?: () => number,
): readonly [R17ScoredCaptureId, R17ScoredCaptureId] {
  const bit =
    randomBit !== undefined
      ? randomBit() & 1
      : (() => {
          const bytes = new Uint8Array(1);
          crypto.getRandomValues(bytes);
          return (bytes[0] ?? 0) & 1;
        })();
  return bit === 0 ? ["quiet-build", "dead-worker"] : ["dead-worker", "quiet-build"];
}

export function formatWalkthroughRecordJson(record: R17WalkthroughRecord): string {
  return JSON.stringify(record, null, 2);
}

export function formatWalkthroughRecordMarkdown(record: R17WalkthroughRecord): string {
  const lines = [
    "# R17 Activity Panel Walkthrough Record",
    "",
    `- Commit SHA: \`${record.commitSha}\``,
    `- Recorded at (UTC): \`${record.recordedAtIso}\``,
    `- Browser user agent: \`${record.browserUserAgent}\``,
    `- Window size: \`${record.windowSize}\``,
    `- Fixed view offset: \`anchor_ms + ${record.fixedOffsetMs} ms\` (no wall-clock ticking)`,
    `- Practice reveal used: \`${String(record.practiceRevealUsed)}\`${
      record.practiceRevealUsed && record.practiceElapsed !== null
        ? ` (\`${record.practiceCaptureId}\`, ${record.practiceElapsed})`
        : ""
    }`,
    `- Randomized order: Scenario A = \`${record.randomizedOrder.scenarioA}\`, Scenario B = \`${record.randomizedOrder.scenarioB}\``,
    `- Unclocked keyboard check: \`${record.keyboardCheck}\``,
    "",
  ];

  for (const scenario of record.scenarios) {
    lines.push(
      `## ${scenario.slot} (\`${scenario.captureId}\`)`,
      "",
      `- Capture: \`${scenario.capturePath}\``,
      `- Evaluated at: \`anchor_ms (${scenario.anchorMs}) + ${record.fixedOffsetMs} ms = ${scenario.evaluatedAtMs} ms\``,
      `- Window size at reveal: \`${scenario.windowSize}\``,
      `- Elapsed: **${scenario.elapsed}** (\`${scenario.elapsedMs.toFixed(1)} ms\`)`,
      "- Verbatim answers:",
      `  1. Last action: ${JSON.stringify(scenario.answers.lastAction)}`,
      `  2. Current state: ${JSON.stringify(scenario.answers.currentState)}`,
      `  3. Whether to intervene: ${JSON.stringify(scenario.answers.whetherToIntervene)}`,
      "",
    );
  }

  return lines.join("\n");
}
