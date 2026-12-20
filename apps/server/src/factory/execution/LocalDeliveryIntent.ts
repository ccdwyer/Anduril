import * as Schema from "effect/Schema";

export const localDeliveryIntent = Schema.fromJsonString(
  Schema.Struct({
    repoPath: Schema.String,
    baseBranch: Schema.String,
    baseSha: Schema.String,
    headSha: Schema.String,
    decisionId: Schema.String,
    candidateId: Schema.String,
    buildId: Schema.String,
    revision: Schema.Number,
    undo: Schema.optionalKey(
      Schema.Struct({ baseSha: Schema.String, headSha: Schema.String, completed: Schema.Boolean }),
    ),
  }),
);
