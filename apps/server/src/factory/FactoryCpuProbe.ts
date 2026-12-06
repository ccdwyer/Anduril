/**
 * B1-4 CPU signal (Fable, 2026-12-06 02:58 UTC): per top-level command subtree under the harness,
 * own plus reaped-children CPU over its live processes, so a reap keeps the total exact. `ps`
 * gives only pid and ppid; no command line is ever read.
 */

/** 0.10 s of CPU per 10 s interval: the cold-start floor, configurable, not a target. */
export const FACTORY_CPU_FLOOR_NS = 100_000_000;

export type FactoryCpuUnknownCause =
  | "harness_pid_unknown"
  | "process_table_failed"
  | "cpu_helper_unavailable"
  | "no_baseline"
  | "process_changed"
  | "shared_harness_busy";

export interface ProcessTableRow {
  readonly pid: number;
  readonly ppid: number;
}

export interface CpuReading {
  /** Kernel start time; with the pid it identifies one process across samples. */
  readonly start: string;
  readonly cpuNs: number;
}

/** Totals by top-level subtree key (`pid:start` of the top-level process). */
export type SubtreeTotals = ReadonlyMap<string, number>;

const positiveInt = (text: string): number | undefined => {
  if (!/^[1-9][0-9]*$/.test(text)) return undefined;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : undefined;
};

/** `ps -A -o pid=,ppid=` output; undefined when any line is malformed. */
export function parseProcessTable(stdout: string): ReadonlyArray<ProcessTableRow> | undefined {
  const rows: ProcessTableRow[] = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const [pidText = "", ppidText = "", ...rest] = trimmed.split(/\s+/);
    const pid = positiveInt(pidText);
    const ppid = ppidText === "0" ? 0 : positiveInt(ppidText);
    if (pid === undefined || ppid === undefined || rest.length > 0) return undefined;
    rows.push({ pid, ppid });
  }
  return rows;
}

/**
 * Helper output for exactly the pids asked for: a reading, or null for a process it could not
 * read (gone since the table was taken). Undefined when the output is malformed in any way.
 */
export function parseHelperOutput(
  stdout: string,
  pids: ReadonlyArray<number>,
): ReadonlyMap<number, CpuReading | null> | undefined {
  const lines = stdout.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.length !== pids.length) return undefined;
  const readings = new Map<number, CpuReading | null>();
  for (const [index, line] of lines.entries()) {
    const fields = line.split(" ");
    if (positiveInt(fields[0] ?? "") !== pids[index]) return undefined;
    if (fields.length === 2 && fields[1] === "-") {
      readings.set(pids[index]!, null);
      continue;
    }
    const start = positiveInt(fields[1] ?? "");
    const self = fields[2] === "0" ? 0 : positiveInt(fields[2] ?? "");
    const children = fields[3] === "0" ? 0 : positiveInt(fields[3] ?? "");
    if (
      fields.length !== 4 ||
      start === undefined ||
      self === undefined ||
      children === undefined
    ) {
      return undefined;
    }
    readings.set(pids[index]!, { start: fields[1]!, cpuNs: self + children });
  }
  return readings;
}

/** Each top-level command process under the harness, with its live subtree (itself first). */
export function commandSubtrees(
  rows: ReadonlyArray<ProcessTableRow>,
  harnessPid: number,
): ReadonlyMap<number, ReadonlyArray<number>> {
  const children = new Map<number, number[]>();
  for (const row of rows) {
    if (row.pid === row.ppid) continue;
    const list = children.get(row.ppid) ?? [];
    list.push(row.pid);
    children.set(row.ppid, list);
  }
  const subtrees = new Map<number, ReadonlyArray<number>>();
  for (const top of children.get(harnessPid) ?? []) {
    const members: number[] = [];
    const pending = [top];
    const seen = new Set<number>();
    while (pending.length > 0) {
      const pid = pending.pop()!;
      if (seen.has(pid) || pid === harnessPid) continue;
      seen.add(pid);
      members.push(pid);
      pending.push(...(children.get(pid) ?? []));
    }
    subtrees.set(top, members);
  }
  return subtrees;
}

/** Whether the helper read every process in every subtree (none exited since the table). */
export function subtreesReadable(
  subtrees: ReadonlyMap<number, ReadonlyArray<number>>,
  readings: ReadonlyMap<number, CpuReading | null>,
): boolean {
  for (const members of subtrees.values()) {
    for (const pid of members) if (readings.get(pid) == null) return false;
  }
  return true;
}

/** Totals per top-level subtree. A subtree whose top-level process could not be read is left out. */
export function subtreeTotals(
  subtrees: ReadonlyMap<number, ReadonlyArray<number>>,
  readings: ReadonlyMap<number, CpuReading | null>,
): SubtreeTotals {
  const totals = new Map<string, number>();
  for (const [top, members] of subtrees) {
    const head = readings.get(top);
    if (head == null) continue;
    let total = 0;
    for (const pid of members) total += readings.get(pid)?.cpuNs ?? 0;
    totals.set(`${top}:${head.start}`, total);
  }
  return totals;
}

/**
 * CPU used since the previous sample: each continuing subtree's increase (a fall, from a process
 * that exited unreaped, counts as zero, never negative) plus each new subtree's full total.
 */
export function cpuDeltaNs(previous: SubtreeTotals, next: SubtreeTotals): number {
  let delta = 0;
  for (const [key, total] of next) {
    const before = previous.get(key);
    delta += before === undefined ? total : Math.max(0, total - before);
  }
  return delta;
}
