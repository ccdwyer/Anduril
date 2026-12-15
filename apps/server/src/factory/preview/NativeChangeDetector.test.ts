// oxlint-disable effecttsgo/node-builtin-import -- Uses temporary directories in tests to verify workspace scanning.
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

const withWorkspace = async (
  body: (dir: string, write: (rel: string, content: string) => Promise<void>) => Promise<void>,
) => {
  const tmp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "factory-native-local-"));
  const write = async (rel: string, content: string) => {
    await NodeFSP.mkdir(NodePath.dirname(NodePath.join(tmp, rel)), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(tmp, rel), content);
  };
  try {
    await body(tmp, write);
  } finally {
    await NodeFSP.rm(tmp, { recursive: true, force: true });
  }
};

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

      const prior = yield* detector.scanWorkspace(tmp);
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          NodePath.join(tmp, "eas.json"),
          JSON.stringify({ build: { development: { developmentClient: true } } }),
        ),
      );
      const profileChange = yield* detector.checkCompatibility({
        baseFingerprint: nativeCheck.currentFingerprint,
        baseInputs: prior.inputs,
        workspaceDir: tmp,
      });
      assert.isFalse(profileChange.compatible);
      assert.include(profileChange.changedInputs, "app.config:eas.json");

      // Direct scan helper also produces the updated fingerprint.
      const latest = yield* Effect.promise(() => scanWorkspaceNativeInputs(tmp));
      assert.strictEqual(latest.fingerprint, profileChange.currentFingerprint);
    } finally {
      yield* Effect.promise(() => NodeFSP.rm(tmp, { recursive: true, force: true }));
    }
  }).pipe(Effect.provide(nativeChangeDetectorLayer)),
);

it("requires a new binary for Expo settings embedded in the iOS app", async () => {
  const tmp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "factory-native-config-"));
  try {
    const config = NodePath.join(tmp, "app.json");
    await NodeFSP.writeFile(config, JSON.stringify({ expo: { name: "Demo" } }));
    const base = await scanWorkspaceNativeInputs(tmp);
    const settings = {
      name: "New Demo",
      orientation: "portrait",
      userInterfaceStyle: "dark",
      icon: "./icon.png",
      splash: { image: "./splash.png" },
      backgroundColor: "#000000",
    };
    await NodeFSP.writeFile(config, JSON.stringify({ expo: settings }));
    const current = await scanWorkspaceNativeInputs(tmp);
    const result = detectNativeChanges({
      baseFingerprint: base.fingerprint,
      baseInputs: base.inputs,
      currentInputs: current.inputs,
    });

    assert.isFalse(result.compatible);
    assert.sameMembers(
      [...result.changedInputs],
      Object.keys(settings).map((field) => `app.config:app.json:${field}`),
    );
  } finally {
    await NodeFSP.rm(tmp, { recursive: true, force: true });
  }
});

it("requires a new binary when a local native module or Android native file changes", () =>
  withWorkspace(async (tmp, write) => {
    await write("app.json", JSON.stringify({ expo: { name: "Demo" } }));
    await write("modules/t3-terminal/ios/Terminal.swift", "let a = 1");
    await write("modules/t3-terminal/expo-module.config.json", "{}");
    await write("modules/t3-terminal/src/index.ts", "export const a = 1;");
    await write("android/app/build.gradle", "android {}");
    const base = await scanWorkspaceNativeInputs(tmp);
    const compare = async () => {
      const current = await scanWorkspaceNativeInputs(tmp);
      return detectNativeChanges({
        baseFingerprint: base.fingerprint,
        baseInputs: base.inputs,
        currentInputs: current.inputs,
      });
    };

    await write("modules/t3-terminal/src/index.ts", "export const a = 2;");
    assert.isTrue((await compare()).compatible, "a module's JS ships in an update");

    for (const rel of [
      "modules/t3-terminal/ios/Terminal.swift",
      "modules/t3-terminal/expo-module.config.json",
      "android/app/build.gradle",
    ]) {
      const before = await NodeFSP.readFile(NodePath.join(tmp, rel), "utf8");
      await write(rel, `${before}\n// changed`);
      const result = await compare();
      assert.isFalse(result.compatible, rel);
      assert.include([...result.changedInputs], rel);
      await write(rel, before);
    }
    assert.strictEqual(
      computeNativeFingerprint({ ...EMPTY_NATIVE_INPUTS }),
      computeNativeFingerprint({ ...EMPTY_NATIVE_INPUTS, localNativeFiles: {} }),
    );
  }));

it("refuses native inputs that link out of the repository instead of following them", () =>
  withWorkspace(async (tmp, write) => {
    const outside = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "factory-native-outside-"),
    );
    try {
      await NodeFSP.mkdir(NodePath.join(outside, "app"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(outside, "app", "build.gradle"), "android {}");
      await write("app.json", JSON.stringify({ expo: { name: "Demo" } }));
      const cases: ReadonlyArray<readonly [string, string]> = [
        ["android", outside],
        ["android/app", NodePath.join(outside, "app")],
        ["modules/linked", outside],
        ["modules/real/ios", outside],
      ];
      for (const [rel, target] of cases) {
        await NodeFSP.rm(NodePath.join(tmp, "android"), { recursive: true, force: true });
        await NodeFSP.rm(NodePath.join(tmp, "modules"), { recursive: true, force: true });
        await NodeFSP.mkdir(NodePath.dirname(NodePath.join(tmp, rel)), { recursive: true });
        await NodeFSP.symlink(target, NodePath.join(tmp, rel));
        let refused: unknown = null;
        await scanWorkspaceNativeInputs(tmp).catch((error: unknown) => {
          refused = error;
        });
        assert.instanceOf(refused, Error, rel);
        assert.include(String(refused), "linked native input", rel);
      }
    } finally {
      await NodeFSP.rm(outside, { recursive: true, force: true });
    }
  }));

it("refuses to verify more native files or bytes than the scan allows", () =>
  withWorkspace(async (tmp, write) => {
    await write("app.json", JSON.stringify({ expo: { name: "Demo" } }));
    await write("ios/A.swift", "let a = 1");
    await write("android/app/build.gradle", "android {}");
    await write("modules/m/ios/M.swift", "let m = 1");
    await scanWorkspaceNativeInputs(tmp, { maxFiles: 3, maxBytes: 1_000 });
    for (const limits of [
      { maxFiles: 2, maxBytes: 1_000 },
      { maxFiles: 3, maxBytes: 20 },
    ]) {
      let refused: unknown = null;
      await scanWorkspaceNativeInputs(tmp, limits).catch((error: unknown) => {
        refused = error;
      });
      assert.include(String(refused), "Too many native inputs", JSON.stringify(limits));
    }
  }));

/** Changes each file in turn and returns the native inputs the scan said changed. */
const changedBy = async (
  scanDir: string,
  write: (rel: string, content: string) => Promise<void>,
  root: string,
  rel: string,
) => {
  const base = await scanWorkspaceNativeInputs(scanDir);
  const before = await NodeFSP.readFile(NodePath.join(root, rel), "utf8");
  await write(rel, `${before}\n// changed`);
  const current = await scanWorkspaceNativeInputs(scanDir);
  await write(rel, before);
  return detectNativeChanges({
    baseFingerprint: base.fingerprint,
    baseInputs: base.inputs,
    currentInputs: current.inputs,
  });
};

it("requires a new binary for every Expo setting, Android ones included", () =>
  withWorkspace(async (tmp, write) => {
    await write("app.json", JSON.stringify({ expo: { name: "Demo" } }));
    const base = await scanWorkspaceNativeInputs(tmp);
    await write(
      "app.json",
      JSON.stringify({ expo: { name: "Demo", android: { package: "codes.t3" }, owner: "t3" } }),
    );
    const current = await scanWorkspaceNativeInputs(tmp);
    const result = detectNativeChanges({
      baseFingerprint: base.fingerprint,
      baseInputs: base.inputs,
      currentInputs: current.inputs,
    });
    assert.isFalse(result.compatible);
    assert.sameMembers(
      [...result.changedInputs],
      ["app.config:app.json:android", "app.config:app.json:owner"],
    );
  }));

it("requires a new binary for config plugins and every native part of a local module", async () => {
  // apps/mobile keeps modules in `modules/`, apps/mobile-nitro in `Modules/`: one workspace each,
  // since a case-insensitive disk would merge the two folders.
  const layouts = [
    {
      native: [
        "plugins/withAndroidGradleHeap.cjs",
        "fingerprint.config.js",
        "assets/icon.png",
        "modules/t3-highlights/cpp/lexer.cpp",
        "modules/t3-highlights/nitrogen/generated/ios/Highlights.hpp",
        "modules/t3-highlights/T3HighlightsNative.podspec",
        "modules/t3-highlights/src/Highlights.nitro.ts",
      ],
      jsOnly: ["modules/t3-highlights/src/index.ts", "modules/t3-highlights/README.md"],
    },
    {
      native: ["Modules/T3Platform/ios/Platform.swift", "Modules/T3Platform/nitro.json"],
      jsOnly: ["Modules/T3Platform/src/index.ts"],
    },
  ];
  for (const { native, jsOnly } of layouts) {
    await withWorkspace(async (tmp, write) => {
      await write("app.json", JSON.stringify({ expo: { name: "Demo" } }));
      for (const rel of [...native, ...jsOnly]) await write(rel, `// ${rel}`);
      for (const rel of native) {
        const result = await changedBy(tmp, write, tmp, rel);
        assert.isFalse(result.compatible, rel);
        const named = rel === "fingerprint.config.js" ? `app.config:${rel}` : rel;
        assert.include([...result.changedInputs], named);
      }
      for (const rel of jsOnly) {
        assert.isTrue((await changedBy(tmp, write, tmp, rel)).compatible, rel);
      }
    });
  }
});

it("counts the lockfile, patches, and dependencies the name list cannot judge as native", () =>
  withWorkspace(async (tmp, write) => {
    const app = NodePath.join(tmp, "apps", "mobile");
    await NodeFSP.mkdir(NodePath.join(tmp, ".git"), { recursive: true });
    await write("pnpm-lock.yaml", "lockfileVersion: '9.0'");
    await write("pnpm-workspace.yaml", "catalog:\n  effect: 4.0.0");
    await write("patches/@expo__ui@58.0.29.patch", "--- a\n+++ b");
    await write("apps/mobile/app.json", JSON.stringify({ expo: { name: "Demo" } }));
    const dependencies = {
      "@react-native-menu/menu": "1.0.0",
      "@clerk/expo": "1.0.0",
      "nitro-ui-core": "1.0.0",
      "local-lib": "file:../lib",
      shared: "catalog:",
      lodash: "4.0.0",
    };
    await write("apps/mobile/package.json", JSON.stringify({ dependencies }));
    for (const rel of [
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "patches/@expo__ui@58.0.29.patch",
    ]) {
      const result = await changedBy(app, write, tmp, rel);
      assert.isFalse(result.compatible, rel);
      assert.include([...result.changedInputs], `../../${rel}`);
    }
    const scanned = await scanWorkspaceNativeInputs(app);
    assert.sameMembers(Object.keys(scanned.inputs.nativeDependencies), [
      "@react-native-menu/menu",
      "@clerk/expo",
      "nitro-ui-core",
      "local-lib",
      "shared",
    ]);
  }));
