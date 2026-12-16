import * as Effect from "effect/Effect";

import {
  hasPendingFactoryEvidenceMigrations,
  runFactoryEvidenceMigrations,
} from "../evidence/EvidenceMigrations.ts";
import {
  hasPendingFactorySnapshotMigrations,
  runFactorySnapshotMigrations,
} from "../evidence/snapshots/SnapshotMigrations.ts";
import {
  hasPendingFactoryPluginMigrations,
  runFactoryPluginMigrations,
} from "../plugins/host/PluginMigrations.ts";
import {
  hasPendingFactoryPreviewMigrations,
  runFactoryPreviewMigrations,
} from "../preview/PreviewMigrations.ts";
import {
  hasPendingBugfixProofMigrations,
  runBugfixProofMigrations,
} from "./BugfixProofMigrations.ts";

/**
 * Runs the independent Milestone B2 migration ledgers (evidence, snapshots, plugins, preview) and
 * the bug-fix proof's.
 * `hasPendingB2Migrations` stays read-only so `PRAGMA query_only = ON` never takes a write lock.
 */
export const hasPendingB2Migrations = Effect.fn("B2Migrations.hasPendingB2Migrations")(
  function* () {
    if (yield* hasPendingFactoryEvidenceMigrations()) return true;
    if (yield* hasPendingFactorySnapshotMigrations()) return true;
    if (yield* hasPendingFactoryPluginMigrations()) return true;
    if (yield* hasPendingFactoryPreviewMigrations()) return true;
    if (yield* hasPendingBugfixProofMigrations()) return true;
    return false;
  },
);

export const runB2Migrations = Effect.fn("B2Migrations.runB2Migrations")(function* () {
  const applied: Array<readonly [id: number, name: string]> = [];
  applied.push(...(yield* runFactoryEvidenceMigrations()));
  applied.push(...(yield* runFactorySnapshotMigrations()));
  applied.push(...(yield* runFactoryPluginMigrations()));
  applied.push(...(yield* runFactoryPreviewMigrations()));
  applied.push(...(yield* runBugfixProofMigrations()));
  return applied;
});
