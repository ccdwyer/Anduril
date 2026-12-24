import {
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { FactoryIntentRevision } from "@t3tools/contracts/factory";
import { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import { DecisionRetrievalPort } from "./DecisionRetrievalPort.ts";
import type { FRpcSession } from "../improvement/ImprovementGateways.ts";
import { runOrgPolicyMigrations } from "../org/policies/OrgPolicyMigrations.ts";
import * as OrgRolePolicyEngine from "../org/policies/OrgRolePolicyEngine.ts";
import * as ProjectRoleStore from "../roles/ProjectRoleStore.ts";
import { runRolesMigrations } from "../roles/RolesMigrations.ts";
import { layer as memoryStoreLayer } from "./DecisionMemoryStore.ts";
import { runMemoryMigrations } from "./MemoryMigrations.ts";
import { layer as memoryPurgerLayer } from "./MemoryPurger.ts";
import {
  MemoryRpc,
  layer as memoryRpcLayer,
  layerWith as memoryRpcLayerWith,
  makeMemoryRpcHandlers,
} from "./MemoryRpc.ts";

const PROJECT_ALPHA = ProjectId.make("project-alpha");
const PROJECT_BETA = ProjectId.make("project-beta");

const makeSession = (subject: string): FRpcSession => ({
  subject,
  scopes: [],
});

describe("MemoryRpc (F-1 / F-2 WS RPC handlers)", () => {
  it.effect(
    "enforces role-scoped retrieval, protection toggles, disable toggle, deletion, and MCP/cross-project denials",
    () => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const rolesLayer = ProjectRoleStore.layer.pipe(Layer.provide(sqlite));
      const orgPolicyLayer = OrgRolePolicyEngine.layer.pipe(
        Layer.provide(Layer.mergeAll(sqlite, rolesLayer)),
      );
      const storeLayer = memoryStoreLayer.pipe(
        Layer.provide(Layer.mergeAll(sqlite, orgPolicyLayer)),
      );
      const purgerLayer = memoryPurgerLayer.pipe(Layer.provide(Layer.mergeAll(sqlite, storeLayer)));
      const rpcLayer = memoryRpcLayerWith({ now: () => 9_000 }).pipe(
        Layer.provide(Layer.mergeAll(rolesLayer, orgPolicyLayer, storeLayer, purgerLayer)),
      );
      const testLayer = Layer.mergeAll(
        sqlite,
        rolesLayer,
        orgPolicyLayer,
        storeLayer,
        purgerLayer,
        rpcLayer,
      );

      return Effect.gen(function* () {
        yield* runRolesMigrations();
        yield* runOrgPolicyMigrations();
        yield* runMemoryMigrations();

        const roleStore = yield* ProjectRoleStore.ProjectRoleStore;
        const retrieval = yield* DecisionRetrievalPort;
        const rpc = yield* MemoryRpc;

        const pmAlpha = SteeringAuthorId.make("pm-alpha");
        const ownerAlpha = SteeringAuthorId.make("owner-alpha");
        const ownerBeta = SteeringAuthorId.make("owner-beta");

        for (const [actorId, role, projectId] of [
          [pmAlpha, "pm", PROJECT_ALPHA],
          [ownerAlpha, "owner", PROJECT_ALPHA],
          [ownerBeta, "owner", PROJECT_BETA],
        ] as const) {
          yield* roleStore.registerPrincipal({
            subject: actorId,
            actorId,
            displayName: actorId,
          });
          yield* roleStore.setRole({ projectId, actorId, role });
        }

        const stdId = SteeringDecisionId.make("dec-rpc-std");
        const restrictedId = SteeringDecisionId.make("dec-rpc-restricted");

        yield* retrieval.indexDecision({
          decisionId: stdId,
          projectId: PROJECT_ALPHA,
          ownerId: ownerAlpha,
          rationale: TrimmedNonEmptyString.make("Standard deployment cadence"),
          alternativesConsidered: ["Daily"],
          scopeKeys: ["deploy"],
          sourceThreadId: ThreadId.make("thread-1"),
          intentRevision: FactoryIntentRevision.make(1),
          protectionLevel: "project_standard",
          state: "current",
          supersededBy: null,
          conflictGroupKey: null,
          decidedAtMs: NonNegativeInt.make(1_000),
        });
        yield* retrieval.indexDecision({
          decisionId: restrictedId,
          projectId: PROJECT_ALPHA,
          ownerId: ownerAlpha,
          rationale: TrimmedNonEmptyString.make("Restricted incident key rotation"),
          alternativesConsidered: ["Manual"],
          scopeKeys: ["security"],
          sourceThreadId: ThreadId.make("thread-2"),
          intentRevision: FactoryIntentRevision.make(2),
          protectionLevel: "project_restricted",
          state: "current",
          supersededBy: null,
          conflictGroupKey: null,
          decidedAtMs: NonNegativeInt.make(2_000),
        });

        // PM sees standard only.
        const pmList = yield* rpc.retrieveDecisions(
          { projectId: PROJECT_ALPHA },
          makeSession(pmAlpha),
        );
        assert.deepStrictEqual(
          pmList.currentDecisions.map((d) => d.decisionId),
          [stdId],
        );

        // Owner sees both standard and restricted.
        const ownerList = yield* rpc.retrieveDecisions(
          { projectId: PROJECT_ALPHA },
          makeSession(ownerAlpha),
        );
        assert.deepStrictEqual(
          ownerList.currentDecisions.map((d) => d.decisionId),
          [stdId, restrictedId],
        );

        // Cross-project outsider & MCP client are rejected.
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              rpc.retrieveDecisions({ projectId: PROJECT_ALPHA }, makeSession(ownerBeta)),
            ),
          ),
        );
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              rpc.retrieveDecisions({ projectId: PROJECT_ALPHA }, makeSession(MCP_CLIENT_SUBJECT)),
            ),
          ),
        );

        // PM cannot change protection, toggle retrieval, or delete decisions.
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              rpc.setDecisionProtection(
                {
                  projectId: PROJECT_ALPHA,
                  decisionId: stdId,
                  protectionLevel: "project_restricted",
                },
                makeSession(pmAlpha),
              ),
            ),
          ),
        );
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              rpc.setProjectRetrievalEnabled(
                { projectId: PROJECT_ALPHA, enabled: false },
                makeSession(pmAlpha),
              ),
            ),
          ),
        );
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              rpc.deleteDecisionFromMemory(
                {
                  projectId: PROJECT_ALPHA,
                  decisionId: stdId,
                  reason: TrimmedNonEmptyString.make("Unauthorized purge"),
                },
                makeSession(pmAlpha),
              ),
            ),
          ),
        );

        // Owner can change protection level.
        const protectedRes = yield* rpc.setDecisionProtection(
          {
            projectId: PROJECT_ALPHA,
            decisionId: stdId,
            protectionLevel: "project_restricted",
          },
          makeSession(ownerAlpha),
        );
        assert.strictEqual(protectedRes.decision.protectionLevel, "project_restricted");

        // Owner can disable & re-enable project retrieval without data loss.
        const disabled = yield* rpc.setProjectRetrievalEnabled(
          { projectId: PROJECT_ALPHA, enabled: false },
          makeSession(ownerAlpha),
        );
        assert.isFalse(disabled.enabled);

        const whileDisabled = yield* rpc.retrieveDecisions(
          { projectId: PROJECT_ALPHA },
          makeSession(ownerAlpha),
        );
        assert.isFalse(whileDisabled.retrievalEnabled);
        assert.strictEqual(whileDisabled.currentDecisions.length, 0);

        yield* rpc.setProjectRetrievalEnabled(
          { projectId: PROJECT_ALPHA, enabled: true },
          makeSession(ownerAlpha),
        );

        // Owner can purge a decision cleanly.
        const deleted = yield* rpc.deleteDecisionFromMemory(
          {
            projectId: PROJECT_ALPHA,
            decisionId: restrictedId,
            reason: TrimmedNonEmptyString.make("Retention cleanup"),
          },
          makeSession(ownerAlpha),
        );
        assert.isTrue(deleted.purged);
        assert.strictEqual(deleted.purgedIndexCount, 2);
        assert.strictEqual(deleted.purgedAtMs, 9_000);

        const afterDelete = yield* rpc.retrieveDecisions(
          { projectId: PROJECT_ALPHA },
          makeSession(ownerAlpha),
        );
        assert.deepStrictEqual(
          afterDelete.currentDecisions.map((d) => d.decisionId),
          [stdId],
        );

        // Verify direct makeMemoryRpcHandlers constructor and default layer export cleanly.
        const directHandlers = yield* makeMemoryRpcHandlers();
        const directList = yield* directHandlers.retrieveDecisions(
          { projectId: PROJECT_ALPHA },
          makeSession(ownerAlpha),
        );
        assert.strictEqual(directList.currentDecisions.length, 1);
        assert.isDefined(memoryRpcLayer);
      }).pipe(Effect.provide(testLayer));
    },
  );
});
