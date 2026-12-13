import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const collaborationMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE factory_collab_shared (
 project TEXT NOT NULL, request TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
 note TEXT NOT NULL DEFAULT '', assignee TEXT, PRIMARY KEY(project,request)) WITHOUT ROWID`;
  yield* sql`CREATE TABLE factory_collab_private (
 project TEXT NOT NULL, request TEXT NOT NULL, actor TEXT NOT NULL,
 note TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 0, mutation TEXT,
 seen INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(project,request,actor)) WITHOUT ROWID`;
  yield* sql`CREATE TABLE factory_collab_events (
 id INTEGER PRIMARY KEY, project TEXT NOT NULL, request TEXT NOT NULL, actor TEXT NOT NULL,
 mutation TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, assignee TEXT,
 mentions TEXT NOT NULL, at_ms INTEGER NOT NULL, UNIQUE(project,request,actor,mutation))`;
  yield* sql`CREATE INDEX factory_collab_recent ON factory_collab_events(project,request,id)`;
  yield* sql`CREATE TABLE factory_collab_presence (
 project TEXT NOT NULL, request TEXT NOT NULL, actor TEXT NOT NULL, client TEXT NOT NULL,
 run TEXT, at_ms INTEGER NOT NULL, PRIMARY KEY(project,request,actor,client)) WITHOUT ROWID`;
  yield* sql`CREATE INDEX factory_presence_expiry ON factory_collab_presence(at_ms)`;
});
