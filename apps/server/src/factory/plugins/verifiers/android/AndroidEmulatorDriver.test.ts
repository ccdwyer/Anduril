// oxlint-disable-next-line effecttsgo/node-builtin-import -- Reads recorded device output fixtures.
import * as NodeFS from "node:fs";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  buildAdbShellArgs,
  makeFakeAndroidEmulatorDriver,
  parseFocusedWindow,
  parseFocusedWindowType,
  parseLogcatErrors,
  parseResumedActivities,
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

// Real output from a Pixel 8 emulator on API 36 (fixtures/api36-*), not contract-shaped fakes.
const fixture = (name: string) =>
  NodeFS.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const LIVE = "dev.anduril.livefixture";
const SCREEN = { width: 1080, height: 2400 };
const shownTexts = (
  nodes: ReadonlyArray<{ text: string; visible: boolean; underLayer?: boolean }>,
) => nodes.filter((node) => node.visible && !node.underLayer && node.text).map((node) => node.text);

describe("Android device output on API 36", () => {
  it("reads the resumed activity from API 36's and older dumpsys formats (E4)", () => {
    assert.deepStrictEqual(parseResumedActivities(fixture("api36-dumpsys-activity.txt")), [
      "com.google.android.apps.nexuslauncher/.NexusLauncherActivity",
    ]);
    // The format before API 29, as AOSP printed it.
    const older =
      "  Stack #1:\n" +
      "    * Hist #1: ActivityRecord{c0ffee u0 com.example.app/.DetailActivity t42}\n" +
      "    * Hist #0: ActivityRecord{facade u0 com.example.app/.MainActivity t42}\n" +
      "  mResumedActivity: ActivityRecord{c0ffee u0 com.example.app/.DetailActivity t42}\n";
    assert.deepStrictEqual(parseResumedActivities(older), [
      "com.example.app/.DetailActivity",
      "com.example.app/.MainActivity",
    ]);
  });

  it("fails only on crash signs from the app's own process, keeping other errors (E3)", () => {
    // A healthy release launch: every line is an error, none is a crash.
    const healthy = parseLogcatErrors(fixture("api36-launch.logcat.txt"), "17574");
    assert.deepStrictEqual(healthy.crashes, []);
    assert.strictEqual(healthy.other.length, 6);
    assert.include(healthy.other[0]!, "cannot load the jdwp agent");
    const crashed = parseLogcatErrors(fixture("api36-crash.logcat.txt"), "7236");
    assert.include(crashed.crashes[0]!, "E AndroidRuntime: FATAL EXCEPTION: main");
    assert.strictEqual(crashed.crashes.length, 13);
    assert.strictEqual(crashed.other.length, 2);
    // A native crash, and another process's crash that only a wider filter would have let in.
    const native = parseLogcatErrors(
      "12-14 22:40:01.000  7236  7236 F libc    : Fatal signal 11 (SIGSEGV), code 1 (SEGV_MAPERR), fault addr 0x0 in tid 7236 (mqt_js), pid 7236 (ril.livefixture)\n" +
        "12-14 22:40:01.000  5555  5555 E AndroidRuntime: FATAL EXCEPTION: main\n",
      "7236",
    );
    assert.strictEqual(native.crashes.length, 1);
    assert.include(native.crashes[0]!, "Fatal signal 11");
    assert.strictEqual(native.other.length, 1);
  });

  it("tells a dialog or RN Modal from the activity's own window (F3, F13)", () => {
    const modal = fixture("api36-dumpsys-window-modal.txt");
    assert.strictEqual(parseFocusedWindow(modal), `${LIVE}/${LIVE}.MainActivity`);
    assert.strictEqual(parseFocusedWindowType(modal), "APPLICATION");
    // The same capture once the modal closed: the activity's own window has focus.
    assert.strictEqual(
      parseFocusedWindowType(
        modal.replace("mCurrentFocus=Window{508cdc4", "mCurrentFocus=Window{697ab8"),
      ),
      "BASE_APPLICATION",
    );
    assert.isNull(parseFocusedWindowType("  mCurrentFocus=null\n"));
    assert.isNull(parseFocusedWindowType(modal.replace(/WINDOW MANAGER WINDOWS[\s\S]*/, "")));
  });

  it("reads a --windows dump as the focused window's screen, without the system bars (F8)", () => {
    const windows = parseUiAutomatorDump(fixture("api36-home.windows.xml"), SCREEN, LIVE);
    const plain = parseUiAutomatorDump(fixture("api36-home.xml"), SCREEN, LIVE);
    assert.isFalse(windows.nodes.some((node) => node.foreign));
    assert.deepStrictEqual(shownTexts(windows.nodes), shownTexts(plain.nodes));
    assert.include(shownTexts(windows.nodes), "Item list");
    assert.strictEqual(windows.nodes.filter((node) => node.topLevel).length, 1);
    // Without the screenshot's size the full-screen window, not the status bar, is the screen.
    assert.deepStrictEqual(
      shownTexts(parseUiAutomatorDump(fixture("api36-home.windows.xml"), undefined, LIVE).nodes),
      shownTexts(plain.nodes),
    );
  });

  // Hand-made in uiautomator's --windows shape, as an API 36 emulator dumps a sign-in form (#52).
  const node = (attrs: Record<string, string>, inner = "") =>
    `<node index="0" text="${attrs["text"] ?? ""}" resource-id="${attrs["id"] ?? ""}" class="${attrs["class"] ?? "android.view.ViewGroup"}" package="${attrs["package"] ?? LIVE}" content-desc="${attrs["desc"] ?? ""}" clickable="${attrs["clickable"] ?? "false"}" enabled="true" password="${attrs["password"] ?? "false"}" visible-to-user="${attrs["seen"] ?? "true"}" bounds="${attrs["bounds"]}" drawing-order="${attrs["order"] ?? "0"}">${inner}</node>`;
  const window = (attrs: string, body: string) =>
    `<window ${attrs}><hierarchy rotation="0">${body}</hierarchy></window>`;
  const signInForm = (eye: boolean) =>
    node(
      { bounds: "[0,0][1080,2400]" },
      [
        node({
          class: "android.widget.TextView",
          text: "Sign in",
          bounds: "[40,200][1040,300]",
          order: "1",
        }),
        node({
          class: "android.widget.EditText",
          id: "email-input",
          text: "Email",
          clickable: "true",
          bounds: "[40,400][1040,520]",
          order: "2",
        }),
        node({
          class: "android.widget.EditText",
          id: "password-input",
          text: "Password",
          clickable: "true",
          password: "true",
          bounds: "[40,600][1040,720]",
          order: "3",
        }),
        ...(eye
          ? [
              node({
                class: "android.widget.Button",
                desc: "Show password",
                clickable: "true",
                bounds: "[920,610][1030,710]",
                order: "4",
              }),
            ]
          : []),
        node({
          class: "android.widget.Button",
          id: "continue-button",
          text: "Continue",
          clickable: "true",
          bounds: "[40,900][1040,1020]",
          order: "5",
        }),
      ].join(""),
    );

  it("clips each window to its bounds, so the keyboard covers only its own strip (#52)", () => {
    const keyboard = window(
      'index="0" bounds="[0,1517][1080,2400]" focused="false" type="TYPE_INPUT_METHOD"',
      // Its root claims nearly the whole screen; its keys sit in the window.
      node(
        { package: "com.example.keyboard", bounds: "[0,63][1080,2400]" },
        node({
          package: "com.example.keyboard",
          class: "android.widget.TextView",
          text: "q",
          bounds: "[0,1600][108,1750]",
        }),
      ),
    );
    // A window whose nodes no person sees covers nothing, though it has focus.
    const unseen = window(
      'index="1" bounds="[0,0][1080,2400]" focused="true" type="TYPE_APPLICATION"',
      node(
        { seen: "false", bounds: "[0,0][1080,2400]" },
        node({
          seen: "false",
          class: "android.widget.TextView",
          text: "Loading",
          bounds: "[40,40][1040,140]",
        }),
      ),
    );
    const app = window(
      'index="2" bounds="[0,0][1080,2400]" focused="false" type="TYPE_APPLICATION"',
      signInForm(true),
    );
    const { nodes } = parseUiAutomatorDump(
      `<displays><display id="0">${keyboard}${unseen}${app}</display></displays>`,
      SCREEN,
      LIVE,
    );
    assert.deepStrictEqual(shownTexts(nodes), ["Sign in", "Email", "Password", "Continue"]);
    const keyboardRoot = nodes.find((one) => one.foreign && one.topLevel);
    assert.deepStrictEqual(keyboardRoot?.frame, { x: 0, y: 1517, width: 1080, height: 883 });
  });

  it("reads a full-screen view past the empty hosts drawn after it (#51)", () => {
    // uiautomator lists the view's container empty and hoists its children beside it, as in
    // api36-cover; two empty full-screen hosts follow.
    const whole = (order: string) => node({ bounds: "[0,0][1080,2400]", order });
    const { nodes } = parseUiAutomatorDump(
      `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">${node(
        { bounds: "[0,0][1080,2400]" },
        [
          whole("1"),
          node({
            class: "android.widget.TextView",
            text: "close",
            bounds: "[900,120][1060,240]",
            order: "2",
          }),
          node({
            class: "android.widget.TextView",
            text: "A new version is available",
            bounds: "[0,600][1080,720]",
            order: "3",
          }),
          node({
            class: "android.widget.TextView",
            text: "Update Now",
            bounds: "[40,2100][1040,2220]",
            order: "4",
          }),
          whole("5"),
          whole("6"),
        ].join(""),
      )}</hierarchy>`,
      SCREEN,
      LIVE,
    );
    assert.deepStrictEqual(shownTexts(nodes), [
      "close",
      "A new version is available",
      "Update Now",
    ]);
  });

  it("never counts an icon inside a field as covering it (#52)", () => {
    const { nodes } = parseUiAutomatorDump(
      `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">${signInForm(true)}</hierarchy>`,
      SCREEN,
      LIVE,
    );
    const field = nodes.find((one) => one.resourceId === "password-input");
    assert.isTrue(field?.visible);
    assert.isUndefined(field?.underLayer);
  });

  it("covers the app's text in a window under a focused dialog of the app", () => {
    // Real windows put together, top first: the alert's focused window over the home screen's.
    const appWindow = (name: string) =>
      [...fixture(name).matchAll(/<window [^>]*>[\s\S]*?<\/window>/g)]
        .map((match) => match[0])
        .find((window) => window.includes('type="TYPE_APPLICATION"'))!;
    const home = appWindow("api36-home.windows.xml").replace('focused="true"', 'focused="false"');
    const xml = `<displays><display id="0">${appWindow("api36-alert.windows.xml")}${home}</display></displays>`;
    const { nodes } = parseUiAutomatorDump(xml, SCREEN, LIVE);
    assert.deepStrictEqual(shownTexts(nodes), ["Fixture alert", "This is an in-app alert.", "OK"]);
    const heading = nodes.find((node) => node.text === "Item list")!;
    assert.isTrue(heading.visible && heading.underLayer);
  });
});
