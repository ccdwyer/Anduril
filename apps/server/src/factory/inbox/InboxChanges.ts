import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import { type FactoryInboxChange, FactoryInboxError } from "@t3tools/contracts/factoryInbox";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { ProjectRolePort, type ProjectRoleSession } from "../roles/ProjectRolePort.ts";

/** One tick per burst of commits, so a busy factory cannot make every client re-read per event. */
const INBOX_TICK_WINDOW = "500 millis";

type Commit = FactoryRequestId | { projectId: ProjectId };
type Scope = NonNullable<FactoryInboxChange["changes"]>[number];

export const subscribeInboxChanges = (
  commits: Stream.Stream<Commit>,
  rolesOpt: Option.Option<ProjectRolePort["Service"]>,
  session: ProjectRoleSession,
  announceStart = false,
) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const roles = Option.orElse(yield* Effect.serviceOption(ProjectRolePort), () => rolesOpt);
      const refuse = (message: string) =>
        new FactoryInboxError({ message: `not_permitted: ${message}` });
      // Without a role service keep the legacy, content-free notice.
      let visible: (batch: readonly Commit[]) => Effect.Effect<readonly Scope[] | undefined> = () =>
        Effect.undefined;
      if (Option.isSome(roles)) {
        const port = roles.value;
        const principal = yield* port
          .resolveActor(session)
          .pipe(
            Effect.mapError((cause) => refuse(`Principal resolution failed: ${cause.message}`)),
          );
        if (Option.isNone(principal))
          return yield* refuse("Authenticated session is not mapped to a registered principal.");
        const { actorId } = principal.value;
        visible = Effect.fn("InboxChanges.visible")(
          function* (batch: readonly Commit[]) {
            const projects = new Set<ProjectId>();
            const requests = new Set<FactoryRequestId>();
            for (const change of batch) {
              if (typeof change === "string") requests.add(change);
              else projects.add(change.projectId);
            }
            const changes: Scope[] = [];
            for (const projectId of projects) {
              if (yield* port.canAccessProject({ actorId, projectId, action: "read_request" }))
                changes.push({ projectId });
            }
            if (requests.size) {
              const readable = yield* port.listVisibleRequestIds(actorId, [...requests]);
              for (const requestId of readable) {
                const project = yield* port.getProjectForRequest(requestId);
                if (Option.isSome(project)) changes.push({ projectId: project.value, requestId });
              }
            }
            return changes;
          },
          Effect.orElseSucceed(() => []),
        );
      }
      const ticks = commits.pipe(
        Stream.groupedWithin(256, INBOX_TICK_WINDOW),
        Stream.mapEffect(visible),
        Stream.filter((changes) => changes === undefined || changes.length > 0),
        Stream.mapEffect((changes) =>
          Clock.currentTimeMillis.pipe(
            Effect.map((serverNow): FactoryInboxChange => ({
              serverNow,
              ...(changes ? { changes } : {}),
            })),
          ),
        ),
      );
      // Both queues are already listening. Close the gap between the client's read and subscribe.
      if (!announceStart) return ticks;
      const ready: FactoryInboxChange = { serverNow: yield* Clock.currentTimeMillis };
      return Stream.concat(Stream.make(ready), ticks);
    }),
  );
