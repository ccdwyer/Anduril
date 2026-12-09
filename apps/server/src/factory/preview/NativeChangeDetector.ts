// @effect-diagnostics nodeBuiltinImport:off -- Deterministic SHA-256 hashing and workspace native-input scanning.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export class NativeChangeDetectorError extends Schema.TaggedError<NativeChangeDetectorError>()(
  "NativeChangeDetectorError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/**
 * Normalized native runtime inputs that invalidate an OTA JS-only EAS update and require a fresh
 * native iOS binary (`needs_fresh_binary`).
 */
export interface NativeFingerprintInputs {
  /** Relative path under `ios/` -> SHA-256 hex digest of file content. */
  readonly iosFiles: Readonly<Record<string, string>>;
  /** Normalized native config from `app.json` / `app.config.*` (plugins, ios, runtimeVersion, scheme, sdkVersion). */
  readonly appConfigNative: Readonly<Record<string, string>>;
  /** Native module dependencies from `package.json` (name -> version specifier). */
  readonly nativeDependencies: Readonly<Record<string, string>>;
  /** SHA-256 hex digest of `Podfile.lock` / `ios/Podfile.lock` if present. */
  readonly podfileLockSha256: string | null;
  /** Precomputed Expo fingerprint digest (e.g. `.expo-fingerprint` or `expo-fingerprint.json`) if present. */
  readonly expoFingerprint: string | null;
}

export interface NativeFingerprintSnapshot {
  readonly fingerprint: string;
  readonly inputs: NativeFingerprintInputs;
}

export interface NativeChangeDetectionResult {
  readonly compatible: boolean;
  readonly baseFingerprint: string;
  readonly currentFingerprint: string;
  readonly changedInputs: ReadonlyArray<string>;
  readonly summary: string;
}

export const EMPTY_NATIVE_INPUTS: NativeFingerprintInputs = {
  iosFiles: {},
  appConfigNative: {},
  nativeDependencies: {},
  podfileLockSha256: null,
  expoFingerprint: null,
};

const NATIVE_DEP_PREFIXES = [
  "expo-",
  "react-native-",
  "@react-native/",
  "@react-native-community/",
  "@expo/",
  "@shopify/react-native-",
  "@sentry/react-native",
] as const;

const NATIVE_DEP_EXACT = new Set([
  "expo",
  "react-native",
  "react-native-reanimated",
  "react-native-gesture-handler",
  "react-native-screens",
  "react-native-safe-area-context",
  "react-native-svg",
  "react-native-webview",
  "lottie-react-native",
]);

export function isNativeDependencyName(name: string): boolean {
  if (NATIVE_DEP_EXACT.has(name)) return true;
  return NATIVE_DEP_PREFIXES.some((prefix) => name.startsWith(prefix));
}

const sha256Text = (content: string | Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(content).digest("hex");

const sortedEntries = (
  record: Readonly<Record<string, string>>,
): ReadonlyArray<readonly [string, string]> =>
  Object.entries(record).sort(([a], [b]) => a.localeCompare(b));

/** Computes a deterministic SHA-256 native runtime fingerprint from normalized native inputs. */
export function computeNativeFingerprint(inputs: NativeFingerprintInputs): string {
  const canonical = JSON.stringify({
    iosFiles: sortedEntries(inputs.iosFiles),
    appConfigNative: sortedEntries(inputs.appConfigNative),
    nativeDependencies: sortedEntries(inputs.nativeDependencies),
    podfileLockSha256: inputs.podfileLockSha256,
    expoFingerprint: inputs.expoFingerprint,
  });
  return sha256Text(canonical);
}

/**
 * Compares a base binary's native fingerprint/inputs against the current head's native inputs.
 * Returns `compatible: false` and an explicit list of changed native inputs when a fresh native
 * binary is required (`needs_fresh_binary`).
 */
export function detectNativeChanges(input: {
  readonly baseFingerprint: string | null;
  readonly baseInputs?: NativeFingerprintInputs | null;
  readonly currentFingerprint?: string | null;
  readonly currentInputs?: NativeFingerprintInputs | null;
}): NativeChangeDetectionResult {
  const baseFp =
    input.baseFingerprint ?? (input.baseInputs ? computeNativeFingerprint(input.baseInputs) : null);
  const currentFp =
    input.currentFingerprint ??
    (input.currentInputs ? computeNativeFingerprint(input.currentInputs) : null);

  if (baseFp === null || currentFp === null) {
    const missing =
      baseFp === null ? "base runtime native fingerprint" : "current head native fingerprint";
    return {
      compatible: false,
      baseFingerprint: baseFp ?? "unknown",
      currentFingerprint: currentFp ?? "unknown",
      changedInputs: [`missing:${missing}`],
      summary: `Native compatibility cannot be verified (${missing} missing); build a fresh iOS device binary.`,
    };
  }

  const changedInputs: Array<string> = [];

  if (input.baseInputs && input.currentInputs) {
    const base = input.baseInputs;
    const current = input.currentInputs;

    const iosKeys = new Set([...Object.keys(base.iosFiles), ...Object.keys(current.iosFiles)]);
    for (const key of [...iosKeys].sort((a, b) => a.localeCompare(b))) {
      if (base.iosFiles[key] !== current.iosFiles[key]) {
        changedInputs.push(key.startsWith("ios/") ? key : `ios/${key}`);
      }
    }

    const appConfigKeys = new Set([
      ...Object.keys(base.appConfigNative),
      ...Object.keys(current.appConfigNative),
    ]);
    for (const key of [...appConfigKeys].sort((a, b) => a.localeCompare(b))) {
      if (base.appConfigNative[key] !== current.appConfigNative[key]) {
        changedInputs.push(`app.config:${key}`);
      }
    }

    const depKeys = new Set([
      ...Object.keys(base.nativeDependencies),
      ...Object.keys(current.nativeDependencies),
    ]);
    for (const key of [...depKeys].sort((a, b) => a.localeCompare(b))) {
      if (base.nativeDependencies[key] !== current.nativeDependencies[key]) {
        changedInputs.push(`package.json:nativeDep:${key}`);
      }
    }

    if (base.podfileLockSha256 !== current.podfileLockSha256) {
      changedInputs.push("ios/Podfile.lock");
    }

    if (base.expoFingerprint !== current.expoFingerprint) {
      changedInputs.push("expo-fingerprint");
    }
  }

  const fingerprintsMatch = baseFp === currentFp;
  if (fingerprintsMatch && changedInputs.length === 0) {
    return {
      compatible: true,
      baseFingerprint: baseFp,
      currentFingerprint: currentFp,
      changedInputs: [],
      summary: `Native fingerprint matches base binary (${baseFp.slice(0, 12)}).`,
    };
  }

  if (changedInputs.length === 0) {
    changedInputs.push(`native-fingerprint:${baseFp.slice(0, 12)}->${currentFp.slice(0, 12)}`);
  }

  return {
    compatible: false,
    baseFingerprint: baseFp,
    currentFingerprint: currentFp,
    changedInputs,
    summary: `Native inputs changed (${changedInputs.join(", ")}); OTA update refused. Build a fresh iOS binary.`,
  };
}

const IGNORED_IOS_DIRS = new Set(["Pods", "build", "DerivedData", ".xcode.env.local"]);

async function collectIosFiles(
  rootDir: string,
  relDir: string,
  out: Record<string, string>,
): Promise<void> {
  let entries;
  try {
    entries = await NodeFSP.readdir(NodePath.join(rootDir, relDir), { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (IGNORED_IOS_DIRS.has(entry.name)) continue;
    const childRel = NodePath.posix.join(relDir, entry.name);
    if (entry.isDirectory()) {
      await collectIosFiles(rootDir, childRel, out);
    } else if (entry.isFile()) {
      const bytes = await NodeFSP.readFile(NodePath.join(rootDir, childRel));
      out[childRel] = sha256Text(bytes);
    }
  }
}

async function readIfExists(filePath: string): Promise<string | null> {
  try {
    return await NodeFSP.readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Scans a repository directory for native iOS/Expo inputs and computes its native fingerprint. */
export async function scanWorkspaceNativeInputs(
  workspaceDir: string,
): Promise<NativeFingerprintSnapshot> {
  const iosFiles: Record<string, string> = {};
  await collectIosFiles(workspaceDir, "ios", iosFiles);

  const appConfigNative: Record<string, string> = {};
  const appJsonRaw = await readIfExists(NodePath.join(workspaceDir, "app.json"));
  if (appJsonRaw !== null) {
    try {
      const parsed = JSON.parse(appJsonRaw) as {
        readonly expo?: Record<string, unknown>;
        readonly plugins?: unknown;
        readonly ios?: unknown;
        readonly runtimeVersion?: unknown;
        readonly scheme?: unknown;
        readonly sdkVersion?: unknown;
      };
      const target = parsed.expo ?? parsed;
      for (const field of ["plugins", "ios", "runtimeVersion", "scheme", "sdkVersion"] as const) {
        if (target[field] !== undefined) {
          appConfigNative[`app.json:${field}`] = sha256Text(stableJson(target[field]));
        }
      }
    } catch {
      appConfigNative["app.json:raw"] = sha256Text(appJsonRaw);
    }
  }

  for (const configName of [
    "app.config.ts",
    "app.config.js",
    "app.config.mjs",
    "app.config.cjs",
  ] as const) {
    const content = await readIfExists(NodePath.join(workspaceDir, configName));
    if (content !== null) {
      appConfigNative[configName] = sha256Text(content);
    }
  }

  const nativeDependencies: Record<string, string> = {};
  const packageJsonRaw = await readIfExists(NodePath.join(workspaceDir, "package.json"));
  if (packageJsonRaw !== null) {
    try {
      const pkg = JSON.parse(packageJsonRaw) as {
        readonly dependencies?: Record<string, string>;
        readonly optionalDependencies?: Record<string, string>;
      };
      for (const section of [pkg.dependencies, pkg.optionalDependencies]) {
        if (!section) continue;
        for (const [depName, version] of Object.entries(section)) {
          if (isNativeDependencyName(depName)) {
            nativeDependencies[depName] = String(version);
          }
        }
      }
    } catch {
      nativeDependencies["package.json:unparseable"] = sha256Text(packageJsonRaw);
    }
  }

  const podfileLock =
    (await readIfExists(NodePath.join(workspaceDir, "ios", "Podfile.lock"))) ??
    (await readIfExists(NodePath.join(workspaceDir, "Podfile.lock")));
  const podfileLockSha256 = podfileLock === null ? null : sha256Text(podfileLock);

  const expoFingerprintFile =
    (await readIfExists(NodePath.join(workspaceDir, ".expo-fingerprint"))) ??
    (await readIfExists(NodePath.join(workspaceDir, "expo-fingerprint.json")));
  const expoFingerprint =
    expoFingerprintFile === null
      ? null
      : expoFingerprintFile.trim() || sha256Text(expoFingerprintFile);

  const inputs: NativeFingerprintInputs = {
    iosFiles,
    appConfigNative,
    nativeDependencies,
    podfileLockSha256,
    expoFingerprint,
  };

  return {
    fingerprint: computeNativeFingerprint(inputs),
    inputs,
  };
}

/**
 * B2-10 service: evaluates whether the current head is natively compatible with a base iOS runtime
 * binary so incompatible EAS OTA updates are refused with `needs_fresh_binary` before claim.
 */
export class NativeChangeDetector extends Context.Service<
  NativeChangeDetector,
  {
    readonly scanWorkspace: (
      workspaceDir: string,
    ) => Effect.Effect<NativeFingerprintSnapshot, NativeChangeDetectorError>;
    readonly checkCompatibility: (input: {
      readonly baseFingerprint: string | null;
      readonly baseInputs?: NativeFingerprintInputs | null;
      readonly currentFingerprint?: string | null;
      readonly currentInputs?: NativeFingerprintInputs | null;
      readonly workspaceDir?: string;
    }) => Effect.Effect<NativeChangeDetectionResult, NativeChangeDetectorError>;
  }
>()("t3/factory/preview/NativeChangeDetector") {}

export const layer: Layer.Layer<NativeChangeDetector> = Layer.succeed(
  NativeChangeDetector,
  NativeChangeDetector.of({
    scanWorkspace: Effect.fn("NativeChangeDetector.scanWorkspace")((workspaceDir) =>
      Effect.tryPromise({
        try: () => scanWorkspaceNativeInputs(workspaceDir),
        catch: (cause) =>
          new NativeChangeDetectorError({
            message: `Failed to scan native inputs in ${workspaceDir}: ${String(cause)}`,
            cause,
          }),
      }),
    ),
    checkCompatibility: Effect.fn("NativeChangeDetector.checkCompatibility")(function* (input) {
      let currentFingerprint = input.currentFingerprint ?? null;
      let currentInputs = input.currentInputs ?? null;
      if (
        currentFingerprint === null &&
        currentInputs === null &&
        input.workspaceDir !== undefined
      ) {
        const scanned = yield* Effect.tryPromise({
          try: () => scanWorkspaceNativeInputs(input.workspaceDir!),
          catch: (cause) =>
            new NativeChangeDetectorError({
              message: `Failed to scan native inputs in ${input.workspaceDir}: ${String(cause)}`,
              cause,
            }),
        });
        currentFingerprint = scanned.fingerprint;
        currentInputs = scanned.inputs;
      }
      return detectNativeChanges({
        baseFingerprint: input.baseFingerprint,
        baseInputs: input.baseInputs ?? null,
        currentFingerprint,
        currentInputs,
      });
    }),
  }),
);
