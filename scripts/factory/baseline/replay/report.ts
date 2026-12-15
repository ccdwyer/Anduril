// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot report script.
/**
 * Prints the A-8 silence table and the A-9 wait distribution table as Markdown, from the
 * synthetic fixtures and every live capture in captures/.
 *
 *   node scripts/factory/baseline/replay/report.ts
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { FIXTURES } from "./fixtures.ts";
import type { WorkerCapture } from "./harness/capture.ts";
import { SCENARIOS } from "./harness/scenarios.ts";
import { type LiveTrace, liveToEnvelope, liveWaitObservations, silences } from "./live.ts";
import { fold, ingest, playUntil, UNKNOWN_WAIT_WARN_MS, viewAt } from "./player.ts";
import { summarizeWaits, waitObservations } from "./waits.ts";

const capturesDir = NodePath.join(import.meta.dirname, "captures");

export function loadCaptures(): Array<{ readonly name: string; readonly trace: LiveTrace }> {
  return NodeFS.readdirSync(capturesDir)
    .filter((file) => file.endsWith(".json"))
    .toSorted()
    .map((file) => ({
      name: file.replace(/\.json$/, ""),
      trace: JSON.parse(NodeFS.readFileSync(NodePath.join(capturesDir, file), "utf8")) as LiveTrace,
    }));
}

const workerDir = NodePath.join(capturesDir, "worker");

/** Live worker captures from harness/capture.ts. */
export function loadWorkerCaptures(): WorkerCapture[] {
  return NodeFS.readdirSync(workerDir)
    .filter((file) => file.endsWith(".json"))
    .toSorted()
    .map(
      (file) =>
        JSON.parse(NodeFS.readFileSync(NodePath.join(workerDir, file), "utf8")) as WorkerCapture,
    );
}

/** Wait samples from a worker capture. A wait its scenario stops on purpose is a hang, not a sample. */
export function workerWaitObservations(capture: WorkerCapture) {
  const steps = SCENARIOS.find((scenario) => scenario.id === capture.id)?.steps ?? [];
  const stopped = new Set(
    steps.flatMap((step) =>
      step.kind === "wait" && step.stop_after_ms !== undefined ? [step.id] : [],
    ),
  );
  return waitObservations(capture.events, "live", capture.id).filter(
    (observation) => !stopped.has(observation.wait_id ?? ""),
  );
}

const seconds = (ms: number | null) => (ms === null ? "—" : (ms / 1000).toFixed(1));

function main() {
  const captures = loadCaptures();
  const lines = [
    "| Capture | Silence from (s) | To (s) | Length (s) | Ended by | PM state +15 s | +30 s | +120 s |",
    "|---|---|---|---|---|---|---|---|",
  ];
  for (const { name, trace } of captures) {
    const records = ingest(liveToEnvelope(trace));
    for (const window of silences(trace, 30_000)) {
      const states = [15_000, 30_000, 120_000].map((offset) => {
        const now = window.from_ms + offset;
        if (now >= window.to_ms) return "(silence over)";
        return viewAt(fold(records.filter((r) => r.event.received_at <= now)), now).state;
      });
      lines.push(
        `| ${name} | ${seconds(window.from_ms)} | ${seconds(window.to_ms)} | ${seconds(window.to_ms - window.from_ms)} | ${window.ended_by} | ${states.join(" | ")} |`,
      );
    }
  }
  console.log(lines.join("\n"));

  const workers = loadWorkerCaptures();
  console.log(
    [
      "",
      "| Worker capture | Anchor (s) | End (s) | +15 s | +30 s | +120 s | Preregistered |",
      "|---|---|---|---|---|---|---|",
      ...workers.map((capture) => {
        const states = [15, 30, 120].map(
          (offset) => playUntil(capture, capture.anchor_ms + offset * 1000).state,
        );
        const expected = capture.expect.map((e) => e.states.join(" or ")).join(" / ");
        return `| ${capture.id} | ${seconds(capture.anchor_ms)} | ${seconds(capture.end_ms)} | ${states.join(" | ")} | ${expected} |`;
      }),
    ].join("\n"),
  );

  const observed = summarizeWaits([
    ...FIXTURES.flatMap((fixture) => waitObservations(fixture.events, "synthetic", fixture.id)),
    ...captures.flatMap(({ name, trace }) => liveWaitObservations(trace, name)),
    ...workers.flatMap(workerWaitObservations),
  ]);
  // Cold-start limits: each wait's configured warning and deadline, and for live silence with no
  // classified wait the player's configured warning.
  const limits = new Map<string, string>();
  const waitEvents = [
    ...FIXTURES.flatMap((fixture) => fixture.events.map((event) => ["synthetic", event] as const)),
    ...workers.flatMap((capture) => capture.events.map((event) => ["live", event] as const)),
  ];
  for (const [provenance, event] of waitEvents) {
    if (event.wait === undefined) continue;
    limits.set(
      `${provenance}\u0000${event.wait.class}`,
      `warn ${seconds(event.wait.warn_ms)} s, deadline ${seconds(event.wait.deadline_ms)} s`,
    );
  }
  const unclassified = `warn ${seconds(UNKNOWN_WAIT_WARN_MS)} s (unclassified silence), no deadline`;
  const rows = [
    ...observed,
    ...[...limits.keys()]
      .filter((key) => !observed.some((row) => `${row.provenance}\u0000${row.class}` === key))
      .map((key) => {
        const [provenance, waitClass] = key.split("\u0000");
        return { provenance, class: waitClass, n: 0 } as const;
      }),
  ];
  console.log(
    [
      "",
      "| Provenance | Wait class | n | p50 (s) | p95 (s) | min (s) | max (s) | Cold-start limit (NEW) |",
      "|---|---|---|---|---|---|---|---|",
      ...rows.map((row) => {
        const stats =
          "min_ms" in row
            ? [
                row.p50_ms === null ? "cold start" : seconds(row.p50_ms),
                row.p95_ms === null ? "cold start" : seconds(row.p95_ms),
                seconds(row.min_ms),
                seconds(row.max_ms),
              ]
            : ["cold start", "cold start", "—", "—"];
        const limit =
          limits.get(`${row.provenance}\u0000${row.class}`) ??
          (row.provenance === "live" ? unclassified : "none configured");
        return `| ${row.provenance} | ${row.class} | ${row.n} | ${stats.join(" | ")} | ${limit} |`;
      }),
    ].join("\n"),
  );
}

if (import.meta.main) main();
