import {
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { FactoryIntentRevision } from "@t3tools/contracts/factory";
import type { DecisionRetrievalResult, ScopedDecisionItem } from "@t3tools/contracts/factoryMemory";
import { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  DecisionMemoryPanel,
  DecisionMemoryPanelConnected,
  canManageProjectMemory,
} from "./DecisionMemoryPanel";
import {
  deleteMemoryDecision,
  factoryMemoryEnvironment,
  setMemoryDecisionProtection,
  setProjectMemoryRetrievalEnabled,
} from "./memoryRpc";

vi.mock("../../hooks/useSettings", () => ({ useClientSettings: () => "locale" }));

const queryState = vi.hoisted(() => ({
  data: null as DecisionRetrievalResult | null,
  error: null as string | null,
  refresh: vi.fn(),
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: queryState.data,
    failure: null,
    error: queryState.error,
    refresh: queryState.refresh,
  })) as never,
}));

const PROJECT_ALPHA = ProjectId.make("project-alpha");

const makeDecision = (
  overrides: Partial<Omit<ScopedDecisionItem, "decisionId" | "rationale">> & {
    readonly decisionId: string;
    readonly rationale: string;
  },
): ScopedDecisionItem => ({
  decisionId: SteeringDecisionId.make(overrides.decisionId),
  projectId: PROJECT_ALPHA,
  ownerId: overrides.ownerId ?? SteeringAuthorId.make("owner-alpha"),
  rationale: TrimmedNonEmptyString.make(overrides.rationale),
  alternativesConsidered: overrides.alternativesConsidered ?? ["Alternative option"],
  scopeKeys: overrides.scopeKeys ?? ["architecture"],
  sourceThreadId: overrides.sourceThreadId ?? ThreadId.make("thread-001"),
  intentRevision: overrides.intentRevision ?? FactoryIntentRevision.make(3),
  protectionLevel: overrides.protectionLevel ?? "project_standard",
  state: overrides.state ?? "current",
  supersededBy: overrides.supersededBy ?? null,
  conflictGroupKey: overrides.conflictGroupKey ?? null,
  decidedAtMs: overrides.decidedAtMs ?? NonNegativeInt.make(1_000),
});

describe("DecisionMemoryPanel (F-1 / F-2)", () => {
  it("renders decisions with rationale, alternatives, owner, source thread link, protection badges, supersession trail, and dual-card conflict warning", async () => {
    const conflictA = makeDecision({
      decisionId: "dec-conflict-a",
      rationale: "Keep 5-minute preview cache TTL for freshness",
      alternativesConsidered: ["No cache", "15-minute TTL"],
      scopeKeys: ["preview", "cache"],
      conflictGroupKey: TrimmedNonEmptyString.make("preview-ttl"),
      protectionLevel: "project_standard",
      sourceThreadId: ThreadId.make("thread-alpha-1"),
    });
    const conflictB = makeDecision({
      decisionId: "dec-conflict-b",
      rationale: "Extend preview cache TTL to 60 minutes to cut build cost",
      alternativesConsidered: ["Warm pool"],
      scopeKeys: ["preview", "cost"],
      conflictGroupKey: TrimmedNonEmptyString.make("preview-ttl"),
      protectionLevel: "project_restricted",
      ownerId: SteeringAuthorId.make("operator-alpha"),
      sourceThreadId: ThreadId.make("thread-alpha-2"),
    });
    const supersededEntry = makeDecision({
      decisionId: "dec-legacy-1",
      rationale: "Retired polling lock",
      state: "superseded",
      supersededBy: SteeringDecisionId.make("dec-conflict-a"),
    });

    const result: DecisionRetrievalResult = {
      projectId: PROJECT_ALPHA,
      currentDecisions: [conflictA, conflictB],
      conflicts: [
        {
          conflictGroupKey: TrimmedNonEmptyString.make("preview-ttl"),
          scopeSummary: "cache, cost, preview",
          competingDecisions: [conflictA, conflictB],
        },
      ],
      retrievalEnabled: true,
    };

    const onOpenThread = vi.fn();
    const onSetProtection = vi.fn().mockResolvedValue(undefined);

    await using screen = await render(
      <DecisionMemoryPanel
        projectId={PROJECT_ALPHA}
        result={result}
        supersededTrail={[supersededEntry]}
        canManageMemory={true}
        onOpenThread={onOpenThread}
        onSetProtection={onSetProtection}
      />,
    );

    await expect.element(screen.getByTestId("decision-memory-panel")).toBeVisible();
    await expect.element(screen.getByTestId("memory-conflict-warning")).toBeVisible();
    await expect.element(screen.getByTestId("memory-conflict-card-dec-conflict-a")).toBeVisible();
    await expect.element(screen.getByTestId("memory-conflict-card-dec-conflict-b")).toBeVisible();
    await expect.element(screen.getByTestId("memory-conflict-scope-preview-ttl")).toBeVisible();

    expect(
      screen.getByTestId("memory-protection-badge-dec-conflict-a").element().textContent,
    ).toContain("Standard");
    expect(
      screen.getByTestId("memory-protection-badge-dec-conflict-b").element().textContent,
    ).toContain("Restricted");
    expect(
      screen.getByTestId("memory-alternatives-dec-conflict-a").element().textContent,
    ).toContain("15-minute TTL");
    await expect.element(screen.getByTestId("memory-supersession-trail")).toBeVisible();
    await expect.element(screen.getByTestId("memory-trail-item-dec-legacy-1")).toBeVisible();

    const filter = screen.getByRole("searchbox");
    await userEvent.fill(filter, " PREVIEW-TTL ");
    await expect.element(screen.getByTestId("memory-conflict-pair-preview-ttl")).toBeVisible();
    await expect.element(screen.getByTestId("memory-decision-card-dec-conflict-a")).toBeVisible();
    await expect.element(screen.getByTestId("memory-decision-card-dec-conflict-b")).toBeVisible();
    await userEvent.fill(filter, "THREAD-alpha-2");
    expect(screen.getByTestId("memory-decision-card-dec-conflict-a").query()).toBeNull();
    await expect.element(screen.getByTestId("memory-conflict-card-dec-conflict-a")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Clear" }));
    await userEvent.click(screen.getByTestId("memory-thread-link-dec-conflict-a"));
    expect(onOpenThread).toHaveBeenCalledWith(ThreadId.make("thread-alpha-1"));

    await userEvent.click(screen.getByTestId("memory-protection-toggle-dec-conflict-a"));
    expect(onSetProtection).toHaveBeenCalledWith(
      SteeringDecisionId.make("dec-conflict-a"),
      "project_restricted",
    );
  });

  it("withholds mixed-project conflicts and restricted data after loss of access", async () => {
    const local = makeDecision({ decisionId: "local", rationale: "Public" });
    const secret = makeDecision({
      decisionId: "private",
      rationale: "Hidden",
      protectionLevel: "project_restricted",
    });
    const result = {
      projectId: PROJECT_ALPHA,
      retrievalEnabled: true,
      currentDecisions: [local],
      conflicts: [
        {
          conflictGroupKey: TrimmedNonEmptyString.make("group"),
          scopeSummary: "Hidden",
          competingDecisions: [local, { ...secret, projectId: ProjectId.make("other") }],
        },
      ],
    };
    await using screen = await render(
      <DecisionMemoryPanel projectId={PROJECT_ALPHA} result={result} canManageMemory />,
    );
    await expect.element(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByTestId("decision-memory-panel").element().textContent).not.toContain(
      "Hidden",
    );
    await screen.rerender(
      <DecisionMemoryPanel
        projectId={PROJECT_ALPHA}
        result={{ ...result, conflicts: [], currentDecisions: [secret] }}
      />,
    );
    expect(screen.getByTestId("decision-memory-panel").element().textContent).not.toContain(
      "Hidden",
    );
  });

  it("supports per-project retrieval toggle and renders disabled and empty states cleanly", async () => {
    const onToggle = vi.fn().mockResolvedValue(undefined);

    await using enabledEmpty = await render(
      <DecisionMemoryPanel
        projectId={PROJECT_ALPHA}
        result={{
          projectId: PROJECT_ALPHA,
          currentDecisions: [],
          conflicts: [],
          retrievalEnabled: true,
        }}
        canManageMemory={true}
        onToggleRetrievalEnabled={onToggle}
      />,
    );

    await expect.element(enabledEmpty.getByTestId("memory-empty-state")).toBeVisible();
    await userEvent.click(enabledEmpty.getByTestId("memory-retrieval-toggle"));
    expect(onToggle).toHaveBeenCalledWith(false);

    await using disabledScreen = await render(
      <DecisionMemoryPanel
        projectId={PROJECT_ALPHA}
        result={{
          projectId: PROJECT_ALPHA,
          currentDecisions: [],
          conflicts: [],
          retrievalEnabled: false,
        }}
        canManageMemory={true}
        onToggleRetrievalEnabled={onToggle}
      />,
    );

    await expect
      .element(disabledScreen.getByTestId("memory-retrieval-disabled-state"))
      .toBeVisible();
    await userEvent.click(disabledScreen.getByTestId("memory-retrieval-toggle"));
    expect(onToggle).toHaveBeenCalledWith(true);
  });

  it("gates memory management roles and renders connected Wave 2 wrapper cleanly", async () => {
    queryState.data = null;
    queryState.error = null;
    expect(canManageProjectMemory(["pm"])).toBe(false);
    expect(canManageProjectMemory(["developer"])).toBe(false);
    expect(canManageProjectMemory(["gate_approver"])).toBe(false);
    expect(canManageProjectMemory(["workflow_admin"])).toBe(true);
    expect(canManageProjectMemory(["operator"])).toBe(true);
    expect(canManageProjectMemory(["owner"])).toBe(true);

    await using connected = await render(
      <DecisionMemoryPanelConnected
        environmentId={EnvironmentId.make("env:f-test")}
        projectId={PROJECT_ALPHA}
        actorRoles={["owner"]}
      />,
    );

    await expect.element(connected.getByTestId("decision-memory-panel")).toBeVisible();
    await expect.element(connected.getByTestId("memory-loading")).toBeVisible();
    expect(connected.getByTestId("memory-retrieval-toggle").query()).toBeNull();
    queryState.data = {
      projectId: PROJECT_ALPHA,
      retrievalEnabled: true,
      conflicts: [],
      currentDecisions: [makeDecision({ decisionId: "old", rationale: "Former member data" })],
    };
    await connected.rerender(
      <DecisionMemoryPanelConnected
        environmentId={EnvironmentId.make("env:f-test")}
        projectId={PROJECT_ALPHA}
        actorRoles={[]}
      />,
    );
    expect(connected.getByTestId("decision-memory-panel").element().textContent).not.toContain(
      "Former member data",
    );
    await expect.element(connected.getByRole("alert")).toBeVisible();
    queryState.data = null;
    expect(typeof factoryMemoryEnvironment.retrieveDecisions).toBe("function");
    expect(typeof setProjectMemoryRetrievalEnabled).toBe("function");
    expect(typeof deleteMemoryDecision).toBe("function");
    expect(typeof setMemoryDecisionProtection).toBe("function");
  });

  it("renders decisionsQuery.error instead of falling back to an empty enabled state (S4-21)", async () => {
    queryState.data = null;
    queryState.error = "Unauthorized to read project decision memory";

    await using connected = await render(
      <DecisionMemoryPanelConnected
        environmentId={EnvironmentId.make("env:f-test")}
        projectId={PROJECT_ALPHA}
        actorRoles={["owner"]}
      />,
    );

    await expect.element(connected.getByTestId("memory-query-error")).toBeVisible();
    expect(connected.getByTestId("memory-query-error").element().textContent).toContain(
      "Unauthorized to read project decision memory",
    );
    expect(connected.getByTestId("memory-empty-state").query()).toBeNull();
    expect(connected.getByTestId("memory-retrieval-status-badge").query()).toBeNull();
    queryState.error = null;
  });

  it("requires confirmation and a typed reason before purging a decision and surfaces action errors (S4-21)", async () => {
    const decision = makeDecision({
      decisionId: "dec-purge-target",
      rationale: "Decision requiring explicit purge confirmation",
    });
    const onDeleteDecision = vi
      .fn()
      .mockRejectedValueOnce(new Error("Purge denied by policy"))
      .mockResolvedValueOnce(undefined);

    await using screen = await render(
      <DecisionMemoryPanel
        projectId={PROJECT_ALPHA}
        result={{
          projectId: PROJECT_ALPHA,
          currentDecisions: [decision],
          conflicts: [],
          retrievalEnabled: true,
        }}
        canManageMemory={true}
        onDeleteDecision={onDeleteDecision}
      />,
    );

    // First click opens confirmation instead of purging immediately.
    await userEvent.click(screen.getByTestId("memory-delete-button-dec-purge-target"));
    expect(onDeleteDecision).not.toHaveBeenCalled();
    await expect
      .element(screen.getByTestId("memory-delete-confirm-panel-dec-purge-target"))
      .toBeVisible();
    await expect
      .element(screen.getByTestId("memory-delete-confirm-button-dec-purge-target"))
      .toBeDisabled();

    // Typing a reason enables confirmation; failed purge renders explicit error alert.
    await userEvent.fill(
      screen.getByTestId("memory-delete-reason-input-dec-purge-target"),
      "Superseded legal policy removal",
    );
    await expect
      .element(screen.getByTestId("memory-delete-confirm-button-dec-purge-target"))
      .toBeEnabled();
    await userEvent.click(screen.getByTestId("memory-delete-confirm-button-dec-purge-target"));

    expect(onDeleteDecision).toHaveBeenCalledTimes(1);
    expect(onDeleteDecision).toHaveBeenCalledWith(
      SteeringDecisionId.make("dec-purge-target"),
      "Superseded legal policy removal",
    );
    await expect.element(screen.getByTestId("memory-action-error")).toBeVisible();
    expect(screen.getByTestId("memory-action-error").element().textContent).toContain(
      "Purge denied by policy",
    );

    // Retry succeeds and dismisses confirmation panel.
    await userEvent.click(screen.getByTestId("memory-delete-confirm-button-dec-purge-target"));
    expect(onDeleteDecision).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("memory-delete-confirm-panel-dec-purge-target").query()).toBeNull();
  });
});
