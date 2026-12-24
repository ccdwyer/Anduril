import {
  FactoryVerifyHeadPlatform,
  FactoryVerifyHeadRun,
} from "@t3tools/contracts/factoryExecution";
import {
  projectScripts,
  projectCommand,
  VerifierPlatform,
} from "@t3tools/contracts/factoryPlugins";
import { FactorySetupGrantScope, FactorySetupState } from "@t3tools/contracts/factorySetup";
import { APP_CLI_NAME, appUserDocUrl } from "@t3tools/contracts/appIdentity";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { generateSetupGrantKeys, signSetupGrantUse } from "../factory/setup/setupGrantProof.ts";
import { agentShellMarker } from "./agentShell.ts";
import { resolveBaseDir } from "../os-jank.ts";
import { baseDirFlag, projectLocationFlags } from "./config.ts";
import { type DeviceSetupFlags, makeDevicesCommand, presetFieldsText } from "./factoryDevices.ts";
import { factoryLessonsCommand } from "./factoryLessons.ts";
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

/** Where `grant-setup` leaves the grant: beside the server's own keys, readable by its user only. */
const SETUP_GRANT_FILE = "factory-setup-grant.json";
const SetupGrantFile = Schema.Struct({
  grantId: Schema.String,
  projectId: Schema.String,
  expiresAtMs: Schema.Number,
  /** The grant's P-384 private key, PEM-encoded. Nothing prints it. */
  pem: Schema.String,
});
const SetupGrantFileJson = Schema.fromJsonString(SetupGrantFile);
const decodeSetupGrantFile = Schema.decodeUnknownOption(SetupGrantFileJson);
const encodeSetupGrantFile = Schema.encodeSync(SetupGrantFileJson);

const setupGrantPath = (secretsDir: string) =>
  Effect.map(Path.Path, (path) => path.join(secretsDir, SETUP_GRANT_FILE));

const writeSetupGrantFile = Effect.fn("cli.factory.writeSetupGrantFile")(function* (
  secretsDir: string,
  grant: typeof SetupGrantFile.Type,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* setupGrantPath(secretsDir);
  yield* fs.makeDirectory(secretsDir, { recursive: true, mode: 0o700 });
  yield* fs.remove(file, { force: true });
  yield* fs.writeFileString(file, encodeSetupGrantFile(grant), { flag: "wx", mode: 0o600 });
  yield* fs.chmod(file, 0o600);
  return file;
});

/**
 * In an agent's shell, setup runs only under a setup grant the owner issued. The grant's key
 * stays in its file: the CLI signs each call with it, and nothing prints it.
 */
const agentSetupGrant = Effect.fn("cli.factory.agentSetupGrant")(function* (
  name: string,
  secretsDir: string,
) {
  const env = yield* HostProcess.Environment;
  const marker = agentShellMarker(env);
  if (!marker) return undefined;
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs
    .readFileString(yield* setupGrantPath(secretsDir))
    .pipe(Effect.orElseSucceed(() => ""));
  const grant = decodeSetupGrantFile(text);
  if (Option.isNone(grant))
    return yield* new ThreadUsageError({
      detail: `${APP_CLI_NAME} factory ${name} cannot run inside an agent's shell (${marker} is set) without a setup grant. Run it in your own terminal, or ask the owner to run \`${APP_CLI_NAME} factory grant-setup\` in theirs.`,
    });
  // An Anduril thread's shell keeps its adopted thread id; any other agent is outside one.
  return { ...grant.value, threadId: env.T3CODE_THREAD_ID?.trim() || null };
});

type SetupCall = (action: Readonly<Record<string, unknown>>) => ReturnType<typeof callSetup>;

/**
 * Opens a local-operator session for the project and gives `body` a `factory_setup` caller. In an
 * agent's shell every call is signed with the owner's setup grant, which the server checks.
 */
const withSetupCalls = Effect.fn("cli.factory.withSetupCalls")(function* <A, E, R>(
  flags: {
    readonly baseDir: Option.Option<string>;
    readonly project: string;
    readonly json: boolean;
  },
  name: string,
  body: (
    call: SetupCall,
    grant:
      | { readonly grantId: string; readonly threadId: string | null; readonly expiresAtMs: number }
      | undefined,
  ) => Effect.Effect<A, E, R>,
) {
  return yield* withThreadTools(
    { ...flags, clientLabel: `${APP_CLI_NAME} factory ${name}`, localOperator: true },
    Effect.fn("cli.factory.setup")(function* (tools, session) {
      const grant = yield* agentSetupGrant(name, session.secretsDir);
      const project = yield* resolveProject(tools, flags.project);
      const setupGrant = grant && {
        grantId: grant.grantId,
        threadId: grant.threadId,
        proof: signSetupGrantUse(grant.pem, {
          grantId: grant.grantId,
          sessionId: session.sessionId,
          threadId: grant.threadId,
          projectId: project.id,
        }),
      };
      return yield* body(
        (action) =>
          callSetup(tools, { ...action, projectId: project.id, ...(setupGrant && { setupGrant }) }),
        grant && {
          grantId: grant.grantId,
          threadId: grant.threadId,
          expiresAtMs: grant.expiresAtMs,
        },
      );
    }),
  );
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
  print: (state: FactorySetupState) => Effect.Effect<void> = (state) =>
    flags.json ? printJson(state) : printSetup(state),
) {
  yield* withSetupCalls(flags, name, (call) =>
    Effect.gen(function* () {
      if (check) yield* check(yield* call({ action: "status" }));
      yield* print(yield* call(args));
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
    runSetup(flags, "verifier list", { action: "status" }, undefined, (state) =>
      flags.json
        ? printJson(state.verifiers)
        : state.verifiers.length === 0
          ? Console.log("This server has no verifiers. Check ANDURIL_FACTORY_VERIFIERS_ENABLED.")
          : Effect.forEach(state.verifiers, (verifier) => Console.log(verifierLine(verifier)), {
              discard: true,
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
    runSetup(flags, "verifier secrets list", { action: "status" }, undefined, (state) =>
      flags.json
        ? printJson(state.verifiers.flatMap((verifier) => verifier.secrets))
        : printSecrets(state.verifiers),
    ).pipe(reportThreadErrors),
  ),
);

const verifierSecretsCommand = Command.make("secrets").pipe(
  Command.withDescription(
    "Bind a verifier's declared secrets to server-only variables. Values never pass through Anduril's CLI or Board.",
  ),
  Command.withSubcommands([secretsSetCommand, secretsListCommand, secretsUnsetCommand]),
);
/**
 * What `devices` needs from the server: a check that an agent's setup grant covers device
 * commands, and a way to merge a provisioned device into the platform's preset.
 */
const deviceSetup = {
  authorize: Effect.fn("cli.factory.devices.authorize")(function* (
    flags: DeviceSetupFlags,
    command: string,
    presetPlatform?: "ios" | "android",
  ) {
    // In a person's own terminal device commands need no server; only a grant does.
    if (!agentShellMarker(yield* HostProcess.Environment)) return undefined;
    return yield* withSetupCalls(flags, `devices ${command}`, (call, grant) =>
      call({
        action: "use_devices",
        ...(presetPlatform ? { platform: presetPlatform } : {}),
      }).pipe(Effect.as(grant)),
    );
  }),
  // Saved through set_verifier, so under a grant it needs the verifier scope, and secrets too
  // when the preset has bound secrets.
  updatePreset: (
    flags: DeviceSetupFlags,
    platform: "ios" | "android",
    fields: Readonly<Record<string, string | number>>,
  ) =>
    withSetupCalls(flags, "devices provision --update-preset", (call) =>
      Effect.gen(function* () {
        const state = yield* call({ action: "status" });
        const current = state.verifiers.find((verifier) => verifier.platform === platform);
        if (!current)
          return yield* new ThreadUsageError({
            detail: `This server has no ${platform} verifier. Check ANDURIL_FACTORY_VERIFIERS_ENABLED and ANDURIL_FACTORY_${platform.toUpperCase()}_VERIFIER.`,
          });
        if (current.preset === null)
          return yield* new ThreadUsageError({
            detail: `The project has no ${platform} preset yet. Add one with \`${APP_CLI_NAME} factory verifier add\` that includes ${presetFieldsText(fields)}.`,
          });
        const next = yield* call({
          action: "set_verifier",
          preset: { ...current.preset, ...fields },
          enabled: current.enabled,
        });
        if (flags.json) yield* printJson(next);
        else yield* printSetup(next);
      }),
    ),
};

const verifierCommand = Command.make("verifier").pipe(
  Command.withDescription("Add, list or update a project's verifier presets and their secrets."),
  Command.withSubcommands([
    verifierAddCommand,
    verifierUpdateCommand,
    verifierListCommand,
    verifierSecretsCommand,
  ]),
);

const decodeGrantScope = Schema.decodeUnknownOption(FactorySetupGrantScope);

const grantSetupCommand = Command.make("grant-setup", {
  ...setupFlags,
  minutes: Flag.Int("minutes").pipe(
    Flag.withDescription("How long the grant lasts, at most 120 minutes."),
    Flag.optional,
  ),
  thread: Flag.String("thread").pipe(
    Flag.withDescription(
      "The Anduril thread whose agent may use the grant. Without it, the first thread to use the grant claims it, and agents outside Anduril threads share one claim.",
    ),
    Flag.optional,
  ),
  scope: Flag.String("scope").pipe(
    Flag.withDescription(
      "What the agent may change: bind, verifier, secrets, publish or devices. Repeat it, or separate scopes with commas. Reading the setup needs no scope.",
    ),
    Flag.atLeast(0),
  ),
  revoke: Flag.Boolean("revoke").pipe(
    Flag.withDescription("Revoke every setup grant in force and delete the grant file."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Let a supervised agent run Factory setup for a short time. Writes the grant to a file only this user can read; it never needs pasting into a chat.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      // Only the owner issues, extends or revokes a grant, never the agent it covers.
      yield* refuseAgentShell("grant-setup");
      const scopes = flags.scope.flatMap((value) =>
        value
          .split(",")
          .map((scope) => scope.trim())
          .filter(Boolean),
      );
      const decoded = scopes.map((scope) => ({ scope, valid: decodeGrantScope(scope) }));
      const unknown = decoded.find((item) => Option.isNone(item.valid));
      if (unknown)
        return yield* new ThreadUsageError({
          detail: `Unknown scope ${unknown.scope}. Use bind, verifier, secrets, publish or devices.`,
        });
      if (!flags.revoke && Option.isNone(flags.minutes))
        return yield* new ThreadUsageError({
          detail: "Say how long the grant lasts with --minutes.",
        });
      if (!flags.revoke && scopes.length === 0)
        return yield* new ThreadUsageError({
          detail:
            "Choose what the agent may change with --scope, such as --scope verifier,secrets.",
        });
      yield* withThreadTools(
        { ...flags, clientLabel: `${APP_CLI_NAME} factory grant-setup`, localOperator: true },
        Effect.fn("cli.factory.grantSetup")(function* (tools, session) {
          const fs = yield* FileSystem.FileSystem;
          const project = yield* resolveProject(tools, flags.project);
          if (flags.revoke) {
            const state = yield* callSetup(tools, {
              action: "revoke_setup_grants",
              projectId: project.id,
            });
            yield* fs.remove(yield* setupGrantPath(session.secretsDir), { force: true });
            return yield* flags.json ? printJson(state) : Console.log(state.change ?? "");
          }
          const keys = generateSetupGrantKeys();
          const state = yield* callSetup(tools, {
            action: "grant_setup",
            projectId: project.id,
            request: {
              publicKey: keys.publicKey,
              minutes: Option.getOrElse(flags.minutes, () => 0),
              scopes,
              ...Option.match(flags.thread, {
                onNone: () => ({}),
                onSome: (threadId) => ({ threadId }),
              }),
            },
          });
          const issued = state.issuedGrant;
          if (!issued)
            return yield* new ThreadUsageError({
              detail: `The server issued no grant. Update ${APP_CLI_NAME} to match the server.`,
            });
          const file = yield* writeSetupGrantFile(session.secretsDir, {
            grantId: issued.grantId,
            projectId: issued.projectId,
            expiresAtMs: issued.expiresAtMs,
            pem: keys.privateKey,
          });
          if (flags.json) return yield* printJson(issued);
          yield* Console.log(`Setup grant ${issued.grantId} for project ${issued.projectId}`);
          yield* Console.log(`  scopes   ${issued.scopes.join(", ")}`);
          yield* Console.log(
            `  thread   ${issued.threadId === null ? "the first thread that uses it" : issued.threadId}`,
          );
          yield* Console.log(
            `  expires  ${DateTime.formatIso(DateTime.makeUnsafe(issued.expiresAtMs))}`,
          );
          yield* Console.log(
            `The agent's ${APP_CLI_NAME} factory commands read it from ${file}. Do not paste it anywhere. End it early with \`${APP_CLI_NAME} factory grant-setup --revoke\`.`,
          );
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const tryCheck = Command.make("try-check", {
  repo: Flag.String("repo"),
  base: Flag.String("base"),
  head: Flag.String("head"),
  script: Flag.Literals("script", projectScripts),
}).pipe(
  Command.withDescription(
    "Repeat a project check in a disposable copy using the original npm script.",
  ),
  Command.withHandler(({ repo, base, head, script }) =>
    Effect.gen(function* () {
      const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
      const unavailable = new ThreadUsageError({
        detail:
          "This checkout or its original script is unavailable. Refresh the build review on the server computer.",
      });
      if (!sha.test(head) || !sha.test(base)) return yield* unavailable;
      const { runGitChecked } = yield* Effect.promise(
        () => import("../factory/execution/WorktreeSessionCoordinator.ts"),
      );
      const { scriptsAt } = yield* Effect.promise(
        () => import("../factory/execution/ProjectCheckSettings.ts"),
      );
      const current = yield* runGitChecked(repo, ["rev-parse", "HEAD"], "check candidate").pipe(
        Effect.mapError(() => unavailable),
      );
      if (current !== head) return yield* unavailable;
      const requiredCommand = (yield* scriptsAt(repo, base).pipe(
        Effect.mapError(() => unavailable),
      ))[script];
      if (!requiredCommand?.trim()) return yield* unavailable;
      const { runProjectCheck } = yield* Effect.promise(
        () => import("../factory/verification/ProjectChecks.ts"),
      );
      const result = yield* runProjectCheck(
        undefined,
        repo,
        base,
        { head, script },
        { requiredCommand },
      );
      if (result.status !== "passed")
        return yield* new ThreadUsageError({
          detail:
            result.status === "isolation"
              ? "The check sandbox is unavailable. Ask the server owner to set it up."
              : result.status === "failed"
                ? projectCommand(script) + " failed. Review the project checks in Anduril."
                : "The check could not finish. Ask the server owner to check Node, npm and the project checkout.",
        });
      yield* Console.log(projectCommand(script) + " passed on " + head);
    }).pipe(reportThreadErrors),
  ),
);

const restoreGuide = `How to restore: ${appUserDocUrl("restore.md") ?? "see docs/user/restore.md in the source code"}`;

const backupLocation = Effect.fn("cli.factory.backupLocation")(function* (
  name: string,
  base: Option.Option<string>,
) {
  yield* refuseAgentShell(name);
  const home = yield* Config.String("T3CODE_HOME").pipe(Config.option);
  return yield* resolveBaseDir(Option.getOrUndefined(base) ?? Option.getOrUndefined(home));
});

const backupCommand = Command.make("backup", { baseDir: baseDirFlag }).pipe(
  Command.withDescription(
    "Save a private local backup. Anyone with this file can read your stored secrets.",
  ),
  Command.withHandler(({ baseDir }) =>
    Effect.gen(function* () {
      const home = yield* backupLocation("backup", baseDir);
      const { backupHome } = yield* Effect.promise(
        () => import("../factory/ops/backup/PortableBackup.ts"),
      );
      const { file, missingAttachments, externalQueue, repositoryWarnings } = yield* backupHome(
        home,
      ).pipe(
        Effect.mapError(
          (error) =>
            new ThreadUsageError({
              detail:
                error._tag === "PortableBackupError"
                  ? error.message
                  : error._tag === "BackupBundleError" && error.sha256
                    ? `Missing or damaged proof file ${error.sha256}. Recover it and try again.`
                    : "Could not finish the backup. Check the database, chat attachments, proof files and free space.",
            }),
        ),
      );
      yield* Console.log(
        `Copy this file to another drive or computer.\n${file}\nAnyone with this file can read your stored secrets. Keep it private.\nGit repositories, provider sign-ins, remote links and chat secrets are excluded.`,
      );
      for (const warning of repositoryWarnings) {
        const title = warning.title.replace(/[\p{Cc}\p{Cf}]/gu, " ");
        yield* Console.log(
          warning.kind === "no_remote"
            ? `${title} has no remote. Copy its folder too.`
            : `${title} has ${warning.count} ${warning.count === 1 ? "commit that exists" : "commits that exist"} only on this computer. The backup doesn't contain your code. Push them or copy the folder too.`,
        );
      }
      if (externalQueue)
        yield* Console.log(
          "This factory uses a separate job queue. This backup can't be started on another computer yet.",
        );
      if (missingAttachments)
        yield* Console.log(
          missingAttachments === 1
            ? "1 chat attachment was already missing and is not in this backup."
            : `${missingAttachments} chat attachments were already missing and are not in this backup.`,
        );
      yield* Console.log(restoreGuide);
    }).pipe(reportThreadErrors),
  ),
);

const restoreCommand = Command.make("restore", {
  file: Flag.String("from"),
  base: Flag.String("into"),
}).pipe(
  Command.withDescription(
    "Restore a trusted backup into a new or empty home. The server stays offline.",
  ),
  Command.withHandler(({ file, base }) =>
    Effect.gen(function* () {
      yield* refuseAgentShell("restore");
      if (!base.trim())
        return yield* new ThreadUsageError({ detail: "Choose a new or empty home." });
      const { restoreHome } = yield* Effect.promise(
        () => import("../factory/ops/backup/PortableBackup.ts"),
      );
      const count = yield* restoreHome(file, yield* resolveBaseDir(base)).pipe(
        Effect.mapError(
          (error) =>
            new ThreadUsageError({
              detail:
                error._tag === "PortableBackupError"
                  ? error.message
                  : "This backup is damaged or incomplete. Choose a trusted, complete backup.",
            }),
        ),
      );
      yield* Console.log(
        `Restored project records, requests, decisions, settings, history and ${count} proof files offline. Git repositories and provider sign-ins are missing. Keep your original backup. Builds, approvals and deliveries stay off. Run anduril factory recover --base-dir with the restored folder after shutting down the old computer and every old builder.`,
      );
      yield* Console.log(restoreGuide);
    }).pipe(reportThreadErrors),
  ),
);

const recoverCommand = Command.make("recover", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Open a restored factory with all projects paused."),
  Command.withHandler(({ baseDir }) =>
    Effect.gen(function* () {
      const home = yield* backupLocation("recover", baseDir);
      yield* Console.log(
        "Are the old computer and every old builder off for good? Type yes to continue.",
      );
      const stdio = yield* Stdio.Stdio;
      const answer = yield* stdio.stdin.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runHead,
        Effect.orElseSucceed(() => Option.none<string>()),
      );
      if (Option.getOrUndefined(answer)?.trim() !== "yes")
        return yield* new ThreadUsageError({
          detail: "Recovery cancelled. The factory stays on hold.",
        });
      const { recoverHome } = yield* Effect.promise(
        () => import("../factory/ops/backup/RecoverHome.ts"),
      );
      yield* recoverHome(home).pipe(
        Effect.mapError((error) => new ThreadUsageError({ detail: error.message })),
      );
      yield* Console.log(
        "History is ready. Builds are off. Builds that were waiting for approval must be built again from the Board. Start Anduril with this home and use its new pairing link. Only display preferences were kept from Settings. Sign in again in Settings → Providers, reconnect services and choose each project folder before switching builds on.",
      );
      yield* Console.log(restoreGuide);
    }).pipe(reportThreadErrors),
  ),
);

export const factoryCommand = Command.make("factory").pipe(
  Command.withDescription("Set up Factory projects and verify their code on the running server."),
  Command.withSubcommands([
    backupCommand,
    restoreCommand,
    recoverCommand,
    tryCheck,
    setupStatusCommand,
    repositoryCommand,
    workflowCommand,
    verifierCommand,
    grantSetupCommand,
    makeDevicesCommand(deviceSetup),
    factoryLessonsCommand,
    verifyCommand,
    statusCommand,
  ]),
);
