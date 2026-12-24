// oxlint-disable-next-line effecttsgo/node-builtin-import -- Reads JSON preset files from disk for B2-8 config-only onboarding.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolves preset file paths relative to repo root.
import * as NodePath from "node:path";

import { VerifierPresetConfig } from "@t3tools/contracts/factoryPlugins";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export class PresetLoadError extends Schema.TaggedError<PresetLoadError>()("PresetLoadError", {
  reason: Schema.Literals([
    "file_read_failed",
    "invalid_json",
    "invalid_schema",
    "forbidden_host_path",
    "invalid_target_url",
    "invalid_launch_scheme",
  ]),
  message: Schema.String,
}) {}

const decodePresetUnknown = Schema.decodeUnknownEffect(VerifierPresetConfig);
const decodePresetFromJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(VerifierPresetConfig),
);

const FORBIDDEN_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /\/Users\/[^/\s"']+/i,
  /\/home\/[^/\s"']+/i,
  /[A-Za-z]:\\Users\\[^\\\s"']+/i,
];

const ALLOWED_TOOL_PATH_PATTERNS: Readonly<Record<string, ReadonlyArray<RegExp>>> = {
  xcrun: [
    /^xcrun$/,
    /^\/usr\/bin\/xcrun$/,
    /^\/Applications\/Xcode(?:[^/]*)\.app\/Contents\/Developer\/usr\/bin\/xcrun$/,
  ],
  xcodebuild: [
    /^xcodebuild$/,
    /^\/usr\/bin\/xcodebuild$/,
    /^\/Applications\/Xcode(?:[^/]*)\.app\/Contents\/Developer\/usr\/bin\/xcodebuild$/,
  ],
  simctl: [/^simctl$/],
  adb: [/^adb$/, /^\/usr\/local\/bin\/adb$/, /^\/opt\/homebrew\/bin\/adb$/],
  emulator: [/^emulator$/],
  argent: [/^argent$/, /^\/usr\/local\/bin\/argent$/, /^\/opt\/homebrew\/bin\/argent$/],
};

/**
 * S1-11: Restricts preset `toolPaths` entries to a strict operator allowlist of safe executable
 * names / canonical system paths (never `/tmp/*`, relative traversal, or arbitrary binaries).
 */
export const isAllowedToolPath = (toolName: string, rawPath: string): boolean => {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed) || trimmed.includes("..")) {
    return false;
  }
  const patterns = ALLOWED_TOOL_PATH_PATTERNS[toolName];
  if (patterns === undefined) return false;
  return patterns.some((pattern) => pattern.test(trimmed));
};

const collectStrings = (value: unknown, out: Array<string>): void => {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      collectStrings(entry, out);
    }
  }
};

const validatePortablePresetRules = Effect.fn("PresetLoader.validatePortablePresetRules")(
  function* (preset: VerifierPresetConfig) {
    const strings: Array<string> = [];
    collectStrings(preset, strings);
    for (const text of strings) {
      for (const pattern of FORBIDDEN_PATH_PATTERNS) {
        if (pattern.test(text)) {
          return yield* new PresetLoadError({
            reason: "forbidden_host_path",
            message: `Preset "${preset.presetId}" contains a hardcoded host-specific path in "${text}". Use relative paths or environment-configured toolPaths.`,
          });
        }
      }
    }

    if (preset.platform === "web") {
      const parsed = yield* Effect.try({
        try: () => new URL(preset.targetUrl),
        catch: (cause) =>
          new PresetLoadError({
            reason: "invalid_target_url",
            message: `Invalid web targetUrl "${preset.targetUrl}": ${String(cause)}`,
          }),
      });
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return yield* new PresetLoadError({
          reason: "invalid_target_url",
          message: `Web preset "${preset.presetId}" targetUrl must use http:// or https://, got "${parsed.protocol}".`,
        });
      }
      return preset;
    }

    if (preset.toolPaths !== undefined) {
      for (const [toolName, toolPath] of Object.entries(preset.toolPaths)) {
        if (!isAllowedToolPath(toolName, toolPath)) {
          return yield* new PresetLoadError({
            reason: "forbidden_host_path",
            message: `Preset "${preset.presetId}" specifies disallowed toolPaths.${toolName}="${toolPath}". Only allowlisted canonical tool executables are permitted.`,
          });
        }
      }
    }

    if (preset.launchUrl !== undefined) {
      const colonIdx = preset.launchUrl.indexOf(":");
      const scheme = colonIdx > 0 ? preset.launchUrl.slice(0, colonIdx).toLowerCase() : "";
      const allowed = new Set(preset.appLinkSchemes.map((s) => s.toLowerCase()));
      if (scheme.length === 0 || !allowed.has(scheme)) {
        return yield* new PresetLoadError({
          reason: "invalid_launch_scheme",
          message: `${preset.platform === "android" ? "Android" : "iOS"} preset "${preset.presetId}" launchUrl "${preset.launchUrl}" scheme is not in appLinkSchemes [${preset.appLinkSchemes.join(", ")}].`,
        });
      }
    }

    return preset;
  },
);

/** Strictly validates an unknown object against Wave 0 `VerifierPresetConfig` + portability checks. */
export const decodeVerifierPreset = Effect.fn("PresetLoader.decodeVerifierPreset")(function* (
  input: unknown,
) {
  const preset = yield* decodePresetUnknown(input).pipe(
    Effect.mapError(
      (cause) =>
        new PresetLoadError({
          reason: "invalid_schema",
          message: `Verifier preset schema validation failed: ${String(cause)}`,
        }),
    ),
  );
  return yield* validatePortablePresetRules(preset);
});

/** Parses and strictly validates a JSON string against `VerifierPresetConfig` + portability checks. */
export const decodeVerifierPresetJson = Effect.fn("PresetLoader.decodeVerifierPresetJson")(
  function* (rawJson: string) {
    const preset = yield* decodePresetFromJson(rawJson).pipe(
      Effect.mapError(
        (cause) =>
          new PresetLoadError({
            reason: "invalid_schema",
            message: `Verifier preset JSON validation failed: ${String(cause)}`,
          }),
      ),
    );
    return yield* validatePortablePresetRules(preset);
  },
);

/** Loads and strictly validates a verifier preset JSON file from disk. */
export const loadVerifierPresetFromFile = Effect.fn("PresetLoader.loadVerifierPresetFromFile")(
  function* (filePath: string) {
    const raw = yield* Effect.try({
      try: () => NodeFS.readFileSync(filePath, "utf8"),
      catch: (cause) =>
        new PresetLoadError({
          reason: "file_read_failed",
          message: `Unable to read verifier preset file ${filePath}: ${String(cause)}`,
        }),
    });
    return yield* decodeVerifierPresetJson(raw);
  },
);

export type BuiltInPresetId = "react-web-vite" | "expo-ios-blank";

export const BUILT_IN_PRESET_RELATIVE_PATHS: Readonly<Record<BuiltInPresetId, string>> = {
  "react-web-vite": "docs/factory/b2/presets/react-web-vite.preset.json",
  "expo-ios-blank": "docs/factory/b2/presets/expo-ios-blank.preset.json",
};

/**
 * B2-8 PresetLoader Effect service for Wave 2 wiring and runtime preset loading.
 */
export class PresetLoader extends Context.Service<
  PresetLoader,
  {
    readonly decode: (input: unknown) => Effect.Effect<VerifierPresetConfig, PresetLoadError>;
    readonly decodeJson: (rawJson: string) => Effect.Effect<VerifierPresetConfig, PresetLoadError>;
    readonly loadFile: (filePath: string) => Effect.Effect<VerifierPresetConfig, PresetLoadError>;
    readonly loadBuiltIn: (
      presetId: BuiltInPresetId,
      repoRoot: string,
    ) => Effect.Effect<VerifierPresetConfig, PresetLoadError>;
  }
>()("t3/factory/plugins/verifiers/presets/PresetLoader") {}

export const layer = Layer.succeed(PresetLoader, {
  decode: decodeVerifierPreset,
  decodeJson: decodeVerifierPresetJson,
  loadFile: loadVerifierPresetFromFile,
  loadBuiltIn: Effect.fn("PresetLoader.loadBuiltIn")(function* (
    presetId: BuiltInPresetId,
    repoRoot: string,
  ) {
    return yield* loadVerifierPresetFromFile(
      NodePath.join(repoRoot, BUILT_IN_PRESET_RELATIVE_PATHS[presetId]),
    );
  }),
});
