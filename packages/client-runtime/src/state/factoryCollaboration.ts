import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import { CollaborationSnapshot } from "@t3tools/contracts/factoryCollaboration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Schema from "effect/Schema";

import * as EnvironmentRegistry from "../connection/registry.ts";
import { executeConnectedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";

const PATH = "/api/factory/collaboration";

export class FactoryCollaborationError extends Schema.TaggedError<FactoryCollaborationError>()(
  "FactoryCollaborationError",
  { status: Schema.optional(Schema.Number), cause: Schema.optional(Schema.Defect()) },
) {}

export interface RequestCollaborationScope {
  readonly projectId: ProjectId;
  readonly requestId: FactoryRequestId;
  readonly expectedActorId: string;
}

/**
 * "read" through 0 never advances the viewer's read cursor, and unlike "sync" it takes no
 * presence lease, so a glance from the phone does not show the person as present.
 */
export const requestCollaborationReadBody = (scope: RequestCollaborationScope) => ({
  ...scope,
  action: "read" as const,
  through: 0,
});

// The phone only reads names. New roles, activity kinds and presence states are irrelevant here.
const member = CollaborationSnapshot.fields.members.value.fields;
export const decodeMemberNames = Schema.decodeUnknownEffect(
  Schema.Struct({
    members: Schema.Array(
      Schema.Struct({ actorId: member.actorId, displayName: member.displayName }),
    ),
  }),
);
const encodeBody = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const post = Effect.fnUntraced(function* (environmentId: EnvironmentId, input: object) {
  const body = yield* encodeBody(input).pipe(
    Effect.mapError((cause) => new FactoryCollaborationError({ cause })),
  );
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  let url = "";
  return yield* registry.run(
    environmentId,
    executeConnectedEnvironmentHttpRequest<"connect", Response, FactoryCollaborationError, never>({
      // A raw Factory route outside the generated API: the connect group only supplies the signed origin.
      group: "connect",
      method: "POST",
      url: (urls) => (url = new URL(PATH, urls.linkState()).href),
      timeoutMs: 15_000,
      isUnauthorizedResponse: (response: Response) => response.status === 401,
      request: ({ headers }) =>
        Effect.flatMap(FetchHttpClient.Fetch, (send) =>
          Effect.tryPromise({
            try: (signal) =>
              send(url, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  ...(headers.authorization ? { authorization: headers.authorization } : {}),
                  ...(headers.dpop ? { dpop: headers.dpop } : {}),
                },
                body,
                credentials: headers.authorization ? "omit" : "include",
                cache: "no-store",
                redirect: "error",
                signal,
              }),
            catch: (cause) => new FactoryCollaborationError({ cause }),
          }),
        ),
    }),
  );
});

/** The request's collaboration snapshot, member names included. */
export const readRequestCollaboration = Effect.fn("factoryCollaboration.readRequestCollaboration")(
  function* (environmentId: EnvironmentId, scope: RequestCollaborationScope) {
    const response = yield* post(environmentId, requestCollaborationReadBody(scope));
    if (response.status !== 200)
      return yield* new FactoryCollaborationError({ status: response.status });
    const json = yield* Effect.tryPromise({
      try: () => response.json(),
      catch: (cause) => new FactoryCollaborationError({ cause }),
    });
    return yield* decodeMemberNames(json).pipe(
      Effect.mapError((cause) => new FactoryCollaborationError({ cause })),
    );
  },
);

/** A member's chosen name, or null when they have none or it only repeats their actor id. */
export function memberDisplayName(
  members: ReadonlyArray<{ readonly actorId: string; readonly displayName: string }>,
  actorId: string,
): string | null {
  const name = members.find((member) => member.actorId === actorId)?.displayName.trim();
  return name && name !== actorId ? name : null;
}
