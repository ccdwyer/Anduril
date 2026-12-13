import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { FactoryBuilderConfig } from "./BuilderIsolation.ts";
import { type FactoryLaunchRole, launchRole } from "./ThreadRoles.ts";

/** A builder turn runs only on a reserved, metered dispatch; anything else would be unpriced. */
export const BUILDER_UNMETERED_TURN =
  "Factory did not start this turn on a builder thread, because no factory dispatch reserved and priced it. The step's next dispatch carries the work.";

/** Harnesses whose adapters apply the builder environment and launch; any other refuses a builder. */
export const BUILDER_DRIVERS: ReadonlySet<string> = new Set(["codex", "claudeAgent"]);

const decodeBuilderConfig = Schema.decodeEffect(FactoryBuilderConfig);

interface ThreadLaunch {
  readonly role: FactoryLaunchRole;
  /** Set for a builder: the session starts isolated, as `runAsUser` when it is set. */
  readonly builder: { readonly runAsUser: string | null } | undefined;
}

/** The role gate's answer, with the run-as-builder switch (`T3CODE_FACTORY_BUILDER_USER`). */
export const threadLaunch = Effect.fn("FactoryBuilderSessions.threadLaunch")(function* (
  threadId: string,
) {
  const role = yield* launchRole(threadId);
  if (role !== "builder") return { role, builder: undefined } satisfies ThreadLaunch;
  const runAsUser = yield* Config.option(Config.String("T3CODE_FACTORY_BUILDER_USER"));
  const config = yield* decodeBuilderConfig({
    runAsUser: Option.getOrNull(runAsUser),
  });
  return { role, builder: { runAsUser: config.runAsUser } } satisfies ThreadLaunch;
});

/** Whether the thread's own role row is `builder`; unreadable counts as one, so tools are withheld. */
export const isBuilderThread = (threadId: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly role: string }>`
      SELECT role FROM factory_thread_roles WHERE thread_id = ${threadId}
    `,
  ).pipe(
    Effect.map(([row]) => row?.role === "builder"),
    Effect.orElseSucceed(() => true),
  );

/** Q7 rule 8: each factory session records the role and isolation it started under. */
export const recordSessionLaunch = Effect.fn("FactoryBuilderSessions.recordSessionLaunch")(
  function* (input: {
    readonly providerSessionId: string;
    readonly threadId: string;
    readonly driver: string;
    readonly launch: ThreadLaunch;
  }) {
    if (input.launch.role === "stock") return;
    const sql = yield* SqlClient.SqlClient;
    const builder = input.launch.builder;
    yield* sql`
      INSERT INTO factory_session_launches (
        provider_session_id, thread_id, role, isolation, run_as_user, driver, launched_at
      ) VALUES (
        ${input.providerSessionId}, ${input.threadId}, ${input.launch.role},
        ${builder === undefined ? "none" : "builder-environment"},
        ${builder?.runAsUser ?? null}, ${input.driver}, ${yield* Clock.currentTimeMillis}
      )
    `;
  },
);
