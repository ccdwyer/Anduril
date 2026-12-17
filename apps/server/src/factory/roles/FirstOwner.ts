import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { FirstOwnerSetup } from "../../serverRuntimeState.ts";
import { memberIdentityConfigured } from "../identity/MemberIdentity.ts";

/** Whether this server's settings let a first-owner link claim Factory. Unreadable settings never do. */
export const readFirstOwnerSetup: Effect.Effect<FirstOwnerSetup> = Effect.gen(function* () {
  if (!(yield* Config.Boolean("T3CODE_FACTORY").pipe(Config.withDefault(false))))
    return "factory_off" as const;
  if (yield* memberIdentityConfigured) return "identity_provider" as const;
  const subject = yield* Config.String("T3CODE_FACTORY_INITIAL_OWNER_SUBJECT").pipe(
    Config.withDefault(""),
  );
  return subject.trim() ? ("initial_owner" as const) : ("eligible" as const);
}).pipe(Effect.orElseSucceed(() => "factory_off" as const));

/** Read-only, so it never creates the roles tables in a server's database. */
export const readOwnerTable = Effect.fn("FirstOwner.readOwnerTable")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const table = yield* sql`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'factory_project_principals'
  `;
  if (table.length === 0) return "missing" as const;
  const rows = yield* sql`SELECT 1 FROM factory_project_principals LIMIT 1`;
  return rows.length === 0 ? ("empty" as const) : ("owned" as const);
});
