import { type FactoryRequestId, FactoryInboxError } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { ProjectRolePort, type ProjectRoleSession } from "../c1/ports/ProjectRolePort.ts";

/** One tick per burst of commits, so a busy factory cannot make every client re-read per event. */
export const INBOX_TICK_WINDOW = "500 millis";

/**
 * M5-1: tells a client that something it can read changed, after the change commits. The tick
 * carries no request ids; the client re-reads the inbox under its own access, so one person acting
 * once clears the alert on every client that person or anyone else has open.
 */
export const subscribeInboxChanges = (
  commits: Stream.Stream<FactoryRequestId>,
  rolesOpt: Option.Option<ProjectRolePort["Service"]>,
  session: ProjectRoleSession,
) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const roles = Option.orElse(yield* Effect.serviceOption(ProjectRolePort), () => rolesOpt);
      const refuse = (message: string) =>
        new FactoryInboxError({ message: `not_permitted: ${message}` });
      let visible = (ids: readonly FactoryRequestId[]) => Effect.succeed(ids.length > 0);
      if (Option.isSome(roles)) {
        const principal = yield* roles.value
          .resolveActor(session)
          .pipe(
            Effect.mapError((cause) => refuse(`Principal resolution failed: ${cause.message}`)),
          );
        if (Option.isNone(principal))
          return yield* refuse("Authenticated session is not mapped to a registered principal.");
        const { actorId } = principal.value;
        // Re-checked per burst: a member removed mid-stream stops hearing about their old projects.
        visible = (ids) =>
          roles.value.listVisibleRequestIds(actorId, ids).pipe(
            Effect.map((readable) => readable.length > 0),
            Effect.orElseSucceed(() => false),
          );
      }
      return commits.pipe(
        Stream.groupedWithin(256, INBOX_TICK_WINDOW),
        Stream.filterEffect((ids) => visible([...new Set(ids)])),
        Stream.mapEffect(() =>
          Clock.currentTimeMillis.pipe(Effect.map((serverNow) => ({ serverNow }))),
        ),
      );
    }),
  );
