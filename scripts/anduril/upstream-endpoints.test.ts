import { describe, expect, it } from "vite-plus/test";

import { ALLOWED, isScannedPath, scanText } from "./upstream-endpoints.ts";

describe("isScannedPath", () => {
  it("scans app and package source, native code and config", () => {
    for (const file of [
      "apps/server/src/telemetry/AnalyticsService.ts",
      "apps/web/src/branding.ts",
      "apps/mobile/app.config.ts",
      "apps/mobile-nitro/ios/ReactNitro/ReactNitro.entitlements",
      "apps/mobile-nitro/android/app/src/main/AndroidManifest.xml",
      "packages/shared/src/connectAuth.ts",
    ]) {
      expect(isScannedPath(file), file).toBe(true);
    }
  });

  it("skips site content, tests, stories, fixtures and files outside apps and packages", () => {
    for (const file of [
      "apps/marketing/src/pages/index.astro.ts",
      "apps/docs/src/content/intro.ts",
      "apps/server/src/telemetry/AnalyticsService.test.ts",
      "apps/web/src/components/Chat.browser.test.tsx",
      "apps/web/src/components/Chat.stories.tsx",
      "apps/server/stories/ThreadLifecycle.story.ts",
      "apps/server/src/factory/fixtures/sample.ts",
      "packages/shared/src/testkit/server.ts",
      "apps/web/vercel.ts",
      "scripts/install.sh",
      "docs/self-hosting.md",
      "packages/shared/src/connectAuth.md",
    ]) {
      expect(isScannedPath(file), file).toBe(false);
    }
  });
});

describe("scanText", () => {
  it("reports upstream hosts, the upstream repository and hosted keys", () => {
    const text = [
      'const ingest = "https://ingest.t3.codes";',
      "const hosted = /^https:\\/\\/app\\.t3\\.codes/;",
      'const repo = "pingdotgg/t3code";',
      `const key = "phc_${"a".repeat(24)}";`,
      'const clerk = "pk_live_Y2xlcmsuZXhhbXBsZSQ";',
      'const fine = "https://example.com";',
    ].join("\n");
    expect(scanText("apps/server/src/example.ts", text).map((hit) => hit.line)).toEqual([
      1, 2, 3, 4, 5,
    ]);
  });

  it("passes a listed line only in its own file", () => {
    const [entry] = ALLOWED;
    expect(entry).toBeDefined();
    expect(scanText(entry!.file, `  ${entry!.text}`)).toEqual([]);
    expect(scanText("apps/server/src/elsewhere.ts", entry!.text)).toHaveLength(1);
  });

  it("gives every allowed line a reason", () => {
    for (const entry of ALLOWED) expect(entry.reason.length, entry.file).toBeGreaterThan(10);
  });
});
