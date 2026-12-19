import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { runGit } from "../execution/WorktreeSessionCoordinator.ts";
import { LOCKFILES } from "../preview/NativeChangeDetector.ts";

type MobilePlatform = "ios" | "android";
const names: Record<MobilePlatform, string> = { ios: "iOS", android: "Android" };

/** Repository-relative segments without "." or empty ones; null when the path cannot be one. */
const segmentsOf = (path: string) => {
  const segments = path
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".");
  return /^([/\\]|[A-Za-z]:)/.test(path) ||
    segments.length === 0 ||
    segments.some((segment) => segment === ".." || segment.trim() !== segment)
    ? null
    : segments;
};

/**
 * The folder above the preset's `ios/` or `android/` output, then declared shared source paths; or
 * why no folder can decide, so every change counts.
 */
const appFolders = (
  platform: MobilePlatform,
  config: Record<string, unknown>,
):
  | { readonly folders: ReadonlyArray<string> }
  | { readonly why: string; readonly fix?: string } => {
  const name = names[platform];
  const buildPath = (
    platform === "ios" ? [config.appPath, config.derivedDataDir] : [config.apkPath]
  ).find((path): path is string => typeof path === "string");
  if (buildPath === undefined)
    return {
      why: `the ${name} app's folder is not set for this project`,
      fix: `Set the build path in ${name} verification settings`,
    };
  const segments = segmentsOf(buildPath);
  const at = segments?.indexOf(platform) ?? -1;
  if (segments === null || at < 0)
    return {
      why: `the ${name} app's folder cannot be read from the build path "${buildPath}"`,
      fix: `Fix the build path in ${name} verification settings`,
    };
  if (at === 0) return { why: `the ${name} app is built from the repository root` };
  const folders = [segments.slice(0, at).join("/")];
  const declared: ReadonlyArray<unknown> = Array.isArray(config.sourcePaths)
    ? config.sourcePaths
    : [];
  for (const path of declared) {
    const source = typeof path === "string" ? segmentsOf(path) : null;
    if (source === null)
      return {
        why: `the ${name} app builds from ${JSON.stringify(path)}, which is not a clean path inside the repository`,
        fix: `Fix the shared source folders in ${name} verification settings`,
      };
    folders.push(source.join("/"));
  }
  return { folders };
};

const parse = (json: string): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

/** Install inputs at the repository root change every app's build. */
const ROOT_INPUTS = new Set([
  ...LOCKFILES,
  "package.json",
  "pnpm-workspace.yaml",
  ".npmrc",
  ".yarnrc.yml",
  ".nvmrc",
]);
const changesEveryApp = (path: string) => ROOT_INPUTS.has(path) || path.startsWith("patches/");

const unchecked = (platform: MobilePlatform, why: string) =>
  `${names[platform]} was not checked: ${why}, but the request has no ${names[platform]} checks. Add an ${names[platform]} acceptance criterion, then verify again.`;

const everyChange = (platform: MobilePlatform, why: string, fix?: string) =>
  `${names[platform]} was not checked: ${why}, so every change counts as touching it, and the request has no ${names[platform]} checks. ${fix ? `${fix}, or add` : "Add"} an ${names[platform]} acceptance criterion, then verify again.`;

export interface MobileRequirement {
  readonly platform: MobilePlatform;
  /** What the reviewer reads when the request has no check on this platform. */
  readonly detail: string;
  /** No check can satisfy it: the verifier cannot run until an owner acts. */
  readonly unavailable?: true;
}

/**
 * Bound iOS and Android apps the change touches (`required`), and what a verified job says about the
 * others (`notes`). A read error fails: callers must not treat an unknown project as web-only.
 * With `head`, an untouched app's folders must exist with exact case at that commit.
 */
export const mobileCoverage = Effect.fn("mobileCoverage")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  changedPaths: ReadonlyArray<string>,
  head?: { readonly workspacePath: string; readonly headSha: string },
) {
  const required = new Map<MobilePlatform, MobileRequirement>();
  const notes = new Map<MobilePlatform, string>();
  const [installed] = yield* sql`SELECT 1 FROM sqlite_schema WHERE type = 'table'
    AND name = 'factory_plugin_project_bindings'`;
  if (!installed) return { required: [], notes: [] };
  const bindings = yield* sql<{
    pluginName: string;
    configJson: string;
    enabled: number;
    requiresReview: number;
  }>`
    SELECT b.plugin_name AS pluginName, b.config_json AS configJson, b.enabled,
      b.requires_review AS requiresReview
    FROM factory_plugin_project_bindings b JOIN factory_plugins p ON p.name = b.plugin_name
    WHERE b.project_id = ${projectId} AND p.kind = 'verifier'
    ORDER BY b.enabled DESC`;
  for (const { pluginName, configJson, enabled, requiresReview } of bindings) {
    const config = parse(configJson);
    // Same platform choice as the verification pipeline's binding loop.
    const platform =
      config.platform === "ios" || config.platform === "android"
        ? config.platform
        : config.platform === "web"
          ? null
          : pluginName.includes("ios")
            ? "ios"
            : pluginName.includes("android")
              ? "android"
              : null;
    if (platform === null || required.has(platform)) continue;
    const name = names[platform];
    if (requiresReview !== 1 && enabled !== 1) {
      if (!notes.has(platform))
        notes.set(platform, `${name} verification is turned off for this project.`);
      continue;
    }
    const resolved = appFolders(platform, config);
    const folders = "folders" in resolved ? resolved.folders : [];
    const input = changedPaths.find(changesEveryApp);
    const touched = folders.find((folder) =>
      changedPaths.some((path) => path === folder || path.startsWith(`${folder}/`)),
    );
    let detail =
      "why" in resolved
        ? everyChange(platform, resolved.why, resolved.fix)
        : changedPaths.length === 0
          ? unchecked(
              platform,
              `the changed files are unknown, so this change counts as touching the ${name} app`,
            )
          : touched !== undefined
            ? unchecked(
                platform,
                `this change touches the ${name} app in ${
                  touched !== folders[0] && changedPaths.includes(touched) ? touched : `${touched}/`
                }`,
              )
            : input !== undefined
              ? unchecked(platform, `this change edits ${input}, which every app builds from`)
              : undefined;
    const shown = folders.map((folder) => `${folder}/`);
    for (const [index, folder] of folders.entries()) {
      if (detail !== undefined || head === undefined) break;
      const listed = yield* runGit(head.workspacePath, [
        "--literal-pathspecs",
        "ls-tree",
        "-z",
        head.headSha,
        "--",
        folder,
      ]).pipe(Effect.orElseSucceed(() => ({ stdout: "", stderr: "", code: -1 })));
      const entry = listed.stdout
        .split("\0")
        .find((line) => line.slice(line.indexOf("\t") + 1) === folder);
      // A committed symlink (mode 120000) sends the build elsewhere, so it names no folder here.
      const [mode, type] = entry?.split(" ") ?? [];
      if (listed.code !== 0)
        detail = everyChange(
          platform,
          `the ${name} app's folders could not be read at this build's commit`,
        );
      else if (entry === undefined || mode === "120000" || (index === 0 && type !== "tree"))
        detail =
          index === 0
            ? everyChange(
                platform,
                `the ${name} app's folder ${folder}/ was not found at this build's commit`,
                `Fix the build path in ${name} verification settings`,
              )
            : everyChange(
                platform,
                `the ${name} app builds from ${folder}, which was not found at this build's commit`,
                `Fix the shared source folders in ${name} verification settings`,
              );
      else if (type !== "tree") shown[index] = folder;
    }
    if (requiresReview === 1) {
      if (detail === undefined)
        notes.set(platform, `${name} verification needs review by a project owner.`);
      else
        required.set(platform, {
          platform,
          detail: `${name} verification needs review by a project owner before this can be verified.`,
          unavailable: true,
        });
      continue;
    }
    if (detail !== undefined) required.set(platform, { platform, detail });
    else
      notes.set(
        platform,
        `${name} was not checked: no changed file is under ${shown.join(" or ")}.${
          folders.length > 1 ? "" : " Shared code outside it is not covered."
        }`,
      );
  }
  return {
    required: [...required.values()],
    notes: [...notes].filter(([platform]) => !required.has(platform)).map(([, note]) => note),
  };
});

// With no file filter, every bound phone app needs coverage, including bindings awaiting review.
export const projectCheckConflict = Effect.fn("mobileCoverage.projectCheckConflict")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
) {
  const { required } = yield* mobileCoverage(sql, projectId, []);
  if (!required.length) return;
  const platforms = required.map(({ platform }) => names[platform]).join(" and ");
  return (
    "Choose Phone app or Both in project setup, or turn off " +
    platforms +
    " verification before choosing project checks only."
  );
});
