import { assert, describe, it } from "@effect/vitest";

import {
  commandSubtrees,
  cpuDeltaNs,
  parseHelperOutput,
  parseProcessTable,
  subtreeTotals,
  subtreesReadable,
  type CpuReading,
} from "./FactoryCpuProbe.ts";

const S = 1_000_000_000;
const sample = (
  table: string,
  readings: Record<number, [string, number] | null>,
  harness = 10,
): ReadonlyMap<string, number> => {
  const rows = parseProcessTable(table)!;
  const map = new Map<number, CpuReading | null>(
    Object.entries(readings).map(([pid, value]) => [
      Number(pid),
      value === null ? null : { start: value[0], cpuNs: value[1] },
    ]),
  );
  return subtreeTotals(commandSubtrees(rows, harness), map);
};

describe("FactoryCpuProbe (B1-4)", () => {
  it("parses only well-formed process tables and helper output", () => {
    assert.deepStrictEqual(parseProcessTable("  1 0\n 20 1\n"), [
      { pid: 1, ppid: 0 },
      { pid: 20, ppid: 1 },
    ]);
    assert.strictEqual(parseProcessTable("20 1 node\n"), undefined);
    assert.strictEqual(parseProcessTable("x 1\n"), undefined);
    assert.deepStrictEqual(
      [...parseHelperOutput("20 5 3 4\n21 -\n", [20, 21])!],
      [
        [20, { start: "5", cpuNs: 7 }],
        [21, null],
      ],
    );
    assert.strictEqual(parseHelperOutput("20 5 3 4\n", [20, 21]), undefined);
    assert.strictEqual(parseHelperOutput("21 5 3 4\n", [20]), undefined);
    assert.strictEqual(parseHelperOutput("20 5 3\n", [20]), undefined);
    assert.strictEqual(parseHelperOutput("20 5 -3 4\n", [20]), undefined);
  });

  it("keeps the harness itself and unrelated processes out of every subtree", () => {
    const rows = parseProcessTable("10 1\n20 10\n21 20\n30 10\n99 1\n")!;
    assert.deepStrictEqual(
      [...commandSubtrees(rows, 10)].map(([top, members]) => [top, [...members].sort()]),
      [
        [20, [20, 21]],
        [30, [30]],
      ],
    );
  });

  it("sees CPU from many short children that a parent reaps between probes", () => {
    // Fable check 1: a silent parent (20) runs sequential busy children, each under 1 s. At each
    // probe at most one child is alive; the reaped ones show up in the parent's children time.
    const first = sample("10 1\n20 10\n41 20\n", {
      20: ["7", 0.01 * S + 9.6 * S],
      41: ["8", 0.3 * S],
    });
    const second = sample("10 1\n20 10\n77 20\n", {
      20: ["7", 0.01 * S + 19.5 * S],
      77: ["9", 0.2 * S],
    });
    assert.isAtLeast(cpuDeltaNs(first, second), 9.5 * S);
  });

  it("still lets an idle long-lived sibling read as no CPU growth", () => {
    // Fable check 2: a hung command (20) next to an idle daemon (30) that ticks over slightly.
    const first = sample("10 1\n20 10\n30 10\n", { 20: ["7", 2 * S], 30: ["8", 5 * S] });
    const second = sample("10 1\n20 10\n30 10\n", {
      20: ["7", 2 * S],
      30: ["8", 5 * S + 10_000_000],
    });
    assert.isBelow(cpuDeltaNs(first, second), 100_000_000);
  });

  it("counts a child reaped mid-interval once, not twice", () => {
    // Fable check 3: child 21 used 3 s by the first probe and 1 s more before its parent reaped it.
    const first = sample("10 1\n20 10\n21 20\n", { 20: ["7", 0], 21: ["8", 3 * S] });
    const second = sample("10 1\n20 10\n", { 20: ["7", 4 * S] });
    assert.strictEqual(cpuDeltaNs(first, second), 1 * S);
  });

  it("flags a sample in which a process exited between the table and the helper", () => {
    const subtrees = commandSubtrees(parseProcessTable("10 1\n20 10\n21 20\n")!, 10);
    const reading = { start: "7", cpuNs: 1 };
    assert.isTrue(
      subtreesReadable(
        subtrees,
        new Map([
          [20, reading],
          [21, reading],
        ]),
      ),
    );
    assert.isFalse(
      subtreesReadable(
        subtrees,
        new Map([
          [20, reading],
          [21, null],
        ]),
      ),
    );
  });

  it("never goes negative, counts a new subtree in full and a reused pid as new", () => {
    const first = sample("10 1\n20 10\n21 20\n", { 20: ["7", 1 * S], 21: ["8", 3 * S] });
    // 21 exited without being reaped: the subtree total fell.
    assert.strictEqual(cpuDeltaNs(first, sample("10 1\n20 10\n", { 20: ["7", 1 * S] })), 0);
    // Pid 20 now names a different process (new start time): its whole total is new CPU.
    assert.strictEqual(cpuDeltaNs(first, sample("10 1\n20 10\n", { 20: ["9", 2 * S] })), 2 * S);
  });
});
