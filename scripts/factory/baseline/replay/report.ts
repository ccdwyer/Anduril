// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A one-shot report script.
/**
 * Prints the A-8 silence table and the A-9 wait distribution table as Markdown, from the
 * synthetic fixtures and every live capture in captures/.
 *
 *   node scripts/factory/baseline/replay/report.ts
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { FIXTURES } from "./fixtures.ts";
import { type LiveTrace, liveToEnvelope, liveWaitObservations, silences } from "./live.ts";
import { fold, ingest, UNKNOWN_WAIT_WARN_MS, viewAt } from "./player.ts";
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

  const observed = summarizeWaits([
    ...FIXTURES.flatMap((fixture) => waitObservations(fixture.events, "synthetic", fixture.id)),
    ...captures.flatMap(({ name, trace }) => liveWaitObservations(trace, name)),
  ]);
  // Cold-start limits: each fixture wait's configured warning and deadline, and for live silence
  // with no classified wait the player's configured warning.
  const limits = new Map<string, string>();
  for (const event of FIXTURES.flatMap((fixture) => fixture.events)) {
    if (event.wait === undefined) continue;
    limits.set(
      `synthetic\u0000${event.wait.class}`,
      `warn ${seconds(event.wait.warn_ms)} s, deadline ${seconds(event.wait.deadline_ms)} s`,
    );
  }
  const unclassified = `warn ${seconds(UNKNOWN_WAIT_WARN_MS)} s (unclassified silence), no deadline`;
  const rows = [
    ...observed,
    ...[...limits.keys()]
      .filter((key) => !observed.some((row) => `${row.provenance}\u0000${row.class}` === key))
      .map((key) => ({ provenance: "synthetic", class: key.split("\u0000")[1], n: 0 }) as const),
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
          row.provenance === "live"
            ? unclassified
            : (limits.get(`${row.provenance}\u0000${row.class}`) ?? "none configured");
        return `| ${row.provenance} | ${row.class} | ${row.n} | ${stats.join(" | ")} | ${limit} |`;
      }),
    ].join("\n"),
  );
}

if (import.meta.main) main();
