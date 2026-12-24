import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { PluginManifest } from "@t3tools/contracts/factoryPlugins";

export const WEB_VERIFIER_PLUGIN_NAME = TrimmedNonEmptyString.make("factory.verifier.web");
export const WEB_VERIFIER_PLUGIN_VERSION = TrimmedNonEmptyString.make("1.0.0");

/**
 * B2-5 plugin manifest for the independent React/Web verifier.
 * Carries zero publication or employer-specific capabilities/secrets.
 */
export const WEB_VERIFIER_MANIFEST: PluginManifest = {
  name: WEB_VERIFIER_PLUGIN_NAME,
  version: WEB_VERIFIER_PLUGIN_VERSION,
  kind: "verifier",
  capabilities: [
    TrimmedNonEmptyString.make("browser.chromium"),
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
      "previewCommand",
      "targetUrl",
      "accountProvider",
      "login",
    ],
    properties: {
      schemaVersion: { const: 1 },
      presetId: { type: "string", minLength: 1 },
      platform: { const: "web" },
      description: { type: "string" },
      buildCommand: { type: "string", minLength: 1 },
      buildOutputDir: { type: "string", minLength: 1 },
      previewCommand: { type: "string", minLength: 1 },
      targetUrl: { type: "string", pattern: "^https?://" },
      browserDriver: { enum: ["chromium", "playwright", "argent"] },
      headless: { type: "boolean" },
      viewport: {
        type: "object",
        required: ["width", "height"],
        properties: {
          width: { type: "integer", minimum: 1 },
          height: { type: "integer", minimum: 1 },
        },
      },
      readyCheckPath: { type: "string", minLength: 1 },
      accountProvider: {
        type: "object",
        additionalProperties: false,
        required: ["mode"],
        properties: {
          mode: { enum: ["none", "script", "http_fixture"] },
          command: { type: "string", minLength: 1 },
          args: { type: "array", items: { type: "string" } },
          envSecretNames: { type: "array", items: { type: "string", minLength: 1 } },
          endpointUrl: { type: "string", pattern: "^https?://" },
          method: { enum: ["GET", "POST"] },
          authSecretName: { type: "string", minLength: 1 },
          timeoutMs: { type: "integer", minimum: 1 },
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
