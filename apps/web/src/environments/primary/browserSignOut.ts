import { Persistence } from "@t3tools/client-runtime/platform";
import type { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Exit from "effect/Exit";
import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useEffect } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { runPrimaryHttp } from "../../lib/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useEnvironmentSessionId } from "../../state/session";
import { fetchSessionState } from "./auth";
import { PrimaryEnvironmentHttpClient } from "./httpClient";

const channelName = (sessionId: string) => `anduril:browser-sign-out:${sessionId}`;

export async function browserSignOutPath<E>(
  clearCache: Effect.Effect<void, E>,
  clearDrafts: Effect.Effect<void, E>,
) {
  const result = await Effect.all([Effect.exit(clearCache), Effect.exit(clearDrafts)], {
    concurrency: "unbounded",
  }).pipe(Effect.timeout("5 seconds"), Effect.runPromiseExit);
  return Exit.isSuccess(result) && result.value.every(Exit.isSuccess)
    ? "/pair"
    : "/pair?cleanup=incomplete";
}

let leaving = false;
async function leave(environmentId: EnvironmentId) {
  if (leaving) return;
  leaving = true;
  const runtime = AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime);
  const path = await browserSignOutPath(
    Effect.flatMap(runtime, (context) =>
      Context.get(context, Persistence.EnvironmentCacheStore).clear(environmentId),
    ),
    Effect.flatMap(runtime, (context) =>
      Context.get(context, Persistence.EnvironmentOwnedDataCleanup).clear(environmentId),
    ),
  );
  window.location.replace(path);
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
  leavePage = leave,
) {
  try {
    await runPrimaryHttp(
      PrimaryEnvironmentHttpClient.pipe(
        Effect.flatMap((client) => client.auth.signOutBrowser({ payload: { expectedSessionId } })),
      ),
    );
  } catch (error) {
    const session = await fetchSessionState();
    if (session.authenticated && (!session.sessionId || session.sessionId === expectedSessionId))
      throw error;
  }
  const channel = new BroadcastChannel(channelName(expectedSessionId));
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin.
  channel.postMessage("signed-out");
  channel.close();
  await leavePage(environmentId);
}
