import { TrimmedNonEmptyString, type PluginManifest } from "@t3tools/contracts";

import { BUILD_PATH_PATTERN, RELATIVE_PATH_PATTERN } from "../MobileBuild.ts";
import { MOBILE_SCREEN_CONFIG_PROPERTIES } from "../VerifierAssertions.ts";

export const IOS_VERIFIER_PLUGIN_NAME = TrimmedNonEmptyString.make("factory.verifier.ios");
export const IOS_VERIFIER_PLUGIN_VERSION = TrimmedNonEmptyString.make("1.1.0");

/**
 * B2-6 plugin manifest for the independent Expo / iOS Simulator verifier.
 * Runs exclusively against local simulator `.app` builds ($0 EAS credits) and never holds
 * publication or EAS credentials.
 */
export const IOS_VERIFIER_MANIFEST: PluginManifest = {
  name: IOS_VERIFIER_PLUGIN_NAME,
  version: IOS_VERIFIER_PLUGIN_VERSION,
  kind: "verifier",
  capabilities: [
    TrimmedNonEmptyString.make("ios.simulator"),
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
      "bundleId",
      "appLinkSchemes",
      "accountProvider",
      "login",
    ],
    properties: {
      schemaVersion: { const: 1 },
      presetId: { type: "string", minLength: 1 },
      platform: { const: "ios" },
      description: { type: "string" },
      buildCommand: { type: "string", minLength: 1 },
      bundleId: { type: "string", minLength: 1 },
      appLinkSchemes: { type: "array", items: { type: "string", minLength: 1 } },
      launchUrl: { type: "string", minLength: 1 },
      appPath: { type: "string", minLength: 1, pattern: BUILD_PATH_PATTERN },
      sourcePaths: {
        type: "array",
        items: { type: "string", minLength: 1, pattern: RELATIVE_PATH_PATTERN },
      },
      simulatorDriver: { enum: ["simctl", "argent"] },
      simulatorDeviceName: { type: "string", minLength: 1 },
      simulatorUdid: { type: "string", minLength: 1 },
      // WebDriverAgent on this host, reached at 127.0.0.1 only.
      wdaPort: { type: "integer", minimum: 1024, maximum: 65535 },
      resetMode: { enum: ["uninstall_reinstall", "erase_boot"] },
      derivedDataDir: { type: "string", minLength: 1, pattern: BUILD_PATH_PATTERN },
      agentHome: { type: "string", minLength: 1 },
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
