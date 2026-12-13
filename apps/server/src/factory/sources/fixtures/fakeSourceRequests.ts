import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  SourceRequestPort,
  SourceRequestPortError,
  SourceRequestStale,
  type SourceIntent,
} from "../SourceRequestPort.ts";

interface FakeRequest {
  revision: number;
  readonly owner: string;
  readonly versions: Array<{
    readonly revision: number;
    readonly actorId: string;
    readonly intent: SourceIntent;
  }>;
}

/**
 * Request intake as the port contract describes it: one request per id, a new version per
 * revision, approvals valid only at the revision they were given. Mutable so a test can fail
 * calls or revise from elsewhere, as a PM in the chat would.
 */
export const makeSourceRequests = () => {
  const requests = new Map<string, FakeRequest>();
  const commands = new Map<string, number>();
  const calls = { open: 0, revise: 0, inFlight: 0, maxInFlight: 0 };
  let failing = false;
  let loseNextReviseReply = false;
  let loseNextOpenReply = false;
  let refuseRevise = false;
  let noopNextRevise = false;
  const unavailable = () =>
    new SourceRequestPortError({ reason: "unavailable", message: "request intake unavailable" });
  const refused = () =>
    new SourceRequestPortError({ reason: "not_permitted", message: "not permitted" });
  // Yields while in flight so overlapping calls from concurrent syncs are visible.
  const tracked = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      calls.inFlight += 1;
      calls.maxInFlight = Math.max(calls.maxInFlight, calls.inFlight);
      yield* Effect.yieldNow;
      return yield* effect;
    }).pipe(Effect.ensuring(Effect.sync(() => void (calls.inFlight -= 1))));

  const service = SourceRequestPort.of({
    openRequest: ({ requestId, actorId, intent }) =>
      tracked(
        Effect.suspend(() => {
          calls.open += 1;
          if (failing) return Effect.fail(unavailable());
          const existing = requests.get(requestId);
          if (existing) return Effect.succeed({ intentRevision: existing.revision });
          requests.set(requestId, {
            revision: 0,
            owner: actorId,
            versions: [{ revision: 0, actorId, intent }],
          });
          if (loseNextOpenReply) {
            loseNextOpenReply = false;
            return Effect.fail(unavailable());
          }
          return Effect.succeed({ intentRevision: 0 });
        }),
      ),
    reviseIntent: ({ requestId, actorId, expectedIntentRevision, intent, commandId }) =>
      tracked(
        Effect.suspend(
          (): Effect.Effect<
            { readonly intentRevision: number },
            SourceRequestPortError | SourceRequestStale
          > => {
            calls.revise += 1;
            if (failing) return Effect.fail(unavailable());
            const done = commands.get(commandId);
            if (done !== undefined) return Effect.succeed({ intentRevision: done });
            const request = requests.get(requestId);
            if (!request) return Effect.fail(unavailable());
            if (request.revision !== expectedIntentRevision) {
              return Effect.fail(new SourceRequestStale({ current: request.revision }));
            }
            if (refuseRevise) return Effect.fail(refused());
            if (noopNextRevise) {
              noopNextRevise = false;
              commands.set(commandId, request.revision);
              return Effect.succeed({ intentRevision: request.revision });
            }
            request.revision += 1;
            request.versions.push({ revision: request.revision, actorId, intent });
            commands.set(commandId, request.revision);
            if (loseNextReviseReply) {
              loseNextReviseReply = false;
              return Effect.fail(unavailable());
            }
            return Effect.succeed({ intentRevision: request.revision });
          },
        ),
      ),
  });

  return {
    layer: Layer.succeed(SourceRequestPort, service),
    calls,
    request: (requestId: string) => requests.get(requestId),
    /** An approval given now; it stays valid only while the revision does not move. */
    approve: (requestId: string) => {
      const revision = requests.get(requestId)?.revision ?? -1;
      return () => requests.get(requestId)?.revision === revision;
    },
    reviseElsewhere: (requestId: string) => {
      const request = requests.get(requestId);
      if (request) request.revision += 1;
    },
    fail: () => {
      failing = true;
    },
    recover: () => {
      failing = false;
    },
    loseNextReviseReply: () => {
      loseNextReviseReply = true;
    },
    loseNextOpenReply: () => {
      loseNextOpenReply = true;
    },
    refuseRevisions: () => {
      refuseRevise = true;
    },
    /** The next revise stores nothing new, as when the intent text it would store is unchanged. */
    noopNextRevise: () => {
      noopNextRevise = true;
    },
  };
};
