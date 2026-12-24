import type { PhoneSetupSuggestions } from "@t3tools/contracts/factoryPlugins";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { resolveServerProjectWorkspaceBinding } from "../../execution/ProjectWorkspaceBinding.ts";
import { resolveWorktreeBase, runGitChecked } from "../../execution/WorktreeSessionCoordinator.ts";
import { listPhoneDevices } from "../../intake/manual/PhoneCheck.ts";

type Platform = "android" | "ios";
type Choice = PhoneSetupSuggestions["commands"][number];
const simulatorList = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      devices: Schema.Record(
        Schema.String,
        Schema.Array(
          Schema.Struct({
            name: Schema.String,
            udid: Schema.String,
            isAvailable: Schema.optional(Schema.Boolean),
          }),
        ),
      ),
    }),
  ),
);
export function phoneDevices(platform: Platform, listing: string): Choice[] {
  if (platform === "android")
    return [...listing.matchAll(/^(emulator-\d+)\s+device\s*$/gm)].map(([, serial]) => ({
      value: serial!,
      source: "adb devices",
    }));
  const data = Option.getOrUndefined(simulatorList(listing));
  return Object.entries(data?.devices ?? {}).flatMap(([runtime, devices]) =>
    runtime.includes(".iOS-")
      ? devices
          .filter((d) => d.isAvailable !== false && /^[a-f0-9-]{36}$/i.test(d.udid))
          .map((d) => ({
            value: d.udid,
            source: `Xcode · ${d.name.slice(0, 80)} · ${runtime.split(".").at(-1)}`,
          }))
      : [],
  );
}

const app = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      expo: Schema.optional(
        Schema.Struct({
          ios: Schema.optional(Schema.Struct({ bundleIdentifier: Schema.optional(Schema.String) })),
          android: Schema.optional(Schema.Struct({ package: Schema.optional(Schema.String) })),
        }),
      ),
      scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    }),
  ),
);
export function phoneFiles(platform: Platform, files: ReadonlyMap<string, string>) {
  const commands: Choice[] = [];
  const identifiers: Choice[] = [];
  const identifier = (value: string | undefined, source: string) => {
    if (
      value &&
      /^[a-zA-Z][\w-]*(?:\.[\w-]+)+$/.test(value) &&
      value.length <= 255 &&
      !identifiers.some((i) => i.value === value)
    )
      identifiers.push({ value, source });
  };
  for (const file of ["app.json", "package.json"]) {
    const config = Option.getOrUndefined(app(files.get(file)));
    identifier(
      platform === "ios" ? config?.expo?.ios?.bundleIdentifier : config?.expo?.android?.package,
      file,
    );
    if (file === "package.json") {
      for (const [name, script] of Object.entries(config?.scripts ?? {})) {
        if (
          script.trim() &&
          new RegExp(`^(build:${platform}|${platform}:build)(:release|:debug)?$`).test(name)
        )
          commands.push({ value: "npm run " + name, source: file });
      }
    }
  }
  const script = "build-" + platform + ".mjs";
  if (files.has(script)) commands.push({ value: "node " + script, source: script });
  for (const [file, body] of files) {
    if (platform === "android" && /^(android\/)?app\/build\.gradle(\.kts)?$/.test(file)) {
      const gradle = body.replace(/\/\*[\s\S]*?\*\//g, "");
      if (!/\bapplicationIdSuffix\b/.test(gradle))
        for (const match of gradle.matchAll(
          /^\s*applicationId\s*(?:=\s*)?["']([\w.]+)["'][ \t]*;?[ \t]*(?:\/\/.*)?\r?$/gm,
        ))
          identifier(match[1], file);
    }
    if (platform === "ios" && file.endsWith(".xcodeproj/project.pbxproj")) {
      for (const match of body.matchAll(/^\s*PRODUCT_BUNDLE_IDENTIFIER\s*=\s*"?([\w.-]+)"?\s*;/gm))
        identifier(match[1], file);
    }
  }
  return { commands, identifiers };
}

// Read regular blobs at one confirmed revision. Never source Gradle, Expo config or package scripts.
export const inspectPhoneProject = Effect.fn("PhoneSetup.inspect")(function* (
  repo: string,
  branch: string,
  platform: Platform,
) {
  const base = yield* resolveWorktreeBase(repo, "refs/heads/" + branch);
  const paths =
    platform === "android"
      ? [
          "app/build.gradle",
          "app/build.gradle.kts",
          "android/app/build.gradle",
          "android/app/build.gradle.kts",
        ]
      : ["ios"];
  const listing = yield* runGitChecked(
    repo,
    [
      "ls-tree",
      "-rlz",
      base,
      "--",
      "app.json",
      "package.json",
      "build-" + platform + ".mjs",
      ...paths,
    ],
    "list phone settings",
  );
  const files = new Map<string, string>();
  for (const entry of listing.split("\0")) {
    const row = /^100(?:644|755) blob ([a-f0-9]+) +(\d+)\t([^\n]+)$/.exec(entry);
    if (!row) continue;
    const file = row[3]!;
    if (file.startsWith("ios/") && !/^ios\/[\w .-]{1,100}\.xcodeproj\/project\.pbxproj$/.test(file))
      continue;
    if (files.size >= 16) return { commands: [], identifiers: [] };
    if (file.endsWith(".mjs")) files.set(file, "");
    else if (Number(row[2]) <= 512 * 1024)
      files.set(
        file,
        yield* runGitChecked(repo, ["cat-file", "blob", row[1]!], "read phone settings"),
      );
  }
  return phoneFiles(platform, files);
});
export const phoneSetupSuggestions = Effect.fn("PhoneSetup.suggestions")(
  function* (sql: SqlClient.SqlClient, project: string, platform: Platform) {
    const binding = yield* resolveServerProjectWorkspaceBinding(project, Option.some(sql));
    const files =
      binding?.repoPath && binding.baseBranch && !binding.requiresConfirmation
        ? inspectPhoneProject(binding.repoPath, binding.baseBranch, platform).pipe(
            Effect.timeout("3 seconds"),
            Effect.orElseSucceed(() => ({ commands: [], identifiers: [] })),
          )
        : Effect.succeed({ commands: [], identifiers: [] });
    const [options, listing] = yield* Effect.all(
      [files, listPhoneDevices(platform, binding?.repoPath)],
      {
        concurrency: 2,
      },
    );
    const devices = phoneDevices(platform, listing ?? "");
    return { ...options, devices: devices.length > 100 ? [] : devices };
  },
  Effect.orElseSucceed(() => undefined),
);
