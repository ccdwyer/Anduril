import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import * as Cause from "effect/Cause";
import { describe, expect, it, vi } from "vite-plus/test";

import { page, userEvent } from "vite-plus/test/browser";
import { act, fakeTimers, render } from "../../../test/render";
import { FactoryC1Panels } from "./FactoryC1Panels";
import { revokeFactoryProjectRole, setFactoryProjectRole } from "./fleetRpc";

const fixture = vi.hoisted(() => ({
  queueUnavailable: undefined as "unreachable" | "restart" | undefined,
  snapshot: 0,
  checkedIn: false,
  readyForCheck: false,
  mismatch: false,
  refresh: vi.fn(),
  listChecks: vi.fn(() => "checks"),
  stale: null as string | null,
  restricted: false,
  emptyFleet: false,
  timestampFormat: "locale",
  draining: false,
  extraWorkers: 0,
  coordinatorUrl: "https://factory.example.org",
  coordinatorOs: "darwin",
  project: null as { workspaceRoot: string } | null,
  role: "owner",
  checkSetup: undefined as
    | { reason: string }
    | { capabilities: readonly string[]; reregister?: readonly object[] }
    | undefined,
  testQuarantine: undefined as object | undefined,
  builder: undefined as object | undefined,
  resume: vi.fn(),
  update: vi.fn(),
  revoke: vi.fn(),
  failure: null as string | null,
  placementProject: "project-alpha",
  enroll: vi.fn().mockResolvedValue({ _tag: "Failure" }),
  drain: vi.fn(async () => ({ _tag: "Failure" })),
  globalOperator: false,
  removeCheck: vi.fn(async () => ({ _tag: "Success", value: { removed: true, cancelledJobs: 1 } })),
  registerCheck: vi.fn(async () => ({ _tag: "Success", value: {} })),
  setRoute: vi.fn(
    async (..._args: unknown[]): Promise<{ _tag: string; value?: unknown; cause?: unknown }> => ({
      _tag: "Success",
      value: { route: null, overriddenBySetting: false },
    }),
  ),
}));
vi.mock("../../state/entities", () => ({ useProject: () => fixture.project }));
vi.mock("../../hooks/useSettings", () => ({ useClientSettings: () => fixture.timestampFormat }));
vi.mock("../authoring/authoringRpc", () => ({
  factoryAuthoringEnvironment: { listTrustedActions: fixture.listChecks },
}));
vi.mock("../../state/environments", () => ({
  useEnvironmentHttpBaseUrl: () => fixture.coordinatorUrl,
  useEnvironment: () => ({
    serverConfig: { environment: { platform: { os: fixture.coordinatorOs } } },
  }),
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
  useEnvironmentSessionId: () => "test-session",
}));
vi.mock("./fleetRpc", async (original) => ({
  ...(await original<typeof import("./fleetRpc")>()),
  factoryFleetEnvironment: {
    listWorkers: () => "workers",
    getRequestPlacement: () => "placement",
    getSchedulerState: () => "scheduler",
    listLeases: () => "leases",
    listCheckScripts: () => "scripts",
  },
  factoryRolesEnvironment: { whoami: () => "principal" },
  enrollFleetWorker: fixture.enroll,
  drainFleetWorker: fixture.drain,
  resumeFleetWorker: fixture.resume,
  updateFleetWorkerLabels: fixture.update,
  revokeFleetWorker: fixture.revoke,
  removeFleetCheck: fixture.removeCheck,
  registerFleetCheck: fixture.registerCheck,
  setFleetCheckRoute: fixture.setRoute,
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: unknown) => ({
    dataUpdatedAt:
      fixture.stale && fixture.stale === query ? fixture.snapshot - 60_000 : fixture.snapshot,
    data: !fixture.snapshot
      ? null
      : query === "scheduler"
        ? {
            queues: [],
            interactiveOccupied: 0,
            interactiveTotal: 1,
            headlessOccupied: 1,
            headlessTotal: 1,
            projectCheckLeases: fixture.draining
              ? [{ workerId: "host-0", count: 1, nextExpiryAtMs: fixture.snapshot + 30_000 }]
              : [],
          }
        : query === "leases"
          ? { leases: [] }
          : query === "placement"
            ? {
                placement: {
                  requestId: "req:1",
                  projectId: fixture.placementProject,
                  activeWorkerId: "host-0",
                  activePoolKind: "headless",
                  activeSlotId: "slot",
                  preferredWorkerId: null,
                  queueWait: null,
                  lastReassignmentReason: null,
                  lastReassignmentMessage: null,
                  history: [],
                },
              }
            : query === "principal"
              ? {
                  principal: {
                    actorId: "operator",
                    globalOperator: fixture.globalOperator,
                    rolesByProject: { "project-alpha": [fixture.role] },
                  },
                }
              : query === "workers"
                ? {
                    health: { queueUnavailable: fixture.queueUnavailable },
                    checkSetup: fixture.checkSetup,
                    ...(fixture.builder ? { builder: fixture.builder } : {}),
                    ...(fixture.testQuarantine ? { testQuarantine: fixture.testQuarantine } : {}),
                    ...(fixture.restricted
                      ? { canManageFleet: false, manageableWorkerIds: [] }
                      : {}),
                    workers: [
                      ["project-alpha"],
                      null,
                      ["project-alpha", "other"],
                      ...Array.from({ length: fixture.extraWorkers }, () => ["project-alpha"]),
                    ]
                      .slice(0, fixture.emptyFleet ? 0 : undefined)
                      .map((allowedProjectIds, index) => ({
                        workerId: "host-" + index,
                        hostName: "fixture",
                        os: "linux",
                        status: fixture.draining ? "draining" : "active",
                        labels:
                          fixture.draining || fixture.readyForCheck
                            ? { dispatch: "distributed" }
                            : {},
                        capabilities:
                          fixture.readyForCheck && !fixture.mismatch
                            ? ["node.build"]
                            : ["os.linux"],
                        allowedProjectIds,
                        interactiveSlotsTotal: 1,
                        headlessSlotsTotal: 1,
                        enrolledAtMs: fixture.snapshot,
                        lastCheckInAtMs: fixture.checkedIn ? fixture.snapshot : null,
                        clockOffsetMs: null,
                      })),
                  }
                : query === "scripts"
                  ? { scripts: ["checks/verify", "ci/lint"] }
                  : query === "checks"
                    ? {
                        actions: [
                          {
                            actionId: "verify",
                            displayLabel: "Verify project",
                            version: 2,
                            contentSha256: "a".repeat(64),
                            scriptRelPath: "ci/verify",
                          },
                          {
                            actionId: "review.codex",
                            displayLabel: "Review",
                            version: 1,
                            contentSha256: "b".repeat(64),
                            scriptRelPath: "review",
                          },
                        ],
                      }
                    : null,
    failure: null,
    error: fixture.failure && query === fixture.failure ? "Not permitted" : null,
    refresh: () => fixture.refresh(query),
  })) as never,
}));

describe("FactoryC1Panels (Wave 2 drop-in composite)", () => {
  function setupSnapshot(ageMs: number) {
    fixture.snapshot = 1_700_000_000_000;
    vi.setSystemTime(fixture.snapshot + ageMs);
    return {
      [Symbol.dispose]() {
        vi.useRealTimers();
        fixture.snapshot = 0;
        fixture.checkedIn = false;
        fixture.draining = false;
      },
    };
  }

  it("renders nothing when no C1 fleet, placement, checkpoint, or operator data exists yet", async () => {
    await using screen = await render(
      <FactoryC1Panels
        environmentId={EnvironmentId.make("env:1")}
        requestId={FactoryRequestId.make("req:empty")}
        projectId={ProjectId.make("project-alpha")}
      />,
    );

    expect(screen.container.querySelector('[data-testid="factory-c1-panels"]')).toBeNull();
    expect(typeof setFactoryProjectRole).toBe("function");
    expect(typeof revokeFactoryProjectRole).toBe("function");
  });

  it.each(["12-hour", "24-hour"] as const)(
    "uses the %s clock for snapshot and check-in times",
    async (format) => {
      using _snapshot = setupSnapshot(0);
      fixture.timestampFormat = format;
      fixture.checkedIn = true;
      try {
        await using screen = await render(
          <FactoryC1Panels
            environmentId={EnvironmentId.make("env:1")}
            requestId={FactoryRequestId.make("req:1")}
            projectId={ProjectId.make("project-alpha")}
          />,
          { locale: "de" },
        );
        const timestamp = new Date(fixture.snapshot).toLocaleString(undefined, {
          hour12: format === "12-hour",
        });
        expect(screen.container.textContent).toContain("Flottenstand · " + timestamp);
        expect(screen.getByTestId("fleet-worker-host-0").element().textContent).toContain(
          "Letzte Rückmeldung · " + timestamp,
        );
      } finally {
        fixture.timestampFormat = "locale";
      }
    },
  );

  it.each(["unreachable", "restart"] as const)(
    "shows a remote queue outage (%s) and clears it on recovery",
    async (problem) => {
      using _snapshot = setupSnapshot(0);
      fixture.queueUnavailable = problem;
      try {
        await using screen = await render(
          <FactoryC1Panels
            environmentId={EnvironmentId.make("env:1")}
            projectId={ProjectId.make("project-alpha")}
          />,
        );
        const warning = screen.getByText(
          problem === "restart"
            ? /Remote work is stopped until this server restarts.*results.*unknown/
            : /The remote job queue is unavailable/,
        );
        await expect.element(warning).toBeVisible();
        fixture.queueUnavailable = undefined;
        await screen.rerender(
          <FactoryC1Panels
            environmentId={EnvironmentId.make("env:1")}
            projectId={ProjectId.make("project-alpha")}
          />,
        );
        expect(warning.query()).toBeNull();
      } finally {
        fixture.queueUnavailable = undefined;
      }
    },
  );

  it("keeps Add worker and the first maintenance controls above the fold at 1280 by 800", async () => {
    using _snapshot = setupSnapshot(0);
    const { innerWidth, innerHeight } = window;
    await page.viewport(1280, 800);
    fixture.extraWorkers = 3;
    try {
      await using screen = await render(
        <div style={{ paddingTop: 160 }}>
          <FactoryC1Panels
            environmentId={EnvironmentId.make("env:1")}
            projectId={ProjectId.make("project-alpha")}
          />
        </div>,
      );
      for (const id of [
        "fleet-headless-occupancy",
        "enroll-submit-button",
        "worker-drain-button-host-0",
        "worker-revoke-button-host-0",
      ]) {
        const element = screen.getByTestId(id).element();
        const bounds = element.getBoundingClientRect();
        expect(bounds.height).toBeGreaterThan(0);
        expect(bounds.bottom, id).toBeLessThanOrEqual(800);
      }
      await userEvent.click(screen.getByText("Worker details"));
      await expect.element(screen.getByTestId("fleet-worker-status-host-5")).toBeVisible();
    } finally {
      fixture.extraWorkers = 0;
      await page.viewport(innerWidth, innerHeight);
    }
  });

  it.each([
    [{ reason: "no_routes" }, "No remote check is set up for this project."],
    [{ reason: "invalid_routes" }, "ANDURIL_FACTORY_REMOTE_CHECKS setting is invalid"],
    [{ reason: "not_registered" }, "Ask the server owner to register the routed check"],
    [{ capabilities: ["xcode.build"] }, "xcode.build"],
  ] as const)("explains setup prerequisites before Add for %j", async (setup, expected) => {
    using _snapshot = setupSnapshot(0);
    fixture.checkSetup = setup;
    try {
      await using screen = await render(
        <FactoryC1Panels
          environmentId={EnvironmentId.make("env:1")}
          projectId={ProjectId.make("project-alpha")}
        />,
      );
      const hint = screen.getByTestId("worker-check-setup");
      expect(hint.element().textContent).toContain(expected);
      await expect.element(hint).toBeVisible();
      const add = screen.getByTestId("enroll-submit-button");
      await expect.element(add).toBeEnabled();
      expect(add.element().textContent).toBe("Add preconfigured worker and copy command");
      await userEvent.click(screen.getByText("Worker settings"));
      if ("capabilities" in setup) {
        await userEvent.fill(
          screen.getByTestId("enroll-capabilities-input"),
          "os.macos, xcode.build",
        );
      } else {
        await userEvent.click(screen.getByText("Dedicated to builds or checks"));
      }
      expect(hint.query()).toBeNull();
      expect(add.element().textContent).toBe(
        "capabilities" in setup ? "Copy checks-only command" : "Copy setup command",
      );
    } finally {
      fixture.checkSetup = undefined;
    }
  });

  it("lets only the server owner remove a registered check after stating the consequence", async () => {
    using _snapshot = setupSnapshot(0);
    fixture.checkSetup = {
      capabilities: ["os.linux"],
      reregister: [{ actionId: "verify", contentSha256: "a".repeat(64) }],
    };
    const panel = () => (
      <FactoryC1Panels
        environmentId={EnvironmentId.make("env:1")}
        projectId={ProjectId.make("project-alpha")}
      />
    );
    try {
      await using screen = await render(panel());
      expect(screen.getByText("Registered checks").query()).toBeNull();
      fixture.globalOperator = true;
      await screen.rerender(panel());
      fixture.refresh.mockClear();
      await userEvent.click(screen.getByText("Registered checks"));
      expect(fixture.refresh).toHaveBeenCalledWith("checks");
      await expect.element(screen.getByText("Register again")).toBeVisible();
      expect(screen.getByText(/Review/).query()).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Remove…" }));
      expect(fixture.removeCheck).not.toHaveBeenCalled();
      await expect
        .element(screen.getByText(/cancels its queued jobs in every project/))
        .toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "Remove check" }));
      expect(fixture.removeCheck).toHaveBeenCalledExactlyOnceWith(expect.anything(), "env:1", {
        projectId: "project-alpha",
        actionId: "verify",
        contentSha256: "a".repeat(64),
      });
      expect(screen.getByRole("button", { name: "Remove check" }).query()).toBeNull();
    } finally {
      fixture.readyForCheck = false;
      fixture.globalOperator = false;
      fixture.checkSetup = undefined;
    }
  });

  it.each([
    [false, "owner", "Ask the server owner to choose this."],
    [false, "pm", "Ask the server owner to choose this."],
    [
      true,
      "operator",
      "Only an owner of this project can send its files to another computer. Ask one to add you.",
    ],
    [true, "owner", null],
  ] as const)(
    "says who chooses where builds run, without a control (server owner %s, project %s)",
    async (globalOperator, role, sentence) => {
      using _snapshot = setupSnapshot(0);
      fixture.globalOperator = globalOperator;
      fixture.role = role;
      fixture.builder = {
        fixed: false,
        selected: null,
        choices: [{ workerId: "host-0", status: "ready" }],
      };
      try {
        await using screen = await render(
          <FactoryC1Panels
            environmentId={EnvironmentId.make("env:1")}
            projectId={ProjectId.make("project-alpha")}
          />,
        );
        const section = screen.getByRole("region", { name: "Where should builds run?" });
        const build = screen.getByRole("button", { name: /^Build on / });
        if (sentence) {
          expect(section.element().textContent).toBe("Where should builds run?" + sentence);
          expect(build.query()).toBeNull();
        } else await expect.element(build).toBeVisible();
      } finally {
        fixture.globalOperator = false;
        fixture.role = "owner";
        fixture.builder = undefined;
      }
    },
  );

  it.each(["setup", "ready"] as const)(
    "keeps adding a check closed until a builder is ready (%s)",
    async (status) => {
      using _snapshot = setupSnapshot(0);
      fixture.globalOperator = true;
      fixture.checkSetup = { reason: "no_routes" };
      fixture.builder = {
        fixed: false,
        selected: null,
        setupModel: "demo-model",
        choices: [{ workerId: "host-0", status }],
      };
      try {
        await using screen = await render(
          <FactoryC1Panels
            environmentId={EnvironmentId.make("env:1")}
            projectId={ProjectId.make("project-alpha")}
          />,
        );
        const check = screen.getByText("Add a check", { exact: true });
        await expect.element(check).toBeVisible();
        expect(check.element().closest("details")?.open).toBe(status === "ready");
      } finally {
        fixture.globalOperator = false;
        fixture.checkSetup = undefined;
        fixture.builder = undefined;
      }
    },
  );

  it("shows a reader the project's quarantined tests, and says when checks fail on the list", async () => {
    using _snapshot = setupSnapshot(0);
    fixture.restricted = true;
    const entry = (test: string, expiresOn: string) => ({
      test,
      owner: "fixture-owner",
      reason: "Times out on a loaded runner.",
      quarantinedOn: "2026-12-10",
      expiresOn,
    });
    fixture.testQuarantine = {
      quarantined: [entry("src/cart.test.ts", "2026-12-20")],
      expired: [entry("src/login.test.ts", "2026-12-14")],
      proposed: [entry("src/search.test.ts", "2026-12-22")],
      problems: [],
    };
    try {
      await using screen = await render(
        <FactoryC1Panels
          environmentId={EnvironmentId.make("env:1")}
          projectId={ProjectId.make("project-alpha")}
        />,
      );
      const panel = screen.getByTestId("fleet-test-quarantine");
      await expect.element(panel).toBeVisible();
      const text = panel.element().textContent;
      expect(text).toContain("src/cart.test.ts");
      expect(text).toContain("fixture-owner · until 2026-12-20 · Times out on a loaded runner.");
      expect(text).toContain("expired 2026-12-14, runs again once removed");
      expect(text).toContain("src/search.test.ts");
      expect(text).toContain("fixture-owner · proposed, not in effect ·");
      await expect
        .element(screen.getByRole("alert").filter({ hasText: "Checks fail until" }))
        .toBeVisible();
    } finally {
      fixture.restricted = false;
      fixture.testQuarantine = undefined;
    }
  });

  it.each(["empty", "unchecked", "mismatch", "eligible"] as const)(
    "defaults a new check with a %s fleet without changing saved routes or explicit choices",
    async (kind) => {
      using _snapshot = setupSnapshot(0);
      fixture.checkSetup = { reason: "no_routes" };
      fixture.globalOperator = true;
      fixture.emptyFleet = kind === "empty";
      fixture.checkedIn = kind !== "unchecked";
      fixture.readyForCheck = true;
      fixture.mismatch = kind === "mismatch";
      fixture.setRoute.mockClear();
      const panel = () => (
        <FactoryC1Panels
          environmentId={EnvironmentId.make("env:1")}
          projectId={ProjectId.make("project-alpha")}
        />
      );
      try {
        await using screen = await render(panel());
        const local = screen.getByLabelText("This machine");
        const remote = screen.getByLabelText("Any connected worker");
        await expect.element(kind === "eligible" ? remote : local).toBeChecked();
        await userEvent.click(kind === "eligible" ? local : remote);
        await screen.rerender(panel());
        await expect.element(kind === "eligible" ? local : remote).toBeChecked();
        await userEvent.selectOptions(
          screen.getByTestId("route-check-select"),
          screen.getByRole("option", { name: "ci/verify" }),
        );
        await expect.element(remote).toBeChecked();
        expect(fixture.setRoute).not.toHaveBeenCalled();
        await userEvent.selectOptions(
          screen.getByTestId("route-check-select"),
          screen.getByRole("option", { name: "A new check" }),
        );
        await expect.element(kind === "eligible" ? local : remote).toBeChecked();
      } finally {
        fixture.mismatch = false;
        fixture.readyForCheck = false;
        fixture.emptyFleet = false;
        fixture.globalOperator = false;
        fixture.checkSetup = undefined;
      }
    },
  );
  it("adds a check from the project's scripts in plain steps and lets the server owner change where it runs", async () => {
    using _snapshot = setupSnapshot(0);
    fixture.checkSetup = { reason: "no_routes" };
    fixture.registerCheck.mockClear();
    fixture.setRoute.mockClear();
    const panel = () => (
      <FactoryC1Panels
        environmentId={EnvironmentId.make("env:1")}
        projectId={ProjectId.make("project-alpha")}
      />
    );
    try {
      await using screen = await render(panel());
      expect(screen.getByTestId("worker-check-setup").element().textContent).toContain(
        "The server owner sets one up in Connections → Workers.",
      );
      expect(screen.getByText("Add a check").query()).toBeNull();
      fixture.globalOperator = true;
      await screen.rerender(panel());
      expect(screen.getByTestId("worker-check-setup").element().textContent).toContain(
        "Add a check to run after each build.",
      );
      await expect.element(screen.getByTestId("enroll-submit-button")).not.toBeVisible();
      expect(screen.container.textContent).toContain(
        "A check is a script in your project that tests each change",
      );
      expect(screen.container.textContent).not.toContain("ANDURIL_FACTORY_REMOTE_CHECKS");
      await expect.element(screen.getByTestId("check-script-select")).toHaveValue("checks/verify");
      await userEvent.selectOptions(screen.getByTestId("check-script-select"), "ci/lint");
      await expect.element(screen.getByLabelText("This machine")).toBeChecked();
      await userEvent.click(screen.getByLabelText("Any connected worker"));
      await expect.element(screen.getByLabelText("Run this after every build")).toBeChecked();
      fixture.registerCheck.mockResolvedValueOnce({
        _tag: "Success",
        value: { afterBuild: { published: ["Build and review version 2"] } },
      } as never);
      fixture.refresh.mockClear();
      await userEvent.click(screen.getByRole("button", { name: "Add check" }));
      expect(fixture.registerCheck).toHaveBeenCalledExactlyOnceWith(expect.anything(), "env:1", {
        projectId: "project-alpha",
        actionId: "ci-lint",
        scriptRelPath: "ci/lint",
        route: { capability: "node.build", syncFromCoordinator: true },
        afterBuild: true,
      });
      expect(fixture.refresh).toHaveBeenCalledWith("workers");
      await expect
        .element(
          screen.getByText(
            "Check saved. No connected computer is ready for it. Connect one or choose “This machine” for this check.",
          ),
        )
        .toBeVisible();
      await expect
        .element(screen.getByText("Added after the build in: Build and review version 2."))
        .toBeVisible();

      const local = screen.getByText(
        "Builds run on this computer. Adding another computer is optional.",
      );
      await expect.element(local).toBeVisible();
      fixture.readyForCheck = true;
      await screen.rerender(panel());
      await expect.element(local).toBeVisible();
      fixture.checkedIn = true;
      await screen.rerender(panel());
      expect(local.query()).toBeNull();
      await expect
        .element(screen.getByText(/A connected computer has the right tools/))
        .toBeVisible();
      fixture.readyForCheck = false;
      fixture.checkedIn = false;
      await screen.rerender(panel());
      await userEvent.selectOptions(screen.getByTestId("check-script-select"), "Another file…");
      await userEvent.fill(screen.getByLabelText("File in the project"), "scripts/check.sh");
      await userEvent.click(screen.getByLabelText("This machine"));
      await userEvent.click(screen.getByLabelText("Run this after every build"));
      expect(screen.getByText("More options").query()).toBeNull();
      fixture.registerCheck.mockResolvedValueOnce({
        _tag: "Failure",
        cause: Cause.fail(new Error("scripts/check.sh is not committed.")),
      } as never);
      await userEvent.click(screen.getByRole("button", { name: "Add check" }));
      await expect
        .element(screen.getByText("Not changed. scripts/check.sh is not committed."))
        .toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "Add check" }));
      expect(fixture.registerCheck).toHaveBeenLastCalledWith(expect.anything(), "env:1", {
        projectId: "project-alpha",
        actionId: "scripts-check",
        scriptRelPath: "scripts/check.sh",
      });
      await expect.element(screen.getByText("Check saved for this computer.")).toBeVisible();

      // Once routed, the next step is adding the worker; the form stays where the owner left it.
      fixture.checkSetup = { capabilities: ["node.build"] };
      await screen.rerender(panel());
      expect(screen.getByTestId("worker-check-setup").query()).toBeNull();
      expect(screen.getByTestId("enroll-submit-button").element().textContent).toBe(
        "Copy checks-only command",
      );
      await userEvent.selectOptions(
        screen.getByTestId("route-check-select"),
        screen.getByRole("option", { name: "ci/verify" }),
      );
      expect(screen.getByTestId("check-script-select").query()).toBeNull();
      expect(screen.getByLabelText("Run this after every build").query()).toBeNull();
      await userEvent.click(screen.getByLabelText("Any connected worker"));
      await userEvent.click(screen.getByText("More options"));
      await userEvent.fill(screen.getByLabelText("Only workers with this capability"), "os.linux");
      fixture.setRoute.mockResolvedValueOnce({
        _tag: "Success",
        value: { route: null, overriddenBySetting: true },
      });
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      const overridden = screen.getByText(
        "The server’s ANDURIL_FACTORY_REMOTE_CHECKS setting also routes this check, and its route stays in effect until it is removed from the setting and the server restarts.",
      );
      await expect.element(overridden).toBeVisible();
      expect(fixture.setRoute).toHaveBeenLastCalledWith(expect.anything(), "env:1", {
        projectId: "project-alpha",
        actionId: "verify",
        route: { capability: "os.linux", syncFromCoordinator: true },
      });
      await userEvent.click(screen.getByLabelText("Send this server’s snapshot of each revision"));
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(overridden.query()).toBeNull();
      expect(fixture.setRoute).toHaveBeenLastCalledWith(expect.anything(), "env:1", {
        projectId: "project-alpha",
        actionId: "verify",
        route: { capability: "os.linux" },
      });
      await userEvent.click(screen.getByLabelText("This machine"));
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(fixture.setRoute).toHaveBeenLastCalledWith(expect.anything(), "env:1", {
        projectId: "project-alpha",
        actionId: "verify",
        route: null,
      });
      await expect.element(screen.getByText("Check saved for this computer.")).toBeVisible();
    } finally {
      fixture.globalOperator = false;
      fixture.checkSetup = undefined;
    }
  });

  it.each([
    ["darwin", "macos"],
    ["linux", "linux"],
    // Windows can't run workers yet, so its server offers a command for another computer.
    ["windows", "macos"],
  ])("uses the local %s coordinator for a one-click worker command", async (platform, os) => {
    using _snapshot = setupSnapshot(0);
    fixture.coordinatorUrl = "http://127.0.0.1:3773";
    fixture.coordinatorOs = platform;
    fixture.enroll.mockClear();
    try {
      await using screen = await render(
        <FactoryC1Panels
          environmentId={EnvironmentId.make("env:1")}
          projectId={ProjectId.make("project-alpha")}
        />,
      );
      await userEvent.click(screen.getByTestId("enroll-submit-button"));
      expect(fixture.enroll).toHaveBeenCalledOnce();
      expect(fixture.enroll).toHaveBeenCalledWith(
        expect.anything(),
        "env:1",
        expect.objectContaining({ os, capabilities: ["os." + os, "node.build"] }),
      );
      await expect.element(screen.getByText(/only works on the coordinator machine/)).toBeVisible();
    } finally {
      fixture.coordinatorUrl = "https://factory.example.org";
      fixture.coordinatorOs = "darwin";
    }
  });

  it.each(["active", "draining"])(
    "updates the Workers page while waiting for a first check-in (%s)",
    async (status) => {
      using _snapshot = setupSnapshot(0);
      using _clock = fakeTimers({ now: fixture.snapshot });
      fixture.draining = status === "draining";
      fixture.refresh.mockClear();
      await using screen = await render(
        <FactoryC1Panels
          environmentId={EnvironmentId.make("env:1")}
          projectId={ProjectId.make("project-alpha")}
        />,
      );
      expect(screen.getByTestId("fleet-worker-status-host-0").element().textContent).toBe(
        fixture.draining ? "Paused" : "Waiting for first check-in",
      );
      await act(() => vi.advanceTimersByTimeAsync(3000));
      expect(fixture.refresh.mock.calls.flat().sort()).toEqual([
        "leases",
        "principal",
        "scheduler",
        "workers",
      ]);
    },
  );

  it("scopes enrollment to the owner's project, limits actions and reports failed commands", async () => {
    using _snapshot = setupSnapshot(0);
    fixture.project = { workspaceRoot: "/Users/owner/checkout" };
    using _project = { [Symbol.dispose]: () => void (fixture.project = null) };
    await using screen = await render(
      <FactoryC1Panels
        environmentId={EnvironmentId.make("env:1")}
        requestId={FactoryRequestId.make("req:1")}
        projectId={ProjectId.make("project-alpha")}
      />,
    );
    await userEvent.click(screen.getByTestId("worker-admin-toggle"));
    expect(screen.getByTestId("worker-admin-row-host-0").element().textContent).toContain(
      "Waiting for first check-in",
    );
    expect(screen.container.querySelector('[data-testid="worker-admin-row-host-1"]')).toBeNull();
    expect(screen.container.querySelector('[data-testid="worker-admin-row-host-2"]')).toBeNull();
    await userEvent.click(screen.getByText("Worker settings"));
    await userEvent.fill(screen.getByTestId("enroll-hostname-input"), "fixture");
    await userEvent.click(screen.getByTestId("enroll-submit-button"));
    expect(fixture.enroll).toHaveBeenCalledWith(
      expect.anything(),
      "env:1",
      expect.objectContaining({ allowedProjectIds: ["project-alpha"] }),
    );
    expect(screen.getByTestId("worker-admin-error").element().textContent).toContain(
      "Enrollment was not confirmed",
    );
    const receipt = (project: string, overrides = {}, localWorkerScript?: string) => ({
      _tag: "Success",
      value: {
        ...(localWorkerScript ? { localWorkerScript } : {}),
        worker: {
          workerId: "new-host",
          hostName: "fixture",
          os: "macos",
          status: "active",
          allowedProjectIds: [project],
          labels: { dispatch: "distributed" },
          capabilities: ["os.macos", "node.build"],
          isolationMode: "os_user_and_exclusive_slot",
          interactiveSlotsTotal: 0,
          headlessSlotsTotal: 1,
          ...overrides,
        },
        credentialId: "fake-credential",
        enrollmentToken: "fws1_" + "a".repeat(43),
        setupExpiresAtMs: fixture.snapshot + 300_000,
      },
    });
    fixture.enroll.mockResolvedValueOnce(receipt("another-project"));
    await userEvent.click(screen.getByTestId("enroll-submit-button"));
    expect(screen.getByTestId("enroll-token-banner").query()).toBeNull();
    expect(screen.getByTestId("worker-admin-error").element().textContent).toContain(
      "Enrollment was not confirmed",
    );
    using _write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    for (const mismatch of [
      { capabilities: ["os.macos", "xcode.build"] },
      { capabilities: ["os.macos", "node.build", "capture.window"] },
      { isolationMode: "one_worker_per_project" },
    ]) {
      fixture.enroll.mockResolvedValueOnce(receipt("project-alpha", mismatch));
      await userEvent.click(screen.getByTestId("enroll-submit-button"));
      expect(_write).not.toHaveBeenCalled();
      expect(screen.getByTestId("enroll-token-banner").query()).toBeNull();
      expect(screen.getByTestId("worker-admin-error").element().textContent).toContain(
        "Enrollment was not confirmed",
      );
    }
    fixture.enroll.mockResolvedValueOnce(
      receipt("project-alpha", {}, "/Users/owner/Factory/scripts/factory/distributed/worker.mjs"),
    );
    await userEvent.click(screen.getByTestId("enroll-submit-button"));
    await expect.element(screen.getByTestId("enroll-token-banner")).toBeVisible();
    expect(fixture.enroll.mock.lastCall?.[2]).toHaveProperty("useCoordinatorCheckout", true);
    const command = screen.getByTestId("worker-setup-command").element().textContent ?? "";
    const encoded = command.match(/FACTORY_WORKER_SETUP='([^']*)'/)?.[1] ?? "";
    expect(command).toBe(
      "curl -q --globoff --proto '=https' --proto-redir '=https' --max-redirs 0 -fsSL 'https://factory.example.org/api/factory/worker/install.sh' | FACTORY_WORKER_SETUP='" +
        encoded +
        "' sh -s -- 'https://factory.example.org'",
    );
    expect(JSON.parse(atob(encoded.replaceAll("-", "+").replaceAll("_", "/")))).toEqual({
      origin: "https://factory.example.org",
      projectId: "project-alpha",
      workerId: "new-host",
      code: "fws1_" + "a".repeat(43),
    });
    await userEvent.click(screen.getByTestId("enroll-token-dismiss-button"));
    await userEvent.click(screen.getByTestId("worker-drain-button-host-0"));
    expect(screen.getByTestId("worker-admin-error").element().textContent).toContain(
      "Change not confirmed",
    );
  });

  it("keeps operator changes unconfirmed for stale labels and an unrelated revocation", async () => {
    using _snapshot = setupSnapshot(0);
    await using screen = await render(
      <FactoryC1Panels
        environmentId={EnvironmentId.make("env:1")}
        requestId={FactoryRequestId.make("req:1")}
        projectId={ProjectId.make("project-alpha")}
      />,
    );
    const click = (id: string) => userEvent.click(screen.getByTestId(id));
    await click("worker-admin-toggle");
    fixture.update.mockResolvedValueOnce({
      _tag: "Success",
      value: { worker: { workerId: "host-0", labels: { pool: "old" } } },
    });
    await userEvent.fill(screen.getByTestId("worker-labels-input-host-0"), "pool=new");
    await click("worker-labels-save-host-0");
    expect(screen.getByTestId("worker-admin-error").element().textContent).toContain(
      "Change not confirmed",
    );
    fixture.revoke.mockResolvedValueOnce({
      _tag: "Success",
      value: { worker: { workerId: "another", status: "revoked" }, wipeRequested: true },
    });
    await userEvent.fill(screen.getByTestId("worker-reason-input-host-0"), "Maintenance");
    await click("worker-revoke-button-host-0");
    await click("worker-confirm-revoke-host-0");
    expect(fixture.revoke).toHaveBeenCalledOnce();
    expect(screen.getByTestId("worker-admin-error").element().textContent).toContain(
      "Change not confirmed",
    );
  });

  it("hides retained fleet data on permission failure and rejects another project's placement", async () => {
    using _snapshot = setupSnapshot(0);
    const panel = () => (
      <FactoryC1Panels
        environmentId={EnvironmentId.make("env:1")}
        requestId={FactoryRequestId.make("req:1")}
        projectId={ProjectId.make("project-alpha")}
      />
    );
    await using screen = await render(panel());
    const badge = screen.getByTestId("fleet-placement-badge");
    const workers = screen.getByTestId("fleet-worker-list");
    await expect.element(badge).toBeVisible();
    try {
      for (const query of ["principal", "workers"]) {
        fixture.failure = query;
        await screen.rerender(panel());
        expect(workers.query()).toBeNull();
        expect(badge.query()).toBeNull();
        await expect.element(screen.getByRole("alert")).toBeVisible();
      }
      fixture.failure = null;
      fixture.placementProject = "another-project";
      await screen.rerender(panel());
      await expect.element(workers).toBeVisible();
      expect(badge.query()).toBeNull();
      fixture.placementProject = "project-alpha";
      await screen.rerender(panel());
      await expect.element(badge).toBeVisible();
    } finally {
      fixture.failure = null;
      fixture.placementProject = "project-alpha";
    }
  });

  it("resumes only a manageable draining worker and verifies its receipt", async () => {
    using _snapshot = setupSnapshot(0);
    fixture.draining = true;
    try {
      await using screen = await render(
        <FactoryC1Panels
          environmentId={EnvironmentId.make("env:1")}
          requestId={FactoryRequestId.make("req:1")}
          projectId={ProjectId.make("project-alpha")}
        />,
      );
      await userEvent.click(screen.getByTestId("worker-admin-toggle"));
      const resume = screen.getByTestId("worker-resume-button-host-0");
      for (const id of ["fleet-worker-host-0", "worker-admin-row-host-0"]) {
        expect(screen.getByTestId(id).element().textContent).toContain("Project leases: 1");
      }
      expect(screen.getByTestId("fleet-worker-host-1").element().textContent).toContain(
        "Project leases: 0",
      );
      expect(resume.query()).not.toBeNull();
      expect(screen.getByTestId("worker-resume-button-host-2").query()).toBeNull();
      fixture.resume.mockResolvedValueOnce({
        _tag: "Success",
        value: { worker: { workerId: "other", status: "active" } },
      });
      await userEvent.click(resume);
      expect(fixture.resume).toHaveBeenCalledWith(expect.anything(), "env:1", {
        workerId: "host-0",
      });
      expect(screen.getByTestId("worker-admin-error").element().textContent).toContain(
        "Change not confirmed",
      );
      fixture.resume.mockResolvedValueOnce({
        _tag: "Success",
        value: { worker: { workerId: "host-0", status: "active" } },
      });
      await userEvent.click(resume);
      await expect.element(screen.getByText("fixture · Resumed")).toBeVisible();
    } finally {
      fixture.draining = false;
    }
  });

  it("gives a restricted owner a next step when there are no workers or enrollment controls", async () => {
    using _snapshot = setupSnapshot(0);
    fixture.emptyFleet = true;
    fixture.restricted = true;
    try {
      await using screen = await render(
        <FactoryC1Panels
          environmentId={EnvironmentId.make("env:1")}
          projectId={ProjectId.make("project-alpha")}
        />,
      );
      expect(screen.getByTestId("worker-admin-drawer").query()).toBeNull();
      const message = screen.getByTestId("fleet-empty-workers").element().textContent;
      expect(message).not.toContain("below");
      expect(message).toContain("Ask a fleet operator");
    } finally {
      fixture.emptyFleet = false;
      fixture.restricted = false;
    }
  });

  it.each(["pm", "owner"])(
    "offers worker administration on an open request only to a fleet manager (%s)",
    async (role) => {
      using _snapshot = setupSnapshot(0);
      fixture.role = role;
      fixture.restricted = role === "pm";
      try {
        await using screen = await render(
          <FactoryC1Panels
            environmentId={EnvironmentId.make("env:1")}
            requestId={FactoryRequestId.make("req:1")}
            projectId={ProjectId.make("project-alpha")}
          />,
        );
        expect(screen.getByTestId("fleet-worker-host-0").element().textContent).toContain(
          "fixture",
        );
        expect(screen.getByTestId("worker-admin-drawer").query() === null).toBe(role === "pm");
        expect(screen.getByTestId("worker-admin-toggle").query() === null).toBe(role === "pm");
      } finally {
        fixture.role = "owner";
        fixture.restricted = false;
      }
    },
  );

  it("honors a current fleet restriction even while the owner role is cached", async () => {
    using _snapshot = setupSnapshot(0);
    fixture.restricted = true;
    try {
      await using screen = await render(
        <FactoryC1Panels
          environmentId={EnvironmentId.make("env:1")}
          requestId={FactoryRequestId.make("req:1")}
          projectId={ProjectId.make("project-alpha")}
        />,
      );
      expect(screen.getByTestId("worker-admin-drawer").query()).toBeNull();
      expect(screen.getByTestId("enroll-hostname-input").query()).toBeNull();
      expect(screen.getByTestId("worker-drain-button-host-0").query()).toBeNull();
    } finally {
      fixture.restricted = false;
    }
  });

  it.each(["placement", "scheduler", "leases"])(
    "expires %s independently of a fresh worker list",
    async (query) => {
      using _snapshot = setupSnapshot(0);
      const panel = () => (
        <FactoryC1Panels
          environmentId={EnvironmentId.make("env:1")}
          requestId={FactoryRequestId.make("req:1")}
          projectId={ProjectId.make("project-alpha")}
        />
      );
      await using screen = await render(panel());
      const badge = screen.getByTestId("fleet-placement-badge");
      const capacity = screen.getByTestId("fleet-headless-occupancy");
      const worker = screen.getByTestId("fleet-worker-host-0");
      try {
        for (const stale of [query, null]) {
          fixture.stale = stale;
          await screen.rerender(panel());
          expect(badge.query() === null).toBe(stale === "placement");
          expect(capacity.query() === null).toBe(stale === "scheduler");
          expect(worker.element().textContent).toContain(
            stale === "leases" ? "Project leases: Unknown" : "Project leases: 0",
          );
          expect(screen.getByRole("alert").query() === null).toBe(stale === null);
        }
      } finally {
        fixture.stale = null;
      }
    },
  );

  it("blocks stale worker actions until refresh", async () => {
    using _snapshot = setupSnapshot(61_000);
    await using screen = await render(
      <FactoryC1Panels
        environmentId={EnvironmentId.make("env:1")}
        requestId={FactoryRequestId.make("req:1")}
        projectId={ProjectId.make("project-alpha")}
      />,
    );
    expect(screen.getByTestId("fleet-placement-badge").query()).toBeNull();
    fixture.refresh.mockClear();
    await userEvent.click(screen.getByTestId("worker-admin-toggle"));
    expect(fixture.refresh).toHaveBeenCalledWith("workers");
    expect(screen.getByTestId("worker-drain-button-host-0").element().matches(":disabled")).toBe(
      true,
    );
    expect(screen.getByTestId("enroll-submit-button").element().matches(":disabled")).toBe(true);
  });

  it("keeps existing workers current while the request drawer is open and stops when closed", async () => {
    using _snapshot = setupSnapshot(0);
    fixture.checkedIn = true;
    using _clock = fakeTimers({ now: fixture.snapshot });
    await using screen = await render(
      <FactoryC1Panels
        environmentId={EnvironmentId.make("env:1")}
        requestId={FactoryRequestId.make("req:1")}
        projectId={ProjectId.make("project-alpha")}
      />,
    );
    const toggle = screen.getByTestId("worker-admin-toggle");
    await userEvent.click(toggle);
    fixture.refresh.mockClear();
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(fixture.refresh).toHaveBeenCalledWith("workers");
    expect(fixture.refresh).toHaveBeenCalledWith("scheduler");
    await userEvent.click(toggle);
    fixture.refresh.mockClear();
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(fixture.refresh).not.toHaveBeenCalled();
  });
});
