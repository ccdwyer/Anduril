import { CommandId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Random from "effect/Random";

import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as SteeringUpstreamDelivery from "./SteeringUpstreamDelivery.ts";
import { SteeringTurnControl, SteeringTurnControlError } from "./SteeringTurnControl.ts";

/**
 * Stop interrupts the attempt's own upstream run, never the thread's latest one, so a run that
 * already ended is left alone and a later run is never touched. One turn per run in B1.
 */
export const layer = Layer.effect(
  SteeringTurnControl,
  Effect.gen(function* () {
    const port = yield* SteeringUpstreamDelivery.makePort;
    const threads = yield* ThreadManagement.ThreadManagementService;
    return SteeringTurnControl.of({
      interrupt: Effect.fn("SteeringUpstreamTurnControl.interrupt")(
        function* ({ attemptId, turnEpoch }) {
          const target = yield* port.target(attemptId);
          if (target === null) return;
          const shell = yield* threads.getThreadShell(target.threadId);
          if (shell === null) return;
          // A fresh id per try, so a refused interrupt never blocks a resend of the Stop.
          yield* threads.interruptThread({
            projectId: shell.projectId,
            commandId: CommandId.make(
              `factory-stop:${attemptId}:${turnEpoch}:${yield* Random.nextInt}`,
            ),
            threadId: target.threadId,
            runId: target.runId,
            reason: "Stopped from the factory composer",
          });
        },
        Effect.mapError((cause) => new SteeringTurnControlError({ cause })),
      ),
    });
  }),
);
