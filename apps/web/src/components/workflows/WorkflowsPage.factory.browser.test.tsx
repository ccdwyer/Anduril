import "../../index.css";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { FactoryProjects } from "./WorkflowsPage.factory";

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () =>
    [
      { environmentId: "east", id: "one", title: "Atlas" },
      { environmentId: "east", id: "two", title: "Atlas" },
      { environmentId: "west", id: "one", title: "Private" },
      { environmentId: "east", id: "scratch", title: "Scratch", isScratch: true },
      { environmentId: "east", id: "old", title: "Archived", archivedAt: "yesterday" },
    ] as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useConnectedEnvironmentIds: () => ["east"] as never,
  useEnvironments: () =>
    ({
      environments: [
        { environmentId: "east", label: "Development" },
        { environmentId: "west", label: "Development" },
      ],
    }) as never,
}));

it("offers only connected, active Factory projects and opens the exact choice without a stale request", async () => {
  await using screen = await render(
    <SidebarProvider>
      <FactoryProjects env={undefined} invalid />
    </SidebarProvider>,
    { router: "/?request=stale" },
  );
  await expect.element(screen.getByRole("alert")).toBeVisible();
  const links = screen.container.querySelectorAll("li a");
  expect(links).toHaveLength(2);
  const choice = screen.getByRole("link", { name: "Atlas two" });
  await expect.element(choice).toBeVisible();
  const link = choice.element();
  if (!(link instanceof HTMLAnchorElement)) throw new Error("Expected project link");
  link.focus();
  await userEvent.keyboard("{Enter}");
  expect(screen.router?.history.location.href).toBe(
    "/workflows?env=east&factoryProject=two&section=board",
  );
});

it("does not silently switch environments when the pinned project list is unavailable", async () => {
  await using screen = await render(
    <SidebarProvider>
      <FactoryProjects env="west" invalid={false} />
    </SidebarProvider>,
  );
  expect(screen.container.querySelector("main [role=status]")?.textContent).toContain(
    "No projects available",
  );
  expect(screen.container.querySelector("li a")).toBeNull();
  await expect
    .element(screen.getByRole("link", { name: "Show projects in all environments" }))
    .toHaveAttribute("href", "/workflows?factory=projects");
});

vi.mock(import("./WorkflowsPage"), () => ({ WorkflowsPage: () => <div /> }));

it("routes malformed Factory links to explicit recovery without truncating into another project", async () => {
  const { Route } = await import("../../routes/_chat.workflows");
  const validate = Route.options.validateSearch;
  if (typeof validate !== "function") throw new Error("Expected search validator");
  for (const raw of [
    { factoryProject: ["one", "two"], env: "east", request: "stale" },
    { factoryProject: "one", env: "east".repeat(51) },
    { factory: "projects", env: ["west", "east"] },
    { section: "run", request: "stale" },
  ]) {
    expect(validate(raw)).toMatchObject({
      factory: "invalid",
      env: undefined,
      factoryProject: undefined,
      request: undefined,
    });
  }
  expect(validate({ env: "east", factoryProject: "one", section: "designer" })).toMatchObject({
    env: "east",
    factoryProject: "one",
    section: "designer",
  });
  expect(validate({ env: "east", file: "workflow.ts" })).toMatchObject({
    env: "east",
    factory: undefined,
    file: "workflow.ts",
  });
});
