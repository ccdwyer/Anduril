import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { describe, expect, it } from "@effect/vitest";

import * as Effect from "effect/Effect";
import { decodeMemberNames, requestCollaborationReadBody } from "./factoryCollaboration.ts";

describe("reading a request's collaboration snapshot", () => {
  it.effect("keeps both names when a role or unrelated event is new", () =>
    Effect.gen(function* () {
      const members = [
        { actorId: "one", displayName: "One" },
        { actorId: "two", displayName: "Two" },
      ];
      expect(
        yield* decodeMemberNames({
          members: [members[0], { ...members[1], roles: ["future"] }],
          events: [{ kind: "future" }],
        }),
      ).toEqual({ members });
    }),
  );
  it("reads without joining presence or moving the read cursor", () => {
    const body = requestCollaborationReadBody({
      projectId: ProjectId.make("project-1"),
      requestId: FactoryRequestId.make("request-1"),
      expectedActorId: "actor-1",
    });
    expect(body).toEqual({
      projectId: "project-1",
      requestId: "request-1",
      expectedActorId: "actor-1",
      action: "read",
      through: 0,
    });
    expect(body).not.toHaveProperty("clientId");
  });
});
