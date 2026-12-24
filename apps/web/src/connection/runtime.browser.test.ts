import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { browserSignOutPath, signOutBrowser } from "../environments/primary/browserSignOut";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import { connectionAtomRuntime } from "./runtime";

function visit(path: string): Disposable {
  const previous = `${window.location.pathname}${window.location.search}`;
  window.history.replaceState(window.history.state, "", path);
  return {
    [Symbol.dispose]: () => window.history.replaceState(window.history.state, "", previous),
  };
}

describe("connectionAtomRuntime", () => {
  it("clears drafts even when the cache fails and warns on the pairing page", async () => {
    const clearDrafts = vi.fn();
    const path = await browserSignOutPath(
      Effect.fail("cache unavailable"),
      Effect.sync(clearDrafts),
    );
    expect(clearDrafts).toHaveBeenCalledOnce();
    expect(path).toBe("/pair?cleanup=incomplete");
  });

  it("clears data after a lost sign-out reply when the session is gone", async () => {
    using request = vi
      .spyOn(window, "fetch")
      .mockRejectedValueOnce(new TypeError("reply lost"))
      .mockImplementation(async () =>
        Response.json({
          authenticated: false,
          auth: {
            policy: "loopback-browser",
            bootstrapMethods: [],
            sessionMethods: [],
            sessionCookieName: "session",
          },
        }),
      );
    const clearCache = vi.fn();
    const clearDrafts = vi.fn();
    const navigate = vi.fn();
    await signOutBrowser(EnvironmentId.make("local"), AuthSessionId.make("current"), async () => {
      navigate(await browserSignOutPath(Effect.sync(clearCache), Effect.sync(clearDrafts)));
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(clearCache).toHaveBeenCalledOnce();
    expect(clearDrafts).toHaveBeenCalledOnce();
    expect(navigate).toHaveBeenCalledWith("/pair");

    for (const url of ["/pair", "/pair?cleanup=incomplete"]) {
      using _page = visit(url);
      using socket = vi.spyOn(window, "WebSocket");
      const registry = AtomRegistry.make();
      using _mounted = { [Symbol.dispose]: registry.mount(connectionAtomRuntime) };
      await vi.waitFor(() => {
        const result = registry.get(connectionAtomRuntime);
        expect(AsyncResult.isFailure(result) && String(Cause.squash(result.cause))).toContain(
          "Signed out",
        );
      });
      expect(socket).not.toHaveBeenCalled();
    }
  });

  it("connects to no environment on the guest page", async () => {
    using _page = visit("/guest?share=share-1");
    using socket = vi.spyOn(window, "WebSocket");
    const registry = AtomRegistry.make();
    using _mounted = { [Symbol.dispose]: registry.mount(connectionAtomRuntime) };
    await vi.waitFor(() => {
      const result = registry.get(connectionAtomRuntime);
      expect(AsyncResult.isFailure(result) && String(Cause.squash(result.cause))).toContain(
        "The guest page has no environment connection.",
      );
    });
    expect(socket).not.toHaveBeenCalled();
  });
});
