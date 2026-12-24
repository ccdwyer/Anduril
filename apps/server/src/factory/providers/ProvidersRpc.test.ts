import { assert, describe, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import { makeFakeProjectRoleStore } from "../fleet/fakes/FakeFleetPorts.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { makeFakeEPortsBundle } from "../ops/fakes/FakeOpsPorts.ts";
import type { ERpcSession } from "../ops/OpsGateways.ts";
import { HarnessCapabilityPolicyPort } from "./HarnessCapabilityPolicyPort.ts";
import * as HarnessCapabilityPolicy from "./HarnessCapabilityPolicy.ts";
import { runProviderQualMigrations } from "./ProviderQualMigrations.ts";
import * as ProvidersRpc from "./ProvidersRpc.ts";

const GLOBAL_OP_SESSION: ERpcSession = {
  subject: "ops-admin",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};

const PROJECT_ONLY_OWNER_SESSION: ERpcSession = {
  subject: "project-owner-only",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};

const READ_ONLY_SESSION: ERpcSession = {
  subject: "pm-viewer",
  scopes: [AuthOrchestrationReadScope],
};

const MCP_SESSION: ERpcSession = {
  subject: MCP_CLIENT_SUBJECT,
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};

const PROJECT_ALPHA = ProjectId.make("project-alpha");

describe("ProvidersRpc (FACTORY_PROVIDERS_WS_METHODS)", () => {
  it.effect(
    "lists tested-only matrix rows, retrieves profiles, enforces globalOperator on deployment toggles, and emits audit entries (S3-23)",
    () => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const policyLayer = HarnessCapabilityPolicy.layer.pipe(Layer.provideMerge(sqlite));
      const fakeE = makeFakeEPortsBundle();
      const projectRoles = makeFakeProjectRoleStore();
      projectRoles.registerPrincipal({
        subject: "ops-admin",
        actorId: SteeringAuthorId.make("ops-admin"),
        displayName: TrimmedNonEmptyString.make("Global Ops Admin"),
        globalOperator: true,
      });
      projectRoles.registerPrincipal({
        subject: "project-owner-only",
        actorId: SteeringAuthorId.make("project-owner-only"),
        displayName: TrimmedNonEmptyString.make("Project Owner Only"),
        globalOperator: false,
      });
      projectRoles.registerPrincipal({
        subject: "pm-viewer",
        actorId: SteeringAuthorId.make("pm-viewer"),
        displayName: TrimmedNonEmptyString.make("PM Viewer"),
        globalOperator: false,
      });

      fakeE.orgRolePolicy.setActorRoles(PROJECT_ALPHA, SteeringAuthorId.make("ops-admin"), [
        "operator",
      ]);
      fakeE.orgRolePolicy.setActorRoles(PROJECT_ALPHA, SteeringAuthorId.make("pm-viewer"), ["pm"]);

      const testLayer = ProvidersRpc.layer.pipe(
        Layer.provideMerge(policyLayer),
        Layer.provideMerge(fakeE.orgRolePolicy.layer),
        Layer.provideMerge(fakeE.auditLog.layer),
        Layer.provideMerge(Layer.succeed(ProjectRolePort, projectRoles.service)),
      );

      return Effect.gen(function* () {
        yield* runProviderQualMigrations();
        yield* projectRoles.service.setRole({
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("ops-admin"),
          role: "operator",
        });
        yield* projectRoles.service.setRole({
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("project-owner-only"),
          role: "owner",
        });
        yield* projectRoles.service.setRole({
          projectId: PROJECT_ALPHA,
          actorId: SteeringAuthorId.make("pm-viewer"),
          role: "pm",
        });
        const policy = yield* HarnessCapabilityPolicyPort;
        const rpc = yield* ProvidersRpc.ProvidersRpc;

        yield* policy.recordQualificationResult(
          {
            family: "google_gemini",
            harnessName: TrimmedNonEmptyString.make("Gemini (Antigravity / ACP)"),
            os: "macos",
            track: "interactive",
            supportedRoles: ["refiner", "builder", "reviewer", "verifier", "planner"],
            nativeSteering: "verified",
            safeFallback: true,
            interruption: "verified",
            evidenceAccess: true,
            recovery: true,
            modelId: TrimmedNonEmptyString.make("gemini-2.5-pro"),
            unsupportedNotes: [],
            qualifiedAtMs: NonNegativeInt.make(1_700_000_000_000),
            evidenceDigestSha256: Sha256Hex.make("d".repeat(64)),
          },
          { enabledForDeployment: true, executionMode: "live_external" },
        );

        // Read-only session can inspect matrix & single profile.
        const matrix = yield* rpc.listCompatibilityMatrix({ os: "macos" }, READ_ONLY_SESSION);
        assert.strictEqual(matrix.rows.length, 5);
        assert.strictEqual(
          matrix.rows.find((r) => r.family === "google_gemini")?.status,
          "qualified",
        );
        assert.strictEqual(
          matrix.rows.find((r) => r.family === "meta_muse_code")?.status,
          "untested",
        );

        const single = yield* rpc.getHarnessProfile(
          { family: "google_gemini", os: "macos" },
          READ_ONLY_SESSION,
        );
        assert.strictEqual(single.row?.profile?.modelId, "gemini-2.5-pro");

        // Read-only session is refused when attempting to toggle deployment flags.
        const deniedReadOnly = yield* Effect.result(
          rpc.setDeploymentProviderEnabled(
            { family: "google_gemini", os: "macos", enabled: false },
            READ_ONLY_SESSION,
          ),
        );
        assert.strictEqual(deniedReadOnly._tag, "Failure");
        if (deniedReadOnly._tag === "Failure") {
          assert.strictEqual(deniedReadOnly.failure.reason, "not_permitted");
        }

        // S3-23: Mere project owner (globalOperator: false) MUST be refused for deployment-wide toggle!
        const deniedProjectOwner = yield* Effect.result(
          rpc.setDeploymentProviderEnabled(
            { family: "google_gemini", os: "macos", projectId: PROJECT_ALPHA, enabled: false },
            PROJECT_ONLY_OWNER_SESSION,
          ),
        );
        assert.strictEqual(deniedProjectOwner._tag, "Failure");
        if (deniedProjectOwner._tag === "Failure") {
          assert.strictEqual(deniedProjectOwner.failure.reason, "not_permitted");
          assert.include(deniedProjectOwner.failure.message, "globalOperator");
        }

        // Unrecognized principal MUST fail closed!
        const deniedUnknown = yield* Effect.result(
          rpc.setDeploymentProviderEnabled(
            { family: "google_gemini", os: "macos", enabled: false },
            {
              subject: "unknown-caller",
              scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
            },
          ),
        );
        assert.strictEqual(deniedUnknown._tag, "Failure");
        if (deniedUnknown._tag === "Failure") {
          assert.strictEqual(deniedUnknown.failure.reason, "not_permitted");
        }

        // MCP client token is always refused.
        const deniedMcp = yield* Effect.result(rpc.listCompatibilityMatrix({}, MCP_SESSION));
        assert.strictEqual(deniedMcp._tag, "Failure");
        if (deniedMcp._tag === "Failure") {
          assert.strictEqual(deniedMcp.failure.reason, "not_permitted");
        }

        // Global operator succeeds in disabling google_gemini on macOS and emits audit log entry.
        const toggled = yield* rpc.setDeploymentProviderEnabled(
          {
            family: "google_gemini",
            os: "macos",
            projectId: PROJECT_ALPHA,
            enabled: false,
            reason: TrimmedNonEmptyString.make("Awaiting org consent"),
          },
          GLOBAL_OP_SESSION,
        );
        assert.strictEqual(toggled.family, "google_gemini");
        assert.strictEqual(toggled.os, "macos");
        assert.strictEqual(toggled.enabled, false);
        assert.strictEqual(toggled.updatedRows.length, 1);
        assert.strictEqual(toggled.updatedRows[0]?.enabledForDeployment, false);

        const auditEntries = yield* fakeE.auditLog.service.query({ category: "command" });
        assert.isTrue(
          auditEntries.some(
            (e) =>
              e.actorId === SteeringAuthorId.make("ops-admin") &&
              e.entityId === "provider:google_gemini:macos" &&
              e.summary.includes("enabled=false"),
          ),
        );
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "S3-23: fails closed when ProjectRolePort is absent on setDeploymentProviderEnabled",
    () => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const policyLayer = HarnessCapabilityPolicy.layer.pipe(Layer.provideMerge(sqlite));
      const noRoleLayer = ProvidersRpc.layer.pipe(Layer.provideMerge(policyLayer));

      return Effect.gen(function* () {
        yield* runProviderQualMigrations();
        const rpc = yield* ProvidersRpc.ProvidersRpc;

        const denied = yield* Effect.result(
          rpc.setDeploymentProviderEnabled(
            { family: "google_gemini", os: "macos", enabled: false },
            GLOBAL_OP_SESSION,
          ),
        );
        assert.strictEqual(denied._tag, "Failure");
        if (denied._tag === "Failure") {
          assert.strictEqual(denied.failure.reason, "not_permitted");
          assert.include(denied.failure.message, "ProjectRolePort is unavailable");
        }
      }).pipe(Effect.provide(noRoleLayer));
    },
  );
});
