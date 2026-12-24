import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { FACTORY_LIVE_VIEWING_HTTP_PREFIX } from "@t3tools/contracts/factoryLiveViewing";
import { describe, expect, it, vi } from "vite-plus/test";
import { fetchLiveViewing } from "./liveViewingHttp";

const send = vi.hoisted(() => vi.fn<typeof fetch>());

vi.mock("../../../connection/runtime", async () => {
  const { EnvironmentRegistry, EnvironmentSupervisor } =
    await import("@t3tools/client-runtime/connection");
  const { Atom } = await import("effect/reactivity");
  const { FetchHttpClient } = await import("effect/http");
  const { Effect, Layer, Option, SubscriptionRef } = await import("effect");
  const registry = Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
    run: (environmentId: string, request: import("effect/Effect").Effect<unknown>) =>
      Effect.flatMap(
        SubscriptionRef.make(
          Option.some({
            environmentId,
            httpBaseUrl: "https://remote.example",
            target: { _tag: "PrimaryConnectionTarget" },
            httpAuthorization:
              environmentId === "cookie" ? null : { _tag: "Bearer", token: "synthetic" },
          }),
        ),
        (prepared) =>
          Effect.provideService(request, EnvironmentSupervisor.EnvironmentSupervisor, {
            prepared,
          } as never),
      ),
  } as never);
  return {
    connectionAtomRuntime: Atom.runtime(
      Layer.mergeAll(registry, FetchHttpClient.layer, Layer.succeed(FetchHttpClient.Fetch, send)),
    ),
  };
});

describe("authenticated live viewing HTTP", () => {
  const path = FACTORY_LIVE_VIEWING_HTTP_PREFIX + "/sessions/sample/stream";
  it("sends the selected environment's bearer credentials and retains cancellation after response headers", async () => {
    const controller = new AbortController();
    send.mockResolvedValueOnce(new Response("ok"));
    const response = await fetchLiveViewing(EnvironmentId.make("saved"), path, {
      signal: controller.signal,
    });
    expect(response.ok).toBe(true);
    const [url, options] = send.mock.calls.at(-1)!;
    expect(url).toBe("https://remote.example" + path);
    expect(options).toMatchObject({ credentials: "omit", redirect: "error", cache: "no-store" });
    expect(new Headers(options?.headers).get("authorization")).toBe("Bearer synthetic");
    expect(options?.signal?.aborted).toBe(false);
    controller.abort();
    expect(options?.signal?.aborted).toBe(true);
  });
  it("includes cookies for a cookie environment, preserves uploads and exposes denials", async () => {
    send.mockResolvedValueOnce(new Response(null, { status: 403 }));
    const response = await fetchLiveViewing(
      EnvironmentId.make("cookie"),
      FACTORY_LIVE_VIEWING_HTTP_PREFIX + "/sessions/sample/frames",
      {
        method: "POST",
        body: "{}",
        headers: { "content-type": "application/json", authorization: "invalid" },
      },
    );
    expect(response.status).toBe(403);
    const [, options] = send.mock.calls.at(-1)!;
    expect(options).toMatchObject({ credentials: "include", method: "POST", body: "{}" });
    const headers = new Headers(options?.headers);
    expect(headers.has("authorization")).toBe(false);
    expect(headers.get("content-type")).toBe("application/json");
  });
  it("rejects non-live-viewing and absolute paths before sending credentials", async () => {
    send.mockClear();
    await expect(
      fetchLiveViewing(EnvironmentId.make("saved"), "https://example.com" + path),
    ).rejects.toThrow();
    await expect(
      fetchLiveViewing(EnvironmentId.make("saved"), FACTORY_LIVE_VIEWING_HTTP_PREFIX + "/../other"),
    ).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });
});
