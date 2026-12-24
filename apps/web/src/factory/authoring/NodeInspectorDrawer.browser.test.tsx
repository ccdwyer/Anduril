import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  TrustedActionId,
  WorkflowNodeId,
  type WorkflowGraphNode,
} from "@t3tools/contracts/factoryAuthoring";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { useState } from "react";
import { describe, it, expect, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { NodeInspectorDrawer } from "./NodeInspectorDrawer";

vi.mock(import("../../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const catalog = Atom.make([
    {
      enabled: true,
      driver: "codex",
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      models: [
        { slug: "gpt-5-codex", name: "Codex (available)" },
        { slug: "gemini-3-pro", name: "Gemini" },
      ],
    },
    {
      enabled: true,
      driver: "cursor",
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      models: [{ slug: "gpt-5-other", name: "Other account" }],
    },
    {
      enabled: true,
      driver: "codex",
      installed: true,
      status: "error",
      auth: { status: "unknown" },
      models: [{ slug: "gpt-5-error", name: "Failed check" }],
    },
    { driver: "codex", enabled: false, models: [{ slug: "gpt-5-disabled", name: "Disabled" }] },
  ]);
  return {
    ...(await original()),
    providersIgnoringCheckedAtAtom: ((environmentId: EnvironmentId) => {
      if (environmentId !== "project-server") throw new Error("unexpected environment");
      return catalog;
    }) as never,
  };
});
const start = WorkflowNodeId.make("start");
const next = WorkflowNodeId.make("review");
const fallback = WorkflowNodeId.make("stop");

function Harness({ initial }: { initial: WorkflowGraphNode }) {
  const [node, setNode] = useState(initial);
  const [pins, setPins] = useState<Record<string, number>>({});
  return (
    <>
      <NodeInspectorDrawer
        environmentId={EnvironmentId.make("project-server")}
        node={node}
        allNodeIds={[start, next, fallback]}
        isEntryNode
        canRemoveApprovalGate={false}
        pinnedTemplates={pins}
        templates={[
          {
            projectId: ProjectId.make("demo"),
            templateId: "builder",
            version: 3,
            body: "Build {{task}}",
            contentSha256: Sha256Hex.make("f".repeat(64)),
            authorId: SteeringAuthorId.make("author"),
            createdAtMs: 1,
          },
        ]}
        onUpdateNode={(_, update) => setNode(update)}
        onPinTemplate={(id, version) => setPins((prev) => ({ ...prev, [id]: version }))}
        onSetStepTemplate={(_, id, version) => {
          setPins((prev) => ({ ...prev, [id]: version }));
          setNode((prev) => (prev.kind === "step" ? { ...prev, templateId: id } : prev));
        }}
        outgoingEdges={[
          { edgeId: "success", condition: "success", fromNodeId: start, toNodeId: next },
        ]}
      />
      <output data-testid="value">{JSON.stringify({ node, pins })}</output>
    </>
  );
}

describe("Factory workflow step inspector", () => {
  it("edits the saved provider, model, prompt and exact template pin without dropping extensions", async () => {
    await using screen = await render(
      <Harness
        initial={{ nodeId: start, kind: "step", label: "Build", extensions: { source: "admin" } }}
      />,
    );
    const field = (id: string) => screen.getByTestId("inspector-step-" + id);
    await userEvent.fill(field("role-input"), "builder");
    await userEvent.selectOptions(field("provider"), "codex");
    const catalog = screen.getByTestId("inspector-environment-models");
    expect(catalog.element().textContent).toContain("Codex (available)");
    expect(catalog.element().textContent).not.toContain("Gemini");
    expect(catalog.element().textContent).not.toContain("Disabled");
    expect(catalog.element().textContent).not.toContain("Other account");
    expect(catalog.element().textContent).not.toContain("Failed check");
    await userEvent.selectOptions(catalog, "gpt-5-codex");
    await expect.element(field("model")).toHaveValue("gpt-5-codex");
    await userEvent.fill(field("prompt"), "Add the checkout banner");
    await userEvent.selectOptions(field("template-select"), "builder");
    await expect.element(field("version")).toHaveValue("1");
    await userEvent.selectOptions(field("version"), "3");
    await userEvent.click(screen.getByText("Preview pinned prompt"));
    await expect.element(screen.getByText("Build {{task}}")).toBeVisible();
    const saved = () => JSON.parse(screen.getByTestId("value").element().textContent!);
    expect(saved()).toMatchObject({
      node: {
        role: "builder",
        templateId: "builder",
        extensions: {
          source: "admin",
          providerFamily: "codex",
          model: "gpt-5-codex",
          prompt: "Add the checkout banner",
        },
      },
      pins: { builder: 3 },
    });
    await userEvent.selectOptions(field("provider"), "gemini");
    expect(saved().node.extensions.model).toBeUndefined();
    await userEvent.selectOptions(field("template-select"), "");
    expect(saved().node.templateId).toBeUndefined();
    expect(saved().pins.builder).toBe(3);
  });

  it("keeps the last valid budget during edits and accepts an explicit zero", async () => {
    await using screen = await render(
      <Harness initial={{ nodeId: start, kind: "step", label: "Build" }} />,
    );
    const budget = () => JSON.parse(screen.getByTestId("value").element().textContent!).node.budget;
    const field = (id: string) => screen.getByTestId("inspector-budget-" + id);
    await userEvent.click(field("enable"));
    await userEvent.fill(field("cost"), "0.015");
    await userEvent.clear(field("cost"));
    expect(budget().maxCostUsd).toBe(0.015);
    await userEvent.fill(field("turns"), "2.7");
    await expect.element(field("turns")).toHaveAttribute("aria-invalid", "true");
    expect(budget().maxTurns).toBe(8);
    await userEvent.fill(field("cost"), "0");
    await userEvent.fill(field("duration"), "250");
    expect(budget()).toEqual({ maxCostUsd: 0, maxDurationMs: 250, maxTurns: 8 });
    await userEvent.click(field("clear"));
    expect(budget()).toBeUndefined();
  });

  it("only edits the independent task budget on a detached workflow", async () => {
    await using screen = await render(
      <Harness
        initial={{
          nodeId: start,
          kind: "send_task",
          label: "Delegate",
          taskTarget: { workflowName: "follow-up", version: 1 },
          cancellationPolicy: "independent",
          taskBudget: {},
        }}
      />,
    );
    expect(
      screen
        .getByTestId("node-inspector-drawer")
        .element()
        .querySelector('[data-testid="inspector-budget-section"]'),
    ).toBeNull();
    await userEvent.fill(screen.getByTestId("inspector-budget-cost"), "0.02");
    const saved = JSON.parse(screen.getByTestId("value").element().textContent!).node;
    expect(saved.taskBudget).toEqual({ maxCostUsd: 0.02 });
    expect(saved.budget).toBeUndefined();
  });

  it("repairs invalid extensions without changing unrelated settings and explains verifier inputs", async () => {
    await using screen = await render(
      <Harness
        initial={{
          nodeId: start,
          kind: "step",
          label: "Verify",
          extensions: { model: false, source: "import" },
        }}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Clear invalid settings" }));
    expect(JSON.parse(screen.getByTestId("value").element().textContent!).node.extensions).toEqual({
      source: "import",
    });
    await userEvent.selectOptions(screen.getByTestId("inspector-step-template-select"), "verifier");
    expect(screen.getByTestId("inspector-kind-step").element().textContent).toContain(
      "input.acceptedCriteria or input.frozenCriteria",
    );
  });

  it("shows the full locked reference without exposing agent controls or extension values", async () => {
    const digest = Sha256Hex.make("a".repeat(64));
    await using screen = await render(
      <Harness
        initial={{
          nodeId: start,
          kind: "trusted_action",
          label: "Sign",
          extensions: { prompt: "private fixture" },
          trustedAction: {
            actionId: TrustedActionId.make("action.sign"),
            version: 2,
            contentSha256: digest,
            displayLabel: "Sign artifact",
            editable: false,
          },
        }}
      />,
    );
    const drawer = screen.getByTestId("node-inspector-drawer").element();
    expect(drawer.textContent).toContain(digest);
    expect(drawer.textContent).not.toContain("private fixture");
    expect(drawer.querySelector("input, textarea, select")).toBeNull();
  });

  it("sets branch expressions and an explicit fallback independently of route conditions", async () => {
    await using screen = await render(
      <Harness
        initial={{ nodeId: start, kind: "branch", label: "Route", conditionExpr: "true" }}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Status" }));
    await expect
      .element(screen.getByTestId("inspector-branch-condition-input"))
      .toHaveValue("input.status");
    await userEvent.selectOptions(screen.getByTestId("inspector-branch-default"), fallback);
    expect(screen.getByTestId("branch-fallback").element().textContent).toContain("stop");
    expect(JSON.parse(screen.getByTestId("value").element().textContent!).node).toMatchObject({
      conditionExpr: "input.status",
      defaultEdgeTarget: "stop",
    });
  });
});
