// oxlint-disable effecttsgo/node-builtin-import -- reads the real skip list on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { parseSkips, partPattern, skipPattern } from "./test-skips.ts";

describe("parseSkips", () => {
  it("reads project, name and reason, ignoring comments and blank lines", () => {
    expect(
      parseSkips(
        "# header\n\nserver | Store > keeps rows | upstream: temp paths\nweb | renders | Anduril, to fix: try/finally\n",
      ),
    ).toEqual([
      { project: "server", name: "Store > keeps rows", reason: "upstream: temp paths" },
      { project: "web", name: "renders", reason: "Anduril, to fix: try/finally" },
    ]);
  });

  it("rejects a line without an owned reason", () => {
    expect(() => parseSkips("server | Store > keeps rows | flaky\n")).toThrow(/upstream:/);
    expect(() => parseSkips("mobile | renders | upstream: no device\n")).toThrow(/line 1/);
  });

  it("parses the checked-in skip list", () => {
    const text = NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "../../.github/anduril/test-skips.txt"),
      "utf8",
    );
    expect(parseSkips(text).length).toBeGreaterThan(0);
  });
});

describe("skipPattern", () => {
  const skips = parseSkips(
    "web | React Compiler coverage > compiles apps/web/src/a.tsx | Anduril, to fix: try/finally\n" +
      "web | uses (parens) and $ | upstream: example\n" +
      "server | other | upstream: example\n",
  );

  it("matches every test name except the listed ones, exactly", () => {
    const pattern = new RegExp(skipPattern(skips, "web")!);

    expect(pattern.test("React Compiler coverage > compiles apps/web/src/a.tsx")).toBe(false);
    expect(pattern.test("uses (parens) and $")).toBe(false);
    expect(pattern.test("React Compiler coverage > compiles apps/web/src/a.tsx.bak")).toBe(true);
    expect(pattern.test("React Compiler coverage > compiles apps/web/src/b.tsx")).toBe(true);
    expect(pattern.test("other")).toBe(true);
  });

  it("returns nothing for a project with no skips", () => {
    expect(skipPattern(skips, "mobile")).toBeUndefined();
  });
});

describe("partPattern", () => {
  const names = ["a (1)", "b", "c", "d", "e"];
  const skips = parseSkips("server | c | upstream: example\nweb | a (1) | upstream: example\n");

  it("runs every test exactly once across the parts, leaving out the project's skips", () => {
    const parts = [1, 2].map((index) => new RegExp(partPattern(names, skips, "server", index, 2)));
    const runs = (name: string) => parts.filter((part) => part.test(name)).length;

    expect(names.map(runs)).toEqual([1, 1, 0, 1, 1]);
    expect(parts[0]!.test("b")).toBe(false);
    expect(parts[0]!.test("a (1) and more")).toBe(false);
  });
});
