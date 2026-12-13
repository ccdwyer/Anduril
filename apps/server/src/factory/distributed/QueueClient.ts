import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

export class QueueClient extends Context.Service<QueueClient, SqlClient.SqlClient>()(
  "t3/factory/distributed/QueueClient",
) {}
export const queueClient = Effect.gen(function* () {
  const queue = yield* Effect.serviceOption(QueueClient);
  return Option.isSome(queue) ? queue.value : yield* SqlClient.SqlClient;
});
