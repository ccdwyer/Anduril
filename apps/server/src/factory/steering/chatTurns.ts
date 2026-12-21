import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { BUILDER_UNMETERED_TURN } from "../builder/BuilderSessions.ts";
import { requestPause } from "../collaboration/RequestSettled.ts";
import { buildsDecision, buildsOffMessage } from "../execution/BuildsSwitch.ts";
import { FACTORY_FROZEN, readControlMode } from "./FactoryDrainControl.ts";
import { begunOutsideBuild, makeRequestOf, partOfBuild } from "./requestMembership.ts";
import { makeHeldThreadOf } from "./SteeringStopHolds.ts";

/** Shown to the client as is once a project owner settled the request. */
export const STOCK_SEND_SETTLED =
  "This factory request was settled. A project owner can reopen it to continue.";

/** Shown to the client as is while the request is deferred. */
export const STOCK_SEND_DEFERRED =
  "This factory request is deferred. Send again once its time comes or someone resumes it.";

/** Shown to the client as is while a person's Stop holds the thread's step (Fable 02:47 UTC). */
export const STOCK_SEND_STOPPED =
  "This step was stopped. Let it run again from the factory composer.";

/**
 * Why a person's own chat may not take a turn Factory did not price: a restart continuation or
 * their late answer. No build may, and a chat meets what a typed message meets there. Asked
 * inside the command that starts the turn, so an earlier look never decides.
 */
export const chatTurnRefusal = Effect.fn("Factory.chatTurnRefusal")(function* (
  threadId: string,
  projectId: string,
  continuedRunId: string | undefined,
) {
  const sql = yield* SqlClient.SqlClient;
  if (yield* partOfBuild(threadId)) return BUILDER_UNMETERED_TURN;
  // A build's agent can message a person's chat; that work must not go on without a price.
  if (continuedRunId !== undefined && !(yield* begunOutsideBuild(threadId, continuedRunId)))
    return BUILDER_UNMETERED_TURN;
  if ((yield* (yield* makeHeldThreadOf)(threadId)) !== null) return STOCK_SEND_STOPPED;
  const request = yield* (yield* makeRequestOf)(threadId);
  if (request === null) return BUILDER_UNMETERED_TURN;
  const pause = yield* requestPause(sql, request.requestId);
  if (pause !== null) return pause === "settled" ? STOCK_SEND_SETTLED : STOCK_SEND_DEFERRED;
  if ((yield* readControlMode(sql)) === "freeze") return FACTORY_FROZEN;
  const off = yield* buildsDecision(sql, projectId);
  return off === null ? null : buildsOffMessage(off);
});
