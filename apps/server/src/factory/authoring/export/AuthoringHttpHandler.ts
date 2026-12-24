import type { FactoryAuthoringError } from "@t3tools/contracts/factoryAuthoring";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AuthoringAclPort } from "../acl/AuthoringAclPort.ts";
import { DHttpGateway, type DHttpExportResult } from "../AuthoringGateways.ts";
import { WorkflowDefinitionStorePort } from "../registry/WorkflowDefinitionStorePort.ts";
import { exportWorkflowCanonical } from "./exportCommand.ts";

const mapExportErrorToHttp = (error: FactoryAuthoringError): DHttpExportResult => {
  switch (error.reason) {
    case "authoring_forbidden":
    case "approval_gate_removal_forbidden":
      return {
        _tag: "Error",
        status: 403,
        code: "authoring_forbidden",
        message: error.message,
      };
    case "not_found":
      return {
        _tag: "Error",
        status: 404,
        code: "not_found",
        message: error.message,
      };
    case "invalid_input":
      return {
        _tag: "Error",
        status: 400,
        code: "invalid_export_request",
        message: error.message,
      };
    default:
      return {
        _tag: "Error",
        status: 500,
        code: error.reason,
        message: error.message,
      };
  }
};

/**
 * Live Milestone D HTTP gateway for
 * `GET /api/factory/authoring/workflows/:workflowId/versions/:version/export`.
 * Enforces server-side admin RBAC (`403 authoring_forbidden` for PM/developer/gate_approver
 * sessions) and serves canonical lossless JSON/YAML workflow definitions (`D-1`, `D-10`).
 */
const make = Effect.gen(function* () {
  const acl = yield* AuthoringAclPort;
  const definitionStore = yield* WorkflowDefinitionStorePort;

  const exportWorkflowVersion: DHttpGateway["Service"]["exportWorkflowVersion"] = Effect.fn(
    "AuthoringHttpHandler.exportWorkflowVersion",
  )(function* (input) {
    if (input.projectId === null) {
      return {
        _tag: "Error" as const,
        status: 400,
        code: "invalid_export_request",
        message: "Query parameter projectId is required for workflow export.",
      };
    }

    const projectId = input.projectId;
    return yield* Effect.gen(function* () {
      yield* acl.assertCanAuthor(input.session, projectId);
      const payload = yield* exportWorkflowCanonical({
        projectId,
        workflowId: input.workflowId,
        version: input.version,
        format: input.format,
      }).pipe(Effect.provideService(WorkflowDefinitionStorePort, definitionStore));

      return {
        _tag: "Ok" as const,
        contentType: payload.contentType,
        content: payload.content,
        filename: payload.filename,
        canonicalSha256: payload.canonicalSha256,
      };
    }).pipe(Effect.catch((error) => Effect.succeed(mapExportErrorToHttp(error))));
  });

  return DHttpGateway.of({
    exportWorkflowVersion,
  });
});

export const layer: Layer.Layer<
  DHttpGateway,
  never,
  AuthoringAclPort | WorkflowDefinitionStorePort
> = Layer.effect(DHttpGateway, make);
