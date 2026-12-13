import type { FactoryIdeationRoundChange } from "@t3tools/contracts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .toSorted();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
};

const flatten = (value: unknown, path: string, into: Map<string, unknown>) => {
  const entries = Array.isArray(value)
    ? value.map((item, index) => [String(index), item] as const)
    : isRecord(value)
      ? Object.entries(value).filter(([, item]) => item !== undefined)
      : null;
  if (entries === null || entries.length === 0) {
    into.set(path, value);
    return into;
  }
  for (const [key, item] of entries)
    flatten(item, `${path}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`, into);
  return into;
};

/** Leaf-level changes between two version contents, as JSON pointer paths in sorted order. */
export const diffVersionContent = (
  before: unknown,
  after: unknown,
): ReadonlyArray<FactoryIdeationRoundChange> => {
  const was = flatten(before ?? {}, "", new Map());
  const now = flatten(after ?? {}, "", new Map());
  const paths = [...new Set([...was.keys(), ...now.keys()])].toSorted();
  return paths.flatMap((path): ReadonlyArray<FactoryIdeationRoundChange> => {
    const hadIt = was.has(path);
    const hasIt = now.has(path);
    const prior = hadIt ? canonical(was.get(path)) : null;
    const next = hasIt ? canonical(now.get(path)) : null;
    if (prior === next) return [];
    return [
      {
        path,
        kind: !hadIt ? "added" : !hasIt ? "removed" : "changed",
        before: prior,
        after: next,
      },
    ];
  });
};
