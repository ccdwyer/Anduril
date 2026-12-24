import { type ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  createIntakeWorkflow,
  WorkflowDefId,
  type WorkflowDefinitionV1,
  WorkflowNodeId,
  type WorkflowExportFormat,
} from "@t3tools/contracts/factoryAuthoring";
import { mSource, msg } from "gt-react";
import type { MessageResolver } from "../../i18n/messages";
import { decodeJsonWorkflow, WorkflowFileError } from "./workflowFilesValidation";

const MAX_WORKFLOW_BYTES = 1024 * 1024;

export function workflowTemplate(
  projectId: ProjectId,
  kind: "build" | "review" | "plan",
  m: MessageResolver = mSource,
): WorkflowDefinitionV1 {
  const starter = createIntakeWorkflow(projectId);
  if (kind === "build") return starter;
  const nodeId = WorkflowNodeId.make(kind === "plan" ? "plan" : "inspect");
  const role = kind === "plan" ? "refiner" : "reviewer";
  const gate = starter.nodes.find((node) => node.kind === "approval_gate")!;
  const build = starter.nodes.find((node) => node.kind === "step")!;
  const nodes: WorkflowDefinitionV1["nodes"] = [
    {
      nodeId,
      role,
      ...(kind === "plan"
        ? { templateId: role }
        : {
            extensions: {
              prompt:
                "Inspect the request, accepted criteria and relevant repository code. Report risks, evidence and open questions. Do not change files, commit or publish.",
            },
          }),
      kind: "step" as const,
      label:
        kind === "plan" ? m(msg("Refine requirements")) : m(msg("Inspect the proposed change")),
    },
    ...(kind === "plan" ? [build] : []),
    {
      ...gate,
      approvalGate: {
        ...gate.approvalGate,
        ...(kind === "review" ? { gateId: "findings" } : {}),
        promptTitle:
          kind === "plan" ? m(msg("Approve this build?")) : m(msg("Accept these findings?")),
      },
      label: m(msg("Owner decision")),
    },
  ];
  return {
    ...starter,
    workflowId: WorkflowDefId.make(kind === "plan" ? "plan-and-build" : "review-only"),
    name: TrimmedNonEmptyString.make(
      kind === "plan" ? m(msg("Plan and build")) : m(msg("Review only")),
    ),
    entryNodeId: nodeId,
    pinnedTemplates: kind === "plan" ? { refiner: 1, builder: 1 } : {},
    nodes,
    edges: nodes.slice(1).map((node, index) => ({
      edgeId: TrimmedNonEmptyString.make(`route-${index + 1}`),
      fromNodeId: nodes[index]!.nodeId,
      toNodeId: node.nodeId,
    })),
    layout: Object.fromEntries(
      nodes.map((node, index) => [node.nodeId, { x: 80 + index * 320, y: 80 }]),
    ),
  };
}

export async function readWorkflowFile(file: File): Promise<WorkflowDefinitionV1> {
  if (file.size > MAX_WORKFLOW_BYTES) throw new WorkflowFileError({ reason: "size" });
  if (!/\.(json|ya?ml)$/i.test(file.name)) throw new WorkflowFileError({ reason: "format" });
  const bytes = await file.arrayBuffer();
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new WorkflowFileError({ reason: "encoding" });
  }
  if (/\.ya?ml$/i.test(file.name)) {
    const { decodeYamlWorkflow } = await import("./workflowYaml");
    return decodeYamlWorkflow(text);
  }
  return decodeJsonWorkflow(text);
}

export function copyWorkflow(
  source: WorkflowDefinitionV1,
  projectId: ProjectId,
  id: string,
  name: string,
): WorkflowDefinitionV1 {
  return {
    ...structuredClone(source),
    workflowId: WorkflowDefId.make(id.trim()),
    name: TrimmedNonEmptyString.make(name.trim()),
    projectId,
    version: 1,
  };
}

export function downloadWorkflow(
  workflowId: WorkflowDefId,
  format: WorkflowExportFormat,
  content: string,
) {
  const blob = new Blob([content], { type: `application/${format};charset=utf-8` });
  if (blob.size > MAX_WORKFLOW_BYTES) throw new WorkflowFileError({ reason: "size" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${
    workflowId
      .replace(/[^a-zA-Z0-9_.-]/g, "-")
      .replace(/^\.+/, "")
      .slice(0, 128) || "workflow"
  }.${format}`;
  try {
    anchor.click();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
