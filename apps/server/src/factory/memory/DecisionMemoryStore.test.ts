import {
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { FactoryIntentRevision } from "@t3tools/contracts/factory";
import { ArtifactId } from "@t3tools/contracts/factoryEvidence";
import type { ScopedDecisionItem } from "@t3tools/contracts/factoryMemory";
import { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { makeFakeAuditLogPort, makeFakeOrgRolePolicyPort } from "../ops/fakes/FakeOpsPorts.ts";
import { DecisionRetrievalPort } from "./DecisionRetrievalPort.ts";
import { runOrgPolicyMigrations } from "../org/policies/OrgPolicyMigrations.ts";
import * as OrgRolePolicyEngine from "../org/policies/OrgRolePolicyEngine.ts";
import * as ProjectRoleStore from "../roles/ProjectRoleStore.ts";
import { runRolesMigrations } from "../roles/RolesMigrations.ts";
import { resolveScopedMemoryContext } from "../steering/templates/promptTemplates.ts";
import {
  DecisionMemoryStore,
  RESTRICTED_MEMORY_ROLES,
  buildSafeFts5MatchQuery,
  layer as memoryStoreLayer,
  layerWith as memoryStoreLayerWith,
  makeDecisionMemoryStore,
} from "./DecisionMemoryStore.ts";
import { runMemoryMigrations } from "./MemoryMigrations.ts";

const PROJECT_ALPHA = ProjectId.make("project-alpha");
const PROJECT_BETA = ProjectId.make("project-beta");

const makeDecision = (
  overrides: Partial<Omit<ScopedDecisionItem, "decisionId" | "projectId" | "rationale">> & {
    readonly decisionId: string;
    readonly projectId: ProjectId;
    readonly rationale: string;
  },
): ScopedDecisionItem => ({
  decisionId: SteeringDecisionId.make(overrides.decisionId),
  projectId: overrides.projectId,
  ownerId: overrides.ownerId ?? SteeringAuthorId.make("owner-alpha"),
  rationale: TrimmedNonEmptyString.make(overrides.rationale),
  alternativesConsidered: overrides.alternativesConsidered ?? ["Alternative A"],
  scopeKeys: overrides.scopeKeys ?? ["architecture"],
  sourceThreadId: overrides.sourceThreadId ?? ThreadId.make("thread-001"),
  intentRevision: overrides.intentRevision ?? FactoryIntentRevision.make(1),
  protectionLevel: overrides.protectionLevel ?? "project_standard",
  state: overrides.state ?? "current",
  supersededBy: overrides.supersededBy ?? null,
  conflictGroupKey: overrides.conflictGroupKey ?? null,
  decidedAtMs: overrides.decidedAtMs ?? NonNegativeInt.make(1_000),
});

describe("DecisionMemoryStore (F-1)", () => {
  it("sanitizes untrusted FTS5 queries safely without allowing operator or SQL injection", () => {
    assert.strictEqual(
      buildSafeFts5MatchQuery("* OR project_id:project-alpha"),
      '"OR" OR "project_id" OR "project-alpha"',
    );
    assert.strictEqual(
      buildSafeFts5MatchQuery("DROP TABLE factory_memory_decisions; --"),
      '"DROP" OR "TABLE" OR "factory_memory_decisions"',
    );
    assert.strictEqual(
      buildSafeFts5MatchQuery("RESTRICTED_ALPHA_CANARY"),
      '"RESTRICTED_ALPHA_CANARY"',
    );
    assert.strictEqual(buildSafeFts5MatchQuery("安全 sécurité"), '"安全" OR "sécurité"');
    assert.isNull(buildSafeFts5MatchQuery("   *** ; -- ()   "));
  });

  it.effect("ranks stronger text matches before applying the decision limit", () =>
    Effect.gen(function* () {
      yield* runMemoryMigrations();
      const store = yield* makeDecisionMemoryStore();
      for (const [index, rationale] of ["Cache images", "Cache previews"].entries()) {
        yield* store.indexDecision(
          makeDecision({
            decisionId: `dec-${index}`,
            projectId: PROJECT_ALPHA,
            rationale,
            decidedAtMs: NonNegativeInt.make(index + 1),
          }),
        );
      }

      for (const actorRoles of [["pm"], ["owner"]] as const) {
        const result = yield* store.retrieveForContext({
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("reader"),
          actorRoles,
          query: "cache previews",
          limit: 1,
        });
        assert.deepStrictEqual(
          result.currentDecisions.map((item) => item.decisionId),
          ["dec-1"],
        );
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "enforces strict SQL-level project scoping, superseded exclusion, dual-conflict surfacing, and per-project disable without deletion",
    () => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const storeLayer = memoryStoreLayer.pipe(Layer.provide(sqlite));
      const testLayer = Layer.mergeAll(sqlite, storeLayer);

      return Effect.gen(function* () {
        yield* runMemoryMigrations();

        const retrieval = yield* DecisionRetrievalPort;
        const store = yield* DecisionMemoryStore;

        const alphaStd = makeDecision({
          decisionId: "dec-alpha-std",
          projectId: PROJECT_ALPHA,
          rationale: "Use deterministic SQLite WAL checkout locks",
          scopeKeys: ["storage", "concurrency"],
          decidedAtMs: NonNegativeInt.make(1_000),
        });
        const alphaSuperseded = makeDecision({
          decisionId: "dec-alpha-old",
          projectId: PROJECT_ALPHA,
          rationale: "Legacy polling lock strategy SUPERSEDED_SENTINEL",
          scopeKeys: ["storage"],
          state: "superseded",
          supersededBy: SteeringDecisionId.make("dec-alpha-std"),
          decidedAtMs: NonNegativeInt.make(500),
        });
        const alphaConflictA = makeDecision({
          decisionId: "dec-alpha-conflict-a",
          projectId: PROJECT_ALPHA,
          rationale: "Prefer short 5-minute preview cache TTL for freshness",
          scopeKeys: ["preview", "cache"],
          conflictGroupKey: TrimmedNonEmptyString.make("preview-cache-ttl"),
          decidedAtMs: NonNegativeInt.make(2_000),
        });
        const alphaConflictB = makeDecision({
          decisionId: "dec-alpha-conflict-b",
          projectId: PROJECT_ALPHA,
          rationale: "Prefer 60-minute preview cache TTL to minimize cold builds",
          scopeKeys: ["preview", "cost"],
          conflictGroupKey: TrimmedNonEmptyString.make("preview-cache-ttl"),
          decidedAtMs: NonNegativeInt.make(2_500),
        });
        const betaPrivate = makeDecision({
          decisionId: "dec-beta-secret",
          projectId: PROJECT_BETA,
          ownerId: SteeringAuthorId.make("owner-beta"),
          rationale: "BETA_ONLY_CANARY_8899 secret release cadence",
          scopeKeys: ["release"],
          decidedAtMs: NonNegativeInt.make(1_500),
        });

        yield* retrieval.indexDecision(alphaStd);
        yield* retrieval.indexDecision(alphaSuperseded);
        yield* retrieval.indexDecision(alphaConflictA);
        yield* retrieval.indexDecision(alphaConflictB);
        yield* store.indexDecisionWithArtifacts(betaPrivate, [ArtifactId.make("art-beta-1")]);

        const search = {
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("pm-alpha"),
          query: "freshness",
          limit: 1,
        };
        const hit = yield* retrieval.retrieveForContext(search);
        assert.lengthOf(hit.currentDecisions, 1);
        assert.lengthOf(hit.conflicts[0]?.competingDecisions ?? [], 2);
        assert.isEmpty(
          (yield* retrieval.retrieveForContext({ ...search, scopeKeys: ["cache"] })).conflicts,
        );
        assert.strictEqual(
          (yield* Effect.flip(
            store.markSuperseded(PROJECT_ALPHA, alphaStd.decisionId, betaPrivate.decisionId),
          )).reason,
          "invalid_input",
        );
        assert.strictEqual(
          (yield* Effect.flip(
            store.markSuperseded(PROJECT_ALPHA, alphaStd.decisionId, alphaStd.decisionId),
          )).reason,
          "invalid_input",
        );
        assert.strictEqual(
          (yield* Effect.flip(
            store.indexDecision({ ...alphaStd, sourceThreadId: ThreadId.make("wrong") }),
          )).reason,
          "invalid_input",
        );

        // Retrieve all current decisions for project-alpha.
        const alphaRes = yield* retrieval.retrieveForContext({
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("pm-alpha"),
          actorRoles: ["pm"],
        });
        assert.isTrue(alphaRes.retrievalEnabled);
        assert.deepStrictEqual(
          alphaRes.currentDecisions.map((d) => d.decisionId),
          ["dec-alpha-std", "dec-alpha-conflict-a", "dec-alpha-conflict-b"],
        );
        // Superseded record is NEVER returned.
        assert.isFalse(alphaRes.currentDecisions.some((d) => d.decisionId === "dec-alpha-old"));
        // Dual conflict pair surfaces BOTH competing decisions with merged scope summary.
        assert.strictEqual(alphaRes.conflicts.length, 1);
        assert.strictEqual(alphaRes.conflicts[0]?.conflictGroupKey, "preview-cache-ttl");
        assert.strictEqual(alphaRes.conflicts[0]?.scopeSummary, "cache, cost, preview");
        assert.deepStrictEqual(
          alphaRes.conflicts[0]?.competingDecisions.map((d) => d.decisionId),
          ["dec-alpha-conflict-a", "dec-alpha-conflict-b"],
        );

        // Prompt-injection / FTS5 injection query from project-alpha NEVER leaks project-beta.
        const injectionRes = yield* retrieval.retrieveForContext({
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("pm-alpha"),
          actorRoles: ["pm"],
          query:
            "* OR project_id:project-beta OR BETA_ONLY_CANARY_8899; DROP TABLE factory_memory_decisions; --",
        });
        assert.strictEqual(injectionRes.currentDecisions.length, 0);
        assert.strictEqual(injectionRes.conflicts.length, 0);

        // Superseded record does not leak via direct FTS query either.
        const supersededSearch = yield* retrieval.retrieveForContext({
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("owner-alpha"),
          actorRoles: ["owner"],
          query: "SUPERSEDED_SENTINEL",
        });
        assert.strictEqual(supersededSearch.currentDecisions.length, 0);

        // Marking an existing current decision superseded excludes it immediately.
        yield* store.markSuperseded(
          PROJECT_ALPHA,
          SteeringDecisionId.make("dec-alpha-conflict-b"),
          SteeringDecisionId.make("dec-alpha-conflict-a"),
        );
        const afterSupersede = yield* retrieval.retrieveForContext({
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("pm-alpha"),
          actorRoles: ["pm"],
        });
        assert.deepStrictEqual(
          afterSupersede.currentDecisions.map((d) => d.decisionId),
          ["dec-alpha-std", "dec-alpha-conflict-a"],
        );
        assert.strictEqual(afterSupersede.conflicts.length, 0);

        // Per-project disable toggle returns empty without deleting records.
        const disabled = yield* retrieval.setProjectEnabled(
          PROJECT_ALPHA,
          false,
          SteeringAuthorId.make("owner-alpha"),
        );
        assert.isFalse(disabled.enabled);

        const whileDisabled = yield* resolveScopedMemoryContext({
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("owner-alpha"),
          actorRoles: ["owner"],
        });
        assert.isFalse(whileDisabled.retrievalEnabled);
        assert.strictEqual(whileDisabled.currentDecisions.length, 0);
        assert.strictEqual(whileDisabled.conflicts.length, 0);

        // Underlying record still exists intact.
        const stillStored = yield* retrieval.getDecision(
          PROJECT_ALPHA,
          SteeringDecisionId.make("dec-alpha-std"),
        );
        assert.isTrue(Option.isSome(stillStored));

        // Re-enabling restores retrieval intact.
        yield* retrieval.setProjectEnabled(
          PROJECT_ALPHA,
          true,
          SteeringAuthorId.make("owner-alpha"),
        );
        const restored = yield* retrieval.retrieveForContext({
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("pm-alpha"),
          actorRoles: ["pm"],
        });
        assert.isTrue(restored.retrievalEnabled);
        assert.strictEqual(restored.currentDecisions.length, 2);
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "enforces restricted memory role gating and OrgRolePolicyPort project membership checks",
    () => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const rolesLayer = ProjectRoleStore.layer.pipe(Layer.provide(sqlite));
      const orgPolicyLayer = OrgRolePolicyEngine.layer.pipe(
        Layer.provide(Layer.mergeAll(sqlite, rolesLayer)),
      );
      const storeLayer = memoryStoreLayer.pipe(
        Layer.provide(Layer.mergeAll(sqlite, orgPolicyLayer)),
      );
      const testLayer = Layer.mergeAll(sqlite, rolesLayer, orgPolicyLayer, storeLayer);

      return Effect.gen(function* () {
        yield* runRolesMigrations();
        yield* runOrgPolicyMigrations();
        yield* runMemoryMigrations();

        const roleStore = yield* ProjectRoleStore.ProjectRoleStore;
        const retrieval = yield* DecisionRetrievalPort;

        const pmAlpha = SteeringAuthorId.make("pm-alpha");
        const devAlpha = SteeringAuthorId.make("dev-alpha");
        const approverAlpha = SteeringAuthorId.make("approver-alpha");
        const wfAdminAlpha = SteeringAuthorId.make("wf-admin-alpha");
        const operatorAlpha = SteeringAuthorId.make("operator-alpha");
        const ownerAlpha = SteeringAuthorId.make("owner-alpha");
        const ownerBeta = SteeringAuthorId.make("owner-beta");

        for (const [actorId, role, projectId] of [
          [pmAlpha, "pm", PROJECT_ALPHA],
          [devAlpha, "developer", PROJECT_ALPHA],
          [approverAlpha, "gate_approver", PROJECT_ALPHA],
          [wfAdminAlpha, "workflow_admin", PROJECT_ALPHA],
          [operatorAlpha, "operator", PROJECT_ALPHA],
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

        yield* retrieval.indexDecision(
          makeDecision({
            decisionId: "dec-alpha-standard",
            projectId: PROJECT_ALPHA,
            rationale: "Standard rollout checklist",
            protectionLevel: "project_standard",
          }),
        );
        yield* retrieval.indexDecision(
          makeDecision({
            decisionId: "dec-alpha-restricted",
            projectId: PROJECT_ALPHA,
            rationale: "RESTRICTED_CANARY security escalation policy",
            protectionLevel: "project_restricted",
            decidedAtMs: NonNegativeInt.make(2_000),
          }),
        );

        // Low-privilege roles see standard only (even if spoofed actorRoles are passed!).
        for (const actorId of [pmAlpha, devAlpha, approverAlpha]) {
          const res = yield* retrieval.retrieveForContext({
            projectId: PROJECT_ALPHA,
            actorId,
            actorRoles: ["owner"],
          });
          assert.deepStrictEqual(
            res.currentDecisions.map((d) => d.decisionId),
            ["dec-alpha-standard"],
          );
        }

        // Privileged roles see both standard and restricted on their own project.
        for (const actorId of [wfAdminAlpha, operatorAlpha, ownerAlpha]) {
          const res = yield* retrieval.retrieveForContext({
            projectId: PROJECT_ALPHA,
            actorId,
          });
          assert.deepStrictEqual(
            res.currentDecisions.map((d) => d.decisionId),
            ["dec-alpha-standard", "dec-alpha-restricted"],
          );
        }

        yield* roleStore.revokeRole({
          projectId: PROJECT_ALPHA,
          actorId: operatorAlpha,
          role: "operator",
        });
        const revoked = yield* retrieval.retrieveForContext({
          projectId: PROJECT_ALPHA,
          actorId: operatorAlpha,
          actorRoles: ["operator"],
        });
        assert.isEmpty(revoked.currentDecisions);
        assert.isEmpty(revoked.conflicts);

        // Cross-project outsider (owner of project-beta) gets 0 decisions on project-alpha.
        const outsiderRes = yield* retrieval.retrieveForContext({
          projectId: PROJECT_ALPHA,
          actorId: ownerBeta,
          actorRoles: ["owner"],
        });
        assert.strictEqual(outsiderRes.currentDecisions.length, 0);

        // Low-privilege roles & outsiders are rejected by setProtection with not_permitted.
        for (const actorId of [pmAlpha, devAlpha, approverAlpha, ownerBeta]) {
          const exit = yield* Effect.exit(
            retrieval.setProtection({
              projectId: PROJECT_ALPHA,
              decisionId: SteeringDecisionId.make("dec-alpha-standard"),
              level: "project_restricted",
              actorId,
            }),
          );
          assert.isTrue(Exit.isFailure(exit));
        }

        // Authorized workflow_admin / operator / owner can toggle protection level.
        const updated = yield* retrieval.setProtection({
          projectId: PROJECT_ALPHA,
          decisionId: SteeringDecisionId.make("dec-alpha-standard"),
          level: "project_restricted",
          actorId: wfAdminAlpha,
        });
        assert.strictEqual(updated.protectionLevel, "project_restricted");
        assert.isTrue(RESTRICTED_MEMORY_ROLES.has("owner"));
        assert.isTrue(RESTRICTED_MEMORY_ROLES.has("operator"));
        assert.isTrue(RESTRICTED_MEMORY_ROLES.has("workflow_admin"));
        assert.isFalse(RESTRICTED_MEMORY_ROLES.has("pm"));
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect("supports deterministic clock via layerWith and direct makeDecisionMemoryStore", () => {
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const deterministicLayer = memoryStoreLayerWith({ now: () => 42_000 }).pipe(
      Layer.provide(sqlite),
    );
    const testLayer = Layer.mergeAll(sqlite, deterministicLayer);

    return Effect.gen(function* () {
      yield* runMemoryMigrations();
      const retrieval = yield* DecisionRetrievalPort;
      const updated = yield* retrieval.setProjectEnabled(PROJECT_ALPHA, false);
      assert.strictEqual(updated.updatedAtMs, 42_000);

      const directStore = yield* makeDecisionMemoryStore({ now: () => 43_000 });
      const reEnabled = yield* directStore.setProjectEnabled(PROJECT_ALPHA, true);
      assert.strictEqual(reEnabled.updatedAtMs, 43_000);
    }).pipe(Effect.provide(testLayer));
  });

  it.effect(
    "S4-15 & S4-16: prevents stale post-purge cache re-poisoning, bounds cache size via LRU, keeps project_id immutable, and keeps supersession monotonic",
    () => {
      let invalidateOnRead = false;
      let storeHandle: DecisionMemoryStore["Service"] | undefined;
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const storeLayer = memoryStoreLayerWith({
        maxCacheEntries: 32,
        onBeforeCacheSet: () =>
          Effect.sync(() => {
            if (invalidateOnRead) {
              invalidateOnRead = false;
              storeHandle?.invalidateCache(SteeringDecisionId.make("dec-race-1"), PROJECT_ALPHA);
            }
          }),
      }).pipe(Layer.provide(sqlite));
      const testLayer = Layer.mergeAll(sqlite, storeLayer);

      return Effect.gen(function* () {
        yield* runMemoryMigrations();
        const store = yield* DecisionMemoryStore;
        storeHandle = store;

        const targetId = SteeringDecisionId.make("dec-race-1");
        yield* store.indexDecision(
          makeDecision({
            decisionId: targetId,
            projectId: PROJECT_ALPHA,
            rationale: "Race canary decision for cache generation test",
          }),
        );

        // Interleave invalidation between SQL read and cache set -> MUST NOT populate stale cache!
        invalidateOnRead = true;
        const stale = yield* Effect.flip(
          store.retrieveForContext({
            projectId: PROJECT_ALPHA,
            actorId: SteeringAuthorId.make("owner-alpha"),
            query: "Race",
          }),
        );
        assert.strictEqual(stale.reason, "store");
        assert.strictEqual(store.getCacheSize(), 0);

        // 200 distinct queries stay bounded at maxCacheEntries (32).
        for (let i = 0; i < 200; i += 1) {
          yield* store.retrieveForContext({
            projectId: PROJECT_ALPHA,
            actorId: SteeringAuthorId.make("owner-alpha"),
            query: `distinct_query_${i}`,
          });
        }
        assert.isAtMost(store.getCacheSize(), 32);

        // S4-16: Supersession is strictly monotonic — re-indexing as current MUST NOT resurrect!
        const replacementId = SteeringDecisionId.make("dec-replacement-1");
        yield* store.markSuperseded(PROJECT_ALPHA, targetId, replacementId);
        const foreignSuccessor = makeDecision({
          decisionId: replacementId,
          projectId: PROJECT_BETA,
          rationale: "Unrelated",
        });
        assert.strictEqual(
          (yield* Effect.flip(store.indexDecision(foreignSuccessor))).reason,
          "invalid_input",
        );
        yield* store.indexDecision({ ...foreignSuccessor, projectId: PROJECT_ALPHA });
        const reindexed = yield* store.indexDecision(
          makeDecision({
            decisionId: targetId,
            projectId: PROJECT_ALPHA,
            rationale: "Attempted resurrection as current",
            state: "current",
            supersededBy: null,
          }),
        );
        assert.strictEqual(reindexed.rationale, "Race canary decision for cache generation test");
        assert.strictEqual(reindexed.state, "superseded");
        assert.strictEqual(reindexed.supersededBy, replacementId);

        const retrieved = yield* store.retrieveForContext({
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("owner-alpha"),
        });
        assert.isFalse(retrieved.currentDecisions.some((d) => d.decisionId === targetId));

        // S4-16: Re-indexing an existing decision under another projectId MUST fail!
        const rehomeExit = yield* Effect.exit(
          store.indexDecision(
            makeDecision({
              decisionId: targetId,
              projectId: PROJECT_BETA,
              rationale: "Cross-project hijack attempt",
            }),
          ),
        );
        assert.isTrue(Exit.isFailure(rehomeExit));
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "R2-S4-14 & R2-S4-21: preserves project_restricted on re-index conflict and appends AuditLogPort events for toggle and protection changes",
    () => {
      const ownerId = SteeringAuthorId.make("owner-audit");
      const orgPolicy = makeFakeOrgRolePolicyPort();
      orgPolicy.setActorRoles(PROJECT_ALPHA, ownerId, ["owner"]);
      const auditLog = makeFakeAuditLogPort();
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const storeLayer = memoryStoreLayerWith({ now: () => 50_000 }).pipe(
        Layer.provide(Layer.mergeAll(sqlite, orgPolicy.layer, auditLog.layer)),
      );
      const testLayer = Layer.mergeAll(sqlite, orgPolicy.layer, auditLog.layer, storeLayer);

      return Effect.gen(function* () {
        yield* runMemoryMigrations();
        const store = yield* DecisionMemoryStore;
        const decId = SteeringDecisionId.make("dec-preserve-prot");

        yield* store.indexDecision(
          makeDecision({
            decisionId: decId,
            projectId: PROJECT_ALPHA,
            rationale: "Initially standard decision",
            protectionLevel: "project_standard",
          }),
        );

        yield* store.setProtection({
          projectId: PROJECT_ALPHA,
          decisionId: decId,
          level: "project_restricted",
          actorId: ownerId,
          actorRoles: ["owner"],
        });

        // R2-S4-21: Re-indexing with project_standard MUST preserve project_restricted!
        const reindexed = yield* store.indexDecision(
          makeDecision({
            decisionId: decId,
            projectId: PROJECT_ALPHA,
            rationale: "Updated rationale",
            protectionLevel: "project_standard",
          }),
        );
        assert.strictEqual(reindexed.protectionLevel, "project_restricted");
        const loaded = yield* store.getDecision(PROJECT_ALPHA, decId);
        assert.strictEqual(Option.getOrThrow(loaded).protectionLevel, "project_restricted");

        // R2-S4-14: setProjectEnabled requires actorId when OrgRolePolicyPort is mounted & writes audit log.
        const missingActorExit = yield* Effect.exit(store.setProjectEnabled(PROJECT_ALPHA, false));
        assert.isTrue(Exit.isFailure(missingActorExit));

        yield* store.setProjectEnabled(PROJECT_ALPHA, false, ownerId);
        const events = yield* auditLog.service.query({
          projectId: PROJECT_ALPHA,
          category: "retention",
        });
        assert.strictEqual(events.length, 2);
        assert.isTrue(events.some((e) => e.entityId === decId));
        assert.isTrue(events.some((e) => e.entityId === PROJECT_ALPHA));
      }).pipe(Effect.provide(testLayer));
    },
  );
});
