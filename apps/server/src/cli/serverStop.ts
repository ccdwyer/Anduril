import * as Effect from "effect/Effect";

// Read by the CLI's runMain teardown: a SIGTERM stops a running server cleanly, but interrupts a one-shot command.
let serverRunning = false;

export const markServerRunning = Effect.sync(() => {
  serverRunning = true;
});

export const isServerRunning = () => serverRunning;

let serverReady = false;

/** From here on a failure is not a failed start, so it does not take a new setting back. */
export const markServerReady = Effect.sync(() => {
  serverReady = true;
});

export const isServerReady = () => serverReady;
