import {
  FactoryAuthoringError,
  ProjectId,
  type Sha256Hex,
  WorkflowDefId,
  type WorkflowExportFormat,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  WorkflowDefinitionStorePort,
  type ExportCanonicalInput,
} from "../../d/ports/WorkflowDefinitionStorePort.ts";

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
  const safeId = workflowId.replace(/[^a-zA-Z0-9._-]/g, "_");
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
  let formatRaw = "json";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    switch (arg) {
      case "--project":
      case "-p":
        projectRaw = next;
        i += 1;
        break;
      case "--workflow":
      case "-w":
        workflowRaw = next;
        i += 1;
        break;
      case "--version":
      case "-v":
        versionRaw = next;
        i += 1;
        break;
      case "--format":
      case "-f":
        formatRaw = next ?? "";
        i += 1;
        break;
      default:
        return yield* new FactoryAuthoringError({
          reason: "invalid_input",
          message: `Unknown flag for factory workflow export: ${arg ?? ""}`,
        });
    }
  }

  const projectTrimmed = projectRaw?.trim() ?? "";
  const workflowTrimmed = workflowRaw?.trim() ?? "";
  const versionTrimmed = versionRaw?.trim() ?? "";
  const format = formatRaw.trim().toLowerCase();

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
  if (!/^[1-9]\d*$/.test(versionTrimmed)) {
    return yield* new FactoryAuthoringError({
      reason: "invalid_input",
      message: `Invalid --version value "${versionTrimmed}"; expected a positive integer.`,
    });
  }
  if (format !== "json" && format !== "yaml") {
    return yield* new FactoryAuthoringError({
      reason: "invalid_input",
      message: `Invalid --format value "${formatRaw}"; expected "json" or "yaml".`,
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
