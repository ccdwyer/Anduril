import "../../index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { FactoryRolesError, FACTORY_ROLES_WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

// The shell subscription and its HTTP client outlive a test. This app must start with this chat.
it("reaches Factory sign-in from an existing chat in one action and retains the chat", async () => {
  const thread = threadWithHistory("factory-sign-in", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  using _access = answerRpc(FACTORY_ROLES_WS_METHODS.whoami, () =>
    Effect.fail(
      new FactoryRolesError({ reason: "not_found", signInRequired: true, message: "Sign in" }),
    ),
  );
  const send = window.fetch;
  using _http = vi.spyOn(window, "fetch").mockImplementation(async (url, init) => {
    const path = new URL(url instanceof Request ? url.url : String(url), location.href).pathname;
    if (path === "/api/factory/identity")
      return Response.json({
        enabled: true,
        authenticated: false,
        actorId: null,
        expiresAtMs: null,
      });
    return send(url, init);
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const workspace = page.getByRole("link", { name: "Open Factory workspace" });
  await expect.element(workspace).toBeVisible();
  expect(workspace.element().closest('[role="status"]')?.textContent).toContain("Sign in with SSO");
  await userEvent.click(workspace);
  await expect.element(page.getByRole("button", { name: "Sign in with SSO" })).toBeVisible();
  expect(router.state.location.search).toMatchObject({
    env: ENVIRONMENT_ID,
    factoryProject: PROJECT_ID,
    section: "board",
    request: thread.id,
  });
  expect(workspace.query()).toBeNull();
});
