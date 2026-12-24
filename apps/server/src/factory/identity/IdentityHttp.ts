import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { MCP_CLIENT_SUBJECT, type AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { ProjectRoleStore } from "../roles/ProjectRoleStore.ts";

const decode = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({ action: Schema.Literals(["status", "start", "logout"]) }),
    Schema.Struct({
      action: Schema.Literal("finish"),
      code: Schema.NonEmptyString.check(Schema.isMaxLength(4096)),
      state: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/)),
    }),
  ]),
  { onExcessProperty: "error" },
);
const respond = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: { "cache-control": "no-store" } });
const denied = () => respond({ error: "identity_unverified" }, 403);
const unavailable = () => respond({ error: "identity_unavailable" }, 503);

export const handleMemberIdentity = Effect.fn("Factory.memberIdentity")(function* (
  request: HttpServerRequest.HttpServerRequest,
  session: Pick<AuthenticatedSession, "sessionId" | "subject" | "scopes">,
) {
  const id = session.sessionId?.trim();
  if (
    !id ||
    session.subject === MCP_CLIENT_SUBJECT ||
    !session.subject.trim() ||
    !session.scopes.includes(AuthOrchestrationOperateScope) ||
    !session.scopes.includes(AuthOrchestrationReadScope)
  )
    return denied();
  const command = decode(yield* request.json.pipe(Effect.orElseSucceed(() => null)));
  if (Option.isNone(command)) return respond({ error: "invalid_input" }, 400);
  const store = yield* ProjectRoleStore;
  const service = store.memberIdentity;
  if (service.invalid) return unavailable();
  const input = command.value;
  if (input.action === "logout") service.logout(id);
  if (!service.enabled) {
    if (input.action === "start" || input.action === "finish")
      return respond({ error: "identity_disabled" }, 409);
    return respond(service.status(id, null));
  }
  if (input.action === "finish") {
    const proof = yield* service.exchange(id, input.code, input.state);
    if (
      !proof ||
      !store.principalByActorId ||
      Option.isNone(yield* store.principalByActorId(proof.actorId))
    )
      return denied();
    const paired = yield* store.pairedActorId(session);
    if (!proof.commit(paired)) return denied();
    return respond(service.status(id, paired));
  }
  const paired = yield* store.pairedActorId(session);
  if (input.action === "start") {
    const challenge = service.start(id, paired);
    return challenge ? respond(challenge) : denied();
  }
  return respond(service.status(id, paired));
}, Effect.orElseSucceed(unavailable));
