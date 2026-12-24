import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { PluginManifest } from "@t3tools/contracts/factoryPlugins";

import {
  BUILD_PATH_PATTERN,
  MOBILE_BUILD_CONFIG_PROPERTIES,
  REGISTRY_TOKEN_SECRET,
  RELATIVE_PATH_PATTERN,
} from "../MobileBuild.ts";
import { MOBILE_SIGN_IN_SECRET_NAMES } from "../MobileSignIn.ts";
import { MOBILE_SCREEN_CONFIG_PROPERTIES } from "../VerifierAssertions.ts";

export const ANDROID_VERIFIER_PLUGIN_NAME = TrimmedNonEmptyString.make("factory.verifier.android");
export const ANDROID_VERIFIER_PLUGIN_VERSION = TrimmedNonEmptyString.make("1.3.0");

/**
 * Milestone E (`E-4`) plugin manifest for the independent Android Emulator verifier.
 * Targets qualified Android emulators via `adb` / `emulator` or `agent-device`, executes
 * Android-only checks (including hardware/gesture Back navigation and activity stack inspection),
 * and binds full 8-field verification artifacts (`platform: "android"`).
 */
export const ANDROID_VERIFIER_MANIFEST: PluginManifest = {
  name: ANDROID_VERIFIER_PLUGIN_NAME,
  version: ANDROID_VERIFIER_PLUGIN_VERSION,
  kind: "verifier",
  capabilities: [
    TrimmedNonEmptyString.make("android.emulator"),
    TrimmedNonEmptyString.make("evidence.write"),
  ],
  // The registry token for builds, then a test account and a session token (MobileSignIn.ts).
  secretNames: [REGISTRY_TOKEN_SECRET, ...MOBILE_SIGN_IN_SECRET_NAMES].map((name) =>
    TrimmedNonEmptyString.make(name),
  ),
  configSchema: {
    type: "object",
    additionalProperties: false,
    required: [
      "schemaVersion",
      "presetId",
      "platform",
      "packageName",
      "appLinkSchemes",
      "accountProvider",
      "login",
    ],
    properties: {
      schemaVersion: { const: 1 },
      presetId: { type: "string", minLength: 1 },
      platform: { const: "android" },
      description: { type: "string" },
      // Exactly one of buildCommand and buildRecipe; the build refuses a preset with both or neither.
      ...MOBILE_BUILD_CONFIG_PROPERTIES,
      packageName: {
        type: "string",
        minLength: 3,
        pattern: "^[a-zA-Z][a-zA-Z0-9_]*(\\.[a-zA-Z][a-zA-Z0-9_]*)+$",
      },
      appLinkSchemes: { type: "array", items: { type: "string", minLength: 1 } },
      launchUrl: { type: "string", minLength: 1 },
      apkPath: { type: "string", minLength: 1, pattern: BUILD_PATH_PATTERN },
      sourcePaths: {
        type: "array",
        items: { type: "string", minLength: 1, pattern: RELATIVE_PATH_PATTERN },
      },
      emulatorDriver: { enum: ["adb", "agent_device"] },
      emulatorAvdName: { type: "string", minLength: 1 },
      emulatorSerial: { type: "string", minLength: 1 },
      hostId: { type: "string", minLength: 1 },
      deviceId: { type: "string", minLength: 1 },
      resetMode: { enum: ["uninstall_reinstall", "wipe_data"] },
      toolPaths: {
        type: "object",
        additionalProperties: { type: "string", minLength: 1 },
      },
      accountProvider: {
        type: "object",
        required: ["mode"],
        properties: {
          mode: { enum: ["none", "script", "http_fixture"] },
        },
      },
      login: {
        type: "object",
        required: ["mode"],
        properties: {
          mode: { enum: ["none", "credentials", "custom"] },
        },
      },
      timeoutMs: { type: "integer", minimum: 1 },
      ...MOBILE_SCREEN_CONFIG_PROPERTIES,
    },
  },
};
