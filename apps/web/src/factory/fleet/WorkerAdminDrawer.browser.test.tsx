import "../../index.css";
import {
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  WorkerCredentialId,
  WorkerId,
  LOCAL_COORDINATOR_WORKER_ID,
  type FactoryFleetEnrollWorkerInput,
  type WorkerDescriptor,
} from "@t3tools/contracts/factoryFleet";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import type { requestAddress } from "./WorkerAddressSetup";
import { WorkerAdminDrawer } from "./WorkerAdminDrawer";
import { workerCheckoutCommand, workerInstallCommand } from "./workerCommand";

const sampleWorker: WorkerDescriptor = {
  workerId: WorkerId.make("mac-01"),
  hostName: TrimmedNonEmptyString.make("mac-01.local"),
  os: "macos",
  labels: { pool: TrimmedNonEmptyString.make("mac-primary") },
  allowedProjectIds: null,
  capabilities: ["os.macos", "ios.simulator", "node.build"],
  interactiveSlotsTotal: NonNegativeInt.make(1),
  headlessSlotsTotal: NonNegativeInt.make(2),
  status: "active",
  isolationMode: "os_user_and_exclusive_slot",
  enrolledAtMs: NonNegativeInt.make(1_700_000_000_000),
  lastCheckInAtMs: NonNegativeInt.make(1_700_000_010_000),
  clockOffsetMs: 0,
  clockUncertaintyMs: 2,
};

describe("WorkerAdminDrawer (C1-1 operator-only controls & honest revocation)", () => {
  it("puts the setup code in the environment on every OS, never in node's arguments", () => {
    for (const [os, prefix] of [
      ["windows", "$env:FACTORY_WORKER_SETUP='abc_-1'; "],
      ["macos", "FACTORY_WORKER_SETUP='abc_-1' "],
    ] as const) {
      const command = workerCheckoutCommand(os, "worker.mjs", "abc_-1");
      expect(command).toBe(prefix + "node worker.mjs --setup");
      expect(command.slice(prefix.length)).not.toContain("abc_-1");
    }
  });

  it("lets a project operator enroll through an existing address but never remove it", async () => {
    const origin = "https://private.example.test:9443";
    const setup = vi
      .fn<typeof requestAddress>()
      .mockResolvedValue({ address: "denied", owned: false });
    const check = vi.fn().mockResolvedValueOnce("missing").mockResolvedValue({ origin });
    await using screen = await render(
      <WorkerAdminDrawer
        canManageFleet
        defaultOpen
        workers={[]}
        projectId={ProjectId.make("demo")}
        environmentId={EnvironmentId.make("shop")}
        coordinatorUrl="http://127.0.0.1:4100"
        workerPairCommand="anduril pair --tailscale"
        onSetupAddress={setup}
        onCheckAddress={check}
        onEnrollWorker={vi.fn()}
      />,
    );
    const add = screen.getByRole("button", { name: "Copy checks-only command" });
    await expect.element(screen.getByText(/Ask a server operator/)).toBeVisible();
    await expect.element(add).toBeDisabled();
    await userEvent.click(screen.getByText("Try again"));
    await expect.element(screen.getByText(origin)).toBeVisible();
    await expect.element(add).toBeEnabled();
    expect(screen.getByText("Turn off private address").query()).toBeNull();
    expect(setup.mock.calls.map(([, operation]) => operation)).toEqual(["inspect", "inspect"]);
  });

  it("checks on open, waits for HTTPS and confirms disconnection before removing the address", async () => {
    const environmentId = EnvironmentId.make("shop");
    const origin = "https://private.example.test:9443";
    const setup = vi
      .fn<typeof requestAddress>()
      .mockResolvedValueOnce({ address: "missing", owned: false })
      .mockResolvedValueOnce({ address: "permission", owned: false })
      .mockResolvedValueOnce({ address: "missing", owned: false })
      .mockResolvedValueOnce({ address: "starting", owned: true })
      .mockResolvedValueOnce({ address: { origin }, owned: true })
      .mockResolvedValueOnce({ address: "unavailable", owned: false })
      .mockResolvedValueOnce({ address: "missing", owned: false });
    await using screen = await render(
      <WorkerAdminDrawer
        canManageFleet
        defaultOpen
        workers={[]}
        projectId={ProjectId.make("demo")}
        environmentId={environmentId}
        coordinatorUrl="http://127.0.0.1:4100"
        workerPairCommand="anduril pair --tailscale"
        coordinatorOs="linux"
        onSetupAddress={setup}
        onCheckAddress={vi.fn()}
        onEnrollWorker={vi.fn()}
      />,
    );
    const add = screen.getByRole("button", { name: "Copy checks-only command" });
    await expect.element(add).toBeDisabled();
    await userEvent.click(screen.getByText("Let other computers connect"));
    await expect
      .element(screen.getByTestId("worker-list-command"))
      .toHaveTextContent("sudo tailscale set --operator=$USER");
    await userEvent.click(screen.getByText("Try again"));
    await userEvent.click(screen.getByText("Let other computers connect"));
    await expect.element(screen.getByText(/first certificate/)).toBeVisible();
    await expect.element(add).toBeDisabled();
    await userEvent.click(screen.getByText("Try again"));
    await expect.element(screen.getByText(origin)).toBeVisible();
    await expect.element(add).toBeEnabled();
    await userEvent.click(screen.getByText("Turn off private address"));
    await expect.element(screen.getByText(/disconnects workers and people/)).toBeVisible();
    expect(setup).toHaveBeenCalledTimes(5);
    await userEvent.click(screen.getByText("Turn off and disconnect"));
    await expect.element(add).toBeDisabled();
    await userEvent.click(screen.getByText("Try again"));
    await expect.element(screen.getByText("Let other computers connect")).toBeVisible();
    expect(setup.mock.calls.map(([, operation]) => operation)).toEqual([
      "inspect",
      "publish",
      "inspect",
      "publish",
      "inspect",
      "remove",
      "inspect",
    ]);
  });

  it("keeps the owner on loopback, checks only on request and copies only a reverified address", async () => {
    const projectId = ProjectId.make("demo");
    const now = 1_750_000_000_000;
    using _clock = fakeTimers({ now });
    const origin = "https://shop.example.ts.net:9443";
    const check = vi
      .fn()
      .mockResolvedValueOnce("starting")
      .mockResolvedValueOnce("different")
      .mockResolvedValue({ origin });
    const receipt = {
      worker: {
        ...sampleWorker,
        allowedProjectIds: [projectId],
        lastCheckInAtMs: null,
        labels: { dispatch: TrimmedNonEmptyString.make("distributed") },
        setup: { used: false, expiresAtMs: NonNegativeInt.make(now + 300_000) },
      },
      enrollmentToken: "fws1_" + "a".repeat(43),
      credentialId: "fixture",
      setupExpiresAtMs: now + 300_000,
      workerInstallerAvailable: true,
      localWorkerScript: "/local/scripts/factory/distributed/worker.mjs",
      verifiedWorkerAddress: origin,
    };
    const enroll = vi.fn().mockResolvedValue(receipt);
    const reissue = vi.fn().mockResolvedValue({ ...receipt, verifiedWorkerAddress: undefined });
    using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await using screen = await render(
      <WorkerAdminDrawer
        canManageFleet
        defaultOpen
        workers={[receipt.worker]}
        projectId={projectId}
        coordinatorUrl="http://127.0.0.1:4100"
        repository="/local/project"
        workerPairCommand="anduril pair --tailscale"
        onCheckAddress={check}
        onEnrollWorker={enroll}
        onReissueSetup={reissue}
      />,
    );
    const add = screen.getByTestId("enroll-submit-button");
    const retry = screen.getByTestId("worker-reissue-button-mac-01");
    const button = screen.getByRole("button", { name: "Check connection" });
    expect(check).not.toHaveBeenCalled();
    await expect.element(add).toBeDisabled();
    await userEvent.click(button);
    await expect.element(screen.getByText(/isn’t answering yet/)).toBeVisible();
    await expect.element(add).toBeDisabled();
    await expect.element(retry).toBeDisabled();
    await userEvent.click(button);
    await expect.element(screen.getByText(/doesn’t match this server/)).toBeVisible();
    await expect.element(add).toBeDisabled();
    await expect.element(retry).toBeDisabled();
    expect(write).not.toHaveBeenCalled();
    await userEvent.click(button);
    await expect.element(screen.getByText(origin)).toBeVisible();
    await userEvent.click(screen.getByText("How to remove the address"));
    await expect
      .element(screen.getByText("tailscale serve --https=9443 --set-path=/ off"))
      .toBeVisible();
    await userEvent.click(add);
    expect(enroll.mock.lastCall?.[0].expectedWorkerAddress).toBe(origin);
    const command = write.mock.lastCall?.[0] ?? "";
    expect(command).toContain(origin + "/api/factory/worker/install.sh");
    expect(command).not.toMatch(/on-coordinator|127\.0\.0\.1|\/local/);
    const encoded = command.match(/FACTORY_WORKER_SETUP='([^']+)'/)?.[1] ?? "";
    expect(JSON.parse(atob(encoded.replaceAll("-", "+").replaceAll("_", "/")))).toEqual({
      origin,
      projectId,
      workerId: sampleWorker.workerId,
      code: receipt.enrollmentToken,
    });
    await userEvent.click(retry);
    expect(reissue.mock.lastCall?.[0].expectedWorkerAddress).toBe(origin);
    expect(write).toHaveBeenCalledOnce();
    expect(screen.getByTestId("worker-setup-command").query()).toBeNull();
    await userEvent.click(screen.getByTestId("enroll-on-server-checkbox"));
    await expect.element(add).toBeEnabled();
    await userEvent.click(add);
    expect(enroll.mock.lastCall?.[0].expectedWorkerAddress).toBeUndefined();
    expect(write.mock.lastCall?.[0]).toContain("--on-coordinator");
  });

  it.each(["http://127.0.0.1:3773", "https://factory.example.org"])(
    "adds the first and second worker with one action each at %s",
    async (origin) => {
      const projectId = ProjectId.make("demo");
      const repository = "/Users/worker/my project";
      const local = origin.startsWith("http://127.");
      const localWorkerScript =
        "/Users/worker/Mac's Factory/scripts/factory/distributed/worker.mjs";
      using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
      let sequence = 0;
      const onEnrollWorker = vi.fn(async (input: FactoryFleetEnrollWorkerInput) => {
        sequence++;
        return {
          ...(sequence === 1 ? { localWorkerScript } : { workerInstallerAvailable: true }),
          worker: {
            ...sampleWorker,
            allowedProjectIds: input.allowedProjectIds ?? null,
            workerId: WorkerId.make("host-" + sequence),
            lastCheckInAtMs: null,
          },
          credentialId: WorkerCredentialId.make("id-" + sequence),
          enrollmentToken: TrimmedNonEmptyString.make("fws1_" + String(sequence).repeat(43)),
          setupExpiresAtMs: NonNegativeInt.make(Date.now() + 300_000),
        };
      });
      await using screen = await render(
        <WorkerAdminDrawer
          workers={[]}
          projectId={projectId}
          coordinatorUrl={origin + "/"}
          repository={repository}
          canManageFleet
          defaultOpen
          onEnrollWorker={onEnrollWorker}
        />,
      );
      for (const n of [1, 2]) {
        // Next to the server, a worker runs only after the explicit choice, and the command says so.
        const beside = local && n === 2;
        if (beside) await userEvent.click(screen.getByTestId("enroll-on-server-checkbox"));
        const add = screen.getByTestId("enroll-submit-button");
        await userEvent.click(add);
        expect(onEnrollWorker).toHaveBeenCalledTimes(n);
        expect(add.element().textContent).toContain("Copy checks-only command");
        expect(onEnrollWorker.mock.calls[n - 1]?.[0]).toMatchObject({
          oneTimeSetup: true,
          allowedProjectIds: [projectId],
          labels: { dispatch: "distributed" },
          headlessSlotsTotal: 1,
          interactiveSlotsTotal: 0,
        });
        const command = screen.getByTestId("worker-setup-command").element().textContent ?? "";
        expect(write).toHaveBeenCalledTimes(n);
        expect(write).toHaveBeenLastCalledWith(command);

        expect(screen.getByTestId("enroll-token-copy-button").element().textContent).toContain(
          "Copied",
        );
        expect(onEnrollWorker.mock.calls[n - 1]?.[0].useCoordinatorCheckout).toBe(true);
        const encoded = command.match(/FACTORY_WORKER_SETUP='([^']*)'/)?.[1] ?? "";
        expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
        // Another computer needs no checkout and no Node.js on PATH: one pasted line installs it.
        expect(command).toBe(
          local && n === 1
            ? "FACTORY_WORKER_SETUP='" +
                encoded +
                "' node '/Users/worker/Mac'\\''s Factory/scripts/factory/distributed/worker.mjs' --setup" +
                (beside ? " --on-coordinator" : "")
            : local
              ? workerInstallCommand(origin, encoded) + " --on-coordinator"
              : "curl -q --globoff --proto '=https' --proto-redir '=https' --max-redirs 0 -fsSL 'https://factory.example.org/api/factory/worker/install.sh' | FACTORY_WORKER_SETUP='" +
                encoded +
                "' sh -s -- 'https://factory.example.org'",
        );
        expect(screen.getByTestId("enroll-token-banner").element().textContent).toContain(
          beside
            ? "runs the worker here, next to the server"
            : local
              ? "stops before running a worker next to the server"
              : "terminal on the worker computer",
        );
        expect(JSON.parse(atob(encoded.replaceAll("-", "+").replaceAll("_", "/")))).toEqual({
          origin,
          ...(local ? { repository } : {}),
          projectId,
          workerId: "host-" + n,
          code: "fws1_" + String(n).repeat(43),
        });
      }
      await userEvent.click(screen.getByTestId("worker-admin-toggle"));
      await userEvent.click(screen.getByTestId("worker-admin-toggle"));
      expect(screen.getByTestId("worker-setup-command").query()).toBeNull();
    },
  );

  it("says why a page opened over plain HTTP from another computer can't add a worker", async () => {
    const onEnrollWorker = vi.fn();
    await using screen = await render(
      <WorkerAdminDrawer
        workers={[]}
        projectId={ProjectId.make("demo")}
        coordinatorUrl="http://192.168.1.20:3773/"
        canManageFleet
        defaultOpen
        onEnrollWorker={onEnrollWorker}
      />,
    );
    expect(screen.getByTestId("worker-https-advice").element().textContent).toContain(
      "Tailscale Serve address",
    );
    await userEvent.click(screen.getByTestId("enroll-submit-button"));
    expect(onEnrollWorker).not.toHaveBeenCalled();
    expect(screen.getByTestId("enroll-on-server-checkbox").query()).toBeNull();
  });

  it.each(["en", "de", "pl"])(
    "keeps both Add choices in the narrow %s enrollment form",
    async (locale) => {
      const { innerWidth, innerHeight } = window;
      await page.viewport(375, 667);
      try {
        await using screen = await render(
          <div style={{ width: 307 }}>
            <WorkerAdminDrawer
              canManageFleet
              defaultOpen
              workers={[]}
              projectId={ProjectId.make("demo")}
              coordinatorUrl="https://factory.example.org"
              checkSetup={{ capabilities: [TrimmedNonEmptyString.make("fixture.verify")] }}
              onEnrollWorker={vi.fn()}
            />
          </div>,
          { locale },
        );
        const drawer = screen.getByTestId("worker-admin-drawer").element();
        expect(drawer.scrollWidth).toBeLessThanOrEqual(drawer.clientWidth);
        const form = screen.getByTestId("worker-admin-enroll-form").element();
        const add = screen.getByTestId("enroll-submit-button").element();
        if (locale === "de") expect(add.textContent).toContain("Vorkonfigurierten");
        for (const button of [
          add,
          screen.getByRole("button", { name: /fixture.verify/ }).element(),
        ]) {
          expect(button.getBoundingClientRect().right).toBeLessThanOrEqual(
            form.getBoundingClientRect().right,
          );
          expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth);
        }
      } finally {
        await page.viewport(innerWidth, innerHeight);
      }
    },
  );

  it("keeps typing through a refresh without enabling any worker mutations", async () => {
    const panel = (refreshing: boolean) => (
      <WorkerAdminDrawer
        canManageFleet
        defaultOpen
        workers={[sampleWorker]}
        projectId={ProjectId.make("demo")}
        coordinatorUrl="https://factory.example.org"
        refreshing={refreshing}
        onEnrollWorker={vi.fn()}
        onDrainWorker={vi.fn()}
        onUpdateLabels={vi.fn()}
        onRevokeWorker={vi.fn()}
      />
    );
    await using screen = await render(panel(false));
    await userEvent.click(screen.getByText("Worker settings"));
    const hostname = screen.getByTestId("enroll-hostname-input");
    const labels = screen.getByTestId("worker-labels-input-mac-01");
    await userEvent.fill(labels, "region=west");
    await userEvent.fill(hostname, "studio-");
    await screen.rerender(panel(true));
    expect(document.activeElement).toBe(hostname.element());
    for (const id of [
      "enroll-submit-button",
      "worker-drain-button-mac-01",
      "worker-labels-save-mac-01",
      "worker-revoke-button-mac-01",
    ]) {
      expect(screen.getByTestId(id).element().matches(":disabled")).toBe(true);
    }
    await userEvent.keyboard("mac");
    await screen.rerender(panel(false));
    await expect.element(hostname).toHaveValue("studio-mac");
    await expect.element(labels).toHaveValue("region=west");
    await expect.element(screen.getByTestId("enroll-submit-button")).toBeEnabled();
    await userEvent.click(screen.getByTestId("worker-revoke-button-mac-01"));
    await screen.rerender(panel(true));
    await expect.element(screen.getByTestId("worker-confirm-revoke-mac-01")).toBeDisabled();
  });

  it("shows a slot error next to Add when the settings fill the viewport", async () => {
    const enroll = vi.fn();
    await using screen = await render(
      <div style={{ width: 307, height: 320, overflow: "auto" }} data-testid="worker-scroll-area">
        <WorkerAdminDrawer
          canManageFleet
          defaultOpen
          workers={[]}
          projectId={ProjectId.make("demo")}
          coordinatorUrl="https://factory.example.org"
          onEnrollWorker={enroll}
        />
      </div>,
      { locale: "de" },
    );
    await userEvent.click(screen.getByText("Worker-Einstellungen"));
    await userEvent.fill(screen.getByTestId("enroll-headless-slots-input"), "0");
    const add = screen.getByTestId("enroll-submit-button");
    add.element().scrollIntoView({ block: "end" });
    await userEvent.click(add);
    expect(enroll).not.toHaveBeenCalled();
    const area = screen.getByTestId("worker-scroll-area").element().getBoundingClientRect();
    const error = screen.getByTestId("worker-admin-error").element();
    expect(error.textContent).toContain("mindestens einen Headless-Slot");
    for (const element of [error, add.element()]) {
      const rect = element.getBoundingClientRect();
      expect(rect.top).toBeGreaterThanOrEqual(area.top);
      expect(rect.bottom).toBeLessThanOrEqual(area.bottom);
    }
    await userEvent.fill(screen.getByTestId("enroll-hostname-input"), "studio");
    expect(error.isConnected).toBe(true);
    await userEvent.fill(screen.getByTestId("enroll-headless-slots-input"), "1");
    expect(error.isConnected).toBe(false);
    expect(enroll).not.toHaveBeenCalled();
  });

  it("adds a worker for a project check in one click and remembers the chosen capability", async () => {
    const projectId = ProjectId.make("demo");
    using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const enroll = vi.fn(async (input: FactoryFleetEnrollWorkerInput) => ({
      worker: {
        ...sampleWorker,
        os: input.os,
        capabilities: input.capabilities,
        allowedProjectIds: [projectId],
        lastCheckInAtMs: null,
      },
      credentialId: WorkerCredentialId.make("demo"),
      enrollmentToken: TrimmedNonEmptyString.make("fws1_" + "a".repeat(43)),
      setupExpiresAtMs: NonNegativeInt.make(Date.now() + 300_000),
    }));
    await using screen = await render(
      <WorkerAdminDrawer
        canManageFleet
        defaultOpen
        workers={[]}
        projectId={projectId}
        coordinatorUrl="http://127.0.0.1:3773"
        coordinatorOs="linux"
        checkSetup={{
          capabilities: [
            TrimmedNonEmptyString.make("fixture.verify"),
            "xcode.build",
            TrimmedNonEmptyString.make("fixture.other"),
          ],
        }}
        onEnrollWorker={enroll}
      />,
    );
    expect(screen.getByRole("button", { name: /xcode.build/ }).query()).toBeNull();
    expect(enroll).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: /fixture.verify/ }).element());
    expect(enroll).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledOnce();
    await userEvent.click(screen.getByTestId("enroll-submit-button"));
    expect(enroll).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledTimes(2);
    for (const [input] of enroll.mock.calls)
      expect(input.capabilities).toEqual(["os.linux", "node.build", "fixture.verify"]);
  });

  it("keeps the saved computer through outages, pin changes and removal until an explicit choice", async () => {
    const { innerWidth, innerHeight } = window;
    await page.viewport(390, 844);
    try {
      const worker = {
        ...sampleWorker,
        hostName: TrimmedNonEmptyString.make("Workshop"),
        workerId: WorkerId.make("private-enrollment"),
        labels: { dispatch: TrimmedNonEmptyString.make("distributed") },
        allowedProjectIds: [ProjectId.make("demo")],
      };
      const { workerId } = worker;
      const choose = vi.fn().mockResolvedValue(true);
      const selected = { workerId, name: worker.hostName };
      const props = {
        projectId: ProjectId.make("demo"),
        onChooseBuilder: choose,
        canManageFleet: true,
        defaultOpen: true,
        coordinatorUrl: "https://factory.example.org",
      };
      const view = (
        status: "ready" | "offline" | "removed" | "setup" | "model" | "login",
        chosen = true,
        fixed = false,
        needsConfirmation = false,
      ) => (
        <div style={{ width: 390, padding: 16 }}>
          <WorkerAdminDrawer
            {...props}
            workers={status === "removed" ? [] : [worker]}
            builder={{
              fixed,
              setupModel: "demo-model",
              selected: chosen
                ? needsConfirmation
                  ? { ...selected, needsConfirmation: true }
                  : selected
                : null,
              choices:
                status === "removed"
                  ? []
                  : [
                      {
                        workerId,
                        status,
                        ...(status === "model"
                          ? { requiredModel: "demo-model", builderModel: "other-model" }
                          : {}),
                      },
                    ],
            }}
          />
        </div>
      );
      await using screen = await render(view("ready", false));
      const picker = () =>
        screen.getByRole("region", { name: "Where should builds run?" }).element();
      const checkWidth = () => {
        expect(picker().scrollWidth).toBeLessThanOrEqual(picker().clientWidth);
        expect(picker().textContent).not.toContain(workerId);
      };
      checkWidth();
      // A ready computer is offered with what choosing it means, not chosen for the owner.
      expect(picker().textContent).toContain("Workshop is ready. Build this project there?");
      expect(picker().textContent).toContain(
        "Each build sends the files of this project from this server to Workshop and uses demo-model with the Codex sign-in on Workshop, which pays for it.",
      );
      expect(choose).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Workshop", exact: true }).query()).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Build on Workshop" }));
      expect(choose).toHaveBeenCalledWith(workerId);
      for (const status of ["offline", "setup", "model", "login", "removed"] as const) {
        await screen.rerender(view(status));
        if (status === "model") {
          expect(picker().textContent).toContain("demo-model");
          expect(picker().textContent).toContain("other-model");
        }
        checkWidth();
        expect(picker().textContent).toContain("Workshop");
        expect(screen.getByRole("button", { name: "Workshop" }).query()).toBeNull();
        expect(
          screen.getByRole("button", { name: "Build on this server instead" }).element(),
        ).toBeVisible();
      }
      expect(choose).toHaveBeenCalledOnce();
      await userEvent.click(screen.getByRole("button", { name: "Build on this server instead" }));
      expect(choose).toHaveBeenLastCalledWith(null);
      await screen.rerender(view("ready", true, false, true));
      await userEvent.click(screen.getByRole("button", { name: "Confirm Workshop" }));
      expect(choose).toHaveBeenLastCalledWith(workerId);
      await screen.rerender(view("ready", true, true));
      expect(picker().querySelector("button")).toBeNull();
      expect(picker().textContent).toContain("administrator");
    } finally {
      await page.viewport(innerWidth, innerHeight);
    }
  });

  it("says what a choice means before switching, picking another ready computer or confirming", async () => {
    const computer = (name: string) => ({
      ...sampleWorker,
      hostName: TrimmedNonEmptyString.make(name),
      workerId: WorkerId.make(name.toLowerCase()),
      labels: { dispatch: TrimmedNonEmptyString.make("distributed") },
      allowedProjectIds: [ProjectId.make("demo")],
    });
    const workshop = computer("Workshop");
    const studio = computer("Studio");
    const choose = vi.fn().mockResolvedValue(true);
    const view = (selected: { needsConfirmation?: true } | null) => (
      <WorkerAdminDrawer
        projectId={ProjectId.make("demo")}
        onChooseBuilder={choose}
        canManageFleet
        defaultOpen
        coordinatorUrl="https://factory.example.org"
        workers={[workshop, studio]}
        builder={{
          fixed: false,
          setupModel: "demo-model",
          selected: selected && { workerId: workshop.workerId, name: "Workshop", ...selected },
          choices: [workshop, studio].map(({ workerId }) => ({ workerId, status: "ready" })),
        }}
      />
    );
    const meaning = (name: string) =>
      `Each build sends the files of this project from this server to ${name} and uses demo-model with the Codex sign-in on ${name}, which pays for it.`;
    await using screen = await render(view(null));
    const text = () =>
      screen.getByRole("region", { name: "Where should builds run?" }).element().textContent;
    const other = screen.getByRole("button", { name: "Studio", exact: true });

    expect(text()).toContain(meaning("Workshop"));
    await userEvent.click(other);
    expect(text()).toContain(meaning("Studio"));
    expect(text()).not.toContain(meaning("Workshop"));
    await userEvent.click(other);
    expect(text()).toContain(meaning("Workshop"));

    await screen.rerender(view({}));
    expect(text()).not.toContain("Each build sends");
    await userEvent.click(other);
    expect(text()).toContain(meaning("Studio"));
    expect(choose).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Build on Studio" }));
    expect(choose).toHaveBeenCalledExactlyOnceWith(studio.workerId);

    await userEvent.click(other);
    await screen.rerender(view({ needsConfirmation: true }));
    expect(text()).toContain(meaning("Workshop"));
    await userEvent.click(screen.getByRole("button", { name: "Confirm Workshop" }));
    expect(choose).toHaveBeenLastCalledWith(workshop.workerId);
  });

  it("offers a local repair only for an existing builder and keeps its enrollment private", async () => {
    using copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const view = (status: "setup" | "login", repairProfile?: string) => (
      <WorkerAdminDrawer
        canManageFleet
        defaultOpen
        workers={[sampleWorker]}
        projectId={ProjectId.make("demo")}
        onChooseBuilder={vi.fn()}
        builder={{
          fixed: false,
          selected: null,
          setupModel: "demo-model",
          choices: [
            {
              workerId: sampleWorker.workerId,
              status,
              ...(repairProfile ? { repairProfile, updated: true as const } : {}),
            },
          ],
        }}
      />
    );
    await using screen = await render(view("setup"));
    expect(screen.container.textContent).toContain("only runs checks");
    expect(screen.getByText("Copy repair command").query()).toBeNull();
    for (const status of ["setup", "login"] as const) {
      await screen.rerender(view(status, "a".repeat(24)));
      expect(screen.container.textContent).toContain(
        status === "login" ? "is signed out" : "was updated",
      );
      expect(screen.container.textContent).not.toContain(".anduril-workers");
      if (status === "setup") await userEvent.click(screen.getByText("Copy repair command"));
    }
    expect(copy).toHaveBeenCalledWith(
      'sh "$HOME/.anduril-workers/' + "a".repeat(24) + '.json.repair"',
    );
  });
  it("copies a single builder command for a separate enrollment without exposing the secret", async () => {
    using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const projectId = ProjectId.make("demo");
    const onEnrollWorker = vi.fn(async (input: FactoryFleetEnrollWorkerInput) => ({
      workerInstallerAvailable: true,
      worker: {
        ...sampleWorker,
        allowedProjectIds: input.allowedProjectIds ?? null,
        workerId: WorkerId.make("new"),
        lastCheckInAtMs: null,
      },
      credentialId: WorkerCredentialId.make("new-token"),
      enrollmentToken: TrimmedNonEmptyString.make("fws1_" + "z".repeat(43)),
      setupExpiresAtMs: NonNegativeInt.make(Date.now() + 300000),
    }));
    await using screen = await render(
      <WorkerAdminDrawer
        canManageFleet
        defaultOpen
        projectId={projectId}
        workers={[]}
        coordinatorUrl="https://factory.example.org"
        onEnrollWorker={onEnrollWorker}
        onChooseBuilder={vi.fn()}
        builder={{
          fixed: false,
          selected: null,
          setupModel: "demo-model",
          choices: [],
        }}
      />,
    );
    expect(screen.getByRole("region", { name: "Where should builds run?" }).query()).toBeNull();
    // With no builder yet, the setup is open without a click.
    await expect
      .element(screen.getByRole("button", { name: "Add builder and copy command" }))
      .toBeVisible();
    expect(screen.container.textContent).not.toContain("Replace unused command");
    expect(screen.container.textContent).toContain("You sign in to Codex once on that computer.");
    await userEvent.click(screen.getByRole("button", { name: "Add builder and copy command" }));
    expect(onEnrollWorker).toHaveBeenCalledWith(
      expect.objectContaining({
        allowedProjectIds: [projectId],
        labels: { dispatch: "distributed" },
      }),
    );
    const command = write.mock.calls[0]?.[0];
    expect(command).toMatch(/^curl .* --builder demo-model$/);
    expect(command).not.toContain("\n");
    expect(screen.getByTestId("worker-setup-command").query()).toBeNull();
    // The next step stays with the builder choice, above the unrelated check settings.
    const banner = screen.getByTestId("enroll-token-banner");
    expect(banner.element().textContent).toContain("Paste the command in a terminal");
    expect(screen.getByTestId("worker-admin-enroll-form").element().textContent).not.toContain(
      "Paste the command in a terminal",
    );
    const receipt = await onEnrollWorker.mock.results[0]!.value;
    const unused = {
      ...receipt.worker,
      labels: { dispatch: TrimmedNonEmptyString.make("distributed") },
      setup: { used: false, expiresAtMs: receipt.setupExpiresAtMs },
    };
    const reissue = vi
      .fn()
      .mockResolvedValue({ ...receipt, worker: unused, enrollmentToken: "fws1_" + "b".repeat(43) });
    await screen.rerender(
      <WorkerAdminDrawer
        canManageFleet
        defaultOpen
        projectId={projectId}
        workers={[unused]}
        coordinatorUrl="https://factory.example.org"
        onChooseBuilder={vi.fn()}
        onReissueSetup={reissue}
        builder={{
          fixed: false,
          selected: null,
          setupModel: "demo-model",
          choices: [{ workerId: unused.workerId, status: "setup" }],
        }}
      />,
    );
    const replace = screen.getByRole("button", {
      name: "Replace unused command with builder setup",
    });
    await expect.element(banner).toBeVisible();
    expect(replace.query()).toBeNull();
    await userEvent.click(screen.getByTestId("enroll-token-dismiss-button"));
    await userEvent.click(replace);
    expect(reissue).toHaveBeenCalledWith(expect.objectContaining({ workerId: unused.workerId }));
    expect(write.mock.calls[1]?.[0]).toMatch(/^curl .* --builder demo-model$/);
    expect(write.mock.calls[1]?.[0]).not.toBe(command);
  });

  it("says what is still missing before a worker command is copied, and what added workers run", async () => {
    const props = {
      canManageFleet: true,
      defaultOpen: true,
      workers: [],
      projectId: ProjectId.make("demo"),
      coordinatorUrl: "http://127.0.0.1:3773",
    };
    await using screen = await render(
      <WorkerAdminDrawer {...props} checkSetup={{ reason: "no_routes" }} />,
    );
    // Someone who can't choose where builds run isn't told how to set a builder up.
    expect(screen.getByRole("link", { name: "Set up a builder" }).query()).toBeNull();
    await screen.rerender(
      <WorkerAdminDrawer
        {...props}
        onChooseBuilder={vi.fn()}
        checkSetup={{ reason: "no_routes" }}
      />,
    );
    expect(screen.getByLabelText("Worker administration").element().textContent).toContain(
      "Ready workers can run assigned checks. Builds run on the server unless an administrator sets up a specific worker for this project.",
    );
    expect(
      screen.getByRole("link", { name: "Set up a builder" }).element().getAttribute("href"),
    ).toContain("distributed-checks.md#optional-codex-builders");
    expect(screen.getByRole("region", { name: "Where should builds run?" }).query()).toBeNull();
    await screen.rerender(
      <WorkerAdminDrawer
        {...props}
        onChooseBuilder={vi.fn()}
        builder={{ fixed: false, selected: null, choices: [], setupModel: "demo-model" }}
        checkSetup={{ reason: "no_routes" }}
      />,
    );
    expect(screen.getByRole("region", { name: "Where should builds run?" }).query()).toBeNull();
    expect(screen.getByText("Set up a builder").element()).toBeVisible();
    expect(screen.container.textContent).not.toContain("Replace unused command");
    await screen.rerender(
      <WorkerAdminDrawer
        {...props}
        onChooseBuilder={vi.fn()}
        builder={{ fixed: false, selected: null, choices: [] }}
        checkSetup={{ reason: "no_routes" }}
      />,
    );
    await userEvent.click(screen.getByText("Set up a builder"));
    expect(screen.container.textContent).toContain("Board → Project setup → Default model");
    expect(screen.container.textContent).not.toContain("matching Codex model");
    const missing = () => screen.getByTestId("worker-check-setup").element().textContent ?? "";
    expect(missing()).toContain("No remote check is set up for this project.");
    expect(missing()).toContain(
      "Until then, the copied command stops without using its setup code, unless this worker has its own approved manifest.",
    );
    expect(missing()).not.toMatch(/\bask\b/i);
    await screen.rerender(
      <WorkerAdminDrawer {...props} checkSetup={{ reason: "invalid_routes" }} />,
    );
    expect(missing()).toContain(
      "The server’s ANDURIL_FACTORY_REMOTE_CHECKS setting is invalid. Correct it and restart the server.",
    );
    expect(missing()).not.toMatch(/\bask\b/i);
  });

  it("registers a routed check from a checkout path in one submit and shows why it was refused", async () => {
    const projectId = ProjectId.make("demo");
    const pending = { actionId: "verify", version: 1, contentSha256: "ab".repeat(32) };
    const checkSetup = { reason: "not_registered" as const, pending: [pending] };
    const onRegisterCheck = vi
      .fn<(check: typeof pending, scriptRelPath: string) => Promise<string | null>>()
      .mockResolvedValueOnce("The script changed. Its SHA-256 is now cd.")
      .mockResolvedValueOnce(null);
    const props = { canManageFleet: true, defaultOpen: true, workers: [], projectId, checkSetup };
    await using screen = await render(
      <WorkerAdminDrawer {...props} coordinatorUrl="http://127.0.0.1:3773" />,
    );
    expect(screen.getByRole("button", { name: "Register check" }).query()).toBeNull();
    await screen.rerender(
      <WorkerAdminDrawer
        {...props}
        coordinatorUrl="http://127.0.0.1:3773"
        onRegisterCheck={onRegisterCheck}
      />,
    );
    const field = screen.getByLabelText(/Script path in the project checkout for verify@1/);
    await userEvent.type(field, " checks/verify {enter}");
    expect(onRegisterCheck).toHaveBeenCalledExactlyOnceWith(pending, "checks/verify");
    await expect.element(screen.getByRole("alert")).toBeInTheDocument();
    const alertText = screen.getByRole("alert").element().textContent;
    expect(alertText).toContain("Not registered.");
    expect(alertText).toContain("Its SHA-256 is now cd.");
    await userEvent.click(screen.getByRole("button", { name: "Register check" }));
    expect(onRegisterCheck).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("alert").query()).toBeNull();
    // A second routed check stays registrable after the first one is registered.
    await screen.rerender(
      <WorkerAdminDrawer
        {...props}
        checkSetup={{
          capabilities: [TrimmedNonEmptyString.make("node.build")],
          pending: [pending],
        }}
        coordinatorUrl="http://127.0.0.1:3773"
        onRegisterCheck={onRegisterCheck}
      />,
    );
    await expect
      .element(screen.getByLabelText(/Script path in the project checkout for verify@1/))
      .toBeVisible();
  });

  it("says to confirm the repository before registering and keeps the typed path after leaving", async () => {
    const projectId = ProjectId.make("demo");
    const pending = { actionId: "lint", version: 1, contentSha256: "ab".repeat(32) };
    const drawer = (repositoryConfirmed: boolean) => (
      <WorkerAdminDrawer
        canManageFleet
        defaultOpen
        workers={[]}
        projectId={projectId}
        checkSetup={{ reason: "not_registered", pending: [pending] }}
        repositoryConfirmed={repositoryConfirmed}
        coordinatorUrl="http://127.0.0.1:3773"
        onRegisterCheck={vi.fn(async () => null)}
      />
    );
    const line =
      "First confirm the repository and base branch on the Board with Use this repository. Registering reads the committed script from that checkout.";
    await using screen = await render(drawer(false));
    expect(document.body.textContent).toContain(line);
    await userEvent.type(
      screen.getByLabelText(/Script path in the project checkout for lint@1/),
      "checks/lint.sh",
    );
    // Going to the Board unmounts Workers; the path is still there on the way back.
    await screen.rerender(<div />);
    await screen.rerender(drawer(true));
    expect(document.body.textContent).not.toContain(line);
    await expect
      .element(screen.getByLabelText(/Script path in the project checkout for lint@1/))
      .toHaveValue("checks/lint.sh");
  });

  it("offers only pause and resume for this server's own worker", async () => {
    const local: WorkerDescriptor = {
      ...sampleWorker,
      workerId: LOCAL_COORDINATOR_WORKER_ID,
      hostName: TrimmedNonEmptyString.make("local-coordinator"),
      labels: {},
      lastCheckInAtMs: null,
    };
    const onDrainWorker = vi.fn(async () => {});
    await using screen = await render(
      <WorkerAdminDrawer
        defaultOpen
        canManageFleet
        coordinatorUrl="http://127.0.0.1:3773"
        projectId={ProjectId.make("demo")}
        workers={[local]}
        onDrainWorker={onDrainWorker}
        onRevokeWorker={vi.fn(async () => {})}
        onUpdateLabels={vi.fn(async () => {})}
      />,
    );
    const row = screen.getByTestId(`worker-admin-row-${LOCAL_COORDINATOR_WORKER_ID}`);
    expect(row.element().textContent).toContain("This server");
    expect(row.element().textContent).not.toContain("check-in");
    expect(
      screen.getByTestId(`worker-revoke-button-${LOCAL_COORDINATOR_WORKER_ID}`).query(),
    ).toBeNull();
    expect(
      screen.getByTestId(`worker-labels-input-${LOCAL_COORDINATOR_WORKER_ID}`).query(),
    ).toBeNull();
    await userEvent.click(screen.getByTestId(`worker-drain-button-${LOCAL_COORDINATOR_WORKER_ID}`));
    expect(onDrainWorker).toHaveBeenCalledOnce();
  });

  it("shows the latest worker's first check-in above older machines and history at 1280 by 800", async () => {
    const { innerWidth, innerHeight } = window;
    await page.viewport(1280, 800);
    try {
      const now = NonNegativeInt.make(1_800_000_000_000);
      const older = Array.from({ length: 6 }, (_, i): WorkerDescriptor => ({
        ...sampleWorker,
        workerId: WorkerId.make("older-" + i),
        status: i < 3 ? "revoked" : "active",
        enrolledAtMs: NonNegativeInt.make(i < 3 ? now - 1 : now - 10),
      }));
      using _clock = fakeTimers({ now });
      const panel = (lastCheckInAtMs: WorkerDescriptor["lastCheckInAtMs"]) => (
        <div style={{ paddingTop: 405 }}>
          <WorkerAdminDrawer
            defaultOpen
            canManageFleet
            coordinatorUrl="http://127.0.0.1:3773"
            projectId={ProjectId.make("demo")}
            workers={[
              ...older,
              { ...sampleWorker, enrolledAtMs: NonNegativeInt.make(now - 2), lastCheckInAtMs },
            ]}
          />
        </div>
      );
      await using screen = await render(panel(null));
      const row = screen.getByTestId("worker-admin-row-mac-01");
      expect(row.element().textContent).toContain("Waiting for first check-in");
      await screen.rerender(panel(now));
      expect(row.element().textContent).toContain("Ready");
      expect(screen.getByTestId("worker-admin-controls-list").element().firstElementChild).toBe(
        row.element(),
      );
      expect(row.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(800);
      const name = "mac-01.local · mac-01";
      expect(screen.getByRole("listitem", { name, exact: true }).query()).toBe(row.element());
      for (const action of ["Pause", "Remove…", "Save labels"]) {
        expect(screen.getByRole("button", { name: action + " · " + name }).query()).not.toBeNull();
      }
      expect(screen.getByRole("listitem", { name: "mac-01.local · older-0" }).query()).toBe(
        screen.getByTestId("worker-admin-row-older-0").element(),
      );
      expect(screen.getByTestId("worker-admin-row-older-0").element().textContent).toContain(
        "Removed",
      );
    } finally {
      await page.viewport(innerWidth, innerHeight);
    }
  });

  it("keeps the same setup command when the browser declines the first copy", async () => {
    const projectId = ProjectId.make("demo");
    const onEnrollWorker = vi.fn().mockResolvedValue({
      worker: { ...sampleWorker, lastCheckInAtMs: null, allowedProjectIds: [projectId] },
      credentialId: "fixture",
      enrollmentToken: "fws1_" + "a".repeat(43),
      setupExpiresAtMs: Date.now() + 300_000,
    });
    using write = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockRejectedValueOnce(new Error("Unavailable"))
      .mockResolvedValue(undefined);
    await using screen = await render(
      <div data-testid="visible-workers" style={{ width: 307, height: 320, overflowY: "auto" }}>
        <WorkerAdminDrawer
          workers={[]}
          canManageFleet
          defaultOpen
          projectId={projectId}
          coordinatorUrl="https://factory.example.org"
          onEnrollWorker={onEnrollWorker}
        />
      </div>,
    );
    await userEvent.click(screen.getByTestId("enroll-submit-button"));
    const command = screen.getByTestId("worker-setup-command").element().textContent;
    expect(command).not.toContain("curl");
    expect(screen.container.textContent).toContain(
      "Download the Anduril source code on the worker",
    );
    expect(screen.container.textContent).toContain("Select the command and copy it manually");
    const manualCopy = screen.getByTestId("worker-setup-command").element();
    expect(document.activeElement === manualCopy).toBe(true);
    expect(
      manualCopy instanceof HTMLTextAreaElement &&
        manualCopy.readOnly &&
        manualCopy.value === command &&
        manualCopy.selectionStart === 0 &&
        manualCopy.selectionEnd === manualCopy.value.length,
    ).toBe(true);
    const visible = screen.getByTestId("visible-workers").element().getBoundingClientRect();
    const copy = screen.getByTestId("enroll-token-copy-button").element().getBoundingClientRect();
    expect(copy.top).toBeGreaterThanOrEqual(visible.top);
    expect(copy.bottom).toBeLessThanOrEqual(visible.bottom);
    await userEvent.click(screen.getByTestId("enroll-token-copy-button"));
    expect(onEnrollWorker).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith(command);
  });

  it("hides mutation controls for non-operators while showing the honest revocation guarantee", async () => {
    await using screen = await render(
      <WorkerAdminDrawer workers={[sampleWorker]} canManageFleet={false} defaultOpen />,
    );

    expect(screen.getByTestId("worker-revocation-honest-note").element().textContent).toContain(
      "cannot be cryptographically recalled",
    );
    await expect.element(screen.getByTestId("worker-admin-operator-only-notice")).toBeVisible();
    expect(screen.container.querySelector('[data-testid="worker-admin-enroll-form"]')).toBeNull();
    expect(
      screen.container.querySelector('[data-testid="worker-revoke-button-mac-01"]'),
    ).toBeNull();
  });

  it("explains drain before one click to pause and one to resume, without typing", async () => {
    const now = 1_700_000_010_000;
    using _clock = fakeTimers({ now });
    using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const drain = vi.fn().mockResolvedValue(undefined);
    const resume = vi.fn().mockResolvedValue(undefined);
    const panel = (status: "active" | "draining", last = now, local = false) => (
      <WorkerAdminDrawer
        coordinatorUrl={local ? "http://127.0.0.1:3737" : "https://example.org"}
        localWorkerScript="/Users/Mac's Factory/scripts/factory/distributed/worker.mjs"
        snapshotAtMs={last}
        projectCheckLeases={[
          {
            workerId: sampleWorker.workerId,
            count: NonNegativeInt.make(1),
            nextExpiryAtMs: NonNegativeInt.make(now + 30_000),
          },
        ]}
        workers={[
          {
            ...sampleWorker,
            labels: { dispatch: TrimmedNonEmptyString.make("distributed") },
            status,
            lastCheckInAtMs: NonNegativeInt.make(last),
          },
        ]}
        canManageFleet
        defaultOpen
        onDrainWorker={drain}
        onResumeWorker={resume}
      />
    );
    await using screen = await render(panel("active"));
    const pauseButton = screen.getByTestId("worker-drain-button-mac-01");
    const row = screen.getByTestId("worker-admin-row-mac-01");
    expect(row.element().textContent).toContain("Project leases: 1");
    expect(row.element().textContent).toContain("Running jobs finish. No new work is assigned.");
    expect(drain).not.toHaveBeenCalled();
    await userEvent.click(pauseButton);
    expect(drain).toHaveBeenCalledOnce();
    expect(drain).toHaveBeenCalledWith({ workerId: sampleWorker.workerId });
    await screen.rerender(panel("draining"));
    expect(row.element().textContent).toContain("Paused");
    expect(
      screen.getByRole("button", { name: "Resume · mac-01.local · mac-01" }).query(),
    ).not.toBeNull();
    expect(pauseButton.query()).toBeNull();
    expect(row.element().textContent).not.toContain("offline");
    await act(() => vi.advanceTimersByTimeAsync(60_001));
    expect(row.element().textContent).toContain("Paused · offline");
    expect(row.element().textContent).toContain("restart command");
    expect(row.element().textContent).not.toContain("/Users/");
    await screen.rerender(panel("draining", now, true));
    const command = "node '/Users/Mac'\\''s Factory/scripts/factory/distributed/worker.mjs' --list";
    expect(row.element().textContent).toContain(command);
    expect(write).not.toHaveBeenCalled();
    const copy = screen.getByRole("button", {
      name: "Copy command · mac-01.local · mac-01",
      exact: true,
    });
    expect(copy.query()).not.toBeNull();
    await userEvent.click(copy);
    expect(write).toHaveBeenCalledExactlyOnceWith(command);
    expect(row.element().textContent).toContain("Copied");
    expect(resume).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId("worker-resume-button-mac-01"));
    expect(resume).toHaveBeenCalledOnce();
    expect(resume).toHaveBeenCalledWith({ workerId: sampleWorker.workerId });
    await screen.rerender(panel("active"));
    expect(row.element().textContent).toContain("Resumed");
    expect(row.element().textContent).toContain("No recent check-in");
    expect(row.element().textContent).toContain("restart command");
    expect(row.element().textContent).toContain(
      "node scripts/factory/distributed/worker.mjs --list",
    );
    expect(row.element().textContent).not.toContain("Ready");
    await screen.rerender(panel("active", now + 60_001));
    expect(row.element().textContent).toContain("Ready");
    expect(row.element().textContent).not.toContain("restart command");
    expect(row.element().textContent).not.toContain("--list");
    expect(pauseButton.query()).not.toBeNull();
    expect(drain).toHaveBeenCalledOnce();
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    await screen.rerender(panel("draining", now + 75_001));
    expect(row.element().textContent).not.toContain("Resumed");
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    await screen.rerender(panel("active", now + 90_001));
    expect(row.element().textContent).not.toContain("Resumed");
  });

  it("says how many queued jobs a paused worker holds and when they stop waiting", async () => {
    const now = 1_700_000_010_000;
    using _clock = fakeTimers({ now });
    const untilMs = now + 600_000;
    const panel = (status: "active" | "draining", workerId = "mac-01") => (
      <WorkerAdminDrawer
        coordinatorUrl="https://example.org"
        snapshotAtMs={now}
        serverOffsetMs={0}
        held={[{ workerId, jobs: 2, untilMs }]}
        workers={[
          {
            ...sampleWorker,
            labels: { dispatch: TrimmedNonEmptyString.make("distributed") },
            status,
            lastCheckInAtMs: NonNegativeInt.make(now),
          },
        ]}
        canManageFleet
        defaultOpen
        onDrainWorker={vi.fn()}
        onResumeWorker={vi.fn()}
      />
    );
    const until = new Date(untilMs).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const line = `Queued jobs waiting for this worker: 2. Resume it to run them. Otherwise they stop waiting at ${until} and their steps fail.`;
    await using screen = await render(panel("draining"));
    const row = screen.getByTestId("worker-admin-row-mac-01");
    expect(row.element().textContent).toContain(line);
    await screen.rerender(panel("draining", "linux-01"));
    expect(row.element().textContent).not.toContain("Queued jobs waiting");
    await screen.rerender(panel("draining"));
    await act(() => vi.advanceTimersByTimeAsync(600_001));
    expect(row.element().textContent).not.toContain("Queued jobs waiting");
  });

  it("keeps removal consequences and both choices in view after one click on a lower row", async () => {
    const revoke = vi.fn().mockRejectedValue(new Error("Unconfirmed"));
    await using screen = await render(
      <div style={{ height: 320, overflow: "auto" }} data-testid="worker-scroll-area">
        <WorkerAdminDrawer
          workers={[sampleWorker, { ...sampleWorker, workerId: WorkerId.make("mac-02") }]}
          defaultOpen
          canManageFleet
          onRevokeWorker={revoke}
        />
      </div>,
    );
    const area = screen.getByTestId("worker-scroll-area").element();
    const remove = screen.getByTestId("worker-revoke-button-mac-02");
    remove.element().scrollIntoView({ block: "end" });
    await userEvent.click(remove);
    const confirm = screen.getByTestId("worker-confirm-revoke-mac-02");
    expect(confirm.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
      area.getBoundingClientRect().bottom,
    );
    const row = screen.getByTestId("worker-admin-row-mac-02").element();
    expect(row.textContent).toContain("Verify cleanup");
    // Removal ends its remote jobs at once; nothing waits for a lease to lapse.
    expect(row.textContent).toContain(
      "Its running jobs end at once without a result, and queued agent steps that only it could run are cancelled.",
    );
    expect(row.querySelector('[role="alert"]')?.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      area.getBoundingClientRect().top,
    );
    expect(document.activeElement).toBe(screen.getByText("Cancel").element());
    await userEvent.keyboard("{Enter}");
    expect(confirm.query()).toBeNull();
    expect(revoke).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(remove.element());
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(confirm.element());
    await userEvent.keyboard("{Enter}");
    expect(revoke).toHaveBeenCalledOnce();
    const error = screen.getByTestId("worker-admin-error").element();
    expect(row.contains(error)).toBe(true);
    expect(error.textContent).toContain("Change not confirmed");
    expect(error.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      area.getBoundingClientRect().top,
    );
    expect(error.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      area.getBoundingClientRect().bottom,
    );
  });

  it("removes in two clicks without a reason and keeps read-only history until the worker confirms", async () => {
    const now = 1_700_000_010_000;
    using _clock = fakeTimers({ now });
    const revoke = vi.fn().mockResolvedValue(undefined);
    const panel = (worker: WorkerDescriptor) => (
      <WorkerAdminDrawer
        workers={[
          worker,
          {
            ...sampleWorker,
            workerId: WorkerId.make("previous"),
            enrolledAtMs: NonNegativeInt.make(1),
          },
        ]}
        defaultOpen
        canManageFleet
        onRevokeWorker={revoke}
        snapshotAtMs={now}
      />
    );
    await using screen = await render(panel(sampleWorker));
    const row = screen.getByTestId("worker-admin-row-mac-01");
    const remove = screen.getByTestId("worker-revoke-button-mac-01");
    await userEvent.click(remove);
    expect(revoke).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Remove worker · mac-01.local · mac-01" }).query(),
    ).not.toBeNull();
    for (const effect of [
      "Running jobs",
      "temporary checkout",
      "credential",
      "source repository",
      "~/.anduril-workers",
    ])
      expect(row.element().textContent).toContain(effect);
    await userEvent.click(screen.getByTestId("worker-confirm-revoke-mac-01"));
    expect(revoke).toHaveBeenCalledOnce();
    expect(revoke).toHaveBeenCalledWith({
      workerId: sampleWorker.workerId,
      reason: "operator_removed",
    });
    const removed = (verifiedClean: boolean | null) =>
      panel({
        ...sampleWorker,
        labels: { dispatch: TrimmedNonEmptyString.make("distributed") },
        status: "revoked",
        workspaceWipe: { requestedAtMs: now, verifiedClean },
      });
    await screen.rerender(removed(null));
    expect(row.element().textContent).not.toContain("History");
    expect(row.element().textContent?.match(/Removed/g)).toHaveLength(1);
    expect(row.element().textContent).toContain(
      "Wipe requested. The worker deletes its saved credential and temporary checkout at its next check-in.",
    );
    expect(row.element().textContent).not.toContain("--list");
    expect(row.element().querySelector("button,input")).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(60_001));
    expect(row.element().textContent).toContain("Wipe could not be confirmed");
    expect(row.element().textContent).toContain("Check the host");
    expect(row.element().textContent).toContain("restart command for this worker ID");
    expect(row.element().textContent).toContain("~/.anduril-workers");
    expect(
      screen.getByRole("button", { name: "Copy command · mac-01.local · mac-01" }).query(),
    ).not.toBeNull();
    expect(row.element().textContent).toContain(
      "node scripts/factory/distributed/worker.mjs --list",
    );
    await screen.rerender(removed(true));
    expect(screen.getByTestId("worker-admin-controls-list").element().firstElementChild).toBe(
      row.element(),
    );
    expect(row.element().textContent).toContain("Wipe confirmed by the worker");
    expect(row.element().textContent).not.toContain("--list");
    expect(row.element().textContent).not.toContain("Wipe requested");
    await screen.rerender(removed(false));
    expect(row.element().textContent).toContain("Wipe could not be confirmed");
    expect(row.element().textContent).not.toContain("--list");
  });

  it("shows a new command for a worker whose setup command was lost, in one click", async () => {
    const projectId = ProjectId.make("demo");
    const now = 1_700_000_010_000;
    using _clock = fakeTimers({ now });
    const waiting: WorkerDescriptor = {
      ...sampleWorker,
      labels: { dispatch: TrimmedNonEmptyString.make("distributed") },
      allowedProjectIds: [projectId],
      lastCheckInAtMs: null,
      setup: { expiresAtMs: NonNegativeInt.make(now - 1), used: false },
    };
    const code = TrimmedNonEmptyString.make("fws1_" + "b".repeat(43));
    const onReissueSetup = vi.fn().mockResolvedValue({
      worker: {
        ...waiting,
        setup: { expiresAtMs: NonNegativeInt.make(now + 300_000), used: false },
      },
      credentialId: WorkerCredentialId.make("setup-2"),
      ...Object.fromEntries([["enrollmentToken", code]]),
      setupExpiresAtMs: NonNegativeInt.make(now + 300_000),
    });
    using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const panel = (workers: WorkerDescriptor[], canManageFleet = true) => (
      <WorkerAdminDrawer
        workers={workers}
        canManageFleet={canManageFleet}
        defaultOpen
        projectId={projectId}
        coordinatorUrl="https://factory.example.org/"
        repository="/Users/owner/checkout"
        onReissueSetup={onReissueSetup}
      />
    );
    await using screen = await render(panel([waiting]));
    const row = screen.getByTestId("worker-admin-row-mac-01");
    expect(row.element().textContent).toContain("Show a new command");
    await userEvent.click(screen.getByTestId("worker-reissue-button-mac-01"));
    expect(onReissueSetup).toHaveBeenCalledExactlyOnceWith({
      workerId: "mac-01",
      useCoordinatorCheckout: true,
    });
    const command = screen.getByTestId("worker-setup-command").element().textContent ?? "";
    expect(write).toHaveBeenCalledExactlyOnceWith(command);
    const encoded = command.match(/FACTORY_WORKER_SETUP='([^']*)'/)?.[1] ?? "";
    expect(command).toBe(
      "FACTORY_WORKER_SETUP='" + encoded + "' node scripts/factory/distributed/worker.mjs --setup",
    );
    expect(JSON.parse(atob(encoded.replaceAll("-", "+").replaceAll("_", "/")))).toEqual({
      origin: "https://factory.example.org",
      projectId,
      workerId: "mac-01",
      code,
    });
    const stored = JSON.stringify({ ...localStorage, ...sessionStorage });
    expect(stored).not.toContain(code);

    for (const settled of [
      { ...waiting, lastCheckInAtMs: NonNegativeInt.make(now) },
      { ...waiting, setup: { expiresAtMs: NonNegativeInt.make(now + 300_000), used: true } },
    ]) {
      await screen.rerender(panel([settled]));
      expect(screen.getByTestId("worker-reissue-button-mac-01").query()).toBeNull();
      expect(screen.getByTestId("worker-setup-command").query()).toBeNull();
    }
    await screen.rerender(panel([waiting], false));
    expect(screen.getByTestId("worker-reissue-button-mac-01").query()).toBeNull();
  });

  it("explains an unused command after returning to Workers and a cancelled setup after removal", async () => {
    const now = 1_700_000_010_000;
    using _clock = fakeTimers({ now });
    const worker = { ...sampleWorker, lastCheckInAtMs: null };
    const panel = (entry: WorkerDescriptor) => (
      <WorkerAdminDrawer workers={[entry]} canManageFleet defaultOpen snapshotAtMs={now} />
    );
    await using screen = await render(
      panel({ ...worker, setup: { expiresAtMs: now + 300_000, used: false } }),
    );
    const row = screen.getByTestId("worker-admin-row-mac-01");
    expect(row.element().textContent).toContain("Paste the copied command");
    expect(row.element().textContent).toContain("If you lost it, choose Show a new command");
    expect(screen.getByTestId("worker-setup-command").query()).toBeNull();
    await screen.rerender(panel({ ...worker, setup: { expiresAtMs: now + 300_000, used: true } }));
    expect(row.element().textContent).toContain("Start your interactive agent");
    expect(row.element().textContent).not.toContain("restart command");
    await screen.rerender(
      panel({
        ...worker,
        status: "revoked",
        workspaceWipe: { requestedAtMs: now, verifiedClean: null, setupCancelled: true },
      }),
    );
    expect(row.element().textContent).toContain("Setup cancelled");
    await act(() => vi.advanceTimersByTimeAsync(60_001));
    expect(row.element().textContent).toContain("No worker credential was issued");
    expect(row.element().textContent).not.toContain("Wipe");
  });

  it("keeps drafts through a heartbeat but drops them when a worker ID is re-enrolled", async () => {
    const drawer = (worker: WorkerDescriptor) => (
      <WorkerAdminDrawer
        workers={[worker]}
        snapshotAtMs={worker.lastCheckInAtMs ?? 0}
        canManageFleet
        defaultOpen
        onRevokeWorker={vi.fn()}
      />
    );
    await using screen = await render(drawer(sampleWorker));
    const labels = screen.getByTestId("worker-labels-input-mac-01");
    const reason = screen.getByTestId("worker-reason-input-mac-01");
    await userEvent.fill(labels, "pool=backup");
    await userEvent.fill(reason, "Retiring host");
    await userEvent.click(screen.getByTestId("worker-revoke-button-mac-01"));
    await expect.element(screen.getByTestId("worker-confirm-revoke-mac-01")).toBeVisible();

    await screen.rerender(
      drawer({ ...sampleWorker, lastCheckInAtMs: NonNegativeInt.make(1_700_000_020_000) }),
    );
    await expect.element(labels).toHaveValue("pool=backup");
    await expect.element(reason).toHaveValue("Retiring host");
    await expect.element(screen.getByTestId("worker-confirm-revoke-mac-01")).toBeVisible();

    await screen.rerender(
      drawer({ ...sampleWorker, enrolledAtMs: NonNegativeInt.make(1_700_000_005_000) }),
    );
    await expect.element(labels).toHaveValue("pool=mac-primary");
    await expect.element(reason).toHaveValue("");
    expect(
      screen.container.querySelector('[data-testid="worker-confirm-revoke-mac-01"]'),
    ).toBeNull();
  });

  it("drops only the missing worker’s drafts and confirmation if it returns to scope", async () => {
    const other = { ...sampleWorker, workerId: WorkerId.make("mac-02") };
    const drawer = (workers: WorkerDescriptor[]) => (
      <WorkerAdminDrawer workers={workers} canManageFleet defaultOpen onRevokeWorker={vi.fn()} />
    );
    await using screen = await render(drawer([sampleWorker, other]));
    const labels = screen.getByTestId("worker-labels-input-mac-01");
    const reason = screen.getByTestId("worker-reason-input-mac-01");
    const otherLabels = screen.getByTestId("worker-labels-input-mac-02");
    const confirm = screen.getByTestId("worker-confirm-revoke-mac-01");
    await userEvent.fill(otherLabels, "pool=night");
    await userEvent.fill(labels, "pool=old");
    await userEvent.fill(reason, "Retire before migration");
    await userEvent.click(screen.getByTestId("worker-revoke-button-mac-01"));
    await expect.element(confirm).toBeVisible();
    await screen.rerender(drawer([other]));
    await screen.rerender(drawer([sampleWorker, other]));
    expect(confirm.query()).toBeNull();
    await expect.element(labels).toHaveValue("pool=mac-primary");
    await expect.element(reason).toHaveValue("");
    await expect.element(otherLabels).toHaveValue("pool=night");
  });

  it("keeps interactive and distributed slot choices separate in worker settings", async () => {
    const onEnrollWorker = vi.fn();
    const projectId = ProjectId.make("demo");
    await using screen = await render(
      <WorkerAdminDrawer
        workers={[]}
        canManageFleet
        defaultOpen
        projectId={projectId}
        coordinatorUrl="https://factory.example.org"
        onEnrollWorker={onEnrollWorker}
      />,
    );
    await userEvent.click(screen.getByText("Worker settings"));
    const toggle = screen.getByRole("checkbox", { name: "Dedicated to builds or checks" });
    const interactive = screen.getByTestId("enroll-interactive-slots-input");
    const headless = screen.getByTestId("enroll-headless-slots-input");
    const capabilities = screen.getByTestId("enroll-capabilities-input");
    const submit = screen.getByTestId("enroll-submit-button");
    await expect.element(toggle).toBeChecked();
    await userEvent.fill(capabilities, "os.macos, node.build, browser.chromium");
    await userEvent.click(toggle);
    expect(screen.container.textContent).not.toContain("The command you copy determines which");
    expect(screen.container.textContent).toContain("Start your interactive agent");
    await userEvent.fill(interactive, "3");
    await userEvent.fill(headless, "0");
    await userEvent.fill(capabilities, "os.macos, ios.simulator");
    await userEvent.click(toggle);
    expect(screen.container.textContent).not.toContain("Start your interactive agent");
    await expect.element(interactive).toBeDisabled();
    await expect.element(interactive).toHaveValue(0);
    await expect.element(headless).toHaveValue(1);
    await expect.element(capabilities).toHaveValue("os.macos, node.build, browser.chromium");
    await userEvent.fill(screen.getByTestId("enroll-hostname-input"), "runner");
    await userEvent.fill(headless, "0");
    await userEvent.click(submit);
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("Distributed checks require at least one headless slot.");
    expect(onEnrollWorker).not.toHaveBeenCalled();
    await userEvent.click(toggle);
    await expect.element(interactive).toHaveValue(3);
    await userEvent.click(submit);
    expect(onEnrollWorker.mock.calls[0]?.[0]).toMatchObject({
      interactiveSlotsTotal: 3,
      headlessSlotsTotal: 0,
      capabilities: ["os.macos", "ios.simulator"],
    });
    expect(onEnrollWorker.mock.calls[0]?.[0]).not.toHaveProperty("labels");
    await userEvent.fill(screen.getByTestId("enroll-hostname-input"), "check-runner");
    await userEvent.click(toggle);
    await userEvent.fill(headless, "4");
    expect(screen.container.textContent).toContain("The copied command runs one check at a time");
    await userEvent.click(submit);
    expect(onEnrollWorker.mock.calls[1]?.[0]).toMatchObject({
      allowedProjectIds: [projectId],
      labels: { dispatch: "distributed" },
      interactiveSlotsTotal: 0,
      headlessSlotsTotal: 4,
      capabilities: ["os.macos", "node.build", "browser.chromium"],
    });
    await userEvent.selectOptions(screen.getByTestId("enroll-os-select"), "linux");
    await expect.element(capabilities).toHaveValue("os.linux, node.build");
    await userEvent.click(toggle);
    await expect.element(capabilities).toHaveValue("os.linux, browser.chromium, node.build");
    await expect.element(headless).toHaveValue(0);
    expect(screen.container.textContent).not.toContain(
      "The copied command runs one check at a time",
    );
  });

  it("preserves the reserved dispatch label and prevents changing it on an existing worker", async () => {
    const onUpdateLabels = vi.fn();
    const distributed = {
      ...sampleWorker,
      labels: { ...sampleWorker.labels, dispatch: TrimmedNonEmptyString.make("distributed") },
    };
    const drawer = (worker: WorkerDescriptor, snapshotAtMs: number) => (
      <WorkerAdminDrawer
        workers={[worker]}
        snapshotAtMs={snapshotAtMs}
        canManageFleet
        defaultOpen
        onUpdateLabels={onUpdateLabels}
      />
    );
    await using screen = await render(drawer(distributed, 1));
    await expect
      .element(screen.getByRole("checkbox", { name: "Dedicated to builds or checks" }))
      .not.toBeInTheDocument();
    const input = screen.getByTestId("worker-labels-input-mac-01");
    const save = screen.getByTestId("worker-labels-save-mac-01");
    await expect.element(input).toHaveValue("pool=mac-primary");
    await userEvent.fill(input, "region=west");
    await userEvent.click(save);
    expect(onUpdateLabels).toHaveBeenCalledWith({
      workerId: "mac-01",
      labels: { region: "west", dispatch: "distributed" },
    });
    const saved = {
      ...distributed,
      labels: { dispatch: distributed.labels.dispatch, region: TrimmedNonEmptyString.make("west") },
    };
    await screen.rerender(drawer(saved, 2));
    expect(screen.container.textContent).toContain("Labels saved.");
    await screen.rerender(drawer(distributed, 3));
    expect(screen.container.textContent).not.toContain("Labels saved.");
    await userEvent.fill(input, "region=west");
    await userEvent.click(save);
    expect(screen.container.textContent).toContain("Labels saved.");
    await userEvent.fill(input, "dispatch=local");
    expect(screen.container.textContent).not.toContain("Labels saved.");
    await userEvent.click(save);
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(
        "The dispatch label is reserved. Changing dispatch requires a new enrollment.",
      );
    await screen.rerender(
      <WorkerAdminDrawer
        workers={[sampleWorker]}
        canManageFleet
        defaultOpen
        onUpdateLabels={onUpdateLabels}
      />,
    );
    await userEvent.fill(input, "dispatch=distributed");
    await userEvent.click(save);
    expect(onUpdateLabels).toHaveBeenCalledTimes(2);
  });

  it("allows operators to enroll, update labels, drain, and revoke workers", async () => {
    const onEnrollWorker = vi.fn();
    const onUpdateLabels = vi.fn();
    const onDrainWorker = vi.fn();
    const onRevokeWorker = vi.fn();

    await using screen = await render(
      <WorkerAdminDrawer
        workers={[sampleWorker]}
        canManageFleet
        defaultOpen
        projectId={ProjectId.make("demo")}
        coordinatorUrl="https://factory.example.org"
        onEnrollWorker={onEnrollWorker}
        onUpdateLabels={onUpdateLabels}
        onDrainWorker={onDrainWorker}
        onRevokeWorker={onRevokeWorker}
      />,
    );

    await userEvent.click(screen.getByText("Worker settings"));
    await userEvent.click(screen.getByRole("checkbox", { name: "Dedicated to builds or checks" }));
    await expect.element(screen.getByRole("option", { name: "Windows" })).toBeDisabled();
    await expect
      .element(screen.getByText(/^Windows PCs can't run Factory work yet\./))
      .toBeVisible();
    await userEvent.selectOptions(screen.getByTestId("enroll-os-select"), "linux");
    await userEvent.fill(screen.getByTestId("enroll-hostname-input"), "linux-web-02");
    await userEvent.click(screen.getByTestId("enroll-submit-button"));

    expect(onEnrollWorker).toHaveBeenCalledWith(
      expect.objectContaining({
        hostName: "linux-web-02",
        os: "linux",
        capabilities: ["os.linux", "browser.chromium", "node.build"],
      }),
    );

    await userEvent.fill(screen.getByTestId("worker-labels-input-mac-01"), "pool=primary, broken");
    await userEvent.click(screen.getByTestId("worker-labels-save-mac-01"));
    expect(onUpdateLabels).not.toHaveBeenCalled();
    expect(screen.getByTestId("worker-admin-row-mac-01").element().textContent).toContain(
      "No labels were saved",
    );

    // Update labels.
    await userEvent.clear(screen.getByTestId("worker-labels-input-mac-01"));
    await userEvent.fill(
      screen.getByTestId("worker-labels-input-mac-01"),
      "pool=mac-primary, region=us-east",
    );
    await userEvent.click(screen.getByTestId("worker-labels-save-mac-01"));
    expect(onUpdateLabels).toHaveBeenCalledWith({
      workerId: "mac-01",
      labels: { pool: "mac-primary", region: "us-east" },
    });

    // Drain worker.
    await userEvent.fill(screen.getByTestId("worker-reason-input-mac-01"), "Scheduled OS update");
    await userEvent.click(screen.getByTestId("worker-drain-button-mac-01"));
    expect(onDrainWorker).toHaveBeenCalledWith({
      workerId: "mac-01",
      reason: "Scheduled OS update",
    });

    // A previous drain reason must not authorize retirement.
    await userEvent.click(screen.getByTestId("worker-revoke-button-mac-01"));
    expect(onRevokeWorker).not.toHaveBeenCalled();
    await userEvent.fill(screen.getByTestId("worker-reason-input-mac-01"), "Retiring host");
    await userEvent.click(screen.getByTestId("worker-revoke-button-mac-01"));
    expect(onRevokeWorker).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId("worker-confirm-revoke-mac-01"));
    expect(onRevokeWorker).toHaveBeenCalledWith({
      workerId: "mac-01",
      reason: "Retiring host",
    });
  });

  it.each(["leaves scope", "checks in", "uses the code", "lets the code expire"])(
    "discards a setup command after the worker %s",
    async (event) => {
      using _write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
      if (event === "checks in") _write.mockRejectedValueOnce(new Error("Clipboard unavailable"));
      const now = 1_700_000_010_000;
      using _clock = fakeTimers({ now });
      const projectId = ProjectId.make("demo");
      const worker = {
        ...sampleWorker,
        labels: { dispatch: TrimmedNonEmptyString.make("distributed") },
        allowedProjectIds: [projectId],
        lastCheckInAtMs: null,
      };
      const enroll = vi.fn().mockResolvedValue({
        worker,
        credentialId: "fixture",
        enrollmentToken: "fws1_" + "a".repeat(43),
        setupExpiresAtMs: Date.now() + 300_000,
      });
      const panel = (workers: WorkerDescriptor[]) => (
        <WorkerAdminDrawer
          workers={workers}
          canManageFleet
          defaultOpen
          projectId={projectId}
          coordinatorUrl="https://factory.example.org"
          onEnrollWorker={enroll}
        />
      );
      await using screen = await render(panel([]));
      await userEvent.click(screen.getByTestId("enroll-submit-button"));
      await screen.rerender(panel([worker]));
      await expect.element(screen.getByTestId("worker-setup-command")).toBeVisible();
      if (event === "checks in")
        expect(screen.container.textContent).toContain("Select the command and copy it manually");
      if (event === "uses the code" || event === "lets the code expire") {
        const used = event === "uses the code";
        await screen.rerender(panel([{ ...worker, setup: { expiresAtMs: now + 300_000, used } }]));
        if (!used) {
          await act(() => vi.advanceTimersByTimeAsync(285_000));
          const receipt = screen.getByTestId("enroll-token-banner").element();
          expect(receipt.textContent?.includes("Expires 0:15 · one use")).toBe(true);
          expect(receipt.textContent?.includes("in five minutes")).toBe(false);
          expect(_write).toHaveBeenCalledOnce();
          await act(() => vi.advanceTimersByTimeAsync(15_000));
        }
        expect(screen.getByTestId("worker-admin-row-mac-01").element().textContent).toContain(
          used ? "Finish setup in the worker terminal" : "Setup command expired",
        );
        expect(
          screen.getByTestId("worker-admin-row-mac-01").element().textContent?.includes("--list"),
        ).toBe(used);
      } else {
        await screen.rerender(
          panel(
            event === "checks in" ? [{ ...worker, lastCheckInAtMs: NonNegativeInt.make(now) }] : [],
          ),
        );
      }
      expect(screen.getByTestId("enroll-token-banner").query()).toBeNull();
      expect(screen.container.textContent).not.toContain("Select the command and copy it manually");
      if (event === "checks in")
        expect(screen.getByTestId("worker-admin-row-mac-01").element().textContent).toContain(
          "Ready",
        );
      await screen.rerender(panel([worker]));
      expect(screen.getByTestId("enroll-token-banner").query()).toBeNull();
    },
  );

  it("never shows a bearer if the coordinator does not support single-use setup", async () => {
    const projectId = ProjectId.make("demo");
    const onEnrollWorker = vi.fn().mockResolvedValue({
      worker: { ...sampleWorker, allowedProjectIds: [projectId] },
      enrollmentToken: "fwt1.fixture.test",
      credentialId: "fixture",
    });
    await using screen = await render(
      <WorkerAdminDrawer
        workers={[]}
        projectId={projectId}
        coordinatorUrl="https://factory.example.org"
        canManageFleet
        defaultOpen
        onEnrollWorker={onEnrollWorker}
      />,
    );
    await userEvent.click(screen.getByTestId("enroll-submit-button"));
    await expect.element(screen.getByTestId("worker-admin-error")).toBeVisible();
    expect(screen.container.textContent).not.toContain("fwt1.fixture.test");
    expect(screen.getByTestId("enroll-token-banner").query()).toBeNull();
  });
});
