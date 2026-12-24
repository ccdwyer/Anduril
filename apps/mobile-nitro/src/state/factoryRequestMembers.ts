import {
  readRequestCollaboration,
  type RequestCollaborationScope,
} from "@t3tools/client-runtime/state/factory-collaboration";
import { createRuntimeCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { CollaborationSnapshot } from "@t3tools/contracts/factoryCollaboration";
import { useEffect, useState } from "react";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { type MemberNames, memberNames } from "../features/factory/decisionCardText.ts";
import { appAtomRegistry } from "./registry.ts";

const read = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:factory:request-members",
  execute: (input: { environmentId: EnvironmentId; scope: RequestCollaborationScope }) =>
    readRequestCollaboration(input.environmentId, input.scope),
});

/** Names for the request's members, from the collaboration snapshot the web reads. */
export function useRequestMemberNames(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  requestId: FactoryRequestId,
  /** The viewer, from whoami; the server answers only for the actor it expects. */
  actorId: string | null,
): MemberNames {
  const [members, setMembers] = useState<CollaborationSnapshot["members"]>([]);
  useEffect(() => {
    if (actorId === null) return;
    let open = true;
    void runAtomCommand(appAtomRegistry, read, {
      environmentId,
      scope: { projectId, requestId, expectedActorId: actorId },
    }).then((result) => {
      if (open && result._tag === "Success") setMembers(result.value.members);
    });
    return () => {
      open = false;
    };
  }, [environmentId, projectId, requestId, actorId]);
  return memberNames(members);
}
