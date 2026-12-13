import { FactoryRequestId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { requestCollaborationReadBody } from "./factoryCollaboration.ts";

describe("reading a request's collaboration snapshot", () => {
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
