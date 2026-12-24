// oxlint-disable-next-line effecttsgo/node-builtin-import -- Match the canonical SHA-256 stored by ideation.
import * as NodeCrypto from "node:crypto";

import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { WorkflowDefId, type PublishedWorkflowRecord } from "@t3tools/contracts/factoryAuthoring";
import {
  matchesWebSteps,
  projectCriterionStep,
  FactoryIdeationScenarioCriterionView,
} from "@t3tools/contracts/factoryIdeation";
import {
  FactoryIntakeError,
  MANUAL_PM_PUSH_OCCURRENCE_KEY,
  MANUAL_PM_PUSH_PLUGIN_NAME,
  ManualPmPushInput,
  formatIntakeIdempotencyKey,
  type FactoryIntakeSubmitManualPushResult,
} from "@t3tools/contracts/factoryIntake";
import { chatReleaseProblem } from "@t3tools/contracts/factoryRoles";
import { defineIntakePlugin, type IntakeNormalizedEvent } from "@t3tools/factory-intake-sdk";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import {
  WorkflowExecutionBridge,
  type WorkflowExecutionDelegate,
} from "../../workflows/WorkflowStarterPort.ts";

import { DEFAULT_WORKFLOW_NAME, IntakeStorePort } from "../core/IntakeStorePort.ts";
import { admitProjectChecks } from "../../execution/ProjectJudgment.ts";
import { isolationProblem } from "../../verification/CandidateIsolation.ts";
import { readWebBuild, webVerifierEnabled } from "../../roles/ProjectReadiness.ts";
import { resolveServerProjectWorkspaceBinding } from "../../execution/ProjectWorkspaceBinding.ts";
import { repositoryDigest, repositoryReady } from "../core/RepositorySetup.ts";
import { PhoneCheck, phoneProblems } from "./PhoneCheck.ts";
import { mobilePlatforms, mobileRefusal, readMobileSetup } from "./MobileVerifierReadiness.ts";
import { PayloadRedactor, redactIdentifier } from "../redaction/PayloadRedactor.ts";

export const MANUAL_PM_PUSH_SOURCE = "manual" as const;
export { MANUAL_PM_PUSH_OCCURRENCE_KEY, MANUAL_PM_PUSH_PLUGIN_NAME };

const decodeManualPmPushInput = Schema.decodeUnknownEffect(ManualPmPushInput);
const isFactoryIntakeError = Schema.is(FactoryIntakeError);
const decodeCriteria = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(FactoryIdeationScenarioCriterionView)),
);

/**
 * Built-in C2-2 manual PM push intake plugin conforming to `@t3tools/factory-intake-sdk`.
 * Converts authenticated PM submissions into the exact unified `FactoryWorkItem` contract
 * (`source: "manual"`, `incidentKey: clientSubmissionId`, `occurrenceKey: "v1"`, `trigger: "manual"`).
 */
export const manualPmPushPlugin = defineIntakePlugin({
  manifest: {
    name: MANUAL_PM_PUSH_PLUGIN_NAME,
    version: "1.0.0",
    kind: "intake",
    capabilities: ["intake.manual_push"],
    secretNames: [],
    configSchema: {},
  },
  keyDerivation: {
    incidentKeyField: "clientSubmissionId",
    incidentKeyRule:
      "Uses the PM client's stable clientSubmissionId so retried manual submissions deduplicate cleanly.",
    occurrenceKeyRule: 'Fixed literal "v1" for manual PM push submissions.',
    triggerRules: {
      first_seen: "Not emitted by manual PM push.",
      reopened: "Not emitted by manual PM push.",
      manual: "Always emitted for PM manual push submissions.",
    },
  },
  signatureScheme: {
    kind: "none",
    reason:
      "Manual PM push accepts authenticated WS RPC submissions rather than external webhooks.",
  },
});

/** Normalizes a `ManualPmPushInput` into the SDK `IntakeNormalizedEvent` shape before redaction. */
export const normalizeManualPmPush = (
  input: ManualPmPushInput,
  observedAtMs: number,
): IntakeNormalizedEvent => {
  const platformTag =
    input.targetPlatforms.length > 0 ? `[${input.targetPlatforms.join(", ")}] ` : "";
  const trimmedSummary = input.summary.trim();
  const formattedSummary =
    trimmedSummary.length > 0
      ? `${platformTag}${input.title}: ${trimmedSummary}`
      : `${platformTag}${input.title}`;

  return {
    source: MANUAL_PM_PUSH_SOURCE,
    incidentKey: input.clientSubmissionId,
    occurrenceKey: MANUAL_PM_PUSH_OCCURRENCE_KEY,
    trigger: "manual",
    summary: formattedSummary,
    sourceRecordUrl: null,
    severity: input.severity,
    observedAtMs,
    vendorEventId: input.clientSubmissionId,
    rawPayload: {
      projectId: input.projectId,
      title: input.title,
      summary: input.summary,
      severity: input.severity,
      targetPlatforms: [...input.targetPlatforms],
      clientSubmissionId: input.clientSubmissionId,
      ...(input.workflow ? { workflow: input.workflow } : {}),
    },
  };
};

const publicationError = () =>
  new FactoryIntakeError({
    reason: "store",
    message:
      "Could not verify the published workflow. Refresh and retry without editing the draft.",
  });

const workflowRequirements = Effect.fn("ManualPmPushService.workflowRequirements")(function* (
  published: Pick<PublishedWorkflowRecord, "definition">,
  getVersion: WorkflowExecutionDelegate["getVersion"],
) {
  const { projectId, workflowId: root, version } = published.definition;
  const pending = [published.definition];
  const visited = new Set([`${version}:${root}`]);
  let needsRepository = false;
  let needsVerification = false;
  for (const workflow of pending) {
    for (const node of workflow.nodes) {
      // Every metered step leases a checkout. Only builders produce a candidate to verify.
      if (node.kind === "step") {
        needsRepository = true;
        if (node.role === "builder" || node.role == null) needsVerification = true;
      }
      if (node.kind !== "call" && node.kind !== "send_task") continue;
      const pin = node.kind === "call" ? node.callTarget : node.taskTarget;
      const key = `${pin.version}:${pin.workflowName}`;
      if (visited.has(key)) continue;
      visited.add(key);
      if (!getVersion) return yield* publicationError();
      const workflowId = WorkflowDefId.make(pin.workflowName);
      const child = yield* getVersion(projectId, workflowId, pin.version).pipe(
        Effect.mapError(publicationError),
      );
      if (Option.isNone(child))
        return yield* new FactoryIntakeError({
          reason: "invalid_input",
          requiredWorkflowId: workflowId,
          requiredWorkflowVersion: pin.version,
          message: `Ask a project owner to publish ${workflowId} · v${pin.version} in Designer before queuing a build.`,
        });
      pending.push(child.value.definition);
    }
  }
  return { needsRepository, needsVerification };
});

export const requiresCandidateVerification = (
  published: Pick<PublishedWorkflowRecord, "definition">,
  getVersion: WorkflowExecutionDelegate["getVersion"],
) =>
  workflowRequirements(published, getVersion).pipe(Effect.map((needs) => needs.needsVerification));

export const requireMobileVerifiers = Effect.fn("ManualPmPushService.requireMobileVerifiers")(
  function* (
    projectId: ManualPmPushInput["projectId"],
    targets: readonly unknown[],
    sql: Option.Option<SqlClient.SqlClient>,
    checkComputer = false,
  ) {
    for (const platform of mobilePlatforms) {
      if (!targets.includes(platform)) continue;
      const setup = Option.isSome(sql)
        ? yield* readMobileSetup(projectId, platform, sql.value)
        : "unavailable";
      const problem =
        typeof setup !== "string" && checkComputer ? yield* (yield* PhoneCheck)(setup) : null;
      const hold = typeof setup === "string" ? setup : problem ? "unavailable" : null;
      if (hold)
        return yield* new FactoryIntakeError({
          reason: hold === "server" ? "plugin_disabled" : "invalid_input",
          mobileVerifierPlatform: platform,
          mobileVerifierHold: hold,
          message: problem ? phoneProblems[problem] : mobileRefusal(platform, hold),
        });
    }
  },
);

export const webVerifierRefusals = {
  isolation: isolationProblem,
  tool: "This computer couldn’t start the web build tools. Open Computer setup, fix the reported tool and check again. The build will retry automatically.",
  browser:
    "The browser for web checks could not start. Ask a project owner to open Computer setup and install the browser, then retry.",
  server:
    "Web verification is disabled. Ask the server administrator to enable the web verifier and restart the server, then retry.",
  missing: "Ask a project owner to configure factory.verifier.web for this project.",
  disabled: "Ask a project owner to enable factory.verifier.web.",
  review: "Ask a project owner to review and save the updated factory.verifier.web settings.",
  invalid:
    "Ask a project owner to set a supported build command and an HTTP or HTTPS preview URL in factory.verifier.web.",
  unavailable: "Could not check the web preset. Refresh or contact the server administrator.",
};

export const requireWebVerifier = Effect.fn("ManualPmPushService.requireWebVerifier")(function* (
  projectId: ManualPmPushInput["projectId"],
  sql: Option.Option<SqlClient.SqlClient>,
) {
  if (!(yield* webVerifierEnabled)) {
    return yield* new FactoryIntakeError({
      reason: "plugin_disabled",
      message: webVerifierRefusals.server,
    });
  }
  const preset = Option.isSome(sql) ? yield* readWebBuild(projectId, sql.value) : "unavailable";
  if (preset !== "configured") {
    return yield* new FactoryIntakeError({
      reason: "invalid_input",
      webVerifierHold: preset,
      message: webVerifierRefusals[preset],
    });
  }
});

/** A chat submission authorizes only the exact approved revision at the time of the click. */
export const readManualApproval = Effect.fn("ManualPmPushService.readApproval")(
  function* (
    sql: SqlClient.SqlClient,
    projectId: string,
    requestId: string,
    actorId: string,
    targetPlatforms?: readonly unknown[],
  ) {
    const [row] = yield* sql<{
      readonly session_id: string;
      readonly intent_revision: number;
      readonly frozen_criteria_sha256: string;
      readonly frozen_criteria_json: string;
    }>`
      SELECT s.session_id, s.intent_revision, s.frozen_criteria_sha256, s.frozen_criteria_json
      FROM factory_ideation_sessions s LEFT JOIN factory_requests r ON r.request_id = s.request_id
      WHERE s.project_id = ${projectId} AND s.request_id = ${requestId}
        AND s.owner_actor_id = ${actorId} AND s.stage = 'ready_for_build'
        AND s.intent_revision = COALESCE(r.intent_revision, 0)
        AND s.frozen_criteria_sha256 IS NOT NULL AND json_array_length(s.frozen_criteria_json) > 0
        AND NOT EXISTS (
          SELECT 1 FROM factory_execution_correlations c WHERE c.request_id = s.request_id
            AND (c.project_id <> s.project_id OR c.intent_revision <> s.intent_revision
              OR (c.pm_thread_id IS NOT NULL AND c.pm_thread_id <> s.request_id)
              OR (c.pm_actor_id IS NOT NULL AND c.pm_actor_id <> s.owner_actor_id)
              OR c.spec_id IS NOT s.session_id OR c.criteria_hash IS NOT s.frozen_criteria_sha256)
        )
        AND NOT EXISTS (
          SELECT 1 FROM factory_ideation_questions q WHERE q.session_id = s.session_id AND q.status = 'open'
        )
    `;
    if (
      !row ||
      NodeCrypto.createHash("sha256").update(row.frozen_criteria_json).digest("hex") !==
        row.frozen_criteria_sha256
    ) {
      return yield* new FactoryIntakeError({
        reason: "invalid_input",
        message:
          "Approve the current specification in the originating chat before starting a build.",
      });
    }
    // Older freezes could persist the session before the verifier's copy of the criteria.
    const stored = yield* sql<{
      readonly criterion_id: string;
      readonly platform: string;
      readonly title: string;
      readonly expectation_text: string;
      readonly text_sha256: string;
      readonly step_id: string | null;
    }>`
      SELECT criterion_id, platform, title, expectation_text, text_sha256,
        CASE WHEN json_array_length(scope_step_ids_json) = 1
          THEN json_extract(scope_step_ids_json, '$[0]') END AS step_id
      FROM factory_evidence_criteria
      WHERE request_id = ${requestId} AND intent_revision = ${row.intent_revision}
    `;
    const byId = new Map(stored.map((item) => [item.criterion_id, item]));
    const criteria = Option.getOrElse(decodeCriteria(row.frozen_criteria_json), () => []);
    const platforms = new Set(criteria.map((criterion) => criterion.platform));
    if (
      criteria.length === 0 ||
      criteria.length !== stored.length ||
      (targetPlatforms !== undefined &&
        (platforms.size !== targetPlatforms.length ||
          ![...platforms].every((platform) => targetPlatforms.includes(platform)))) ||
      !criteria.every((criterion) => {
        const id = criterion.criterionId.trim();
        const item = byId.get(id);
        byId.delete(id);
        const expectation = criterion.expectedObservations.join("; ").trim();
        return (
          item !== undefined &&
          item.platform === criterion.platform &&
          !!criterion.stepId?.trim() &&
          item.step_id === criterion.stepId?.trim() &&
          item.title === criterion.title.trim() &&
          criterion.steps.length > 0 &&
          matchesWebSteps(criterion.platform, criterion.steps, expectation) &&
          criterion.steps.every((step) => step.trim()) &&
          criterion.expectedObservations.every((text) => text.trim()) &&
          item.expectation_text === expectation &&
          item.text_sha256 === NodeCrypto.createHash("sha256").update(expectation).digest("hex")
        );
      })
    ) {
      return yield* new FactoryIntakeError({
        reason: "invalid_input",
        message:
          "Approve the current specification in the originating chat before starting a build.",
      });
    }
    return {
      hasProjectCriterion: criteria.some((criterion) =>
        criterion.steps.includes(projectCriterionStep),
      ),
      specId: row.session_id,
      criteriaHash: row.frozen_criteria_sha256,
      intentRevision: row.intent_revision,
    };
  },
  (effect, sql) =>
    sql.withTransaction(effect).pipe(
      Effect.mapError((cause) =>
        isFactoryIntakeError(cause)
          ? cause
          : new FactoryIntakeError({
              reason: "store",
              message: "Could not verify the approved specification.",
            }),
      ),
    ),
);

export interface ManualPmPushOptions {
  readonly installationId?: string;
  readonly defaultWorkflowName?: string;
  readonly defaultWorkflowVersion?: number;
  readonly now?: () => number;
}

/**
 * C2-2 service routing PM manual push submissions through `PayloadRedactor` and
 * `IntakeStorePort.ingestBatchAtomic` using the identical N11 transactional outbox pipeline.
 */
export class ManualPmPushService extends Context.Service<
  ManualPmPushService,
  {
    readonly submit: (
      input: ManualPmPushInput,
      options?: { readonly nowMs?: number; readonly pmActorId?: string },
    ) => Effect.Effect<FactoryIntakeSubmitManualPushResult, FactoryIntakeError>;
  }
>()("t3/factory/intake/manual/ManualPmPushPlugin/ManualPmPushService") {}

const make = Effect.fn("ManualPmPushService.make")(function* (options: ManualPmPushOptions = {}) {
  const store = yield* IntakeStorePort;
  const bridge = yield* Effect.serviceOption(WorkflowExecutionBridge);
  const live = Option.isSome(bridge);
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const redactor = yield* PayloadRedactor;
  const installationId = options.installationId?.trim() || "inst-local";

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined
      ? Effect.succeed(Math.trunc(override))
      : options.now !== undefined
        ? Effect.sync(() => Math.trunc(options.now!()))
        : Clock.currentTimeMillis;

  const submit: ManualPmPushService["Service"]["submit"] = Effect.fn("ManualPmPushService.submit")(
    function* (rawInput, submitOptions) {
      const input = yield* decodeManualPmPushInput(rawInput).pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- the decode error echoes the unredacted summary; FactoryIntakeError has no cause field.
            new FactoryIntakeError({
              reason: "invalid_input",
              message:
                "Check the title, summary (up to 2,048 characters), platforms and workflow selection.",
            }),
        ),
      );
      // The outbox carries these identifiers separately from the redacted summary.
      if (
        redactIdentifier(input.clientSubmissionId).text !== input.clientSubmissionId ||
        input.targetPlatforms.some((platform) => redactIdentifier(platform).text !== platform)
      ) {
        return yield* new FactoryIntakeError({
          reason: "invalid_input",
          message:
            "Use short platform names without personal details or credentials and a valid submission ID.",
        });
      }
      let approval;
      let hasProjectCriterion = false;
      let queuedWorkflow;
      if (live) {
        if (input.requestId === undefined) {
          return yield* new FactoryIntakeError({
            reason: "invalid_input",
            message:
              "Approve the current specification in the originating chat before starting a build.",
          });
        }
        if (Option.isNone(sql) || !submitOptions?.pmActorId) {
          return yield* new FactoryIntakeError({
            reason: "not_permitted",
            message: "Reopen the original chat as the person who approved the brief.",
          });
        }
        const { hasProjectCriterion: manual, ...approved } = yield* readManualApproval(
          sql.value,
          input.projectId,
          input.requestId,
          submitOptions.pmActorId,
          input.targetPlatforms,
        );
        approval = approved;
        hasProjectCriterion = manual;
        // An accepted submission keeps its original publication across a lost reply.
        // The store still compares the actor, request and complete payload in this transaction.
        const digestPath = input.workflow ? "$.selectedWorkflowSha" : "$.defaultWorkflowSha";
        const [accepted] = yield* sql.value<NonNullable<ManualPmPushInput["workflow"]>>`
          SELECT o.workflow_name AS workflowId, o.workflow_version AS version,
            json_extract(o.payload_json, ${digestPath}) AS canonicalSha256
          FROM factory_work_items w JOIN factory_intake_outbox o
            ON o.work_item_id=w.work_item_id AND o.project_id=w.project_id AND o.idempotency_key=w.idempotency_key
          WHERE w.project_id=${input.projectId} AND w.request_id=${input.requestId}
            AND w.source='manual' AND w.trigger_kind='manual' AND w.incident_key=${input.clientSubmissionId}
            AND w.occurrence_key=${MANUAL_PM_PUSH_OCCURRENCE_KEY}
            AND json_extract(o.payload_json, ${digestPath}) IS NOT NULL
        `.pipe(Effect.mapError(publicationError));
        queuedWorkflow = accepted;
      }
      // New composers include the reviewed revision and digest in the opaque retry key.
      // Legacy clients still use plain UUIDs and bind the approval at first acceptance.
      if (input.clientSubmissionId.startsWith("brief-v1:")) {
        const prefix = approval && `brief-v1:${approval.intentRevision}:${approval.criteriaHash}:`;
        if (!prefix || !input.clientSubmissionId.startsWith(prefix)) {
          return yield* new FactoryIntakeError({
            reason: "invalid_input",
            message:
              "The approved brief changed. Refresh the brief and review the new revision before queuing.",
          });
        }
        if (!input.clientSubmissionId.slice(prefix.length).trim()) {
          return yield* new FactoryIntakeError({
            reason: "invalid_input",
            message: "The submission ID is missing. Start a new submission for this brief.",
          });
        }
      }
      const nowMs = yield* currentTimeMs(submitOptions?.nowMs);
      // Default and explicitly selected builds both bind the effective publication
      // at submission, including any project-specific canary override.
      let requirements = { needsRepository: false, needsVerification: false };
      if (!queuedWorkflow && (input.workflow || (live && input.requestId !== undefined))) {
        const workflowId =
          input.workflow?.workflowId ??
          WorkflowDefId.make(options.defaultWorkflowName?.trim() || DEFAULT_WORKFLOW_NAME);
        const delegate = Option.getOrUndefined(bridge)?.getDelegate();
        const published = delegate
          ? Option.getOrUndefined(
              yield* delegate
                .resolveEffectiveVersion(input.projectId, workflowId)
                .pipe(Effect.mapError(publicationError)),
            )
          : undefined;
        if (
          !input.requestId ||
          !published ||
          published.definition.projectId !== input.projectId ||
          published.definition.workflowId !== workflowId ||
          (input.workflow &&
            (published.definition.version !== input.workflow.version ||
              published.canonicalSha256 !== input.workflow.canonicalSha256))
        ) {
          return yield* new FactoryIntakeError({
            reason: "invalid_input",
            ...(input.workflow ? {} : { requiredWorkflowId: workflowId }),
            message: input.workflow
              ? "The selected workflow is no longer active. Refresh workflows and choose the published version again."
              : `Ask a project owner to publish ${workflowId} in Designer before queuing a build.`,
          });
        }
        requirements = yield* workflowRequirements(published, delegate?.getVersion);
        // Delivery merges a PM chat's build only through this gate, so refuse before building.
        // A workflow with no builder makes no candidate and opens no PR.
        const unshippable = requirements.needsVerification
          ? chatReleaseProblem(published.definition)
          : null;
        if (unshippable) {
          return yield* new FactoryIntakeError({
            reason: "invalid_input",
            message: input.workflow
              ? `${published.definition.name} cannot ship from a PM chat because ${unshippable}. Pick a workflow whose "review" step has a "release" gate for a gate approver or the owner, or publish a version that adds one.`
              : `The default workflow ${workflowId} cannot ship from a PM chat because ${unshippable}. Ask a project owner to publish a version whose "review" step has a "release" gate for a gate approver or the owner.`,
          });
        }
        queuedWorkflow = {
          workflowId,
          version: published.definition.version,
          canonicalSha256: published.canonicalSha256,
        };
      }
      const targets: readonly string[] = input.targetPlatforms;
      const { needsRepository, needsVerification } = requirements;

      const needsMobileVerifier =
        needsVerification && mobilePlatforms.some((platform) => targets.includes(platform));
      const binding = needsRepository
        ? yield* resolveServerProjectWorkspaceBinding(input.projectId, sql)
        : null;
      const projectOnly =
        needsVerification &&
        !needsMobileVerifier &&
        approval &&
        input.requestId &&
        Option.isSome(sql) &&
        binding?.repoPath &&
        binding.baseBranch
          ? yield* admitProjectChecks(
              sql.value,
              input.projectId,
              input.requestId,
              approval.intentRevision,
              approval.criteriaHash,
              binding.repoPath,
              binding.baseBranch,
            )
          : false;
      if (needsVerification && hasProjectCriterion && !projectOnly)
        return yield* new FactoryIntakeError({
          reason: "invalid_input",
          message: "The project type changed. Start a new request to use the current checks.",
        });
      const needsWebVerifier = needsVerification && targets.includes("web") && !projectOnly;
      const normalized = normalizeManualPmPush(input, nowMs);
      // Include the pin in the existing payload fingerprint so a retry cannot adopt a newer spec.
      const redacted = redactor.redactEvent(
        approval === undefined
          ? normalized
          : {
              ...normalized,
              rawPayload: {
                ...normalized.rawPayload,
                ...approval,
                ...(!input.workflow && queuedWorkflow ? { defaultWorkflow: queuedWorkflow } : {}),
              },
            },
      );
      const idempotencyKey = formatIntakeIdempotencyKey({
        installationId: TrimmedNonEmptyString.make(installationId),
        projectId: input.projectId,
        source: TrimmedNonEmptyString.make(MANUAL_PM_PUSH_SOURCE),
        incidentKey: input.clientSubmissionId,
        occurrenceKey: TrimmedNonEmptyString.make(MANUAL_PM_PUSH_OCCURRENCE_KEY),
        trigger: "manual",
      });

      const ingested = yield* store
        .ingestBatchAtomic({
          projectId: input.projectId,
          pluginName: MANUAL_PM_PUSH_PLUGIN_NAME,
          items: [
            {
              projectId: input.projectId,
              ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
              source: normalized.source,
              incidentKey: normalized.incidentKey,
              occurrenceKey: normalized.occurrenceKey,
              trigger: normalized.trigger,
              idempotencyKey,
              redactedSummary: redacted.redactedSummary,
              sourceRecordUrl: redacted.sourceRecordUrl,
              externalPayloadRef: redacted.externalPayloadRef,
              severity: normalized.severity,
              ...(input.kind === undefined ? {} : { kind: input.kind }),
              observedAtMs: normalized.observedAtMs,
              ...(options.defaultWorkflowName === undefined
                ? {}
                : { workflowName: options.defaultWorkflowName }),
              ...(options.defaultWorkflowVersion === undefined
                ? {}
                : { workflowVersion: options.defaultWorkflowVersion }),
              ...(queuedWorkflow
                ? {
                    workflowName: queuedWorkflow.workflowId,
                    workflowVersion: queuedWorkflow.version,
                  }
                : {}),
              outboxPayload: {
                ...(needsMobileVerifier ? { requiresMobileVerifier: true } : {}),
                ...(needsRepository ? { requiresWebVerifier: needsWebVerifier } : {}),
                ...(needsRepository ? { repositoryDigest: repositoryDigest(binding) } : {}),
                ...(!input.workflow && queuedWorkflow
                  ? {
                      defaultWorkflowSha: queuedWorkflow.canonicalSha256,
                      defaultWorkflowVersion: queuedWorkflow.version,
                    }
                  : {}),
                ...(input.workflow
                  ? {
                      selectedWorkflowSha: input.workflow.canonicalSha256,
                      selectedWorkflowVersion: input.workflow.version,
                    }
                  : {}),
                ...approval,
                ...(input.requestId === undefined
                  ? {}
                  : { requestId: input.requestId, pmThreadId: input.requestId }),
                ...(submitOptions?.pmActorId === undefined
                  ? {}
                  : { pmActorId: submitOptions.pmActorId }),
                source: MANUAL_PM_PUSH_SOURCE,
                projectId: input.projectId,
                incidentKey: input.clientSubmissionId,
                occurrenceKey: MANUAL_PM_PUSH_OCCURRENCE_KEY,
                trigger: "manual",
                severity: input.severity,
                targetPlatforms: [...input.targetPlatforms],
                redactedSummary: redacted.redactedSummary,
                externalPayloadRef: redacted.externalPayloadRef,
              },
            },
          ],
          advanceCursor: false,
          nowMs,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new FactoryIntakeError({
                reason: error.reason === "invalid_input" ? "invalid_input" : "store",
                message:
                  error.reason === "invalid_input"
                    ? "This submission could not be reused. Check the queue for the original item. Review the brief and workflow before starting a new submission."
                    : "Queue status is unknown. Check the queue or retry without editing the draft.",
              }),
          ),
        );

      // Live submissions share the enqueue transaction. A refusal rolls back both the
      // new item and its outbox row, while an accepted retry needs no new setup.
      if (ingested.createdCount > 0 && needsRepository) {
        if (needsMobileVerifier) yield* requireMobileVerifiers(input.projectId, targets, sql);
        if (needsWebVerifier) yield* requireWebVerifier(input.projectId, sql);
        if (!(yield* repositoryReady(binding))) {
          return yield* new FactoryIntakeError({
            reason: "repository_required",
            message:
              "Ask a project owner to check Board → Project setup → Project folder and branch before queuing.",
          });
        }
      }

      const workItem = ingested.workItems[0];
      if (workItem === undefined) {
        return yield* new FactoryIntakeError({
          reason: "store",
          message: "Manual PM push ingestion produced no work item.",
        });
      }

      return {
        workItem,
        deduplicated: ingested.deduplicatedCount > 0,
      } satisfies FactoryIntakeSubmitManualPushResult;
    },
  );

  return ManualPmPushService.of({
    submit: Effect.fn("ManualPmPushService.enqueue")((input, submitOptions) => {
      const effect = submit(input, submitOptions);
      if (!live || input.requestId === undefined || Option.isNone(sql)) return effect;
      return sql.value.withTransaction(effect).pipe(
        Effect.mapError((cause) =>
          isFactoryIntakeError(cause)
            ? cause
            : new FactoryIntakeError({
                reason: "store",
                message: "Failed to queue the approved specification.",
              }),
        ),
      );
    }),
  });
});

export const layerWith = (
  options?: ManualPmPushOptions,
): Layer.Layer<ManualPmPushService, never, IntakeStorePort | PayloadRedactor> =>
  Layer.effect(ManualPmPushService, make(options));

export const layer: Layer.Layer<ManualPmPushService, never, IntakeStorePort | PayloadRedactor> =
  layerWith();
