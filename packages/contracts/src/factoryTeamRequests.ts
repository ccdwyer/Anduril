import * as Schema from "effect/Schema";
import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

const id = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const prompt = TrimmedNonEmptyString.check(Schema.isMaxLength(8000));
const assignment = Schema.Struct({
  key: id,
  task: TrimmedNonEmptyString.check(Schema.isMaxLength(4000)),
});
const base = { projectId: ProjectId };
const selection = Schema.Struct({ id, description: Schema.String.check(Schema.isMaxLength(500)) });
export const FactoryTeamCommand = Schema.Union([
  Schema.Struct({ ...base, action: Schema.Literal("catalog") }),
  Schema.Struct({
    ...base,
    action: Schema.Literal("save"),
    revision: NonNegativeInt,
    targets: Schema.Array(selection).check(Schema.isMaxLength(500)),
  }),
  Schema.Struct({ ...base, action: Schema.Literal("plan"), prompt }),
  Schema.Struct({
    ...base,
    action: Schema.Literal("start"),
    revision: NonNegativeInt,
    requestId: id,
    prompt,
    tasks: Schema.Array(assignment).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
  }),
  Schema.Struct({
    ...base,
    action: Schema.Literal("history"),
    before: Schema.optionalKey(id),
    include: Schema.optionalKey(id),
  }),
  Schema.Struct({ ...base, action: Schema.Literal("stop"), requestId: id }),
]);
export type FactoryTeamCommand = typeof FactoryTeamCommand.Type;

const target = Schema.Struct({
  ...selection.fields,
  key: id,
  title: Schema.String,
  computer: Schema.String,
  ready: Schema.Boolean,
  selected: Schema.Boolean,
});
/** Why Factory starts no agents although builds are on. "unreadable" means it could not be checked. */
export const FactoryTeamPause = Schema.Literals(["freeze", "drain", "unreadable"]);
export type FactoryTeamPause = typeof FactoryTeamPause.Type;

export const FactoryTeamCatalog = Schema.Struct({
  revision: NonNegativeInt,
  admin: Schema.Boolean,
  canStart: Schema.Boolean,
  buildsEnabled: Schema.Boolean,
  paused: Schema.optionalKey(FactoryTeamPause),
  targets: Schema.Array(target),
});
export type FactoryTeamCatalog = typeof FactoryTeamCatalog.Type;

export const FactoryTeamNotice = Schema.Union([
  Schema.Struct({ code: Schema.Literal("last-checked"), at: IsoDateTime }),
  Schema.Struct({ code: Schema.Literals(["check-failed", "launch-refused"]) }),
]);
export type FactoryTeamNotice = typeof FactoryTeamNotice.Type;

export const FactoryTeamRequest = Schema.Struct({
  requestId: id,
  prompt,
  children: Schema.Array(
    Schema.Struct({
      ...assignment.fields,
      title: Schema.String,
      computer: Schema.String,
      status: Schema.Literals([
        "pending",
        "launching",
        "running",
        "completed",
        "failed",
        "stopped",
        "not-started",
        "unknown",
      ]),
      result: Schema.NullOr(Schema.String),
      notice: Schema.optionalKey(FactoryTeamNotice),
      environmentId: EnvironmentId,
      threadId: Schema.NullOr(ThreadId),
    }),
  ),
});
export type FactoryTeamRequest = typeof FactoryTeamRequest.Type;

export const FactoryTeamResponse = Schema.Struct({
  error: Schema.optionalKey(
    Schema.Literals(["denied", "changed", "offline", "disabled", "invalid", "unavailable"]),
  ),
  // Sent beside "disabled", so a page from before this field still reads the refusal.
  paused: Schema.optionalKey(FactoryTeamPause),
  catalog: Schema.optionalKey(FactoryTeamCatalog),
  plan: Schema.optionalKey(
    Schema.Struct({
      method: Schema.Literals(["ai", "suggestions"]),
      tasks: Schema.Array(assignment),
    }),
  ),
  nextCursor: Schema.optionalKey(id),
  requests: Schema.optionalKey(Schema.Array(FactoryTeamRequest)),
});
export type FactoryTeamResponse = typeof FactoryTeamResponse.Type;
