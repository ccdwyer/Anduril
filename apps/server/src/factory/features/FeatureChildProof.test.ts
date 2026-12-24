import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryIntentRevision } from "@t3tools/contracts/factory";
import { createIntakeWorkflow } from "@t3tools/contracts/factoryAuthoring";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { VerdictPort } from "../evidence/verdicts/VerdictPort.ts";
import type {
  CandidateManifestRecord,
  ExecutionCorrelationRecord,
  ExecutionLedgerStore,
} from "../execution/ExecutionLedgerStore.ts";
import { ExecutionLedgerError } from "../execution/ExecutionLedgerStore.ts";
import * as ExecutionLedger from "../execution/ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import { makeInProcessWorkflowStarterLayer } from "../intake/IntakeRuntime.ts";
import {
  makeWorkflowExecutionBridgeLayer,
  WorkflowExecutionBridge,
} from "../workflows/WorkflowStarterPort.ts";
import {
  makeFakeWorkflowDefinitionStore,
  makeFakeWorkflowInterpreter,
} from "../authoring/fakes/FakeAuthoringPorts.ts";
import { BudgetEnforcementPort } from "../org/budgets/BudgetEnforcementPort.ts";
import { FactoryCoordinator as FactoryCoordinatorTag } from "../FactoryCoordinator.ts";
import { VerdictPort as VerdictPortTag } from "../evidence/verdicts/VerdictPort.ts";
import { runInterpreterMigrations } from "../interpreter/InterpreterMigrations.ts";
import { runWorkflowCompositionMigrations } from "../workflows/WorkflowCompositionMigrations.ts";
import { runFactoryFeatureMigrations } from "./FeatureMigrations.ts";
import type { FactoryCoordinator } from "../FactoryCoordinator.ts";
import { FeatureChildProofLive, proofOfChild } from "./FeatureChildProof.ts";
import {
  approvalGateLayer,
  FeatureApprovalGate,
  FeatureChildProofPort,
  FeatureScheduler,
  layer as featureSchedulerLayer,
} from "./FeatureScheduler.ts";

/** A stand-in that serves only the methods a test names and dies loudly on any other. */
const only = <T extends object>(methods: Partial<T>): T =>
  new Proxy(methods, {
    get: (target, key) => {
      if (key in target) return target[key as keyof typeof target];
      throw new Error(`Unexpected call to ${String(key)}`);
    },
  }) as T;

interface World {
  correlation: Partial<ExecutionCorrelationRecord> | null;
  candidate: Partial<CandidateManifestRecord> | null;
  job: { intentRevision: number | null; status: string; detail: string | null } | undefined;
  currentRevision: number;
  accepted: boolean;
  excepted: number;
  ledgerFails: boolean;
}

const child = { projectId: "proj-1", requestId: "freq-a", runId: "frun-a" };

const world = (patch: Partial<World> = {}): World => ({
  correlation: {
    correlationId: "corr-a",
    projectId: "proj-1",
    requestId: "freq-a",
    outerRunId: "frun-a",
    interpretedRunId: "interp-a",
    intentRevision: 1,
    status: "running",
  },
  candidate: {
    candidateId: "cand-2",
    correlationId: "corr-a",
    projectId: "proj-1",
    requestId: "freq-a",
    runId: "interp-a",
    headSha: "a".repeat(40),
    buildId: "build-2",
    status: "committed",
  },
  job: { intentRevision: 1, status: "verified", detail: null },
  currentRevision: 1,
  accepted: true,
  excepted: 0,
  ledgerFails: false,
  ...patch,
});

const proofIn = (w: World, requestId = child.requestId) => {
  const evaluated: unknown[] = [];
  const read = <A>(value: A) =>
    w.ledgerFails
      ? Effect.fail(new ExecutionLedgerError({ reason: "store", message: "disk gone" }))
      : Effect.succeed(value);
  const ledger = only<ExecutionLedgerStore["Service"]>({
    getCorrelationByRequest: () =>
      read(Option.fromNullishOr(w.correlation as ExecutionCorrelationRecord | null)),
    getLatestCandidateManifest: () =>
      read(Option.fromNullishOr(w.candidate as CandidateManifestRecord | null)),
    getCandidateVerification: () => read(w.job),
  });
  const coordinator = only<FactoryCoordinator["Service"]>({
    currentIntentRevision: () => Effect.succeed(FactoryIntentRevision.make(w.currentRevision)),
  });
  const verdicts = only<VerdictPort["Service"]>({
    evaluateRun: (input) => {
      evaluated.push(input);
      const accounting = {
        total: 2,
        executed: 2,
        passed: 2 - w.excepted,
        failed: 0,
        blocked: 0,
        excepted: w.excepted,
      };
      return Effect.succeed({
        criteria: [],
        verdicts: [],
        accounting,
        acceptance: {
          requestId: input.requestId,
          runId: input.runId,
          intentRevision: FactoryIntentRevision.make(w.currentRevision),
          accepted: w.accepted,
          accounting,
          blockingReasons: w.accepted ? [] : ["exceptions_disallowed"],
        },
      });
    },
  });
  return {
    run: proofOfChild({ ledger, coordinator, verdicts }, { ...child, requestId }),
    evaluated,
  };
};

it.effect("verified only for the current, verified, unwaived candidate of the named run", () =>
  Effect.gen(function* () {
    const { run, evaluated } = proofIn(world());
    assert.deepStrictEqual(yield* run, {
      state: "verified",
      runId: "frun-a",
      candidateId: "cand-2",
      headSha: "a".repeat(40),
    });
    assert.deepInclude(evaluated[0], {
      requestId: "freq-a",
      runId: "interp-a",
      expectedIntentRevision: 1,
      expectedHeadRevision: "a".repeat(40),
      expectedBuildId: "build-2",
      disallowExceptions: true,
    });
  }),
);

const stateOf = (w: World) => proofIn(w).run.pipe(Effect.map((proof) => proof.state as string));

it.effect("anything short of that keeps dependents waiting, with the reason", () =>
  Effect.gen(function* () {
    const base = world();
    const cases: Array<[string, Partial<World>]> = [
      ["pending", { correlation: null }],
      ["unverified", { correlation: { ...base.correlation, projectId: "proj-other" } }],
      ["stopped", { correlation: { ...base.correlation, status: "cancelled" } }],
      ["unverified", { correlation: { ...base.correlation, status: "merged" } }],
      [
        "superseded",
        { correlation: { ...base.correlation, status: "cancelled", outerRunId: "frun-other" } },
      ],
      // A merge recorded for an earlier run of the ticket says nothing about this run.
      [
        "superseded",
        { correlation: { ...base.correlation, status: "merged", outerRunId: "frun-other" } },
      ],
      ["superseded", { correlation: { ...base.correlation, outerRunId: "frun-other" } }],
      ["superseded", { correlation: { ...base.correlation, interpretedRunId: "interp-other" } }],
      ["pending", { correlation: { ...base.correlation, interpretedRunId: null } }],
      [
        "superseded",
        { correlation: { ...base.correlation, outerRunId: null, interpretedRunId: "interp-a" } },
      ],
      ["pending", { candidate: null }],
      ["superseded", { candidate: { ...base.candidate, runId: "frun-other" } }],
      ["pending", { candidate: { ...base.candidate, status: "recording" } }],
      [
        "unverified",
        { currentRevision: 2, correlation: { ...base.correlation, intentRevision: 2 } },
      ],
      ["superseded", { currentRevision: 2 }],
      ["pending", { job: undefined }],
      ["pending", { job: { intentRevision: 1, status: "project_checks_passed", detail: null } }],
      ["pending", { job: { intentRevision: 1, status: "running", detail: null } }],
      ["unverified", { job: { intentRevision: 1, status: "failed", detail: "tests failed" } }],
      ["unverified", { job: { intentRevision: 1, status: "blocked", detail: "no worker" } }],
      ["superseded", { job: { intentRevision: 1, status: "superseded", detail: null } }],
      ["unverified", { job: { intentRevision: 0, status: "verified", detail: null } }],
      ["waived", { accepted: false, excepted: 1 }],
      ["unverified", { accepted: false, excepted: 0 }],
    ];
    for (const [expected, patch] of cases) {
      assert.strictEqual(yield* stateOf(world(patch)), expected, JSON.stringify(patch));
    }
  }),
);

it.effect("a child merged on GitHub on its own is marked, and never verified", () =>
  Effect.gen(function* () {
    const base = world();
    const proof = yield* proofIn(world({ correlation: { ...base.correlation, status: "merged" } }))
      .run;
    assert.deepStrictEqual(proof, {
      state: "unverified",
      detail: "This child was merged on GitHub on its own, outside the feature.",
      mergedEarly: true,
    });
  }),
);

it.effect("a failed read is an error, not a verdict", () =>
  Effect.gen(function* () {
    const failure = yield* proofIn(world({ ledgerFails: true })).run.pipe(Effect.flip);
    assert.strictEqual(failure.reason, "store");
  }),
);

it.effect(
  "without build records the live port answers with an error, so dependents stay blocked",
  () =>
    Effect.gen(function* () {
      const failure = yield* FeatureChildProofPort.use((port) => port.proofOf(child)).pipe(
        Effect.flip,
        Effect.provide(FeatureChildProofLive),
        Effect.provideService(ArtifactStorePort, only<ArtifactStorePort["Service"]>({})),
        Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
      );
      assert.strictEqual(failure.reason, "store");
      assert.include(failure.message, "unavailable");
    }),
);

/**
 * Through C2's real in-process starter: the scheduler keeps the starter's run id for a child, while
 * the child's builds are recorded under the interpreted run that run created. Both must line up.
 */
it.effect(
  "a child started through the real starter is judged by the builds of the run it started",
  () => {
    const projectId = ProjectId.make("proj-real");
    const definitions = makeFakeWorkflowDefinitionStore();
    const published = definitions.seedPublished(createIntakeWorkflow(projectId));
    const interpreter = makeFakeWorkflowInterpreter({
      definitionStore: definitions.service,
    }).service;
    const disk = Layer.mergeAll(
      makeWorkflowExecutionBridgeLayer(),
      ExecutionLedger.layerWith({ checkBuilds: false }),
    ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
    const starter = makeInProcessWorkflowStarterLayer().pipe(Layer.provideMerge(disk));
    const stand_ins = Layer.mergeAll(
      Layer.succeed(
        FactoryCoordinatorTag,
        only<FactoryCoordinator["Service"]>({
          currentIntentRevision: () => Effect.succeed(FactoryIntentRevision.make(0)),
        }),
      ),
      Layer.succeed(
        VerdictPortTag,
        only<VerdictPort["Service"]>({
          evaluateRun: (input) => {
            const accounting = {
              total: 1,
              executed: 1,
              passed: 1,
              failed: 0,
              blocked: 0,
              excepted: 0,
            };
            return Effect.succeed({
              criteria: [],
              verdicts: [],
              accounting,
              acceptance: {
                requestId: input.requestId,
                runId: input.runId,
                intentRevision: FactoryIntentRevision.make(0),
                accepted: true,
                accounting,
                blockingReasons: [],
              },
            });
          },
        }),
      ),
      Layer.succeed(
        BudgetEnforcementPort,
        only<BudgetEnforcementPort["Service"]>({
          checkCanProceed: () => Effect.succeed({ allowed: true } as const),
          getBudgetUsage: () => Effect.succeed({ projectBudget: null, requestBudget: null }),
        }),
      ),
    );
    const proofLayer = FeatureChildProofLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          starter,
          stand_ins,
          Layer.succeed(ArtifactStorePort, only<ArtifactStorePort["Service"]>({})),
        ),
      ),
    );
    const deps = Layer.mergeAll(starter, stand_ins, proofLayer);
    const features = Layer.mergeAll(
      featureSchedulerLayer.pipe(Layer.provide(deps)),
      approvalGateLayer.pipe(Layer.provide(deps)),
    );
    return Effect.gen(function* () {
      yield* runWorkflowCompositionMigrations();
      yield* runFactoryExecutionMigrations();
      yield* runInterpreterMigrations();
      yield* runFactoryFeatureMigrations();
      const bridge = yield* WorkflowExecutionBridge;
      bridge.setDelegate({
        resolveEffectiveVersion: () => Effect.succeedSome(published),
        getRunNodePin: interpreter.getRunNodePin,
        startInterpretedRun: (input) => interpreter.startInterpretedRun(input),
      });
      const sql = yield* SqlClient.SqlClient;
      const ledger = yield* ExecutionLedger.ExecutionLedgerStore;
      const scheduler = yield* FeatureScheduler;
      const gate = yield* FeatureApprovalGate;

      const first = yield* scheduler.plan({
        featureId: "feat-real",
        projectId,
        requestId: "req-pm-real",
        workflowName: published.definition.workflowId,
        tickets: [
          { id: "A", dependsOn: [], content: { summary: "A" } },
          { id: "B", dependsOn: ["A"], content: { summary: "B" } },
        ],
      });
      const a = first.children.find((c) => c.ticketId === "A")!;
      assert.strictEqual(a.status, "dispatched");
      const correlationOf = (requestId: string) =>
        ledger.getCorrelationByRequest(requestId).pipe(Effect.map(Option.getOrThrow));
      const aRun = yield* correlationOf(a.requestId);
      assert.strictEqual(aRun.outerRunId, a.runId);
      assert.notStrictEqual(aRun.interpretedRunId, a.runId);

      const build = (correlation: ExecutionCorrelationRecord, headSha: string) =>
        Effect.gen(function* () {
          const candidate = yield* ledger.recordCandidateManifest({
            baselineFindings: [],
            projectId,
            correlationId: correlation.correlationId,
            requestId: correlation.requestId,
            runId: correlation.interpretedRunId!,
            stepId: "step:build",
            attemptId: "att:1",
            workerId: "local",
            leaseId: "lease",
            leaseFence: 1,
            baseSha: "0".repeat(40),
            headSha,
            branchName: `factory/${headSha.slice(0, 6)}`,
            workspacePath: "/repo",
            buildId: `build-${headSha.slice(0, 6)}`,
            buildDigest: "c".repeat(64),
            changedPaths: ["a.ts"],
            status: "committed",
            nowMs: 1,
          });
          yield* sql`UPDATE factory_candidate_jobs SET status = 'verified'
          WHERE candidate_id = ${candidate.candidateId}`;
          return candidate;
        });
      const aBuild = yield* build(aRun, "a".repeat(40));

      // A's verified build releases B, which starts through the real starter on A's build.
      const next = yield* scheduler.advance("feat-real");
      const b = next.children.find((c) => c.ticketId === "B")!;
      assert.strictEqual(b.status, "dispatched");
      assert.deepStrictEqual(b.builtOn, [
        {
          ticketId: "A",
          runId: a.runId!,
          candidateId: aBuild.candidateId,
          headSha: aBuild.headSha,
        },
      ]);

      // Approval is asked with the run the build was recorded under, as the release gate does.
      const bRun = yield* correlationOf(b.requestId);
      const bBuild = yield* build(bRun, "b".repeat(40));
      assert.deepStrictEqual(
        yield* gate.approvalBlocker({
          requestId: b.requestId,
          runId: bBuild.runId,
          headSha: bBuild.headSha,
        }),
        { inFeature: true, approvable: true },
      );
      assert.deepInclude(
        yield* gate.approvalBlocker({
          requestId: b.requestId,
          runId: "interp-run-other",
          headSha: "x",
        }),
        { approvable: false, reason: "superseded", ticketId: "B" },
      );
    }).pipe(Effect.provide(Layer.merge(features, starter)));
  },
);

it.effect("never accepts a managed ticket without the feature database", () =>
  Effect.gen(function* () {
    const failure = yield* Effect.flip(proofIn(world(), "freq:managed").run);
    assert.include(failure.message, "unavailable");
  }),
);
