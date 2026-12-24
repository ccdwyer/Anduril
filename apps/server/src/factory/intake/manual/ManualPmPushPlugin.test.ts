import { assert, describe, it } from "@effect/vitest";
import { PositiveInt, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import {
  createIntakeWorkflow,
  FactoryAuthoringError,
  WorkflowDefId,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import { formatIntakeIdempotencyKey } from "@t3tools/contracts/factoryIntake";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { runIntakeConformanceChecks } from "@t3tools/factory-intake-sdk";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as Interpreter from "../../interpreter/FactoryWorkflowInterpreter.ts";
import { runInterpreterMigrations } from "../../interpreter/InterpreterMigrations.ts";
import { WorkflowInterpreterPort } from "../../interpreter/WorkflowInterpreterPort.ts";
import { readBoardOperations } from "../core/BoardOperations.testSupport.ts";
import { runOrgPolicyMigrations } from "../../org/policies/OrgPolicyMigrations.ts";
import { runFactorySteeringMigrations } from "../../steering/SteeringMigrations.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import * as ProjectRoleStore from "../../roles/ProjectRoleStore.ts";
import { runRolesMigrations } from "../../roles/RolesMigrations.ts";
import * as Outbox from "../core/IntakeOutboxWorker.ts";
import { runFactoryMigrations } from "../../FactoryMigrations.ts";
import { sha256Hex } from "../../authoring/registry/CanonicalSerializer.ts";
import { runFactoryEvidenceMigrations } from "../../evidence/EvidenceMigrations.ts";
import { makeInProcessWorkflowStarterLayer } from "../IntakeRuntime.ts";
import {
  WorkflowExecutionBridge,
  WorkflowStarterPort,
  makeWorkflowExecutionBridgeLayer,
} from "../../workflows/WorkflowStarterPort.ts";
import {
  makeFakeWorkflowDefinitionStore,
  makeFakeWorkflowInterpreter,
} from "../../authoring/fakes/FakeAuthoringPorts.ts";
import * as ExecutionLedger from "../../execution/ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "../../execution/ExecutionMigrations.ts";
import { runFactoryIdeationMigrations } from "../../ideation/IdeationMigrations.ts";
import { runFactoryPluginMigrations } from "../../plugins/host/PluginMigrations.ts";
import { runWorkflowCompositionMigrations } from "../../workflows/WorkflowCompositionMigrations.ts";

import { IntakeStorePort } from "../core/IntakeStorePort.ts";
import { repositoryChanged } from "../core/RepositorySetup.ts";
import { projectFolder } from "../core/RepositorySetup.testSupport.ts";
import { runIntakeMigrations } from "../core/IntakeMigrations.ts";
import * as IntakeStore from "../core/IntakeStore.ts";
import type { MobileHold } from "./MobileVerifierReadiness.ts";
import * as PayloadRedactor from "../redaction/PayloadRedactor.ts";
import {
  MANUAL_PM_PUSH_OCCURRENCE_KEY,
  MANUAL_PM_PUSH_PLUGIN_NAME,
  MANUAL_PM_PUSH_SOURCE,
  ManualPmPushService,
  layer,
  layerWith,
  manualPmPushPlugin,
  normalizeManualPmPush,
} from "./ManualPmPushPlugin.ts";

const PROJECT_ALPHA = ProjectId.make("project-alpha");

const withWebVerifier = (enabled: boolean) =>
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromUnknown({
      GH_HOST: "fixture.invalid",
      T3CODE_FACTORY_VERIFIERS_ENABLED: "1",
      T3CODE_FACTORY_WEB_VERIFIER: enabled ? "1" : "0",
    }),
  );

const configureWebBuild = Effect.gen(function* () {
  yield* runFactoryPluginMigrations();
  const sql = yield* SqlClient.SqlClient;
  const config = {
    schemaVersion: 1,
    platform: "web",
    presetId: "web",
    buildCommand: "npm run build",
    previewCommand: "node preview.mjs",
    targetUrl: "http://localhost:4173/",
    accountProvider: { mode: "none" },
    login: { mode: "none" },
  };
  yield* sql`INSERT INTO factory_plugins VALUES ('factory.verifier.web','1','verifier','[]','[]','{}',1)`;
  yield* sql`INSERT INTO factory_plugin_project_bindings
    (project_id,plugin_name,enabled,config_json,secret_bindings_json,updated_at_ms,requires_review)
    VALUES (${PROJECT_ALPHA},'factory.verifier.web',1,${JSON.stringify(config)},'{}',1,0)`;
});

const configureRepository = Effect.gen(function* () {
  const { init, config, git } = yield* projectFolder(PROJECT_ALPHA);
  init();
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO factory_plugins VALUES ('factory.workspace.repository','1','harness','[]','[]','{}',1)`;
  yield* sql`INSERT INTO factory_plugin_project_bindings
    (project_id,plugin_name,enabled,config_json,secret_bindings_json,updated_at_ms,requires_review)
    VALUES (${PROJECT_ALPHA},'factory.workspace.repository',1,${JSON.stringify(config)},'{}',1,0)`;
  return { git, config };
});

const criteria = [
  {
    criterionId: "checkout",
    expectedObservations: ["Checkout is visible"],
    platform: "web",
    setup: "Open the candidate",
    stepId: "build",
    steps: ["Open the cart"],
    title: "Checkout",
  },
];

const storeCriteria = Effect.fn("test.storeCriteria")(function* (requestId: FactoryRequestId) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO factory_evidence_criteria
    (criterion_id,request_id,intent_revision,platform,title,expectation_text,text_sha256,scope_step_ids_json,created_at_ms)
    VALUES ('checkout',${requestId},0,'web','Checkout','Checkout is visible',${sha256Hex("Checkout is visible")},'["build"]',1)`;
});

describe("C2-2 ManualPmPushPlugin", () => {
  it("passes @t3tools/factory-intake-sdk static conformance checks", () => {
    const conformance = runIntakeConformanceChecks(manualPmPushPlugin);
    assert.isTrue(
      conformance.passed,
      `Expected manualPmPushPlugin to pass conformance, got: ${JSON.stringify(conformance.issues)}`,
    );
    assert.strictEqual(manualPmPushPlugin.manifest.name, MANUAL_PM_PUSH_PLUGIN_NAME);
    assert.strictEqual(MANUAL_PM_PUSH_SOURCE, "manual");
    assert.strictEqual(MANUAL_PM_PUSH_OCCURRENCE_KEY, "v1");

    const normalized = normalizeManualPmPush(
      {
        projectId: PROJECT_ALPHA,
        title: TrimmedNonEmptyString.make("Fix checkout modal"),
        summary: "Modal overlaps CTA on small screens",
        severity: "medium",
        targetPlatforms: [TrimmedNonEmptyString.make("web"), TrimmedNonEmptyString.make("ios")],
        clientSubmissionId: TrimmedNonEmptyString.make("pm-sub-42"),
      },
      1_700_000_000_000,
    );
    assert.strictEqual(normalized.source, "manual");
    assert.strictEqual(normalized.incidentKey, "pm-sub-42");
    assert.strictEqual(normalized.occurrenceKey, "v1");
    assert.strictEqual(normalized.trigger, "manual");
    assert.isTrue(normalized.summary.includes("[web, ios]"));
  });

  it.effect(
    "redacts PII/tokens, enforces N11 key, persists atomically to SQLite + outbox, and deduplicates retries",
    () => {
      let nowMs = 1_700_000_000_000;
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const storeLayer = IntakeStore.layerWith({ now: () => nowMs }).pipe(Layer.provide(sqlite));
      const manualLayer = layerWith({
        installationId: "inst-manual",
        now: () => nowMs,
      }).pipe(Layer.provide(Layer.mergeAll(storeLayer, PayloadRedactor.layer)));
      const testLayer = Layer.mergeAll(sqlite, storeLayer, PayloadRedactor.layer, manualLayer);

      return Effect.gen(function* () {
        yield* runIntakeMigrations();
        const manual = yield* ManualPmPushService;
        const store = yield* IntakeStorePort;

        const submission = {
          projectId: PROJECT_ALPHA,
          title: TrimmedNonEmptyString.make("Broken checkout for pm@acme.io"),
          summary: "Repro fails with Bearer eyJhbGciOiJIUzI1NiJ9.supersecret.sig from 10.1.2.3",
          severity: "high" as const,
          targetPlatforms: [TrimmedNonEmptyString.make("web")],
          clientSubmissionId: TrimmedNonEmptyString.make("pm-sub-100"),
        };

        for (const unsafe of [
          { clientSubmissionId: "private@example.com" },
          { clientSubmissionId: "draft-\uD800" },
          { clientSubmissionId: "draft\0other" },
          { targetPlatforms: ["web", "private@example.com"] },
          { summary: "private@example.com".repeat(200) },
        ]) {
          const refusal = yield* manual.submit({ ...submission, ...unsafe }).pipe(Effect.flip);
          assert.strictEqual(refusal.reason, "invalid_input");
          assert.notInclude(refusal.message, "private@example.com");
        }
        const first = yield* manual.submit(submission);
        assert.isFalse(first.deduplicated);
        assert.strictEqual(first.workItem.source, "manual");
        assert.strictEqual(first.workItem.incidentKey, "pm-sub-100");
        assert.strictEqual(first.workItem.occurrenceKey, "v1");
        assert.strictEqual(first.workItem.trigger, "manual");
        assert.strictEqual(
          first.workItem.idempotencyKey,
          formatIntakeIdempotencyKey({
            installationId: TrimmedNonEmptyString.make("inst-manual"),
            projectId: PROJECT_ALPHA,
            source: TrimmedNonEmptyString.make("manual"),
            incidentKey: TrimmedNonEmptyString.make("pm-sub-100"),
            occurrenceKey: TrimmedNonEmptyString.make("v1"),
            trigger: "manual",
          }),
        );
        assert.isFalse(first.workItem.redactedSummary.includes("pm@acme.io"));
        assert.isFalse(first.workItem.redactedSummary.includes("supersecret"));
        assert.isFalse(first.workItem.redactedSummary.includes("10.1.2.3"));
        assert.isAbove(first.workItem.externalPayloadRef.redactedFieldCount, 0);

        // Retrying the same clientSubmissionId converges on the exact same FactoryWorkItem + 1 outbox row.
        nowMs += 2_000;
        const retry = yield* manual.submit(submission);
        assert.isTrue(retry.deduplicated);
        assert.strictEqual(retry.workItem.workItemId, first.workItem.workItemId);
        assert.strictEqual(retry.workItem.occurrenceCount, 2);
        const changed = yield* manual
          .submit({ ...submission, summary: "A different intent" })
          .pipe(Effect.flip);
        assert.strictEqual(changed.reason, "invalid_input");

        const outboxRows = yield* store.claimPendingOutbox({ limit: 10 });
        assert.strictEqual(outboxRows.length, 1);
        assert.strictEqual(outboxRows[0]!.workItemId, first.workItem.workItemId);

        for (const [id, summary] of [
          ["emoji", "a" + "🎉".repeat(1_023)],
          ["pasted", "Show\0the checkout button"],
        ] as const) {
          const brief = {
            ...submission,
            title: TrimmedNonEmptyString.make("CTA"),
            summary,
            clientSubmissionId: TrimmedNonEmptyString.make(id),
          };
          const accepted = yield* manual.submit(brief);
          const recovered = yield* manual.submit(brief);
          assert.strictEqual(
            recovered.workItem.redactedSummary,
            accepted.workItem.redactedSummary,
            id,
          );
          if (id === "pasted")
            assert.include(recovered.workItem.redactedSummary, "checkout button");
        }

        // A bug ticket keeps its marker, so its fix must prove itself on the base commit.
        const bug = yield* manual.submit({
          ...submission,
          clientSubmissionId: TrimmedNonEmptyString.make("pm-bug-1"),
          kind: "bug",
        });
        const sql = yield* SqlClient.SqlClient;
        const kinds = yield* sql<{ id: string; kind: string | null }>`
          SELECT work_item_id AS id, ticket_kind AS kind FROM factory_work_items
          WHERE work_item_id IN (${bug.workItem.workItemId}, ${first.workItem.workItemId})`;
        assert.deepStrictEqual(
          new Map(kinds.map((row) => [row.id, row.kind])),
          new Map([
            [bug.workItem.workItemId, "bug"],
            [first.workItem.workItemId, null],
          ]),
        );
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect.each(["ios", "android"] as const)(
    "requires a usable %s verifier before admitting a builder and preserves its accepted receipt",
    (platform) => {
      const services = Layer.mergeAll(
        IntakeStore.layer,
        PayloadRedactor.layer,
        makeWorkflowExecutionBridgeLayer(),
      ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
      return Effect.gen(function* () {
        yield* runFactoryMigrations();
        yield* runFactoryIdeationMigrations();
        yield* runFactoryEvidenceMigrations();
        yield* runFactoryExecutionMigrations();
        yield* runIntakeMigrations();
        yield* configureWebBuild;
        const sql = yield* SqlClient.SqlClient;
        const manual = yield* ManualPmPushService;
        const bridge = yield* WorkflowExecutionBridge;
        const registry = makeFakeWorkflowDefinitionStore();
        const published = registry.seedPublished(createIntakeWorkflow(PROJECT_ALPHA));
        bridge.setDelegate({
          getVersion: registry.service.getVersion,
          resolveEffectiveVersion: () => Effect.succeedSome(published),
          startInterpretedRun: () => Effect.die("unexpected interpreter start"),
          getRunNodePin: () => Effect.die("not used"),
        });
        const requestId = FactoryRequestId.make("mobile");
        const frozen = criteria.map((item) => ({ ...item, platform }));
        const hash = PayloadRedactor.computePayloadDigestSha256(frozen);
        yield* storeCriteria(requestId);
        yield* sql`UPDATE factory_evidence_criteria SET platform=${platform}`;
        yield* sql`INSERT INTO factory_ideation_sessions
          (session_id,project_id,request_id,owner_actor_id,stage,created_at_ms,updated_at_ms,frozen_criteria_json,frozen_criteria_sha256)
          VALUES ('session',${PROJECT_ALPHA},${requestId},'alice','ready_for_build',1,1,${JSON.stringify(frozen)},${hash})`;
        const submission = {
          requestId,
          projectId: PROJECT_ALPHA,
          title: "Checkout",
          summary: "Build",
          severity: "high" as const,
          targetPlatforms: [platform],
          clientSubmissionId: `brief-v1:0:${hash}:approved:session`,
        };
        const actor = { pmActorId: "alice" };
        const submit = manual.submit(submission, actor);
        const refusal = Effect.fn("test.mobileRefusal")(function* (
          reason: MobileHold,
          server = false,
        ) {
          const result = yield* Effect.result(server ? submit.pipe(withWebVerifier(true)) : submit);
          assert.strictEqual(result._tag, "Failure", reason);
          if (result._tag === "Success") return;
          assert.deepInclude(result.failure, {
            reason: server ? "plugin_disabled" : "invalid_input",
            mobileVerifierPlatform: platform,
            mobileVerifierHold: reason,
          });
          assert.include(result.failure.message.toLowerCase(), platform);
          assert.match(result.failure.message, server ? /server administrator/i : /project owner/i);
          assert.isEmpty(yield* sql`SELECT * FROM factory_work_items`);
          assert.isEmpty(yield* sql`SELECT * FROM factory_intake_outbox`);
        });
        yield* refusal("server", true);
        yield* refusal("missing");
        const name = "factory.verifier." + platform;
        yield* sql`INSERT INTO factory_plugins VALUES (${name},'1','verifier','[]','[]','{}',1)`;
        yield* sql`INSERT INTO factory_plugin_project_bindings
          (project_id,plugin_name,enabled,config_json,secret_bindings_json,updated_at_ms,requires_review)
          VALUES (${PROJECT_ALPHA},${name},0,'{}','{}',1,0)`;
        yield* refusal("disabled");
        yield* sql`UPDATE factory_plugin_project_bindings SET enabled=1, requires_review=1 WHERE plugin_name=${name}`;
        yield* refusal("review");
        yield* sql`UPDATE factory_plugin_project_bindings SET requires_review=0 WHERE plugin_name=${name}`;
        yield* refusal("invalid");
        const preset = {
          schemaVersion: 1,
          platform,
          presetId: "phone",
          buildCommand: "build",
          ...(platform === "ios" ? { bundleId: "com.test.app" } : { packageName: "com.test.app" }),
          appLinkSchemes: ["checkout"],
          accountProvider: { mode: "none" },
          login: { mode: "none" },
        };
        yield* sql`UPDATE factory_plugin_project_bindings SET config_json=${JSON.stringify({ ...preset, launchUrl: "wrong://test" })} WHERE plugin_name=${name}`;
        yield* refusal("invalid");
        if (platform === "ios") {
          // The production simulator driver refuses a preset without an explicit simulator.
          yield* sql`UPDATE factory_plugin_project_bindings SET config_json=${JSON.stringify(preset)} WHERE plugin_name=${name}`;
          yield* refusal("invalid");
        }
        const ready =
          platform === "ios" ? { ...preset, simulatorUdid: "SIM-UDID-FIXTURE" } : preset;
        yield* sql`UPDATE factory_plugin_project_bindings SET config_json=${JSON.stringify(ready)} WHERE plugin_name=${name}`;
        const unbound = yield* Effect.result(submit);
        assert.strictEqual(unbound._tag, "Failure", "A mobile builder needs a project repository");
        if (unbound._tag === "Failure")
          assert.strictEqual(unbound.failure.reason, "repository_required");
        assert.isEmpty(yield* sql`SELECT * FROM factory_work_items`);
        assert.isEmpty(yield* sql`SELECT * FROM factory_intake_outbox`);
        const checkout = yield* configureRepository;
        const accepted = yield* submit;
        assert.isFalse(accepted.deduplicated);
        yield* sql`UPDATE factory_plugin_project_bindings SET enabled=0 WHERE plugin_name=${name}`;
        const store = yield* IntakeStorePort;
        assert.isEmpty(yield* store.claimPendingOutbox({ nowMs: 1 }));
        const recovered = yield* submit.pipe(withWebVerifier(true));
        assert.isTrue(recovered.deduplicated);
        assert.strictEqual(recovered.workItem.workItemId, accepted.workItem.workItemId);
        const changed = yield* manual
          .submit({ ...submission, summary: "Different" }, actor)
          .pipe(Effect.flip);
        assert.include(changed.message, "Check the queue");
        assert.lengthOf(yield* sql`SELECT * FROM factory_intake_outbox WHERE attempts=0`, 1);
        yield* sql`UPDATE factory_plugin_project_bindings SET enabled=1 WHERE plugin_name=${name}`;
        yield* sql`UPDATE factory_plugin_project_bindings SET config_json=json_set(config_json,'$.baseBranch','next')
          WHERE plugin_name='factory.workspace.repository'`;
        assert.isEmpty(
          yield* store.claimPendingOutbox({ nowMs: 2 }),
          "A new base must not replace the approved one",
        );
        yield* sql`UPDATE factory_plugin_project_bindings SET config_json=${JSON.stringify(checkout.config)}
          WHERE plugin_name='factory.workspace.repository'`;
        assert.lengthOf(yield* store.claimPendingOutbox({ nowMs: 2 }), 1);
        yield* runWorkflowCompositionMigrations();
        yield* sql`INSERT INTO factory_workflow_starter_runs
          (run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms,error_message)
          SELECT 'mobile-retry',workflow_name,workflow_version,idempotency_key,project_id,'pending',2,${repositoryChanged}
          FROM factory_intake_outbox`;
        yield* sql`UPDATE factory_plugin_project_bindings SET enabled=0 WHERE plugin_name='factory.verifier.web'`;
        assert.isEmpty(
          yield* store.claimPendingOutbox({ nowMs: 65_000 }).pipe(withWebVerifier(true)),
        );
        assert.lengthOf(
          yield* store.claimPendingOutbox({ nowMs: 65_001 }),
          1,
          "A repaired mobile-only build does not need web verification",
        );
        assert.isEmpty(yield* store.claimPendingOutbox({ nowMs: 65_002 }));
      }).pipe(
        Effect.scoped,
        Effect.provide(layer.pipe(Layer.provideMerge(services))),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            GH_HOST: "fixture.invalid",
            T3CODE_FACTORY_VERIFIERS_ENABLED: "1",
            [`T3CODE_FACTORY_${platform.toUpperCase()}_VERIFIER`]: "1",
          }),
        ),
      );
    },
  );

  it.effect(
    "pins live chat submissions to the approved revision and rejects stale queued starts",
    () => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const services = Layer.mergeAll(
        IntakeStore.layer,
        PayloadRedactor.layer,
        makeWorkflowExecutionBridgeLayer(),
        ExecutionLedger.layerWith({ checkBuilds: false }),
      ).pipe(Layer.provideMerge(sqlite));
      const testLayer = Layer.mergeAll(layer, makeInProcessWorkflowStarterLayer()).pipe(
        Layer.provideMerge(services),
      );
      return Effect.gen(function* () {
        yield* runFactoryMigrations();
        yield* runFactoryIdeationMigrations();
        yield* runFactoryEvidenceMigrations();
        yield* runFactoryExecutionMigrations();
        yield* runIntakeMigrations();
        yield* runWorkflowCompositionMigrations();
        const sql = yield* SqlClient.SqlClient;
        const manual = yield* ManualPmPushService;
        const store = yield* IntakeStorePort;
        const starter = yield* WorkflowStarterPort;
        const bridge = yield* WorkflowExecutionBridge;
        const registry = makeFakeWorkflowDefinitionStore();
        const published = registry.seedPublished(createIntakeWorkflow(PROJECT_ALPHA));
        let active = published;
        const findingsOnly = registry.seedPublished({
          ...published.definition,
          workflowId: WorkflowDefId.make("findings-only"),
          nodes: published.definition.nodes.map((node) =>
            node.kind === "step" ? { ...node, role: "refiner", templateId: "refiner" } : node,
          ),
          pinnedTemplates: { refiner: 1 },
        });
        bridge.setDelegate({
          resolveEffectiveVersion: (_, id) =>
            Effect.succeedSome(id === findingsOnly.definition.workflowId ? findingsOnly : active),
          startInterpretedRun: () => Effect.die("stale submission reached the interpreter"),
          getRunNodePin: () => Effect.die("not used"),
        });
        const requestId = FactoryRequestId.make("pm-chat");
        const unbound = {
          projectId: PROJECT_ALPHA,
          title: "Add a banner",
          summary: "Checkout",
          severity: "high" as const,
          targetPlatforms: ["web"],
          clientSubmissionId: "chat-submit",
        };
        const submission = { ...unbound, requestId };
        const actor = { pmActorId: "alice" };
        const missingRoot = yield* manual.submit(unbound).pipe(Effect.flip);
        assert.strictEqual(missingRoot.reason, "invalid_input");
        yield* sql`INSERT INTO factory_ideation_sessions
        (session_id, project_id, request_id, owner_actor_id, stage, created_at_ms, updated_at_ms)
        VALUES ('session', ${PROJECT_ALPHA}, ${requestId}, 'alice', 'discuss', 1, 1)`;
        assert.strictEqual(
          (yield* manual.submit(submission, actor).pipe(Effect.flip)).reason,
          "invalid_input",
        );
        assert.isEmpty(yield* sql`SELECT * FROM factory_work_items`);
        assert.isEmpty(yield* sql`SELECT * FROM factory_intake_outbox`);
        const hash = PayloadRedactor.computePayloadDigestSha256(criteria);
        yield* sql`UPDATE factory_ideation_sessions SET stage='ready_for_build',
        frozen_criteria_json=${JSON.stringify(criteria)}, frozen_criteria_sha256=${hash}`;
        assert.strictEqual(
          (yield* manual.submit(submission, { pmActorId: "bob" }).pipe(Effect.flip)).reason,
          "invalid_input",
        );
        const pinned = {
          ...submission,
          clientSubmissionId: `brief-v1:0:${hash}:approved:ideation:46a230fb-69e4-4d5a-9f76-14993c61a414`,
        };
        const missing = yield* manual.submit(pinned, actor).pipe(Effect.flip);
        assert.strictEqual(missing.reason, "invalid_input");
        assert.isEmpty(yield* sql`SELECT * FROM factory_intake_outbox`);
        yield* storeCriteria(requestId);
        for (const targetPlatforms of [["ios"], ["web", "android"], []]) {
          const mismatch = yield* manual
            .submit({ ...pinned, targetPlatforms }, actor)
            .pipe(Effect.flip);
          assert.strictEqual(mismatch.reason, "invalid_input");
        }
        const missingId = yield* manual
          .submit({ ...submission, clientSubmissionId: `brief-v1:0:${hash}:` }, actor)
          .pipe(Effect.flip);
        assert.strictEqual(missingId.reason, "invalid_input");
        assert.include(missingId.message, "submission ID is missing");
        for (const key of [`brief-v1:1:${hash}:new`, `brief-v1:0:${"a".repeat(64)}:new`]) {
          const refusal = yield* manual
            .submit({ ...submission, clientSubmissionId: key }, actor)
            .pipe(Effect.flip);
          assert.include(refusal.message, "brief changed");
        }
        assert.isEmpty(yield* sql`SELECT * FROM factory_intake_outbox`);
        yield* configureWebBuild;
        const disabled = yield* manual
          .submit(pinned, actor)
          .pipe(withWebVerifier(false), Effect.flip);
        assert.strictEqual(disabled.reason, "plugin_disabled");
        assert.match(disabled.message, /web verifi/i);
        assert.match(disabled.message, /server administrator/i);
        assert.match(disabled.message, /enable|restart/i);
        yield* sql`UPDATE factory_plugin_project_bindings SET enabled=0`;
        const disabledPreset = yield* manual.submit(pinned, actor).pipe(Effect.flip);
        assert.propertyVal(disabledPreset, "webVerifierHold", "disabled");
        assert.match(disabledPreset.message, /project owner.*factory.verifier.web/i);
        assert.isEmpty(yield* sql`SELECT * FROM factory_intake_outbox`);
        assert.isEmpty(yield* sql`SELECT * FROM factory_work_items`);
        yield* sql`UPDATE factory_plugin_project_bindings SET enabled=1`;
        const noRepository = yield* manual.submit(pinned, actor).pipe(Effect.flip);
        assert.match(
          noRepository.message,
          /project owner.*Project setup.*Project folder and branch/i,
        );
        assert.isEmpty(yield* sql`SELECT * FROM factory_intake_outbox`);
        assert.isEmpty(yield* sql`SELECT * FROM factory_work_items`);
        const { git, config } = yield* configureRepository;
        git("remote", "remove", "origin");
        yield* sql`DELETE FROM factory_plugin_project_bindings WHERE plugin_name='factory.workspace.repository'`;
        const defaultsOnly = yield* manual.submit(pinned, actor).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              T3CODE_FACTORY_VERIFIERS_ENABLED: "1",
              T3CODE_FACTORY_WEB_VERIFIER: "1",
              T3CODE_FACTORY_WORKTREE_ROOT: config.worktreeRoot,
              T3CODE_FACTORY_DEFAULT_BASE_BRANCH: config.baseBranch,
            }),
          ),
          Effect.flip,
        );
        assert.strictEqual(defaultsOnly.reason, "repository_required");
        yield* sql`INSERT INTO factory_plugin_project_bindings
          (project_id,plugin_name,enabled,config_json,secret_bindings_json,updated_at_ms,requires_review)
          VALUES (${PROJECT_ALPHA},'factory.workspace.repository',1,${JSON.stringify({ ...config, repo: "" })},'{}',1,0)`;
        const accepted = yield* manual.submit(pinned, actor);
        assert.isFalse(accepted.deduplicated);
        yield* sql`UPDATE factory_plugin_project_bindings SET enabled=0`;
        const recovered = yield* manual.submit(pinned, actor);
        assert.isTrue(recovered.deduplicated);
        assert.strictEqual(recovered.workItem.workItemId, accepted.workItem.workItemId);
        const offline = yield* manual.submit(pinned, actor).pipe(withWebVerifier(false));
        assert.strictEqual(offline.workItem.workItemId, accepted.workItem.workItemId);
        assert.isTrue(offline.deduplicated);
        const conflict = yield* manual
          .submit({ ...pinned, summary: "Different change" }, actor)
          .pipe(Effect.flip);
        assert.include(conflict.message, "Check the queue");
        const fresh = yield* manual.submit(submission, actor).pipe(Effect.flip);
        assert.match(fresh.message, /enable factory.verifier.web/i);
        assert.lengthOf(yield* sql`SELECT * FROM factory_work_items`, 1);
        assert.lengthOf(yield* sql`SELECT * FROM factory_intake_outbox WHERE attempts=0`, 1);
        assert.isEmpty(yield* store.claimPendingOutbox({ limit: 1 }));
        yield* sql`UPDATE factory_plugin_project_bindings SET enabled=1`;
        assert.isEmpty(yield* store.claimPendingOutbox({ limit: 1 }).pipe(withWebVerifier(false)));
        yield* sql`UPDATE factory_plugin_project_bindings SET config_json=json_set(config_json,'$.baseBranch','release')
          WHERE plugin_name='factory.workspace.repository'`;
        assert.isEmpty(yield* store.claimPendingOutbox({ limit: 1 }));
        yield* sql`UPDATE factory_plugin_project_bindings SET config_json=json_set(config_json,'$.baseBranch',${config.baseBranch})
          WHERE plugin_name='factory.workspace.repository'`;
        const workflow = {
          workflowId: published.definition.workflowId,
          version: published.definition.version,
          canonicalSha256: published.canonicalSha256,
        };
        const changedRoute = yield* manual.submit({ ...pinned, workflow }, actor).pipe(Effect.flip);
        assert.include(changedRoute.message, "Check the queue");
        const staleRoute = yield* manual
          .submit({ ...pinned, workflow: { ...workflow, version: workflow.version + 1 } }, actor)
          .pipe(Effect.flip);
        assert.include(staleRoute.message, "Refresh workflows");
        active = registry.seedPublished({
          ...published.definition,
          version: 2,
          name: "Replacement",
        });
        const afterPublish = yield* manual.submit(pinned, actor);
        assert.isTrue(afterPublish.deduplicated);
        assert.strictEqual(afterPublish.workItem.workItemId, accepted.workItem.workItemId);
        const edited = yield* manual
          .submit({ ...pinned, title: "Changed" }, actor)
          .pipe(Effect.flip);
        assert.include(edited.message, "Check the queue");
        active = published;
        const pending = yield* store.claimPendingOutbox({ limit: 5 });
        assert.lengthOf(pending, 1);
        assert.strictEqual(pending[0]!.workflowVersion, published.definition.version);
        assert.deepInclude(pending[0]!.payload, { defaultWorkflowSha: published.canonicalSha256 });
        assert.strictEqual(pending[0]!.attempts, 1);
        assert.isEmpty(yield* store.claimPendingOutbox({ limit: 1 }));
        const [queued] = pending;
        const recover = store.claimPendingOutbox({
          limit: 1,
          nowMs: queued!.claimedAtMs! + 60_001,
        });
        assert.isEmpty(
          yield* recover.pipe(withWebVerifier(false)),
          "A crash before startup must not bypass the current verification requirement",
        );
        assert.deepInclude((yield* recover)[0], { workItemId: queued!.workItemId, attempts: 2 });
        assert.isEmpty(yield* recover);
        yield* sql`INSERT INTO factory_workflow_starter_runs
          (run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms)
          SELECT 'recovery',workflow_name,workflow_version,idempotency_key,project_id,'pending',1
          FROM factory_intake_outbox WHERE outbox_id=${queued!.outboxId}`;
        const recoverStarter = store
          .claimPendingOutbox({ limit: 1, nowMs: queued!.claimedAtMs! + 120_002 })
          .pipe(withWebVerifier(false));
        assert.isEmpty(yield* recoverStarter);
        yield* sql`UPDATE factory_workflow_starter_runs SET status='running' WHERE run_id='recovery'`;
        assert.deepInclude((yield* recoverStarter)[0], {
          workItemId: queued!.workItemId,
          attempts: 3,
        });
        // While a retry releases its claim for missing setup, an older admission can finish.
        yield* sql`UPDATE factory_workflow_starter_runs SET status='pending' WHERE run_id='recovery'`;
        const released = yield* store.markOutboxFailed!({
          outboxId: queued!.outboxId,
          expectedClaimedAtMs: queued!.claimedAtMs! + 120_002,
        }).pipe(withWebVerifier(false));
        assert.strictEqual(released.status, "pending");
        assert.isEmpty(yield* recoverStarter);
        yield* sql`UPDATE factory_workflow_starter_runs SET status='running' WHERE run_id='recovery'`;
        assert.deepStrictEqual(
          (yield* recoverStarter).map((row) => row.workItemId),
          [queued!.workItemId],
          "A late receipt must remain recoverable while setup is disabled",
        );
        assert.isEmpty(yield* recoverStarter);
        yield* sql`DELETE FROM factory_workflow_starter_runs WHERE run_id='recovery'`;
        assert.deepInclude(queued!.payload, {
          specId: "session",
          criteriaHash: hash,
          intentRevision: 0,
        });
        const legacy = yield* manual.submit(submission, actor);
        const legacyRetry = yield* manual.submit(submission, actor);
        assert.isTrue(legacyRetry.deduplicated);
        assert.strictEqual(legacy.workItem.workItemId, legacyRetry.workItem.workItemId);
        // Even reapproving identical text after a correction cannot authorize an older queue entry.
        yield* sql`INSERT INTO factory_requests (request_id, intent_revision, created_at) VALUES (${requestId}, 1, 1)`;
        assert.strictEqual(
          (yield* manual.submit(pinned, actor).pipe(Effect.flip)).reason,
          "invalid_input",
        );
        yield* sql`UPDATE factory_ideation_sessions SET intent_revision=1`;
        yield* sql`UPDATE factory_evidence_criteria SET intent_revision=1`;
        assert.strictEqual(
          (yield* manual.submit(pinned, actor).pipe(Effect.flip)).reason,
          "invalid_input",
        );
        const legacyConflict = yield* manual.submit(submission, actor).pipe(Effect.flip);
        assert.strictEqual(legacyConflict.reason, "invalid_input");
        const failure = yield* starter
          .startWorkflow({
            workflowName: queued!.workflowName,
            projectId: PROJECT_ALPHA,
            idempotencyKey: queued!.idempotencyKey,
            input: queued!.payload,
          })
          .pipe(Effect.flip);
        assert.strictEqual(failure.reason, "invalid_input");
        assert.include(failure.message, "queued specification has changed");
        assert.isEmpty(yield* sql`SELECT * FROM factory_execution_correlations`);
        const next = yield* manual.submit(
          { ...submission, clientSubmissionId: "chat-submit-2" },
          actor,
        );
        assert.isFalse(next.deduplicated);
        const selected = {
          ...submission,
          clientSubmissionId: "findings",
          workflow: {
            workflowId: findingsOnly.definition.workflowId,
            version: findingsOnly.definition.version,
            canonicalSha256: findingsOnly.canonicalSha256,
          },
        };
        yield* sql`UPDATE factory_plugin_project_bindings SET enabled=0 WHERE plugin_name='factory.workspace.repository'`;
        const noWorkspace = yield* manual
          .submit(selected, actor)
          .pipe(
            withWebVerifier(false),
            Effect.match({ onFailure: (error) => error.reason, onSuccess: () => "accepted" }),
          );
        assert.strictEqual(
          noWorkspace,
          "repository_required",
          "The refiner still needs a checkout",
        );
        assert.isEmpty(yield* sql`SELECT * FROM factory_work_items WHERE incident_key='findings'`);
        yield* sql`UPDATE factory_plugin_project_bindings SET enabled=1 WHERE plugin_name='factory.workspace.repository'`;
        const findings = yield* manual.submit(selected, actor).pipe(withWebVerifier(false));
        assert.isFalse(findings.deduplicated);
        // A PM chat ships only through its review step's release gate, so a workflow without
        // one is refused when it is chosen, not after the build at delivery.
        const shippable = bridge.getDelegate()!;
        for (const [label, gate, reason] of [
          ["another gate id", { gateId: "ship" }, 'it has no "release" gate on a "review" step'],
          [
            "a pm-only release gate",
            { requiredRole: "pm" as const },
            "its release gate needs only the pm role",
          ],
        ] as const) {
          const unshippable = registry.seedPublished({
            ...published.definition,
            workflowId: WorkflowDefId.make(`unshippable-${label.replaceAll(" ", "-")}`),
            nodes: published.definition.nodes.map((node) =>
              node.kind === "approval_gate"
                ? { ...node, approvalGate: { ...node.approvalGate, ...gate } }
                : node,
            ),
          });
          bridge.setDelegate({
            ...shippable,
            resolveEffectiveVersion: (projectId, id) =>
              id === unshippable.definition.workflowId
                ? Effect.succeedSome(unshippable)
                : shippable.resolveEffectiveVersion(projectId, id),
          });
          const chosen = yield* manual
            .submit(
              {
                ...submission,
                clientSubmissionId: `unshippable-${label}`,
                workflow: {
                  workflowId: unshippable.definition.workflowId,
                  version: unshippable.definition.version,
                  canonicalSha256: unshippable.canonicalSha256,
                },
              },
              actor,
            )
            .pipe(Effect.flip);
          assert.strictEqual(chosen.reason, "invalid_input", label);
          assert.include(chosen.message, "cannot ship from a PM chat because " + reason);
          active = registry.seedPublished({
            ...unshippable.definition,
            workflowId: published.definition.workflowId,
            version: published.definition.version + 1,
          });
          const byDefault = yield* manual
            .submit({ ...submission, clientSubmissionId: `unshippable-default-${label}` }, actor)
            .pipe(Effect.flip);
          assert.include(byDefault.message, "The default workflow");
          assert.include(byDefault.message, "cannot ship from a PM chat because " + reason);
          // A row queued on this version before selection refused it, or reopened later, is
          // refused again when it starts.
          const [current] = yield* sql<{ payload_json: string; workflow_name: string }>`
            SELECT payload_json, workflow_name FROM factory_intake_outbox
            WHERE work_item_id=${next.workItem.workItemId}`;
          const requeued = yield* starter
            .startWorkflow({
              workflowName: current!.workflow_name,
              projectId: PROJECT_ALPHA,
              idempotencyKey: `requeued-${label}`,
              input: {
                ...(JSON.parse(current!.payload_json) as Record<string, unknown>),
                defaultWorkflowSha: active.canonicalSha256,
                defaultWorkflowVersion: active.definition.version,
              },
            })
            .pipe(Effect.flip);
          assert.strictEqual(requeued.reason, "invalid_input", `${label}: ${requeued.message}`);
          assert.include(requeued.message, "cannot ship from a PM chat because " + reason);
          active = published;
          bridge.setDelegate(shippable);
          assert.isEmpty(
            yield* sql`SELECT * FROM factory_work_items WHERE incident_key LIKE 'unshippable%'`,
          );
        }
        // A workflow that builds nothing opens no PR, so it needs no release gate.
        const noBuild = registry.seedPublished({
          ...findingsOnly.definition,
          workflowId: WorkflowDefId.make("findings-without-release"),
          nodes: findingsOnly.definition.nodes.map((node) =>
            node.kind === "approval_gate"
              ? { ...node, approvalGate: { ...node.approvalGate, gateId: "ship" } }
              : node,
          ),
        });
        const withRelease = bridge.getDelegate()!;
        bridge.setDelegate({
          ...withRelease,
          resolveEffectiveVersion: (projectId, id) =>
            id === noBuild.definition.workflowId
              ? Effect.succeedSome(noBuild)
              : withRelease.resolveEffectiveVersion(projectId, id),
        });
        const findingsChat = yield* manual
          .submit(
            {
              ...submission,
              clientSubmissionId: "findings-without-release",
              workflow: {
                workflowId: noBuild.definition.workflowId,
                version: noBuild.definition.version,
                canonicalSha256: noBuild.canonicalSha256,
              },
            },
            actor,
          )
          .pipe(withWebVerifier(false));
        assert.isFalse(findingsChat.deduplicated);
        const [findingsRow] = yield* sql<{ payload_json: string; workflow_name: string }>`
          SELECT payload_json, workflow_name FROM factory_intake_outbox
          WHERE work_item_id=${findingsChat.workItem.workItemId}`;
        const findingsStart = yield* starter
          .startWorkflow({
            workflowName: findingsRow!.workflow_name,
            projectId: PROJECT_ALPHA,
            idempotencyKey: "findings-without-release",
            input: JSON.parse(findingsRow!.payload_json) as NonNullable<typeof queued>["payload"],
          })
          .pipe(Effect.flip);
        assert.notInclude(findingsStart.message, "cannot ship from a PM chat");
        // Keep the queue below as it was.
        yield* sql`UPDATE factory_intake_outbox SET status='failed'
          WHERE work_item_id=${findingsChat.workItem.workItemId}`;
        bridge.setDelegate(withRelease);
        bridge.setDelegate({
          ...bridge.getDelegate()!,
          resolveEffectiveVersion: () => Effect.succeedNone,
        });
        const afterRemoval = yield* manual.submit(selected, actor);
        assert.isTrue(afterRemoval.deduplicated);
        assert.strictEqual(afterRemoval.workItem.workItemId, findings.workItem.workItemId);
        const noDefault = yield* manual
          .submit({ ...submission, clientSubmissionId: "missing-default" }, actor)
          .pipe(Effect.flip);
        assert.propertyVal(noDefault, "requiredWorkflowId", published.definition.workflowId);
        const unpublished = yield* manual
          .submit({ ...selected, clientSubmissionId: "new-findings" }, actor)
          .pipe(Effect.flip);
        assert.include(unpublished.message, "Refresh workflows");
        assert.notProperty(unpublished, "requiredWorkflowId");
        yield* sql`UPDATE factory_intake_outbox SET created_at_ms=10 WHERE work_item_id=${findings.workItem.workItemId}`;
        yield* sql`UPDATE factory_plugin_project_bindings SET enabled=0 WHERE plugin_name='factory.workspace.repository'`;
        assert.isEmpty(
          yield* store.claimPendingOutbox({ limit: 1 }).pipe(withWebVerifier(false)),
          "A refiner cannot start after its approved checkout is removed",
        );
        yield* sql`INSERT INTO factory_workflow_starter_runs
          (run_id,workflow_name,version,idempotency_key,project_id,status,started_at_ms,error_message)
          SELECT 'review-retry',workflow_name,workflow_version,idempotency_key,project_id,'pending',2,${repositoryChanged}
          FROM factory_intake_outbox WHERE work_item_id=${findings.workItem.workItemId}`;
        yield* sql`UPDATE factory_plugin_project_bindings SET enabled=1 WHERE plugin_name='factory.workspace.repository'`;
        const unblocked = yield* store
          .claimPendingOutbox({ limit: 1 })
          .pipe(withWebVerifier(false));
        assert.deepStrictEqual(
          unblocked.map((row) => row.workItemId),
          [findings.workItem.workItemId],
          "Restoring a refiner checkout must not require a web verifier",
        );
        yield* store.markOutboxFailed!({
          outboxId: unblocked[0]!.outboxId,
          terminal: true,
        });
        const stopped = yield* manual.submit(selected, actor);
        assert.isTrue(stopped.deduplicated);
        assert.strictEqual(stopped.workItem.workItemId, findings.workItem.workItemId);
        assert.deepStrictEqual(
          yield* sql`SELECT status,attempts FROM factory_intake_outbox WHERE work_item_id=${findings.workItem.workItemId}`,
          [{ status: "failed", attempts: 1 }],
        );
        const changed = yield* manual
          .submit({ ...selected, title: "Changed" }, actor)
          .pipe(Effect.flip);
        assert.include(changed.message, "Check the queue");
      }).pipe(Effect.scoped, Effect.provide(testLayer), withWebVerifier(true));
    },
  );

  it.effect.each([
    "publication",
    "repository during startup",
    "repository restored before restart",
    "verifier restored before restart",
    "verifier restored before acknowledgement",
    "base removal during startup",
    "push change during startup",
    "verifier during startup",
    "legacy verifier during startup",
    "legacy nested verifier during startup",
    "nested verifier at submission",
    "missing nested version after build",
    "legacy checkout during startup",
    "role",
    "root",
    "platform",
    "targets",
    "question",
    "execution spec",
    "execution digest",
    "execution missing digest",
    "continued step",
    "execution actor",
    "execution chat",
    "origin",
  ] as const)(
    "checks %s changes before dispatching a queued default build, including on replay",
    (change) => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const services = Layer.mergeAll(
        IntakeStore.layer,
        PayloadRedactor.layer,
        makeWorkflowExecutionBridgeLayer(),
        ExecutionLedger.layerWith({ checkBuilds: false }),
        ProjectRoleStore.layer,
      ).pipe(Layer.provideMerge(sqlite));
      const env = Outbox.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(layer, makeInProcessWorkflowStarterLayer()).pipe(
            Layer.provideMerge(services),
          ),
        ),
      );
      return Effect.gen(function* () {
        yield* runFactoryMigrations();
        yield* runFactoryIdeationMigrations();
        yield* runFactoryEvidenceMigrations();
        yield* runFactoryExecutionMigrations();
        yield* runIntakeMigrations();
        yield* runWorkflowCompositionMigrations();
        yield* runRolesMigrations();
        const sql = yield* SqlClient.SqlClient;
        const manual = yield* ManualPmPushService;
        const roles = yield* ProjectRolePort;
        const outbox = yield* Outbox.IntakeOutboxWorker;
        const bridge = yield* WorkflowExecutionBridge;
        const registry = makeFakeWorkflowDefinitionStore();
        let definition = createIntakeWorkflow(PROJECT_ALPHA);
        if (change.includes("nested")) {
          const workflowId = WorkflowDefId.make("checkout-child");
          const child = { ...definition, workflowId };
          registry.seedPublished(child);
          registry.seedPublished({
            ...child,
            version: 2,
            nodes: child.nodes.map((node) =>
              node.kind === "step" ? { ...node, role: "refiner", templateId: "refiner" } : node,
            ),
            pinnedTemplates: { refiner: 1 },
          });
          const missing = change === "missing nested version after build";
          const target = { workflowName: workflowId, version: PositiveInt.make(missing ? 3 : 1) };
          const handoff = change.startsWith("legacy")
            ? ({
                kind: "call",
                callTarget: target,
                timeoutMs: PositiveInt.make(1000),
                slotHandoff: "none",
              } as const)
            : ({
                kind: "send_task",
                taskTarget: target,
                taskBudget: { maxTurns: PositiveInt.make(3) },
                cancellationPolicy: "cancel_with_parent",
              } as const);
          const deliver = WorkflowNodeId.make("deliver");
          definition = missing
            ? {
                ...definition,
                nodes: [...definition.nodes, { nodeId: deliver, label: "Deliver", ...handoff }],
                edges: [
                  ...definition.edges,
                  {
                    edgeId: "review-deliver",
                    fromNodeId: WorkflowNodeId.make("review"),
                    toNodeId: deliver,
                  },
                ],
              }
            : {
                ...definition,
                nodes: definition.nodes.map((node) =>
                  node.kind === "step"
                    ? { nodeId: node.nodeId, label: node.label, ...handoff }
                    : node,
                ),
                pinnedTemplates: {},
              };
        }
        const original = registry.seedPublished(definition);
        let published = original;
        bridge.setDelegate({
          getVersion: registry.service.getVersion,
          resolveEffectiveVersion: () => Effect.succeedSome(published),
          startInterpretedRun: () => Effect.die("invalidated queue entry reached the interpreter"),
          getRunNodePin: () => Effect.die("not used"),
        });
        const actorId = SteeringAuthorId.make("alice");
        const requestId = FactoryRequestId.make("checkout");
        const role = { projectId: PROJECT_ALPHA, actorId, role: "pm" as const, submitWork: true };
        yield* roles.setRole(role);
        yield* roles.bindRequestProject(requestId, PROJECT_ALPHA);
        yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT,project_id TEXT,payload_json TEXT,deleted_at TEXT)`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES (${requestId},${PROJECT_ALPHA},${JSON.stringify({ lineage: { rootThreadId: requestId } })},NULL)`;
        yield* storeCriteria(requestId);
        yield* sql`INSERT INTO factory_ideation_sessions
          (session_id,project_id,request_id,owner_actor_id,stage,created_at_ms,updated_at_ms,frozen_criteria_json,frozen_criteria_sha256)
          VALUES ('session',${PROJECT_ALPHA},${requestId},${actorId},'ready_for_build',1,1,${JSON.stringify(criteria)},${PayloadRedactor.computePayloadDigestSha256(criteria)})`;
        const submission = {
          requestId,
          projectId: PROJECT_ALPHA,
          title: "Checkout",
          summary: "Build",
          severity: "high" as const,
          targetPlatforms: ["web"],
          clientSubmissionId: "first",
        };
        yield* configureWebBuild;
        const checkout = yield* configureRepository;
        if (change === "missing nested version after build") {
          const result = yield* manual.submit(submission, { pmActorId: actorId }).pipe(Effect.flip);
          assert.strictEqual(result.requiredWorkflowId, "checkout-child");
          assert.strictEqual(result.requiredWorkflowVersion, 3);
          assert.include(result.message, "checkout-child · v3");
          assert.isEmpty(yield* sql`SELECT * FROM factory_work_items`);
          assert.isEmpty(yield* sql`SELECT * FROM factory_intake_outbox`);
          return;
        }
        if (change === "nested verifier at submission") {
          const result = yield* manual
            .submit(submission, { pmActorId: actorId })
            .pipe(
              withWebVerifier(false),
              Effect.match({ onFailure: (error) => error.reason, onSuccess: () => "accepted" }),
            );
          assert.strictEqual(result, "plugin_disabled");
          assert.isEmpty(yield* sql`SELECT * FROM factory_intake_outbox`);
          return;
        }
        const queued = yield* manual.submit(submission, { pmActorId: actorId });
        if (change === "continued step") {
          yield* runInterpreterMigrations();
          yield* runFactorySteeringMigrations();
          yield* runOrgPolicyMigrations();
          const versions: number[] = [];
          const hooks = Layer.succeed(Interpreter.FactoryInterpreterHooks, {
            stepHandler: ({ definition }) => {
              versions.push(definition.version);
              return Effect.fail(
                new FactoryAuthoringError({
                  reason: "invalid_input",
                  message: "Template unavailable",
                }),
              );
            },
          });
          const interpreter = yield* WorkflowInterpreterPort.pipe(
            Effect.provide(
              Interpreter.layer.pipe(Layer.provide(Layer.mergeAll(registry.layer, hooks))),
            ),
          );
          bridge.setDelegate({
            getVersion: registry.service.getVersion,
            resolveEffectiveVersion: () => Effect.succeedSome(published),
            startInterpretedRun: interpreter.startInterpretedRun,
            getRunNodePin: interpreter.getRunNodePin,
          });
          yield* outbox.drainOnce({ nowMs: 1000 });
          published = registry.seedPublished({ ...definition, version: 2 });
          yield* sql`UPDATE factory_intake_outbox SET attempts=4`;
          yield* outbox.drainOnce({ nowMs: 100000 });
          assert.deepEqual(versions, [1, 1]);
          assert.deepEqual(yield* sql`SELECT status FROM factory_workflow_starter_runs`, [
            { status: "pending" },
          ]);
          const [op] = yield* readBoardOperations(
            sql,
            PROJECT_ALPHA,
            [queued.workItem],
            undefined,
            [[PROJECT_ALPHA, "owner"]],
          );
          assert.deepInclude(op, {
            intake: "failed",
            restartable: "start",
            stoppedStartAction: "retry",
          });
          return;
        }
        const checkoutChanged =
          change === "base removal during startup" ||
          change === "push change during startup" ||
          change === "legacy checkout during startup";
        const restoredEarly = change.includes("restored before");
        const setupChanged = change.endsWith("during startup") || restoredEarly;
        if (setupChanged) {
          yield* sql`UPDATE factory_intake_outbox SET attempts=4`;
          if (change.startsWith("legacy"))
            yield* sql`UPDATE factory_intake_outbox SET payload_json=json_remove(payload_json,'$.requiresWebVerifier','$.repositoryDigest')`;
          checkout.git("branch", "release");
          bridge.setDelegate({
            ...bridge.getDelegate()!,
            resolveEffectiveVersion: () =>
              (checkoutChanged
                ? Effect.sync(() => {
                    if (change === "base removal during startup")
                      checkout.git("branch", "-m", "moved");
                    else
                      checkout.git(
                        "remote",
                        "set-url",
                        "--push",
                        "origin",
                        "git@fixture.invalid:team/other.git",
                      );
                  })
                : change.startsWith("repository ")
                  ? sql`UPDATE factory_plugin_project_bindings SET config_json=json_set(config_json,'$.baseBranch','release')
                WHERE project_id=${PROJECT_ALPHA} AND plugin_name='factory.workspace.repository'`
                  : sql`UPDATE factory_plugin_project_bindings SET enabled=0 WHERE project_id=${PROJECT_ALPHA} AND plugin_name='factory.verifier.web'`
              ).pipe(Effect.orDie, Effect.andThen(Effect.succeedSome(published))),
          });
        }
        if (change.startsWith("execution")) {
          const ledger = yield* ExecutionLedger.ExecutionLedgerStore;
          yield* ledger.createCorrelation({
            requestId,
            projectId: PROJECT_ALPHA,
            specId: change === "execution spec" ? "previous" : "session",
            pmActorId: change === "execution actor" ? "other-person" : actorId,
            pmThreadId: change === "execution chat" ? "other-chat" : requestId,
            criteriaHash:
              change === "execution digest"
                ? "d".repeat(64)
                : change === "execution missing digest"
                  ? null
                  : PayloadRedactor.computePayloadDigestSha256(criteria),
          });
        }
        if (change === "origin")
          yield* sql`UPDATE factory_intake_outbox SET payload_json=json_object(
            'source','manual','trigger','manual','projectId',${PROJECT_ALPHA},'incidentKey','first',
            'occurrenceKey','v1','redactedSummary','Build','targetPlatforms',json_array('web'))`;
        if (change === "publication")
          published = registry.seedPublished({
            ...original.definition,
            version: 2,
            name: "Different workflow",
          });
        if (change === "role") yield* roles.revokeRole(role);
        if (change === "root")
          yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at='deleted'`;
        if (change === "platform") yield* sql`UPDATE factory_evidence_criteria SET platform='ios'`;
        if (change === "targets")
          yield* sql`UPDATE factory_intake_outbox SET payload_json=json_set(payload_json,'$.targetPlatforms',json_array('ios'))`;
        if (change === "question")
          yield* sql`INSERT INTO factory_ideation_questions
          (session_id,question_id,stage,text,audience,created_at_ms,updated_at_ms)
          VALUES ('session','new','draft','Which page?','product',1,1)`;
        const blocked = yield* outbox.drainOnce({ nowMs: 1000 });
        assert.strictEqual(blocked.failedCount, 1);
        assert.strictEqual(blocked.dispatchedCount, 0);
        assert.match(
          blocked.failures[0]!.message,
          change === "origin"
            ? /originating project chat/
            : change === "publication"
              ? /workflow/
              : change.startsWith("repository ") || checkoutChanged
                ? /repository/
                : change.endsWith("verifier during startup") ||
                    change.startsWith("verifier restored")
                  ? /verifi/
                  : change === "platform" ||
                      change === "question" ||
                      change === "targets" ||
                      change.startsWith("execution")
                    ? /specification/
                    : /access/,
        );
        if (change.startsWith("execution")) {
          const retry = yield* manual.submit(submission, { pmActorId: actorId }).pipe(Effect.flip);
          assert.strictEqual(retry.reason, "invalid_input");
          yield* sql`UPDATE factory_execution_correlations SET pm_thread_id=${requestId}, pm_actor_id=${actorId},
            spec_id='session', criteria_hash=${PayloadRedactor.computePayloadDigestSha256(criteria)}
            WHERE request_id=${requestId}`;
          assert.isTrue((yield* manual.submit(submission, { pmActorId: actorId })).deduplicated);
          yield* sql`DELETE FROM factory_execution_correlations WHERE request_id=${requestId} AND outer_run_id IS NULL`;
        }
        assert.isEmpty(yield* sql`SELECT * FROM factory_execution_correlations`);
        if (change === "publication") {
          const receipt = yield* manual.submit(submission, { pmActorId: actorId });
          assert.isTrue(receipt.deduplicated);
          assert.strictEqual(receipt.workItem.workItemId, queued.workItem.workItemId);
          assert.deepStrictEqual(yield* sql`SELECT status,attempts FROM factory_intake_outbox`, [
            { status: "failed", attempts: 1 },
          ]);
          assert.strictEqual((yield* outbox.drainOnce({ nowMs: 2000 })).claimedCount, 0);
          const conflict = yield* manual
            .submit({ ...submission, summary: "Edited" }, { pmActorId: actorId })
            .pipe(Effect.flip);
          assert.strictEqual(conflict.reason, "invalid_input");
        }
        published = original;
        if (setupChanged) {
          assert.deepStrictEqual(yield* sql`SELECT status, attempts FROM factory_intake_outbox`, [
            { status: checkoutChanged ? "claimed" : "pending", attempts: 4 },
          ]);
          if (checkoutChanged) {
            const holds = yield* IntakeStore.readBuildHolds(sql, {
              visibleIds: [queued.workItem.workItemId],
            });
            assert.deepStrictEqual([...holds.values()], ["repository"]);
            assert.strictEqual((yield* outbox.drainOnce({ nowMs: 2000 })).claimedCount, 0);
          }
          // Restart after the starter saved the refusal but before the final claim was released.
          yield* sql`UPDATE factory_intake_outbox SET status='claimed', attempts=5, claimed_at_ms=1000`;
          if (checkoutChanged) {
            if (change === "base removal during startup")
              checkout.git("branch", "-m", checkout.config.baseBranch);
            else checkout.git("config", "--unset", "remote.origin.pushurl");
          } else if (!restoredEarly) {
            assert.strictEqual((yield* outbox.drainOnce({ nowMs: 100000 })).claimedCount, 0);
          }
          yield* sql`UPDATE factory_plugin_project_bindings SET enabled=1 WHERE project_id=${PROJECT_ALPHA} AND plugin_name='factory.verifier.web'`;
          yield* sql`UPDATE factory_plugin_project_bindings SET config_json=json_set(config_json,'$.baseBranch',${checkout.config.baseBranch})
            WHERE project_id=${PROJECT_ALPHA} AND plugin_name='factory.workspace.repository'`;
          if (change === "verifier restored before acknowledgement") {
            const store = yield* IntakeStorePort;
            const retry = yield* store.markOutboxFailed!({
              outboxId: blocked.failures[0]!.outboxId,
              expectedClaimedAtMs: 1000,
              terminal: false,
              nowMs: 1001,
            });
            assert.strictEqual(retry.attempts, 4);
          }
          const interpreter = makeFakeWorkflowInterpreter({ definitionStore: registry.service });
          bridge.setDelegate({
            getVersion: registry.service.getVersion,
            resolveEffectiveVersion: () => Effect.succeedSome(original),
            startInterpretedRun: interpreter.service.startInterpretedRun,
            getRunNodePin: interpreter.service.getRunNodePin,
          });
          assert.strictEqual((yield* outbox.drainOnce({ nowMs: 110000 })).dispatchedCount, 1);
          assert.strictEqual((yield* outbox.drainOnce({ nowMs: 200000 })).claimedCount, 0);
          assert.lengthOf(yield* sql`SELECT * FROM factory_execution_correlations`, 1);
          return;
        }
        yield* sql`UPDATE factory_evidence_criteria SET platform='web'`;
        yield* sql`DELETE FROM factory_ideation_questions`;
        yield* roles.setRole(role);
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at=NULL`;
        // Simulate death after recording rejection but before acknowledging the outbox.
        // New workers must not revive the rejected run even after permissions return.
        yield* sql`UPDATE factory_intake_outbox SET status='claimed', claimed_at_ms=1000`;
        const restarted = yield* Outbox.IntakeOutboxWorker.pipe(
          Effect.provide(Outbox.layer.pipe(Layer.provide(makeInProcessWorkflowStarterLayer()))),
        );
        const replay = yield* restarted.drainOnce({ nowMs: 100000 });
        assert.strictEqual(replay.failedCount, 1);
        assert.strictEqual(replay.dispatchedCount, 0);
        assert.isEmpty(yield* sql`SELECT * FROM factory_execution_correlations`);
        assert.strictEqual((yield* outbox.drainOnce({ nowMs: 200000 })).claimedCount, 0);
        assert.deepStrictEqual(
          (yield* sql<{ status: string }>`SELECT status FROM factory_intake_outbox`).map(
            (row) => row.status,
          ),
          ["failed"],
        );
      }).pipe(Effect.scoped, Effect.provide(env), withWebVerifier(true));
    },
  );

  it.effect("supports default layer cleanly", () => {
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const storeLayer = IntakeStore.layer.pipe(Layer.provide(sqlite));
    const manualLayer = layer.pipe(
      Layer.provide(Layer.mergeAll(storeLayer, PayloadRedactor.layer)),
    );
    const testLayer = Layer.mergeAll(sqlite, storeLayer, PayloadRedactor.layer, manualLayer);

    return Effect.gen(function* () {
      yield* runIntakeMigrations();
      const manual = yield* ManualPmPushService;
      const result = yield* manual.submit({
        projectId: PROJECT_ALPHA,
        title: TrimmedNonEmptyString.make("Add export CSV button"),
        summary: "PM request",
        severity: "low",
        targetPlatforms: [],
        clientSubmissionId: TrimmedNonEmptyString.make("pm-default-1"),
      });
      assert.isFalse(result.deduplicated);
      assert.strictEqual(result.workItem.source, "manual");
    }).pipe(Effect.provide(testLayer));
  });
});
