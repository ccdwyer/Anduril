import { TrimmedNonEmptyString, type PluginManifest } from "@t3tools/contracts";

export const ANDROID_VERIFIER_PLUGIN_NAME = TrimmedNonEmptyString.make("factory.verifier.android");
export const ANDROID_VERIFIER_PLUGIN_VERSION = TrimmedNonEmptyString.make("1.0.0");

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
  secretNames: [],
  configSchema: {
    type: "object",
    additionalProperties: false,
    required: [
      "schemaVersion",
      "presetId",
      "platform",
      "buildCommand",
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
      buildCommand: { type: "string", minLength: 1 },
      packageName: {
        type: "string",
        minLength: 3,
        pattern: "^[a-zA-Z][a-zA-Z0-9_]*(\\.[a-zA-Z][a-zA-Z0-9_]*)+$",
      },
      appLinkSchemes: { type: "array", items: { type: "string", minLength: 1 } },
      launchUrl: { type: "string", minLength: 1 },
      apkPath: { type: "string", minLength: 1 },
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
    },
  },
};
