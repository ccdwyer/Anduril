// oxlint-disable effecttsgo/node-builtin-import -- Hash the exact candidate identity for the audit record.
import * as NodeCrypto from "node:crypto";
import { FactoryIntentRevision } from "@t3tools/contracts/factory";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { WebVerifierPresetConfig } from "@t3tools/contracts/factoryPlugins";
import type { OpenVerifiedBuild, OpenBuildResult } from "@t3tools/contracts/factoryPreview";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { candidatePresetsMatch } from "../plugins/host/CandidateVerifierPresets.ts";
import { runPresetBuildAtRevision } from "../plugins/verifiers/VerifierRunnerFactory.ts";
import type { BrowserContext } from "playwright-core";
import { ServerConfig } from "../../config.ts";
import { FactoryCoordinator } from "../FactoryCoordinator.ts";
import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";
import { checkCandidateProof } from "../evidence/checkCandidateProof.ts";
import { VerdictPort } from "../evidence/verdicts/VerdictPort.ts";
import { ExecutionLedgerStore } from "../execution/ExecutionLedgerStore.ts";
import { AuditLogPort } from "../ops/audit/AuditLogPort.ts";
import type { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { isCurrentCandidate } from "../verification/CandidateRerun.ts";
import { makeAppReviews, mobileProofDigest } from "./AppReview.ts";
import { loadBuild, pruneBuilds, retainBuild } from "./BuildFiles.ts";
import { cleanReviewProfiles, launchReviewBrowser, showBuild } from "./BuildWindow.ts";

const decodeDigest = Schema.decodeOption(
  Schema.fromJsonString(Schema.Struct({ buildDigest: Sha256Hex })),
);
const decodePreset = Schema.decodeOption(Schema.fromJsonString(WebVerifierPresetConfig));
const encodeAudit = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
export const makeBuildOpener = Effect.gen(function* () {
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
  const ledger = Option.getOrUndefined(yield* Effect.serviceOption(ExecutionLedgerStore));
  const coordinator = Option.getOrUndefined(yield* Effect.serviceOption(FactoryCoordinator));
  const verdicts = Option.getOrUndefined(yield* Effect.serviceOption(VerdictPort));
  const artifacts = Option.getOrUndefined(yield* Effect.serviceOption(ArtifactStorePort));
  const audit = Option.getOrUndefined(yield* Effect.serviceOption(AuditLogPort));
  const base = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerConfig),
  )?.providerStatusCacheDir;
  const apps = yield* makeAppReviews;
  const windows = new Map<string, { browser?: BrowserContext }>();
  if (base) {
    yield* Effect.forkScoped(
      Effect.forever(Effect.sleep("30 seconds").pipe(Effect.andThen(apps.prune))),
    );
    const now = yield* Clock.currentTimeMillis;
    yield* Effect.promise(() => pruneBuilds(base, now).catch(() => undefined));
    yield* Effect.promise(() => cleanReviewProfiles(base).catch(() => undefined));
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.gen(function* () {
          yield* Effect.sleep("1 hour");
          const at = yield* Clock.currentTimeMillis;
          yield* Effect.promise(() => pruneBuilds(base, at).catch(() => undefined));
        }),
      ),
    );
  }
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      for (const { browser } of windows.values()) await browser?.close().catch(() => undefined);
      windows.clear();
    }),
  );
  return Effect.fn("OpenBuild.open")(
    function* (
      input: OpenVerifiedBuild,
      roles: ProjectRolePort["Service"],
      actorId: SteeringAuthorId,
    ) {
      if (!ledger || !coordinator || !verdicts || !artifacts || !audit || !base)
        return "unavailable" as const;
      const projectId = Option.getOrUndefined(yield* roles.getProjectForRequest(input.requestId));
      const candidate = Option.getOrUndefined(
        yield* ledger.getCandidateManifestById(input.candidateId),
      );
      if (
        !projectId ||
        !candidate ||
        candidate.requestId !== input.requestId ||
        candidate.projectId !== projectId ||
        candidate.status !== "committed"
      )
        return "stale" as const;
      const revision = yield* coordinator.currentIntentRevision(input.requestId);
      const current = Effect.gen(function* () {
        const job = yield* ledger.getCandidateVerification(candidate.candidateId);
        return (
          (job?.status === "verified" ||
            (job?.look === true && (input.platform ?? "web") === "web")) &&
          job.intentRevision === revision &&
          (yield* roles.canAccessRequest(actorId, input.requestId, "read_artifact")) &&
          (yield* isCurrentCandidate(ledger, coordinator, candidate, revision))
        );
      }).pipe(Effect.orElseSucceed(() => false));
      if (!(yield* current)) return "stale" as const;
      const platform = input.platform ?? "web";
      const digests = new Set<string>();
      const appDigests = new Set<string | undefined>();
      const proof = yield* checkCandidateProof(
        candidate,
        {
          viewerActorId: actorId,
          onMobileProof(bytes) {
            if (platform !== "web")
              appDigests.add(mobileProofDigest(bytes, platform, candidate.headSha));
          },
          onConsoleProof(bytes) {
            const value = decodeDigest(new TextDecoder().decode(bytes));
            if (Option.isSome(value)) digests.add(value.value.buildDigest);
          },
          expectedIntentRevision: FactoryIntentRevision.make(revision),
          disallowExceptions: true,
          previewPlatforms: [platform],
        },
        verdicts,
        artifacts,
      );
      if (proof.blockingReasons.length) return "unavailable" as const;
      const [digest] = digests;
      if (platform === "web" && (!digest || digests.size !== 1)) return "different" as const;
      const id = {
        requestId: input.requestId,
        runId: candidate.runId,
        headRevision: candidate.headSha,
        buildId: candidate.buildId,
      };
      if (windows.has(actorId) || windows.size >= 3) return "busy" as const;
      const slot: { browser?: BrowserContext } = {};
      windows.set(actorId, slot);
      return yield* Effect.gen(function* () {
        yield* audit.append({
          actorId,
          projectId,
          category: "command",
          entityId: candidate.candidateId,
          summary:
            platform === "web"
              ? "Requested an isolated build window."
              : "Requested a verified " + platform + " app copy.",
          payloadSha256: Sha256Hex.make(
            NodeCrypto.createHash("sha256")
              .update(
                encodeAudit([
                  input.requestId,
                  candidate.candidateId,
                  candidate.headSha,
                  candidate.buildId,
                ]),
              )
              .digest("hex"),
          ),
        });
        if (platform !== "web") {
          const [appDigest] = appDigests;
          if (!appDigest || appDigests.size !== 1) return "app_missing" as const;
          return yield* apps.open(base, projectId, actorId, platform, appDigest, () =>
            run(current),
          );
        }
        if (!digest) return "different" as const;
        let snapshot = yield* loadBuild(base, id);
        if (!snapshot && !input.reproduce) return "missing" as const;
        if (!snapshot) {
          if (!sql || !(yield* current)) return "stale" as const;
          const [row] = yield* sql<{
            config_json: string;
          }>`SELECT config_json FROM factory_plugin_project_bindings
          WHERE project_id=${projectId} AND enabled=1 AND plugin_name='factory.verifier.web'`;
          if (
            !row ||
            !(yield* candidatePresetsMatch(sql, projectId, candidate.candidateId, new Set(["web"])))
          )
            return "different" as const;
          const preset = decodePreset(row.config_json);
          if (Option.isNone(preset)) return "different" as const;
          const target = URL.parse(preset.value.targetUrl);
          if (!target) return "different" as const;
          yield* runPresetBuildAtRevision(
            candidate.workspacePath,
            candidate.headSha,
            preset.value.buildCommand,
            preset.value.buildOutputDir ?? "dist",
            (buildDir) =>
              retainBuild(base, {
                ...id,
                buildDir,
                buildDigest: digest,
                route: target.pathname + target.search + target.hash,
              }),
          );
          snapshot = yield* loadBuild(base, id);
        }
        if (snapshot === "too_large") return snapshot;
        if (!snapshot || snapshot.digest !== digest) return "different" as const;
        const verified = snapshot;
        return yield* Effect.promise(async (): Promise<OpenBuildResult> => {
          let browser: BrowserContext | undefined;
          try {
            browser = await launchReviewBrowser(base);
            if (windows.get(actorId) !== slot) {
              await browser.close();
              return "unavailable";
            }
            slot.browser = browser;
            browser.once("close", () => {
              if (windows.get(actorId) === slot) windows.delete(actorId);
            });
            if (await showBuild(browser, verified, () => run(current))) return "opened";
            await browser.close();
            return "stale";
          } catch {
            await browser?.close().catch(() => undefined);
            return "browser";
          }
        });
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (windows.get(actorId) === slot && !slot.browser) windows.delete(actorId);
          }),
        ),
      );
    },
    Effect.orElseSucceed(() => "unavailable" as const),
  );
});
