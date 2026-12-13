import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  buildAdbShellArgs,
  makeFakeAndroidEmulatorDriver,
  posixShellQuote,
  validateAndroidLaunchUrl,
  validateAndroidPackageName,
} from "./AndroidEmulatorDriver.ts";
import { pngSize } from "../web/InkCheck.ts";
import { MINIMAL_PNG_BYTES } from "../web/WebBrowserDriver.ts";
import { parseUiAutomatorDump } from "./AndroidUiDump.ts";
import { ANDROID_VERIFIER_MANIFEST } from "./manifest.ts";

describe("AndroidEmulatorDriver shell & package hardening (R2-S3-13)", () => {
  it.effect("validates Java packageName grammar and rejects shell injection payloads", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* validateAndroidPackageName("com.example.app"), "com.example.app");
      assert.strictEqual(
        yield* validateAndroidPackageName("org.t3_tools.factory_2"),
        "org.t3_tools.factory_2",
      );

      for (const badPkg of [
        "",
        "singleword",
        "123.invalid.start",
        "com.example.app; id",
        "com.example.app$(whoami)",
        "com.example.app`id`",
        "com.example..app",
      ]) {
        const err = yield* Effect.flip(validateAndroidPackageName(badPkg));
        assert.strictEqual(err.reason, "invalid_package_name");
      }

      // Manifest configSchema also carries the packageName regex pattern
      const pkgProp = (
        ANDROID_VERIFIER_MANIFEST.configSchema as {
          readonly properties: { readonly packageName: { readonly pattern?: string } };
        }
      ).properties.packageName;
      assert.isDefined(pkgProp.pattern);
      assert.isTrue(new RegExp(pkgProp.pattern!).test("com.example.app"));
      assert.isFalse(new RegExp(pkgProp.pattern!).test("com.example.app; id"));
    }),
  );

  it.effect(
    "POSIX single-quote escapes every argument after adb shell so multi-param URLs and metacharacters cannot execute",
    () =>
      Effect.gen(function* () {
        assert.strictEqual(posixShellQuote("myapp://x?a=1&b=2"), "'myapp://x?a=1&b=2'");
        assert.strictEqual(posixShellQuote("a'b;id"), "'a'\\''b;id'");

        const args = buildAdbShellArgs(
          ["-s", "emulator-5554"],
          ["am", "start", "-d", "myapp://x?a=1&b=2;$(id)", "com.example.app"],
        );
        assert.deepStrictEqual(args, [
          "-s",
          "emulator-5554",
          "shell",
          "'am'",
          "'start'",
          "'-d'",
          "'myapp://x?a=1&b=2;$(id)'",
          "'com.example.app'",
        ]);

        // Rejects control characters in launchUrl
        const ctrlErr = yield* Effect.flip(
          validateAndroidLaunchUrl("myapp://ok\nrm -rf /", ["myapp"]),
        );
        assert.strictEqual(ctrlErr.reason, "invalid_scheme");

        // Fake driver openSession also validates packageName
        const fake = makeFakeAndroidEmulatorDriver();
        const badSessionErr = yield* Effect.flip(
          fake.service.openSession({
            preset: {
              schemaVersion: 1,
              presetId: "bad-pkg",
              platform: "android",
              buildCommand: "echo ok",
              packageName: "com.bad;rm -rf /",
              appLinkSchemes: ["myapp"],
              accountProvider: { mode: "none" },
              login: { mode: "none" },
            },
            timeoutMs: 5_000,
          }),
        );
        assert.strictEqual(badSessionErr.reason, "invalid_package_name");
      }),
  );
});

// Contract-shaped `uiautomator dump` output, not a live emulator capture.
describe("parseUiAutomatorDump", () => {
  const node = (attrs: string, children?: string) =>
    `<node index="0" resource-id="" package="com.example.app" clickable="false" enabled="true" ${attrs}${children === undefined ? " />" : `>${children}</node>`}`;
  const xml =
    `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">` +
    node(
      `text="" class="android.widget.FrameLayout" content-desc="" bounds="[0,0][1080,2400]"`,
      node(
        `text="" class="android.widget.LinearLayout" content-desc="Order &quot;42&quot; &amp; more" bounds="[0,200][1080,400]"`,
        node(
          `text="Order &quot;42&quot;" class="android.widget.TextView" content-desc="" bounds="[40,220][600,280]"`,
        ) +
          node(
            `text="a &gt; b" class="android.widget.TextView" content-desc="" bounds="[40,300][600,360]"`,
          ),
      ) +
        node(
          `text="" class="android.widget.Button" content-desc="" clickable="true" bounds="[40,500][400,600]"`,
          node(`text="Save" class="android.view.View" content-desc="" bounds="[60,520][380,580]"`),
        ) +
        node(
          `text="" class="android.widget.ImageButton" content-desc="Back" clickable="true" bounds="[960,40][1040,120]"`,
        ) +
        node(
          `text="Hidden" class="android.widget.TextView" content-desc="" visible-to-user="false" bounds="[40,700][400,760]"`,
        ) +
        node(
          `text="Below" class="android.widget.TextView" content-desc="" bounds="[40,2500][400,2560]"`,
        ) +
        node(
          `text="Disabled" class="android.widget.TextView" content-desc="" enabled="false" bounds="[40,800][400,860]"`,
        ),
    ) +
    `</hierarchy>`;

  it("places the innermost visible texts on the screenshot from the dump's bounds", () => {
    const { nodes, screenText } = parseUiAutomatorDump(xml, { width: 1080, height: 2400 });
    assert.strictEqual(nodes.length, 10);
    assert.deepStrictEqual(nodes[2], {
      className: "android.widget.TextView",
      text: 'Order "42"',
      clickable: false,
      enabled: true,
      visible: true,
      frame: { x: 40, y: 220, width: 560, height: 60 },
    });
    assert.deepStrictEqual(nodes.map((n) => [n.text || n.contentDesc, n.visible]).slice(-3), [
      ["Hidden", false],
      ["Below", false],
      ["Disabled", true],
    ]);
    assert.isFalse(nodes.at(-1)!.enabled);
    assert.deepStrictEqual(screenText, {
      width: 1080,
      height: 2400,
      boxes: [
        { text: 'Order "42"', x: 40, y: 220, width: 560, height: 60 },
        { text: "a > b", x: 40, y: 300, width: 560, height: 60 },
        { text: "Save", x: 60, y: 520, width: 320, height: 60, button: "Save" },
        { text: "Back", x: 960, y: 40, width: 80, height: 80, button: "Back" },
        { text: "Disabled", x: 40, y: 800, width: 360, height: 60 },
      ],
    });
  });

  it("never reads another app's text, such as a system bar or toast, as the app's screen", () => {
    const foreign = (pkg: string, attrs: string, children?: string) =>
      node(attrs, children).replace('package="com.example.app"', `package="${pkg}"`);
    const mixed =
      `<hierarchy rotation="0">` +
      node(
        `text="" class="android.widget.FrameLayout" content-desc="" bounds="[0,0][1080,2400]"`,
        node(
          `text="Inbox" class="android.widget.TextView" content-desc="" bounds="[40,200][400,260]"`,
        ),
      ) +
      foreign(
        "com.android.systemui",
        `text="" class="android.widget.FrameLayout" content-desc="" bounds="[0,0][1080,80]"`,
        node(
          `text="Home Feed" class="android.widget.TextView" content-desc="" bounds="[40,10][400,70]"`,
        ),
      ) +
      foreign(
        "com.other.app",
        `text="Saved" class="android.widget.Button" content-desc="" bounds="[40,2000][400,2100]"`,
      ) +
      node(
        `text="No package" class="android.widget.TextView" content-desc="" bounds="[40,300][400,360]"`,
      ).replace(' package="com.example.app"', "") +
      `</hierarchy>`;
    const { nodes, screenText } = parseUiAutomatorDump(
      mixed,
      { width: 1080, height: 2400 },
      "com.example.app",
    );
    assert.deepStrictEqual(
      nodes.map((n) => [n.text, n.visible]),
      [
        ["", true],
        ["Inbox", true],
        ["", false],
        ["Home Feed", false],
        ["Saved", false],
        ["No package", false],
      ],
    );
    assert.deepStrictEqual(
      screenText?.boxes.map((box) => box.text),
      ["Inbox"],
    );
  });

  it("places nothing without the screenshot's size or a readable dump", () => {
    const unsized = parseUiAutomatorDump(xml);
    assert.isUndefined(unsized.screenText);
    assert.strictEqual(unsized.nodes.length, 10);
    assert.isTrue(unsized.nodes.find((n) => n.text === "Below")!.visible);
    assert.deepStrictEqual(
      parseUiAutomatorDump("ERROR: could not get idle state.", { width: 1, height: 1 }),
      { nodes: [] },
    );
    assert.deepStrictEqual(pngSize(MINIMAL_PNG_BYTES), { width: 1, height: 1 });
    assert.isUndefined(pngSize(new Uint8Array(8)));
  });
});
