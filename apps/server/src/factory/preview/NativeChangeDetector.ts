// oxlint-disable effecttsgo/node-builtin-import -- Deterministic SHA-256 hashing and workspace native-input scanning.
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
  /** `android/**` and local Expo module native sources (`modules/<name>/{ios,android}/**`, config) -> SHA-256. */
  readonly localNativeFiles?: Readonly<Record<string, string>>;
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
  "@react-native-firebase/",
  "@react-native-async-storage/",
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
  if (NATIVE_DEP_PREFIXES.some((prefix) => name.startsWith(prefix))) return true;
  // Unsure means native: a JS update must never ship for a change that might be native.
  return /react-native|expo|nitro/.test(name);
}

/** A specifier whose resolved package the name and version cannot pin (the lockfile does). */
const UNPINNED_SPECIFIER_RE = /^(?:file|link|workspace|catalog|portal|git|github|https?):/;

const sha256Text = (content: string | Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(content).digest("hex");

const sortedEntries = (
  record: Readonly<Record<string, string>>,
): ReadonlyArray<readonly [string, string]> =>
  Object.entries(record).sort(([a], [b]) => a.localeCompare(b));

/** Computes a deterministic SHA-256 native runtime fingerprint from normalized native inputs. */
export function computeNativeFingerprint(inputs: NativeFingerprintInputs): string {
  const localNativeFiles = sortedEntries(inputs.localNativeFiles ?? {});
  const canonical = JSON.stringify({
    iosFiles: sortedEntries(inputs.iosFiles),
    appConfigNative: sortedEntries(inputs.appConfigNative),
    nativeDependencies: sortedEntries(inputs.nativeDependencies),
    podfileLockSha256: inputs.podfileLockSha256,
    expoFingerprint: inputs.expoFingerprint,
    // Omitted when empty so fingerprints of projects without these inputs do not change.
    ...(localNativeFiles.length > 0 ? { localNativeFiles } : {}),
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

  if (!baseFp?.trim() || !currentFp?.trim()) {
    const missing = !baseFp?.trim()
      ? "base runtime native fingerprint"
      : "current head native fingerprint";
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

    const baseLocal = base.localNativeFiles ?? {};
    const currentLocal = current.localNativeFiles ?? {};
    const localKeys = new Set([...Object.keys(baseLocal), ...Object.keys(currentLocal)]);
    for (const key of [...localKeys].sort((a, b) => a.localeCompare(b))) {
      if (baseLocal[key] !== currentLocal[key]) changedInputs.push(key);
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
    summary: `Native inputs changed (${changedInputs.join(", ")}); OTA update refused. Build and install a new iOS development client, then open the update on that device.`,
  };
}

const IGNORED_IOS_DIRS = new Set(["Pods", "build", "DerivedData", ".xcode.env.local"]);
const IGNORED_ANDROID_ENTRIES = new Set([
  "build",
  ".gradle",
  ".cxx",
  ".idea",
  ".externalNativeBuild",
  "local.properties",
]);

export interface NativeScanLimits {
  readonly maxFiles: number;
  readonly maxBytes: number;
}

/** A repository can hold or point at a huge tree; past these the scan refuses rather than guesses. */
export const DEFAULT_NATIVE_SCAN_LIMITS: NativeScanLimits = {
  maxFiles: 20_000,
  maxBytes: 512 * 1024 * 1024,
};

interface NativeScanBudget {
  readonly limits: NativeScanLimits;
  files: number;
  bytes: number;
}

const spend = (budget: NativeScanBudget, rel: string, size: number) => {
  budget.files += 1;
  budget.bytes += size;
  if (budget.files > budget.limits.maxFiles || budget.bytes > budget.limits.maxBytes) {
    throw new Error(
      `Too many native inputs to verify (over ${budget.limits.maxFiles} files or ${budget.limits.maxBytes} bytes) at ${rel}`,
    );
  }
};

const linkedInput = (rel: string) => new Error("Cannot verify linked native input " + rel);

/** Lists a directory without following links: a link anywhere, the root included, is refused. */
async function readOwnDirectory(rootDir: string, relDir: string) {
  try {
    const stat = await NodeFSP.lstat(NodePath.join(rootDir, relDir));
    if (stat.isSymbolicLink()) throw linkedInput(relDir);
    if (!stat.isDirectory()) return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const entries = await NodeFSP.readdir(NodePath.join(rootDir, relDir), { withFileTypes: true });
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

async function collectNativeFiles(
  rootDir: string,
  relDir: string,
  out: Record<string, string>,
  budget: NativeScanBudget,
  ignored: ReadonlySet<string> = IGNORED_IOS_DIRS,
): Promise<void> {
  const entries = await readOwnDirectory(rootDir, relDir);
  if (entries === null) return;
  for (const entry of entries) {
    if (ignored.has(entry.name)) continue;
    const childRel = NodePath.posix.join(relDir, entry.name);
    if (entry.isSymbolicLink()) throw linkedInput(childRel);
    if (entry.isDirectory()) {
      await collectNativeFiles(rootDir, childRel, out, budget, ignored);
    } else if (entry.isFile()) {
      const childPath = NodePath.join(rootDir, childRel);
      spend(budget, childRel, (await NodeFSP.lstat(childPath)).size);
      out[childRel] = sha256Text(await NodeFSP.readFile(childPath));
    }
  }
}

const LOCAL_MODULE_DIRS = new Set(["modules", "Modules"]);
const IGNORED_MODULE_ENTRIES = new Set([
  ...IGNORED_IOS_DIRS,
  ...IGNORED_ANDROID_ENTRIES,
  "node_modules",
]);
const MODULE_JS_DIRS = new Set(["src", "tests", "__tests__"]);
export const LOCKFILES = [
  "pnpm-lock.yaml",
  "yarn.lock",
  "package-lock.json",
  "bun.lock",
  "bun.lockb",
];

/**
 * Everything in a local module but its JS and docs: native sources, cpp/, nitrogen/, nitro.json,
 * podspecs, Package.swift, config. A Nitro spec (`*.nitro.ts`) generates native code, so it counts.
 */
async function collectModuleNativeFiles(
  rootDir: string,
  relDir: string,
  out: Record<string, string>,
  budget: NativeScanBudget,
  inJsDir = false,
): Promise<void> {
  const entries = await readOwnDirectory(rootDir, relDir);
  if (entries === null) return;
  const atModuleRoot = relDir.split("/").length === 2;
  for (const entry of entries) {
    if (IGNORED_MODULE_ENTRIES.has(entry.name)) continue;
    const childRel = NodePath.posix.join(relDir, entry.name);
    if (entry.isSymbolicLink()) throw linkedInput(childRel);
    if (entry.isDirectory()) {
      const jsDir = inJsDir || (atModuleRoot && MODULE_JS_DIRS.has(entry.name));
      await collectModuleNativeFiles(rootDir, childRel, out, budget, jsDir);
    } else if (entry.isFile()) {
      const jsOnly = inJsDir
        ? !entry.name.endsWith(".nitro.ts")
        : /\.(?:md|[cm]?[jt]sx?)$/.test(entry.name) && !entry.name.endsWith(".nitro.ts");
      if (jsOnly) continue;
      const childPath = NodePath.join(rootDir, childRel);
      spend(budget, childRel, (await NodeFSP.lstat(childPath)).size);
      out[childRel] = sha256Text(await NodeFSP.readFile(childPath));
    }
  }
}

/**
 * The install root's lockfile, workspace catalog and patches: they pin which native package
 * versions a `catalog:` / `file:` / unchanged specifier resolves to. Searched upward from the
 * workspace to the repository root (`.git`), so an app inside a monorepo finds them.
 */
async function collectRepositoryInstallInputs(
  workspaceDir: string,
  out: Record<string, string>,
  budget: NativeScanBudget,
): Promise<void> {
  let dir = NodePath.resolve(workspaceDir);
  for (;;) {
    // Only named files are read from these directories, each refused if it is a link; a linked
    // ancestor (macOS /var -> /private/var) is not a native input.
    const names = new Set(await NodeFSP.readdir(dir).catch(() => []));
    const lockfile = LOCKFILES.find((name) => names.has(name));
    if (lockfile !== undefined) {
      const prefix = NodePath.relative(workspaceDir, dir).split(NodePath.sep).join("/");
      const key = (rel: string) => (prefix === "" ? rel : `${prefix}/${rel}`);
      for (const name of [lockfile, "pnpm-workspace.yaml"]) {
        if (!names.has(name)) continue;
        const stat = await NodeFSP.lstat(NodePath.join(dir, name));
        if (stat.isSymbolicLink()) throw linkedInput(key(name));
        if (!stat.isFile()) continue;
        out[key(name)] = sha256Text(await NodeFSP.readFile(NodePath.join(dir, name)));
      }
      const patches: Record<string, string> = {};
      await collectNativeFiles(dir, "patches", patches, budget, IGNORED_MODULE_ENTRIES);
      for (const [rel, digest] of Object.entries(patches)) out[key(rel)] = digest;
      return;
    }
    const parent = NodePath.dirname(dir);
    if (names.has(".git") || parent === dir) return;
    dir = parent;
  }
}

async function readIfExists(filePath: string): Promise<string | null> {
  try {
    return await NodeFSP.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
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
  limits: NativeScanLimits = DEFAULT_NATIVE_SCAN_LIMITS,
): Promise<NativeFingerprintSnapshot> {
  const budget: NativeScanBudget = { limits, files: 0, bytes: 0 };
  const iosFiles: Record<string, string> = {};
  await collectNativeFiles(workspaceDir, "ios", iosFiles, budget);

  const appConfigNative: Record<string, string> = {};
  const appJsonRaw = await readIfExists(NodePath.join(workspaceDir, "app.json"));
  if (appJsonRaw !== null) {
    try {
      const parsed = JSON.parse(appJsonRaw) as Record<string, unknown> & {
        readonly expo?: Record<string, unknown>;
      };
      const target = parsed.expo ?? parsed;
      // Every Expo setting can reach the binary (android, ios, plugins, icons...), so all count.
      for (const [field, value] of Object.entries(target)) {
        if (value !== undefined) {
          appConfigNative[`app.json:${field}`] = sha256Text(stableJson(value));
        }
      }
    } catch {
      appConfigNative["app.json:raw"] = sha256Text(appJsonRaw);
    }
  }

  for (const configName of [
    "eas.json",
    "app.config.ts",
    "app.config.js",
    "app.config.mjs",
    "app.config.cjs",
    "fingerprint.config.js",
    "react-native.config.js",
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
        readonly devDependencies?: Record<string, string>;
      };
      for (const section of [pkg.dependencies, pkg.optionalDependencies, pkg.devDependencies]) {
        if (!section) continue;
        for (const [depName, version] of Object.entries(section)) {
          if (isNativeDependencyName(depName) || UNPINNED_SPECIFIER_RE.test(String(version))) {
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

  const localNativeFiles: Record<string, string> = {};
  await collectNativeFiles(
    workspaceDir,
    "android",
    localNativeFiles,
    budget,
    IGNORED_ANDROID_ENTRIES,
  );
  // Config plugins and assets reach the binary through app.config; unsure means native.
  for (const dir of ["plugins", "assets"]) {
    await collectNativeFiles(workspaceDir, dir, localNativeFiles, budget, IGNORED_MODULE_ENTRIES);
  }
  // apps/mobile keeps Expo modules in `modules/`, apps/mobile-nitro its Nitro modules in `Modules/`.
  const rootEntries = (await readOwnDirectory(workspaceDir, ".")) ?? [];
  for (const modulesDir of rootEntries.filter((entry) => LOCAL_MODULE_DIRS.has(entry.name))) {
    if (modulesDir.isSymbolicLink()) throw linkedInput(modulesDir.name);
    for (const module of (await readOwnDirectory(workspaceDir, modulesDir.name)) ?? []) {
      const moduleRel = `${modulesDir.name}/${module.name}`;
      if (module.isSymbolicLink()) throw linkedInput(moduleRel);
      if (!module.isDirectory()) continue;
      await collectModuleNativeFiles(workspaceDir, moduleRel, localNativeFiles, budget);
    }
  }
  await collectRepositoryInstallInputs(workspaceDir, localNativeFiles, budget);

  const inputs: NativeFingerprintInputs = {
    iosFiles,
    appConfigNative,
    nativeDependencies,
    podfileLockSha256,
    expoFingerprint,
    ...(Object.keys(localNativeFiles).length > 0 ? { localNativeFiles } : {}),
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
