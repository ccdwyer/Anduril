import { access, perServer } from "./inboxAccess";
import { inboxQuery } from "./inboxLists";
import { needsUpdate, personalWait } from "@t3tools/shared/factoryInboxCount";
import {
  createEnvironmentCommand,
  createEnvironmentRpcCommand,
  createRuntimeCommand,
  runEnvironmentRpcCommand as rpc,
} from "@t3tools/client-runtime/state/runtime";
import { executeConnectedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { FACTORY_DECISION_WS_METHODS as decisions } from "@t3tools/contracts/factoryDecisionsRpc";
import {
  FACTORY_EVIDENCE_WS_METHODS as evidence,
  type VerificationArtifact,
} from "@t3tools/contracts/factoryEvidence";
import { FACTORY_EXECUTION_WS_METHODS as execution } from "@t3tools/contracts/factoryExecution";
import { FACTORY_INTAKE_WS_METHODS as intake } from "@t3tools/contracts/factoryIntake";
import { FACTORY_PREVIEW_WS_METHODS as preview } from "@t3tools/contracts/factoryPreview";
import { FACTORY_ROLES_WS_METHODS as roles } from "@t3tools/contracts/factoryRoles";
import { inboxRows, bySince, type Row } from "@t3tools/shared/factoryInbox";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import * as Atom from "effect/reactivity/Atom";
import * as Crypto from "expo-crypto";
import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentProjects } from "../../state/projects";
import { environmentPresentations } from "../../state/presentation";
import { displayableProof, inboxAccess, type Review } from "./inboxModel";

export const decisionReceipt = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "factory:receipt",
  tag: decisions.getDecision,
});
export const decide = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "factory:decide",
  tag: decisions.decide,
});

export const inboxAtom = Atom.make((get) => {
  const servers = [...get(environmentPresentations.presentationsAtom)].flatMap(
    ([environmentId, server]) => {
      const answer = get(perServer(environmentId));
      const principal = get(access(environmentId));
      return answer === "hidden"
        ? []
        : [
            {
              environmentId,
              label: server.entry.target.label,
              actor: typeof principal === "string" ? null : principal.actorId,
              answer,
            },
          ];
    },
  );
  const rows = servers
    .flatMap(({ environmentId, label, answer }) =>
      typeof answer === "string"
        ? []
        : answer.rows.map((row) => ({
            ...row,
            actor: answer.actor,
            environmentId,
            label,
            projectName:
              get(environmentProjects.projectAtom({ environmentId, projectId: row.item.projectId }))
                ?.title ?? row.item.projectId,
          })),
    )
    .sort(bySince);
  return { servers, rows };
});

export const readReview = createRuntimeCommand(connectionAtomRuntime, {
  label: "factory:review",
  execute: Effect.fn("Factory.readReview")(function* ({
    environmentId,
    item,
  }: {
    environmentId: EnvironmentId;
    item: Row["item"];
  }) {
    const { projectId } = item;
    const { principal } = yield* rpc(environmentId, roles.whoami, {});
    if (!inboxAccess(principal)) return null;
    const page = yield* rpc(environmentId, intake.listWorkItems, inboxQuery(principal));
    const row = inboxRows(page).find(
      (r) =>
        r.item.workItemId === item.workItemId &&
        r.item.projectId === projectId &&
        r.item.requestId === item.requestId,
    );
    const requestId = row?.operation?.requestId;
    const runId = row?.operation?.runId;
    if (!row || !requestId || !runId || !personalWait(row.needsYou, principal, projectId))
      return null;
    const { correlation } = yield* rpc(environmentId, execution.getCorrelation, { requestId });
    if (
      !correlation ||
      correlation.projectId !== projectId ||
      correlation.requestId !== requestId ||
      correlation.interpretedRunId !== runId
    )
      return null;
    const data = yield* Effect.all(
      {
        access: rpc(environmentId, roles.listProjectMembers, {
          projectId,
          readinessFor: principal.actorId,
        }),
        candidate: rpc(environmentId, execution.getCandidateManifest, {
          correlationId: correlation.correlationId,
        }),
        decisions: rpc(environmentId, decisions.listForRequest, { requestId }),
        report: rpc(environmentId, evidence.getRunReport, { requestId, runId }).pipe(
          Effect.orElseSucceed(() => null),
        ),
        artifacts: rpc(environmentId, evidence.listArtifacts, { requestId, runId }),
        previews: rpc(environmentId, preview.listByRequest, { requestId }),
      },
      { concurrency: 3 },
    );
    return {
      ...data,
      principal,
      row,
      correlation,
      incompleteDecisions: needsUpdate(data.decisions),
      decisions: data.decisions.decisions,
    } satisfies Review;
  }, Effect.timeout("25 seconds")),
});

export const proofImage = createEnvironmentCommand(connectionAtomRuntime, {
  label: "factory:proof",
  execute: Effect.fn("Factory.readProof")(function* (artifact: VerificationArtifact) {
    const { artifactId, mimeType, binding } = artifact;
    if (
      !displayableProof(mimeType) ||
      artifactId === "." ||
      artifactId === ".." ||
      !artifact.valid ||
      artifact.invalidatedAtMs !== null
    )
      return null;
    const params = { artifactId };
    const bytes = yield* executeConnectedEnvironmentHttpRequest({
      group: "factoryMedia",
      method: "GET",
      url: (urls) => urls.proof({ params }),
      timeoutMs: 15000,
      requestInit: { redirect: "error", cache: "no-store" },
      request: ({ client, headers }) =>
        client
          .proof({ params, headers, responseMode: "response-only" })
          .pipe(
            Effect.flatMap((response) =>
              response.status === 200 &&
              response.headers["content-type"]?.split(";")[0] === mimeType
                ? response.arrayBuffer
                : Effect.succeed(null),
            ),
          ),
    });
    if (!bytes) return null;
    const digest = yield* Effect.promise(() =>
      Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, new Uint8Array(bytes)),
    );
    if (Hex.encode(new Uint8Array(digest)) !== binding.contentSha256.toLowerCase()) return null;
    return "data:" + mimeType + ";base64," + Base64.encode(new Uint8Array(bytes));
  }),
});
