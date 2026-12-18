import { describe, expect, it } from "vite-plus/test";

import { findQuotes } from "./marketing-quotes.ts";

const PAGE = "apps/marketing/src/pages/[...locale]/index.astro";

describe("findQuotes", () => {
  it("reports upstream's quote data and avatars by path", () => {
    for (const file of [
      "apps/marketing/src/lib/tweets.ts",
      "apps/marketing/public/pfps/someone.webp",
    ]) {
      expect(findQuotes(file, "")).toEqual([file]);
    }
  });

  it("reports post links and the section's markup and strings in any marketing file", () => {
    const text = [
      '    link: "https://x.com/someone/status/2000000000000000000",',
      '  <section id="quotes" class="sec-endorsements" aria-labelledby="endorsements-title">',
      '    endorsementsTitle: "Tolerated by over {users} devs",',
      '      <a class="endorsement-card">',
    ].join("\n");
    expect(findQuotes(PAGE, text)).toEqual([1, 2, 3, 4].map((line) => `${PAGE}:${line}`));
  });

  it("allows profile links, legal wording and files outside the marketing site", () => {
    expect(findQuotes(PAGE, 'href="https://x.com/someone"')).toEqual([]);
    expect(findQuotes(PAGE, "We do not endorse third-party services; no endorsement.")).toEqual([]);
    expect(
      findQuotes("docs/example.md", "https://x.com/someone/status/2000000000000000000"),
    ).toEqual([]);
  });
});
