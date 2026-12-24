// oxlint-disable effecttsgo/node-builtin-import -- Disposable Vault endpoint bound only to loopback.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeHttp from "node:http";
import { assert, it } from "@effect/vitest";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProjectRoleStore from "../../roles/ProjectRoleStore.ts";
import { runRolesMigrations } from "../../roles/RolesMigrations.ts";
import { runOrgPolicyMigrations } from "../policies/OrgPolicyMigrations.ts";
import * as OrgRolePolicyEngine from "../policies/OrgRolePolicyEngine.ts";
import * as BudgetTracker from "../budgets/BudgetTracker.ts";
import * as OrgRpc from "../budgets/OrgRpc.ts";
import * as RunOutcomeLedger from "../budgets/RunOutcomeLedger.ts";
import * as Manager from "./CredentialVaultManager.ts";
import { configuredVault } from "./VaultKvV2.ts";

const project = ProjectId.make("alpha");
const other = ProjectId.make("beta");
const actor = SteeringAuthorId.make("operator-a");
const peer = SteeringAuthorId.make("operator-b");
const name = TrimmedNonEmptyString.make("PROJECT_SECRET");
const token = "fixture-only-token";
const canary = "private-disposable-secret";
const hash = (s: string) => NodeCrypto.createHash("sha256").update(s).digest("hex");
const scope = hash(project) + "/" + hash(actor);
const base = "/v1/kv/data/factory/";
const managed = base + "managed/" + scope + "/" + hash(name) + "/";
const configure = (raw: string) =>
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromEnv({ env: { T3CODE_FACTORY_VAULT_KV_V2: raw } }),
  );

async function fixture() {
  const objects = new Map([[base + "import/" + scope + "/demo", canary]]);
  const calls: string[] = [];
  const state = { failDelete: false, redirect: false };
  const server = NodeHttp.createServer(async (req, res) => {
    const path = req.url ?? "";
    calls.push(req.method + " " + path);
    if (req.headers["x-vault-token"] !== token || req.headers["x-vault-namespace"] !== "org/team") {
      res.writeHead(403).end();
      return;
    }
    if (state.redirect) {
      res.writeHead(307, { location: "/redirected" }).end();
      return;
    }
    if (req.method === "POST" && path.startsWith(managed) && !objects.has(path)) {
      let text = "";
      for await (const chunk of req) text += chunk;
      if (text === JSON.stringify({ options: { cas: 0 }, data: { value: canary } })) {
        objects.set(path, canary);
        res.writeHead(200).end("{}");
        return;
      }
    }
    if (req.method === "GET") {
      const value = objects.get(path);
      if (!value) {
        res.writeHead(404).end(canary);
        return;
      }
      res.end(
        JSON.stringify({
          data: { data: { value }, metadata: { version: 1, destroyed: false, deletion_time: "" } },
        }),
      );
      return;
    }
    if (
      req.method === "DELETE" &&
      path.startsWith(managed.replace("/data/", "/metadata/")) &&
      !state.failDelete
    ) {
      objects.delete(path.replace("/metadata/", "/data/"));
      res.writeHead(204).end();
      return;
    }
    res.writeHead(503).end(token + canary);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected loopback socket");
  const endpoint = "http://127.0.0.1:" + address.port;
  return {
    objects,
    calls,
    state,
    endpoint,
    raw: JSON.stringify({ endpoint, mount: "kv", token, namespace: "org/team" }),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

const db = NodeSqliteClient.layer({ filename: ":memory:" });
const roles = ProjectRoleStore.layer.pipe(Layer.provide(db));
const policy = OrgRolePolicyEngine.layer.pipe(Layer.provide(Layer.mergeAll(db, roles)));
const vaultLayer = Manager.layerWith({ fingerprintHmacKey: "fixture-only-key" }).pipe(
  Layer.provide(db),
);
const ledger = RunOutcomeLedger.layer.pipe(Layer.provide(db));
const budget = BudgetTracker.layer.pipe(Layer.provide(Layer.mergeAll(db, ledger)));
const rpcLayer = OrgRpc.layer.pipe(
  Layer.provide(Layer.mergeAll(roles, policy, vaultLayer, budget)),
);

it.live(
  "scopes operator imports, validates every managed read and retries deletion after revocation",
  () =>
    Effect.gen(function* () {
      const f = yield* Effect.acquireRelease(Effect.promise(fixture), (m) => Effect.sync(m.close));
      yield* Effect.gen(function* () {
        yield* runRolesMigrations();
        yield* runOrgPolicyMigrations();
        const store = yield* ProjectRoleStore.ProjectRoleStore;
        const rpc = yield* OrgRpc.OrgRpc;
        const vault = yield* Manager.CredentialVaultManager;
        const sql = yield* SqlClient.SqlClient;
        for (const actorId of [actor, peer]) {
          yield* store.registerPrincipal({
            subject: "sub:" + actorId,
            actorId,
            displayName: actorId,
          });
          yield* store.setRole({ actorId, projectId: project, role: "operator" });
        }
        yield* store.setRole({ actorId: actor, projectId: other, role: "operator" });
        const rotate = (projectId: ProjectId, actorId: SteeringAuthorId, alias = "demo") =>
          rpc.rotateCredential(
            {
              projectId,
              secretName: name,
              secretMaterialRef: TrimmedNonEmptyString.make("vault:" + alias),
            },
            { subject: "sub:" + actorId, scopes: [] },
          );
        yield* Effect.flip(rotate(other, peer));
        yield* Effect.flip(rotate(project, peer, "../demo"));
        assert.strictEqual(f.calls.length, 0);
        assert.strictEqual((yield* Effect.flip(rotate(other, actor))).reason, "not_found");
        assert.strictEqual((yield* Effect.flip(rotate(project, peer))).reason, "not_found");
        assert.deepEqual(f.calls, [
          "GET " + base + "import/" + hash(other) + "/" + hash(actor) + "/demo",
          "GET " + base + "import/" + hash(project) + "/" + hash(peer) + "/demo",
        ]);
        const result = yield* rotate(project, actor);
        const path = [...f.objects.keys()].find((k) => k.startsWith(managed));
        assert.isDefined(path);
        const read = vault.resolveActiveSecret(project, name);
        assert.strictEqual((yield* read).secretValue, canary);
        f.objects.set(path, "unexpected-change");
        assert.strictEqual((yield* Effect.flip(read)).reason, "store");
        f.objects.set(path, canary);
        f.state.redirect = true;
        const redirect = yield* Effect.flip(read);
        assert.isFalse(f.calls.some((c) => c.includes("redirected")));
        f.state.redirect = false;
        const revoke = vault.revoke({
          projectId: project,
          secretName: name,
          credentialId: result.credential.credentialId,
          actorId: actor,
          reason: "cleanup",
        });
        f.state.failDelete = true;
        const failure = yield* Effect.flip(revoke);
        assert.strictEqual(failure.reason, "store");
        assert.strictEqual((yield* Effect.flip(read)).reason, "credential_revoked");
        const rows = yield* sql`SELECT * FROM factory_org_credential_versions`;
        for (const privateText of [canary, token, f.endpoint])
          assert.isFalse(JSON.stringify({ result, rows, failure, redirect }).includes(privateText));
        f.state.failDelete = false;
        yield* revoke;
        assert.isFalse(f.objects.has(path));
        assert.strictEqual(f.objects.size, 1);
      }).pipe(Effect.provide(Layer.mergeAll(db, roles, vaultLayer, rpcLayer)), configure(f.raw));
    }).pipe(Effect.scoped),
);
it.live("fails closed on malformed configuration and blocks token imports", () =>
  Effect.gen(function* () {
    for (const raw of [
      "",
      "{",
      JSON.stringify({ endpoint: "http://example.invalid", token, mount: "kv" }),
      JSON.stringify({ endpoint: "https://example.invalid", token, mount: "../kv" }),
    ]) {
      const exit = yield* Effect.exit(configuredVault.pipe(configure(raw)));
      assert.isTrue(Exit.isFailure(exit));
      assert.isFalse(String(exit).includes(token));
    }
    yield* Effect.flip(
      Manager.resolveSecretMaterialRef("env:T3CODE_FACTORY_VAULT_KV_V2", {
        allowedEnvPrefixes: ["T3CODE_"],
      }),
    );
  }),
);

it.live(
  "keeps legacy keys accessible and refuses a silent downgrade after restarting without Vault",
  () =>
    Effect.gen(function* () {
      const f = yield* Effect.acquireRelease(Effect.promise(fixture), (m) => Effect.sync(m.close));
      yield* runOrgPolicyMigrations();
      const stateDir = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-vault-kv-"))),
        (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
      );
      const local = Manager.layerWith({ stateDir }).pipe(
        Layer.provide(
          Layer.succeed(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
        ),
      );
      const configured = Manager.layerWith({ stateDir });
      const input = { projectId: project, secretName: name, actorId: actor, secretValue: canary };
      const rotate = Effect.flatMap(Manager.CredentialVaultManager, (v) => v.rotate(input));
      const read = Effect.flatMap(Manager.CredentialVaultManager, (v) =>
        v.resolveActiveSecret(project, name),
      );
      yield* rotate.pipe(Effect.provide(local));
      assert.strictEqual(
        (yield* read.pipe(Effect.provide(configured), configure(f.raw))).version,
        1,
      );
      yield* rotate.pipe(Effect.provide(configured), configure(f.raw));
      assert.strictEqual(
        (yield* read.pipe(Effect.provide(configured), configure(f.raw))).version,
        2,
      );
      assert.strictEqual((yield* Effect.flip(read.pipe(Effect.provide(local)))).reason, "store");
      assert.strictEqual((yield* Effect.flip(rotate.pipe(Effect.provide(local)))).reason, "store");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE factory_org_credential_versions SET created_by=${peer} WHERE version=2`;
      const count = f.calls.length;
      assert.strictEqual(
        (yield* Effect.flip(read.pipe(Effect.provide(configured), configure(f.raw)))).reason,
        "store",
      );
      assert.strictEqual(f.calls.length, count);
    }).pipe(Effect.provide(db), Effect.scoped),
);
