import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { executeConnectedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { FACTORY_LIVE_VIEWING_HTTP_PREFIX } from "@t3tools/contracts/factoryLiveViewing";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";

const allowed = (path: string) =>
  path.startsWith(FACTORY_LIVE_VIEWING_HTTP_PREFIX + "/") ||
  [
    "/api/factory/team",
    "/api/factory/identity",
    "/api/factory/remote-checks",
    "/api/factory/collaboration",
    "/api/factory/invitations",
    "/api/factory/team-requests",
    "/api/factory/computer-setup",
    "/api/factory/backup",
    "/api/factory/member-settings",
  ].includes(path);
class FactoryTransportError extends Schema.TaggedError<FactoryTransportError>()(
  "FactoryTransportError",
  { cause: Schema.Defect() },
) {}

/** Sign the actual Factory path, including on a renewed relay origin. */
export async function fetchFactoryHttp(
  environmentId: EnvironmentId,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const method = init.method ?? "GET";
  if ((method !== "GET" && method !== "POST") || !allowed(path)) {
    throw new Error("Invalid Factory request");
  }
  let url: string;
  let denied: Response | undefined;
  const request = Effect.flatMap(EnvironmentRegistry.EnvironmentRegistry, (registry) =>
    registry.run(
      environmentId,
      executeConnectedEnvironmentHttpRequest<"connect", Response, FactoryTransportError, never>({
        // Factory routes are raw HTTP endpoints outside the generated API.
        // Use the connected URL builder only to obtain its authenticated origin.
        group: "connect",
        method,
        url: (urls) => {
          const endpoint = new URL(path, urls.linkState());
          if (!allowed(endpoint.pathname) || endpoint.origin !== new URL(urls.linkState()).origin) {
            throw new Error("Invalid Factory path");
          }
          url = endpoint.href;
          return url;
        },
        timeoutMs:
          path === "/api/factory/computer-setup"
            ? 22 * 60_000
            : path === "/api/factory/team-requests"
              ? 60_000
              : 15_000,
        request: ({ headers }) =>
          Effect.flatMap(FetchHttpClient.Fetch, (send) =>
            Effect.tryPromise({
              try: (signal) => {
                const merged = new Headers(init.headers);
                merged.delete("authorization");
                merged.delete("dpop");
                if (headers.authorization) merged.set("authorization", headers.authorization);
                if (headers.dpop) merged.set("dpop", headers.dpop);
                return send(url, {
                  ...init,
                  method,
                  headers: merged,
                  credentials: headers.authorization ? "omit" : "include",
                  cache: "no-store",
                  redirect: "error",
                  signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal,
                });
              },
              catch: (cause) => new FactoryTransportError({ cause }),
            }),
          ),
        isUnauthorizedResponse: (response: Response) => {
          if (response.status !== 401) return false;
          denied = response;
          return true;
        },
      }),
    ),
  );
  try {
    return await Effect.runPromise(
      AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime).pipe(
        Effect.flatMap((context) => Effect.provide(request, context)),
      ),
      init.signal ? { signal: init.signal } : undefined,
    );
  } catch (error) {
    init.signal?.throwIfAborted();
    if (denied) return denied;
    throw error;
  }
}
