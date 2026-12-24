import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import {
  type EnvironmentAuth,
  INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT,
  MCP_CLIENT_SUBJECT,
  type ServerAuthInternalError,
} from "../../auth/EnvironmentAuth.ts";

// The environment owner signs in through these; removing a Factory member never signs them out.
// Subjects only: a client chooses its own device type, so that cannot decide who is exempt.
const ENVIRONMENT_OWNER_SUBJECTS: ReadonlySet<string> = new Set([
  INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT,
  "desktop-bootstrap",
  "reusable-dev-token",
  "reusable-dev-token-child",
  "cli",
  MCP_CLIENT_SUBJECT,
]);

/** Signs out a removed member's paired sessions, which closes every socket they hold. */
export class MemberSessionRevoker extends Context.Service<
  MemberSessionRevoker,
  {
    /** Revokes the live member sessions among these and returns them. Owner and MCP sessions are kept. */
    readonly revoke: (
      sessionIds: ReadonlyArray<AuthSessionId>,
    ) => Effect.Effect<ReadonlyArray<AuthSessionId>, ServerAuthInternalError>;
  }
>()("t3/factory/roles/MemberSessionRevoker") {}

export const fromEnvironmentAuth = (auth: EnvironmentAuth["Service"]) =>
  MemberSessionRevoker.of({
    revoke: Effect.fn("MemberSessionRevoker.revoke")(function* (sessionIds) {
      const active = yield* auth.listSessions();
      const revoked: Array<AuthSessionId> = [];
      for (const sessionId of sessionIds) {
        const session = active.find((candidate) => candidate.sessionId === sessionId);
        if (!session || ENVIRONMENT_OWNER_SUBJECTS.has(session.subject)) continue;
        // revokeClient also drops a Connect device's trust, so it cannot mint itself a new session.
        if (yield* auth.revokeClient(sessionId)) revoked.push(sessionId);
      }
      return revoked;
    }),
  });
