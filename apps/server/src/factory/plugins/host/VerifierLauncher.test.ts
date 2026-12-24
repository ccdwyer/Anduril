// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 digests in tests.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";

import { assert, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { CriterionId, type CriterionSpec } from "@t3tools/contracts/factoryEvidence";
import type {
  PluginManifest,
  VerifierCriterionObservation,
  VerifierRunInput,
} from "@t3tools/contracts/factoryPlugins";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../../../config.ts";
import { ArtifactStorePort } from "../../evidence/artifacts/ArtifactStorePort.ts";
import { PluginHostPort } from "./PluginHostPort.ts";
import { VerdictPort } from "../../evidence/verdicts/VerdictPort.ts";
import * as ArtifactStore from "../../evidence/artifacts/ArtifactStore.ts";
import { runFactoryEvidenceMigrations } from "../../evidence/EvidenceMigrations.ts";
import * as VerdictStore from "../../evidence/verdicts/VerdictStore.ts";
import * as SteeringIdentity from "../../steering/SteeringIdentity.ts";
import { runFactorySteeringMigrations } from "../../steering/SteeringMigrations.ts";
import * as SteeringTemplateUses from "../../steering/templates/SteeringTemplateUses.ts";
import { MINIMAL_PNG_BYTES } from "../verifiers/web/WebBrowserDriver.ts";
import { runFactoryPluginMigrations } from "./PluginMigrations.ts";
import * as PluginRegistry from "./PluginRegistry.ts";
import * as VerifierLauncher from "./VerifierLauncher.ts";

const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const REQUEST_ID = FactoryRequestId.make("req:launcher");
const STEP_A = FactoryStepId.make("step:a");
const ATTEMPT_1 = FactoryAttemptId.make("att:1");
const PROJECT_ID = ProjectId.make("proj:launcher");
const OWNER = SteeringAuthorId.make("environment-owner");
const REV_0 = FactoryIntentRevision.make(0);

const webManifest: PluginManifest = {
  name: TrimmedNonEmptyString.make("factory.verifier.web"),
  version: TrimmedNonEmptyString.make("1.0.0"),
  kind: "verifier",
  capabilities: [
    TrimmedNonEmptyString.make("browser.chromium"),
    TrimmedNonEmptyString.make("evidence.write"),
  ],
  secretNames: [],
  configSchema: {},
};

const criterion: CriterionSpec = {
  criterionId: CriterionId.make("crit:home"),
  requestId: REQUEST_ID,
  intentRevision: REV_0,
  platform: "web",
  title: TrimmedNonEmptyString.make("Home renders"),
  expectationText: TrimmedNonEmptyString.make("Home page renders greeting"),
  textSha256: sha256(new TextEncoder().encode("Home page renders greeting")),
  scopeStepIds: [STEP_A],
  createdAtMs: 1_700_000_000_000,
};

const makeRunInput = (runId: FactoryRunId) =>
  ({
    requestId: REQUEST_ID,
    runId,
    stepId: STEP_A,
    attemptId: ATTEMPT_1,
    projectId: PROJECT_ID,
    intentRevision: REV_0,
    headRevision: TrimmedNonEmptyString.make("abcdef123456"),
    buildId: TrimmedNonEmptyString.make("build-1"),
    repoPath: TrimmedNonEmptyString.make("/tmp/sanitized-fixture"),
    viewers: [OWNER],
    criteria: [criterion],
    preset: {
      schemaVersion: 1,
      presetId: TrimmedNonEmptyString.make("react-web-vite"),
      platform: "web",
      buildCommand: TrimmedNonEmptyString.make("npm run build"),
      previewCommand: TrimmedNonEmptyString.make("npx vite preview"),
      targetUrl: TrimmedNonEmptyString.make("http://127.0.0.1:4173"),
      accountProvider: { mode: "none" },
      login: { mode: "none" },
    },
  }) satisfies VerifierRunInput;

const testLayer = VerifierLauncher.layer.pipe(
  Layer.provideMerge(PluginRegistry.layer),
  Layer.provideMerge(VerdictStore.layer),
  Layer.provideMerge(ArtifactStore.layer),
  Layer.provideMerge(SteeringTemplateUses.layer),
  Layer.provideMerge(SteeringIdentity.layer),
  Layer.provideMerge(Layer.effectDiscard(runFactoryPluginMigrations())),
  Layer.provideMerge(Layer.effectDiscard(runFactoryEvidenceMigrations())),
  Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-verifier-launcher-" })),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  Layer.provideMerge(NodeServices.layer),
);

it.effect(
  "strips publication credentials, records verifier@1 template use, wires artifact & verdict stores, and blocks when disabled",
  () =>
    Effect.gen(function* () {
      const plugins = yield* PluginHostPort;
      const verdicts = yield* VerdictPort;
      const templateUses = yield* SteeringTemplateUses.SteeringTemplateUses;
      const launcher = yield* VerifierLauncher.VerifierLauncher;

      const run1 = FactoryRunId.make("run:enabled");
      yield* plugins.registerPlugin(webManifest);
      yield* plugins.bindProject({
        projectId: PROJECT_ID,
        pluginName: webManifest.name,
        enabled: true,
        config: makeRunInput(run1).preset,
      });
      yield* verdicts.freezeCriteria({
        requestId: REQUEST_ID,
        intentRevision: REV_0,
        criteria: [criterion],
      });

      let leaseCurrent = true;
      let capturedEnv: Readonly<Record<string, string>> = {};
      const sql = yield* SqlClient.SqlClient;
      const launch = (
        runId: FactoryRunId,
        verdict: "pass" | "fail",
        proofState:
          | "ready"
          | "missing"
          | "truncated"
          | "corrupt"
          | "duplicate header"
          | "unknown critical chunk"
          | "ancillary chunk"
          | "no pixels"
          | "unreadable pixels"
          | "interlaced"
          | "short interlaced"
          | "indexed"
          | "missing palette"
          | "late palette"
          | "invalid encoding" = "ready",
        requested: CriterionSpec = criterion,
        observation: Partial<VerifierCriterionObservation> = {},
      ) =>
        launcher.launch({
          runInput: { ...makeRunInput(runId), criteria: [requested] },
          verifyAuthority: Effect.suspend(() =>
            leaseCurrent
              ? Effect.void
              : Effect.fail(
                  new VerifierLauncher.VerifierLauncherError({
                    reason: "stale_fence",
                    message: "Lease expired.",
                  }),
                ),
          ),
          baseEnv: {
            PATH: "/usr/bin",
            NODE_ENV: "test",
            EXPO_TOKEN: "secret-expo",
            GH_TOKEN: "secret-gh",
            GITHUB_TOKEN: "secret-github",
            NPM_TOKEN: "secret-npm",
            ASANA_TOKEN: "secret-asana",
            CUSTOM_PUBLISH_API_KEY: "secret-publish",
          },
          runner: {
            manifest: webManifest,
            run: (input, ctx) =>
              Effect.gen(function* () {
                capturedEnv = ctx.env;
                let bytes =
                  proofState === "truncated"
                    ? MINIMAL_PNG_BYTES.slice(0, -12)
                    : proofState === "no pixels"
                      ? new Uint8Array([
                          ...MINIMAL_PNG_BYTES.slice(0, 33),
                          ...MINIMAL_PNG_BYTES.slice(-12),
                        ])
                      : MINIMAL_PNG_BYTES.slice();
                if (proofState === "corrupt") bytes[41] = 0;
                if (
                  ["duplicate header", "unknown critical chunk", "ancillary chunk"].includes(
                    proofState,
                  )
                ) {
                  const chunk = bytes.slice(8, 33);
                  if (proofState !== "duplicate header") {
                    const type = proofState === "ancillary chunk" ? "teST" : "TEST";
                    chunk.set(new TextEncoder().encode(type), 4);
                    new DataView(chunk.buffer).setUint32(21, NodeZlib.crc32(chunk.subarray(4, 21)));
                  }
                  bytes = new Uint8Array([...bytes.slice(0, 33), ...chunk, ...bytes.slice(33)]);
                }
                if (proofState === "interlaced" || proofState === "short interlaced") {
                  bytes[28] = 1;
                  if (proofState === "short interlaced") bytes[23] = 10;
                  new DataView(bytes.buffer).setUint32(29, NodeZlib.crc32(bytes.subarray(12, 29)));
                }
                if (["indexed", "missing palette", "late palette"].includes(proofState)) {
                  // The same four zero bytes encode four 8-bit indices into a one-color palette.
                  bytes[19] = 4;
                  bytes[25] = 3;
                  new DataView(bytes.buffer).setUint32(29, NodeZlib.crc32(bytes.subarray(12, 29)));
                  if (proofState !== "missing palette") {
                    const palette = new Uint8Array(15);
                    palette.set([0, 0, 0, 3, 80, 76, 84, 69]);
                    new DataView(palette.buffer).setUint32(
                      11,
                      NodeZlib.crc32(palette.subarray(4, 11)),
                    );
                    const offset = proofState === "indexed" ? 33 : bytes.length - 12;
                    bytes = new Uint8Array([
                      ...bytes.slice(0, offset),
                      ...palette,
                      ...bytes.slice(offset),
                    ]);
                  }
                }
                if (proofState === "unreadable pixels") {
                  bytes[43] = 0xff;
                  new DataView(bytes.buffer).setUint32(52, NodeZlib.crc32(bytes.subarray(37, 52)));
                }
                if (proofState === "invalid encoding") {
                  // RGBA cannot be encoded with a one-bit sample, even with a valid checksum.
                  bytes[24] = 1;
                  new DataView(bytes.buffer).setUint32(29, NodeZlib.crc32(bytes.subarray(12, 29)));
                }
                const proof = {
                  requestId: input.requestId,
                  runId: input.runId,
                  stepId: input.stepId,
                  kind: "screenshot" as const,
                  mimeType: "image/png",
                  binding: {
                    buildId: input.buildId,
                    headRevision: input.headRevision,
                    attemptId: input.attemptId,
                    criterionId: criterion.criterionId,
                    toolCallId: TrimmedNonEmptyString.make("tool:browser-shot"),
                    contentSha256: sha256(bytes),
                    intentRevision: input.intentRevision,
                    viewers: input.viewers,
                  },
                  bytes,
                };
                for (const invalid of [
                  { ...proof, projectId: ProjectId.make("other") },
                  { ...proof, stepId: FactoryStepId.make("other") },
                  {
                    ...proof,
                    binding: { ...proof.binding, buildId: TrimmedNonEmptyString.make("other") },
                  },
                  {
                    ...proof,
                    binding: {
                      ...proof.binding,
                      viewers: [SteeringAuthorId.make("other")] as const,
                    },
                  },
                ]) {
                  const denied = yield* Effect.result(ctx.artifacts.record(invalid));
                  assert.strictEqual(
                    denied._tag === "Failure" && denied.failure.reason,
                    "not_permitted",
                  );
                }
                const art = yield* ctx.artifacts.record(proof);
                if (proofState === "missing") {
                  yield* sql`UPDATE factory_evidence_artifacts SET rel_path=${"0".repeat(64)}
                  WHERE artifact_id=${art.artifactId}`.pipe(Effect.orDie);
                }
                return {
                  pluginName: webManifest.name,
                  pluginVersion: webManifest.version,
                  platform: "web",
                  headRevision: input.headRevision,
                  buildId: input.buildId,
                  templateRef: TrimmedNonEmptyString.make(ctx.templateRef),
                  observations: [
                    {
                      criterionId: criterion.criterionId,
                      expected: criterion.expectationText,
                      observed: "Greeting rendered on home page",
                      verdict,
                      executed: true,
                      blockedCause: null,
                      artifactIds: [art.artifactId],
                      ...observation,
                    },
                  ],
                  recordedAtMs: 1_700_000_001_000,
                };
              }),
          },
        });

      const list = verdicts.listCriteria;
      vi.spyOn(verdicts, "listCriteria").mockImplementationOnce((request, revision) =>
        list(request, revision).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              leaseCurrent = false;
            }),
          ),
        ),
      );
      const expiredAtSetup = FactoryRunId.make("run:expired-during-criteria");
      const refused = yield* Effect.result(launch(expiredAtSetup, "pass"));
      leaseCurrent = true;
      assert.isEmpty(capturedEnv, "A stale worker must not start the verifier");
      assert.strictEqual(refused._tag === "Failure" && refused.failure.reason, "stale_fence");
      assert.isEmpty(
        (yield* verdicts.evaluateRun({ requestId: REQUEST_ID, runId: expiredAtSetup })).verdicts,
      );

      const launched = yield* launch(run1, "pass");
      assert.isFalse(launched.disabled);
      assert.strictEqual(launched.templateRef, "verifier@1");

      // Publication credentials were stripped from isolated verifier env.
      assert.isTrue(VerifierLauncher.isPublicationCredentialEnvKey("EXPO_TOKEN"));
      assert.isFalse(VerifierLauncher.isPublicationCredentialEnvKey("NODE_ENV"));
      assert.deepStrictEqual(
        VerifierLauncher.stripPublicationCredentials({ PATH: "/bin", EXPO_TOKEN: "secret" }),
        { PATH: "/bin" },
      );
      assert.strictEqual(capturedEnv["PATH"], "/usr/bin");
      assert.strictEqual(capturedEnv["NODE_ENV"], "test");
      assert.isUndefined(capturedEnv["EXPO_TOKEN"]);
      assert.isUndefined(capturedEnv["GH_TOKEN"]);
      assert.isUndefined(capturedEnv["GITHUB_TOKEN"]);
      assert.isUndefined(capturedEnv["NPM_TOKEN"]);
      assert.isUndefined(capturedEnv["ASANA_TOKEN"]);
      assert.isUndefined(capturedEnv["CUSTOM_PUBLISH_API_KEY"]);

      // verifier@1 template use recorded in SteeringTemplateUses.
      const used = yield* templateUses.usedBy(run1);
      assert.strictEqual(used.length, 1);
      assert.strictEqual(used[0]?.templateId, "verifier");
      assert.strictEqual(used[0]?.version, 1);

      // Run is accepted through VerdictPort!
      const report1 = yield* verdicts.evaluateRun({
        requestId: REQUEST_ID,
        runId: run1,
        intentRevision: REV_0,
      });
      assert.isTrue(report1.acceptance.accepted);
      for (const changed of [
        { expectationText: TrimmedNonEmptyString.make('Page displays "Home"') },
        { platform: "ios" as const },
      ]) {
        const runId = FactoryRunId.make(`run:changed-${Object.keys(changed)[0]}`);
        const result = yield* Effect.result(
          launch(runId, "pass", "ready", { ...criterion, ...changed }),
        );
        const checked = yield* verdicts.evaluateRun({ requestId: REQUEST_ID, runId });
        assert.isFalse(checked.acceptance.accepted);
        assert.strictEqual(result._tag, "Failure");
        assert.strictEqual(checked.accounting.blocked, 1);
      }
      for (const changed of [
        { expected: 'Page displays "Home"' },
        { blockedCause: "driver_unavailable" as const },
        { observed: "  " },
      ]) {
        const runId = FactoryRunId.make(`run:observation-${Object.keys(changed)[0]}`);
        const result = yield* Effect.result(launch(runId, "pass", "ready", criterion, changed));
        const checked = yield* verdicts.evaluateRun({ requestId: REQUEST_ID, runId });
        assert.isFalse(checked.acceptance.accepted, Object.keys(changed)[0]);
        assert.strictEqual(result._tag, "Failure");
        assert.strictEqual(checked.accounting.blocked, 1);
      }
      const failed = yield* launch(FactoryRunId.make("run:checked"), "fail");
      assert.strictEqual(failed.submittedVerdicts[0]?.verdict, "fail");
      const interlaced = yield* launch(FactoryRunId.make("run:adam7"), "pass", "interlaced");
      assert.strictEqual(interlaced.submittedVerdicts[0]?.verdict, "pass");
      const indexed = yield* launch(FactoryRunId.make("run:indexed"), "pass", "indexed");
      assert.strictEqual(indexed.submittedVerdicts[0]?.verdict, "pass");
      const extra = yield* launch(FactoryRunId.make("run:ancillary"), "pass", "ancillary chunk");
      assert.strictEqual(extra.submittedVerdicts[0]?.verdict, "pass");
      for (const [verdict, state] of [
        ["fail", "missing"],
        ["pass", "missing"],
        ["pass", "truncated"],
        ["pass", "no pixels"],
        ["pass", "corrupt"],
        ["pass", "duplicate header"],
        ["pass", "unknown critical chunk"],
        ["pass", "invalid encoding"],
        ["pass", "unreadable pixels"],
        ["pass", "short interlaced"],
        ["pass", "missing palette"],
        ["pass", "late palette"],
      ] as const) {
        const runId = FactoryRunId.make(`run:${state}-${verdict}`);
        const result = yield* launch(runId, verdict, state);
        assert.strictEqual(result.submittedVerdicts[0]?.verdict, "blocked", state);
        assert.strictEqual(result.submittedVerdicts[0]?.blockedCause, "missing_artifact");
        const report = yield* verdicts.evaluateRun({ requestId: REQUEST_ID, runId });
        assert.isFalse(report.acceptance.accepted);
        assert.strictEqual(report.accounting.failed, 0);
        assert.strictEqual(report.accounting.blocked, 1);
      }

      const artifacts = yield* ArtifactStorePort;
      const readBytes = artifacts.readBytes;
      const read = vi.spyOn(artifacts, "readBytes");
      read.mockImplementationOnce((id, viewer) =>
        readBytes(id, viewer).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              leaseCurrent = false;
            }),
          ),
        ),
      );
      const expired = FactoryRunId.make("run:expired-during-read");
      const stale = yield* Effect.result(launch(expired, "pass"));
      leaseCurrent = true;
      assert.strictEqual(stale._tag === "Failure" && stale.failure.reason, "stale_fence");
      assert.isEmpty(
        (yield* verdicts.evaluateRun({ requestId: REQUEST_ID, runId: expired })).verdicts,
      );
      read.mockImplementationOnce((id, viewer) =>
        readBytes(id, viewer).pipe(
          Effect.tap(() =>
            plugins.setEnabled(PROJECT_ID, webManifest.name, false).pipe(Effect.orDie),
          ),
        ),
      );
      const interrupted = yield* Effect.result(launch(run1, "pass"));
      const interruptedReport = yield* verdicts.evaluateRun({
        requestId: REQUEST_ID,
        runId: run1,
      });
      assert.isFalse(interruptedReport.acceptance.accepted);
      assert.strictEqual(interruptedReport.accounting.blocked, 1);
      assert.strictEqual(interrupted._tag, "Failure");

      // Disable plugin -> launcher skips runner and submits blocked (plugin_disabled).
      const run2 = FactoryRunId.make("run:disabled");
      let runnerCalledWhenDisabled = false;
      const disabledLaunch = yield* launcher.launch({
        runInput: makeRunInput(run2),
        runner: {
          manifest: webManifest,
          run: () =>
            Effect.sync(() => {
              runnerCalledWhenDisabled = true;
              throw new Error("Should not execute when disabled");
            }),
        },
      });
      assert.isTrue(disabledLaunch.disabled);
      assert.isFalse(runnerCalledWhenDisabled);
      assert.strictEqual(disabledLaunch.submittedVerdicts[0]?.verdict, "blocked");
      assert.strictEqual(disabledLaunch.submittedVerdicts[0]?.blockedCause, "plugin_disabled");

      const report2 = yield* verdicts.evaluateRun({
        requestId: REQUEST_ID,
        runId: run2,
        intentRevision: REV_0,
      });
      assert.isFalse(report2.acceptance.accepted);
      assert.strictEqual(report2.accounting.blocked, 1);

      const prior = yield* plugins.setEnabled(PROJECT_ID, webManifest.name, true);
      const queuedInput = makeRunInput(FactoryRunId.make("run:queued-preset"));
      yield* plugins.bindProject({
        projectId: PROJECT_ID,
        pluginName: webManifest.name,
        enabled: true,
        config: { ...queuedInput.preset, targetUrl: "http://127.0.0.1:4173/revised" },
      });
      const staleRunner = vi.fn(() => Effect.succeed(launched.output!));
      const obsolete = yield* Effect.result(
        launcher.launch({
          runInput: queuedInput,
          expectedBindingUpdatedAtMs: prior.updatedAtMs,
          runner: { manifest: webManifest, run: staleRunner },
        }),
      );
      assert.strictEqual(staleRunner.mock.calls.length, 0);
      assert.strictEqual(obsolete._tag, "Failure");

      // S1-11: Allowlist strips non-allowlisted secrets (AWS_ACCESS_KEY_ID, SSH_AUTH_SOCK, NODE_AUTH_TOKEN, etc.)
      // and scoped facade blocks cross-request writes and privileged operations (freezeCriteria/invalidate/delete).
      const envAllow = VerifierLauncher.stripPublicationCredentials({
        PATH: "/usr/bin",
        HOME: "/home/runner",
        TMPDIR: "/tmp",
        NODE_ENV: "test",
        NODE_AUTH_TOKEN: "secret",
        CLOUDFLARE_API_TOKEN: "secret",
        AWS_ACCESS_KEY_ID: "AKIA1234",
        SSH_AUTH_SOCK: "/tmp/ssh.sock",
      });
      assert.deepStrictEqual(envAllow, {
        PATH: "/usr/bin",
        HOME: "/home/runner",
        TMPDIR: "/tmp",
        NODE_ENV: "test",
      });

      for (const run of [
        () => {
          throw new Error("synthetic-private-value");
        },
        () => Effect.die("synthetic-private-value"),
        () =>
          Effect.succeed({
            ...launched.output!,
            pluginVersion: TrimmedNonEmptyString.make("other"),
          }),
        () => Effect.succeed(launched.output!),
      ]) {
        const failure = yield* Effect.flip(
          launcher.launch({
            runInput: makeRunInput(FactoryRunId.make("run:broken")),
            runner: { manifest: webManifest, run },
          }),
        );
        assert.strictEqual(failure.reason, "runner_failed");
        assert.notInclude(failure.message, "synthetic-private-value");
      }
      let invoked = false;
      const mismatched = yield* Effect.flip(
        launcher.launch({
          runInput: makeRunInput(FactoryRunId.make("run:stale")),
          runner: {
            manifest: { ...webManifest, capabilities: [] },
            run: () => {
              invoked = true;
              return Effect.succeed(launched.output!);
            },
          },
        }),
      );
      assert.isFalse(invoked);
      assert.match(mismatched.message, /Registration changed/);
      const revoked = yield* Effect.flip(
        launcher.launch({
          runInput: makeRunInput(FactoryRunId.make("run:revoked")),
          runner: {
            manifest: webManifest,
            run: () =>
              plugins
                .setEnabled(PROJECT_ID, webManifest.name, false)
                .pipe(Effect.orDie, Effect.as({ ...launched.output!, observations: [] })),
          },
        }),
      );
      assert.match(revoked.message, /connection changed/);
      yield* plugins.setEnabled(PROJECT_ID, webManifest.name, true);
      const run3 = FactoryRunId.make("run:isolation");
      let crossRequestArtDenied = false;
      let freezeDenied = false;
      let invalidateDenied = false;
      yield* launcher.launch({
        runInput: makeRunInput(run3),
        runner: {
          manifest: webManifest,
          run: (input, ctx) =>
            Effect.gen(function* () {
              const bytes = new TextEncoder().encode("cross-req");
              const crossRes = yield* Effect.result(
                ctx.artifacts.record({
                  requestId: FactoryRequestId.make("req:other"),
                  runId: input.runId,
                  stepId: input.stepId,
                  kind: "screenshot",
                  mimeType: "image/png",
                  binding: {
                    buildId: input.buildId,
                    headRevision: input.headRevision,
                    attemptId: input.attemptId,
                    criterionId: criterion.criterionId,
                    toolCallId: TrimmedNonEmptyString.make("tool:cross"),
                    contentSha256: sha256(bytes),
                    intentRevision: input.intentRevision,
                    viewers: input.viewers,
                  },
                  bytes,
                }),
              );
              crossRequestArtDenied =
                crossRes._tag === "Failure" && crossRes.failure.reason === "not_permitted";

              const freezeRes = yield* Effect.result(
                ctx.verdicts.freezeCriteria({
                  requestId: input.requestId,
                  intentRevision: input.intentRevision,
                  criteria: [],
                }),
              );
              freezeDenied =
                freezeRes._tag === "Failure" && freezeRes.failure.reason === "owner_required";

              const invRes = yield* Effect.result(
                ctx.verdicts.invalidateForSteps({
                  requestId: input.requestId,
                  stepIds: [STEP_A],
                  commandId: TrimmedNonEmptyString.make("cmd:rogue") as never,
                }),
              );
              invalidateDenied =
                invRes._tag === "Failure" && invRes.failure.reason === "owner_required";

              return {
                pluginName: webManifest.name,
                pluginVersion: webManifest.version,
                platform: "web",
                headRevision: input.headRevision,
                buildId: input.buildId,
                templateRef: TrimmedNonEmptyString.make(ctx.templateRef),
                observations: [],
                recordedAtMs: 1_700_000_002_000,
              };
            }),
        },
      });
      assert.isTrue(crossRequestArtDenied);
      assert.isTrue(freezeDenied);
      assert.isTrue(invalidateDenied);

      // S1-06: On runner_failed after a previous pass, launcher writes blocked verdicts so run is no longer accepted!
      const failedRelaunch = yield* Effect.flip(
        launcher.launch({
          runInput: {
            ...makeRunInput(run1),
            attemptId: FactoryAttemptId.make("att:2-fail"),
          },
          runner: {
            manifest: webManifest,
            run: () =>
              Effect.fail(
                new VerifierLauncher.VerifierLauncherError({
                  reason: "runner_failed",
                  message: "Simulated runner crash",
                }),
              ),
          },
        }),
      );
      assert.strictEqual(failedRelaunch.reason, "runner_failed");
      const reportAfterCrash = yield* verdicts.evaluateRun({
        requestId: REQUEST_ID,
        runId: run1,
        intentRevision: REV_0,
      });
      assert.isFalse(reportAfterCrash.acceptance.accepted);
      assert.strictEqual(reportAfterCrash.accounting.blocked, 1);
    }).pipe(Effect.provide(testLayer)),
);

it.effect("only the launcher decides whether recorded viewers came from project roles", () =>
  Effect.gen(function* () {
    const plugins = yield* PluginHostPort;
    const verdicts = yield* VerdictPort;
    const launcher = yield* VerifierLauncher.VerifierLauncher;
    const sql = yield* SqlClient.SqlClient;
    yield* plugins.registerPlugin(webManifest);
    yield* plugins.bindProject({
      projectId: PROJECT_ID,
      pluginName: webManifest.name,
      enabled: true,
      config: makeRunInput(FactoryRunId.make("run:roles")).preset,
    });
    yield* verdicts.freezeCriteria({
      requestId: REQUEST_ID,
      intentRevision: REV_0,
      criteria: [criterion],
    });
    const recordWith = (runId: FactoryRunId, viewersFromProjectRoles?: true) =>
      launcher.launch({
        runInput: makeRunInput(runId),
        ...(viewersFromProjectRoles ? { viewersFromProjectRoles } : {}),
        runner: {
          manifest: webManifest,
          run: (input, ctx) =>
            Effect.gen(function* () {
              const bytes = new TextEncoder().encode(`proof ${runId}`);
              yield* ctx.artifacts.record({
                requestId: input.requestId,
                runId: input.runId,
                stepId: input.stepId,
                kind: "console_log",
                mimeType: "text/plain",
                binding: {
                  buildId: input.buildId,
                  headRevision: input.headRevision,
                  attemptId: input.attemptId,
                  criterionId: criterion.criterionId,
                  toolCallId: TrimmedNonEmptyString.make(`tool:${runId}`),
                  contentSha256: sha256(bytes),
                  intentRevision: input.intentRevision,
                  viewers: input.viewers,
                },
                bytes,
                viewersFromProjectRoles: true,
              });
              return {
                pluginName: webManifest.name,
                pluginVersion: webManifest.version,
                platform: "web",
                headRevision: input.headRevision,
                buildId: input.buildId,
                templateRef: TrimmedNonEmptyString.make(ctx.templateRef),
                observations: [],
                recordedAtMs: 1_700_000_003_000,
              };
            }),
        },
      });
    yield* recordWith(FactoryRunId.make("run:plugin-claims-roles"));
    yield* recordWith(FactoryRunId.make("run:host-marks-roles"), true);
    const rows = yield* sql<{ run_id: string; restricted_viewers_json: string | null }>`
      SELECT run_id, restricted_viewers_json FROM factory_evidence_artifacts ORDER BY run_id
    `;
    assert.deepStrictEqual(rows, [
      { run_id: "run:host-marks-roles", restricted_viewers_json: null },
      { run_id: "run:plugin-claims-roles", restricted_viewers_json: JSON.stringify([OWNER]) },
    ]);
  }).pipe(Effect.provide(testLayer)),
);
