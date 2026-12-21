import * as Schema from "effect/Schema";
import { WorkerAddress } from "./factoryFleet.ts";
import { ProjectId } from "./baseSchemas.ts";

const version = Schema.NullOr(Schema.String);
const tools = Schema.Struct({
  platform: Schema.Literals(["darwin", "windows", "linux", "unknown"]),
  git: version,
  node: version,
  npm: version,
});
const project = Schema.Struct({
  projectId: ProjectId,
  repository: Schema.Literals([
    "ready",
    "no-git",
    "no-commit",
    "unsaved",
    "ignored",
    "unchecked",
    "not-repository",
  ]),
  dependencies: Schema.Array(
    Schema.Struct({
      kind: Schema.Literals([
        "missing",
        "manager-missing",
        "ambiguous",
        "unsupported",
        "failed",
        "ready",
      ]),
      manager: Schema.NullOr(Schema.String),
      setting: Schema.optionalKey(Schema.Literals(["install.security.scanner", "bunfig.toml"])),
      requiredVersion: Schema.optionalKey(Schema.String),
    }),
  ),
  fingerprint: Schema.String,
  approved: Schema.Boolean,
  copyEnabled: Schema.Boolean,
});
export const ComputerSetupCommand = Schema.Union([
  Schema.Struct({ action: Schema.Literal("check"), projectId: Schema.optionalKey(ProjectId) }),
  Schema.Struct({
    action: Schema.Literal("worker-address"),
    operation: Schema.Literals(["inspect", "publish", "remove"]),
  }),
  Schema.Struct({ action: Schema.Literal("install-git") }),
  Schema.Struct({
    action: Schema.Literal("web-checks"),
    enabled: Schema.Boolean,
    projectId: Schema.optionalKey(ProjectId),
  }),
  Schema.Struct({
    action: Schema.Literal("building-off"),
    projectId: Schema.optionalKey(ProjectId),
  }),
  Schema.Struct({ action: Schema.Literal("install-browser"), projectId: ProjectId }),
  Schema.Struct({
    action: Schema.Literal("prepare"),
    projectId: ProjectId,
    fingerprint: Schema.String.check(Schema.isMaxLength(64)),
  }),
  Schema.Struct({ action: Schema.Literal("disable"), projectId: ProjectId }),
]);
export type ComputerSetupCommand = typeof ComputerSetupCommand.Type;
export const ComputerSetupResponse = Schema.Struct({
  address: Schema.optionalKey(WorkerAddress),
  addressOwned: Schema.optionalKey(Schema.Boolean),
  tools: Schema.optionalKey(tools),
  webChecks: Schema.optionalKey(
    Schema.Struct({
      desktop: Schema.optionalKey(Schema.Boolean),
      managed: Schema.Boolean,
      enabled: Schema.Boolean,
      building: Schema.Boolean,
      saved: Schema.Boolean,
      restarting: Schema.optionalKey(Schema.Boolean),
      restarts: Schema.optionalKey(Schema.Boolean),
      /** False: the choice was saved, but this server restarts only by hand. Older servers omit it. */
      restartPending: Schema.optionalKey(Schema.Boolean),
      canTurnOff: Schema.optionalKey(Schema.Boolean),
      failed: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  webChecksOptIn: Schema.optionalKey(Schema.Boolean),
  webChecksCommand: Schema.optionalKey(Schema.String),
  webVerifierDisabledBy: Schema.optionalKey(Schema.Literals(["all", "web", "both"])),
  isolationProblem: Schema.optionalKey(Schema.String),
  webToolProblem: Schema.optionalKey(Schema.String),
  browserReady: Schema.optionalKey(Schema.Boolean),
  canInstallBrowser: Schema.optionalKey(Schema.Boolean),
  agentReady: Schema.optionalKey(Schema.Boolean),
  project: Schema.optionalKey(project),
  installer: Schema.optionalKey(Schema.Literals(["started", "manual"])),
  error: Schema.optionalKey(
    Schema.Literals([
      "invalid",
      "denied",
      "unavailable",
      "changed",
      "busy",
      "failed",
      "restart-folder",
    ]),
  ),
});
export type ComputerSetupResponse = typeof ComputerSetupResponse.Type;

const BackupCount = Schema.Literals([1, 3, 7, 14, 30]);
export const BackupCommand = Schema.Union([
  Schema.Struct({ action: Schema.Literals(["status", "start", "dismiss", "alert"]) }),
  Schema.Struct({ action: Schema.Literal("daily"), enabled: Schema.Boolean }),
  Schema.Struct({ action: Schema.Literal("keep"), count: BackupCount }),
]);
export type BackupCommand = typeof BackupCommand.Type;
export const BackupStatus = Schema.Struct({
  daily: Schema.Boolean,
  dismissed: Schema.Boolean,
  keep: BackupCount,
  running: Schema.Boolean,
  waiting: Schema.Boolean,
  notice: Schema.optional(Schema.String),
  missing: Schema.Boolean,
  latest: Schema.NullOr(
    Schema.Struct({
      at: Schema.Number,
      file: Schema.String,
      localCode: Schema.Array(Schema.String),
      externalQueue: Schema.Boolean,
    }),
  ),
  failure: Schema.NullOr(Schema.Struct({ at: Schema.Number, message: Schema.String })),
});
export type BackupStatus = typeof BackupStatus.Type;
