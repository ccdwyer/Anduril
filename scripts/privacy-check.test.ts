import { describe, expect, it } from "vite-plus/test";

import {
  addedLines,
  formatHit,
  isSkippedPath,
  parseTerms,
  scanFile,
  scanStagedPatch,
} from "./privacy-check.ts";

const terms = parseTerms(
  "# made-up names for tests\nZorblax Labs\n\n  quux-widget  \nzorblax labs\n",
);

describe("parseTerms", () => {
  it("drops comments, blanks and duplicates, and ignores case and separators", () => {
    expect(terms).toEqual(["zorblaxlabs", "quuxwidget"]);
  });
});

describe("scanFile", () => {
  it("matches across case and separators and reports only the line number", () => {
    const text =
      "fine line\nported from ZORBLAX_LABS/tools\nquux widget app\nquuxwidgetapp\nquux and widget\n";
    expect(scanFile("docs/a.md", text, terms)).toEqual([
      { file: "docs/a.md", line: 2 },
      { file: "docs/a.md", line: 3 },
      { file: "docs/a.md", line: 4 },
    ]);
  });

  it("flags a private name in the path", () => {
    expect(scanFile("docs/quux-widget/notes.md", "nothing here", terms)).toEqual([
      { file: "docs/quux-widget/notes.md", line: 0 },
    ]);
  });
});

it("formats hits without the matched text", () => {
  expect(formatHit({ file: "a.ts", line: 3 })).toBe("a.ts:3: private name");
  expect(formatHit({ file: "a.ts", line: 0 })).toBe("a.ts: private name in path");
});

it("skips vendored upstream code", () => {
  expect(isSkippedPath(".repos/effect/README.md")).toBe(true);
  expect(isSkippedPath("apps/.repos-notes.md")).toBe(false);
});

const patch = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -3 +3,2 @@",
  "-old quux-widget line",
  "+++ an added line that looks like a header",
  "+zorblax labs mention",
  "@@ -10,0 +12 @@",
  "+clean",
  "diff --git a/old.ts b/old.ts",
  "deleted file mode 100644",
  "--- a/old.ts",
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
  "-quux-widget",
  "diff --git a/docs/quux-widget.md b/docs/quux-widget.md",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/docs/quux-widget.md",
  "@@ -0,0 +1 @@",
  "+hello",
  "",
].join("\n");

describe("staged diff", () => {
  it("reads added lines with their new line numbers", () => {
    expect(addedLines(patch)).toEqual([
      { file: "src/a.ts", line: 3, text: "++ an added line that looks like a header" },
      { file: "src/a.ts", line: 4, text: "zorblax labs mention" },
      { file: "src/a.ts", line: 12, text: "clean" },
      { file: "docs/quux-widget.md", line: 1, text: "hello" },
    ]);
  });

  it("flags only added lines and new paths, not removed ones", () => {
    expect(scanStagedPatch(patch, terms)).toEqual([
      { file: "src/a.ts", line: 4 },
      { file: "docs/quux-widget.md", line: 0 },
    ]);
  });
});
