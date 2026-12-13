import { assert, describe, it } from "@effect/vitest";

import { pathsOverlap, type PathChange } from "./PathOverlap.ts";

const overlaps = (left: ReadonlyArray<PathChange>, right: ReadonlyArray<PathChange>) => {
  const forward = pathsOverlap(left, right);
  const backward = pathsOverlap(right, left);
  assert.strictEqual(forward.overlaps, backward.overlaps, "overlap must be symmetric");
  return forward.overlaps;
};

describe("pathsOverlap", () => {
  it("serializes writers of the same file and lets disjoint files proceed", () => {
    assert.isTrue(overlaps(["src/a.ts"], ["src/a.ts"]));
    assert.isFalse(overlaps(["src/a.ts"], ["src/b.ts"]));
    assert.isFalse(overlaps(["src/a.ts", "docs/x.md"], ["src/b.ts", "lib/c.ts"]));
  });

  it("treats a path as covering everything below it, on segment boundaries only", () => {
    assert.isTrue(overlaps(["src/components"], ["src/components/Button.tsx"]));
    assert.isTrue(overlaps(["src/components/"], ["src/components/deep/Button.tsx"]));
    assert.isTrue(overlaps(["src/components/**"], ["src/components/Button.tsx"]));
    assert.isFalse(overlaps(["src/comp"], ["src/components/Button.tsx"]));
    assert.isFalse(overlaps(["src/a.ts"], ["src/a.tsx"]));
  });

  it("counts both sides of a rename", () => {
    const rename = { from: "src/old.ts", to: "src/new.ts" };
    assert.isTrue(overlaps([rename], ["src/old.ts"]));
    assert.isTrue(overlaps([rename], ["src/new.ts"]));
    assert.isTrue(overlaps([rename], [{ from: "src/new.ts", to: "src/other.ts" }]));
    assert.isTrue(overlaps([{ from: "lib/a.ts", to: "src/moved/a.ts" }], ["src/moved"]));
    assert.isFalse(overlaps([rename], ["src/unrelated.ts"]));
  });

  it("normalizes separators, dot segments and duplicate slashes", () => {
    assert.isTrue(overlaps(["./src//a.ts"], ["src/a.ts"]));
    assert.isTrue(overlaps(["src\\nested\\a.ts"], ["src/nested/a.ts"]));
    assert.isTrue(overlaps(["src/x/../a.ts"], ["src/a.ts"]));
    assert.isFalse(overlaps(["src/x/../a.ts"], ["src/x/a.ts"]));
  });

  it("compares case- and Unicode-insensitively, because the worker filesystem may be", () => {
    assert.isTrue(overlaps(["Src/A.ts"], ["src/a.ts"]));
    assert.isTrue(overlaps(["docs/café.md"], ["docs/café.md"]));
  });

  it("fails closed: no paths, the repository root, or a path outside it overlaps everything", () => {
    for (const unknown of [[], [""], ["."], ["/"], ["../elsewhere/a.ts"], ["/etc/passwd"]]) {
      assert.isTrue(overlaps(unknown, ["src/a.ts"]), JSON.stringify(unknown));
      assert.isTrue(overlaps(unknown, []), JSON.stringify(unknown));
    }
  });

  it("widens a glob to the directory before its first wildcard", () => {
    assert.isTrue(overlaps(["src/*/index.ts"], ["src/feature/other.ts"]));
    assert.isFalse(overlaps(["src/*/index.ts"], ["lib/a.ts"]));
    assert.isTrue(overlaps(["src/file?.ts"], ["src/zzz.ts"]));
    assert.isTrue(overlaps(["*.config.ts"], ["anything/at/all.ts"]));
    assert.isTrue(overlaps(["src/[ab].ts"], ["src/c.ts"]));
  });

  it("names every conflicting pair by the paths as given", () => {
    const result = pathsOverlap(
      ["src/components", { from: "lib/old.ts", to: "lib/new.ts" }, "docs/readme.md"],
      ["src/components/Button.tsx", "lib/old.ts", "README.md"],
    );
    assert.deepStrictEqual(result, {
      overlaps: true,
      conflicts: [
        { left: "src/components", right: "src/components/Button.tsx" },
        { left: "lib/old.ts", right: "lib/old.ts" },
      ],
    });
  });

  it("explains an unknown footprint instead of naming a path", () => {
    const result = pathsOverlap([], ["src/a.ts"]);
    assert.deepStrictEqual(result, {
      overlaps: true,
      conflicts: [{ left: { unknown: "no-paths" }, right: "src/a.ts" }],
    });
    assert.deepStrictEqual(pathsOverlap(["src/a.ts"], ["../x.ts"]), {
      overlaps: true,
      conflicts: [{ left: "src/a.ts", right: { unknown: "outside-repository", path: "../x.ts" } }],
    });
    assert.deepStrictEqual(pathsOverlap(["src/a.ts"], ["src/b.ts"]), {
      overlaps: false,
      conflicts: [],
    });
  });
});
