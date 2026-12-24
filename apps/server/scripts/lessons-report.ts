// oxlint-disable effecttsgo/global-console -- Usage errors print before the Effect program starts.
import * as NodeUtil from "node:util";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";

import { formatLessonReport } from "../src/factory/improvement/lessons/LessonReportText.ts";
import { readLessonReport } from "../src/factory/improvement/lessons/LessonService.ts";

const usage =
  "Usage: node scripts/lessons-report.ts --db <statev2.sqlite copy> --project <id> [--json]";

const { values } = NodeUtil.parseArgs({
  options: {
    db: { type: "string" },
    project: { type: "string" },
    json: { type: "boolean", default: false },
  },
});

if (!values.db || !values.project) {
  console.error(usage);
  process.exit(2);
}

// Read-only: the dry run never writes, so it is safe against a copy of a live database.
const program = readLessonReport(ProjectId.make(values.project)).pipe(
  Effect.map((report) =>
    values.json ? JSON.stringify(report, null, 2) : formatLessonReport(report),
  ),
  Effect.tap((text) => Console.log(text)),
  Effect.provide(NodeSqliteClient.layer({ filename: values.db, readonly: true })),
);

NodeRuntime.runMain(program);
