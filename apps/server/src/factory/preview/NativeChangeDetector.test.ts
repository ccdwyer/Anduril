// @effect-diagnostics nodeBuiltinImport:off -- Uses temporary directories in tests to verify workspace scanning.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  computeNativeFingerprint,
  detectNativeChanges,
  EMPTY_NATIVE_INPUTS,
  isNativeDependencyName,
  NativeChangeDetector,
  layer as nativeChangeDetectorLayer,
  scanWorkspaceNativeInputs,
  type NativeFingerprintInputs,
} from "./NativeChangeDetector.ts";

it("reports compatible when native inputs and fingerprints match", () => {
  const inputs: NativeFingerprintInputs = {
    iosFiles: { "ios/App/AppDelegate.mm": "aaa111" },
    appConfigNative: { "app.json:plugins": "bbb222", "app.json:ios": "ccc333" },
    nativeDependencies: { expo: "~52.0.0", "react-native": "0.76.0" },
    podfileLockSha256: "ddd444",
    expoFingerprint: null,
  };
  const fp = computeNativeFingerprint(inputs);

  const result = detectNativeChanges({
    baseFingerprint: fp,
    baseInputs: inputs,
    currentInputs: inputs,
  });

  assert.isTrue(result.compatible);
  assert.deepStrictEqual(result.changedInputs, []);
  assert.strictEqual(result.baseFingerprint, fp);
  assert.strictEqual(result.currentFingerprint, fp);
  assert.isTrue(isNativeDependencyName("expo-camera"));
  assert.isFalse(isNativeDependencyName("lodash"));
});

it("lists every changed native input across ios/, app.json plugins, native deps, and Podfile.lock", () => {
  const base: NativeFingerprintInputs = {
    iosFiles: { "ios/App/AppDelegate.mm": "aaa111" },
    appConfigNative: { "app.json:plugins": "bbb222" },
    nativeDependencies: { expo: "~52.0.0", "react-native": "0.76.0" },
    podfileLockSha256: "ddd444",
    expoFingerprint: "expo-fp-1",
  };
  const current: NativeFingerprintInputs = {
    iosFiles: { "ios/App/AppDelegate.mm": "aaa999" },
    appConfigNative: { "app.json:plugins": "bbb999" },
    nativeDependencies: {
      expo: "~52.0.0",
      "react-native": "0.76.0",
      "expo-camera": "~16.0.0",
    },
    podfileLockSha256: "ddd999",
    expoFingerprint: "expo-fp-2",
  };

  const result = detectNativeChanges({
    baseFingerprint: computeNativeFingerprint(base),
    baseInputs: base,
    currentInputs: current,
  });

  assert.isFalse(result.compatible);
  assert.include(result.changedInputs, "ios/App/AppDelegate.mm");
  assert.include(result.changedInputs, "app.config:app.json:plugins");
  assert.include(result.changedInputs, "package.json:nativeDep:expo-camera");
  assert.include(result.changedInputs, "ios/Podfile.lock");
  assert.include(result.changedInputs, "expo-fingerprint");
});

it("refuses compatibility when base fingerprint is missing", () => {
  const currentFp = computeNativeFingerprint(EMPTY_NATIVE_INPUTS);
  const result = detectNativeChanges({
    baseFingerprint: null,
    currentFingerprint: currentFp,
  });
  assert.isFalse(result.compatible);
  assert.strictEqual(result.changedInputs.length, 1);
});

it.effect("scans a real workspace and ignores JS-only changes while catching native changes", () =>
  Effect.gen(function* () {
    const detector = yield* NativeChangeDetector;
    const tmp = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "factory-native-fp-")),
    );
    try {
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(NodePath.join(tmp, "ios", "App"), { recursive: true });
        await NodeFSP.mkdir(NodePath.join(tmp, "src"), { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(tmp, "ios", "App", "Info.plist"),
          "<plist>v1</plist>",
        );
        await NodeFSP.writeFile(
          NodePath.join(tmp, "ios", "Podfile.lock"),
          "PODS:\n  - React (1.0)\n",
        );
        await NodeFSP.writeFile(
          NodePath.join(tmp, "app.json"),
          JSON.stringify({
            expo: {
              name: "Demo",
              runtimeVersion: "1.0.0",
              plugins: ["expo-router"],
              ios: { bundleIdentifier: "com.example.demo" },
            },
          }),
        );
        await NodeFSP.writeFile(
          NodePath.join(tmp, "package.json"),
          JSON.stringify({
            dependencies: {
              expo: "~52.0.0",
              "react-native": "0.76.0",
              lodash: "^4.17.21",
            },
          }),
        );
        await NodeFSP.writeFile(
          NodePath.join(tmp, "src", "App.tsx"),
          "export const App = () => null;",
        );
      });

      const base = yield* detector.scanWorkspace(tmp);

      // JS-only edit + pure JS dependency bump must NOT change native fingerprint.
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(
          NodePath.join(tmp, "src", "App.tsx"),
          "export const App = () => 'v2';",
        );
        await NodeFSP.writeFile(
          NodePath.join(tmp, "package.json"),
          JSON.stringify({
            dependencies: {
              expo: "~52.0.0",
              "react-native": "0.76.0",
              lodash: "^4.17.22",
            },
          }),
        );
      });

      const jsOnlyCheck = yield* detector.checkCompatibility({
        baseFingerprint: base.fingerprint,
        baseInputs: base.inputs,
        workspaceDir: tmp,
      });
      assert.isTrue(jsOnlyCheck.compatible);

      // Native plugin + native dependency change MUST trigger incompatibility.
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(
          NodePath.join(tmp, "app.json"),
          JSON.stringify({
            expo: {
              name: "Demo",
              runtimeVersion: "1.0.0",
              plugins: ["expo-router", "expo-camera"],
              ios: { bundleIdentifier: "com.example.demo" },
            },
          }),
        );
        await NodeFSP.writeFile(
          NodePath.join(tmp, "package.json"),
          JSON.stringify({
            dependencies: {
              expo: "~52.0.0",
              "react-native": "0.76.0",
              "expo-camera": "~16.0.0",
              lodash: "^4.17.22",
            },
          }),
        );
      });

      const nativeCheck = yield* detector.checkCompatibility({
        baseFingerprint: base.fingerprint,
        baseInputs: base.inputs,
        workspaceDir: tmp,
      });
      assert.isFalse(nativeCheck.compatible);
      assert.include(nativeCheck.changedInputs, "app.config:app.json:plugins");
      assert.include(nativeCheck.changedInputs, "package.json:nativeDep:expo-camera");

      // Direct scan helper also produces the updated fingerprint.
      const latest = yield* Effect.promise(() => scanWorkspaceNativeInputs(tmp));
      assert.strictEqual(latest.fingerprint, nativeCheck.currentFingerprint);
    } finally {
      yield* Effect.promise(() => NodeFSP.rm(tmp, { recursive: true, force: true }));
    }
  }).pipe(Effect.provide(nativeChangeDetectorLayer)),
);
