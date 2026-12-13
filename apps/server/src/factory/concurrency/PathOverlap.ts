/**
 * Write-footprint overlap between two factory requests (M5-4). A footprint is the union of the
 * paths a request declared and the paths its worktree was observed to change. Anything this
 * cannot place inside the repository counts as the whole repository, so doubt serializes.
 */

export type PathChange = string | { readonly from: string; readonly to: string };

export type UnknownFootprint =
  | { readonly unknown: "no-paths" }
  | { readonly unknown: "whole-repository"; readonly path: string }
  | { readonly unknown: "outside-repository"; readonly path: string };

export type FootprintRef = string | UnknownFootprint;

export interface PathConflict {
  readonly left: FootprintRef;
  readonly right: FootprintRef;
}

export interface PathOverlap {
  readonly overlaps: boolean;
  readonly conflicts: ReadonlyArray<PathConflict>;
}

type Claim =
  | { readonly kind: "path"; readonly raw: string; readonly keys: ReadonlyArray<string> }
  | { readonly kind: "unknown"; readonly ref: UnknownFootprint };

const GLOB_CHARS = /[*?[\]{}]/;

const claimOf = (raw: string): Claim => {
  const slashed = raw.normalize("NFC").replaceAll("\\", "/");
  if (slashed.startsWith("/") || /^[a-z]:\//i.test(slashed)) {
    return { kind: "unknown", ref: { unknown: "outside-repository", path: raw } };
  }
  const segments: Array<string> = [];
  for (const segment of slashed.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) {
        return { kind: "unknown", ref: { unknown: "outside-repository", path: raw } };
      }
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  const firstGlob = segments.findIndex((segment) => GLOB_CHARS.test(segment));
  const literal = firstGlob === -1 ? segments : segments.slice(0, firstGlob);
  if (literal.length === 0) {
    return { kind: "unknown", ref: { unknown: "whole-repository", path: raw } };
  }
  return { kind: "path", raw, keys: literal.map((segment) => segment.toLowerCase()) };
};

const claimsOf = (changes: ReadonlyArray<PathChange>): ReadonlyArray<Claim> =>
  changes.length === 0
    ? [{ kind: "unknown", ref: { unknown: "no-paths" } }]
    : changes.flatMap((change) =>
        typeof change === "string" ? [claimOf(change)] : [claimOf(change.from), claimOf(change.to)],
      );

const refOf = (claim: Claim): FootprintRef => (claim.kind === "path" ? claim.raw : claim.ref);

interface TrieNode {
  readonly children: Map<string, TrieNode>;
  readonly ends: Array<number>;
}

const newNode = (): TrieNode => ({ children: new Map(), ends: [] });

const collectBelow = (node: TrieNode, into: Set<number>): void => {
  for (const index of node.ends) into.add(index);
  for (const child of node.children.values()) collectBelow(child, into);
};

/** Symmetric: `overlaps` is the same either way round; conflicts follow the left side's order. */
export const pathsOverlap = (
  left: ReadonlyArray<PathChange>,
  right: ReadonlyArray<PathChange>,
): PathOverlap => {
  const leftClaims = claimsOf(left);
  const rightClaims = claimsOf(right);

  const leftUnknown = leftClaims.filter((claim) => claim.kind === "unknown");
  const rightUnknown = rightClaims.filter((claim) => claim.kind === "unknown");
  if (leftUnknown.length > 0 || rightUnknown.length > 0) {
    const conflicts = [
      ...leftUnknown.map((claim) => ({ left: refOf(claim), right: refOf(rightClaims[0]!) })),
      ...rightUnknown
        .filter(() => leftUnknown.length === 0)
        .map((claim) => ({ left: refOf(leftClaims[0]!), right: refOf(claim) })),
    ];
    return { overlaps: true, conflicts };
  }

  const root = newNode();
  rightClaims.forEach((claim, index) => {
    if (claim.kind !== "path") return;
    let node = root;
    for (const key of claim.keys) {
      let child = node.children.get(key);
      if (child === undefined) {
        child = newNode();
        node.children.set(key, child);
      }
      node = child;
    }
    node.ends.push(index);
  });

  const conflicts: Array<PathConflict> = [];
  for (const claim of leftClaims) {
    if (claim.kind !== "path") continue;
    const hits = new Set<number>();
    let node: TrieNode | undefined = root;
    for (const key of claim.keys) {
      node = node.children.get(key);
      if (node === undefined) break;
      for (const index of node.ends) hits.add(index);
    }
    if (node !== undefined) collectBelow(node, hits);
    for (const index of [...hits].toSorted((a, b) => a - b)) {
      conflicts.push({ left: claim.raw, right: refOf(rightClaims[index]!) });
    }
  }
  return { overlaps: conflicts.length > 0, conflicts };
};
