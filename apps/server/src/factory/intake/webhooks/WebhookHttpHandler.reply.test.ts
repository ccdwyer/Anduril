// oxlint-disable-next-line effecttsgo/node-builtin-import -- HMAC-SHA256 signing of local test deliveries.
import * as NodeCrypto from "node:crypto";

import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { defineIntakePlugin } from "@t3tools/factory-intake-sdk";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { makeFakePluginHost } from "../../verification/fakes/FakeVerificationPorts.ts";
import { PluginHostPort } from "../../plugins/host/PluginHostPort.ts";
import { runIntakeMigrations } from "../core/IntakeMigrations.ts";
import * as IntakePluginRegistry from "../core/IntakePluginRegistry.ts";
import * as IntakeStore from "../core/IntakeStore.ts";
import * as PayloadRedactor from "../redaction/PayloadRedactor.ts";
import * as SignatureVerifier from "./SignatureVerifier.ts";
import {
  VerifiedDeliveryObservers,
  type VerifiedDelivery,
  type VerifiedDeliveryObserver,
} from "./VerifiedDeliveryObservers.ts";
import { WebhookHttpHandler, layerWith } from "./WebhookHttpHandler.ts";

const PROJECT = ProjectId.make("project-reply");
const PLUGIN = "factory.intake.reply_probe";
const SIGNING_KEY = ["reply", "probe", "key"].join("-");
const NOW = 1_765_530_000_000;

// A plugin that parses to no events, like a source adapter whose observer does the recording.
const plugin = defineIntakePlugin({
  manifest: {
    name: PLUGIN,
    version: "1.0.0",
    kind: "intake",
    capabilities: ["intake.webhook"],
    secretNames: ["REPLY_PROBE_KEY"],
    configSchema: {},
  },
  keyDerivation: {
    incidentKeyField: "none",
    incidentKeyRule: "No incidents: an observer records the delivery.",
    occurrenceKeyRule: "None.",
    triggerRules: { first_seen: "None.", reopened: "None.", manual: "None." },
  },
  signatureScheme: {
    kind: "hmac_sha256_header",
    headerName: "x-probe-signature",
    secretName: "REPLY_PROBE_KEY",
    prefix: "sha256=",
    encoding: "hex",
  },
  parseWebhook: () => [],
});

const sign = (body: string, key = SIGNING_KEY) => ({
  rawBody: new TextEncoder().encode(body),
  signature: `sha256=${NodeCrypto.createHmac("sha256", key).update(body).digest("hex")}`,
});

const setup = (observers: ReadonlyArray<VerifiedDeliveryObserver>) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const host = Layer.succeed(
    PluginHostPort,
    PluginHostPort.of(makeFakePluginHost({ now: () => NOW })),
  );
  const store = IntakeStore.layerWith({ now: () => NOW }).pipe(Layer.provide(sqlite));
  const registry = IntakePluginRegistry.layerWith({ initialAdapters: [plugin] }).pipe(
    Layer.provide(host),
  );
  const handler = layerWith({
    resolveSecrets: () => Effect.succeed({ REPLY_PROBE_KEY: SIGNING_KEY }),
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        store,
        registry,
        host,
        PayloadRedactor.layer,
        SignatureVerifier.layer,
        Layer.succeed(VerifiedDeliveryObservers, VerifiedDeliveryObservers.of({ observers })),
      ),
    ),
  );
  return Layer.mergeAll(sqlite, host, handler);
};

const bind = Effect.gen(function* () {
  yield* runIntakeMigrations();
  const host = yield* PluginHostPort;
  yield* host.bindProject({
    projectId: PROJECT,
    pluginName: PLUGIN,
    enabled: true,
    config: { allowedChannels: ["C0STORE"] },
    secretBindings: { REPLY_PROBE_KEY: "FACTORY_INTAKE_PROJECT_REPLY_PROBE_KEY" },
  });
});

const post = (rawBody: Uint8Array, signature: string) =>
  Effect.flatMap(WebhookHttpHandler, (handler) =>
    handler.handleWebhook({
      pluginName: PLUGIN,
      projectId: PROJECT,
      headers: { "x-probe-signature": signature },
      rawBody,
      receivedAtMs: NOW,
    }),
  );

const challenge = (value: string): VerifiedDeliveryObserver => ({
  name: `challenge-${value}`,
  observe: () => Effect.succeed({ reply: { status: 200, body: { challenge: value } } }),
});

describe("WebhookHttpHandler observer config and replies", () => {
  it.effect("observers receive the binding config, never the signing secret", () => {
    const seen: Array<VerifiedDelivery> = [];
    return Effect.gen(function* () {
      yield* bind;
      const { rawBody, signature } = sign(`{"n":1}`);
      assert.strictEqual((yield* post(rawBody, signature)).status, 202);
      assert.deepStrictEqual(seen[0]?.config, { allowedChannels: ["C0STORE"] });
    }).pipe(
      Effect.provide(
        setup([{ name: "spy", observe: (d) => Effect.sync(() => void seen.push(d)) }]),
      ),
    );
  });

  it.effect("a verified, stored delivery is answered with the first observer reply", () =>
    Effect.gen(function* () {
      yield* bind;
      const { rawBody, signature } = sign(`{"type":"url_verification","challenge":"abc"}`);
      assert.deepStrictEqual(yield* post(rawBody, signature), {
        _tag: "Json",
        status: 200,
        body: { challenge: "abc" },
      });
    }).pipe(Effect.provide(setup([challenge("abc"), challenge("second")]))),
  );

  it.effect("an unverified request can never obtain a reply, and nothing is observed", () => {
    let observed = 0;
    return Effect.gen(function* () {
      yield* bind;
      const { rawBody } = sign(`{"challenge":"abc"}`);
      const forged = sign(`{"challenge":"abc"}`, "not-the-key").signature;
      for (const signature of [forged, "", "sha256=", "abc"]) {
        const result = yield* post(rawBody, signature);
        assert.strictEqual(result._tag, "Error");
        assert.notInclude(result._tag === "Error" ? result.message : "json body", "challenge");
      }
      assert.strictEqual(observed, 0);
    }).pipe(
      Effect.provide(
        setup([
          {
            name: "counting-challenge",
            observe: () =>
              Effect.sync(() => {
                observed += 1;
                return { reply: { status: 200, body: { challenge: "abc" } } } as const;
              }),
          },
        ]),
      ),
    );
  });

  it.effect("no reply is sent when the delivery could not be stored", () =>
    Effect.gen(function* () {
      yield* bind;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TEMP TRIGGER fault BEFORE INSERT ON factory_intake_webhook_receipts
        BEGIN SELECT RAISE(ABORT, 'disk full'); END`;
      const { rawBody, signature } = sign(`{"challenge":"abc"}`);
      const result = yield* post(rawBody, signature);
      assert.deepStrictEqual(
        result._tag === "Error" ? [result.status, result.code] : [result.status, "json"],
        [503, "store_error"],
      );
    }).pipe(Effect.provide(setup([challenge("abc")]))),
  );

  it.effect("a reply that is not a 200 with string values is ignored", () =>
    Effect.gen(function* () {
      yield* bind;
      const { rawBody, signature } = sign(`{"n":2}`);
      const result = yield* post(rawBody, signature);
      assert.strictEqual(result.status, 202);
      assert.deepInclude(result._tag === "Json" ? result.body : {}, { accepted: true });
    }).pipe(
      Effect.provide(
        setup([
          {
            name: "bad-reply",
            // Observers are code, but the entrance still checks what it sends.
            observe: () =>
              Effect.succeed(
                JSON.parse(`{"reply":{"status":302,"body":{"location":1}}}`) as {
                  readonly reply: { readonly status: 200; readonly body: Record<string, string> };
                },
              ),
          },
        ]),
      ),
    ),
  );
});
