import {
  createEnvironmentCommand,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createRuntimeCommand,
  runEnvironmentRpcCommand as rpc,
} from "@t3tools/client-runtime/state/runtime";
import { executeConnectedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import {
  AuthOrchestrationReadScope,
  type EnvironmentId,
  FACTORY_ROLES_WS_METHODS as roles,
  FACTORY_INTAKE_WS_METHODS as intake,
  FACTORY_DECISION_WS_METHODS as decisions,
  FACTORY_EVIDENCE_WS_METHODS as evidence,
  FACTORY_EXECUTION_WS_METHODS as execution,
  FACTORY_PREVIEW_WS_METHODS as preview,
  PositiveInt,
  type ProjectPrincipal,
  type VerificationArtifact,
} from "@t3tools/contracts";
import { inboxRows, PAGE, bySince, type Row } from "@t3tools/shared/factoryInbox";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { Base64, Hex } from "effect/encoding";
import { Atom, AsyncResult } from "effect/reactivity";
import * as Crypto from "expo-crypto";
import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentProjects } from "../../state/projects";
import { environmentPresentations } from "../../state/presentation";
import { environmentSession, sessionHasScope } from "../../state/session";
import {
  displayableProof,
  inboxAccess,
  listStatus,
  personalWait,
  serverState,
  type Review,
} from "./inboxModel";

export const identity = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "factory:identity",
  tag: roles.whoami,
  refreshIntervalMs: 30000,
});
const list = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "factory:inbox",
  tag: intake.listWorkItems,
  refreshIntervalMs: 10000,
  idleTtlMs: 0,
});
const query = (principal: ProjectPrincipal) => ({
  inboxActorId: principal.actorId,
  includeOperations: true,
  limit: PositiveInt.make(PAGE + 1),
});
export const decisionReceipt = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "factory:receipt",
  tag: decisions.getDecision,
});
export const decide = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "factory:decide",
  tag: decisions.decide,
});

const access = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const server = get(environmentPresentations.presentationAtom(environmentId));
    if (!server?.entry.enabled) return "hidden";
    const session = get(environmentSession.sessionStateAtom(environmentId));
    if (AsyncResult.isSuccess(session) && !sessionHasScope(session, AuthOrchestrationReadScope))
      return "hidden";
    if (server.connection.phase !== "connected") return serverState(false, null);
    const who = get(identity({ environmentId, input: {} }));
    if (!AsyncResult.isSuccess(who))
      return serverState(true, AsyncResult.isFailure(who) ? Cause.squash(who.cause) : null);
    const { principal } = who.value;
    if (!inboxAccess(principal)) return "hidden";
    return principal;
  }),
);

// Home only needs the identity check. The 201-item query lives with the inbox screens.
export const inboxAccessAtom = Atom.make(
  (get) =>
    new Map(
      [...get(environmentPresentations.presentationsAtom).keys()].map(
        (id) => [id, get(access(id))] as const,
      ),
    ),
);

const perServer = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const principal = get(access(environmentId));
    if (typeof principal === "string") return principal;
    const target = list({ environmentId, input: query(principal) });
    const result = get(target);
    if (!AsyncResult.isSuccess(result)) return listStatus(result);
    if (!result.value.operations || result.value.operations.some((op) => op.needsYou === undefined))
      return "unknown";
    const rows = inboxRows(result.value).filter((r) =>
      personalWait(r.needsYou, principal, r.item.projectId),
    );
    return { target, rows, actor: principal.actorId, more: result.value.workItems.length > PAGE };
  }),
);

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
    const page = yield* rpc(environmentId, intake.listWorkItems, query(principal));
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
