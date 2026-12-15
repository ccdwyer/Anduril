import { FactoryVerifyHeadPlatform, FactoryVerifyHeadRun } from "@t3tools/contracts";
import { APP_CLI_NAME } from "@t3tools/contracts/appIdentity";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";

import { projectLocationFlags } from "./config.ts";
import {
  jsonFlag,
  printJson,
  reportThreadErrors,
  resolveProject,
  type ThreadTools,
  ThreadUsageError,
  withThreadTools,
} from "./thread.ts";

const FINAL = new Set(["verified", "failed", "blocked", "superseded"]);
const POLL_MS = 3_000;

/** A finished verification that did not verify: 1 when a check failed, 2 when nothing could decide. */
export class FactoryVerifyNotVerifiedError extends Schema.TaggedError<FactoryVerifyNotVerifiedError>()(
  "FactoryVerifyNotVerifiedError",
  { status: Schema.String, detail: Schema.NullOr(Schema.String) },
) {
  override readonly [Runtime.errorReported] = false;
  override get [Runtime.errorExitCode]() {
    return this.status === "failed" ? 1 : 2;
  }
  override get message(): string {
    const what = this.status === "failed" ? "A check failed" : `Verification ${this.status}`;
    return this.detail ? `${what}: ${this.detail}` : `${what}.`;
  }
}

const readCriteria = Effect.fn("cli.factory.readCriteria")(function* (argument: string) {
  const text =
    argument === "-"
      ? yield* Stdio.Stdio.pipe(
          Effect.flatMap((stdio) => stdio.stdin.pipe(Stream.decodeText(), Stream.mkString)),
        )
      : yield* FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) => fs.readFileString(argument)),
          Effect.mapError(
            (cause) =>
              new ThreadUsageError({
                detail: `Could not read the criteria file ${argument}.`,
                cause,
              }),
          ),
        );
  if (text.trim().length === 0)
    return yield* new ThreadUsageError({ detail: "The criteria are empty." });
  return text;
});

const VERDICT_LABELS: Record<string, string> = {
  pass: "pass",
  fail: "FAIL",
  blocked: "blocked",
  exception: "waived",
};

export const printVerifyHead = Effect.fn("cli.factory.printVerifyHead")(function* (
  run: FactoryVerifyHeadRun,
) {
  yield* Console.log(
    `${run.verificationId}  ${run.status}  ${run.ref} at ${run.headSha.slice(0, 12)}  (${run.platforms.join(", ")})`,
  );
  if (run.detail) yield* Console.log(`  ${run.detail}`);
  const verdicts = new Map(run.verdicts.map((verdict) => [verdict.criterionId, verdict]));
  for (const criterion of run.criteria) {
    const verdict = verdicts.get(criterion.criterionId);
    const label = verdict ? (VERDICT_LABELS[verdict.verdict] ?? verdict.verdict) : "waiting";
    yield* Console.log(
      `  ${label.padEnd(8)} ${criterion.platform.padEnd(8)} ${criterion.expectationText}`,
    );
    if (verdict && verdict.verdict !== "pass" && verdict.observedSummary)
      yield* Console.log(`           ${verdict.observedSummary}`);
  }
  for (const warning of run.warnings) yield* Console.error(`warning: ${warning}`);
});

const readRun = (tools: ThreadTools, verificationId: string) =>
  tools.call("factory_verify_head", { action: "status", verificationId }, FactoryVerifyHeadRun);

const verifyCommand = Command.make("verify", {
  ...projectLocationFlags,
  project: Flag.String("project").pipe(
    Flag.withDescription("Project id or a path inside the project. Defaults to this directory."),
    Flag.withDefault("."),
  ),
  ref: Flag.String("ref").pipe(
    Flag.withDescription("What to verify: a commit id, a branch, or pr:N for a pull request."),
  ),
  criteria: Flag.String("criteria").pipe(
    Flag.withDescription(
      'A file of acceptance criteria, one per line (e.g. The screen shows "Welcome".), or - to read them from stdin. Start a line with [ios], [android] or [web] to check it on one platform only.',
    ),
  ),
  platform: Flag.Literals("platform", FactoryVerifyHeadPlatform.literals).pipe(
    Flag.withDescription(
      "A platform to verify on; repeat it for more. Defaults to every verifier the project has turned on.",
    ),
    Flag.atLeast(0),
  ),
  wait: Flag.Boolean("wait").pipe(
    Flag.withDescription(
      "Wait for the verdicts. Exits 1 if a check failed and 2 if verification was blocked.",
    ),
    Flag.withDefault(false),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Verify an existing commit, branch or pull request against acceptance criteria, with the project's verifiers.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const criteria = yield* readCriteria(flags.criteria);
      if (flags.ref.trim() === "")
        return yield* new ThreadUsageError({ detail: "--ref cannot be blank." });
      yield* withThreadTools(
        { ...flags, clientLabel: `${APP_CLI_NAME} factory verify` },
        Effect.fn("cli.factory.verify")(function* (tools) {
          const project = yield* resolveProject(tools, flags.project);
          const random = yield* SecureRandom.SecureRandom;
          const commandId = yield* random.uuidV4().pipe(Effect.orDie);
          let run = yield* tools.call(
            "factory_verify_head",
            {
              action: "start",
              projectId: project.id,
              ref: flags.ref,
              criteria,
              commandId,
              ...(flags.platform.length > 0 ? { platforms: flags.platform } : {}),
            },
            FactoryVerifyHeadRun,
          );
          const warnings = run.warnings;
          while (flags.wait && !FINAL.has(run.status)) {
            yield* Effect.sleep(POLL_MS);
            run = { ...(yield* readRun(tools, run.verificationId)), warnings };
          }
          if (flags.json) yield* printJson(run);
          else yield* printVerifyHead(run);
          if (flags.wait && run.status !== "verified")
            return yield* new FactoryVerifyNotVerifiedError({
              status: run.status,
              detail: run.detail,
            });
        }),
      );
    }).pipe(
      reportThreadErrors,
      Effect.tapError((error) =>
        error._tag === "FactoryVerifyNotVerifiedError" ? Console.error(error.message) : Effect.void,
      ),
    ),
  ),
);

const statusCommand = Command.make("verification", {
  ...projectLocationFlags,
  id: Flag.String("id").pipe(Flag.withDescription("The verification id `verify` printed.")),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Show a verification of an existing head and its verdicts."),
  Command.withHandler((flags) =>
    withThreadTools(
      flags,
      Effect.fn("cli.factory.verification")(function* (tools) {
        const run = yield* readRun(tools, flags.id);
        if (flags.json) yield* printJson(run);
        else yield* printVerifyHead(run);
      }),
    ).pipe(reportThreadErrors),
  ),
);

export const factoryCommand = Command.make("factory").pipe(
  Command.withDescription("Work with Factory projects on the running server."),
  Command.withSubcommands([verifyCommand, statusCommand]),
);
