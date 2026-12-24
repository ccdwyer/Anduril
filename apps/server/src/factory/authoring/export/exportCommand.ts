import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAuthoringError,
  WorkflowDefId,
  type WorkflowExportFormat,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import * as Effect from "effect/Effect";
import {
  canonicalDefinitionSha256,
  parseCanonicalWorkflow,
} from "../registry/CanonicalSerializer.ts";

import {
  WorkflowDefinitionStorePort,
  type ExportCanonicalInput,
} from "../registry/WorkflowDefinitionStorePort.ts";

export interface WorkflowExportPayload {
  readonly workflowId: WorkflowDefId;
  readonly version: number;
  readonly format: WorkflowExportFormat;
  readonly content: string;
  readonly contentType: string;
  readonly filename: string;
  readonly canonicalSha256: Sha256Hex;
}

export const contentTypeForWorkflowFormat = (format: WorkflowExportFormat): string =>
  format === "yaml" ? "application/yaml; charset=utf-8" : "application/json; charset=utf-8";

export const filenameForWorkflowExport = (
  workflowId: WorkflowDefId,
  version: number,
  format: WorkflowExportFormat,
): string => {
  const safeId =
    workflowId
      .replace(/[^a-zA-Z0-9._-]/g, "_")
      .replace(/^\.+/, "")
      .slice(0, 128) || "workflow";
  return `${safeId}-v${version}.${format}`;
};

/**
 * Exports a published workflow version in canonical JSON or YAML format with deterministic
 * filename, MIME content type, and SHA-256 digest (`D-1`).
 */
export const exportWorkflowCanonical = Effect.fn("exportCommand.exportWorkflowCanonical")(
  function* (input: ExportCanonicalInput) {
    const store = yield* WorkflowDefinitionStorePort;
    const exported = yield* store.exportCanonical(input);
    if (Buffer.byteLength(exported.content, "utf8") > 1024 * 1024) {
      return yield* new FactoryAuthoringError({
        reason: "invalid_input",
        message:
          "Export exceeds the 1 MiB import limit. Try the other format or reduce embedded metadata.",
      });
    }
    const mismatch = new FactoryAuthoringError({
      reason: "store",
      message: "The exported definition does not match the requested publication.",
    });
    const definition = yield* parseCanonicalWorkflow(exported.content, input.format).pipe(
      Effect.mapError(() => mismatch),
    );
    if (
      exported.workflowId !== input.workflowId ||
      exported.version !== input.version ||
      exported.format !== input.format ||
      definition.projectId !== input.projectId ||
      definition.workflowId !== input.workflowId ||
      definition.version !== input.version ||
      canonicalDefinitionSha256(definition) !== exported.canonicalSha256
    ) {
      return yield* mismatch;
    }
    const payload: WorkflowExportPayload = {
      workflowId: exported.workflowId,
      version: exported.version,
      format: exported.format,
      content: exported.content,
      contentType: contentTypeForWorkflowFormat(exported.format),
      filename: filenameForWorkflowExport(exported.workflowId, exported.version, exported.format),
      canonicalSha256: exported.canonicalSha256,
    };
    return payload;
  },
);

/**
 * Parses CLI arguments for `factory workflow export`:
 * `--project <projectId> --workflow <workflowId> --version <positiveInt> [--format json|yaml]`
 */
export const parseExportCommandArgs = Effect.fn("exportCommand.parseExportCommandArgs")(function* (
  argv: ReadonlyArray<string>,
) {
  let projectRaw: string | undefined;
  let workflowRaw: string | undefined;
  let versionRaw: string | undefined;
  let formatRaw: string | undefined;

  for (let i = 0; i < argv.length; i += 2) {
    const arg = argv[i];
    const next = argv[i + 1]?.trim();
    if (!next || next.startsWith("-")) {
      return yield* new FactoryAuthoringError({
        reason: "invalid_input",
        message: "Each export flag requires a value.",
      });
    }
    if ((arg === "--project" || arg === "-p") && projectRaw === undefined) projectRaw = next;
    else if ((arg === "--workflow" || arg === "-w") && workflowRaw === undefined)
      workflowRaw = next;
    else if ((arg === "--version" || arg === "-v") && versionRaw === undefined) versionRaw = next;
    else if ((arg === "--format" || arg === "-f") && formatRaw === undefined) formatRaw = next;
    else {
      return yield* new FactoryAuthoringError({
        reason: "invalid_input",
        message: "Use --project, --workflow, --version and optional --format only once each.",
      });
    }
  }

  const projectTrimmed = projectRaw ?? "";
  const workflowTrimmed = workflowRaw ?? "";
  const versionTrimmed = versionRaw ?? "";
  const format = (formatRaw ?? "json").toLowerCase();

  if (projectTrimmed.length === 0) {
    return yield* new FactoryAuthoringError({
      reason: "invalid_input",
      message: "Missing required --project <projectId> option.",
    });
  }
  if (workflowTrimmed.length === 0) {
    return yield* new FactoryAuthoringError({
      reason: "invalid_input",
      message: "Missing required --workflow <workflowId> option.",
    });
  }
  if (!/^[1-9]\d*$/.test(versionTrimmed) || !Number.isSafeInteger(Number(versionTrimmed))) {
    return yield* new FactoryAuthoringError({
      reason: "invalid_input",
      message: "Use a positive safe integer for --version.",
    });
  }
  if (format !== "json" && format !== "yaml") {
    return yield* new FactoryAuthoringError({
      reason: "invalid_input",
      message: "Use json or yaml for --format.",
    });
  }

  const input: ExportCanonicalInput = {
    projectId: ProjectId.make(projectTrimmed),
    workflowId: WorkflowDefId.make(workflowTrimmed),
    version: Number.parseInt(versionTrimmed, 10),
    format,
  };
  return input;
});

/** Runs the `factory workflow export` CLI helper against `WorkflowDefinitionStorePort`. */
export const runExportCommand = Effect.fn("exportCommand.runExportCommand")(function* (
  argv: ReadonlyArray<string>,
) {
  const input = yield* parseExportCommandArgs(argv);
  return yield* exportWorkflowCanonical(input);
});
