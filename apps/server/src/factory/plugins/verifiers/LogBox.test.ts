// oxlint-disable-next-line effecttsgo/node-builtin-import -- Reads captured device trees.
import * as NodeFS from "node:fs";

import { assert, it } from "@effect/vitest";

import { parseUiAutomatorDump } from "./android/AndroidUiDump.ts";
import { parseWdaSourceTree } from "./ios/IosSimulatorDriver.ts";
import { androidLogBoxNodes, nextLogBoxDismissal, readLogBox } from "./LogBox.ts";

// Real trees from the live-check fixture in a dev build: an iPhone 17 Pro simulator on iOS 27.0
// and a Pixel 8 emulator on API 36, at livefixture://logged-error and livefixture://render-error.
const fixture = (path: string) =>
  NodeFS.readFileSync(new URL(`./${path}`, import.meta.url), "utf8");
const ios = (name: string) =>
  readLogBox(parseWdaSourceTree(fixture(`ios/fixtures/wda-${name}.source.json`)).accessibilityTree);
const android = (name: string) =>
  readLogBox(
    androidLogBoxNodes(
      parseUiAutomatorDump(
        fixture(`android/fixtures/api36-${name}.windows.xml`),
        { width: 1080, height: 2400 },
        "dev.anduril.livefixture",
      ).nodes,
    ),
  );

it("reads LogBox notices, panels and redboxes from real trees on both platforms", () => {
  for (const [platform, read, closeAt] of [
    ["ios", ios, { x: 370, y: 812 }],
    ["android", android, { x: 998, y: 2209 }],
  ] as const) {
    const notice = read("logbox-notice");
    assert.deepStrictEqual(
      notice?.notices.map((item) => item.message),
      ["Open debugger to view warnings.", "Fixture logged error: the price feed is unavailable"],
      platform,
    );
    assert.isUndefined(notice?.panel, platform);
    // The close button the verifier taps is the one the screenshot shows at the notice's right end.
    const close = nextLogBoxDismissal(notice);
    assert.strictEqual(
      close?.what,
      'notice "Fixture logged error: the price feed is unavailable"',
      platform,
    );
    assert.isAtMost(Math.abs(close!.point.x - closeAt.x), 6, `${platform} x ${close!.point.x}`);
    assert.isAtMost(Math.abs(close!.point.y - closeAt.y), 6, `${platform} y ${close!.point.y}`);

    const consoleError = read("logbox-console-error");
    assert.deepInclude(
      consoleError?.panel,
      {
        title: "Console Error",
        message: "Fixture logged error: the price feed is unavailable",
        fatal: false,
      },
      platform,
    );
    assert.strictEqual(
      nextLogBoxDismissal(consoleError)?.what,
      'Console Error "Fixture logged error: the price feed is unavailable"',
      platform,
    );

    const renderError = read("logbox-render-error");
    assert.deepInclude(
      renderError?.panel,
      {
        title: "Render Error",
        message: "Fixture render error: the cellar data is missing",
        fatal: true,
      },
      platform,
    );
    // A fatal error is never closed: it is the verdict.
    assert.isUndefined(nextLogBoxDismissal(renderError), platform);

    assert.isUndefined(read("logbox-dismissed"), platform);
  }
  assert.isUndefined(ios("home"));
  assert.isUndefined(android("home"));
});

it("reads a notice counting several logs, but never an app row that looks like one", () => {
  const source = fixture("ios/fixtures/wda-logbox-notice.source.json");
  const counted = readLogBox(
    parseWdaSourceTree(source.replaceAll("!, Fixture logged error", "3, Fixture logged error"))
      .accessibilityTree,
  );
  assert.deepStrictEqual(
    counted?.notices.at(-1)?.message,
    "Fixture logged error: the price feed is unavailable",
  );
  // The same label on a short row near the top is the app's own text.
  const row = readLogBox(
    parseWdaSourceTree(
      fixture("ios/fixtures/wda-home.source.json").replaceAll(
        '"Wine number 2"',
        '"2, Chapter two"',
      ),
    ).accessibilityTree,
  );
  assert.isUndefined(row);
});

it("reads React Native's native redbox on Android as fatal", () => {
  const redbox = android("redbox-unable-to-load");
  assert.deepInclude(redbox?.panel, {
    title: "Redbox",
    message: "Unable to load script.",
    fatal: true,
  });
  assert.isUndefined(nextLogBoxDismissal(redbox));
});
