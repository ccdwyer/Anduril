import { assert, describe, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  NonNegativeInt,
  ProjectId,
  Sha256Hex,
  SteeringAuthorId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import { makeFakeEPortsBundle } from "../e/fakes/FakeEPorts.ts";
import type { ERpcSession } from "../e/ports/EGateways.ts";
import { HarnessCapabilityPolicyPort } from "../e/ports/HarnessCapabilityPolicyPort.ts";
import * as HarnessCapabilityPolicy from "./HarnessCapabilityPolicy.ts";
import { runProviderQualMigrations } from "./ProviderQualMigrations.ts";
import * as ProvidersRpc from "./ProvidersRpc.ts";

const OPERATOR_SESSION: ERpcSession = {
  subject: "ops-admin",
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
    "lists tested-only matrix rows, retrieves individual harness profiles, and enforces admin scope on deployment toggles",
    () => {
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const policyLayer = HarnessCapabilityPolicy.layer.pipe(Layer.provideMerge(sqlite));
      const fakeE = makeFakeEPortsBundle();
      fakeE.orgRolePolicy.setActorRoles(PROJECT_ALPHA, SteeringAuthorId.make("ops-admin"), [
        "operator",
      ]);
      fakeE.orgRolePolicy.setActorRoles(PROJECT_ALPHA, SteeringAuthorId.make("pm-viewer"), ["pm"]);

      const testLayer = ProvidersRpc.layer.pipe(
        Layer.provideMerge(policyLayer),
        Layer.provideMerge(fakeE.orgRolePolicy.layer),
      );

      return Effect.gen(function* () {
        yield* runProviderQualMigrations();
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
          { enabledForDeployment: true },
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

        // PM with operate scope but lacking manage_fleet on project is refused by OrgRolePolicyPort.
        const deniedPmProject = yield* Effect.result(
          rpc.setDeploymentProviderEnabled(
            {
              family: "google_gemini",
              os: "macos",
              projectId: PROJECT_ALPHA,
              enabled: false,
            },
            {
              subject: "pm-viewer",
              scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
            },
          ),
        );
        assert.strictEqual(deniedPmProject._tag, "Failure");
        if (deniedPmProject._tag === "Failure") {
          assert.strictEqual(deniedPmProject.failure.reason, "not_permitted");
        }

        // MCP client token is always refused.
        const deniedMcp = yield* Effect.result(rpc.listCompatibilityMatrix({}, MCP_SESSION));
        assert.strictEqual(deniedMcp._tag, "Failure");
        if (deniedMcp._tag === "Failure") {
          assert.strictEqual(deniedMcp.failure.reason, "not_permitted");
        }

        // Operator succeeds in disabling google_gemini on macOS.
        const toggled = yield* rpc.setDeploymentProviderEnabled(
          {
            family: "google_gemini",
            os: "macos",
            projectId: PROJECT_ALPHA,
            enabled: false,
            reason: TrimmedNonEmptyString.make("Awaiting org consent"),
          },
          OPERATOR_SESSION,
        );
        assert.strictEqual(toggled.family, "google_gemini");
        assert.strictEqual(toggled.os, "macos");
        assert.strictEqual(toggled.enabled, false);
        assert.strictEqual(toggled.updatedRows.length, 1);
        assert.strictEqual(toggled.updatedRows[0]?.enabledForDeployment, false);
      }).pipe(Effect.provide(testLayer));
    },
  );
});
