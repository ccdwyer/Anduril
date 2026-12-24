import { REVIEW_NODE_ID, REVIEW_EDIT_WARNING } from "@t3tools/shared/factoryWorkflowProposals";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  TrustedActionId,
  type TrustedActionRef,
  type WorkflowDefinitionV1,
  WorkflowDraftId,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import type {
  FactoryFleetCheckAfterBuild,
  FactoryFleetRegisterCheckResult,
} from "@t3tools/contracts/factoryFleet";
import * as Effect from "effect/Effect";

import { type DRpcGateway, type DRpcSession } from "./AuthoringGateways.ts";
import { canonicalDefinitionSha256 } from "./registry/CanonicalSerializer.ts";

const isBuild = (node: WorkflowDefinitionV1["nodes"][number]) =>
  node.kind === "step" && (node.templateId === "builder" || node.role === "builder");

/**
 * The workflow with the check right after its build step, or the same pinned check moved to a
 * new registration. Null when there is no build step or nothing would change.
 */
export function withCheckAfterBuild(
  definition: WorkflowDefinitionV1,
  check: TrustedActionRef,
): WorkflowDefinitionV1 | null {
  const existing = definition.nodes.find(
    (node) => node.kind === "trusted_action" && node.trustedAction.actionId === check.actionId,
  );
  if (existing) {
    if (
      existing.kind === "trusted_action" &&
      existing.trustedAction.version === check.version &&
      existing.trustedAction.contentSha256 === check.contentSha256
    )
      return null;
    return {
      ...definition,
      nodes: definition.nodes.map((node) =>
        node === existing ? { ...existing, trustedAction: check } : node,
      ),
    };
  }
  const build = definition.nodes.find(isBuild);
  if (!build) return null;
  const taken = new Set(definition.nodes.map((node) => node.nodeId));
  let nodeId = WorkflowNodeId.make("check-" + check.actionId.replace(/[^A-Za-z0-9_-]/g, "-"));
  for (let n = 2; taken.has(nodeId); n++) nodeId = WorkflowNodeId.make(`check-${n}`);
  const edgeIds = new Set(definition.edges.map((edge) => edge.edgeId));
  let edgeId = "build-" + nodeId;
  while (edgeIds.has(edgeId)) edgeId += "-1";
  const at = definition.layout[build.nodeId];
  return {
    ...definition,
    nodes: [
      ...definition.nodes,
      { nodeId, kind: "trusted_action", label: check.displayLabel, trustedAction: check },
    ],
    // The build step's routes now leave from the check, so the check runs on every build.
    edges: [
      ...definition.edges.map((edge) =>
        edge.fromNodeId === build.nodeId ? { ...edge, fromNodeId: nodeId } : edge,
      ),
      { edgeId, fromNodeId: build.nodeId, toNodeId: nodeId },
    ],
    layout: { ...definition.layout, [nodeId]: { x: (at?.x ?? 80) + 140, y: (at?.y ?? 80) + 140 } },
  };
}

/**
 * Publishes each of the project's workflows with `check` after its build step, through the same
 * save, dry run and publish a person does in the Designer, under the caller's own session.
 */
export const runCheckAfterBuild = Effect.fn("CheckAfterBuild.run")(function* (
  authoring: DRpcGateway["Service"],
  session: DRpcSession,
  projectId: ProjectId,
  check: TrustedActionRef,
) {
  const { definitions } = yield* authoring.listDefinitions({ projectId }, session);
  const active = definitions.filter((summary) => summary.activeVersion !== null);
  if (!active.length)
    return {
      published: [],
      skipped:
        "This project has no published workflow yet. Publish the recommended workflow in the Designer, then add the check again to run it after every build.",
    } satisfies FactoryFleetCheckAfterBuild;
  const published: string[] = [];
  const skipped: string[] = [];
  for (const summary of active) {
    const { workflowId, latestVersion } = summary;
    const { record } = yield* authoring.getDefinition({ projectId, workflowId }, session);
    if (record.definition.nodes.some((n) => n.nodeId === REVIEW_NODE_ID)) {
      skipped.push(`${summary.name ?? workflowId}. ${REVIEW_EDIT_WARNING}`);
      continue;
    }
    const definition = withCheckAfterBuild(record.definition, check);
    if (!definition) {
      if (!record.definition.nodes.some(isBuild))
        skipped.push(`${summary.name ?? workflowId} has no build step.`);
      continue;
    }
    const { drafts } = yield* authoring.listDrafts({ projectId, workflowId }, session);
    // A published draft stays listed; only one saved on the current version is still open.
    if (drafts.some((draft) => draft.baseVersion === latestVersion)) {
      skipped.push(
        `${summary.name ?? workflowId} has a draft open in the Designer. Add the check step there.`,
      );
      continue;
    }
    const next = { ...definition, version: latestVersion + 1 };
    const { draft } = yield* authoring.saveDraft(
      {
        projectId,
        draftId: WorkflowDraftId.make("check-" + canonicalDefinitionSha256(next)),
        expectedBaseVersion: latestVersion,
        expectedDraftRevision: 0,
        definition: next,
      },
      session,
    );
    const { report } = yield* authoring.runDryRun(
      { projectId, workflowId, draftId: draft.draftId, expectedDraftRevision: draft.draftRevision },
      session,
    );
    const digest = canonicalDefinitionSha256(draft.definition);
    if (
      report.status !== "passed" ||
      !report.sandboxIsolationVerified ||
      report.canonicalSha256 !== digest
    ) {
      skipped.push(
        `${summary.name ?? workflowId} did not pass its dry run with the check. Its draft is open in the Designer.`,
      );
      continue;
    }
    const result = yield* authoring
      .publishDraft(
        {
          projectId,
          draftId: draft.draftId,
          expectedBaseVersion: latestVersion,
          expectedDraftRevision: draft.draftRevision,
          expectedCanonicalSha256: digest,
          reviewedDryRunId: report.dryRunId,
        },
        session,
      )
      .pipe(
        Effect.catchIf(
          (e) =>
            e.reason === "running_features" ||
            (e.reason === "authoring_forbidden" && e.runningFeatures !== undefined),
          () => Effect.succeed(null),
        ),
      );
    if (!result) {
      skipped.push(
        `${summary.name ?? workflowId} has features running. Its draft with the check is open in the Designer; publish it there.`,
      );
      continue;
    }
    published.push(`${summary.name ?? workflowId} version ${result.published.definition.version}`);
  }
  return {
    published,
    ...(skipped.length ? { skipped: skipped.join(" ") } : {}),
  } satisfies FactoryFleetCheckAfterBuild;
});

/** After a registration: never fails it, since the check is registered either way. */
export const addCheckAfterBuild = (
  authoring: DRpcGateway["Service"],
  session: DRpcSession,
  projectId: ProjectId,
  registered: FactoryFleetRegisterCheckResult,
) =>
  runCheckAfterBuild(authoring, session, projectId, {
    actionId: TrustedActionId.make(registered.actionId),
    version: registered.version,
    contentSha256: registered.contentSha256,
    displayLabel: registered.actionId,
    editable: false,
  }).pipe(
    Effect.map((afterBuild) => ({ ...registered, afterBuild })),
    Effect.catch((error) =>
      Effect.succeed({
        ...registered,
        afterBuild: {
          published: [],
          skipped: `The check is registered, but it was not added after the build step: ${error.message}`,
        },
      }),
    ),
  );
