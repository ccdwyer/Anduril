import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { JobSpec, ReviewInput } from "./Protocol.ts";

const { projectId, capability, contentSha256 } = JobSpec.fields;
export const ReviewRoute = Schema.Struct({
  projectId,
  workerId: ReviewInput.fields.workerId,
  model: ReviewInput.fields.model,
  capability,
  contentSha256,
  syncFromCoordinator: Schema.optionalKey(Schema.Boolean),
});
export type ReviewRoute = typeof ReviewRoute.Type;

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(ReviewRoute)), {
  onExcessProperty: "error",
});
const readRoutes = Effect.fn("Factory.readRoutes")(
  function* (name: "REVIEWS" | "BUILDERS") {
    const provider = yield* ConfigProvider.ConfigProvider;
    const key = "T3CODE_FACTORY_REMOTE_" + name;
    const raw = yield* provider.load([key]);
    if (raw === undefined) {
      const root = yield* provider.load([]);
      const parent = yield* provider.load(["T3CODE", "FACTORY", "REMOTE"]);
      if (
        (root?._tag === "Record" && root.keys.has(key)) ||
        (parent?._tag === "Record" && parent.keys.has(name))
      )
        return null;
      return undefined;
    }
    if (raw._tag !== "Value") return null;
    const routes = yield* decode(raw.value);
    if (
      new Set(routes.map((r) => r.projectId)).size !== routes.length ||
      new Set(routes.map((r) => r.workerId)).size !== routes.length
    )
      return null;
    return routes;
  },
  Effect.orElseSucceed(() => null),
);

export const reviewRoutes = readRoutes("REVIEWS").pipe(
  Effect.map((r) => (r === undefined ? [] : r)),
);
export const builderSetting = readRoutes("BUILDERS");
