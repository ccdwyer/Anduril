import "../../index.css";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { readUnsentInput, saveUnsentInput, unsentKey } from "../ideation/unsentInput";
import { authorizationTarget, FactoryIdentity } from "./FactoryIdentity";

const http = vi.hoisted(() => vi.fn<typeof import("../factoryHttp").fetchFactoryHttp>());
vi.mock(import("../factoryHttp"), () => ({ fetchFactoryHttp: http }));
// oxlint-disable-next-line t3code/no-wall-clock-in-tests -- Only creates a future session expiry. No assertion measures elapsed time.
const fixtureExpiry = () => Date.now() + 600000;
const inactive = { enabled: true, authenticated: false, actorId: null, expiresAtMs: null };
const state = "a".repeat(43);
const redirectUri = location.origin + "/factory-oidc-callback.html";
const authorizationUrl =
  "https://identity.example/authorize?" + new URLSearchParams({ state, redirect_uri: redirectUri });

const saveUnsent = () => {
  const key = unsentKey("local", "chat", "Alice");
  saveUnsentInput(key, {
    projectId: "alpha",
    input: { text: "Not sent yet", fromApproval: false },
    editingVersion: undefined,
    wording: undefined,
    platform: undefined,
    answers: undefined,
    base: null,
    previous: null,
  });
  return key;
};

it("rejects another origin, insecure authorization and ambiguous state", () => {
  for (const url of [
    authorizationUrl.replace("https:", "http:"),
    authorizationUrl + "&state=x",
    authorizationUrl.replace("redirect_uri", "other"),
  ]) {
    expect(() =>
      authorizationTarget({ authorizationUrl: url, redirectUri }, location.origin),
    ).toThrow();
  }
  expect(() =>
    authorizationTarget({ authorizationUrl, redirectUri }, "https://other.example"),
  ).toThrow();
});

it.each([false, true])(
  "exchanges the paired proof once and refreshes on sign-out (lost finish response %s)",
  async (lost) => {
    http.mockReset();
    const refresh = vi.fn();
    http
      .mockResolvedValueOnce(Response.json(inactive))
      .mockResolvedValueOnce(Response.json({ authorizationUrl, redirectUri }));
    if (lost) http.mockRejectedValueOnce(new Error("Dropped finish response"));
    http
      .mockResolvedValueOnce(
        Response.json({
          ...inactive,
          authenticated: true,
          actorId: "Alice",
          expiresAtMs: fixtureExpiry(),
        }),
      )
      .mockResolvedValueOnce(Response.json(inactive));
    const close = vi.fn();
    const open = vi.spyOn(window, "open").mockReturnValue({
      opener: null,
      close,
      location: {
        replace: (href: string) => {
          expect(href).toBe(authorizationUrl);
          const callback = new BroadcastChannel("factory-oidc-" + state);
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is origin scoped and has no targetOrigin parameter.
          callback.postMessage({ state, code: "one-time", actorId: "ignored" });
          callback.close();
        },
      },
    } as unknown as Window);
    try {
      await using screen = await render(
        <FactoryIdentity
          dirty={false}
          environmentId={EnvironmentId.make("local")}
          refresh={refresh}
        />,
      );
      await userEvent.click(screen.getByText("Sign in with SSO"));
      await expect.element(screen.getByText("Signed in as Alice")).toBeVisible();
      expect(JSON.parse(String(http.mock.calls[2]?.[2]?.body))).toEqual({
        action: "finish",
        state,
        code: "one-time",
      });
      expect(close).toHaveBeenCalledOnce();
      const unsent = saveUnsent();
      await userEvent.click(screen.getByText("Sign out"));
      await expect.element(screen.getByText("Sign in with SSO")).toBeVisible();
      expect(readUnsentInput(unsent)).toBeUndefined();
      expect(refresh).toHaveBeenCalledTimes(2);
      expect(actions()).toEqual([
        "status",
        "start",
        "finish",
        ...(lost ? ["status"] : []),
        "logout",
      ]);
    } finally {
      open.mockRestore();
    }
  },
);

it("explains an incomplete organization sign-in without sending a proof or blaming pop-ups", async () => {
  const refresh = vi.fn();
  http
    .mockReset()
    .mockResolvedValueOnce(Response.json(inactive))
    .mockResolvedValueOnce(Response.json({ authorizationUrl, redirectUri }));
  const close = vi.fn();
  using open = vi.spyOn(window, "open").mockReturnValue({
    opener: null,
    close,
    location: {
      replace: () => {
        const callback = new BroadcastChannel("factory-oidc-" + state);
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is origin scoped and has no targetOrigin parameter.
        callback.postMessage({ state, code: null });
        callback.close();
      },
    },
  } as unknown as Window);
  await using screen = await render(
    <FactoryIdentity dirty={false} environmentId={EnvironmentId.make("local")} refresh={refresh} />,
  );
  await userEvent.click(screen.getByText("Sign in with SSO"));
  const alert = screen.getByRole("alert");
  await expect.element(alert).toBeVisible();
  expect(alert.element().textContent).not.toContain("pop-ups");
  expect(alert.element().textContent).toContain("organization administrator");
  await expect.element(screen.getByText("Sign in with SSO")).toBeEnabled();
  expect(actions()).toEqual(["status", "start"]);
  expect(refresh).not.toHaveBeenCalled();
  expect(open).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  http
    .mockResolvedValueOnce(Response.json(inactive))
    .mockResolvedValueOnce(Response.json(signedIn()));
  await act(() => {
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
  });
  expect(actions()).toEqual(["status", "start", "status"]);
  expect(alert.query()).not.toBeNull();
  window.dispatchEvent(new Event("blur"));
  window.dispatchEvent(new Event("focus"));
  await expect.element(screen.getByText("Signed in as Alice")).toBeVisible();
  expect(alert.query()).toBeNull();
  expect(refresh).toHaveBeenCalledOnce();
});

it("lets a member retry a blocked popup and cancel the next login without an error", async () => {
  http.mockReset();
  http
    .mockResolvedValueOnce(Response.json(inactive))
    .mockResolvedValueOnce(Response.json({ authorizationUrl, redirectUri }));
  const close = vi.fn();
  const open = vi
    .spyOn(window, "open")
    .mockImplementationOnce(() => {
      throw new DOMException("Pop-ups blocked", "NotAllowedError");
    })
    .mockReturnValue({ opener: null, close, location: { replace: vi.fn() } } as unknown as Window);
  try {
    await using screen = await render(
      <FactoryIdentity
        dirty={false}
        environmentId={EnvironmentId.make("local")}
        refresh={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByText("Sign in with SSO"));
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(
        "Could not verify organization sign-in. Check the connection and allow pop-ups in your browser.",
      );
    expect(actions()).toEqual(["status"]);
    await userEvent.click(screen.getByText("Sign in with SSO"));
    await userEvent.click(screen.getByText("Cancel"));
    await expect.element(screen.getByText("Sign in with SSO")).toBeVisible();
    expect(screen.getByRole("alert").query()).toBeNull();
    expect(close).toHaveBeenCalledOnce();
    expect(http).toHaveBeenCalledTimes(2);
  } finally {
    open.mockRestore();
  }
});

it("rechecks a paired session on return and refreshes permissions after sign-out elsewhere", async () => {
  http.mockReset();
  const refresh = vi.fn();
  const alice = {
    ...inactive,
    authenticated: true,
    actorId: "Alice",
    expiresAtMs: fixtureExpiry(),
  };
  http
    .mockResolvedValueOnce(Response.json(alice))
    .mockResolvedValueOnce(Response.json(alice))
    .mockResolvedValueOnce(Response.json(inactive));
  await using screen = await render(
    <FactoryIdentity dirty={false} environmentId={EnvironmentId.make("local")} refresh={refresh} />,
  );
  await expect.element(screen.getByText("Signed in as Alice")).toBeVisible();
  window.dispatchEvent(new Event("blur"));
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(2));
  expect(refresh).not.toHaveBeenCalled();
  window.dispatchEvent(new Event("blur"));
  window.dispatchEvent(new Event("focus"));
  await expect.element(screen.getByText("Sign in with SSO")).toBeVisible();
  expect(refresh).toHaveBeenCalledTimes(1);
});

const signedIn = () => ({
  ...inactive,
  authenticated: true,
  actorId: "Alice",
  expiresAtMs: fixtureExpiry(),
});
const actions = () => http.mock.calls.map((call) => JSON.parse(String(call[2]?.body)).action);

it.each(["status", "logout"])(
  "recovers from a stalled %s without replaying an account change",
  async (step) => {
    const deadline = new AbortController();
    using timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    http.mockReset();
    if (step === "logout") http.mockResolvedValueOnce(Response.json(signedIn()));
    http.mockImplementationOnce(
      (_environment, _path, init) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("Timed out")), {
            once: true,
          });
        }),
    );
    http.mockResolvedValueOnce(Response.json(inactive));
    await using screen = await render(
      <FactoryIdentity
        dirty={false}
        environmentId={EnvironmentId.make("local")}
        refresh={vi.fn()}
      />,
    );
    if (step === "logout") await userEvent.click(screen.getByText("Sign out"));
    expect(actions().at(-1)).toBe(step);
    timeout.mockRestore();
    await act(async () => deadline.abort());
    if (step === "status") {
      expect(screen.getByText("Retry").query()).not.toBeNull();
      expect(screen.getByRole("alert").element().textContent).not.toContain("pop-ups");
      await userEvent.click(screen.getByText("Retry"));
    }
    expect(actions()).toEqual(
      step === "status" ? ["status", "status"] : ["status", "logout", "status"],
    );
    await expect.element(screen.getByText("Sign in with SSO")).toBeVisible();
  },
);

it("retries a lost status on return without changing accounts or discarding a draft", async () => {
  http.mockReset();
  const refresh = vi.fn();
  const retry = Promise.withResolvers<Response>();
  http
    .mockResolvedValueOnce(Response.json(signedIn()))
    .mockRejectedValueOnce(new Error("Offline"))
    .mockReturnValueOnce(retry.promise);
  await using screen = await render(
    <FactoryIdentity dirty environmentId={EnvironmentId.make("local")} refresh={refresh} />,
  );
  await expect.element(screen.getByText("Signed in as Alice")).toBeVisible();
  window.dispatchEvent(new Event("blur"));
  window.dispatchEvent(new Event("focus"));
  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(screen.getByText("Sign out").query()).toBeNull();
  await userEvent.click(screen.getByText("Retry"));
  expect(screen.getByText("Checking session…").query()).not.toBeNull();
  retry.resolve(Response.json(inactive));
  await expect.element(screen.getByText("Sign in with SSO")).toBeDisabled();
  expect(actions()).toEqual(["status", "status", "status"]);
  expect(refresh).toHaveBeenCalled();
});

it("removes unsent text when neither the sign-out nor the check after it is answered", async () => {
  http
    .mockReset()
    .mockResolvedValueOnce(Response.json(signedIn()))
    .mockRejectedValue(new Error("Disconnected"));
  await using screen = await render(
    <FactoryIdentity dirty={false} environmentId={EnvironmentId.make("local")} refresh={vi.fn()} />,
  );
  const unsent = saveUnsent();
  await userEvent.click(screen.getByText("Sign out"));
  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(readUnsentInput(unsent)).toBeUndefined();
});

it("checks the paired session instead of replaying a sign-out when the response is lost", async () => {
  http.mockReset();
  const refresh = vi.fn();
  http
    .mockResolvedValueOnce(Response.json(signedIn()))
    .mockRejectedValueOnce(new Error("Disconnected"))
    .mockResolvedValueOnce(Response.json(inactive));
  await using screen = await render(
    <FactoryIdentity dirty={false} environmentId={EnvironmentId.make("local")} refresh={refresh} />,
    { locale: "es" },
  );
  await expect.element(screen.getByText(/Alice/)).toBeVisible();
  expect(screen.container.textContent).toContain("Sesión iniciada como Alice");
  await userEvent.click(screen.getByText("Cerrar sesión"));
  await vi.waitFor(() => expect(actions()).toEqual(["status", "logout", "status"]));
  await expect.element(screen.getByText("Iniciar sesión con SSO")).toBeVisible();
  expect(screen.getByRole("alert").query()).toBeNull();
  expect(refresh).toHaveBeenCalledOnce();
});

it("keeps a long sign-in identifier and Sign out inside a narrow workspace", async () => {
  const actorId = "session:" + "a".repeat(64);
  http.mockReset().mockResolvedValueOnce(Response.json({ ...signedIn(), actorId }));
  await using screen = await render(
    <div style={{ width: 320 }}>
      <FactoryIdentity
        dirty={false}
        environmentId={EnvironmentId.make("local")}
        refresh={vi.fn()}
      />
    </div>,
  );
  const bar = screen.getByTestId("factory-identity").element();
  await expect.element(screen.getByText("Signed in as " + actorId)).toBeVisible();
  expect(bar.scrollWidth).toBeLessThanOrEqual(bar.clientWidth);
  const signOut = screen.getByRole("button", { name: "Sign out" }).element();
  expect(signOut.getBoundingClientRect().right).toBeLessThanOrEqual(
    bar.getBoundingClientRect().right,
  );
});

it("identifies the still-signed-in member after an unconfirmed sign-out", async () => {
  http
    .mockReset()
    .mockResolvedValueOnce(Response.json(signedIn()))
    .mockRejectedValueOnce(new Error("Lost sign-out response"))
    .mockResolvedValueOnce(Response.json(signedIn()));
  await using screen = await render(
    <FactoryIdentity dirty={false} environmentId={EnvironmentId.make("local")} refresh={vi.fn()} />,
  );
  await userEvent.click(screen.getByText("Sign out"));
  const alert = screen.getByRole("alert");
  await expect.element(alert).toBeVisible();
  expect(alert.element().textContent).toContain("Signed in as Alice");
  expect(alert.element().textContent).toContain("try signing out again");
  expect(alert.element().textContent).not.toContain("pop-ups");
  await expect.element(screen.getByText("Sign out")).toBeEnabled();
  expect(actions()).toEqual(["status", "logout", "status"]);
});

it("retries only status when neither the sign-out nor its follow-up can be confirmed", async () => {
  http.mockReset();
  const refresh = vi.fn();
  http
    .mockResolvedValueOnce(Response.json(signedIn()))
    .mockRejectedValueOnce(new Error("Disconnected"))
    .mockRejectedValueOnce(new Error("Still disconnected"))
    .mockResolvedValueOnce(Response.json(signedIn()));
  await using screen = await render(
    <FactoryIdentity dirty={false} environmentId={EnvironmentId.make("local")} refresh={refresh} />,
  );
  await userEvent.click(screen.getByText("Sign out"));
  await vi.waitFor(() => expect(actions()).toEqual(["status", "logout", "status"]));
  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(screen.getByRole("alert").element().textContent).not.toContain("pop-ups");
  expect(screen.container.textContent).not.toContain("Signed in as Alice");
  await userEvent.click(screen.getByText("Retry"));
  await expect.element(screen.getByText("Signed in as Alice")).toBeVisible();
  expect(actions()).toEqual(["status", "logout", "status", "status"]);
});
