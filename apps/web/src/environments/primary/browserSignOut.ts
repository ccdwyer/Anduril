import { Persistence } from "@t3tools/client-runtime/platform";
import type { AuthSessionId, EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { useEffect } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { runPrimaryHttp } from "../../lib/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useEnvironmentSessionId } from "../../state/session";
import { PrimaryEnvironmentHttpClient } from "./httpClient";

const channelName = (sessionId: string) => `anduril:browser-sign-out:${sessionId}`;

let leaving = false;
async function leave(environmentId: EnvironmentId) {
  if (leaving) return;
  leaving = true;
  const clear = Effect.gen(function* () {
    const cache = yield* Persistence.EnvironmentCacheStore;
    const owned = yield* Persistence.EnvironmentOwnedDataCleanup;
    yield* Effect.all([cache.clear(environmentId), owned.clear(environmentId)], {
      concurrency: "unbounded",
    });
  });
  await AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime).pipe(
    Effect.flatMap((context) => Effect.provide(clear, context)),
    Effect.timeout("5 seconds"),
    Effect.ignore,
    Effect.runPromise,
  );
  window.location.replace("/pair");
}

export function useBrowserSignOut(environmentId: EnvironmentId | null) {
  const sessionId = useEnvironmentSessionId(environmentId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Listen for sign-out in another tab for the lifetime of this session.
  useEffect(() => {
    if (!sessionId || !environmentId || window.desktopBridge) return;
    const channel = new BroadcastChannel(channelName(sessionId));
    channel.onmessage = () => void leave(environmentId);
    return () => channel.close();
  }, [environmentId, sessionId]);
}

export async function signOutBrowser(
  environmentId: EnvironmentId,
  expectedSessionId: AuthSessionId,
) {
  await runPrimaryHttp(
    PrimaryEnvironmentHttpClient.pipe(
      Effect.flatMap((client) => client.auth.signOutBrowser({ payload: { expectedSessionId } })),
    ),
  );
  const channel = new BroadcastChannel(channelName(expectedSessionId));
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin.
  channel.postMessage("signed-out");
  channel.close();
  await leave(environmentId);
}
