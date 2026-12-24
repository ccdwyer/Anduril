import { FactoryDecisionError } from "@t3tools/contracts/factoryDecisionsRpc";
import { FactoryRolesError } from "@t3tools/contracts/factoryRoles";
import { SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import { mSource } from "gt-i18n";
import { accessRefusal, readFactoryAccess, workStatusNotice } from "./factoryAccess.ts";

const principal = {
  actorId: "actor-me",
  displayName: "Me",
  rolesByProject: {},
  globalOperator: false,
} as never;

describe("factory access", () => {
  it("shows a retry for a failed work list even when the decision list is empty", () => {
    const failure = AsyncResult.failure(Cause.fail(new Error("offline")));
    const decisions = AsyncResult.success({ decisions: [] });
    expect(readFactoryAccess([AsyncResult.success({ principal }), decisions, failure]).kind).toBe(
      "member",
    );
    let attempts = 0;
    const notice = workStatusNotice(failure, mSource, () => {
      attempts++;
    });
    expect(notice?.title).toBe("Could not load the request status");
    expect(notice?.retry?.label).toBe("Retry");
    notice?.retry?.onPress();
    expect(attempts).toBe(1);
    expect(workStatusNotice(AsyncResult.initial(), mSource, () => {})?.retry).toBeUndefined();
    expect(workStatusNotice(AsyncResult.success({ workItems: [] }), mSource, () => {})).toBeNull();
  });
  it("recognizes the server refusing this session as access removed, with its reason", () => {
    expect(
      accessRefusal(new FactoryRolesError({ reason: "not_permitted", message: "Not a member." })),
    ).toBe("Not a member.");
    expect(
      accessRefusal(
        new FactoryDecisionError({
          decisionId: SteeringDecisionId.make("gate:r:review:spec"),
          reason: "not_permitted",
          message: "Principal is not permitted.",
        }),
      ),
    ).toBe("Principal is not permitted.");
    expect(
      accessRefusal({ _tag: "EnvironmentAuthorizationError", message: "Session revoked." }),
    ).toBe("Session revoked.");
  });

  it("does not treat a dropped connection or a store failure as access removed", () => {
    expect(accessRefusal({ _tag: "EnvironmentRpcUnavailableError", message: "offline" })).toBe(
      null,
    );
    expect(accessRefusal(new FactoryRolesError({ reason: "store", message: "db" }))).toBe(null);
  });

  it("drops what was shown before once a later read is refused", () => {
    const refused = AsyncResult.failure(
      Cause.fail(new FactoryRolesError({ reason: "not_permitted", message: "Removed." })),
      { previousSuccess: AsyncResult.success({ principal }) as never },
    ) as never;
    expect(readFactoryAccess([refused])).toEqual({ kind: "denied", message: "Removed." });
  });

  it("is a member once whoami answers and no read was refused", () => {
    expect(readFactoryAccess([AsyncResult.success({ principal })])).toEqual({
      kind: "member",
      principal,
    });
    expect(readFactoryAccess([AsyncResult.initial()])).toEqual({ kind: "loading" });
  });

  it("lets any refused read on the screen decide, not only whoami", () => {
    const listRefused = AsyncResult.failure(
      Cause.fail(new FactoryRolesError({ reason: "not_permitted", message: "Gone." })),
    );
    expect(readFactoryAccess([AsyncResult.success({ principal }), listRefused])).toEqual({
      kind: "denied",
      message: "Gone.",
    });
  });
});
