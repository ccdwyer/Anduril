import "../../index.css";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  FactorySteeringSetControlRefused,
  type SteeringGetControlResult,
} from "@t3tools/contracts/factorySteeringRpc";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";

import { FactoryControlStatus } from "./FactoryControlStatus";

const env = EnvironmentId.make("env");
const state = vi.hoisted(() => ({
  control: null as SteeringGetControlResult | null,
  refresh: vi.fn(),
  set: vi.fn(),
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({ data: state.control, refresh: state.refresh })) as never,
}));
vi.mock(import("../steering/steeringRpc"), async (original) => ({
  ...(await original()),
  setFactoryControl: state.set as never,
}));

const open: SteeringGetControlResult = {
  mode: "open",
  setBy: null,
  setByName: null,
  setAtMs: null,
  reason: null,
  liftableBy: "global_operator",
  canSet: false,
  canLift: false,
};

// Each test sets the control it needs; reset the spies it reads.
const current = () => {
  if (state.control === null) throw new Error("No control set");
  return state.control;
};

const fresh = (control: SteeringGetControlResult) => {
  state.control = control;
  state.refresh.mockReset();
  state.set.mockReset();
};

it("shows nothing to people who cannot change an open factory", async () => {
  fresh(open);
  await using screen = await render(<FactoryControlStatus environmentId={env} />);
  expect(screen.container.textContent).toBe("");
});

it("hides only idle controls when Board tools are closed", async () => {
  fresh({ ...open, canSet: true, canLift: true });
  await using screen = await render(<FactoryControlStatus environmentId={env} hideOpen />);
  expect(screen.container.textContent).toBe("");
  for (const mode of ["drain", "freeze"] as const) {
    state.control = { ...current(), mode, reason: "Paused for maintenance" };
    await screen.rerender(<FactoryControlStatus environmentId={env} hideOpen />);
    await expect.element(screen.getByRole("button", { name: "Resume" })).toBeVisible();
    expect(screen.container.textContent).toContain(
      mode === "freeze" ? "Factory frozen" : "New requests paused",
    );
  }
});

it("tells everyone a stop is in force, who set it and who can lift it, read-only", async () => {
  fresh({
    ...open,
    mode: "freeze",
    setBy: "op:olu" as never,
    setByName: "Olu Operator",
    setAtMs: Date.UTC(2026, 11, 12, 21, 0),
    reason: "Bad deploy",
  });
  await using screen = await render(<FactoryControlStatus environmentId={env} />);
  const status = screen.getByRole("status");
  await expect.poll(() => status.element().textContent).toContain("Factory frozen");
  const text = status.element().textContent;
  expect(text).toContain(
    "New builds, workflows and tasks due on a schedule wait. Chats you start during a freeze still run and cost money. Chats from before wait. After a restart, a running build may start another paid turn.",
  );
  expect(text).toContain("Set by Olu Operator");
  expect(text).toContain("Bad deploy");
  expect(text).toContain("A global operator can lift it.");
  expect(screen.container.querySelector("button")).toBeNull();

  state.control = { ...current(), liftableBy: "environment_owner" };
  await screen.rerender(<FactoryControlStatus environmentId={env} />);
  expect(screen.getByRole("status").element().textContent).toContain(
    "Project roles are off, so the environment owner can lift it.",
  );
});

it("lets a global operator freeze with a reason after a confirmation that says what it stops", async () => {
  fresh({ ...open, canSet: true, canLift: true });
  state.set.mockImplementation(async () =>
    AsyncResult.success({ changed: true, mode: "freeze", previousMode: "open" }),
  );
  await using screen = await render(<FactoryControlStatus environmentId={env} />);
  const controls = screen.getByText("Administrator controls");
  await expect.element(controls).toBeVisible();
  expect(screen.getByRole("button", { name: "Drain" }).query()).toBeNull();
  controls.element().focus();
  await userEvent.keyboard("{Enter}");
  expect(document.activeElement).toBe(controls.element());
  await expect.element(screen.getByRole("button", { name: "Drain" })).toBeVisible();
  await expect.element(screen.getByText("Factory open")).toBeVisible();
  expect(screen.getByRole("button", { name: "Resume" }).query()).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Freeze" }));
  const dialog = page.getByRole("alertdialog");
  const consequence = dialog.element().textContent;
  expect(consequence).toContain(
    "New builds, workflows and tasks due on a schedule wait. Chats you start during a freeze still run and cost money. Chats from before wait. After a restart, a running build may start another paid turn.",
  );
  expect(consequence).toContain(
    "A chat started while Factory is stopped can never be queued, even after you resume.",
  );
  const confirm = dialog.getByRole("button", { name: "Freeze Factory" });
  await expect.element(confirm).toBeDisabled();
  await userEvent.fill(dialog.getByRole("textbox", { name: "Reason" }), "  Bad deploy ");
  await userEvent.click(confirm);
  expect(state.set).toHaveBeenCalledExactlyOnceWith(expect.anything(), env, {
    mode: "freeze",
    reason: "Bad deploy",
  });
  expect(state.refresh).toHaveBeenCalled();
});

it("offers Resume only to someone who may lift, and says why a refused change did not happen", async () => {
  fresh({
    ...open,
    mode: "drain",
    setByName: "Pia",
    setAtMs: 0,
    reason: "Audit",
    canSet: true,
  });
  await using screen = await render(<FactoryControlStatus environmentId={env} />);
  expect(screen.getByRole("button", { name: "Resume" }).query()).toBeNull();
  expect(screen.getByRole("button", { name: "Drain" }).query()).toBeNull();
  await userEvent.click(screen.getByText("Administrator controls"));
  await expect.element(screen.getByRole("button", { name: "Freeze" })).toBeVisible();

  state.control = { ...current(), canLift: true };
  state.set.mockImplementation(async () =>
    AsyncResult.failure(
      Cause.fail(new FactorySteeringSetControlRefused({ mode: "open", reason: "not_permitted" })),
    ),
  );
  await screen.rerender(<FactoryControlStatus environmentId={env} />);
  await userEvent.click(screen.getByRole("button", { name: "Resume" }));
  const dialog = page.getByRole("alertdialog");
  expect(dialog.element().textContent).toContain(
    "Chats started while Factory was stopped still cannot be queued.",
  );
  await userEvent.fill(dialog.getByRole("textbox", { name: "Reason" }), "Fixed");
  await userEvent.click(dialog.getByRole("button", { name: "Resume Factory" }));
  await expect
    .poll(() => screen.getByRole("alert").query()?.textContent)
    .toBe("You are not allowed to change the factory control. Nothing changed.");
});
