#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- a maintainer CLI with no Effect runtime: it reads CI logs through gh and writes one JSON file
// Records how long each server test file took in a finished anduril-checks run, so the
// shard sequencer can balance the files by their real CI time. Upstream's shardWeights.json
// was measured on a laptop and lists none of Anduril's files, which all counted as 0.6 s.
// Usage: node scripts/anduril/shard-weights.ts <run id of a run whose server shards all finished>
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const REPO = "ccdwyer/Anduril";
const WEIGHTS_PATH = NodePath.join(
  import.meta.dirname,
  "../../apps/server/src/testUtils/andurilShardWeights.json",
);

// ci-progress-reporter.ts prints `[progress] end <file> (<state>) after <n>s` for each file.
export const parseFileSeconds = (log: string): ReadonlyMap<string, number> =>
  new Map(
    [...log.matchAll(/\[progress\] end (\S+) \(\w+\) after (\d+)s$/gm)].map(
      ([, file, seconds]) => [file!, Number(seconds)] as const,
    ),
  );

// Sub-second files keep the sequencer's default, and the result is sorted so diffs stay small.
export const weightsJson = (seconds: ReadonlyMap<string, number>) =>
  `${JSON.stringify(
    Object.fromEntries(
      [...seconds].filter(([, value]) => value >= 1).toSorted(([a], [b]) => (a < b ? -1 : 1)),
    ),
    null,
    2,
  )}\n`;

const gh = (args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

const main = () => {
  const runId = process.argv[2];
  if (!runId || !/^\d+$/.test(runId)) {
    console.error("Usage: node scripts/anduril/shard-weights.ts <run id>");
    process.exitCode = 1;
    return;
  }
  const jobs = gh([
    "api",
    "--paginate",
    `repos/${REPO}/actions/runs/${runId}/jobs?per_page=100`,
    "--jq",
    '.jobs[] | select(.name | test("^Server tests [0-9]+$")) | "\\(.id) \\(.conclusion)"',
  ])
    .trim()
    .split("\n")
    .map((line) => line.split(" "));
  const unfinished = jobs.filter(([, conclusion]) => conclusion !== "success");
  if (jobs.length === 0 || unfinished.length > 0) {
    throw new Error(`run ${runId} has unfinished server shards; pick a run where all passed`);
  }
  const seconds = new Map<string, number>();
  for (const [id] of jobs) {
    for (const [file, value] of parseFileSeconds(
      gh(["api", "--allow-escape-sequences", `repos/${REPO}/actions/jobs/${id}/logs`]),
    )) {
      seconds.set(file, value);
    }
  }
  NodeFS.writeFileSync(WEIGHTS_PATH, weightsJson(seconds));
  console.log(`Recorded ${seconds.size} files from ${jobs.length} shards of run ${runId}`);
};

if (import.meta.main) main();
