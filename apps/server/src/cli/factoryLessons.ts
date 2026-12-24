import { BuilderLessonView } from "@t3tools/contracts/factoryImprovement";
import { APP_CLI_NAME } from "@t3tools/contracts/appIdentity";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { agentShellMarker } from "./agentShell.ts";
import { projectLocationFlags } from "./config.ts";
import {
  jsonFlag,
  printJson,
  reportThreadErrors,
  resolveProject,
  ThreadUsageError,
  withThreadTools,
} from "./thread.ts";

const LessonsResult = Schema.Struct({ lessons: Schema.Array(BuilderLessonView) });

const lessonFlags = {
  ...projectLocationFlags,
  project: Flag.String("project").pipe(
    Flag.withDescription("Project id or a path inside the project. Defaults to this directory."),
    Flag.withDefault("."),
  ),
  owner: Flag.String("owner").pipe(
    Flag.withDescription(
      "Your Factory actor id. You must be an owner of the project, and you cannot approve a lesson you proposed. The CLI has no sign-in, so the server takes this id as given: the audit log records each decision as owner self-declared via local CLI.",
    ),
  ),
  json: jsonFlag,
};

const decisionFlags = {
  ...lessonFlags,
  lesson: Flag.String("lesson").pipe(Flag.withDescription("The lesson id `list` printed.")),
  note: Flag.String("note").pipe(Flag.withDescription("Why you decide this, for the audit log.")),
};

type Action = "list" | "approve" | "reject" | "withdraw";

const printLesson = Effect.fn("cli.factory.lessons.printLesson")(function* (
  lesson: BuilderLessonView,
) {
  yield* Console.log(`${lesson.status.padEnd(9)} ${lesson.lessonId}  ${lesson.text}`);
  if (lesson.status === "flagged" && lesson.flaggedReason)
    yield* Console.log(`          flagged: ${lesson.flaggedReason}`);
  if (lesson.decisionNote && lesson.decidedBy)
    yield* Console.log(`          ${lesson.decidedBy}: ${lesson.decisionNote}`);
});

const runLessons = Effect.fn("cli.factory.lessons.run")(function* (
  action: Action,
  flags: Command.Command.Config.Infer<typeof lessonFlags> & {
    readonly lesson?: string;
    readonly note?: string;
  },
) {
  // Approving changes what every builder is told. No grant lets an agent decide it.
  const marker = agentShellMarker(yield* HostProcess.Environment);
  if (marker)
    return yield* new ThreadUsageError({
      detail: `${APP_CLI_NAME} factory lessons ${action} cannot run inside an agent's shell (${marker} is set). Run it in your own terminal.`,
    });
  if (flags.owner.trim() === "")
    return yield* new ThreadUsageError({ detail: "--owner cannot be blank." });
  yield* withThreadTools(
    { ...flags, clientLabel: `${APP_CLI_NAME} factory lessons`, localOperator: true },
    Effect.fn("cli.factory.lessons")(function* (tools) {
      const project = yield* resolveProject(tools, flags.project);
      const { lessons } = yield* tools
        .call(
          "factory_lessons",
          {
            action,
            projectId: project.id,
            ownerId: flags.owner.trim(),
            ...(flags.lesson === undefined ? {} : { lessonId: flags.lesson, note: flags.note }),
          },
          LessonsResult,
        )
        .pipe(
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
      if (flags.json) return yield* printJson(lessons);
      if (lessons.length === 0)
        return yield* Console.log("This project has no builder lessons yet.");
      yield* Effect.forEach(lessons, printLesson, { discard: true });
    }),
  );
});

const listCommand = Command.make("list", lessonFlags).pipe(
  Command.withDescription(
    "List a project's builder lessons: proposed, approved, flagged by the regression check, rejected and withdrawn.",
  ),
  Command.withHandler((flags) => runLessons("list", flags).pipe(reportThreadErrors)),
);

const decisionCommand = (action: Exclude<Action, "list">, description: string) =>
  Command.make(action, decisionFlags).pipe(
    Command.withDescription(description),
    Command.withHandler((flags) => runLessons(action, flags).pipe(reportThreadErrors)),
  );

export const factoryLessonsCommand = Command.make("lessons").pipe(
  Command.withDescription(
    "Review the lessons Factory proposes for its builders. Approved and flagged lessons reach builders; withdraw one to stop it. Owners only, in their own terminal.",
  ),
  Command.withSubcommands([
    listCommand,
    decisionCommand(
      "approve",
      "Approve a proposed or withdrawn lesson so builders get it, or clear a flag.",
    ),
    decisionCommand("reject", "Reject a proposed lesson."),
    decisionCommand(
      "withdraw",
      "Withdraw an approved or flagged lesson so builders stop getting it.",
    ),
  ]),
);
