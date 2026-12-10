import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  buildAdbShellArgs,
  makeFakeAndroidEmulatorDriver,
  posixShellQuote,
  validateAndroidLaunchUrl,
  validateAndroidPackageName,
} from "./AndroidEmulatorDriver.ts";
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
