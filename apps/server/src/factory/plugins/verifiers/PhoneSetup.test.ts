// oxlint-disable effecttsgo/node-builtin-import -- Disposable Git fixture with no real phone tools.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { inspectPhoneProject, phoneDevices, phoneFiles } from "./PhoneSetup.ts";

it.effect("reads only committed regular files without executing build scripts", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "phone-project-"))),
      (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
    );
    const git = (...args: string[]) =>
      NodeChildProcess.execFileSync(
        "git",
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "user.name=Shop",
          "-c",
          "user.email=fixture",
          ...args,
        ],
        { cwd: dir },
      );
    git("init", "-q", "-b", "main");
    NodeFS.mkdirSync(NodePath.join(dir, "android/app"), { recursive: true });
    const id = NodePath.join(dir, "android/app/build.gradle.kts");
    NodeFS.writeFileSync(id, 'applicationId = "com.example.store"');
    NodeFS.writeFileSync(NodePath.join(dir, "build-android.mjs"), 'throw Error("not a probe")');
    NodeFS.writeFileSync(
      NodePath.join(dir, "ignored.json"),
      '{"scripts":{"build:android":"unused"}}',
    );
    NodeFS.symlinkSync("ignored.json", NodePath.join(dir, "package.json"));
    git("add", ".");
    git("commit", "-qm", "fixture");
    NodeFS.writeFileSync(id, 'applicationId = "com.example.edited"');
    assert.deepEqual(yield* inspectPhoneProject(dir, "main", "android"), {
      identifiers: [{ source: "android/app/build.gradle.kts", value: "com.example.store" }],
      commands: [{ source: "build-android.mjs", value: "node build-android.mjs" }],
    });
  }),
);
it("offers competing identifiers and named scripts without sending script contents", () => {
  const data = phoneFiles(
    "ios",
    new Map([
      ["app.json", '{"expo":{"ios":{"bundleIdentifier":"com.example.app"}}}'],
      ["ios/App.xcodeproj/project.pbxproj", "PRODUCT_BUNDLE_IDENTIFIER = com.example.other;"],
      [
        "package.json",
        '{"scripts":{"build:ios":"private value","ios:build":"private value","ios":"launch"}}',
      ],
    ]),
  );
  assert.deepEqual(
    data.identifiers.map((i) => i.value),
    ["com.example.app", "com.example.other"],
  );
  assert.deepEqual(
    data.commands.map((i) => i.value),
    ["npm run build:ios", "npm run ios:build"],
  );
  assert.deepEqual(
    phoneFiles(
      "android",
      new Map([
        [
          "android/app/build.gradle",
          'applicationId "com.example.app"\napplicationIdSuffix ".debug"',
        ],
      ]),
    ).identifiers,
    [],
  );
});
it("does not infer a build variant or take the literal part of a computed package name", () => {
  assert.deepEqual(
    phoneFiles(
      "android",
      new Map([
        ["gradlew", ""],
        ["app/build.gradle", 'applicationId "com.example.store" + flavor'],
      ]),
    ),
    { commands: [], identifiers: [] },
  );
});
it("offers only online emulators and available iOS simulators", () => {
  assert.deepEqual(
    phoneDevices(
      "android",
      "List of devices attached\nphysical device\nemulator-5554 device\nemulator-5556 offline\nemulator-5558\tdevice\n",
    ).map((i) => i.value),
    ["emulator-5554", "emulator-5558"],
  );
  const udid = "11111111-2222-3333-4444-555555555555";
  const sims = phoneDevices(
    "ios",
    `{"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-18-0":[{"name":"Phone","udid":"${udid}","isAvailable":true},{"name":"Other","udid":"${udid}","isAvailable":false}],"com.apple.CoreSimulator.SimRuntime.tvOS-18-0":[{"name":"TV","udid":"${udid}"}]}}`,
  );
  assert.deepEqual(sims, [{ value: udid, source: "Xcode · Phone · iOS-18-0" }]);
  assert.deepEqual(phoneDevices("ios", "invalid"), []);
});
