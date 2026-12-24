import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { SourceIdentity, layer as identityLayer } from "./SourceIdentity.ts";
import { runFactorySourceMigrations } from "./SourcesMigrations.ts";
import { ALICE, OWNER, PROJECT, VIEWER, makeRoles } from "./fixtures/sourceRoles.ts";

const github = (externalId: string, handle: string | null = null) =>
  ({ provider: "github", externalId, handle }) as const;

const setup = (roles: ReturnType<typeof makeRoles>) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  return Layer.mergeAll(
    sqlite,
    identityLayer.pipe(Layer.provide(Layer.mergeAll(sqlite, roles.layer))),
  );
};

describe("SourceIdentity", () => {
  it.effect(
    "resolves a linked account to its member, and refuses an unknown one in plain words",
    () => {
      const roles = makeRoles();
      return Effect.gen(function* () {
        yield* runFactorySourceMigrations();
        const identity = yield* SourceIdentity;
        yield* identity.linkAccount({
          projectId: PROJECT,
          provider: "github",
          externalId: "501",
          actorId: ALICE,
          by: OWNER,
          nowMs: 1,
        });
        assert.deepStrictEqual(yield* identity.resolveSender(PROJECT, github("501", "alice")), {
          _tag: "Member",
          actorId: ALICE,
        });
        assert.deepStrictEqual(yield* identity.resolveSender(PROJECT, github("666", "mallory")), {
          _tag: "Refused",
          code: "not_linked",
          message:
            "GitHub account mallory is not linked to a member of this project, so nothing was started.",
        });
      }).pipe(Effect.provide(setup(roles)));
    },
  );

  it.effect("refuses an account whose link was removed, or whose member left the project", () => {
    const roles = makeRoles();
    return Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      const identity = yield* SourceIdentity;
      const link = (externalId: string, actorId: SteeringAuthorId) =>
        identity.linkAccount({
          projectId: PROJECT,
          provider: "github",
          externalId,
          actorId,
          by: OWNER,
          nowMs: 1,
        });
      yield* link("501", ALICE);
      yield* link("777", OWNER);
      yield* identity.unlinkAccount({
        projectId: PROJECT,
        provider: "github",
        externalId: "501",
        by: OWNER,
        nowMs: 2,
      });
      const unlinked = yield* identity.resolveSender(PROJECT, github("501", "alice"));
      assert.deepStrictEqual(unlinked._tag === "Refused" && unlinked.code, "link_revoked");

      yield* link("502", ALICE);
      roles.remove(ALICE);
      const removed = yield* identity.resolveSender(PROJECT, github("502"));
      assert.deepStrictEqual(removed, {
        _tag: "Refused",
        code: "not_a_member",
        message:
          "GitHub account 502 is linked to someone who is no longer a member of this project, so nothing was started.",
      });
      assert.strictEqual((yield* identity.resolveSender(PROJECT, github("777")))._tag, "Member");
    }).pipe(Effect.provide(setup(roles)));
  });

  it.effect(
    "refuses a member who may not submit work, and the link only counts in its own project",
    () => {
      const roles = makeRoles();
      return Effect.gen(function* () {
        yield* runFactorySourceMigrations();
        const identity = yield* SourceIdentity;
        yield* identity.linkAccount({
          projectId: PROJECT,
          provider: "slack",
          externalId: "T0ACME:U0VIEW",
          actorId: VIEWER,
          by: OWNER,
          nowMs: 1,
        });
        const viewer = yield* identity.resolveSender(PROJECT, {
          provider: "slack",
          externalId: "T0ACME:U0VIEW",
          handle: null,
        });
        assert.deepStrictEqual(viewer._tag === "Refused" && viewer.code, "not_permitted");
        const elsewhere = yield* identity.resolveSender(ProjectId.make("project-other"), {
          provider: "slack",
          externalId: "T0ACME:U0VIEW",
          handle: null,
        });
        assert.deepStrictEqual(elsewhere._tag === "Refused" && elsewhere.code, "not_linked");
      }).pipe(Effect.provide(setup(roles)));
    },
  );

  it.effect("only an owner may link, and only to a current member", () => {
    const roles = makeRoles();
    return Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      const identity = yield* SourceIdentity;
      const byPm = yield* identity
        .linkAccount({
          projectId: PROJECT,
          provider: "github",
          externalId: "501",
          actorId: ALICE,
          by: ALICE,
          nowMs: 1,
        })
        .pipe(Effect.flip);
      assert.strictEqual(byPm.reason, "not_permitted");
      const stranger = yield* identity
        .linkAccount({
          projectId: PROJECT,
          provider: "github",
          externalId: "501",
          actorId: SteeringAuthorId.make("not-a-member"),
          by: OWNER,
          nowMs: 1,
        })
        .pipe(Effect.flip);
      assert.strictEqual(stranger.reason, "not_a_member");
    }).pipe(Effect.provide(setup(roles)));
  });

  it.effect("fails, rather than refusing for good, when members cannot be read", () => {
    const roles = makeRoles();
    return Effect.gen(function* () {
      yield* runFactorySourceMigrations();
      const identity = yield* SourceIdentity;
      yield* identity.linkAccount({
        projectId: PROJECT,
        provider: "github",
        externalId: "501",
        actorId: ALICE,
        by: OWNER,
        nowMs: 1,
      });
      roles.fail();
      const error = yield* identity.resolveSender(PROJECT, github("501")).pipe(Effect.flip);
      assert.strictEqual(error.reason, "unavailable");
    }).pipe(Effect.provide(setup(roles)));
  });
});
