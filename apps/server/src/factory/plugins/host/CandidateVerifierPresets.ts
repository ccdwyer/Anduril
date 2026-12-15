// oxlint-disable effecttsgo/node-builtin-import -- SHA-256 of the enabled verifier versions and platform presets.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

const presetDigests = (sql: SqlClient.SqlClient, projectId: string) =>
  sql<{ platform: string }>`SELECT p.name, p.version, b.config_json,
        json_extract(b.config_json, '$.platform') AS platform
      FROM factory_plugin_project_bindings b JOIN factory_plugins p ON p.name = b.plugin_name
      WHERE b.project_id = ${projectId} AND b.enabled = 1 AND p.kind = 'verifier'
      ORDER BY p.name`.pipe(
    Effect.map((rows) => {
      const digests = new Map<string, string>();
      for (const [platform, presets] of Map.groupBy(rows, (row) => row.platform)) {
        if (platform)
          digests.set(
            platform,
            NodeCrypto.createHash("sha256").update(JSON.stringify(presets)).digest("hex"),
          );
      }
      return digests;
    }),
  );

export const pinCandidatePresets = Effect.fn("pinCandidatePresets")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  candidateId: string,
) {
  // Execution-only stores can commit work without the plugin schema. Such jobs have no proof authority.
  const [installed] = yield* sql`SELECT 1 FROM sqlite_schema WHERE type = 'table'
    AND name = 'factory_candidate_verifier_presets'`;
  if (!installed) return;
  // A rerun re-pins: the person asking for it accepts the verifier settings in force now.
  yield* sql`DELETE FROM factory_candidate_verifier_presets WHERE candidate_id = ${candidateId}`;
  for (const [platform, digest] of yield* presetDigests(sql, projectId)) {
    yield* sql`INSERT INTO factory_candidate_verifier_presets(candidate_id, project_id, platform, digest)
      VALUES (${candidateId}, ${projectId}, ${platform}, ${digest})`;
  }
});

export const candidatePresetsMatch = Effect.fn("candidatePresetsMatch")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  candidateId: string,
  platforms: ReadonlySet<string>,
) {
  const pinned = yield* sql<{
    platform: string;
    digest: string;
  }>`SELECT platform, digest FROM factory_candidate_verifier_presets
    WHERE candidate_id = ${candidateId} AND project_id = ${projectId}`;
  const current = yield* presetDigests(sql, projectId);
  return [...platforms].every((platform) =>
    pinned.some((row) => row.platform === platform && row.digest === current.get(platform)),
  );
});

export const SETTINGS_CHANGED_DETAIL =
  "Verifier settings changed since this build was verified. Verify the build again before approving.";

const platformNames: Record<string, string> = { web: "Web", ios: "iOS", android: "Android" };
export const verifierOffDetail = (platforms: ReadonlyArray<string>) =>
  `${platforms.map((platform) => platformNames[platform] ?? platform).join(" and ")} verification is turned off for this project. Ask a project owner to turn it on, then verify the build again.`;

/** Compares by value, so saving the same settings again, or turning them back on, is no change. */
export const candidateVerifierSettings = Effect.fn("candidateVerifierSettings")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  candidateId: string,
  platforms: Iterable<string>,
) {
  const [installed] = yield* sql`SELECT 1 FROM sqlite_schema WHERE type = 'table'
    AND name = 'factory_candidate_verifier_presets'`;
  const selected = [...new Set(platforms)];
  if (!installed) return { changed: false, off: [] as string[] };
  const pinned = new Map(
    (yield* sql<{ platform: string; digest: string }>`SELECT platform, digest
      FROM factory_candidate_verifier_presets
      WHERE candidate_id = ${candidateId} AND project_id = ${projectId}`).map((row) => [
      row.platform,
      row.digest,
    ]),
  );
  const current = yield* presetDigests(sql, projectId);
  return {
    changed: selected.some((platform) => pinned.get(platform) !== current.get(platform)),
    off: selected.filter((platform) => !current.has(platform)),
  };
});

/** The candidate's pins as a JSON object of platform to digest, or null without the plugin schema. */
export const pinnedCandidatePresets = Effect.fn("pinnedCandidatePresets")(function* (
  sql: SqlClient.SqlClient,
  candidateId: string,
) {
  const [installed] = yield* sql`SELECT 1 FROM sqlite_schema WHERE type = 'table'
    AND name = 'factory_candidate_verifier_presets'`;
  if (!installed) return null;
  const [row] = yield* sql<{ presets: string }>`
    SELECT json_group_object(platform, digest) AS presets
    FROM factory_candidate_verifier_presets WHERE candidate_id = ${candidateId}`;
  return row?.presets ?? "{}";
});
