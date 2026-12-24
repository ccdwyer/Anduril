import { assert, describe, it } from "@effect/vitest";
import {
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { WorkflowDefId } from "@t3tools/contracts/factoryAuthoring";
import { FactoryOrgError, RunOutcomeId } from "@t3tools/contracts/factoryOrg";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import type { ERpcSession } from "../../ops/OpsGateways.ts";
import * as ProjectRoleStore from "../../roles/ProjectRoleStore.ts";
import { runRolesMigrations } from "../../roles/RolesMigrations.ts";
import * as CredentialVaultManager from "../credentials/CredentialVaultManager.ts";
import { runOrgPolicyMigrations } from "../policies/OrgPolicyMigrations.ts";
import * as OrgRolePolicyEngine from "../policies/OrgRolePolicyEngine.ts";
import * as BudgetTracker from "./BudgetTracker.ts";
import * as OrgRpc from "./OrgRpc.ts";
import * as RunOutcomeLedger from "./RunOutcomeLedger.ts";

const PROJ_A = ProjectId.make("project-alpha");
const PROJ_B = ProjectId.make("project-beta");
const REQ_A = FactoryRequestId.make("req-a-1");

const PM_A_SESSION: ERpcSession = { subject: "sub:pm-a", scopes: [] };
const OP_A_SESSION: ERpcSession = { subject: "sub:op-a", scopes: [] };
const OWNER_A_SESSION: ERpcSession = { subject: "sub:owner-a", scopes: [] };
const OWNER_B_SESSION: ERpcSession = { subject: "sub:owner-b", scopes: [] };
const MCP_SESSION: ERpcSession = { subject: MCP_CLIENT_SUBJECT, scopes: [] };

const makeOrgRpcTestLayer = () => {
  const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const rolesLayer = ProjectRoleStore.layer.pipe(Layer.provide(sqliteLayer));
  const policyLayer = OrgRolePolicyEngine.layer.pipe(
    Layer.provide(Layer.mergeAll(sqliteLayer, rolesLayer)),
  );
  const vaultLayer = CredentialVaultManager.layer.pipe(Layer.provide(sqliteLayer));
  const ledgerLayer = RunOutcomeLedger.layer.pipe(Layer.provide(sqliteLayer));
  const budgetLayer = BudgetTracker.layer.pipe(
    Layer.provide(Layer.mergeAll(sqliteLayer, ledgerLayer)),
  );
  const rpcLayer = OrgRpc.layerWith({
    resolveSecretMaterialRef: (ref, projectId) =>
      ref === "env:TEST_GH_TOKEN"
        ? Effect.succeed("ghp_resolved_from_env_123")
        : ref === "env:MISSING"
          ? Effect.fail(
              new FactoryOrgError({
                reason: "not_found",
                message: "Env secret missing.",
                projectId,
              }),
            )
          : Effect.succeed(ref),
  }).pipe(Layer.provide(Layer.mergeAll(rolesLayer, policyLayer, vaultLayer, budgetLayer)));

  return Layer.mergeAll(
    sqliteLayer,
    rolesLayer,
    policyLayer,
    vaultLayer,
    ledgerLayer,
    budgetLayer,
    rpcLayer,
  );
};

describe("OrgRpc (all 8 FACTORY_ORG_WS_METHODS)", () => {
  it.effect(
    "enforces strict project boundaries and role separation across policies, credentials, budgets, and outcomes",
    () =>
      Effect.gen(function* () {
        yield* runRolesMigrations();
        yield* runOrgPolicyMigrations();

        const roleStore = yield* ProjectRoleStore.ProjectRoleStore;
        const rpc = yield* OrgRpc.OrgRpc;
        const ledger = yield* RunOutcomeLedger.RunOutcomeLedger;

        yield* roleStore.registerPrincipal({
          subject: PM_A_SESSION.subject,
          actorId: SteeringAuthorId.make("pm-alpha"),
          displayName: "PM Alpha",
        });
        yield* roleStore.setRole({
          projectId: PROJ_A,
          actorId: SteeringAuthorId.make("pm-alpha"),
          role: "pm",
        });

        yield* roleStore.registerPrincipal({
          subject: OP_A_SESSION.subject,
          actorId: SteeringAuthorId.make("op-alpha"),
          displayName: "Operator Alpha",
        });
        yield* roleStore.setRole({
          projectId: PROJ_A,
          actorId: SteeringAuthorId.make("op-alpha"),
          role: "operator",
        });

        yield* roleStore.registerPrincipal({
          subject: OWNER_A_SESSION.subject,
          actorId: SteeringAuthorId.make("owner-alpha"),
          displayName: "Owner Alpha",
        });
        yield* roleStore.setRole({
          projectId: PROJ_A,
          actorId: SteeringAuthorId.make("owner-alpha"),
          role: "owner",
        });

        yield* roleStore.registerPrincipal({
          subject: OWNER_B_SESSION.subject,
          actorId: SteeringAuthorId.make("owner-beta"),
          displayName: "Owner Beta",
        });
        yield* roleStore.setRole({
          projectId: PROJ_B,
          actorId: SteeringAuthorId.make("owner-beta"),
          role: "owner",
        });

        // 1. Role policies: PM can read own project's policies, CANNOT mutate policies or read PROJ_B.
        const pmReadA = yield* rpc.getRolePolicies({ projectId: PROJ_A }, PM_A_SESSION);
        assert.strictEqual(pmReadA.defaults.length, 6);

        const pmReadB = yield* Effect.exit(
          rpc.getRolePolicies({ projectId: PROJ_B }, PM_A_SESSION),
        );
        assert.isTrue(Exit.isFailure(pmReadB));

        const pmMutate = yield* Effect.exit(
          rpc.setProjectPolicy(
            { projectId: PROJ_A, role: "pm", allowedActions: ["read_request", "manage_fleet"] },
            PM_A_SESSION,
          ),
        );
        assert.isTrue(Exit.isFailure(pmMutate));

        // R2-S3-02: Operator CANNOT call setProjectPolicy (restricted strictly to project owner or globalOperator)!
        const opSelfEscalate = yield* Effect.exit(
          rpc.setProjectPolicy(
            {
              projectId: PROJ_A,
              role: "operator",
              allowedActions: ["read_request", "remove_approval_gate"],
            },
            OP_A_SESSION,
          ),
        );
        assert.isTrue(Exit.isFailure(opSelfEscalate));

        const opPolicyADenied = yield* Effect.exit(
          rpc.setProjectPolicy(
            { projectId: PROJ_A, role: "developer", allowedActions: ["read_request", "steer"] },
            OP_A_SESSION,
          ),
        );
        assert.isTrue(Exit.isFailure(opPolicyADenied));

        // Owner on PROJ_A can set policy on PROJ_A, NOT on PROJ_B, and CANNOT grant remove_approval_gate to non-owner.
        const ownerPolicyA = yield* rpc.setProjectPolicy(
          { projectId: PROJ_A, role: "developer", allowedActions: ["read_request", "steer"] },
          OWNER_A_SESSION,
        );
        assert.strictEqual(ownerPolicyA.override.projectId, PROJ_A);

        const ownerGrantGateToOp = yield* Effect.exit(
          rpc.setProjectPolicy(
            {
              projectId: PROJ_A,
              role: "operator",
              allowedActions: ["read_request", "remove_approval_gate"],
            },
            OWNER_A_SESSION,
          ),
        );
        assert.isTrue(Exit.isFailure(ownerGrantGateToOp));

        const ownerEmptyOwner = yield* Effect.exit(
          rpc.setProjectPolicy(
            { projectId: PROJ_A, role: "owner", allowedActions: ["read_request"] },
            OWNER_A_SESSION,
          ),
        );
        assert.isTrue(Exit.isFailure(ownerEmptyOwner));

        const ownerPolicyB = yield* Effect.exit(
          rpc.setProjectPolicy(
            { projectId: PROJ_B, role: "developer", allowedActions: ["read_request"] },
            OWNER_A_SESSION,
          ),
        );
        assert.isTrue(Exit.isFailure(ownerPolicyB));

        // Unfiltered getRolePolicies never leaks PROJ_A overrides to OWNER_B!
        const ownerBAll = yield* rpc.getRolePolicies({}, OWNER_B_SESSION);
        assert.strictEqual(ownerBAll.overrides.length, 0);

        // 2. Credentials: PM cannot list/rotate/revoke; Operator A can on PROJ_A only.
        const pmCredList = yield* Effect.exit(
          rpc.listCredentials({ projectId: PROJ_A }, PM_A_SESSION),
        );
        assert.isTrue(Exit.isFailure(pmCredList));

        const rotRes = yield* rpc.rotateCredential(
          {
            projectId: PROJ_A,
            secretName: TrimmedNonEmptyString.make("GITHUB_TOKEN"),
            secretMaterialRef: TrimmedNonEmptyString.make("env:TEST_GH_TOKEN"),
          },
          OP_A_SESSION,
        );
        assert.strictEqual(rotRes.credential.version, 1);
        assert.strictEqual(rotRes.credential.status, "active");

        const listedCreds = yield* rpc.listCredentials({ projectId: PROJ_A }, OP_A_SESSION);
        assert.strictEqual(listedCreds.credentials.length, 1);

        const ownerBCredList = yield* Effect.exit(
          rpc.listCredentials({ projectId: PROJ_A }, OWNER_B_SESSION),
        );
        assert.isTrue(Exit.isFailure(ownerBCredList));

        const revokedRes = yield* rpc.revokeCredential(
          {
            projectId: PROJ_A,
            secretName: TrimmedNonEmptyString.make("GITHUB_TOKEN"),
            reason: TrimmedNonEmptyString.make("operator rotation drill"),
          },
          OP_A_SESSION,
        );
        assert.strictEqual(revokedRes.credential.status, "revoked");

        // 3. Budgets: Operator A sets caps; PM A can read own budget, CANNOT set caps or read PROJ_B.
        const pmSetCap = yield* Effect.exit(
          rpc.setBudgetCap(
            {
              scopeKind: "project",
              scopeId: TrimmedNonEmptyString.make(PROJ_A),
              projectId: PROJ_A,
              cap: { maxCostUsd: 10 },
            },
            PM_A_SESSION,
          ),
        );
        assert.isTrue(Exit.isFailure(pmSetCap));

        // Bind REQ_A to PROJ_A and REQ_B to PROJ_B so S3-19 project ownership verification passes for A and blocks cross-project pre-binding for B.
        yield* roleStore.bindRequestProject(REQ_A, PROJ_A);
        const REQ_B = FactoryRequestId.make("req-b-foreign");
        yield* roleStore.bindRequestProject(REQ_B, PROJ_B);

        const capRes = yield* rpc.setBudgetCap(
          {
            scopeKind: "request",
            scopeId: TrimmedNonEmptyString.make(REQ_A),
            projectId: PROJ_A,
            requestId: REQ_A,
            cap: { maxTurns: PositiveInt.make(5), maxCostUsd: 2.5 },
          },
          OP_A_SESSION,
        );
        assert.strictEqual(capRes.usage.cap.maxCostUsd, 2.5);

        // S3-19: Operator of PROJ_A cannot pre-bind a request owned by PROJ_B!
        const crossBindExit = yield* Effect.exit(
          rpc.setBudgetCap(
            {
              scopeKind: "request",
              scopeId: TrimmedNonEmptyString.make(REQ_B),
              projectId: PROJ_A,
              requestId: REQ_B,
              cap: { maxTurns: PositiveInt.make(1), maxCostUsd: 1 },
            },
            OP_A_SESSION,
          ),
        );
        assert.isTrue(Exit.isFailure(crossBindExit));

        const pmBudgetA = yield* rpc.getBudgetUsage(
          { projectId: PROJ_A, requestId: REQ_A },
          PM_A_SESSION,
        );
        assert.isNotNull(pmBudgetA.requestBudget);

        const ownerBBudgetA = yield* Effect.exit(
          rpc.getBudgetUsage({ projectId: PROJ_A }, OWNER_B_SESSION),
        );
        assert.isTrue(Exit.isFailure(ownerBBudgetA));

        // 4. Attributable run outcomes: strictly project-scoped even when projectId filter omitted.
        yield* ledger.recordRunOutcome({
          outcomeId: RunOutcomeId.make("out-a-1"),
          runId: FactoryRunId.make("run-a-1"),
          projectId: PROJ_A,
          requestId: REQ_A,
          workflowId: WorkflowDefId.make("wf-1"),
          workflowVersion: PositiveInt.make(1),
          harnessFamily: "anthropic_claude_code",
          modelId: TrimmedNonEmptyString.make("claude-sonnet-4-5"),
          effortLevel: null,
          verdictCounts: {
            pass: NonNegativeInt.make(2),
            fail: NonNegativeInt.make(0),
            blocked: NonNegativeInt.make(0),
            exception: NonNegativeInt.make(0),
          },
          totalCostUsd: 0.4,
          totalDurationMs: NonNegativeInt.make(4_000),
          failureSignatures: [],
          completedAtMs: NonNegativeInt.make(10_000),
        });
        yield* ledger.recordRunOutcome({
          outcomeId: RunOutcomeId.make("out-b-1"),
          runId: FactoryRunId.make("run-b-1"),
          projectId: PROJ_B,
          requestId: FactoryRequestId.make("req-b-1"),
          workflowId: WorkflowDefId.make("wf-2"),
          workflowVersion: PositiveInt.make(1),
          harnessFamily: "openai_codex",
          modelId: TrimmedNonEmptyString.make("gpt-5.3-codex"),
          effortLevel: null,
          verdictCounts: {
            pass: NonNegativeInt.make(1),
            fail: NonNegativeInt.make(0),
            blocked: NonNegativeInt.make(0),
            exception: NonNegativeInt.make(0),
          },
          totalCostUsd: 0.2,
          totalDurationMs: NonNegativeInt.make(2_000),
          failureSignatures: [],
          completedAtMs: NonNegativeInt.make(11_000),
        });

        const pmOutcomes = yield* rpc.listAttributableOutcomes({}, PM_A_SESSION);
        assert.deepStrictEqual(
          pmOutcomes.outcomes.map((o) => o.projectId),
          [PROJ_A],
        );

        const ownerBOutcomes = yield* rpc.listAttributableOutcomes({}, OWNER_B_SESSION);
        assert.deepStrictEqual(
          ownerBOutcomes.outcomes.map((o) => o.projectId),
          [PROJ_B],
        );

        yield* rpc.setProjectPolicy(
          { projectId: PROJ_A, role: "pm", allowedActions: [] },
          OWNER_A_SESSION,
        );
        yield* Effect.flip(rpc.listAttributableOutcomes({ projectId: PROJ_A }, PM_A_SESSION));
        assert.deepStrictEqual(
          (yield* rpc.listAttributableOutcomes({}, PM_A_SESSION)).outcomes,
          [],
        );

        // MCP tokens refused on every org endpoint.
        const mcpExit = yield* Effect.exit(rpc.getRolePolicies({}, MCP_SESSION));
        assert.isTrue(Exit.isFailure(mcpExit));
      }).pipe(Effect.provide(makeOrgRpcTestLayer())),
  );

  it.effect("keeps another owner's newer PM policy when a stale form saves", () =>
    Effect.gen(function* () {
      yield* runRolesMigrations();
      yield* runOrgPolicyMigrations();
      const store = yield* ProjectRoleStore.ProjectRoleStore;
      const rpc = yield* OrgRpc.OrgRpc;
      for (const session of [OWNER_A_SESSION, OWNER_B_SESSION]) {
        const actorId = SteeringAuthorId.make(session.subject);
        yield* store.registerPrincipal({
          subject: session.subject,
          actorId,
          displayName: session.subject,
        });
        yield* store.setRole({ projectId: PROJ_A, actorId, role: "owner" });
      }
      const policy = { projectId: PROJ_A, role: "pm" } as const;
      const initial = yield* rpc.getRolePolicies({ projectId: PROJ_A }, OWNER_A_SESSION);
      const expectedActions = initial.defaults.find((rule) => rule.role === "pm")!.allowedActions;
      const first = yield* rpc.setProjectPolicy(
        {
          ...policy,
          expectedActions: [...expectedActions].reverse(),
          allowedActions: ["read_request"],
        },
        OWNER_A_SESSION,
      );
      const stale = yield* Effect.flip(
        rpc.setProjectPolicy(
          {
            ...policy,
            expectedActions,
            allowedActions: [...expectedActions, "manage_intake"],
          },
          OWNER_B_SESSION,
        ),
      );
      assert.strictEqual(stale.reason, "invalid_input");
      const latest = yield* rpc.getRolePolicies({ projectId: PROJ_A }, OWNER_B_SESSION);
      assert.deepStrictEqual(latest.overrides, [first.override]);
      const saved = yield* rpc.setProjectPolicy(
        {
          ...policy,
          expectedActions: first.override.allowedActions,
          allowedActions: ["read_request", "manage_intake"],
        },
        OWNER_B_SESSION,
      );
      assert.deepStrictEqual(saved.override.allowedActions, ["manage_intake", "read_request"]);
    }).pipe(Effect.provide(makeOrgRpcTestLayer())),
  );

  it.effect("wires default OrgRpc.layer cleanly for E Wave 2 ERpcGateway integration", () => {
    const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
    const rolesLayer = ProjectRoleStore.layer.pipe(Layer.provide(sqliteLayer));
    const policyLayer = OrgRolePolicyEngine.layer.pipe(
      Layer.provide(Layer.mergeAll(sqliteLayer, rolesLayer)),
    );
    const vaultLayer = CredentialVaultManager.layer.pipe(Layer.provide(sqliteLayer));
    const ledgerLayer = RunOutcomeLedger.layer.pipe(Layer.provide(sqliteLayer));
    const budgetLayer = BudgetTracker.layer.pipe(
      Layer.provide(Layer.mergeAll(sqliteLayer, ledgerLayer)),
    );
    const rpcLayer = OrgRpc.layer.pipe(
      Layer.provide(Layer.mergeAll(rolesLayer, policyLayer, vaultLayer, budgetLayer)),
    );

    return Effect.gen(function* () {
      yield* runRolesMigrations();
      yield* runOrgPolicyMigrations();

      const roleStore = yield* ProjectRoleStore.ProjectRoleStore;
      const rpc = yield* OrgRpc.OrgRpc;
      yield* roleStore.registerPrincipal({
        subject: OP_A_SESSION.subject,
        actorId: SteeringAuthorId.make("op-alpha"),
        displayName: "Operator Alpha",
      });
      yield* roleStore.setRole({
        projectId: PROJ_A,
        actorId: SteeringAuthorId.make("op-alpha"),
        role: "operator",
      });

      // S3-07: Default OrgRpc rejects raw plaintext secrets in strict reference mode and resolves env: references server-side!
      const rawRefExit = yield* Effect.exit(
        rpc.rotateCredential(
          {
            projectId: PROJ_A,
            secretName: TrimmedNonEmptyString.make("DEFAULT_API_KEY"),
            secretMaterialRef: TrimmedNonEmptyString.make("sk-direct-default-ref"),
          },
          OP_A_SESSION,
        ),
      );
      assert.isTrue(Exit.isFailure(rawRefExit));

      // R2-S3-01: Disallowed host env vars (e.g. PATH, vault master key) and unconfigured file: refs are rejected with sanitized errors.
      const hostEnvExit = yield* Effect.exit(
        rpc.rotateCredential(
          {
            projectId: PROJ_A,
            secretName: TrimmedNonEmptyString.make("HOST_LEAK"),
            secretMaterialRef: TrimmedNonEmptyString.make("env:PATH"),
          },
          OP_A_SESSION,
        ),
      );
      assert.isTrue(Exit.isFailure(hostEnvExit));

      const fileDevZeroExit = yield* Effect.exit(
        rpc.rotateCredential(
          {
            projectId: PROJ_A,
            secretName: TrimmedNonEmptyString.make("DEV_ZERO"),
            secretMaterialRef: TrimmedNonEmptyString.make("file:/dev/zero"),
          },
          OP_A_SESSION,
        ),
      );
      assert.isTrue(Exit.isFailure(fileDevZeroExit));

      const envKey = "T3_FACTORY_TENANT_SECRET_ORG_RPC_DEFAULT_REF";
      // oxlint-disable-next-line effecttsgo/process-env-in-effect -- Test sets temporary env var to verify allowlisted env: secret ref resolution.
      process.env[envKey] = "resolved-secret-value-from-env-001";
      try {
        const rotated = yield* rpc.rotateCredential(
          {
            projectId: PROJ_A,
            secretName: TrimmedNonEmptyString.make("DEFAULT_API_KEY"),
            secretMaterialRef: TrimmedNonEmptyString.make(`env:${envKey}`),
          },
          OP_A_SESSION,
        );
        assert.strictEqual(rotated.credential.version, 1);
        assert.strictEqual(rotated.credential.status, "active");
      } finally {
        // oxlint-disable-next-line effecttsgo/process-env-in-effect -- Clean up temporary test env var.
        delete process.env[envKey];
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          sqliteLayer,
          rolesLayer,
          policyLayer,
          vaultLayer,
          ledgerLayer,
          budgetLayer,
          rpcLayer,
        ),
      ),
    );
  });
});
