// oxlint-disable-next-line effecttsgo/node-builtin-import -- Lists the committed reference presets.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolves repository root to load committed B2-8 JSON preset files in tests.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { parseMobileBuildCommand } from "../MobileBuild.ts";
import { parseWebBuildCommand } from "../VerifierRunnerFactory.ts";
import * as PresetLoader from "./PresetLoader.ts";

const REPO_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../../../../../..",
);

it.effect("loads and strictly validates both built-in B2-8 reference presets", () =>
  Effect.gen(function* () {
    const loader = yield* PresetLoader.PresetLoader;

    const webPreset = yield* loader.loadBuiltIn("react-web-vite", REPO_ROOT);
    assert.strictEqual(webPreset.schemaVersion, 1);
    assert.strictEqual(webPreset.presetId, "react-web-vite");
    assert.strictEqual(webPreset.platform, "web");
    if (webPreset.platform === "web") {
      assert.strictEqual(webPreset.targetUrl, "http://127.0.0.1:4173");
      assert.strictEqual(webPreset.accountProvider.mode, "none");
      assert.strictEqual(webPreset.login.mode, "none");
    }

    const iosPreset = yield* loader.loadBuiltIn("expo-ios-blank", REPO_ROOT);
    assert.strictEqual(iosPreset.schemaVersion, 1);
    assert.strictEqual(iosPreset.presetId, "expo-ios-blank");
    assert.strictEqual(iosPreset.platform, "ios");
    if (iosPreset.platform === "ios") {
      assert.strictEqual(iosPreset.bundleId, "com.example.expoblank");
      assert.deepStrictEqual([...iosPreset.appLinkSchemes], ["expoblank"]);
      assert.strictEqual(iosPreset.resetMode, "uninstall_reinstall");
      assert.strictEqual(iosPreset.accountProvider.mode, "none");
      assert.strictEqual(iosPreset.login.mode, "none");
    }
  }).pipe(Effect.provide(PresetLoader.layer)),
);

it.effect("every reference preset under docs loads and has a build the verifier runs", () =>
  Effect.gen(function* () {
    const loader = yield* PresetLoader.PresetLoader;
    const files = NodeFS.globSync("docs/**/*.preset.json", { cwd: REPO_ROOT });
    assert.isAbove(files.length, 1);
    for (const file of files) {
      const preset = yield* loader.loadFile(NodePath.join(REPO_ROOT, file));
      if (preset.platform === "web") {
        assert.isNotNull(parseWebBuildCommand(preset.buildCommand), file);
        continue;
      }
      assert.notStrictEqual(
        preset.buildCommand === undefined,
        preset.buildRecipe === undefined,
        `${file} sets exactly one of buildCommand and buildRecipe`,
      );
      if (preset.buildCommand !== undefined) {
        const parsed = parseMobileBuildCommand(preset.buildCommand);
        assert.notProperty(parsed, "refusal", `${file}: ${JSON.stringify(parsed)}`);
      }
    }
  }).pipe(Effect.provide(PresetLoader.layer)),
);

it.effect(
  "rejects invalid schemaVersion, non-http targetUrl, unlisted iOS launch scheme, and hardcoded host paths",
  () =>
    Effect.gen(function* () {
      const loader = yield* PresetLoader.PresetLoader;

      const badSchema = yield* Effect.flip(
        loader.decode({
          schemaVersion: 2,
          presetId: "bad",
          platform: "web",
          buildCommand: "npm run build",
          previewCommand: "npm run preview",
          targetUrl: "http://127.0.0.1:4173",
          accountProvider: { mode: "none" },
          login: { mode: "none" },
        }),
      );
      assert.strictEqual(badSchema.reason, "invalid_schema");

      const badUrl = yield* Effect.flip(
        loader.decode({
          schemaVersion: 1,
          presetId: "bad-url",
          platform: "web",
          buildCommand: "npm run build",
          previewCommand: "npm run preview",
          targetUrl: "file:///tmp/index.html",
          accountProvider: { mode: "none" },
          login: { mode: "none" },
        }),
      );
      assert.strictEqual(badUrl.reason, "invalid_target_url");

      const badScheme = yield* Effect.flip(
        loader.decode({
          schemaVersion: 1,
          presetId: "bad-scheme",
          platform: "ios",
          buildCommand: "xcodebuild",
          bundleId: "com.example.app",
          appLinkSchemes: ["myapp"],
          launchUrl: "otherapp://home",
          accountProvider: { mode: "none" },
          login: { mode: "none" },
        }),
      );
      assert.strictEqual(badScheme.reason, "invalid_launch_scheme");

      const hardcodedPath = yield* Effect.flip(
        loader.decode({
          schemaVersion: 1,
          presetId: "bad-host-path",
          platform: "ios",
          buildCommand: "xcodebuild",
          bundleId: "com.example.app",
          appLinkSchemes: ["myapp"],
          derivedDataDir: "/Users/someone/derived-data",
          accountProvider: { mode: "none" },
          login: { mode: "none" },
        }),
      );
      assert.strictEqual(hardcodedPath.reason, "forbidden_host_path");

      // S1-11: toolPaths rejects non-allowlisted executables like /tmp/x
      const badToolPath = yield* Effect.flip(
        loader.decode({
          schemaVersion: 1,
          presetId: "bad-tool-path",
          platform: "ios",
          buildCommand: "xcodebuild",
          bundleId: "com.example.app",
          appLinkSchemes: ["myapp"],
          toolPaths: { xcrun: "/tmp/x" },
          accountProvider: { mode: "none" },
          login: { mode: "none" },
        }),
      );
      assert.strictEqual(badToolPath.reason, "forbidden_host_path");

      const webFromFile = yield* PresetLoader.loadVerifierPresetFromFile(
        NodePath.join(REPO_ROOT, PresetLoader.BUILT_IN_PRESET_RELATIVE_PATHS["react-web-vite"]),
      );
      assert.strictEqual(webFromFile.presetId, "react-web-vite");
      const decodedObj = yield* PresetLoader.decodeVerifierPreset(webFromFile);
      assert.strictEqual(decodedObj.platform, "web");
      const decodedJson = yield* PresetLoader.decodeVerifierPresetJson(JSON.stringify(webFromFile));
      assert.strictEqual(decodedJson.presetId, "react-web-vite");
    }).pipe(Effect.provide(PresetLoader.layer)),
);
