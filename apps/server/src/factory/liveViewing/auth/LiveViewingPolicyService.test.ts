import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import {
  type FactoryLiveViewingError,
  type FactoryLiveViewingErrorReason,
  MediaGrantId,
} from "@t3tools/contracts/factoryLiveViewing";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { makeFakeProjectRoleStore } from "../../fleet/fakes/FakeFleetPorts.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { makeFakeAuditLogPort, makeFakeOrgRolePolicyPort } from "../../ops/fakes/FakeOpsPorts.ts";
import { OrgRolePolicyPort } from "../../org/policies/OrgRolePolicyPort.ts";
import {
  DEFAULT_MEDIA_GRANT_TTL_MS,
  LiveViewingPolicyPort,
  type LiveViewingRevocationEvent,
  MAX_MEDIA_GRANT_TTL_MS,
} from "../ports/LiveViewingPolicyPort.ts";
import { runLiveViewingAuthMigrations } from "./LiveViewingAuthMigrations.ts";
import {
  LIVE_VIEWING_ADMIN_ROLES,
  LiveViewingPolicyService,
  type LiveViewingPolicyServiceOptions,
  layer,
  layerWith,
  makeLiveViewingPolicyService,
} from "./LiveViewingPolicyService.ts";

const PROJECT_A = ProjectId.make("proj-lv-alpha");
const PROJECT_B = ProjectId.make("proj-lv-beta");
const RUN_1 = FactoryRunId.make("run-lv-1");
const RUN_2 = FactoryRunId.make("run-lv-2");
const OWNER = SteeringAuthorId.make("owner:alice");
const OPERATOR = SteeringAuthorId.make("operator:dan");
const WORKFLOW_ADMIN = SteeringAuthorId.make("wfadmin:erin");
const PM = SteeringAuthorId.make("pm:frank");
const DEV = SteeringAuthorId.make("dev:grace");
const APPROVER = SteeringAuthorId.make("approver:heidi");
const VIEWER_A = SteeringAuthorId.make("viewer:bob");
const VIEWER_B = SteeringAuthorId.make("viewer:carol");

const assertLiveViewingFailure = (
  exit: Exit.Exit<unknown, unknown>,
  expectedReason: FactoryLiveViewingErrorReason,
) => {
  assert.isTrue(Exit.isFailure(exit));
  if (Exit.isFailure(exit)) {
    const firstReason = exit.cause.reasons[0];
    assert.isDefined(firstReason);
    assert.strictEqual(firstReason?._tag, "Fail");
    if (firstReason?._tag === "Fail") {
      const error = firstReason.error as FactoryLiveViewingError;
      assert.strictEqual(error._tag, "FactoryLiveViewingError");
      assert.strictEqual(error.reason, expectedReason);
    }
  }
};

const makeSqlitePolicyLayer = (options?: LiveViewingPolicyServiceOptions) => {
  const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const migratedSqlite = Layer.effectDiscard(runLiveViewingAuthMigrations()).pipe(
    Layer.provideMerge(sqliteLayer),
  );
  const policyLayer = layerWith({
    allowMissingRolePolicyForTests: true,
    ...options,
  });
  return policyLayer.pipe(Layer.provideMerge(migratedSqlite));
};

describe("LiveViewingPolicyService (LV-1 & LV-5)", () => {
  it.effect("does not issue a grant across project disable or viewer revocation", () =>
    Effect.gen(function* () {
      const policy = yield* LiveViewingPolicyPort;
      const sql = yield* SqlClient.SqlClient;
      const viewer = { projectId: PROJECT_A, runId: RUN_1, viewerId: VIEWER_A };
      const owner = { projectId: PROJECT_A, actorId: OWNER, actorRoles: ["owner"] } as const;
      yield* policy.grantRunViewerAccess({ ...viewer, grantedBy: OWNER });
      const outcomes = [];
      for (const disable of [true, false]) {
        yield* policy.setProjectEnabled({ ...owner, enabled: true });
        const checking = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const issuing = yield* policy.issueMediaGrant({ ...viewer, networkPath: "local" }).pipe(
          Effect.provideService(ProjectRolePort, {
            ...makeFakeProjectRoleStore().service,
            canAccessProject: () =>
              Deferred.succeed(checking, undefined).pipe(
                Effect.andThen(Deferred.await(finish)),
                Effect.as(true),
              ),
          }),
          Effect.exit,
          Effect.forkChild,
        );
        yield* Deferred.await(checking);
        if (disable) yield* policy.setProjectEnabled({ ...owner, enabled: false });
        else yield* policy.revokeViewer({ ...owner, ...viewer });
        yield* Deferred.succeed(finish, undefined);
        outcomes.push(yield* Fiber.join(issuing));
      }
      assert.deepStrictEqual(outcomes.map(Exit.isFailure), [true, true]);
      assertLiveViewingFailure(outcomes[0]!, "disabled_by_project");
      assertLiveViewingFailure(outcomes[1]!, "viewer_not_authorized_for_run");
      assert.deepStrictEqual(
        yield* sql`SELECT grant_id FROM factory_live_viewing_media_grants`,
        [],
      );
    }).pipe(Effect.provide(makeSqlitePolicyLayer())),
  );

  it.effect(
    "LV-5: defaults to off per project without a DB row, enforces admin-only toggle, and refuses grant issuance while disabled",
    () =>
      Effect.gen(function* () {
        const policy = yield* LiveViewingPolicyPort;

        // Off by default for any project with no persisted row.
        const defaultA = yield* policy.getProjectSetting(PROJECT_A);
        const defaultB = yield* policy.getProjectSetting(PROJECT_B);
        assert.deepStrictEqual(defaultA, {
          projectId: PROJECT_A,
          enabled: false,
          updatedBy: null,
          updatedAtMs: 0,
        });
        assert.strictEqual(defaultB.enabled, false);

        // Authorized viewer still cannot get a media grant while project is disabled.
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          grantedBy: OWNER,
          grantedAtMs: 1_000,
        });
        assertLiveViewingFailure(
          yield* Effect.exit(
            policy.issueMediaGrant({
              projectId: PROJECT_A,
              runId: RUN_1,
              viewerId: VIEWER_A,
              networkPath: "local",
              nowMs: 1_100,
            }),
          ),
          "disabled_by_project",
        );

        // Non-admin roles (pm, developer, gate_approver, empty) are refused with unauthorized.
        const nonAdminCases: ReadonlyArray<{
          readonly actorId: SteeringAuthorId;
          readonly roles: ReadonlyArray<FactoryProjectRole>;
        }> = [
          { actorId: PM, roles: ["pm"] },
          { actorId: DEV, roles: ["developer"] },
          { actorId: APPROVER, roles: ["gate_approver"] },
          { actorId: VIEWER_A, roles: [] },
        ];
        for (const testCase of nonAdminCases) {
          assertLiveViewingFailure(
            yield* Effect.exit(
              policy.setProjectEnabled({
                projectId: PROJECT_A,
                enabled: true,
                actorId: testCase.actorId,
                actorRoles: testCase.roles,
                nowMs: 1_200,
              }),
            ),
            "unauthorized",
          );
        }

        // All 3 admin roles (owner, operator, workflow_admin) can toggle project setting.
        assert.deepStrictEqual(
          [...LIVE_VIEWING_ADMIN_ROLES].toSorted((a, b) => a.localeCompare(b)),
          ["operator", "owner", "workflow_admin"],
        );
        const enabledByOwner = yield* policy.setProjectEnabled({
          projectId: PROJECT_A,
          enabled: true,
          actorId: OWNER,
          actorRoles: ["owner"],
          nowMs: 2_000,
        });
        assert.strictEqual(enabledByOwner.setting.enabled, true);
        assert.strictEqual(enabledByOwner.setting.updatedBy, OWNER);
        assert.strictEqual(enabledByOwner.setting.updatedAtMs, 2_000);
        assert.strictEqual(enabledByOwner.terminatedSessionCount, 0);

        // Per-project isolation: PROJECT_B stays off.
        assert.strictEqual((yield* policy.getProjectSetting(PROJECT_B)).enabled, false);

        const toggledByOperator = yield* policy.setProjectEnabled({
          projectId: PROJECT_A,
          enabled: false,
          actorId: OPERATOR,
          actorRoles: ["operator"],
          nowMs: 2_100,
        });
        assert.strictEqual(toggledByOperator.setting.enabled, false);
        assert.strictEqual(toggledByOperator.setting.updatedBy, OPERATOR);

        const toggledByWfAdmin = yield* policy.setProjectEnabled({
          projectId: PROJECT_A,
          enabled: true,
          actorId: WORKFLOW_ADMIN,
          actorRoles: ["workflow_admin"],
          nowMs: 2_200,
        });
        assert.strictEqual(toggledByWfAdmin.setting.enabled, true);
        assert.strictEqual(toggledByWfAdmin.setting.updatedBy, WORKFLOW_ADMIN);
      }).pipe(Effect.provide(makeSqlitePolicyLayer())),
  );

  it.effect(
    "LV-1 & LV-5: consults optional OrgRolePolicyPort and AuditLogPort to block role spoofing and cross-project viewer leaks",
    () => {
      const orgRoles = makeFakeOrgRolePolicyPort();
      orgRoles.setActorRoles(PROJECT_A, OWNER, ["owner"]);
      orgRoles.setActorRoles(PROJECT_A, PM, ["pm"]);
      orgRoles.setActorRoles(PROJECT_A, VIEWER_A, ["pm"]);
      orgRoles.setActorRoles(PROJECT_B, VIEWER_B, ["owner"]);

      const auditLog = makeFakeAuditLogPort();
      const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
      const migratedSqlite = Layer.effectDiscard(runLiveViewingAuthMigrations()).pipe(
        Layer.provideMerge(sqliteLayer),
      );
      const envLayer = layerWith().pipe(
        Layer.provideMerge(Layer.mergeAll(migratedSqlite, orgRoles.layer, auditLog.layer)),
      );

      return Effect.gen(function* () {
        const policy = yield* LiveViewingPolicyPort;

        // Spoofing actorRoles: ["owner"] fails when OrgRolePolicyPort says PM is only a "pm".
        assertLiveViewingFailure(
          yield* Effect.exit(
            policy.setProjectEnabled({
              projectId: PROJECT_A,
              enabled: true,
              actorId: PM,
              actorRoles: ["owner"],
              nowMs: 3_000,
            }),
          ),
          "unauthorized",
        );

        // Cross-project owner (owner on PROJECT_B only) cannot enable PROJECT_A.
        assertLiveViewingFailure(
          yield* Effect.exit(
            policy.setProjectEnabled({
              projectId: PROJECT_A,
              enabled: true,
              actorId: VIEWER_B,
              actorRoles: ["owner"],
              nowMs: 3_050,
            }),
          ),
          "unauthorized",
        );

        // True owner of PROJECT_A succeeds.
        yield* policy.setProjectEnabled({
          projectId: PROJECT_A,
          enabled: true,
          actorId: OWNER,
          nowMs: 3_100,
        });

        // Even if a run viewer row exists for VIEWER_B (member of PROJECT_B only),
        // OrgRolePolicyPort prevents cross-project viewer authorization and grant issuance.
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          grantedBy: OWNER,
          grantedAtMs: 3_150,
        });
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_B,
          grantedBy: OWNER,
          grantedAtMs: 3_150,
        });

        assert.isTrue(
          yield* policy.isViewerAuthorizedForRun({
            projectId: PROJECT_A,
            runId: RUN_1,
            viewerId: VIEWER_A,
          }),
        );
        assert.isFalse(
          yield* policy.isViewerAuthorizedForRun({
            projectId: PROJECT_A,
            runId: RUN_1,
            viewerId: VIEWER_B,
          }),
        );

        assertLiveViewingFailure(
          yield* Effect.exit(
            policy.issueMediaGrant({
              projectId: PROJECT_A,
              runId: RUN_1,
              viewerId: VIEWER_B,
              networkPath: "local",
              nowMs: 3_200,
            }),
          ),
          "viewer_not_authorized_for_run",
        );

        const shortGrant = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          networkPath: "local",
          ttlMs: 10,
        });
        const roles = yield* OrgRolePolicyPort;
        const delayed = yield* policy
          .validateAndConsumeGrant({
            grantId: shortGrant.grantId,
            accessToken: shortGrant.accessToken,
          })
          .pipe(
            Effect.provideService(OrgRolePolicyPort, {
              ...roles,
              authorize: (input) =>
                roles.authorize(input).pipe(Effect.tap(() => TestClock.adjust(10))),
            }),
            Effect.exit,
          );
        assertLiveViewingFailure(delayed, "grant_expired");

        // VIEWER_A (member of PROJECT_A) can obtain a grant, but if removed from PROJECT_A
        // before consumption, validateAndConsumeGrant rejects with grant_revoked.
        const grantA = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          networkPath: "local",
          nowMs: 3_250,
        });
        assert.strictEqual(grantA.viewerOnly, true);

        orgRoles.setActorRoles(PROJECT_A, VIEWER_A, []);
        assertLiveViewingFailure(
          yield* Effect.exit(
            policy.validateAndConsumeGrant({
              grantId: grantA.grantId,
              accessToken: grantA.accessToken,
              nowMs: 3_300,
            }),
          ),
          "grant_revoked",
        );

        // Audit log received the project toggle event and contains no plaintext token.
        const auditRecords = yield* auditLog.service.query({ projectId: PROJECT_A });
        assert.strictEqual(auditRecords.length, 1);
        assert.notInclude(auditRecords[0]?.summary ?? "", grantA.accessToken);
      }).pipe(Effect.provide(envLayer));
    },
  );

  it.effect(
    "LV-1 & LV-5: consults optional ProjectRolePort when OrgRolePolicyPort is absent",
    () => {
      const projectRoles = makeFakeProjectRoleStore();
      const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
      const migratedSqlite = Layer.effectDiscard(runLiveViewingAuthMigrations()).pipe(
        Layer.provideMerge(sqliteLayer),
      );
      const projectRoleLayer = Layer.succeed(ProjectRolePort, projectRoles.service);
      const envLayer = layerWith().pipe(
        Layer.provideMerge(Layer.mergeAll(migratedSqlite, projectRoleLayer)),
      );

      return Effect.gen(function* () {
        const policy = yield* LiveViewingPolicyPort;

        yield* projectRoles.service.setRole({
          projectId: PROJECT_A,
          actorId: OWNER,
          role: "owner",
        });
        yield* projectRoles.service.setRole({
          projectId: PROJECT_A,
          actorId: DEV,
          role: "developer",
        });
        yield* projectRoles.service.setRole({
          projectId: PROJECT_B,
          actorId: VIEWER_B,
          role: "owner",
        });

        // Developer on PROJECT_A cannot toggle live viewing.
        assertLiveViewingFailure(
          yield* Effect.exit(
            policy.setProjectEnabled({
              projectId: PROJECT_A,
              enabled: true,
              actorId: DEV,
              nowMs: 4_000,
            }),
          ),
          "unauthorized",
        );

        // Owner on PROJECT_A can enable live viewing.
        yield* policy.setProjectEnabled({
          projectId: PROJECT_A,
          enabled: true,
          actorId: OWNER,
          nowMs: 4_050,
        });

        // Grant run access to DEV (member of PROJECT_A) and VIEWER_B (member of PROJECT_B only).
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: DEV,
          grantedBy: OWNER,
          grantedAtMs: 4_100,
        });
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_B,
          grantedBy: OWNER,
          grantedAtMs: 4_100,
        });

        assert.isTrue(
          yield* policy.isViewerAuthorizedForRun({
            projectId: PROJECT_A,
            runId: RUN_1,
            viewerId: DEV,
          }),
        );
        assert.isFalse(
          yield* policy.isViewerAuthorizedForRun({
            projectId: PROJECT_A,
            runId: RUN_1,
            viewerId: VIEWER_B,
          }),
        );
      }).pipe(Effect.provide(envLayer));
    },
  );

  it.effect(
    "LV-1: enforces per-run authorization, short-lived TTL bounds, hash-only storage, expiry, tampered token rejection, and concurrent double-consume safety",
    () =>
      Effect.gen(function* () {
        const policy = yield* LiveViewingPolicyPort;
        const sql = yield* SqlClient.SqlClient;

        yield* policy.setProjectEnabled({
          projectId: PROJECT_A,
          enabled: true,
          actorId: OWNER,
          actorRoles: ["owner"],
          nowMs: 10_000,
        });

        // Unauthorized viewer cannot issue a grant.
        assert.isFalse(
          yield* policy.isViewerAuthorizedForRun({
            projectId: PROJECT_A,
            runId: RUN_1,
            viewerId: VIEWER_A,
          }),
        );
        assertLiveViewingFailure(
          yield* Effect.exit(
            policy.issueMediaGrant({
              projectId: PROJECT_A,
              runId: RUN_1,
              viewerId: VIEWER_A,
              networkPath: "local",
              nowMs: 10_100,
            }),
          ),
          "viewer_not_authorized_for_run",
        );

        // Per-run scoping: authorizing RUN_1 does NOT authorize RUN_2.
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          grantedBy: OWNER,
          grantedAtMs: 10_200,
        });
        assert.isTrue(
          yield* policy.isViewerAuthorizedForRun({
            projectId: PROJECT_A,
            runId: RUN_1,
            viewerId: VIEWER_A,
          }),
        );
        assert.isFalse(
          yield* policy.isViewerAuthorizedForRun({
            projectId: PROJECT_A,
            runId: RUN_2,
            viewerId: VIEWER_A,
          }),
        );

        // TTL validation: reject <= 0, > MAX_MEDIA_GRANT_TTL_MS, and non-integers.
        for (const badTtl of [0, -1, MAX_MEDIA_GRANT_TTL_MS + 1, 1.5]) {
          assertLiveViewingFailure(
            yield* Effect.exit(
              policy.issueMediaGrant({
                projectId: PROJECT_A,
                runId: RUN_1,
                viewerId: VIEWER_A,
                networkPath: "local",
                ttlMs: badTtl,
                nowMs: 10_300,
              }),
            ),
            "invalid_input",
          );
        }

        // Default TTL is DEFAULT_MEDIA_GRANT_TTL_MS (60_000).
        const defaultTtlGrant = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          networkPath: "local",
          nowMs: 11_000,
        });
        assert.strictEqual(defaultTtlGrant.viewerOnly, true);
        assert.strictEqual(defaultTtlGrant.issuedAtMs, 11_000);
        assert.strictEqual(defaultTtlGrant.expiresAtMs, 11_000 + DEFAULT_MEDIA_GRANT_TTL_MS);

        // Verify plaintext accessToken is NEVER stored in SQLite — only 64-hex hash.
        const storedRows = yield* sql<{ readonly token_hash_sha256: string }>`
          SELECT token_hash_sha256
          FROM factory_live_viewing_media_grants
          WHERE grant_id = ${defaultTtlGrant.grantId}
        `;
        assert.strictEqual(storedRows.length, 1);
        const storedHash = storedRows[0]?.token_hash_sha256 ?? "";
        assert.match(storedHash, /^[0-9a-f]{64}$/);
        assert.notStrictEqual(storedHash, defaultTtlGrant.accessToken);
        assert.notInclude(storedHash, "lv_tok_");

        // Tampered token and unknown grantId fail with grant_invalid.
        assertLiveViewingFailure(
          yield* Effect.exit(
            policy.validateAndConsumeGrant({
              grantId: MediaGrantId.make("lvg_does_not_exist"),
              accessToken: defaultTtlGrant.accessToken,
              nowMs: 11_100,
            }),
          ),
          "grant_invalid",
        );
        assertLiveViewingFailure(
          yield* Effect.exit(
            policy.validateAndConsumeGrant({
              grantId: defaultTtlGrant.grantId,
              accessToken: `${defaultTtlGrant.accessToken}tampered`,
              nowMs: 11_100,
            }),
          ),
          "grant_invalid",
        );

        // Expired grant fails with grant_expired at exact boundary (nowMs >= expiresAtMs) and cannot be reused.
        const shortGrant = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          networkPath: "relayed",
          ttlMs: 5_000,
          nowMs: 12_000,
        });
        assertLiveViewingFailure(
          yield* Effect.exit(
            policy.validateAndConsumeGrant({
              grantId: shortGrant.grantId,
              accessToken: shortGrant.accessToken,
              nowMs: 17_000,
            }),
          ),
          "grant_expired",
        );
        assertLiveViewingFailure(
          yield* Effect.exit(
            policy.validateAndConsumeGrant({
              grantId: shortGrant.grantId,
              accessToken: shortGrant.accessToken,
              nowMs: 17_500,
            }),
          ),
          "grant_expired",
        );

        // Concurrent double-consume race: 10 parallel fibers try to consume the same valid grant.
        // Exactly 1 succeeds and all 9 others fail with grant_already_used.
        const raceAttempts = yield* Effect.all(
          Array.from({ length: 10 }, (_, idx) =>
            Effect.exit(
              policy.validateAndConsumeGrant({
                grantId: defaultTtlGrant.grantId,
                accessToken: defaultTtlGrant.accessToken,
                nowMs: 11_200 + idx,
              }),
            ),
          ),
          { concurrency: "unbounded" },
        );

        const successes = raceAttempts.filter(Exit.isSuccess);
        const failures = raceAttempts.filter(Exit.isFailure);
        assert.strictEqual(successes.length, 1);
        assert.strictEqual(failures.length, 9);
        if (successes[0] !== undefined) {
          assert.strictEqual(successes[0].value.grantId, defaultTtlGrant.grantId);
          assert.strictEqual(successes[0].value.viewerOnly, true);
          assert.isNotNull(successes[0].value.usedAtMs);
        }
        for (const failure of failures) {
          assertLiveViewingFailure(failure, "grant_already_used");
        }

        // Subsequent sequential replay also fails with grant_already_used.
        assertLiveViewingFailure(
          yield* Effect.exit(
            policy.validateAndConsumeGrant({
              grantId: defaultTtlGrant.grantId,
              accessToken: defaultTtlGrant.accessToken,
              nowMs: 11_500,
            }),
          ),
          "grant_already_used",
        );
      }).pipe(Effect.provide(makeSqlitePolicyLayer({ hmacSecret: "unit-test-hmac-secret" }))),
  );

  it.effect(
    "LV-1: revokes viewer access (run-scoped and project-scoped), fans out to active subscribers, sums terminated sessions, and logs revocations",
    () =>
      Effect.gen(function* () {
        const policy = yield* LiveViewingPolicyService;

        yield* policy.setProjectEnabled({
          projectId: PROJECT_A,
          enabled: true,
          actorId: OWNER,
          actorRoles: ["owner"],
          nowMs: 20_000,
        });

        // Authorize VIEWER_A on RUN_1 and RUN_2, and VIEWER_B on RUN_1.
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          grantedBy: OWNER,
          grantedAtMs: 20_100,
        });
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_A,
          runId: RUN_2,
          viewerId: VIEWER_A,
          grantedBy: OWNER,
          grantedAtMs: 20_100,
        });
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_B,
          grantedBy: OWNER,
          grantedAtMs: 20_100,
        });

        // Issue grants across runs and viewers.
        const grantARun1 = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          networkPath: "local",
          nowMs: 20_200,
        });
        const grantARun2 = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_2,
          viewerId: VIEWER_A,
          networkPath: "relayed",
          nowMs: 20_200,
        });
        const grantBRun1 = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_B,
          networkPath: "local",
          nowMs: 20_200,
        });

        // Register 3 subscribers; unsubscribe the 3rd before revocation to verify cleanup.
        const receivedBySub1: Array<LiveViewingRevocationEvent> = [];
        const receivedBySub2: Array<LiveViewingRevocationEvent> = [];
        const receivedBySub3: Array<LiveViewingRevocationEvent> = [];

        yield* policy.subscribeRevocations((event) =>
          Effect.sync(() => {
            receivedBySub1.push(event);
            return 2;
          }),
        );
        yield* policy.subscribeRevocations((event) =>
          Effect.sync(() => {
            receivedBySub2.push(event);
            return 1;
          }),
        );
        const unsub3 = yield* policy.subscribeRevocations((event) =>
          Effect.sync(() => {
            receivedBySub3.push(event);
            return 99;
          }),
        );
        unsub3();

        // 1) Run-scoped revocation for VIEWER_A on RUN_1 only.
        const runRevocation = yield* policy.revokeViewer({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          actorId: OWNER,
          reason: "removed_from_run_1",
          nowMs: 21_000,
        });
        assert.strictEqual(runRevocation.projectId, PROJECT_A);
        assert.strictEqual(runRevocation.viewerId, VIEWER_A);
        assert.strictEqual(runRevocation.revokedGrantCount, 1);
        assert.strictEqual(runRevocation.terminatedSessionCount, 3);
        assert.strictEqual(runRevocation.revokedAtMs, 21_000);

        assert.strictEqual(receivedBySub1.length, 1);
        assert.strictEqual(receivedBySub2.length, 1);
        assert.strictEqual(receivedBySub3.length, 0);
        assert.deepStrictEqual(receivedBySub1[0], {
          kind: "viewer_revoked",
          projectId: PROJECT_A,
          viewerId: VIEWER_A,
          runId: RUN_1,
          reason: "removed_from_run_1",
          occurredAtMs: 21_000,
        });

        // VIEWER_A is revoked on RUN_1, still authorized on RUN_2; VIEWER_B unaffected.
        assert.isFalse(
          yield* policy.isViewerAuthorizedForRun({
            projectId: PROJECT_A,
            runId: RUN_1,
            viewerId: VIEWER_A,
          }),
        );
        assert.isTrue(
          yield* policy.isViewerAuthorizedForRun({
            projectId: PROJECT_A,
            runId: RUN_2,
            viewerId: VIEWER_A,
          }),
        );
        assert.isTrue(
          yield* policy.isViewerAuthorizedForRun({
            projectId: PROJECT_A,
            runId: RUN_1,
            viewerId: VIEWER_B,
          }),
        );

        // Pre-revocation grant for RUN_1 fails with grant_revoked.
        assertLiveViewingFailure(
          yield* Effect.exit(
            policy.validateAndConsumeGrant({
              grantId: grantARun1.grantId,
              accessToken: grantARun1.accessToken,
              nowMs: 21_100,
            }),
          ),
          "grant_revoked",
        );

        // Re-granting access for (PROJECT_A, RUN_1, VIEWER_A) re-activates authorization.
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          grantedBy: OWNER,
          grantedAtMs: 21_200,
        });
        assert.isTrue(
          yield* policy.isViewerAuthorizedForRun({
            projectId: PROJECT_A,
            runId: RUN_1,
            viewerId: VIEWER_A,
          }),
        );
        // Old revoked grant stays permanently revoked even after re-granting access.
        assertLiveViewingFailure(
          yield* Effect.exit(
            policy.validateAndConsumeGrant({
              grantId: grantARun1.grantId,
              accessToken: grantARun1.accessToken,
              nowMs: 21_300,
            }),
          ),
          "grant_revoked",
        );

        // 2) Project-wide revocation for VIEWER_A (runId omitted) revokes RUN_1 and RUN_2.
        const projectWideRevocation = yield* policy.revokeViewer({
          projectId: PROJECT_A,
          viewerId: VIEWER_A,
          actorId: OPERATOR,
          nowMs: 22_000,
        });
        assert.strictEqual(projectWideRevocation.revokedGrantCount, 1);
        assert.strictEqual(projectWideRevocation.terminatedSessionCount, 3);
        assert.isFalse(
          yield* policy.isViewerAuthorizedForRun({
            projectId: PROJECT_A,
            runId: RUN_1,
            viewerId: VIEWER_A,
          }),
        );
        assert.isFalse(
          yield* policy.isViewerAuthorizedForRun({
            projectId: PROJECT_A,
            runId: RUN_2,
            viewerId: VIEWER_A,
          }),
        );
        assertLiveViewingFailure(
          yield* Effect.exit(
            policy.validateAndConsumeGrant({
              grantId: grantARun2.grantId,
              accessToken: grantARun2.accessToken,
              nowMs: 22_100,
            }),
          ),
          "grant_revoked",
        );

        // VIEWER_B's grant on RUN_1 still consumes cleanly.
        const consumedB = yield* policy.validateAndConsumeGrant({
          grantId: grantBRun1.grantId,
          accessToken: grantBRun1.accessToken,
          nowMs: 22_200,
        });
        assert.strictEqual(consumedB.viewerId, VIEWER_B);
        assert.strictEqual(consumedB.usedAtMs, 22_200);

        // Revocation log persisted both events with exact counts.
        const log = yield* policy.listRevocationLog(PROJECT_A);
        assert.strictEqual(log.length, 2);
        assert.strictEqual(log[0]?.kind, "viewer_revoked");
        assert.strictEqual(log[0]?.runId, RUN_1);
        assert.strictEqual(log[0]?.reason, "removed_from_run_1");
        assert.strictEqual(log[0]?.revokedGrantCount, 1);
        assert.strictEqual(log[0]?.terminatedSessionCount, 3);
        assert.strictEqual(log[1]?.kind, "viewer_revoked");
        assert.strictEqual(log[1]?.runId, null);
        assert.strictEqual(log[1]?.reason, "viewer_revoked");
        assert.strictEqual(log[1]?.revokedGrantCount, 1);
        assert.strictEqual(log[1]?.terminatedSessionCount, 3);
      }).pipe(Effect.provide(makeSqlitePolicyLayer())),
  );

  it.effect(
    "LV-5: disabling a project atomically revokes unused grants, fans out project_disabled to kill active sessions, and persists revocation log",
    () =>
      Effect.gen(function* () {
        const policy = yield* LiveViewingPolicyService;

        yield* policy.setProjectEnabled({
          projectId: PROJECT_A,
          enabled: true,
          actorId: OWNER,
          actorRoles: ["owner"],
          nowMs: 30_000,
        });
        yield* policy.setProjectEnabled({
          projectId: PROJECT_B,
          enabled: true,
          actorId: OWNER,
          actorRoles: ["owner"],
          nowMs: 30_000,
        });

        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          grantedBy: OWNER,
          grantedAtMs: 30_100,
        });
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_B,
          runId: RUN_1,
          viewerId: VIEWER_B,
          grantedBy: OWNER,
          grantedAtMs: 30_100,
        });

        // Issue two unused grants on PROJECT_A and one on PROJECT_B.
        const grantA1 = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          networkPath: "local",
          nowMs: 30_200,
        });
        const grantA2 = yield* policy.issueMediaGrant({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          networkPath: "relayed",
          nowMs: 30_250,
        });
        const grantB1 = yield* policy.issueMediaGrant({
          projectId: PROJECT_B,
          runId: RUN_1,
          viewerId: VIEWER_B,
          networkPath: "local",
          nowMs: 30_300,
        });

        // Consume grantA1 so only grantA2 is unused; simulate 2 active sessions on PROJECT_A.
        yield* policy.validateAndConsumeGrant({
          grantId: grantA1.grantId,
          accessToken: grantA1.accessToken,
          nowMs: 30_400,
        });

        const events: Array<LiveViewingRevocationEvent> = [];
        yield* policy.subscribeRevocations((event) =>
          Effect.sync(() => {
            events.push(event);
            return event.projectId === PROJECT_A ? 2 : 0;
          }),
        );
        yield* policy.subscribeRevocations((event) =>
          Effect.sync(() => (event.projectId === PROJECT_A ? 1 : 0)),
        );

        // Disable PROJECT_A.
        const disableResult = yield* policy.setProjectEnabled({
          projectId: PROJECT_A,
          enabled: false,
          actorId: OWNER,
          actorRoles: ["owner"],
          nowMs: 31_000,
        });
        assert.strictEqual(disableResult.setting.enabled, false);
        assert.strictEqual(disableResult.terminatedSessionCount, 3);

        assert.strictEqual(events.length, 1);
        assert.deepStrictEqual(events[0], {
          kind: "project_disabled",
          projectId: PROJECT_A,
          viewerId: null,
          runId: null,
          reason: "disabled_by_project",
          occurredAtMs: 31_000,
        });

        // Unused grantA2 fails with disabled_by_project while PROJECT_A is off.
        assertLiveViewingFailure(
          yield* Effect.exit(
            policy.validateAndConsumeGrant({
              grantId: grantA2.grantId,
              accessToken: grantA2.accessToken,
              nowMs: 31_100,
            }),
          ),
          "disabled_by_project",
        );

        // Re-enabling PROJECT_A does NOT resurrect grantA2 — it was atomically revoked on disable.
        yield* policy.setProjectEnabled({
          projectId: PROJECT_A,
          enabled: true,
          actorId: OWNER,
          actorRoles: ["owner"],
          nowMs: 31_200,
        });
        assertLiveViewingFailure(
          yield* Effect.exit(
            policy.validateAndConsumeGrant({
              grantId: grantA2.grantId,
              accessToken: grantA2.accessToken,
              nowMs: 31_300,
            }),
          ),
          "grant_revoked",
        );

        // PROJECT_B remains enabled and grantB1 consumes cleanly.
        const consumedB = yield* policy.validateAndConsumeGrant({
          grantId: grantB1.grantId,
          accessToken: grantB1.accessToken,
          nowMs: 31_400,
        });
        assert.strictEqual(consumedB.projectId, PROJECT_B);

        // Revocation log recorded project_disabled with revoked_grant_count = 1 and terminated_session_count = 3.
        const log = yield* policy.listRevocationLog(PROJECT_A);
        assert.strictEqual(log.length, 1);
        assert.strictEqual(log[0]?.kind, "project_disabled");
        assert.strictEqual(log[0]?.viewerId, null);
        assert.strictEqual(log[0]?.runId, null);
        assert.strictEqual(log[0]?.actorId, OWNER);
        assert.strictEqual(log[0]?.reason, "disabled_by_project");
        assert.strictEqual(log[0]?.revokedGrantCount, 1);
        assert.strictEqual(log[0]?.terminatedSessionCount, 3);
        assert.strictEqual(log[0]?.occurredAtMs, 31_000);
      }).pipe(Effect.provide(makeSqlitePolicyLayer())),
  );

  it.effect(
    "LV-1: verifies grants across service restarts with the same HMAC secret and rejects grants signed under a different key",
    () =>
      Effect.gen(function* () {
        yield* runLiveViewingAuthMigrations();
        const sql = yield* SqlClient.SqlClient;
        const sqlLayer = Layer.succeed(SqlClient.SqlClient, sql);

        const issued = yield* Effect.gen(function* () {
          const policy = yield* LiveViewingPolicyPort;
          yield* policy.setProjectEnabled({
            projectId: PROJECT_A,
            enabled: true,
            actorId: OWNER,
            actorRoles: ["owner"],
            nowMs: 40_000,
          });
          yield* policy.grantRunViewerAccess({
            projectId: PROJECT_A,
            runId: RUN_1,
            viewerId: VIEWER_A,
            grantedBy: OWNER,
            grantedAtMs: 40_050,
          });
          return yield* policy.issueMediaGrant({
            projectId: PROJECT_A,
            runId: RUN_1,
            viewerId: VIEWER_A,
            networkPath: "local",
            nowMs: 40_100,
          });
        }).pipe(
          Effect.provide(
            layerWith({ hmacSecret: "key-alpha", allowMissingRolePolicyForTests: true }).pipe(
              Layer.provide(sqlLayer),
            ),
          ),
        );

        // Different HMAC secret rejects with grant_invalid without consuming the grant.
        const wrongKeyExit = yield* Effect.gen(function* () {
          const policy = yield* LiveViewingPolicyPort;
          return yield* Effect.exit(
            policy.validateAndConsumeGrant({
              grantId: issued.grantId,
              accessToken: issued.accessToken,
              nowMs: 40_200,
            }),
          );
        }).pipe(
          Effect.provide(
            layerWith({ hmacSecret: "key-beta", allowMissingRolePolicyForTests: true }).pipe(
              Layer.provide(sqlLayer),
            ),
          ),
        );
        assertLiveViewingFailure(wrongKeyExit, "grant_invalid");

        // Fresh service instance via makeLiveViewingPolicyService with the matching HMAC secret validates and consumes cleanly.
        const freshService = yield* makeLiveViewingPolicyService({
          hmacSecret: "key-alpha",
          allowMissingRolePolicyForTests: true,
        });
        const consumed = yield* freshService.validateAndConsumeGrant({
          grantId: issued.grantId,
          accessToken: issued.accessToken,
          nowMs: 40_300,
        });
        assert.strictEqual(consumed.grantId, issued.grantId);
        assert.strictEqual(consumed.usedAtMs, 40_300);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "S4-23: production default layer fails closed when neither OrgRolePolicyPort nor ProjectRolePort is provided",
    () => {
      const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
      const migratedSqlite = Layer.effectDiscard(runLiveViewingAuthMigrations()).pipe(
        Layer.provideMerge(sqliteLayer),
      );
      const productionLayer = layer.pipe(Layer.provideMerge(migratedSqlite));

      return Effect.gen(function* () {
        const policy = yield* LiveViewingPolicyPort;
        yield* policy.grantRunViewerAccess({
          projectId: PROJECT_A,
          runId: RUN_1,
          viewerId: VIEWER_A,
          grantedBy: OWNER,
          grantedAtMs: 1_000,
        });

        assertLiveViewingFailure(
          yield* Effect.exit(
            policy.setProjectEnabled({
              projectId: PROJECT_A,
              enabled: true,
              actorId: OWNER,
              actorRoles: ["owner"],
              nowMs: 1_100,
            }),
          ),
          "unauthorized",
        );

        assertLiveViewingFailure(
          yield* Effect.exit(
            policy.revokeViewer({
              projectId: PROJECT_A,
              viewerId: VIEWER_A,
              actorId: OWNER,
              actorRoles: ["owner"],
              nowMs: 1_200,
            }),
          ),
          "unauthorized",
        );

        assert.strictEqual(
          yield* policy.isViewerAuthorizedForRun({
            projectId: PROJECT_A,
            runId: RUN_1,
            viewerId: VIEWER_A,
          }),
          false,
        );
      }).pipe(Effect.provide(productionLayer));
    },
  );
});
