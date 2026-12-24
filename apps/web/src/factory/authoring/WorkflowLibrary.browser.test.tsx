import "../../index.css";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { type WorkflowDefinitionV1, WorkflowDefId } from "@t3tools/contracts/factoryAuthoring";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { formatDefinitionExport, workflowDefinitionDigest } from "./GraphSerializer";
import { WorkflowLibrary } from "./WorkflowLibrary";
import {
  copyWorkflow,
  downloadWorkflow,
  readWorkflowFile,
  workflowTemplate,
} from "./workflowFiles";
import { encodeYamlWorkflow } from "./workflowYaml";
import { WorkflowHistory } from "./WorkflowHistory";

const projectId = ProjectId.make("active-project");
const source = workflowTemplate(projectId, "build");
const revision = (version: number) => ({ ...source, version, name: "Revision " + version });
const retryRead = vi.fn();
const initial = { source, projectId, knownIds: new Set([source.workflowId]), onCancel: vi.fn() };

vi.mock(import("../../state/query"), () => ({
  useEnvironmentQuery: ((input: { version: number; active: number }) => ({
    data: {
      record: {
        definition: revision(input.version),
        isActive: input.version === input.active,
        publishedBy: "owner",
        canonicalSha256: workflowDefinitionDigest(revision(input.version)),
        publishedAtMs: 1234,
      },
    },
    error: null,
    refresh: retryRead,
  })) as never,
}));

describe("Workflow library", () => {
  it("reviews a chat brief without requiring a code diff or opening a release gate", () => {
    const graph = workflowTemplate(projectId, "review");
    expect(graph.nodes[0]).toMatchObject({
      role: "reviewer",
      extensions: { prompt: expect.stringContaining("Do not change files") },
    });
    expect(graph.nodes[0]).not.toHaveProperty("templateId");
    expect(graph.nodes[1]).toMatchObject({
      approvalGate: { gateId: "findings", requiredRole: "owner" },
    });
  });
  it("round trips template graphs including owner approvals through JSON and YAML", async () => {
    for (const kind of ["build", "plan", "review"] as const) {
      const graph = {
        ...workflowTemplate(projectId, kind),
        extensions: {
          "custom: name": {
            enabled: true,
            nested: ["yes", "2026-12-11", null, 1.25, "0123", "line one\nline two\n"],
          },
        },
      };
      for (const format of ["json", "yaml"] as const) {
        const file = new File(
          [format === "yaml" ? encodeYamlWorkflow(graph) : formatDefinitionExport(graph, format)],
          "workflow." + format,
        );
        expect(await readWorkflowFile(file)).toEqual(graph);
      }
    }
    await expect(
      readWorkflowFile(new File([JSON.stringify({ ...source, unknownField: 1 })], "unknown.json")),
    ).rejects.toThrow();
  });
  it("rejects ambiguous, oversized or unsafe metadata before validating the draft", async () => {
    const json = JSON.stringify(source);
    for (const content of [
      json.replace("{", '{"workflowId":"hidden",'),
      json.replace("{", '{"extensions":{"a":1,"\\u0061":2},'),
      json.replace("{", '{"extensions":{"__proto__":{"foo":1}},'),
      json.replace("{", '{"extensions":{"n":1e400},'),
      json.replace("{", '{"extensions":{"n":9007199254740993},'),
      json.replace("{", '{"extensions":{"list":' + "[".repeat(130) + "]".repeat(130) + "},"),
      json + " ".repeat(1024 * 1024),
    ]) {
      await expect(readWorkflowFile(new File([content], "unsafe.json"))).rejects.toThrow();
    }
    await expect(
      readWorkflowFile(
        new File(
          [encodeYamlWorkflow(source) + "extensions: {a: &shared [1], b: *shared}\n"],
          "aliases.yaml",
        ),
      ),
    ).rejects.toThrow("complexity");
    await expect(
      readWorkflowFile(
        new File(
          [encodeYamlWorkflow(source) + "extensions: {nested: &loop [*loop]}\n"],
          "recursive.yml",
        ),
      ),
    ).rejects.toThrow();
    await expect(
      readWorkflowFile(
        new File(
          [json.slice(0, -1), ',"description":"', new Uint8Array([255]), '"}'],
          "broken.json",
        ),
      ),
    ).rejects.toThrow("encoding");
  });
  it("requires explicit intake selection again after an ID change", async () => {
    const create = vi.fn(async () => null);
    await using screen = await render(
      <WorkflowLibrary {...initial} knownIds={new Set()} mode="new" onCreate={create} />,
    );
    await expect.element(screen.getByTestId("workflow-new-submit")).toBeDisabled();
    await userEvent.click(screen.getByRole("checkbox"));
    await expect.element(screen.getByTestId("workflow-new-submit")).toBeEnabled();
    await userEvent.fill(screen.getByTestId("workflow-new-id"), "other");
    await userEvent.fill(screen.getByTestId("workflow-new-id"), source.workflowId);
    await expect.element(screen.getByTestId("workflow-new-submit")).toBeDisabled();
  });
  it("prevents overwriting an existing workflow and retains the form after validation fails", async () => {
    const create = vi.fn(async () => "Invalid routing");
    await using screen = await render(
      <WorkflowLibrary {...initial} mode="new" onCreate={create} />,
    );
    await expect
      .element(screen.getByTestId("workflow-new-id"))
      .toHaveValue(source.workflowId + "-copy");
    await userEvent.fill(screen.getByTestId("workflow-new-id"), source.workflowId);
    await expect.element(screen.getByTestId("workflow-new-submit")).toBeDisabled();
    await userEvent.click(screen.getByTestId("workflow-template-plan"));
    await userEvent.click(screen.getByTestId("workflow-new-submit"));
    await expect.element(screen.getByRole("alert")).toHaveTextContent("Invalid routing");
    await expect.element(screen.getByTestId("workflow-new-id")).toHaveValue("plan-and-build");
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ projectId, version: 1, workflowId: "plan-and-build" }),
    );
  });
  it("identifies a duplicate node ID and accepts the corrected file under the same name", async () => {
    const create = vi.fn(async () => null);
    await using screen = await render(
      <WorkflowLibrary {...initial} mode="import" onCreate={create} />,
    );
    const upload = screen.getByTestId("workflow-import-file");
    const invalid = { ...source, nodes: [...source.nodes, source.nodes[0]] };
    await userEvent.upload(upload, new File([JSON.stringify(invalid)], "workflow.json"));
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(
        `Duplicate node ID "${source.nodes[0]!.nodeId}". Give each node a unique ID and try again.`,
      );
    expect(screen.container.querySelector('[data-testid="workflow-new-submit"]')).toBeNull();
    await userEvent.upload(upload, new File([JSON.stringify(source)], "workflow.json"));
    await userEvent.click(screen.getByTestId("workflow-new-submit"));
    expect(create).toHaveBeenCalledExactlyOnceWith({
      ...source,
      workflowId: source.workflowId + "-copy",
    });
  });
  it("rejects malformed files and requires confirmation before copying from another project", async () => {
    const create = vi.fn(async (_definition: WorkflowDefinitionV1) => null);
    await using screen = await render(
      <WorkflowLibrary {...initial} mode="import" onCreate={create} />,
    );
    const upload = screen.getByTestId("workflow-import-file");
    await userEvent.upload(upload, new File(["{}"], "bad.json"));
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(
        "Choose a valid Factory v1 JSON or YAML workflow. Unknown fields belong in extensions.",
      );
    await userEvent.upload(
      upload,
      new File([JSON.stringify({ ...source, projectId: "outside", version: 42 })], "foreign.json"),
    );
    await expect.element(screen.getByTestId("workflow-new-submit")).toBeDisabled();
    await userEvent.click(screen.getByText("Inspect source definition"));
    await expect.element(screen.getByText(/"entryNodeId"/)).toBeVisible();
    await userEvent.click(screen.getByText("Inspect source definition"));
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByTestId("workflow-new-submit"));
    expect(create).toHaveBeenCalledWith({ ...source, workflowId: source.workflowId + "-copy" });
  });
  it("duplicates without mutating the original identity, graph or version", async () => {
    const create = vi.fn(async (_definition: WorkflowDefinitionV1) => null);
    await using screen = await render(
      <WorkflowLibrary {...initial} mode="duplicate" onCreate={create} />,
    );
    await userEvent.click(screen.getByTestId("workflow-new-submit"));
    expect(create).toHaveBeenCalledWith(
      copyWorkflow(source, projectId, source.workflowId + "-copy", source.name + " copy"),
    );
    expect(create.mock.calls[0]?.[0].nodes).not.toBe(source.nodes);
    expect(source.workflowId).toBe("factory.intake.triage");
  });
  it("suggests an unused ID within the length limit and blocks the source even with an incomplete list", async () => {
    const workflowId = WorkflowDefId.make("a".repeat(128));
    const knownIds = new Set([WorkflowDefId.make("a".repeat(123) + "-copy")]);
    await using screen = await render(
      <WorkflowLibrary
        {...initial}
        source={{ ...source, workflowId }}
        knownIds={knownIds}
        mode="duplicate"
        onCreate={vi.fn()}
      />,
    );
    await expect
      .element(screen.getByTestId("workflow-new-id"))
      .toHaveValue("a".repeat(121) + "-copy-2");
    await userEvent.fill(screen.getByTestId("workflow-new-id"), workflowId);
    await expect.element(screen.getByTestId("workflow-new-submit")).toBeDisabled();
  });
  it("downloads the displayed graph with a safe file name", () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      expect(this.download).toBe("test-workflow.json");
      expect(this.href.startsWith("blob:")).toBe(true);
    });
    try {
      downloadWorkflow(WorkflowDefId.make("test/workflow"), "json", JSON.stringify(source));
      expect(click).toHaveBeenCalledOnce();
    } finally {
      click.mockRestore();
    }
  });
  it("compares immutable versions and keeps a failed rollback visible", async () => {
    const rollback = vi.fn(async () => "Permission denied");
    const refresh = vi.fn();
    const dirty = vi.fn();
    const history = (
      activeVersion: number,
      canonicalSha256 = workflowDefinitionDigest(revision(activeVersion)),
      wrongVersion = false,
      activeAtRead = activeVersion,
    ) => (
      <WorkflowHistory
        getDefinition={({ input }) =>
          ({
            version: wrongVersion ? 42 : input.version,
            active: activeAtRead,
          }) as never
        }
        environmentId={EnvironmentId.make("env")}
        projectId={projectId}
        summary={{
          workflowId: source.workflowId,
          projectId,
          activeVersion,
          latestVersion: activeVersion,
          name: null,
          canonicalSha256,
          updatedAtMs: 1234,
        }}
        draft={null}
        versions={activeVersion === 2 ? [1, 2] : [1, 2, 3]}
        onRefresh={refresh}
        onReasonChange={dirty}
        onRollback={rollback}
        onClose={vi.fn()}
      />
    );
    await using screen = await render(history(2, Sha256Hex.make("0".repeat(64))));
    expect(screen.getByTestId("workflow-history-rollback").query()).toBeNull();
    expect(screen.getByRole("alert").element().textContent).toContain("Reload");
    await screen.rerender(history(2, undefined, true));
    expect(screen.getByRole("alert").query()?.textContent).toContain("Reload");
    expect(screen.getByTestId("workflow-history-rollback").query()).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retryRead).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenCalledOnce();
    for (const movedTo of [1, 3]) {
      await screen.rerender(history(2, undefined, false, movedTo));
      expect(screen.getByTestId("workflow-history-rollback").query()).toBeNull();
      expect(screen.getByRole("alert").query()?.textContent).toContain("Reload");
    }
    await screen.rerender(history(2));
    const diff = screen.getByTestId("workflow-version-diff");
    await expect.element(diff).toBeVisible();
    expect(diff.element().textContent).toMatch(/Revision 1.*Revision 2/s);
    await expect.element(screen.getByTestId("workflow-history-rollback")).toBeDisabled();
    await userEvent.fill(screen.getByLabelText("Reason for rollback"), "Restore previous review");
    await userEvent.click(screen.getByTestId("workflow-history-rollback"));
    expect(rollback).toHaveBeenCalledWith(
      1,
      "Restore previous review",
      2,
      workflowDefinitionDigest(revision(1)),
    );
    await expect.element(screen.getByRole("alert")).toHaveTextContent("Permission denied");
    await screen.rerender(history(3));
    await expect.element(screen.getByText(/Compare with active v3/)).toBeVisible();
    expect(screen.container.querySelector('[data-testid="workflow-history-rollback"]')).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Compare with active v3" }));
    expect(dirty).toHaveBeenLastCalledWith(false);
    expect(rollback).toHaveBeenCalledOnce();
    await expect.element(screen.getByText(/v1 published by owner/)).toBeVisible();
    await expect.element(screen.getByText(/v3 published by owner/)).toBeVisible();
    await expect.element(screen.getByLabelText("Compare with")).toHaveValue("3");
    await expect.element(screen.getByLabelText("Reason for rollback")).toHaveValue("");
    await expect.element(screen.getByTestId("workflow-history-rollback")).toBeDisabled();
    await userEvent.fill(screen.getByLabelText("Reason for rollback"), "Reviewed v3");
    await userEvent.click(screen.getByTestId("workflow-history-rollback"));
    expect(rollback).toHaveBeenLastCalledWith(
      1,
      "Reviewed v3",
      3,
      workflowDefinitionDigest(revision(1)),
    );
  });
});

it("rejects an oversized export before creating a download or reporting success", () => {
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  try {
    expect(() =>
      downloadWorkflow(WorkflowDefId.make("too-large"), "yaml", "é".repeat(524289)),
    ).toThrow("size");
    expect(click).not.toHaveBeenCalled();
  } finally {
    click.mockRestore();
  }
});
