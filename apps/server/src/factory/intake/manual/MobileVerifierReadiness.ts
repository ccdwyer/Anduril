import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryIntakeError } from "@t3tools/contracts/factoryIntake";
import { VerifierPresetConfig } from "@t3tools/contracts/factoryPlugins";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { validateAndroidLaunchUrl } from "../../plugins/verifiers/android/AndroidEmulatorDriver.ts";
import { ANDROID_VERIFIER_PLUGIN_NAME } from "../../plugins/verifiers/android/manifest.ts";
import { validateIosLaunchUrl } from "../../plugins/verifiers/ios/IosSimulatorDriver.ts";
import { IOS_VERIFIER_PLUGIN_NAME } from "../../plugins/verifiers/ios/manifest.ts";
import { resolveServerProjectWorkspaceBinding } from "../../execution/ProjectWorkspaceBinding.ts";
import { phoneInput } from "./PhoneCheck.ts";

export const mobilePlatforms = ["ios", "android"] as const;
export type MobilePlatform = (typeof mobilePlatforms)[number];
export type MobileHold = NonNullable<FactoryIntakeError["mobileVerifierHold"]>;

const enabled = (key: string) =>
  Config.String(key).pipe(
    Effect.map((value) => value === "1"),
    Effect.orElseSucceed(() => false),
  );

export const mobileChecksEnabled = Effect.fn("Intake.mobileChecksEnabled")(function* (
  platform: MobilePlatform,
) {
  return (
    (yield* enabled("T3CODE_FACTORY_VERIFIERS_ENABLED")) &&
    (yield* enabled(
      platform === "ios" ? "T3CODE_FACTORY_IOS_VERIFIER" : "T3CODE_FACTORY_ANDROID_VERIFIER",
    ))
  );
});

const decodePreset = Schema.decodeUnknownOption(Schema.fromJsonString(VerifierPresetConfig));

export const readMobileVerifierBindings = Effect.fn("Intake.readMobileVerifierBindings")(function* (
  projectId: ProjectId,
  sql: SqlClient.SqlClient,
) {
  const bindings = yield* sql<{ platform: MobilePlatform }>`
    SELECT CASE WHEN plugin_name=${IOS_VERIFIER_PLUGIN_NAME} THEN 'ios' ELSE 'android' END AS platform
    FROM factory_plugin_project_bindings WHERE project_id=${projectId}
      AND plugin_name IN (${IOS_VERIFIER_PLUGIN_NAME},${ANDROID_VERIFIER_PLUGIN_NAME})
  `.pipe(Effect.orElseSucceed(() => []));
  return bindings.map(({ platform }) => platform);
});

export const readMobileSetup = Effect.fn("Intake.readMobileSetup")(function* (
  projectId: ProjectId,
  platform: MobilePlatform,
  sql: SqlClient.SqlClient,
): Effect.fn.Return<MobileHold | ReturnType<typeof phoneInput>> {
  if (!(yield* mobileChecksEnabled(platform))) return "server";
  const plugin = platform === "ios" ? IOS_VERIFIER_PLUGIN_NAME : ANDROID_VERIFIER_PLUGIN_NAME;
  const rows = yield* sql<{ enabled: number; requires_review: number; config_json: string }>`
    SELECT b.enabled,b.requires_review,b.config_json FROM factory_plugin_project_bindings b
    JOIN factory_plugins p ON p.name=b.plugin_name AND p.kind='verifier'
    WHERE b.project_id=${projectId} AND b.plugin_name=${plugin}
  `.pipe(Effect.orElseSucceed(() => null));
  if (!rows) return "unavailable";
  const binding = rows[0];
  if (!binding) return "missing";
  if (binding.requires_review) return "review";
  if (!binding.enabled) return "disabled";
  const preset = Option.getOrUndefined(decodePreset(binding.config_json));
  if (preset?.platform !== platform) return "invalid";
  // The production simulator driver refuses to pick a simulator itself.
  if (preset.platform === "ios" && !preset.simulatorUdid?.trim()) return "invalid";
  const valid =
    platform === "ios"
      ? yield* Effect.isSuccess(validateIosLaunchUrl(preset.launchUrl, preset.appLinkSchemes))
      : yield* Effect.isSuccess(validateAndroidLaunchUrl(preset.launchUrl, preset.appLinkSchemes));
  if (!valid) return "invalid";
  const workspace = yield* resolveServerProjectWorkspaceBinding(projectId, Option.some(sql));
  return phoneInput(preset, workspace?.repoPath);
});

export const readMobileVerifier = Effect.fn("Intake.readMobileVerifier")(function* (
  projectId: ProjectId,
  platform: MobilePlatform,
  sql: SqlClient.SqlClient,
) {
  const setup = yield* readMobileSetup(projectId, platform, sql);
  return typeof setup === "string" ? setup : null;
});

export function mobileRefusal(platform: MobilePlatform, hold: MobileHold) {
  const name = platform === "ios" ? "iOS" : "Android";
  if (hold === "server")
    return `${name} verification is disabled. Ask the server administrator to enable the ${name} verifier and restart the server, then retry.`;
  if (hold === "unavailable")
    return `Could not check the ${name} verifier. Refresh or contact the server administrator.`;
  return `The ${name} verifier preset ${hold === "review" ? "needs review" : "is " + hold}. Ask a project owner to configure and enable factory.verifier.${platform} for this project, then retry.`;
}
