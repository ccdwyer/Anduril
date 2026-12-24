import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { canSubmitWork } from "../roles/ProjectAccessGuard.ts";
import type { SourceSender } from "./SourceEvents.ts";

export class SourceIdentityError extends Schema.TaggedError<SourceIdentityError>()(
  "SourceIdentityError",
  {
    reason: Schema.Literals(["not_permitted", "not_a_member", "unavailable"]),
    message: Schema.String,
  },
) {}

export type SenderRefusalCode = "not_linked" | "link_revoked" | "not_a_member" | "not_permitted";

export type SenderResolution =
  | { readonly _tag: "Member"; readonly actorId: SteeringAuthorId }
  | { readonly _tag: "Refused"; readonly code: SenderRefusalCode; readonly message: string };

const who = (sender: SourceSender): string =>
  sender.provider === "github"
    ? `GitHub account ${sender.handle ?? sender.externalId}`
    : `Slack user ${sender.handle ?? sender.externalId}`;

const refusalMessage = (code: SenderRefusalCode, sender: SourceSender): string => {
  switch (code) {
    case "not_linked":
      return `${who(sender)} is not linked to a member of this project, so nothing was started.`;
    case "link_revoked":
      return `${who(sender)} was unlinked from this project, so nothing was started.`;
    case "not_a_member":
      return `${who(sender)} is linked to someone who is no longer a member of this project, so nothing was started.`;
    case "not_permitted":
      return `${who(sender)} is linked to a member who may not submit work in this project, so nothing was started.`;
  }
};

const refuse = (code: SenderRefusalCode, sender: SourceSender): SenderResolution => ({
  _tag: "Refused",
  code,
  message: refusalMessage(code, sender),
});

export interface LinkAccountInput {
  readonly projectId: ProjectId;
  readonly provider: SourceSender["provider"];
  readonly externalId: string;
  readonly actorId: SteeringAuthorId;
  readonly by: SteeringAuthorId;
  readonly nowMs: number;
}

/**
 * Links outside accounts (GitHub, Slack) to project members and resolves a source sender at
 * intake. Membership and permission are read live through ProjectRolePort, so a member removed
 * after linking is refused without touching the link.
 */
export class SourceIdentity extends Context.Service<
  SourceIdentity,
  {
    readonly resolveSender: (
      projectId: ProjectId,
      sender: SourceSender,
    ) => Effect.Effect<SenderResolution, SourceIdentityError>;
    readonly linkAccount: (input: LinkAccountInput) => Effect.Effect<void, SourceIdentityError>;
    readonly unlinkAccount: (
      input: Omit<LinkAccountInput, "actorId">,
    ) => Effect.Effect<void, SourceIdentityError>;
  }
>()("t3/factory/sources/SourceIdentity") {}

const unavailable = (cause: unknown) =>
  new SourceIdentityError({
    reason: "unavailable",
    message: cause instanceof Error && cause.message ? cause.message : "Members could not be read.",
  });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const roles = yield* ProjectRolePort;

  const isMember = (projectId: ProjectId, actorId: string) =>
    roles
      .listProjectMembers(projectId)
      .pipe(Effect.map((members) => members.some((member) => member.actorId === actorId)));

  const requireOwner = Effect.fn("SourceIdentity.requireOwner")(function* (
    projectId: ProjectId,
    by: SteeringAuthorId,
  ) {
    const allowed = yield* roles
      .canAccessProject({ actorId: by, projectId, action: "manage_intake" })
      .pipe(Effect.mapError(unavailable));
    if (!allowed)
      return yield* new SourceIdentityError({
        reason: "not_permitted",
        message: "Only a project owner can link or unlink outside accounts.",
      });
  });

  const resolveSender: SourceIdentity["Service"]["resolveSender"] = Effect.fn(
    "SourceIdentity.resolveSender",
  )(function* (projectId, sender) {
    const [link] = yield* sql<{
      readonly actorId: SteeringAuthorId;
      readonly revokedAtMs: number | null;
    }>`SELECT actor_id AS actorId, revoked_at_ms AS revokedAtMs FROM factory_source_identity_links
       WHERE project_id = ${projectId} AND provider = ${sender.provider}
         AND external_id = ${sender.externalId}`;
    if (!link) return refuse("not_linked", sender);
    if (link.revokedAtMs !== null) return refuse("link_revoked", sender);
    if (!(yield* isMember(projectId, link.actorId))) return refuse("not_a_member", sender);
    if (!(yield* canSubmitWork(roles, link.actorId, projectId)))
      return refuse("not_permitted", sender);
    return { _tag: "Member", actorId: link.actorId } satisfies SenderResolution;
  }, Effect.mapError(unavailable));

  const linkAccount: SourceIdentity["Service"]["linkAccount"] = Effect.fn(
    "SourceIdentity.linkAccount",
  )(function* (input) {
    yield* requireOwner(input.projectId, input.by);
    if (!(yield* isMember(input.projectId, input.actorId).pipe(Effect.mapError(unavailable))))
      return yield* new SourceIdentityError({
        reason: "not_a_member",
        message: "Outside accounts can only be linked to a current member of this project.",
      });
    yield* sql`INSERT INTO factory_source_identity_links
        (project_id, provider, external_id, actor_id, linked_by, linked_at_ms)
      VALUES (${input.projectId}, ${input.provider}, ${input.externalId}, ${input.actorId},
        ${input.by}, ${input.nowMs})
      ON CONFLICT (project_id, provider, external_id) DO UPDATE SET
        actor_id = excluded.actor_id, linked_by = excluded.linked_by,
        linked_at_ms = excluded.linked_at_ms, revoked_by = NULL, revoked_at_ms = NULL`.pipe(
      Effect.mapError(unavailable),
    );
  });

  const unlinkAccount: SourceIdentity["Service"]["unlinkAccount"] = Effect.fn(
    "SourceIdentity.unlinkAccount",
  )(function* (input) {
    yield* requireOwner(input.projectId, input.by);
    yield* sql`UPDATE factory_source_identity_links
      SET revoked_by = ${input.by}, revoked_at_ms = ${input.nowMs}
      WHERE project_id = ${input.projectId} AND provider = ${input.provider}
        AND external_id = ${input.externalId} AND revoked_at_ms IS NULL`.pipe(
      Effect.mapError(unavailable),
    );
  });

  return SourceIdentity.of({ resolveSender, linkAccount, unlinkAccount });
});

export const layer: Layer.Layer<SourceIdentity, never, SqlClient.SqlClient | ProjectRolePort> =
  Layer.effect(SourceIdentity, make);
