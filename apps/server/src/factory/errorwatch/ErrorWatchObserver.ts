import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { VerifiedDeliveryObserver } from "../intake/webhooks/VerifiedDeliveryObservers.ts";
import { BUGSNAG_PLUGIN_NAME } from "../plugins/intake/bugsnag/BugsnagPlugin.ts";
import { SENTRY_PLUGIN_NAME } from "../plugins/intake/sentry/SentryPlugin.ts";
import { ErrorWatchFollowUp } from "./ErrorWatchFollowUp.ts";
import { ErrorWatchRecorder } from "./ErrorWatchRecorder.ts";

/** Set to `true` in a project's Sentry or Bugsnag intake binding to turn error watch on there. */
export const ERROR_WATCH_CONFIG_KEY = "errorWatch";

const WATCHED_PLUGINS: ReadonlySet<string> = new Set([SENTRY_PLUGIN_NAME, BUGSNAG_PLUGIN_NAME]);

/**
 * The entrance observer for error watch. The opt-in arrives with the delivery's binding config,
 * so a project that has not turned error watch on is never read from or refused. Blame for a new
 * (error, release) pair is only scheduled here; it runs after the entrance has answered.
 */
export const makeErrorWatchObserver = Effect.gen(function* () {
  const recorder = yield* ErrorWatchRecorder;
  const followUp = yield* Effect.serviceOption(ErrorWatchFollowUp);
  const observer: VerifiedDeliveryObserver = {
    name: "error-watch",
    observe: Effect.fn("ErrorWatchObserver.observe")(function* (delivery) {
      if (!WATCHED_PLUGINS.has(delivery.pluginName)) return;
      if (delivery.config[ERROR_WATCH_CONFIG_KEY] !== true) return;
      const result = yield* recorder.observeDelivery(delivery);
      if (result.newLinks > 0 && Option.isSome(followUp)) {
        yield* followUp.value.schedule(delivery.projectId);
      }
    }),
  };
  return observer;
});
