import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  type DryRunReport,
  type FactoryAuthoringRunDryRunInput,
  type FactoryAuthoringSaveDraftInput,
  type FactoryAuthoringValidateDefinitionInput,
  type WorkflowDraftRecord,
  type WorkflowValidationResult,
  createIntakeWorkflow,
  WorkflowDefId,
  WorkflowDefinitionV1,
  WorkflowDraftId,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { sha256 } from "@noble/hashes/sha2";
import * as Hex from "effect/encoding/Hex";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
const field = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max));
const unsafeText = /[\p{Cc}\u202a-\u202e\u2066-\u2069\u200b\ufeff]/u;
function readable(value: string) {
  return !!value.trim() && !unsafeText.test(value.replace(/[\r\n\t]/g, ""));
}
function repositoryPath(path: string) {
  return (
    path === path.trim() &&
    !unsafeText.test(path) &&
    !/[\\:?#]/.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== "..")
  );
}
const proposal = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/)),
  name: field(100),
  rationale: field(2000),
  evidence: Schema.optionalKey(Schema.Array(field(300)).check(Schema.isMaxLength(6))),
  steps: Schema.Array(
    Schema.Struct({
      role: Schema.Literals(["refiner", "builder", "reviewer"]),
      label: field(120),
      prompt: field(4000),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
});
const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(proposal).check(Schema.isMinLength(1), Schema.isMaxLength(5))),
  { onExcessProperty: "error" },
);
const validate = Schema.decodeUnknownSync(WorkflowDefinitionV1);

// JSON.parse keeps only the last value for a repeated key. Scan the already validated
// JSON so quoted examples in prompts and escaped spellings of a key are unambiguous.
function checkUniqueFields(json: string) {
  const objects: Set<string>[] = [];
  for (const [token, quoted, colon] of json.matchAll(/[{}]|("(?:[^"\\]|\\.)*")(\s*:)?/g)) {
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (quoted && colon) {
      const key: string = JSON.parse(quoted);
      const fields = objects.at(-1)!;
      if (fields.has(key)) throw new Error("Duplicate workflow field");
      fields.add(key);
    }
  }
}

export function parseSetupProposals(
  projectId: ProjectId,
  text: string,
  findings = { label: "Owner decision", question: "Accept these findings?" },
) {
  const marker = /^[ \t]*```factory-workflows[ \t]*\r?$/m;
  const opening = marker.exec(text);
  if (!opening) return [];
  const body = text.slice(opening.index + opening[0].length);
  if (body.length > 100_010 || marker.test(body) || !/\n[ \t]*```\s*$/.test(body))
    throw new Error("Invalid proposal block");
  const json = body.slice(0, body.lastIndexOf("```")).trim();
  if (json.length > 100_000) throw new Error("Proposal too large");
  const ids = new Set<string>();
  const proposals = decode(json);
  checkUniqueFields(json);
  return proposals.map(({ id, name, rationale, steps, evidence = [] }) => {
    const builders = steps.filter((s) => s.role === "builder").length;
    if (
      ids.has(id) ||
      builders > 1 ||
      !readable(name) ||
      !readable(rationale) ||
      evidence.some((path) => !repositoryPath(path)) ||
      steps.some((step) => !readable(step.label) || !readable(step.prompt))
    )
      throw new Error("Invalid workflow");
    ids.add(id);
    const starter = createIntakeWorkflow(projectId);
    const gate = starter.nodes.find((n) => n.kind === "approval_gate")!;
    const nodes = [
      ...steps.map(({ role, label, prompt }, i) => ({
        kind: "step" as const,
        nodeId: WorkflowNodeId.make(role === "builder" ? "build" : role + "-" + (i + 1)),
        role,
        label: label.trim(),
        ...(role === "builder" ? { templateId: "builder" as const } : {}),
        extensions: {
          prompt:
            role === "builder"
              ? prompt.trim()
              : "Analyze only. Do not edit files, commit or publish.\n" + prompt.trim(),
        },
      })),
      builders
        ? gate
        : {
            ...gate,
            label: findings.label,
            approvalGate: {
              ...gate.approvalGate,
              gateId: "findings",
              promptTitle: findings.question,
            },
          },
    ];
    const definition = validate({
      ...starter,
      pinnedTemplates: builders ? starter.pinnedTemplates : {},
      workflowId: WorkflowDefId.make(id),
      name: name.trim(),
      entryNodeId: nodes[0]!.nodeId,
      nodes,
      edges: nodes.slice(1).map((node, i) => ({
        edgeId: "route-" + (i + 1),
        fromNodeId: nodes[i]!.nodeId,
        toNodeId: node.nodeId,
      })),
      layout: Object.fromEntries(nodes.map((node, i) => [node.nodeId, { x: 60 + i * 336, y: 64 }])),
    });
    return { definition, rationale: rationale.trim(), evidence: [...new Set(evidence)] };
  });
}

// A stable draft ID lets a lost save response retry the same creation. The
// server rejects a different editor, revision, or graph at this ID.
export function intakeStarterDraftId(projectId: ProjectId) {
  return WorkflowDraftId.make(`library-${createIntakeWorkflow(projectId).workflowId}`);
}

export const prepareIntakeStarter = Effect.fn("prepareIntakeStarter")(function* <E>(options: {
  projectId: ProjectId;
  actorId: string;
  savedDraft?: WorkflowDraftRecord | null;
  change?: { baseVersion: number; pin: ReviewPin | null };
  digest: (definition: WorkflowDefinitionV1) => Sha256Hex;
  validate: (
    input: FactoryAuthoringValidateDefinitionInput,
  ) => Effect.Effect<WorkflowValidationResult, E>;
  save: (input: FactoryAuthoringSaveDraftInput) => Effect.Effect<WorkflowDraftRecord, E>;
  dryRun: (
    input: FactoryAuthoringRunDryRunInput,
    draft: WorkflowDraftRecord,
  ) => Effect.Effect<DryRunReport, E>;
}) {
  const { projectId, actorId, digest } = options;
  const baseVersion = options.change?.baseVersion ?? 0;
  const definition = reviewStarter(projectId, baseVersion + 1, options.change?.pin ?? null);
  const { workflowId } = definition;
  const expectedCanonicalSha256 = digest(definition);
  const draftId = options.change
    ? WorkflowDraftId.make(
        "second-review-" +
          Hex.encode(sha256(new TextEncoder().encode(expectedCanonicalSha256 + ":" + actorId))),
      )
    : intakeStarterDraftId(projectId);
  const validation = yield* options.validate({ projectId, definition, baseVersion });
  if (!validation.valid) return { status: "invalid", issues: validation.issues } as const;
  const draft =
    options.savedDraft ??
    (yield* options.save({
      projectId,
      draftId,
      definition,
      expectedBaseVersion: baseVersion,
      expectedDraftRevision: 0,
    }));
  if (
    (!options.savedDraft && (draft.updatedBy !== actorId || draft.draftRevision !== 1)) ||
    draft.projectId !== projectId ||
    draft.workflowId !== workflowId ||
    draft.draftId !== draftId ||
    draft.baseVersion !== baseVersion ||
    digest(draft.definition) !== expectedCanonicalSha256
  )
    return { status: "conflict" } as const;
  const expectedDraftRevision = draft.draftRevision;
  const report = yield* options.dryRun(
    { projectId, workflowId, draftId, expectedDraftRevision },
    draft,
  );
  if (
    report.workflowId !== workflowId ||
    report.draftOrVersion.kind !== "draft" ||
    report.draftOrVersion.draftId !== draftId ||
    report.draftOrVersion.draftRevision !== expectedDraftRevision ||
    report.canonicalSha256 !== expectedCanonicalSha256 ||
    report.status !== "passed" ||
    !report.sandboxIsolationVerified
  )
    return { status: "unverified" } as const;
  return {
    status: "review",
    draft,
    publish: {
      projectId,
      draftId,
      expectedBaseVersion: baseVersion,
      expectedDraftRevision,
      expectedCanonicalSha256,
      reviewedDryRunId: report.dryRunId,
    },
  } as const;
});

export const REVIEW_NODE_ID = WorkflowNodeId.make("factory-second-review");
export const REVIEW_EDIT_WARNING = "Turn off the second review before customizing this workflow.";

export interface ReviewPin {
  readonly legacy?: true;
  readonly model: string;
  readonly effort: string;
}

export function reviewStarter(
  projectId: ProjectId,
  version: number,
  pin: ReviewPin | null,
): WorkflowDefinitionV1 {
  const starter = { ...createIntakeWorkflow(projectId), version };
  if (!pin) return starter;
  const build = starter.nodes[0]!;
  const gate = starter.nodes[1]!;
  const opinion = REVIEW_NODE_ID;
  return {
    ...starter,
    nodes: [
      build,
      {
        kind: "step",
        nodeId: opinion,
        role: "reviewer",
        label: pin.legacy ? "Second review" : "Second review after ticket check",
        extensions: {
          ...(pin.legacy ? {} : { afterTicketCheck: true }),
          providerFamily: "claude",
          model: pin.model,
          options: [{ id: "effort", value: pin.effort }],
        },
      },
      gate,
    ],
    edges: [
      { edgeId: "build-opinion", fromNodeId: build.nodeId, toNodeId: opinion },
      { edgeId: "opinion-review", fromNodeId: opinion, toNodeId: gate.nodeId },
    ],
    layout: { ...starter.layout, [opinion]: { x: 360, y: 80 }, [gate.nodeId]: { x: 640, y: 80 } },
  };
}

// Undefined means customized. Only the complete canonical graph opts into an advisory turn.
export function starterReview(
  definition: WorkflowDefinitionV1,
  digest: (definition: WorkflowDefinitionV1) => string,
): ReviewPin | null | undefined {
  let pin: ReviewPin | null = null;
  if (definition.nodes.length === 3) {
    const ext = definition.nodes[1]?.extensions;
    const model = ext?.model;
    const option = Array.isArray(ext?.options) ? ext.options[0] : undefined;
    const effort = option && typeof option === "object" && "value" in option ? option.value : null;
    if (
      typeof model !== "string" ||
      !/^claude-[a-z0-9-]+$/.test(model) ||
      typeof effort !== "string" ||
      !/^(low|medium|high|xhigh|max)$/.test(effort)
    )
      return undefined;
    pin = {
      model,
      effort,
      ...(ext?.afterTicketCheck === undefined ? { legacy: true as const } : {}),
    };
  }
  return digest(reviewStarter(definition.projectId, definition.version, pin)) === digest(definition)
    ? pin
    : undefined;
}
