import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { RegistryContext } from "@effect/atom-react";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { Route as Welcome } from "../routes/welcome";
import { Route as Chat } from "../routes/_chat.index";
import { environmentCatalog } from "../connection/catalog";

it.each(["hosted read", "desktop read", "hosted backup"])(
  "offers retry after a failed %s",
  async (mode) => {
    const registry = AtomRegistry.make();
    using _cleanup = {
      [Symbol.dispose]() {
        registry.dispose();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      },
    };
    const desktop = mode === "desktop read";
    const writes: string[] = [];
    let locked = true;
    let attempts = 0;
    if (desktop) {
      vi.stubGlobal("desktopBridge", {
        getSystemLocale: () => "en-US",
        getClientPlatform: () => "darwin",
        getLocalEnvironmentEnabled: () => false,
        getLocalEnvironmentBootstraps: () => [],
        getConnectionCatalog: async () => {
          attempts++;
          if (locked) throw new Error("locked");
          return null;
        },
      });
    } else {
      vi.stubEnv("VITE_HOSTED_APP_CHANNEL", "latest");
      const get = IDBObjectStore.prototype.get;
      vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (
        this: IDBObjectStore,
        key,
      ) {
        if (this.name === "catalog" && key === "document") {
          attempts++;
          if (locked && mode === "hosted read") throw new Error("locked");
          if (locked && mode === "hosted backup") {
            const request = get.call(this, key);
            Object.defineProperty(request, "result", { value: "{invalid" });
            return request;
          }
        }
        return get.call(this, key);
      });
      const put = IDBObjectStore.prototype.put;
      vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
        this: IDBObjectStore,
        value,
        key,
      ) {
        const request = put.call(this, value, key);
        if (this.name === "catalog") {
          writes.push(String(key));
          if (String(key).startsWith("document:corrupt:")) this.transaction.abort();
        }
        return request;
      });
    }
    const root = createRootRoute();
    const shell = createRoute({ getParentRoute: () => root, id: "_chat" });
    const index = createRoute({
      getParentRoute: () => shell,
      path: "/",
      component: Chat.options.component!,
    });
    const welcome = createRoute({
      getParentRoute: () => root,
      path: "welcome",
      component: Welcome.options.component!,
    });
    const router = createRouter({
      routeTree: root.addChildren([shell.addChildren([index]), welcome]),
      history: createMemoryHistory({ initialEntries: [desktop ? "/welcome#projects:demo" : "/"] }),
      context: { authGateState: { status: desktop ? "authenticated" : "hosted-static" } },
    });

    await router.load();
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <RouterProvider router={router} />
      </RegistryContext.Provider>,
      { router: false },
    );

    await expect.poll(() => attempts).toBeGreaterThan(0);
    await expect.poll(() => registry.get(environmentCatalog.catalogFailureAtom)).not.toBeNull();
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("Could not read saved connections.");
    if (mode === "hosted backup")
      expect(writes).toEqual([expect.stringMatching(/^document:corrupt:/)]);
    locked = false;
    await screen.getByRole("button", { name: "Try again" }).click();
    await expect.poll(() => registry.get(environmentCatalog.catalogValueAtom).isReady).toBe(true);
    await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  },
);
