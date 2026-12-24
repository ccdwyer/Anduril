import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryIntakeError,
  type FactoryIntakeGetWorkItemInput,
  type FactoryIntakeGetWorkItemResult,
  type FactoryIntakeListCursorsInput,
  type FactoryIntakeListCursorsResult,
  type FactoryIntakeListWorkItemsInput,
  type FactoryIntakeListWorkItemsResult,
  type FactoryIntakeSubmitManualPushInput,
  type FactoryIntakeSubmitManualPushResult,
  type FactoryIntakeTriggerPollNowInput,
  type FactoryIntakeTriggerPollNowResult,
  type FactoryIntakeRestartWorkItemInput,
  type FactoryIntakeRestartWorkItemResult,
  type FactoryIntakeSetWorkItemKindInput,
  type FactoryIntakeSetWorkItemKindResult,
} from "@t3tools/contracts/factoryIntake";
import {
  FactoryWorkflowCompError,
  type FactoryWorkflowsCancelNodeInput,
  type FactoryWorkflowsCancelNodeResult,
  type FactoryWorkflowsGetCompositionTreeInput,
  type FactoryWorkflowsGetCompositionTreeResult,
  type FactoryWorkflowsListPilotWorkflowsInput,
  type FactoryWorkflowsListPilotWorkflowsResult,
} from "@t3tools/contracts/factoryWorkflows";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";

export type C2RpcSession = Pick<AuthenticatedSession, "scopes" | "subject">;

/** Single gateway for all C2 WS RPC methods, routed from `apps/server/src/ws.ts`. */
export class C2RpcGateway extends Context.Service<
  C2RpcGateway,
  {
    readonly listWorkItems: (
      input: FactoryIntakeListWorkItemsInput,
      session: C2RpcSession,
    ) => Effect.Effect<FactoryIntakeListWorkItemsResult, FactoryIntakeError>;
    readonly getWorkItem: (
      input: FactoryIntakeGetWorkItemInput,
      session: C2RpcSession,
    ) => Effect.Effect<FactoryIntakeGetWorkItemResult, FactoryIntakeError>;
    readonly submitManualPush: (
      input: FactoryIntakeSubmitManualPushInput,
      session: C2RpcSession,
    ) => Effect.Effect<FactoryIntakeSubmitManualPushResult, FactoryIntakeError>;
    readonly listCursors: (
      input: FactoryIntakeListCursorsInput,
      session: C2RpcSession,
    ) => Effect.Effect<FactoryIntakeListCursorsResult, FactoryIntakeError>;
    readonly triggerPollNow: (
      input: FactoryIntakeTriggerPollNowInput,
      session: C2RpcSession,
    ) => Effect.Effect<FactoryIntakeTriggerPollNowResult, FactoryIntakeError>;
    readonly restartWorkItem: (
      input: FactoryIntakeRestartWorkItemInput,
      session: C2RpcSession,
    ) => Effect.Effect<FactoryIntakeRestartWorkItemResult, FactoryIntakeError>;
    readonly setWorkItemKind: (
      input: FactoryIntakeSetWorkItemKindInput,
      session: C2RpcSession,
    ) => Effect.Effect<FactoryIntakeSetWorkItemKindResult, FactoryIntakeError>;

    readonly getCompositionTree: (
      input: FactoryWorkflowsGetCompositionTreeInput,
      session: C2RpcSession,
    ) => Effect.Effect<FactoryWorkflowsGetCompositionTreeResult, FactoryWorkflowCompError>;
    readonly cancelNode: (
      input: FactoryWorkflowsCancelNodeInput,
      session: C2RpcSession,
    ) => Effect.Effect<FactoryWorkflowsCancelNodeResult, FactoryWorkflowCompError>;
    readonly listPilotWorkflows: (
      input: FactoryWorkflowsListPilotWorkflowsInput,
      session: C2RpcSession,
    ) => Effect.Effect<FactoryWorkflowsListPilotWorkflowsResult, FactoryWorkflowCompError>;
  }
>()("t3/factory/intake/IntakeGateways/C2RpcGateway") {}

export type C2WebhookHttpResult =
  | {
      readonly _tag: "Json";
      readonly status: number;
      readonly body: unknown;
    }
  | {
      readonly _tag: "Error";
      readonly status: number;
      readonly code: string;
      readonly message: string;
    };

/**
 * Raw webhook delivery forwarded from `POST /api/factory/intake/webhooks/:pluginName/:projectId`.
 * Raw body bytes (`Uint8Array`) and raw headers are passed verbatim before any JSON parsing or DB
 * writes so signature verification runs strictly on the original payload bytes (`C2-6`).
 */
export interface C2WebhookHttpInput {
  readonly pluginName: string;
  readonly projectId: ProjectId;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly rawBody: Uint8Array;
  readonly receivedAtMs: number;
}

/** Single HTTP gateway for C2 signed intake webhooks mounted in `apps/server/src/http.ts`. */
export class C2WebhookGateway extends Context.Service<
  C2WebhookGateway,
  {
    readonly handleWebhook: (input: C2WebhookHttpInput) => Effect.Effect<C2WebhookHttpResult>;
  }
>()("t3/factory/intake/IntakeGateways/C2WebhookGateway") {}

const unimplementedIntake = (method: string) =>
  Effect.fail(
    new FactoryIntakeError({
      reason: "unimplemented",
      message: `${method} is not wired yet (C2 Wave 0 stub).`,
    }),
  );

const unimplementedWorkflowComp = (method: string) =>
  Effect.fail(
    new FactoryWorkflowCompError({
      reason: "unimplemented",
      message: `${method} is not wired yet (C2 Wave 0 stub).`,
    }),
  );

const SIGNATURE_HEADER_CANDIDATES = [
  "x-hub-signature-256",
  "bugsnag-integrity",
  "sentry-hook-signature",
  "x-factory-signature",
  "x-signature-256",
  "x-webhook-signature",
] as const;

const hasAnySignatureHeader = (headers: Readonly<Record<string, string | undefined>>): boolean => {
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value !== "string" || value.trim().length === 0) continue;
    const normalized = key.toLowerCase();
    if (
      SIGNATURE_HEADER_CANDIDATES.includes(
        normalized as (typeof SIGNATURE_HEADER_CANDIDATES)[number],
      ) ||
      normalized.includes("signature") ||
      normalized.includes("integrity")
    ) {
      return true;
    }
  }
  return false;
};

/** Wave 0 stub layer; replaced in C2 Wave 2 with live Builder 1 + Builder 3 RPC implementations. */
export const layerRpcStub = Layer.succeed(
  C2RpcGateway,
  C2RpcGateway.of({
    listWorkItems: Effect.fn("C2RpcGateway.listWorkItems")(() =>
      unimplementedIntake("factory.intake.listWorkItems"),
    ),
    getWorkItem: Effect.fn("C2RpcGateway.getWorkItem")(() =>
      unimplementedIntake("factory.intake.getWorkItem"),
    ),
    submitManualPush: Effect.fn("C2RpcGateway.submitManualPush")(() =>
      unimplementedIntake("factory.intake.submitManualPush"),
    ),
    listCursors: Effect.fn("C2RpcGateway.listCursors")(() =>
      unimplementedIntake("factory.intake.listCursors"),
    ),
    triggerPollNow: Effect.fn("C2RpcGateway.triggerPollNow")(() =>
      unimplementedIntake("factory.intake.triggerPollNow"),
    ),
    restartWorkItem: Effect.fn("C2RpcGateway.restartWorkItem")(() =>
      unimplementedIntake("factory.intake.restartWorkItem"),
    ),
    setWorkItemKind: Effect.fn("C2RpcGateway.setWorkItemKind")(() =>
      unimplementedIntake("factory.intake.setWorkItemKind"),
    ),
    getCompositionTree: Effect.fn("C2RpcGateway.getCompositionTree")(() =>
      unimplementedWorkflowComp("factory.workflows.getCompositionTree"),
    ),
    cancelNode: Effect.fn("C2RpcGateway.cancelNode")(() =>
      unimplementedWorkflowComp("factory.workflows.cancelNode"),
    ),
    listPilotWorkflows: Effect.fn("C2RpcGateway.listPilotWorkflows")(() =>
      unimplementedWorkflowComp("factory.workflows.listPilotWorkflows"),
    ),
  }),
);

/**
 * Wave 0 webhook stub layer; replaced in C2 Wave 2 with live signed webhook verification (`C2-6`).
 * Rejects unsigned requests with `401 invalid_signature` before any parsing or writes, and returns
 * `501 unimplemented` when a signature header is supplied against the Wave 0 stub.
 */
export const layerWebhookStub = Layer.succeed(
  C2WebhookGateway,
  C2WebhookGateway.of({
    handleWebhook: Effect.fn("C2WebhookGateway.handleWebhook")((input) =>
      Effect.sync(() => {
        if (!hasAnySignatureHeader(input.headers)) {
          return {
            _tag: "Error" as const,
            status: 401,
            code: "invalid_signature",
            message: "Missing required webhook signature header.",
          };
        }
        return {
          _tag: "Error" as const,
          status: 501,
          code: "unimplemented",
          message:
            "POST /api/factory/intake/webhooks/:pluginName/:projectId is not wired yet (C2 Wave 0 stub).",
        };
      }),
    ),
  }),
);
