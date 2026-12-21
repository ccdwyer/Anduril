// oxlint-disable effecttsgo/node-builtin-import -- Test support: spawns the fake Codex app-server fixture and writes its per-turn control file.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import {
  ArtifactId,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CriterionId,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  ProjectId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import { sha256Hex } from "../authoring/registry/CanonicalSerializer.ts";
import { makeFakeArtifactStore } from "../verification/fakes/FakeVerificationPorts.ts";
import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { BudgetEnforcementPort } from "../org/budgets/BudgetEnforcementPort.ts";
import * as ExecutionLedgerStore from "../execution/ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import * as ProviderMeteredDispatcher from "../execution/ProviderMeteredDispatcher.ts";
import * as BudgetTracker from "../org/budgets/BudgetTracker.ts";
import * as RunOutcomeLedger from "../org/budgets/RunOutcomeLedger.ts";
import { runOrgPolicyMigrations } from "../org/policies/OrgPolicyMigrations.ts";
import * as ProjectRoleStore from "../roles/ProjectRoleStore.ts";
import { runRolesMigrations } from "../roles/RolesMigrations.ts";
import { runWorkflowCompositionMigrations } from "../workflows/WorkflowCompositionMigrations.ts";
import { IdeationEngine, layer as IdeationEngineLayer } from "./IdeationEngine.ts";
import { runFactoryIdeationMigrations } from "./IdeationMigrations.ts";
import * as IdeationRoundRunner from "./IdeationRoundRunner.ts";

const FIXTURE = NodePath.resolve(
  import.meta.dirname,
  "../execution/testkit/FakeCodexTurn.fixture.mjs",
);

export interface TurnControl {
  readonly outcome?: "complete" | "fail" | "interrupt";
  readonly text?: string;
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number };
  readonly holdMs?: number;
}

/** One real fake-Codex app-server process per turn, speaking its JSON-RPC over stdio. */
const runFixtureTurn = (controlPath: string, prompt: string, resumeThreadId: string | null) =>
  Effect.callback<{
    threadId: string;
    turnId: string;
    text: string;
    status: "completed" | "failed" | "interrupted";
    usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number };
    errorMessage: string | null;
  }>((resume) => {
    const child = NodeChildProcess.spawn(process.execPath, [FIXTURE], {
      env: { ...process.env, FAKE_CODEX_TURN: controlPath },
      stdio: ["pipe", "pipe", "inherit"],
    });
    const send = (frame: object) => child.stdin.write(`${JSON.stringify(frame)}\n`);
    let threadId = "";
    let text = "";
    let usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
    const lines = NodeReadline.createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      const frame = JSON.parse(line);
      if (frame.id === 1) {
        threadId = frame.result.thread.id;
        send({
          id: 2,
          method: "turn/start",
          params: { threadId, input: [{ type: "text", text: prompt }] },
        });
      } else if (frame.method === "thread/tokenUsage/updated") {
        const last = frame.params.tokenUsage.last;
        usage = {
          inputTokens: last.inputTokens,
          outputTokens: last.outputTokens,
          cachedInputTokens: last.cachedInputTokens,
        };
      } else if (frame.method === "item/completed") {
        text = frame.params.item.text;
      } else if (frame.method === "turn/completed") {
        const turn = frame.params.turn;
        child.stdin.end();
        resume(
          Effect.succeed({
            threadId,
            turnId: turn.id,
            text,
            status: turn.status,
            usage,
            errorMessage: turn.error?.message ?? null,
          }),
        );
      }
    });
    send({
      id: 1,
      method: resumeThreadId === null ? "thread/start" : "thread/resume",
      params: {
        cwd: NodeOS.tmpdir(),
        ...(resumeThreadId === null ? {} : { threadId: resumeThreadId }),
      },
    });
    return Effect.sync(() => child.kill());
  });

const encodeControl = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const makeFixtureTransport = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ideation-round-"));
  const controlPath = NodePath.join(dir, "turn.json");
  const queue: Array<TurnControl> = [];
  const prompts: Array<string> = [];
  const started: { signal: Effect.Effect<void> | null } = { signal: null };
  const layer = Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
    dispatchTurn: Effect.fn("FakeCodexTransport.dispatchTurn")(function* (
      req: ProviderMeteredDispatcher.AgentTurnDispatchRequest,
    ) {
      const next = queue.shift();
      if (next === undefined) return yield* Effect.die(`unexpected turn: ${req.attemptId}`);
      prompts.push(req.prompt);
      if (started.signal) yield* started.signal;
      NodeFS.writeFileSync(controlPath, encodeControl(next));
      const turn = yield* runFixtureTurn(controlPath, req.prompt, req.threadId ?? null);
      if (req.onAccepted) yield* req.onAccepted(turn.threadId, turn.turnId);
      return turn;
    }),
  });
  return { layer, queue, prompts, started };
};

export const json = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

export const DISCUSS_WITH_QUESTIONS = {
  understanding: "Add a CSV export button to the orders table.",
  outOfScope: ["PDF export"],
  questions: [
    { text: "Which columns go in the file?", audience: "product" },
    { text: "Stream large exports?", audience: "engineer", recommended: "Yes" },
  ],
  shortPath: { eligible: false, reason: "Two questions are open." },
};
export const DISCUSS_BOUNDED = {
  understanding: "Rename the Save button to Save changes.",
  outOfScope: [],
  questions: [],
  shortPath: { eligible: true, reason: "One copy change on one screen." },
};
export const SHORT_DRAFT = {
  kind: "draft",
  draft: {
    title: "Rename Save to Save changes",
    summary: "Change the settings page button label.",
    acceptance: ["The settings page button reads Save changes."],
  },
};
export const DISCUSS_FULL = {
  understanding: "Ops export filtered orders as CSV from the orders page.",
  outOfScope: ["PDF export"],
  questions: [],
  shortPath: { eligible: false, reason: "Touches the API, the worker and the UI." },
};
export const FEASIBILITY = {
  affectedAreas: [
    { path: "apps/api/src/orders/export.ts", change: "New streamed CSV endpoint." },
    { path: "apps/web/src/orders/OrdersPage.tsx", change: "Export button." },
  ],
  dependencies: ["Existing orders filter query"],
  risks: [{ risk: "Large exports time out", mitigation: "Stream rows" }],
  questions: [{ text: "Is the read replica safe to use?", audience: "engineer" }],
};
export const PLAN = {
  slices: [
    {
      id: "endpoint",
      title: "Streamed CSV endpoint",
      outcome: "GET /orders/export streams filtered orders.",
      dependsOn: [],
    },
    {
      id: "button",
      title: "Export button",
      outcome: "The orders page downloads the current filter as CSV.",
      dependsOn: ["endpoint"],
    },
  ],
  outOfScope: ["Scheduled exports"],
  questions: [],
};
export const PLAN_CYCLE = {
  ...PLAN,
  slices: [
    { ...PLAN.slices[0]!, dependsOn: ["button"] },
    { ...PLAN.slices[1]!, dependsOn: ["endpoint"] },
  ],
};

const PROJ_A = ProjectId.make("proj:alpha");
const PROJ_B = ProjectId.make("proj:beta");
const REQUEST = FactoryRequestId.make("req:orders-csv");
export const SESSION_ID = "ideation:orders-csv";
export const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope] as const;
const ALICE = { subject: "subj-alice", scopes };
export const BOB_ENG = { subject: "subj-bob", scopes };
export const MALLORY = { subject: "subj-mallory", scopes };
export const MCP = { subject: MCP_CLIENT_SUBJECT, scopes };

export const harness = () => harnessOn(NodeSqliteClient.layer({ filename: ":memory:" }));

export const harnessOn = <E>(sqlite: Layer.Layer<SqlClient.SqlClient, E>) => {
  const transport = makeFixtureTransport();
  const roles = ProjectRoleStore.layer.pipe(Layer.provideMerge(sqlite));
  const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(Layer.provide(sqlite));
  const outcomes = RunOutcomeLedger.layer.pipe(Layer.provide(sqlite));
  const budget = BudgetTracker.layer.pipe(Layer.provide(Layer.mergeAll(sqlite, outcomes)));
  const dispatcher = ProviderMeteredDispatcher.layer.pipe(
    Layer.provide(Layer.mergeAll(ledger, budget, transport.layer)),
  );
  const engine = IdeationEngineLayer.pipe(Layer.provide(sqlite));
  const screenshots = Layer.sync(ArtifactStorePort, () => makeFakeArtifactStore().service);
  const services = Layer.mergeAll(sqlite, roles, ledger, budget, dispatcher, engine, screenshots);
  const runner = IdeationRoundRunner.layerWith({ providerFamily: "codex", model: "gpt-5.4" }).pipe(
    Layer.provideMerge(services),
  );
  return { transport, layer: runner };
};

/** A screenshot on the request that only `viewers` may open, marked by Eng Bob. */
export const markedScreenshot = Effect.fn("IdeationRoundRunnerFixture.markedScreenshot")(function* (
  artifactId: string,
  viewers: readonly [SteeringAuthorId, ...Array<SteeringAuthorId>],
) {
  const artifacts = yield* ArtifactStorePort;
  const engine = yield* IdeationEngine;
  const bytes = new TextEncoder().encode(artifactId);
  const { intentRevision } = yield* engine.getSession(SESSION_ID);
  yield* artifacts.record({
    artifactId: ArtifactId.make(artifactId),
    requestId: REQUEST,
    runId: FactoryRunId.make("build-run"),
    stepId: FactoryStepId.make("build"),
    kind: "screenshot",
    mimeType: "image/png",
    bytes,
    binding: {
      contentSha256: sha256Hex(artifactId),
      attemptId: FactoryAttemptId.make("build-attempt"),
      headRevision: TrimmedNonEmptyString.make("abc123"),
      buildId: TrimmedNonEmptyString.make("build:1"),
      criterionId: CriterionId.make("crit:1"),
      intentRevision: FactoryIntentRevision.make(intentRevision),
      toolCallId: TrimmedNonEmptyString.make("capture"),
      viewers,
    },
  });
  return yield* engine.submitScreenshotAnnotations({
    projectId: PROJ_A,
    requestId: REQUEST,
    artifactId,
    artifactSha256: sha256Hex(artifactId),
    headSha: "abc123",
    buildId: "build:1",
    criterionId: "crit:1",
    intentRevision,
    authorId: "eng-bob",
    submissionId: `sub:${artifactId}`,
    note: `Note on ${artifactId}`,
    marks: [{ n: 1, kind: "pin", x: 0.5, y: 0.5, comment: `Mark on ${artifactId}` }],
  });
});

export const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const roles = yield* ProjectRolePort;
  const engine = yield* IdeationEngine;
  yield* runRolesMigrations();
  yield* runFactoryIdeationMigrations();
  yield* runFactoryExecutionMigrations();
  yield* runOrgPolicyMigrations();
  yield* runWorkflowCompositionMigrations();
  yield* sql`
    INSERT INTO factory_project_principals (actor_id, subject, display_name, global_operator, updated_at_ms)
    VALUES
      ('pm-alice', 'subj-alice', 'PM Alice', 0, 1000),
      ('eng-bob', 'subj-bob', 'Eng Bob', 0, 1000),
      ('pm-mallory', 'subj-mallory', 'PM Mallory', 0, 1000)
  `;
  yield* roles.setRole({
    projectId: PROJ_A,
    actorId: SteeringAuthorId.make("pm-alice"),
    role: "owner",
  });
  yield* roles.setRole({
    projectId: PROJ_A,
    actorId: SteeringAuthorId.make("eng-bob"),
    role: "developer",
  });
  yield* roles.setRole({
    projectId: PROJ_B,
    actorId: SteeringAuthorId.make("pm-mallory"),
    role: "owner",
  });
  yield* roles.bindRequestProject(REQUEST, PROJ_A);
  yield* engine.startSession({
    sessionId: SESSION_ID,
    projectId: PROJ_A,
    requestId: REQUEST,
    ownerActorId: "pm-alice",
  });
});

export const outboxRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ attempt_id: string; status: string; cost_usd: number | null }>`
    SELECT attempt_id, status, cost_usd FROM factory_dispatch_outbox ORDER BY created_at_ms, attempt_id
  `;
});

export const setProjectCap = Effect.fn("setProjectCap")(function* (cap: {
  maxCostUsd: number;
  maxTurns?: number;
}) {
  const budget = yield* BudgetEnforcementPort;
  return yield* budget.setBudgetCap({
    projectId: PROJ_A,
    scopeKind: "project",
    scopeId: PROJ_A,
    cap,
  });
});

export const projectSpend = Effect.gen(function* () {
  const budget = yield* BudgetEnforcementPort;
  const usage = yield* budget.getBudgetUsage({ projectId: PROJ_A });
  return { turns: usage.projectBudget?.spentTurns, cost: usage.projectBudget?.spentCostUsd };
});

export const runRound = (
  input: Parameters<IdeationRoundRunner.IdeationRoundRunner["Service"]["runRound"]>[0],
  session: { subject: string; scopes: typeof scopes } = ALICE,
) => Effect.flatMap(IdeationRoundRunner.IdeationRoundRunner, (r) => r.runRound(input, session));
