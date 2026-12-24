import "../../index.css";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryExecutionError,
  REVERT_HELD_UNOPENED,
  REVERT_PR_NOT_CREATED,
} from "@t3tools/contracts/factoryExecution";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { RevertDelivery } from "./RevertDelivery";

const revert = vi.hoisted(() => vi.fn());
const roles = vi.hoisted(() => ({
  current: [] as string[],
  members: [] as {
    projectId: string;
    actorId: string;
    displayName: string | null;
    roles?: string[];
  }[],
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: {
      principal: { rolesByProject: { "proj-1": roles.current } },
      members: roles.members,
    },
  })) as never,
}));
vi.mock(import("./executionRpc"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    ...(await original()),
    factoryExecutionEnvironment: { revertRun: { permissionAtom: () => allowed } } as never,
    revertFactoryRun: revert,
  };
});

it("discards the reason on cancel so reopening cannot confirm an abandoned revert", async () => {
  await using screen = await render(
    <RevertDelivery
      environmentId={EnvironmentId.make("local")}
      projectId={ProjectId.make("proj-1")}
      correlationId="delivery"
      repo="org/app"
      baseBranch="main"
      mergeSha={"a".repeat(40)}
    />,
  );
  const button = (name: string) => screen.getByRole("button", { name });
  const input = screen.getByRole("textbox", { name: "Reason" });
  await userEvent.click(button("Review revert"));
  await userEvent.fill(input, "Abandoned reason");
  await expect.element(button("Confirm revert")).toBeEnabled();
  await userEvent.click(button("Cancel"));
  await userEvent.click(button("Review revert"));
  await expect.element(input).toHaveValue("");
  await expect.element(button("Confirm revert")).toBeDisabled();
});

it("binds review to one target and requires fresh consent to resume an unconfirmed revert", async () => {
  const view = (sha: string) => (
    <div style={{ width: 320 }}>
      <RevertDelivery
        environmentId={EnvironmentId.make("local")}
        projectId={ProjectId.make("proj-1")}
        correlationId="delivery"
        repo="org/app"
        baseBranch="main"
        prHost="enterprise.invalid"
        mergeSha={sha}
      />
    </div>
  );
  await using screen = await render(view("a".repeat(40)));
  const click = (name: string) => userEvent.click(screen.getByRole("button", { name }));
  const input = screen.getByRole("textbox", { name: "Reason" });
  await click("Review revert");
  await userEvent.fill(input, "old reason");
  await screen.rerender(view("b".repeat(40)));
  await click("Review revert");
  await expect.element(input).toHaveValue("");
  await userEvent.fill(input, "Regression in checkout");
  const panel = screen.container.firstElementChild!;
  expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
  const result = (status: string) =>
    AsyncResult.success({
      revert: {
        operation: {
          status,
          sourceCorrelationId: "delivery",
          sourceMergeSha: "b".repeat(40),
          preRunTreeSha: "c".repeat(40),
          postRevertTreeSha: status === "verified_restored" ? "d".repeat(40) : null,
          exactTreeMatch: status === "verified_restored" ? false : null,
          revertId: "rev-123",
          revertBranch: "factory/revert-123",
          revertPrNumber: 42,
          revertPrUrl: "https://enterprise.invalid/org/app/pull/42",
          errorMessage:
            status === "pr_opened"
              ? "Revert merge is unconfirmed. PR #42 is in the merge queue."
              : null,
        },
        exactTreeMatch: status === "verified_restored" ? false : null,
      },
    });
  revert
    .mockResolvedValueOnce(result("pr_opened"))
    .mockResolvedValueOnce(result("verified_restored"));
  await click("Confirm revert");
  await expect.element(screen.getByText("Remote outcome unconfirmed")).toBeVisible();
  await expect.element(screen.getByText(/PR #42 is in the merge queue/)).toBeVisible();
  await click("Review retry");
  expect(revert).toHaveBeenCalledTimes(1);
  await expect.element(input).toHaveValue("Regression in checkout");
  await click("Confirm retry");
  await expect.element(screen.getByText(/Other changes remain/)).toBeVisible();
  expect(revert).toHaveBeenCalledTimes(2);
  expect(screen.container.textContent).not.toContain("Review retry");
});

it("says a refused revert pull request was not created and shows GitHub's reason", async () => {
  await using screen = await render(
    <RevertDelivery
      environmentId={EnvironmentId.make("local")}
      projectId={ProjectId.make("proj-1")}
      correlationId="delivery"
      repo="org/app"
      baseBranch="main"
      mergeSha={"a".repeat(40)}
    />,
  );
  revert.mockReset();
  revert.mockResolvedValueOnce(
    AsyncResult.success({
      revert: {
        operation: {
          status: "checking",
          sourceCorrelationId: "delivery",
          sourceMergeSha: "a".repeat(40),
          preRunTreeSha: "c".repeat(40),
          postRevertTreeSha: null,
          exactTreeMatch: null,
          revertId: "rev-1",
          revertBranch: "factory/revert-1",
          revertPrNumber: null,
          revertPrUrl: null,
          errorMessage: `${REVERT_PR_NOT_CREATED}GraphQL: Base ref must be a branch`,
        },
        exactTreeMatch: null,
      },
    }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Review revert" }));
  await userEvent.fill(screen.getByRole("textbox", { name: "Reason" }), "Regression");
  await userEvent.click(screen.getByRole("button", { name: "Confirm revert" }));
  await expect.element(screen.getByText("Revert pull request was not created")).toBeVisible();
  await expect.element(screen.getByText(/Base ref must be a branch/)).toBeVisible();
  expect(screen.container.textContent).not.toContain("Remote outcome unconfirmed");
});

it.each([
  ["matching receipt", {}],
  ["matching retry receipt", { revertPrUrl: "https://github.com/Org/App/pull/42" }],
  ["missing revert PR", { revertPrUrl: null, revertPrNumber: null }],
  ["missing revert PR link", { revertPrUrl: null }],
  ["missing revert PR number", { revertPrNumber: null }],
  ["different repository", { revertPrUrl: "https://github.com/other/app/pull/42" }],
  [
    "different repository without source URL",
    { revertPrUrl: "https://github.com/other/app/pull/42" },
  ],
  ["different host without source URL", { revertPrUrl: "https://other.test/org/app/pull/42" }],
  ["different PR link", { revertPrUrl: "https://github.com/org/app/pull/43" }],
  [
    "original delivery as rollback",
    { revertPrNumber: 8, revertPrUrl: "https://github.com/org/app/pull/8" },
  ],
  [
    "different retry repository without source URL",
    { revertPrUrl: "https://github.com/other/app/pull/42" },
  ],
  ["different retry source PR without source URL", { sourcePrNumber: 9 }],
  ["different retry repository", { revertPrUrl: "https://github.com/other/app/pull/42" }],
  [
    "different retry baseline",
    { preRunTreeSha: "f".repeat(40), postRevertTreeSha: "f".repeat(40) },
  ],
  ["different retry merge method", { sourceMergeMethod: "merge" }],
  ["different retry operation", { revertId: "rev-456" }],
  ["different retry PR", { revertPrNumber: 43 }],
  ["different retry branch", { revertBranch: "factory/revert-456" }],
  ["different retry commit", { revertCommitSha: "f".repeat(40) }],
  ["different request", { sourceCorrelationId: "other" }],
  ["different delivery PR", { sourcePrNumber: 9 }],
  ["missing delivery PR", { sourcePrNumber: null }],
  ["different merge", { sourceMergeSha: "b".repeat(40) }],
  ["missing tree", { postRevertTreeSha: null }],
  ["different trees", { postRevertTreeSha: "e".repeat(40) }],
  ["conflicting comparison", { exactTreeMatch: false }],
] as const)("checks the revert receipt before reporting success (%s)", async (scenario, patch) => {
  const mergeSha = "a".repeat(40);
  const operation = {
    sourceCorrelationId: "delivery",
    sourceMergeSha: mergeSha,
    sourcePrNumber: 8,
    sourceMergeMethod: "squash",
    revertPrUrl: "https://github.com/org/app/pull/42",
    revertId: "rev-123",
    revertBranch: "factory/revert-123",
    revertCommitSha: "d".repeat(40),
    revertPrNumber: 42,
    preRunTreeSha: "c".repeat(40),
  };
  const retry = scenario.includes("retry");
  if (retry)
    revert.mockResolvedValueOnce(
      AsyncResult.success({
        revert: { operation: { ...operation, status: "pr_opened" }, exactTreeMatch: null },
      }),
    );
  revert.mockResolvedValueOnce(
    AsyncResult.success({
      revert: {
        operation: {
          ...operation,
          status: "verified_restored",
          postRevertTreeSha: "c".repeat(40),
          exactTreeMatch: true,
          ...patch,
        },
        exactTreeMatch: true,
      },
    }),
  );
  await using screen = await render(
    <RevertDelivery
      environmentId={EnvironmentId.make("local")}
      projectId={ProjectId.make("proj-1")}
      correlationId="delivery"
      repo="org/app"
      baseBranch="main"
      mergeSha={mergeSha}
      prUrl={scenario.endsWith("without source URL") ? null : "https://github.com/org/app/pull/8"}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Review revert" }));
  await userEvent.fill(screen.getByRole("textbox", { name: "Reason" }), "Checkout issue");
  await userEvent.click(screen.getByRole("button", { name: "Confirm revert" }));
  if (retry) {
    await userEvent.click(screen.getByRole("button", { name: "Review retry" }));
    await userEvent.click(screen.getByRole("button", { name: "Confirm retry" }));
    expect(screen.container.textContent).toContain("PR #42");
  }
  if (scenario.startsWith("matching")) {
    await expect.element(screen.getByText("The restored tree matches the original.")).toBeVisible();
    return;
  }
  expect(screen.container.textContent).not.toContain("Revert verified");
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent(
      "Could not confirm the revert. Check the repository and your access before trying again.",
    );
});

it.each(["failed", "blocked for an operator", "blocked for an owner"] as const)(
  "says why a rollback was not published and lets only an owner skip a blocked check (%s)",
  async (scenario) => {
    const mergeSha = "a".repeat(40);
    const blocked = scenario !== "failed";
    const detail = blocked
      ? "This project has no web build preset, so the build check cannot run."
      : "Web build failed (exit 1).";
    roles.current = scenario === "blocked for an owner" ? ["owner"] : ["operator"];
    revert.mockReset();
    revert.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new FactoryExecutionError({
            reason: blocked ? "eligibility_failed" : "execution_failed",
            message: detail,
            revertCheck: { status: blocked ? "blocked" : "failed", detail },
          }),
        ),
      ),
    );
    await using screen = await render(
      <RevertDelivery
        environmentId={EnvironmentId.make("local")}
        projectId={ProjectId.make("proj-1")}
        correlationId="delivery"
        repo="org/app"
        baseBranch="main"
        mergeSha={mergeSha}
        prUrl="https://github.com/org/app/pull/8"
      />,
    );
    const click = (name: string) => userEvent.click(screen.getByRole("button", { name }));
    await click("Review revert");
    await userEvent.fill(screen.getByRole("textbox", { name: "Reason" }), "Checkout issue");
    await click("Confirm revert");
    await expect
      .element(
        screen.getByText(
          blocked ? "The build check could not run" : "The reverted code does not build",
        ),
      )
      .toBeVisible();
    await expect
      .element(
        screen.getByText(
          blocked
            ? scenario === "blocked for an owner"
              ? /publish it without the build check/
              : /ask a project owner/
            : /The rollback was not published/,
        ),
      )
      .toBeVisible();
    await expect.element(screen.getByText(detail)).toBeVisible();
    if (scenario !== "blocked for an owner") {
      expect(screen.container.textContent).not.toContain("Publish without build check");
      return;
    }
    revert.mockResolvedValueOnce(
      AsyncResult.success({
        revert: {
          operation: {
            sourceCorrelationId: "delivery",
            sourceMergeSha: mergeSha,
            sourcePrNumber: 8,
            sourceMergeMethod: "squash",
            revertPrUrl: "https://github.com/org/app/pull/42",
            revertId: "rev-123",
            revertBranch: "factory/revert-123",
            revertCommitSha: "d".repeat(40),
            revertPrNumber: 42,
            preRunTreeSha: "c".repeat(40),
            postRevertTreeSha: "c".repeat(40),
            exactTreeMatch: true,
            status: "verified_restored",
            checkSkip: { actorId: "owner-1", atMs: 1_700_000_000_000, reason: detail },
          },
          exactTreeMatch: true,
        },
      }),
    );
    await click("Publish without build check…");
    await expect
      .element(screen.getByText(/still needs the repository's required checks/))
      .toBeVisible();
    await click("Publish without build check");
    await expect
      .element(screen.getByText(/Published without build check by owner-1/))
      .toBeVisible();
    await expect
      .element(screen.getByText("Revert merged with the build check skipped by owner-1"))
      .toBeVisible();
    expect(screen.container.textContent).not.toContain("Revert verified");
    expect(revert).toHaveBeenCalledTimes(2);
    expect(revert.mock.calls[1]?.[2]).toMatchObject({
      reason: "Checkout issue",
      skipBlockedCheck: { blockedReason: detail },
    });
    expect(revert.mock.calls[0]?.[2]).not.toHaveProperty("skipBlockedCheck");
  },
);

const persisted = (overrides: object) => ({
  revertId: "rev-123",
  sourceCorrelationId: "delivery",
  sourcePrNumber: 8,
  sourceMergeSha: "a".repeat(40),
  sourceMergeMethod: "squash" as const,
  preRunTreeSha: "c".repeat(40),
  revertBranch: "factory/revert-123",
  revertCommitSha: null,
  revertPrNumber: null,
  revertPrUrl: null,
  postRevertTreeSha: null,
  exactTreeMatch: null,
  status: "planned" as const,
  actorId: "operator-1",
  reason: "Checkout issue",
  errorMessage: null,
  createdAtMs: 1_700_000_000_000,
  completedAtMs: null,
  ...overrides,
});
const reloaded = (operation: object) => (
  <RevertDelivery
    environmentId={EnvironmentId.make("local")}
    projectId={ProjectId.make("proj-1")}
    correlationId="delivery"
    repo="org/app"
    baseBranch="main"
    mergeSha={"a".repeat(40)}
    persisted={operation as never}
  />
);

it("shows a reloaded rollback that skipped its build check as merged with the check skipped by its owner", async () => {
  roles.members = [{ projectId: "proj-1", actorId: "owner-1", displayName: "Olive Owner" }];
  try {
    await using screen = await render(
      reloaded(
        persisted({
          status: "verified_restored",
          revertPrNumber: 42,
          revertPrUrl: "https://github.com/org/app/pull/42",
          revertCommitSha: "d".repeat(40),
          postRevertTreeSha: "c".repeat(40),
          exactTreeMatch: true,
          checkSkip: { actorId: "owner-1", atMs: 1_700_000_000_000, reason: "Runner offline" },
        }),
      ),
    );
    await expect
      .element(screen.getByText("Revert merged with the build check skipped by Olive Owner"))
      .toBeVisible();
    await expect
      .element(screen.getByText(/Published without build check by Olive Owner/))
      .toBeVisible();
    await expect.element(screen.getByText("The restored tree matches the original.")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Revert verified");
    expect(screen.container.textContent).not.toContain("Review revert");
  } finally {
    roles.members = [];
  }
});

it("names an owner without a display name by role, as the board does", async () => {
  roles.members = [
    { projectId: "proj-1", actorId: "owner-1", displayName: null, roles: ["owner"] },
  ];
  try {
    await using screen = await render(
      reloaded(
        persisted({
          status: "verified_restored",
          revertPrNumber: 42,
          revertPrUrl: "https://github.com/org/app/pull/42",
          postRevertTreeSha: "c".repeat(40),
          exactTreeMatch: true,
          checkSkip: { actorId: "owner-1", atMs: 1_700_000_000_000, reason: "Runner offline" },
        }),
      ),
    );
    await expect
      .element(screen.getByText("Revert merged with the build check skipped by Project owner"))
      .toBeVisible();
  } finally {
    roles.members = [];
  }
});

it("keeps a rollback stopped by a conflict after a reload and says how to finish it outside Factory", async () => {
  await using screen = await render(
    reloaded(
      persisted({
        status: "conflict_parked",
        errorMessage: "Revert conflicts in index.html",
      }),
    ),
  );
  await expect.element(screen.getByText("Revert stopped by a conflict")).toBeVisible();
  await expect.element(screen.getByText("Revert conflicts in index.html")).toBeVisible();
  await expect
    .element(screen.getByText(/revert it by hand in a separate pull request/))
    .toBeVisible();
  expect(screen.container.textContent).not.toContain("Review revert");
  expect(screen.container.textContent).not.toContain("Review retry");
});

it("shows why a rollback could not be prepared and offers it again when no pull request exists", async () => {
  const unprepared =
    "Factory could not prepare this rollback, so nothing was pushed and no pull request was opened. Git reported: git fetch origin failed. Fix the cause, then try the rollback again.";
  revert.mockReset();
  revert.mockResolvedValueOnce(
    AsyncResult.failure(
      Cause.fail(new FactoryExecutionError({ reason: "execution_failed", message: unprepared })),
    ),
  );
  await using live = await render(
    <RevertDelivery
      environmentId={EnvironmentId.make("local")}
      projectId={ProjectId.make("proj-1")}
      correlationId="delivery"
      repo="org/app"
      baseBranch="main"
      mergeSha={"a".repeat(40)}
    />,
  );
  await userEvent.click(live.getByRole("button", { name: "Review revert" }));
  await userEvent.fill(live.getByRole("textbox", { name: "Reason" }), "Checkout issue");
  await userEvent.click(live.getByRole("button", { name: "Confirm revert" }));
  await expect.element(live.getByRole("alert")).toHaveTextContent(unprepared);
  await expect.element(live.getByRole("button", { name: "Review retry" })).toBeVisible();
});

it.each([
  ["no pull request", null, true],
  ["a pull request", 42, false],
] as const)(
  "offers a failed rollback with %s again only when the server allows a new attempt",
  async (_, prNumber, retry) => {
    const reason =
      "Factory could not prepare this rollback, so nothing was pushed and no pull request was opened. Git reported: git fetch origin failed. Fix the cause, then try the rollback again.";
    await using screen = await render(
      reloaded(
        persisted({
          status: "failed",
          errorMessage: reason,
          revertPrNumber: prNumber,
          revertPrUrl: prNumber ? `https://github.com/org/app/pull/${prNumber}` : null,
        }),
      ),
    );
    await expect.element(screen.getByText(reason)).toBeVisible();
    if (retry) {
      await expect.element(screen.getByRole("button", { name: "Review retry" })).toBeVisible();
      expect(screen.container.textContent).not.toContain("ask the repository owner to reconcile");
    } else {
      expect(screen.container.textContent).not.toContain("Review retry");
      expect(screen.container.textContent).not.toContain("Review revert");
    }
  },
);

it.each(["owner", "operator"] as const)(
  "lets only an owner release a rollback held on a PR request GitHub never answered (%s)",
  async (role) => {
    roles.current = [role];
    revert.mockReset();
    revert.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("unused"))));
    try {
      await using screen = await render(
        reloaded(
          persisted({
            status: "checking",
            revertCommitSha: "d".repeat(40),
            errorMessage: `Revert PR creation is unconfirmed. Check the revert branch before continuing. ${REVERT_HELD_UNOPENED}factory/revert-123, and GitHub does not show it yet.`,
          }),
        ),
      );
      if (role === "operator") {
        await expect
          .element(screen.getByText(/A project owner can release this rollback/))
          .toBeVisible();
        expect(screen.container.textContent).not.toContain("Release held rollback");
        return;
      }
      await userEvent.click(screen.getByRole("button", { name: "Release held rollback…" }));
      await expect
        .element(screen.getByText(/no pull request from factory\/revert-123/))
        .toBeVisible();
      await userEvent.fill(screen.getByRole("textbox", { name: "Reason" }), "Never opened");
      await userEvent.click(screen.getByRole("button", { name: "Release and rebuild" }));
      expect(revert).toHaveBeenCalledTimes(1);
      expect(revert.mock.calls[0]?.[2]).toMatchObject({
        reason: "Never opened",
        releaseUnopenedPr: { revertBranch: "factory/revert-123" },
      });
    } finally {
      roles.current = [];
    }
  },
);
