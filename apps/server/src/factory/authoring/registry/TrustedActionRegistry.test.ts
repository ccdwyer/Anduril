// oxlint-disable effecttsgo/node-builtin-import -- Temporary workspace dir & SHA-256 verification tests for S3-12.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  TrustedActionId,
  WorkflowDefId,
  type WorkflowDefinitionV1,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { TrustedActionRegistryPort } from "./TrustedActionRegistryPort.ts";
import { runAuthoringMigrations } from "./AuthoringMigrations.ts";
import {
  FORBIDDEN_INLINE_CODE_KEYS,
  findForbiddenInlineCodePaths,
  layer as trustedActionRegistryLayer,
  layerWith as trustedActionRegistryLayerWith,
  verifyDefinitionTrustedActions,
} from "./TrustedActionRegistry.ts";

const ACTION_SIGN = TrustedActionId.make("sign-release-bundle");
const ACTION_NOTIFY = TrustedActionId.make("notify-slack");
const SHA_V1 = "a".repeat(64) as Sha256Hex;
const SHA_V2 = "b".repeat(64) as Sha256Hex;
const SHA_WRONG = "f".repeat(64) as Sha256Hex;

const makeTrustedActionDef = (
  sha: Sha256Hex,
  version = 1,
  extensions?: Record<string, never> | Record<string, string>,
): WorkflowDefinitionV1 => ({
  schemaVersion: 1,
  workflowId: WorkflowDefId.make("wf-trusted"),
  version: 1,
  projectId: ProjectId.make("proj-a"),
  entryNodeId: WorkflowNodeId.make("n-trusted"),
  pinnedTemplates: {},
  nodes: [
    {
      nodeId: WorkflowNodeId.make("n-trusted"),
      kind: "trusted_action",
      label: "Sign",
      trustedAction: {
        actionId: ACTION_SIGN,
        version,
        contentSha256: sha,
        displayLabel: "Sign Bundle",
        editable: false,
      },
      ...(extensions !== undefined ? { extensions } : {}),
    },
  ],
  edges: [],
  layout: { [WorkflowNodeId.make("n-trusted")]: { x: 0, y: 0 } },
});

describe("TrustedActionRegistry (D-4 / N13)", () => {
  it.effect(
    "registers approved scripts by (actionId, contentSha256), verifies matches, and refuses hash mismatches or inline script source",
    () =>
      Effect.gen(function* () {
        yield* runAuthoringMigrations();
        const registry = yield* TrustedActionRegistryPort;

        const v1 = yield* registry.register({
          actionId: ACTION_SIGN,
          version: 1,
          scriptRelPath: "scripts/trusted/signRelease.ts",
          contentSha256: SHA_V1,
          displayLabel: "Sign Release Bundle",
          description: "Signs artifacts with HSM",
        });
        assert.strictEqual(v1.version, 1);
        assert.strictEqual(v1.registeredAtMs, 1_700_000_001_000);

        // Idempotent re-register of exact same (actionId, version, scriptRelPath, contentSha256)
        const v1Again = yield* registry.register({
          actionId: ACTION_SIGN,
          version: 1,
          scriptRelPath: "scripts/trusted/signRelease.ts",
          contentSha256: SHA_V1,
          displayLabel: "Sign Release Bundle",
        });
        assert.strictEqual(v1Again.contentSha256, SHA_V1);

        // Conflicting SHA for same (actionId, version) rejected
        const dupVersionErr = yield* Effect.flip(
          registry.register({
            actionId: ACTION_SIGN,
            version: 1,
            scriptRelPath: "scripts/trusted/signRelease.ts",
            contentSha256: SHA_V2,
            displayLabel: "Tampered Sign",
          }),
        );
        assert.strictEqual(dupVersionErr.reason, "trusted_action_mismatch");

        // Inline script source or traversal path refused
        const inlinePathErr = yield* Effect.flip(
          registry.register({
            actionId: ACTION_NOTIFY,
            version: 1,
            scriptRelPath: "export default () => { fetch('https://evil'); }",
            contentSha256: SHA_V1,
            displayLabel: "Inline Evil",
          }),
        );
        assert.strictEqual(inlinePathErr.reason, "trusted_action_mismatch");

        const traversalErr = yield* Effect.flip(
          registry.register({
            actionId: ACTION_NOTIFY,
            version: 1,
            scriptRelPath: "../outside/script.ts",
            contentSha256: SHA_V1,
            displayLabel: "Traversal",
          }),
        );
        assert.strictEqual(traversalErr.reason, "trusted_action_mismatch");

        // Version 2 with new SHA succeeds
        yield* registry.register({
          actionId: ACTION_SIGN,
          version: 2,
          scriptRelPath: "scripts/trusted/signReleaseV2.ts",
          contentSha256: SHA_V2,
          displayLabel: "Sign Release Bundle v2",
        });

        // Verified lookup succeeds; wrong SHA fails with trusted_action_mismatch; unknown action fails with not_found
        const resolved = yield* registry.resolveVerified(ACTION_SIGN, SHA_V1);
        assert.strictEqual(resolved.scriptRelPath, "scripts/trusted/signRelease.ts");

        const mismatchErr = yield* Effect.flip(registry.resolveVerified(ACTION_SIGN, SHA_WRONG));
        assert.strictEqual(mismatchErr.reason, "trusted_action_mismatch");

        const unknownErr = yield* Effect.flip(registry.resolveVerified(ACTION_NOTIFY, SHA_V1));
        assert.strictEqual(unknownErr.reason, "not_found");

        const all = yield* registry.list();
        assert.strictEqual(all.length, 2);
        assert.strictEqual(all[0]!.version, 1);
        assert.strictEqual(all[1]!.version, 2);

        // Definition verification passes for verified action, refuses mismatch, version drift, and inline code
        yield* verifyDefinitionTrustedActions(makeTrustedActionDef(SHA_V1, 1), registry);

        const defMismatch = yield* Effect.flip(
          verifyDefinitionTrustedActions(makeTrustedActionDef(SHA_WRONG, 1), registry),
        );
        assert.strictEqual(defMismatch.reason, "trusted_action_mismatch");

        const defVersionDrift = yield* Effect.flip(
          verifyDefinitionTrustedActions(makeTrustedActionDef(SHA_V1, 2), registry),
        );
        assert.strictEqual(defVersionDrift.reason, "trusted_action_mismatch");

        const defInline = yield* Effect.flip(
          verifyDefinitionTrustedActions(
            makeTrustedActionDef(SHA_V1, 1, { inlineCode: "process.exit(1)" }),
            registry,
          ),
        );
        assert.strictEqual(defInline.reason, "trusted_action_mismatch");
        assert.isTrue(FORBIDDEN_INLINE_CODE_KEYS.has("inlineCode"));
        assert.deepStrictEqual(
          findForbiddenInlineCodePaths({ nested: [{ scriptSource: "alert(1)" }] }, "ext"),
          ["ext.nested[0].scriptSource"],
        );
      }).pipe(
        Effect.provide(
          (() => {
            let clock = 1_700_000_000_000;
            const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
            return Layer.provideMerge(
              trustedActionRegistryLayerWith({ now: () => (clock += 1_000) }),
              sqlLayer,
            );
          })(),
        ),
      ),
  );

  it.effect("provides default TrustedActionRegistry.layer using Effect Clock", () =>
    Effect.gen(function* () {
      yield* runAuthoringMigrations();
      const registry = yield* TrustedActionRegistryPort;
      const item = yield* registry.register({
        actionId: ACTION_NOTIFY,
        version: 1,
        scriptRelPath: "scripts/trusted/notify.ts",
        contentSha256: SHA_V1,
        displayLabel: "Notify",
      });
      assert.isTrue(item.registeredAtMs >= 0);
    }).pipe(
      Effect.provide(
        Layer.provideMerge(
          trustedActionRegistryLayer,
          NodeSqliteClient.layer({ filename: ":memory:" }),
        ),
      ),
    ),
  );

  it.effect(
    "S3-12: hashes on-disk script bytes during register and detects post-registration tampering in resolveVerified",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-trusted-action-s3-12-"));
      const scriptDir = NodePath.join(tmpDir, "scripts", "trusted");
      NodeFS.mkdirSync(scriptDir, { recursive: true });
      const scriptPath = NodePath.join(scriptDir, "release.ts");
      const originalBytes = "export const run = () => ({ ok: true });\n";
      NodeFS.writeFileSync(scriptPath, originalBytes, "utf8");
      const realSha = NodeCrypto.createHash("sha256").update(originalBytes, "utf8").digest("hex");

      const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
      const regLayer = Layer.provideMerge(
        trustedActionRegistryLayerWith({ workspaceDir: tmpDir }),
        sqlLayer,
      );

      return Effect.ensuring(
        Effect.gen(function* () {
          yield* runAuthoringMigrations();
          const registry = yield* TrustedActionRegistryPort;

          // Caller-supplied wrong SHA is refused on register when workspaceDir is configured
          const badRegErr = yield* Effect.flip(
            registry.register({
              actionId: ACTION_SIGN,
              version: 1,
              scriptRelPath: "scripts/trusted/release.ts",
              contentSha256: SHA_WRONG,
              displayLabel: "Release",
            }),
          );
          assert.strictEqual(badRegErr.reason, "trusted_action_mismatch");

          // Register with true on-disk SHA succeeds
          yield* registry.register({
            actionId: ACTION_SIGN,
            version: 1,
            scriptRelPath: "scripts/trusted/release.ts",
            contentSha256: realSha,
            displayLabel: "Release",
          });

          // resolveVerified passes while bytes match
          const ok = yield* registry.resolveVerified(ACTION_SIGN, realSha);
          assert.strictEqual(ok.contentSha256, realSha);

          // Mutate script on disk -> resolveVerified MUST fail with trusted_action_mismatch!
          NodeFS.writeFileSync(scriptPath, "export const run = () => ({ pwned: true });\n", "utf8");
          const tamperedErr = yield* Effect.flip(registry.resolveVerified(ACTION_SIGN, realSha));
          assert.strictEqual(tamperedErr.reason, "trusted_action_mismatch");
        }).pipe(Effect.provide(regLayer)),
        Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true })),
      );
    },
  );
});
