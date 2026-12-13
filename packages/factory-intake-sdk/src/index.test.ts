import { describe, expect, it } from "vite-plus/test";

import {
  type IntakeNormalizedEvent,
  type IntakePluginDefinition,
  defineIntakePlugin,
  runIntakeConformanceChecks,
} from "./index.ts";

const makeValidPlugin = (overrides?: Partial<IntakePluginDefinition>): IntakePluginDefinition =>
  defineIntakePlugin({
    manifest: {
      name: "factory.intake.sample",
      version: "1.0.0",
      kind: "intake",
      capabilities: ["intake.poll", "intake.webhook"],
      secretNames: ["SAMPLE_API_TOKEN", "SAMPLE_WEBHOOK_SECRET"],
      configSchema: {
        baseUrl: "string",
      },
    },
    keyDerivation: {
      incidentKeyField: "issue.id",
      incidentKeyRule: "Stable vendor issue identifier within the project.",
      occurrenceKeyRule: "initial:<first_seen_iso> or reopen:<reopened_at_iso>.",
      triggerRules: {
        first_seen: "Emitted when issue is first observed.",
        reopened: "Emitted when a previously resolved issue regresses.",
        manual: "Not emitted by automated vendor polling.",
      },
      outOfOrderNotes: "Out-of-order close arriving after reopen retains the reopen epoch.",
    },
    signatureScheme: {
      kind: "hmac_sha256_header",
      headerName: "x-sample-signature",
      secretName: "SAMPLE_WEBHOOK_SECRET",
      prefix: "sha256=",
      encoding: "hex",
    },
    poll: () => ({
      events: [],
      nextCursorToken: null,
      hasMore: false,
    }),
    parseWebhook: (): ReadonlyArray<IntakeNormalizedEvent> => [],
    ...overrides,
  });

describe("@t3tools/factory-intake-sdk", () => {
  it("accepts a conformant poll + signed-webhook intake plugin and freezes its manifest", () => {
    const plugin = makeValidPlugin();
    const result = runIntakeConformanceChecks(plugin);

    expect(result.passed).toBe(true);
    expect(result.issues).toEqual([]);
    expect(Object.isFrozen(plugin)).toBe(true);
    expect(Object.isFrozen(plugin.manifest)).toBe(true);
  });

  it("rejects webhook-capable plugins with signatureScheme kind 'none'", () => {
    const plugin = makeValidPlugin({
      signatureScheme: { kind: "none", reason: "insecure" },
    });
    const result = runIntakeConformanceChecks(plugin);

    expect(result.passed).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toContain("unsigned_webhook_forbidden");
  });

  it("rejects custom_verifier plugins missing verifyWebhook or undeclared secretName", () => {
    const plugin = makeValidPlugin({
      signatureScheme: {
        kind: "custom_verifier",
        secretName: "UNDECLARED_SECRET",
        description: "Vendor custom signature",
      },
    });
    const result = runIntakeConformanceChecks(plugin);

    expect(result.passed).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(["missing_custom_verifier", "undeclared_signature_secret"]),
    );
  });

  it("allows poll-only plugins with signatureScheme kind 'none'", () => {
    const plugin = defineIntakePlugin({
      manifest: {
        name: "factory.intake.poll-only",
        version: "0.1.0",
        kind: "intake",
        capabilities: ["intake.poll"],
        secretNames: ["POLL_TOKEN"],
        configSchema: {},
      },
      keyDerivation: {
        incidentKeyField: "id",
        incidentKeyRule: "id",
        occurrenceKeyRule: "initial:<created_at>",
        triggerRules: {
          first_seen: "first seen",
          reopened: "reopened",
          manual: "n/a",
        },
      },
      signatureScheme: { kind: "none", reason: "poll-only connector" },
      poll: () => ({ events: [], nextCursorToken: null, hasMore: false }),
    });

    const result = runIntakeConformanceChecks(plugin);
    expect(result.passed).toBe(true);
    expect(result.issues).toEqual([]);
  });

  it("reports missing ingestion handlers and blank key derivation docs", () => {
    const plugin = defineIntakePlugin({
      manifest: {
        name: " ",
        version: "",
        kind: "intake",
        capabilities: [],
        secretNames: [""],
        configSchema: {},
      },
      keyDerivation: {
        incidentKeyField: "",
        incidentKeyRule: "",
        occurrenceKeyRule: "",
        triggerRules: {
          first_seen: "",
          reopened: "",
          manual: "",
        },
      },
      signatureScheme: { kind: "none", reason: "none" },
    });

    const result = runIntakeConformanceChecks(plugin);
    expect(result.passed).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining([
        "missing_manifest_name",
        "missing_manifest_version",
        "invalid_secret_name",
        "missing_incident_key_field",
        "missing_incident_key_rule",
        "missing_occurrence_key_rule",
        "missing_trigger_rule_first_seen",
        "missing_trigger_rule_reopened",
        "missing_trigger_rule_manual",
        "missing_ingestion_handler",
      ]),
    );
  });
});

it("isolates malformed declarations and reports capability and signature repairs without echoing values", () => {
  const plugin = makeValidPlugin();
  const malformed = runIntakeConformanceChecks({
    ...plugin,
    manifest: null,
  } as unknown as IntakePluginDefinition);
  expect(malformed.passed).toBe(false);
  const result = runIntakeConformanceChecks({
    ...plugin,
    manifest: { ...plugin.manifest, capabilities: ["intake.poll", "intake.poll"] },
    signatureScheme: {
      kind: "hmac_sha256_header",
      headerName: "bad header",
      secretName: "synthetic-private-value",
      maxAgeSeconds: 60,
    },
  });
  expect(result.issues.map((issue) => issue.code)).toEqual(
    expect.arrayContaining([
      "duplicate_capability",
      "missing_webhook_capability",
      "invalid_signature_header",
      "invalid_timestamp_policy",
      "undeclared_signature_secret",
    ]),
  );
  expect(JSON.stringify(result)).not.toContain("synthetic-private-value");
});

it("snapshots nested config declarations without freezing caller-owned objects", () => {
  const field = { type: "string" };
  const plugin = makeValidPlugin({
    manifest: { ...makeValidPlugin().manifest, configSchema: { properties: { field } } },
  });
  field.type = "boolean";
  expect(plugin.manifest.configSchema).toEqual({ properties: { field: { type: "string" } } });
  expect(Object.isFrozen(plugin.manifest.configSchema.properties)).toBe(true);
});
