import {
  FactorySetupState,
  FactoryVerifyHeadPlatform,
  FactoryVerifyHeadRun,
  VerifierPlatform,
} from "@t3tools/contracts";
import { APP_CLI_NAME } from "@t3tools/contracts/appIdentity";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";

import { agentShellMarker } from "./agentShell.ts";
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

/** A file's text, or stdin's when the argument is `-`. */
const readTextArgument = Effect.fn("cli.factory.readTextArgument")(function* (
  argument: string,
  what: string,
) {
  return argument === "-"
    ? yield* Stdio.Stdio.pipe(
        Effect.flatMap((stdio) => stdio.stdin.pipe(Stream.decodeText(), Stream.mkString)),
      )
    : yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.readFileString(argument)),
        Effect.mapError(
          (cause) =>
            new ThreadUsageError({
              detail: `Could not read the ${what} file ${argument}.`,
              cause,
            }),
        ),
      );
});

const readCriteria = Effect.fn("cli.factory.readCriteria")(function* (argument: string) {
  const text = yield* readTextArgument(argument, "criteria");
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

const printVerifyHead = Effect.fn("cli.factory.printVerifyHead")(function* (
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

const projectFlag = Flag.String("project").pipe(
  Flag.withDescription("Project id or a path inside the project. Defaults to this directory."),
  Flag.withDefault("."),
);

const verifyCommand = Command.make("verify", {
  ...projectLocationFlags,
  project: projectFlag,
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

/** `factory_setup` is advertised only while Factory is on, so a missing tool means it is off. */
const callSetup = (tools: ThreadTools, args: Readonly<Record<string, unknown>>) =>
  tools.call("factory_setup", args, FactorySetupState).pipe(
    Effect.catchTags({
      ThreadToolMissingError: () =>
        Effect.fail(
          new ThreadUsageError({
            detail:
              "Factory is off on this server. Start it with ANDURIL_FACTORY=1, then retry. If it is on, update Anduril.",
          }),
        ),
    }),
  );

const REPOSITORY_STATES: Record<FactorySetupState["repository"]["status"], string> = {
  not_git: "not a Git checkout",
  unbound: "not confirmed",
  configured: "confirmed",
  managed: "managed by the server administrator",
  no_commit: "has no commit yet",
  invalid_origin: "origin does not match the repository",
  invalid_branch: "base branch has no commit",
  invalid_worktree: "worktree folder is not usable",
};

const verifierLine = (verifier: FactorySetupState["verifiers"][number]) => {
  if (verifier.preset === null) return `${verifier.platform.padEnd(8)} not set up`;
  const presetId = typeof verifier.preset.presetId === "string" ? verifier.preset.presetId : "?";
  return `${verifier.platform.padEnd(8)} ${verifier.enabled ? "on " : "off"}  preset ${presetId}`;
};

const printSetup = Effect.fn("cli.factory.printSetup")(function* (state: FactorySetupState) {
  if (state.change) yield* Console.log(state.change);
  const { repository, workflow } = state;
  yield* Console.log(`Project     ${state.projectId}`);
  yield* Console.log(
    `Repository  ${REPOSITORY_STATES[repository.status]}  ${repository.repoPath}` +
      (repository.status === "not_git"
        ? ""
        : `  (base ${repository.baseBranch}, worktrees ${repository.worktreeRoot}${repository.repo ? `, ${repository.repo}` : ""})`),
  );
  if (state.verifiers.length === 0)
    yield* Console.log("Verifiers   none on this server (see ANDURIL_FACTORY_VERIFIERS_ENABLED)");
  for (const [index, verifier] of state.verifiers.entries())
    yield* Console.log((index === 0 ? "Verifiers" : "").padEnd(12) + verifierLine(verifier));
  yield* Console.log(
    `Workflow    ${workflow.workflowId}  ` +
      (workflow.activeVersion === null
        ? "not published"
        : `version ${workflow.activeVersion}${workflow.recommended ? " (recommended)" : " (customized)"}`),
  );
});

const setupFlags = { ...projectLocationFlags, project: projectFlag, json: jsonFlag };

/** Setup changes the checks that judge agents' work, so an agent's own shell may not run it. */
const refuseAgentShell = Effect.fn("cli.factory.refuseAgentShell")(function* (name: string) {
  const marker = agentShellMarker(yield* HostProcess.Environment);
  if (marker)
    return yield* new ThreadUsageError({
      detail: `${APP_CLI_NAME} factory ${name} cannot run inside an agent's shell (${marker} is set). Run it in your own terminal.`,
    });
});

/** Runs one `factory_setup` action for the project and prints the setup it returns. */
const runSetup = Effect.fn("cli.factory.runSetup")(function* (
  flags: {
    readonly baseDir: Option.Option<string>;
    readonly project: string;
    readonly json: boolean;
  },
  name: string,
  args: Readonly<Record<string, unknown>>,
  check?: (state: FactorySetupState) => Effect.Effect<void, ThreadUsageError>,
) {
  yield* refuseAgentShell(name);
  yield* withThreadTools(
    { ...flags, clientLabel: `${APP_CLI_NAME} factory ${name}`, localOperator: true },
    Effect.fn("cli.factory.setup")(function* (tools) {
      const project = yield* resolveProject(tools, flags.project);
      if (check) yield* check(yield* callSetup(tools, { action: "status", projectId: project.id }));
      const state = yield* callSetup(tools, { ...args, projectId: project.id });
      if (flags.json) yield* printJson(state);
      else yield* printSetup(state);
    }),
  );
});

const setupStatusCommand = Command.make("status", setupFlags).pipe(
  Command.withDescription(
    "Show a project's Factory setup: its repository, verifier presets and workflow.",
  ),
  Command.withHandler((flags) =>
    runSetup(flags, "status", { action: "status" }).pipe(reportThreadErrors),
  ),
);

const repositoryBindCommand = Command.make("bind", {
  ...setupFlags,
  baseBranch: Flag.String("base-branch").pipe(
    Flag.withDescription(
      "The local branch builds start from. Defaults to the one Anduril detects.",
    ),
    Flag.optional,
  ),
  worktreeRoot: Flag.String("worktree-root").pipe(
    Flag.withDescription(
      "An absolute folder for build worktrees, outside every Git checkout. Defaults to worktrees next to the repository.",
    ),
    Flag.optional,
  ),
  repo: Flag.String("repo").pipe(
    Flag.withDescription(
      "The repository pull requests go to, as owner/name. Defaults to the one origin names.",
    ),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Confirm the project's Git checkout as its Factory repository, as a project owner does on the Board.",
  ),
  Command.withHandler((flags) =>
    runSetup(flags, "repository bind", {
      action: "bind_repository",
      ...Option.match(flags.baseBranch, {
        onNone: () => ({}),
        onSome: (baseBranch) => ({ baseBranch }),
      }),
      ...Option.match(flags.worktreeRoot, {
        onNone: () => ({}),
        onSome: (worktreeRoot) => ({ worktreeRoot }),
      }),
      ...Option.match(flags.repo, { onNone: () => ({}), onSome: (repo) => ({ repo }) }),
    }).pipe(reportThreadErrors),
  ),
);

const repositoryCommand = Command.make("repository").pipe(
  Command.withDescription("Bind a project to its Git repository."),
  Command.withSubcommands([repositoryBindCommand]),
);

const workflowPublishCommand = Command.make("publish", setupFlags).pipe(
  Command.withDescription(
    "Dry-run the recommended workflow and publish it, as the Board's project setup does. Does nothing when it is already published.",
  ),
  Command.withHandler((flags) =>
    runSetup(flags, "workflow publish", { action: "publish_workflow" }).pipe(reportThreadErrors),
  ),
);

const workflowCommand = Command.make("workflow").pipe(
  Command.withDescription("Publish a project's Factory workflow."),
  Command.withSubcommands([workflowPublishCommand]),
);

const decodePreset = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);
const decodePlatform = Schema.decodeUnknownOption(VerifierPlatform);

const readPreset = Effect.fn("cli.factory.readPreset")(function* (argument: string) {
  const preset = decodePreset(yield* readTextArgument(argument, "preset"));
  if (Option.isNone(preset))
    return yield* new ThreadUsageError({
      detail: `The preset in ${argument === "-" ? "stdin" : argument} is not a JSON object.`,
    });
  const platform = decodePlatform(preset.value.platform);
  if (Option.isNone(platform))
    return yield* new ThreadUsageError({
      detail: 'The preset needs "platform": "web", "ios" or "android".',
    });
  return { preset: preset.value, platform: platform.value };
});

const presetFlags = {
  ...setupFlags,
  preset: Flag.String("preset").pipe(
    Flag.withDescription(
      "A JSON file holding one verifier preset, or - to read it from stdin. Its platform field picks the verifier: web, ios or android.",
    ),
  ),
  off: Flag.Boolean("off").pipe(
    Flag.withDescription("Save the preset with the verifier turned off."),
    Flag.withDefault(false),
  ),
};

/** Saves a preset; `exists` says whether the platform must already have one (update) or not (add). */
const savePreset = Effect.fn("factory.savePreset")(function* (
  flags: Command.Command.Config.Infer<typeof presetFlags>,
  name: "add" | "update",
) {
  const { preset, platform } = yield* readPreset(flags.preset);
  yield* runSetup(
    flags,
    `verifier ${name}`,
    { action: "set_verifier", preset, enabled: !flags.off },
    (state) => {
      const current = state.verifiers.find((verifier) => verifier.platform === platform);
      if (!current)
        return Effect.fail(
          new ThreadUsageError({
            detail: `This server has no ${platform} verifier. Check ANDURIL_FACTORY_VERIFIERS_ENABLED and ANDURIL_FACTORY_${platform.toUpperCase()}_VERIFIER.`,
          }),
        );
      if (name === "add" && current.preset !== null)
        return Effect.fail(
          new ThreadUsageError({
            detail: `The project already has a ${platform} preset. Use \`${APP_CLI_NAME} factory verifier update\` to change it.`,
          }),
        );
      if (name === "update" && current.preset === null)
        return Effect.fail(
          new ThreadUsageError({
            detail: `The project has no ${platform} preset yet. Use \`${APP_CLI_NAME} factory verifier add\` first.`,
          }),
        );
      return Effect.void;
    },
  );
}, reportThreadErrors);

const verifierAddCommand = Command.make("add", presetFlags).pipe(
  Command.withDescription("Add a verifier preset to a project and turn the verifier on."),
  Command.withHandler((flags) => savePreset(flags, "add")),
);

const verifierUpdateCommand = Command.make("update", presetFlags).pipe(
  Command.withDescription("Replace a project's verifier preset for the preset's platform."),
  Command.withHandler((flags) => savePreset(flags, "update")),
);

const verifierListCommand = Command.make("list", setupFlags).pipe(
  Command.withDescription("List a project's verifier presets. --json prints each preset in full."),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, clientLabel: `${APP_CLI_NAME} factory verifier list` },
      Effect.fn("cli.factory.verifierList")(function* (tools) {
        const project = yield* resolveProject(tools, flags.project);
        const state = yield* callSetup(tools, { action: "status", projectId: project.id });
        if (flags.json) return yield* printJson(state.verifiers);
        if (state.verifiers.length === 0)
          return yield* Console.log(
            "This server has no verifiers. Check ANDURIL_FACTORY_VERIFIERS_ENABLED.",
          );
        for (const verifier of state.verifiers) yield* Console.log(verifierLine(verifier));
      }),
    ).pipe(reportThreadErrors),
  ),
);

const SECRET_STATES = {
  ready: "bound, set on the server",
  unset: "bound, NOT set on the server",
  unbound: "not bound",
} as const;

const secretState = (secret: FactorySetupState["verifiers"][number]["secrets"][number]) =>
  secret.boundVariable === null ? "unbound" : secret.present ? "ready" : "unset";

const printSecrets = Effect.fn("cli.factory.printSecrets")(function* (
  verifiers: FactorySetupState["verifiers"],
) {
  const declared = verifiers.flatMap((verifier) =>
    verifier.secrets.map((secret) => ({ platform: verifier.platform, secret })),
  );
  if (declared.length === 0)
    return yield* Console.log("No verifier on this server declares a secret.");
  for (const { platform, secret } of declared) {
    yield* Console.log(
      `${platform.padEnd(8)} ${secret.name.padEnd(20)} ${SECRET_STATES[secretState(secret)]}`,
    );
    const variable = secret.boundVariable ?? secret.variable;
    yield* Console.log(
      `         ${secret.boundVariable === null ? "would use" : "variable "} ${variable}`,
    );
  }
});

const secretFlags = {
  ...setupFlags,
  platform: Flag.Literals("platform", VerifierPlatform.literals).pipe(
    Flag.withDescription("The verifier whose secret this is: web, ios or android."),
  ),
  name: Flag.String("name").pipe(
    Flag.withDescription(
      "A secret the verifier declares, such as SIGN_IN_PASSWORD. Never the secret's value.",
    ),
  ),
};

const secretsSetCommand = Command.make("set", secretFlags).pipe(
  Command.withDescription(
    "Bind a declared secret to this project's own server variable and print the variable to set. Never takes the value.",
  ),
  Command.withHandler((flags) =>
    runSetup(flags, "verifier secrets set", {
      action: "bind_secret",
      platform: flags.platform,
      name: flags.name,
    }).pipe(reportThreadErrors),
  ),
);

const secretsUnsetCommand = Command.make("unset", secretFlags).pipe(
  Command.withDescription("Remove a secret's binding. The server variable itself is left alone."),
  Command.withHandler((flags) =>
    runSetup(flags, "verifier secrets unset", {
      action: "unbind_secret",
      platform: flags.platform,
      name: flags.name,
    }).pipe(reportThreadErrors),
  ),
);

const secretsListCommand = Command.make("list", setupFlags).pipe(
  Command.withDescription(
    "List each secret the project's verifiers declare: bound or not, and whether the running server has its variable. Never shows a value.",
  ),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, clientLabel: `${APP_CLI_NAME} factory verifier secrets list` },
      Effect.fn("cli.factory.secretsList")(function* (tools) {
        const project = yield* resolveProject(tools, flags.project);
        const state = yield* callSetup(tools, { action: "status", projectId: project.id });
        if (flags.json) return yield* printJson(state.verifiers.flatMap((v) => v.secrets));
        yield* printSecrets(state.verifiers);
      }),
    ).pipe(reportThreadErrors),
  ),
);

const verifierSecretsCommand = Command.make("secrets").pipe(
  Command.withDescription(
    "Bind a verifier's declared secrets to server-only variables. Values never pass through Anduril's CLI or Board.",
  ),
  Command.withSubcommands([secretsSetCommand, secretsListCommand, secretsUnsetCommand]),
);

const verifierCommand = Command.make("verifier").pipe(
  Command.withDescription("Add, list or update a project's verifier presets and their secrets."),
  Command.withSubcommands([
    verifierAddCommand,
    verifierUpdateCommand,
    verifierListCommand,
    verifierSecretsCommand,
  ]),
);

export const factoryCommand = Command.make("factory").pipe(
  Command.withDescription("Set up Factory projects and verify their code on the running server."),
  Command.withSubcommands([
    setupStatusCommand,
    repositoryCommand,
    workflowCommand,
    verifierCommand,
    verifyCommand,
    statusCommand,
  ]),
);
