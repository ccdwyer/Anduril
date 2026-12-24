import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ProjectRolePort, ProjectRoleSession } from "../roles/ProjectRolePort.ts";
import { ErrorWatchError } from "./ErrorWatchRecorder.ts";

const NOT_PROJECT_OWNER = "Only an owner of this project can see or decide its error watch.";

/**
 * Resolves the whole session through the role store. A subject alone never identifies anyone, and
 * the same refusal covers an unknown session, another project and a non-owner, so nothing leaks.
 */
export const requireProjectOwner = Effect.fn("ErrorWatchAccess.requireProjectOwner")(function* (
  roles: ProjectRolePort["Service"],
  projectId: ProjectId,
  session: ProjectRoleSession,
) {
  const principal = yield* roles.resolveActor(session).pipe(
    Effect.tapError((cause) =>
      Effect.logWarning("Error watch could not resolve a caller's project role", {
        projectId,
        reason: cause.message,
      }),
    ),
    Effect.mapError((cause) =>
      cause.reason === "store"
        ? new ErrorWatchError({ message: "Error watch could not check your project role." })
        : new ErrorWatchError({ reason: "not_permitted", message: NOT_PROJECT_OWNER }),
    ),
  );
  if (Option.isNone(principal) || !principal.value.rolesByProject[projectId]?.includes("owner")) {
    return yield* new ErrorWatchError({ reason: "not_permitted", message: NOT_PROJECT_OWNER });
  }
  return principal.value;
});
