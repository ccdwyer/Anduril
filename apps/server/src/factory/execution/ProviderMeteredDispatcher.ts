import {
  REVIEW_STARTED,
  WAIT_FOR_TICKET,
  CHECK_NOT_PASSED,
  ticketCheck,
  SEPARATE_TICKETS,
  reviewInput,
  readReview,
  saveReview,
  type Outcome,
} from "./ReviewOutcome.ts";
import {
  REVIEW_NODE_ID,
  REVIEW_EDIT_WARNING,
  starterReview,
} from "@t3tools/shared/factoryWorkflowProposals";
import { canonicalDefinitionSha256 } from "../authoring/registry/CanonicalSerializer.ts";
import { readInstalledControlMode } from "../steering/FactoryDrainControl.ts";
import { buildsDecision, REVIEW_SWITCH_UNREADABLE } from "./BuildsSwitch.ts";
// oxlint-disable effecttsgo/node-builtin-import -- Uses node:crypto for deterministic dispatch and settlement keys.
import * as NodeCrypto from "node:crypto";

import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { FactoryAuthoringError } from "@t3tools/contracts/factoryAuthoring";
import { FactoryExecutionSettleDetail } from "@t3tools/contracts/factoryExecution";
import { SlotId } from "@t3tools/contracts/factoryFleet";
import { FactoryIntakeError } from "@t3tools/contracts/factoryIntake";
import { FactoryModelPrice } from "@t3tools/contracts/factoryPlugins";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { ProviderOptionSelections } from "@t3tools/contracts/model";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { LeasePort } from "../fleet/leases/LeasePort.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { WorkerRegistryPort } from "../fleet/registry/WorkerRegistryPort.ts";
import { chatRunDenial } from "../intake/ChatExecutionAccess.ts";
import type { WorkflowExecutionDelegate } from "../workflows/WorkflowStarterPort.ts";
import { applyBuilderPatch } from "../distributed/ApplyBuilderPatch.ts";
import { BudgetEnforcementPort } from "../org/budgets/BudgetEnforcementPort.ts";
import {
  requireMobileVerifiers,
  requiresCandidateVerification,
  requireWebVerifier,
  webVerifierRefusals,
} from "../intake/manual/ManualPmPushPlugin.ts";
import { type StepHandler, StepFailed } from "../interpreter/ControlFlowExecutor.ts";
import { checkDetachedBudget, detachedBudgetRefusal } from "../workflows/DetachedTaskBudget.ts";
import { checkProjectBuildTool } from "../roles/ProjectReadiness.ts";
import { projectAdmissionBase } from "./ProjectJudgment.ts";
import { isolationAvailable, isolationProblem } from "../verification/CandidateIsolation.ts";
import { checkWebBrowser } from "../../project/WebCheckBrowser.ts";
import { readSavedBuilderModel } from "./BuilderModel.ts";
import { defaultModelUnsetMessage } from "./MemberProviders.ts";
import {
  BUILDER_QUESTION_LOST,
  BUILDER_THREAD_DELETED,
  RESTART_LIMIT,
} from "./FactoryThreadGuards.ts";
import {
  ExecutionLedgerStore,
  isExecutionStopped,
  matchesWorkflowDefinition,
  OWNER_SETTLED,
  type DispatchOutboxRecord,
  type DispatchResolutionRecord,
  type ExecutionProviderFamily,
  type PricingSource,
  type TerminalDispatchStatus,
} from "./ExecutionLedgerStore.ts";
import {
  DEFAULT_REPAIR_PROMPT_MAX_CHARS,
  buildSchemaRepairPrompt,
  validateStepOutputWithSchema,
} from "./StepOutputContract.ts";
import type { PromptTemplateResolverPort } from "../steering/templates/promptTemplates.ts";
import { resolveServerProjectWorkspaceBinding } from "./ProjectWorkspaceBinding.ts";
import { readLessonsForRun } from "../improvement/lessons/LessonPrompt.ts";
import { readBuilderRepoInstructions } from "../builder/BuilderIsolation.ts";
import { DecisionRetrievalPort } from "../memory/DecisionRetrievalPort.ts";
import {
  readBuilderDecisions,
  renderBuilderReference,
  renderWorkflowStepPrompt,
} from "./WorkflowStepPrompt.ts";
import {
  runGit,
  streamGitRecords,
  WorktreeSessionCoordinator,
} from "./WorktreeSessionCoordinator.ts";
import {
  countRepairRounds,
  DEFAULT_MAX_REPAIR_ROUNDS,
  repairLimitRefusal,
} from "./RepairRounds.ts";
import {
  ANSWER_LIMIT_MS,
  continuedSince,
  DEFAULT_TURN_TIMEOUT_MS,
  NO_SPANS,
  pausedMs,
  readStepLimit,
  readTurnSpans,
  turnClock,
} from "./TurnTimeLimit.ts";
import {
  LOCAL_COORDINATOR_PAUSED,
  LOCAL_COORDINATOR_WORKER_ID,
  ensureLocalCoordinator,
} from "./LocalCoordinatorWorker.ts";

const SUPPORTED_EXECUTION_PROVIDERS = ["claude", "codex", "grok", "gemini"] as const;
export type SupportedExecutionProvider = (typeof SUPPORTED_EXECUTION_PROVIDERS)[number];

const TARIFF_TABLE_VERSION = "2026-12-19-v2";

const rate = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const ProviderModelTariffSchema = Schema.Struct({
  providerFamily: Schema.Literals(SUPPORTED_EXECUTION_PROVIDERS),
  modelPrefix: Schema.NonEmptyString,
  inputUsdPer1M: rate,
  outputUsdPer1M: rate,
  cachedInputUsdPer1M: rate,
  fallbackTurnEstimateUsd: rate,
});
export type ProviderModelTariff = typeof ProviderModelTariffSchema.Type;
const decodeStepOptions = Schema.decodeUnknownOption(ProviderOptionSelections);
const isTariff = Schema.is(ProviderModelTariffSchema);
const isSavedTariff = Schema.is(
  Schema.Struct({
    ...ProviderModelTariffSchema.fields,
    tariffVersion: Schema.NonEmptyString,
  }),
);

// For a turn without usage, charge 11,000 uncached input and 11,000 output
// tokens, rounded up to cents. This also covers the previous 1/96 owner rate.
const fallbackTurnEstimateUsd = (input: number, output: number) =>
  Math.ceil(((input + output) * 11_000) / 10_000) / 100;

/**
 * Pinned fallback tariff table for all 4 execution providers (`claude`, `codex`, `grok`, `gemini`).
 * Covers current model generations across each family while keeping unknown arbitrary models fail-closed.
 * Used whenever the provider transport does not emit authoritative `providerReportedCostUsd`.
 */
const pinnedPrices: ReadonlyArray<Omit<ProviderModelTariff, "fallbackTurnEstimateUsd">> = [
  // Anthropic Claude
  ...[
    "claude-opus-4-5",
    "claude-opus-4-6",
    "claude-opus-4-7",
    "claude-opus-4-8",
    "claude-opus-5",
  ].map((modelPrefix) => ({
    providerFamily: "claude" as const,
    modelPrefix,
    inputUsdPer1M: 5,
    outputUsdPer1M: 25,
    cachedInputUsdPer1M: 0.5,
  })),
  {
    providerFamily: "claude",
    modelPrefix: "claude-haiku-4-5",
    inputUsdPer1M: 1,
    outputUsdPer1M: 5,
    cachedInputUsdPer1M: 0.1,
  },
  {
    providerFamily: "claude",
    modelPrefix: "claude-sonnet-5",
    inputUsdPer1M: 2,
    outputUsdPer1M: 10,
    cachedInputUsdPer1M: 0.2,
  },
  {
    providerFamily: "claude",
    modelPrefix: "claude-sonnet-5-5",
    inputUsdPer1M: 2,
    outputUsdPer1M: 10,
    cachedInputUsdPer1M: 0.1,
  },
  {
    providerFamily: "claude",
    modelPrefix: "claude-fable-5-2",
    inputUsdPer1M: 8,
    outputUsdPer1M: 40,
    cachedInputUsdPer1M: 0.2,
  },
  {
    providerFamily: "claude",
    modelPrefix: "claude-fable-5-1",
    inputUsdPer1M: 10,
    outputUsdPer1M: 50,
    cachedInputUsdPer1M: 0.25,
  },
  {
    providerFamily: "claude",
    modelPrefix: "claude-opus-5-5",
    inputUsdPer1M: 4,
    outputUsdPer1M: 20,
    cachedInputUsdPer1M: 0.2,
  },
  {
    providerFamily: "claude",
    modelPrefix: "claude-opus-4",
    inputUsdPer1M: 15.0,
    outputUsdPer1M: 75.0,
    cachedInputUsdPer1M: 1.5,
  },
  {
    providerFamily: "claude",
    modelPrefix: "claude-opus-",
    inputUsdPer1M: 15.0,
    outputUsdPer1M: 75.0,
    cachedInputUsdPer1M: 1.5,
  },
  {
    providerFamily: "claude",
    modelPrefix: "claude-sonnet-",
    inputUsdPer1M: 3.0,
    outputUsdPer1M: 15.0,
    cachedInputUsdPer1M: 0.3,
  },
  {
    providerFamily: "claude",
    modelPrefix: "claude-haiku-",
    inputUsdPer1M: 0.8,
    outputUsdPer1M: 4.0,
    cachedInputUsdPer1M: 0.08,
  },
  // OpenAI Codex (ChatGPT)
  {
    providerFamily: "codex",
    modelPrefix: "gpt-6.3-astra",
    inputUsdPer1M: 8,
    outputUsdPer1M: 40,
    cachedInputUsdPer1M: 0.4,
  },
  {
    providerFamily: "codex",
    modelPrefix: "gpt-6.2-astra",
    inputUsdPer1M: 8,
    outputUsdPer1M: 40,
    cachedInputUsdPer1M: 0.4,
  },
  {
    providerFamily: "codex",
    modelPrefix: "gpt-6-astra",
    inputUsdPer1M: 10,
    outputUsdPer1M: 50,
    cachedInputUsdPer1M: 1,
  },
  {
    providerFamily: "codex",
    modelPrefix: "gpt-5.3-codex",
    inputUsdPer1M: 1.75,
    outputUsdPer1M: 14,
    cachedInputUsdPer1M: 0.175,
  },
  {
    providerFamily: "codex",
    modelPrefix: "gpt-5-codex",
    inputUsdPer1M: 1.25,
    outputUsdPer1M: 10,
    cachedInputUsdPer1M: 0.125,
  },
  {
    providerFamily: "codex",
    modelPrefix: "gpt-5.",
    inputUsdPer1M: 1.5,
    outputUsdPer1M: 10.0,
    cachedInputUsdPer1M: 0.25,
  },
  {
    providerFamily: "codex",
    modelPrefix: "gpt-5",
    inputUsdPer1M: 1.25,
    outputUsdPer1M: 10.0,
    cachedInputUsdPer1M: 0.125,
  },
  // xAI Grok
  {
    providerFamily: "grok",
    modelPrefix: "grok-4.7",
    inputUsdPer1M: 2,
    outputUsdPer1M: 6,
    cachedInputUsdPer1M: 0.5,
  },
  {
    providerFamily: "grok",
    modelPrefix: "grok-4",
    inputUsdPer1M: 3.0,
    outputUsdPer1M: 15.0,
    cachedInputUsdPer1M: 0.75,
  },
  {
    providerFamily: "grok",
    modelPrefix: "grok-code",
    inputUsdPer1M: 0.5,
    outputUsdPer1M: 2.0,
    cachedInputUsdPer1M: 0.125,
  },
  {
    providerFamily: "grok",
    modelPrefix: "grok-",
    inputUsdPer1M: 3.0,
    outputUsdPer1M: 15.0,
    cachedInputUsdPer1M: 0.75,
  },
  // Google Gemini
  {
    providerFamily: "gemini",
    modelPrefix: "gemini-4-neon",
    inputUsdPer1M: 3,
    outputUsdPer1M: 15,
    cachedInputUsdPer1M: 0.15,
  },
  {
    providerFamily: "gemini",
    modelPrefix: "gemini-4-",
    inputUsdPer1M: 2.5,
    outputUsdPer1M: 15.0,
    cachedInputUsdPer1M: 0.625,
  },
  {
    providerFamily: "gemini",
    modelPrefix: "gemini-3-pro",
    inputUsdPer1M: 2.0,
    outputUsdPer1M: 12.0,
    cachedInputUsdPer1M: 0.5,
  },
  {
    providerFamily: "gemini",
    modelPrefix: "gemini-3-",
    inputUsdPer1M: 1.5,
    outputUsdPer1M: 10.0,
    cachedInputUsdPer1M: 0.375,
  },
  {
    providerFamily: "gemini",
    modelPrefix: "gemini-2.5-pro",
    inputUsdPer1M: 1.25,
    outputUsdPer1M: 10.0,
    cachedInputUsdPer1M: 0.125,
  },
  {
    providerFamily: "gemini",
    modelPrefix: "gemini-2.5-flash",
    inputUsdPer1M: 0.3,
    outputUsdPer1M: 2.5,
    cachedInputUsdPer1M: 0.03,
  },
];

const PINNED_PROVIDER_TARIFFS = pinnedPrices.map((price) => ({
  ...price,
  fallbackTurnEstimateUsd: fallbackTurnEstimateUsd(price.inputUsdPer1M, price.outputUsdPer1M),
}));

type TokenCounts = {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
};

export interface TurnTokenUsage extends TokenCounts {
  readonly cancelledBeforePickup?: true;
  /** These counts are already included in the totals. Only estimate the shortfall. */
  readonly partialTurns?: ReadonlyArray<TokenCounts>;
  readonly unmeasuredTurns?: number;
  /** Of `unmeasuredTurns`: segments whose provider ran subagents without reporting their usage. */
  readonly unreportedSubagentTurns?: number;
  readonly providerReportedCostUsd?: number | null;
}

export interface ResolvedTurnPricing {
  readonly costUsd: number | null;
  readonly pricingSource: PricingSource;
  readonly tariffVersion: string;
}

export const lookupModelTariff = (
  providerFamily: SupportedExecutionProvider,
  model: string,
  extraTariffs?: ReadonlyArray<ProviderModelTariff>,
): ProviderModelTariff | null => {
  const normalized = model.trim().toLowerCase();
  const candidates = [...(extraTariffs ?? []), ...PINNED_PROVIDER_TARIFFS]
    .filter((entry) => entry.providerFamily === providerFamily)
    .toSorted((a, b) => b.modelPrefix.length - a.modelPrefix.length);
  for (const entry of candidates) {
    const prefix = entry.modelPrefix.toLowerCase();
    if (!normalized.startsWith(prefix)) continue;
    if (extraTariffs?.includes(entry)) return entry;
    // Built-in model names must end at a version or variant boundary. A near
    // miss on the longest name must not fall through to a cheaper family rate.
    const variant = normalized.slice(prefix.length);
    const suffix = providerFamily === "claude" ? variant.replace(/\[1m\]$/, "") : variant;
    if (providerFamily === "claude" && (suffix.includes("[") || suffix.includes("]"))) return null;
    // Gemini's family rates already name the generation (e.g. gemini-3-flash).
    if (prefix.endsWith("-") && providerFamily === "gemini") return suffix ? entry : null;
    if (prefix.endsWith("-") || prefix.endsWith("."))
      return /^\d+(?:[.-].+|\[1m\])?$/.test(suffix) ? entry : null;
    return !suffix || /^(?:-.|\.\d)/.test(suffix) ? entry : null;
  }
  return null;
};

const isPrice = Schema.is(FactoryModelPrice);
export const readModelPrices = Effect.fn("ProviderMeteredDispatcher.readModelPrices")(function* (
  sql: SqlClient.SqlClient,
  only?: { providerFamily: SupportedExecutionProvider; model: string },
) {
  const [table] =
    yield* sql`SELECT 1 FROM sqlite_master WHERE type='table' AND name='factory_model_prices'`;
  if (!table) return [];
  const filter = only ? sql`WHERE provider=${only.providerFamily} AND model=${only.model}` : sql``;
  return yield* sql<{
    provider: string;
    model: string;
    input: number;
    cached: number;
    output: number;
    override_builtin: number;
    updated_at_ms: number;
  }>`SELECT * FROM factory_model_prices ${filter}`;
});

export const modelPricing = (
  providerFamily: SupportedExecutionProvider,
  model: string,
  prices: Effect.Success<ReturnType<typeof readModelPrices>>,
  extra?: ReadonlyArray<ProviderModelTariff>,
) => {
  const builtIn = lookupModelTariff(providerFamily, model, extra);
  const row = prices.find((p) => p.provider === providerFamily && p.model === model);
  const supplied = row && {
    inputUsdPer1M: row.input,
    cachedInputUsdPer1M: row.cached,
    outputUsdPer1M: row.output,
    updatedAtMs: row.updated_at_ms,
    overrideBuiltIn: row.override_builtin === 1,
  };
  if (!supplied || (builtIn && !supplied.overrideBuiltIn))
    return { tariff: builtIn, builtIn, supplied, version: TARIFF_TABLE_VERSION };
  const tariff =
    isPrice(supplied) && supplied.cachedInputUsdPer1M <= supplied.inputUsdPer1M
      ? {
          providerFamily,
          modelPrefix: model,
          inputUsdPer1M: row.input,
          cachedInputUsdPer1M: row.cached,
          outputUsdPer1M: row.output,
          fallbackTurnEstimateUsd: fallbackTurnEstimateUsd(row.input, row.output),
        }
      : null;
  return { tariff, builtIn, supplied, version: `administrator-${supplied.updatedAtMs}` };
};

// Settle at BudgetTracker's six-decimal precision. Keep nearest-microdollar rounding,
// but a positive charge must debit at least one microdollar. Explicit zero stays free.
const settlementUsd = (usd: number): number | null => {
  const micros = Math.round(usd * 1_000_000);
  if (usd < 0 || !Number.isSafeInteger(micros)) return null;
  return usd > 0 ? Math.max(1, micros) / 1_000_000 : 0;
};

const resolveTurnPricing = (input: {
  readonly providerFamily: SupportedExecutionProvider;
  readonly model: string;
  readonly usage?: TurnTokenUsage | null;
  readonly savedTariff: Schema.Json | undefined;
  readonly extraTariffs?: ReadonlyArray<ProviderModelTariff>;
}): ResolvedTurnPricing => {
  const saved = isSavedTariff(input.savedTariff) ? input.savedTariff : undefined;
  const tariffVersion = saved?.tariffVersion ?? TARIFF_TABLE_VERSION;
  const reported = input.usage?.providerReportedCostUsd;
  const reportedUsd = typeof reported === "number" ? settlementUsd(reported) : null;
  if (reportedUsd !== null) {
    return {
      costUsd: reportedUsd,
      pricingSource: "provider_reported",
      tariffVersion,
    };
  }
  // Only rows created before tariff snapshots may fall back to the current table.
  const tariff =
    input.savedTariff === undefined
      ? lookupModelTariff(input.providerFamily, input.model, input.extraTariffs)
      : saved;
  if (
    !tariff ||
    tariff.providerFamily !== input.providerFamily ||
    !input.model.trim().toLowerCase().startsWith(tariff.modelPrefix.toLowerCase())
  ) {
    return {
      costUsd: null,
      pricingSource: "unknown",
      tariffVersion,
    };
  }
  if (!input.usage || !validTokenCounts(input.usage)) {
    return {
      costUsd: settlementUsd(tariff.fallbackTurnEstimateUsd),
      pricingSource: "tariff_estimate",
      tariffVersion,
    };
  }
  const price = ({ inputTokens, outputTokens, cachedInputTokens = 0 }: TokenCounts) =>
    ((inputTokens - cachedInputTokens) / 1_000_000) * tariff.inputUsdPer1M +
    (cachedInputTokens / 1_000_000) * tariff.cachedInputUsdPer1M +
    (outputTokens / 1_000_000) * tariff.outputUsdPer1M;
  let rawCost =
    price(input.usage) + (input.usage.unmeasuredTurns ?? 0) * tariff.fallbackTurnEstimateUsd;
  for (const partial of input.usage.partialTurns ?? []) {
    rawCost += Math.max(0, tariff.fallbackTurnEstimateUsd - price(partial));
  }
  return {
    costUsd: settlementUsd(rawCost),
    pricingSource: "tariff_estimate",
    tariffVersion,
  };
};

export class AgentTurnTransportError extends Schema.TaggedError<AgentTurnTransportError>()(
  "AgentTurnTransportError",
  {
    reason: Schema.Literals(["provider_error", "interrupted", "invalid_input"]),
    message: Schema.String,
    reviewRefused: Schema.optionalKey(Schema.Literal(true)),
    rejectedBeforeLaunch: Schema.optional(
      Schema.Literals([
        "workspace_not_leased",
        "provider_failed",
        "effort_unavailable",
        "budget_cap_reached",
        "frozen",
        "step_stopped",
        "task_limit_reached",
        "budget_error",
        "builds_disabled",
      ]),
    ),
    threadId: Schema.optional(Schema.String),
    turnId: Schema.optional(Schema.String),
    usage: Schema.optional(Schema.Unknown),
    /** Why the turn's outcome and cost cannot be known, and what the owner does, in plain words. */
    unresolvedReason: Schema.optional(Schema.String),
  },
) {}

export interface AgentTurnDispatchRequest {
  /** Run after asynchronous route checks, immediately before issuing the command. */
  readonly verifyLaunch?: Effect.Effect<void, AgentTurnTransportError>;
  /** Check the continuation after Git setup and before the final lease and budget check. */
  readonly verifyContinuation?: (
    verifyThread: Effect.Effect<void, AgentTurnTransportError>,
  ) => Effect.Effect<void, AgentTurnTransportError>;
  /** Opaque lifetime of one preflight and launch, never a persisted dispatch identity. */
  readonly preparationKey?: object;
  readonly providerInstanceId?: string;
  /** Persist transport acceptance before waiting for a provider result. */
  readonly onAccepted?: (
    threadId: string,
    turnId: string,
  ) => Effect.Effect<void, AgentTurnTransportError>;
  /** Whether an interrupted wait ended because the turn used up its working time. */
  readonly timeLimitReached?: () => boolean;
  readonly dispatchId: string;
  readonly correlationId: string;
  readonly projectId: string;
  readonly requestId: string;
  readonly nodeId: string;
  readonly stepId: string;
  readonly attemptId: string;
  readonly providerFamily: SupportedExecutionProvider;
  readonly model: string;
  readonly effort?: string | undefined;
  readonly prompt: string;
  readonly workspacePath?: string | null;
  readonly threadId?: string | null;
  readonly timeoutMs: number;
  readonly role?: string | null;
}

export interface AgentTurnDispatchResult {
  readonly completedAtMs?: number;
  readonly threadId: string;
  readonly turnId: string;
  readonly text: string;
  readonly status: "completed" | "failed" | "interrupted" | "timed_out";
  readonly usage?: TurnTokenUsage | null;
  readonly errorMessage?: string | null;
}

/**
 * Pluggable live agent turn transport port.
 * Wave 2 binds this to `WorkflowAgentThreads` / orchestration-v2; unit tests inject deterministic mocks.
 */
export interface AgentTransport {
  readonly opinion?: AgentTransport;
  readonly opinionDisabled?: true;
  readonly hasRemoteReviewer?: (projectId: string) => boolean;
  /** Reject invalid routes before reserving budget. Readback bypasses new dispatch policy. */
  readonly preflight?: (
    request: AgentTurnDispatchRequest,
  ) => Effect.Effect<void | { readonly providerInstanceId: string }, AgentTurnTransportError>;
  /** Every route awaits verifyLaunch before sending a provider command or queueing a job. */
  readonly verifiesLaunch?: boolean;
  /** Private patch data is fetched only for a settled builder receipt under a workflow lease. */
  readonly loadBuilderPatch?: (receipt: {
    readonly dispatchId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly correlationId: string;
    readonly projectId: string;
    readonly requestId: string;
    readonly text: string;
  }) => Effect.Effect<
    { readonly revision: string; readonly patch: string },
    AgentTurnTransportError
  >;
  /** Resolve a crash between launch and acceptance using the deterministic user message. */
  readonly findReservation?: (
    record: DispatchOutboxRecord,
  ) => Effect.Effect<
    { readonly threadId: string; readonly turnId: string } | null,
    AgentTurnTransportError
  >;
  /** Read a previously accepted turn without launching, interrupting or sending anything. */
  readonly readAcceptedTurn?: (
    projectId: string,
    threadId: string,
    turnId: string,
    expected?: Pick<
      DispatchOutboxRecord,
      "dispatchId" | "correlationId" | "stepId" | "model" | "providerInstanceId"
    >,
  ) => Effect.Effect<AgentTurnDispatchResult | null, AgentTurnTransportError>;
  /** Stop an accepted turn that no wait watches any more. The same key stops it only once. */
  readonly stopAcceptedTurn?: (
    record: Pick<DispatchOutboxRecord, "dispatchId"> & {
      readonly projectId: string;
      readonly threadId: string;
      readonly turnId: string;
    },
    key: string,
    /** The step's working time is used up, rather than an answer overdue. */
    timeLimit: boolean,
  ) => Effect.Effect<void>;
  readonly dispatchTurn: (
    request: AgentTurnDispatchRequest,
  ) => Effect.Effect<AgentTurnDispatchResult, AgentTurnTransportError>;
}
export class AgentTurnTransportPort extends Context.Service<
  AgentTurnTransportPort,
  AgentTransport
>()("t3/factory/execution/ProviderMeteredDispatcher/AgentTurnTransportPort") {}

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export class ProviderDispatchError extends Schema.TaggedError<ProviderDispatchError>()(
  "ProviderDispatchError",
  {
    reason: Schema.Literals([
      "unsupported_provider",
      "pricing_unknown",
      "effort_unavailable",
      "budget_cap_reached",
      "frozen",
      "step_stopped",
      "workspace_not_leased",
      "timed_out",
      "interrupted",
      "provider_failed",
      "outcome_unknown",
      "output_contract_failed",
      "ledger_error",
      "budget_error",
      "task_limit_reached",
      "builds_disabled",
    ]),
    message: Schema.String,
    dispatchId: Schema.optional(Schema.String),
    reviewRefused: Schema.optionalKey(Schema.Literal(true)),
    debitPending: Schema.optional(Schema.Literal(true)),
  },
) {}

// Settled at zero because no provider turn started: cancelled before pickup, or a refused snapshot.
const neverRan = ({ usage }: DispatchOutboxRecord) =>
  typeof usage === "object" &&
  usage !== null &&
  "cancelledBeforePickup" in usage &&
  usage.cancelledBeforePickup === true;
const nothingCharged = (message: string) =>
  message.endsWith("Nothing was charged.")
    ? message
    : `${message} No turn was sent, so nothing was charged.`;

/**
 * What a refusal means for its step. A settled receipt replays on every retry of its attempt, and a
 * missing tariff or provider needs an operator, so those fail the step; holds wait for
 * reconciliation or an operator; lease, stop and storage errors are worth retrying.
 */
export const stepRefusalOutcome = (
  reason: ProviderDispatchError["reason"],
): "fail" | "hold" | "retry" => {
  switch (reason) {
    case "unsupported_provider":
    case "pricing_unknown":
    case "interrupted":
    case "timed_out":
    case "provider_failed":
    case "output_contract_failed":
    case "task_limit_reached":
    // Builds were switched off: nothing retries or waits, and the step says so.
    case "builds_disabled":
      return "fail";
    case "effort_unavailable":
    case "outcome_unknown":
    case "budget_cap_reached":
    case "frozen":
      return "hold";
    case "step_stopped":
    case "workspace_not_leased":
    case "ledger_error":
    case "budget_error":
      return "retry";
  }
};

export interface DispatchMeteredStepInput<A = Schema.Json, I = unknown> {
  readonly verifyLease?: Effect.Effect<void, { readonly message: string }>;
  readonly verifyWorkspace?: Effect.Effect<unknown, { readonly message: string }>;
  readonly correlationId: string;
  readonly projectId: ProjectId;
  readonly requestId: FactoryRequestId;
  readonly nodeId: string;
  readonly stepId: string;
  readonly attemptId: string;
  readonly providerFamily: ExecutionProviderFamily;
  readonly model: string;
  readonly effort?: string | undefined;
  readonly prompt: string;
  /**
   * Background sent after the prompt: repo instructions, decisions. It is read again on every
   * resume and kept out of the attempt's input digest, so a changed decision is never resent.
   */
  readonly reference?: string;
  readonly workspacePath?: string | null;
  readonly threadId?: string | null;
  readonly role?: string | null;
  readonly timeoutMs?: number;
  readonly outputSchema?: Schema.Codec<A, I, never, never>;
  readonly outputSchemaDescription?: string;
  readonly allowBareJson?: boolean;
  readonly maxRepairPromptChars?: number;
  readonly extraTariffs?: ReadonlyArray<ProviderModelTariff>;
}

export interface MeteredStepResult<A = Schema.Json> {
  readonly dispatchId: string;
  readonly repairDispatchId: string | null;
  readonly providerFamily: SupportedExecutionProvider;
  readonly model: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly text: string;
  readonly structuredOutput: A;
  readonly turnsUsed: number;
  readonly durationMs: number;
  readonly costUsd: number;
  readonly pricingSource: PricingSource;
  readonly repaired: boolean;
}

export interface ProviderMeteredDispatcherOptions {
  readonly defaultTimeoutMs?: number;
  /** Rounds of review or verifier findings before builder turns stop; else the env setting. */
  readonly maxRepairRounds?: number;
  readonly extraTariffs?: ReadonlyArray<ProviderModelTariff>;
  readonly now?: () => number;
}

export class VerifierSetupHold extends FactoryAuthoringError.extend<VerifierSetupHold>(
  "VerifierSetupHold",
)({
  verifierHold: FactoryIntakeError,
}) {
  static fromRefusal(verifierHold: FactoryIntakeError) {
    return new VerifierSetupHold({ reason: "store", message: verifierHold.message, verifierHold });
  }
}

/** Why a project owner cannot settle a turn yet. Each refusal names what still answers for it. */
export class DispatchSettleRefused extends Schema.TaggedError<DispatchSettleRefused>()(
  "DispatchSettleRefused",
  {
    refusal: Schema.Literals(["active", "readback_available", "not_unresolved", "pricing_unknown"]),
    message: Schema.String,
    detail: Schema.optional(FactoryExecutionSettleDetail),
  },
) {}

export interface SettleUnresolvedDispatchInput {
  readonly dispatchId: string;
  readonly actorId: string;
  readonly reason: string;
}

export class DispatchHold extends FactoryAuthoringError.extend<DispatchHold>("DispatchHold")({
  dispatchHold: Schema.Literals(["budget_cap_reached", "frozen", "reconciling"]),
}) {}

export interface InterpreterStepHookOptions {
  readonly getVersion?: WorkflowExecutionDelegate["getVersion"];
  readonly templateResolver?: PromptTemplateResolverPort["Service"];
  readonly defaultProviderFamily: SupportedExecutionProvider | null;
  readonly defaultModel: string;
  readonly defaultTimeoutMs?: number;
  readonly resolveWorkspacePath?: (runId: string) => Effect.Effect<string | null>;
  /** Fail closed (`workspace_not_leased`) if no isolated worktree is leased (default: true). */
  readonly requireLeasedWorkspace?: boolean;
  readonly worktreeCoordinator?: WorktreeSessionCoordinator["Service"];
  readonly leasePort?: LeasePort["Service"];
  readonly workerRegistry?: WorkerRegistryPort["Service"];
  readonly defaultWorktreeRoot?: string;
  readonly defaultBaseRef?: string;
  readonly defaultRepoPath?: string;
}

export interface UnresolvedDispatchPricing {
  readonly providerFamily: string;
  readonly model: string;
  readonly tariff?: Schema.Json | undefined;
}

export class ProviderMeteredDispatcher extends Context.Service<
  ProviderMeteredDispatcher,
  {
    readonly reconcileDispatches: () => Effect.Effect<void, ProviderDispatchError>;
    readonly isDispatchActive: (dispatchId: string) => boolean;
    /** Owner-only last resort: charge the pinned estimate once for a turn no receipt can settle. */
    readonly settleUnresolvedDispatch: (
      input: SettleUnresolvedDispatchInput,
    ) => Effect.Effect<DispatchResolutionRecord, ProviderDispatchError | DispatchSettleRefused>;
    /** What that settle charges at the turn's pinned tariff; null when none is pinned. */
    readonly estimateUnresolvedDispatch: (record: UnresolvedDispatchPricing) => number | null;
    readonly dispatchStep: <A = Schema.Json, I = unknown>(
      input: DispatchMeteredStepInput<A, I>,
    ) => Effect.Effect<MeteredStepResult<A>, ProviderDispatchError>;
    readonly makeInterpreterStepHook: (options: InterpreterStepHookOptions) => StepHandler;
  }
>()("t3/factory/execution/ProviderMeteredDispatcher") {}

const isSupportedProvider = (value: string): value is SupportedExecutionProvider =>
  (SUPPORTED_EXECUTION_PROVIDERS as ReadonlyArray<string>).includes(value);

const unsupportedProviderMessage = (provider: string) =>
  `Factory cannot run steps on "${provider}". Ask the server administrator to choose one of: ${SUPPORTED_EXECUTION_PROVIDERS.join(", ")}, then start again.`;

const validTokenCounts = (usage: TurnTokenUsage) => {
  const cached = usage.cachedInputTokens ?? 0;
  return (
    [
      usage.inputTokens,
      usage.outputTokens,
      cached,
      usage.unmeasuredTurns ?? 0,
      usage.unreportedSubagentTurns ?? 0,
    ].every((count) => Number.isSafeInteger(count) && count >= 0) &&
    (usage.unreportedSubagentTurns ?? 0) <= (usage.unmeasuredTurns ?? 0) &&
    cached <= usage.inputTokens &&
    (usage.partialTurns ?? []).every(validTokenCounts)
  );
};

const pendingOutcome = (dispatchId: string, detail: string) =>
  new ProviderDispatchError({
    reason: "outcome_unknown",
    dispatchId,
    message: `${detail} Outcome and cost for ${dispatchId} are unconfirmed. Reconcile this dispatch before starting another attempt.`,
  });

const unresolvedOutcome = (
  dispatchId: string,
  error: { readonly unresolvedReason?: string | undefined },
  detail: string,
) =>
  error.unresolvedReason === undefined
    ? pendingOutcome(dispatchId, detail)
    : new ProviderDispatchError({
        reason: "outcome_unknown",
        dispatchId,
        message: error.unresolvedReason,
      });

const make = Effect.fn("ProviderMeteredDispatcher.make")(function* (
  options: ProviderMeteredDispatcherOptions,
  ambientSql: Option.Option<SqlClient.SqlClient>,
) {
  const ledger = yield* ExecutionLedgerStore;
  const budget = yield* BudgetEnforcementPort;
  const transport = yield* AgentTurnTransportPort;
  const projectRoles = yield* Effect.serviceOption(ProjectRolePort);
  const ambientWorktreeOpt = yield* Effect.serviceOption(WorktreeSessionCoordinator);
  const ambientLeaseOpt = yield* Effect.serviceOption(LeasePort);
  const ambientWorkerRegistryOpt = yield* Effect.serviceOption(WorkerRegistryPort);
  const decisionMemory = yield* Effect.serviceOption(DecisionRetrievalPort);
  const maxRepairRounds =
    options.maxRepairRounds ??
    (yield* Config.Int("T3CODE_FACTORY_MAX_REPAIR_ROUNDS").pipe(
      Config.withDefault(DEFAULT_MAX_REPAIR_ROUNDS),
      Effect.filterOrFail(
        (rounds) => rounds >= 1,
        (rounds) => `T3CODE_FACTORY_MAX_REPAIR_ROUNDS is ${rounds}; it must be at least 1`,
      ),
      Effect.catch((cause) =>
        Effect.logWarning("factory.execution.max-repair-rounds-invalid", { cause }).pipe(
          Effect.as(DEFAULT_MAX_REPAIR_ROUNDS),
        ),
      ),
    ));

  const defaultTimeoutMs = Math.max(100, options.defaultTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS);
  const currentTimeMs = (): Effect.Effect<number> =>
    options.now !== undefined ? Effect.sync(options.now) : Clock.currentTimeMillis;

  const ledgerError = (err: { readonly reason: string; readonly message: string }) =>
    new ProviderDispatchError({
      reason:
        err.reason === "budget_cap_reached" ||
        err.reason === "frozen" ||
        err.reason === "step_stopped" ||
        err.reason === "workspace_not_leased" ||
        err.reason === "task_limit_reached" ||
        err.reason === "builds_disabled"
          ? err.reason
          : "ledger_error",
      message: err.message,
    });

  const debit = (dispatchId: string) =>
    ledger.applyDispatchDebit(dispatchId, budget).pipe(
      Effect.mapError(
        (err) =>
          new ProviderDispatchError({
            reason: "budget_error",
            dispatchId,
            debitPending: true,
            message: `Pending budget debit for ${dispatchId}: ${err.message}`,
          }),
      ),
    );

  // Unreadable questions count as none, so an error never gives a turn more time.
  const readSpans = (dispatchId: string) =>
    Option.isNone(ambientSql)
      ? Effect.succeed(NO_SPANS)
      : readTurnSpans(ambientSql.value, dispatchId).pipe(
          Effect.timeout("5 seconds"),
          Effect.catchCause((cause) =>
            Effect.logWarning("factory.execution.turn-questions-unreadable", {
              dispatchId,
              cause,
            }).pipe(Effect.as(NO_SPANS)),
          ),
        );

  // While the limit is unreadable only an unanswered question ends the turn. The next pass retries.
  const stepLimit = (dispatchId: string) =>
    Option.isNone(ambientSql)
      ? Effect.succeed(Infinity)
      : readStepLimit(ambientSql.value, dispatchId).pipe(
          Effect.map((limitMs) => limitMs ?? defaultTimeoutMs),
          Effect.catchCause((cause) =>
            Effect.logWarning("factory.execution.step-limit-unreadable", {
              dispatchId,
              cause,
            }).pipe(Effect.as(Infinity)),
          ),
        );

  /** Ends when a question went unanswered too long or, with true, when the working time is used up. */
  const turnExpired = Effect.fn("ProviderMeteredDispatcher.turnExpired")(function* (
    { dispatchId, createdAtMs: startMs }: DispatchOutboxRecord,
    limitMs: number,
  ) {
    let sleptMs = 0;
    let used = false;
    let sleepMs = Math.min(limitMs, ANSWER_LIMIT_MS);
    while (sleepMs > 0) {
      yield* Effect.sleep(Duration.millis(sleepMs));
      sleptMs += sleepMs;
      const spans = yield* readSpans(dispatchId);
      // The wall clock can be set back. Time slept still counts.
      const nowMs = Math.max(yield* currentTimeMs(), startMs + sleptMs);
      const { deadlineMs, remainingMs } = turnClock({ startMs, limitMs, spans }, nowMs);
      used = remainingMs <= 0;
      // An answer restarts the work unseen, so wake before the work left could run out.
      sleepMs = Math.min(deadlineMs - nowMs, Math.max(1_000, remainingMs), ANSWER_LIMIT_MS);
    }
    return used;
  });

  const settle = Effect.fn("ProviderMeteredDispatcher.settle")(function* (
    record: DispatchOutboxRecord,
    tariffs: ReadonlyArray<ProviderModelTariff>,
    settlement: {
      readonly status: TerminalDispatchStatus;
      readonly completedAtMs?: number | undefined;
      readonly structuredOutput?: Schema.Json | null;
      readonly usage?: TurnTokenUsage | null;
      readonly errorMessage?: string | null;
    },
  ) {
    const settledAtMs = yield* currentTimeMs();
    // Reconciliation may run long after the terminal receipt was persisted.
    const endedAtMs =
      settlement.completedAtMs !== undefined &&
      Number.isSafeInteger(settlement.completedAtMs) &&
      settlement.completedAtMs >= record.createdAtMs &&
      settlement.completedAtMs <= settledAtMs
        ? settlement.completedAtMs
        : settledAtMs;
    const pricing = resolveTurnPricing({
      providerFamily: record.providerFamily,
      model: record.model,
      usage: settlement.usage ?? null,
      savedTariff: record.tariff,
      extraTariffs: tariffs,
    });
    if (pricing.costUsd === null || !Number.isFinite(pricing.costUsd) || pricing.costUsd < 0) {
      return yield* new ProviderDispatchError({
        reason: "pricing_unknown",
        message: `Cannot price dispatch ${record.dispatchId}.`,
      });
    }
    const unclaimed =
      (settlement.status === "interrupted" || settlement.status === "failed") &&
      settlement.usage?.cancelledBeforePickup === true &&
      settlement.usage.inputTokens === 0 &&
      settlement.usage.outputTokens === 0 &&
      pricing.costUsd === 0;
    const { record: terminal } = yield* ledger
      .settleDispatchOnce({
        dispatchId: record.dispatchId,
        status: settlement.status,
        structuredOutput: settlement.structuredOutput ?? null,
        usage:
          settlement.usage == null || !validTokenCounts(settlement.usage)
            ? null
            : {
                inputTokens: settlement.usage.inputTokens,
                outputTokens: settlement.usage.outputTokens,
                cachedInputTokens: settlement.usage.cachedInputTokens ?? 0,
                unmeasuredTurns: settlement.usage.unmeasuredTurns ?? 0,
                ...(settlement.usage.unreportedSubagentTurns
                  ? { unreportedSubagentTurns: settlement.usage.unreportedSubagentTurns }
                  : {}),
                ...(unclaimed ? { cancelledBeforePickup: true } : {}),
                ...(settlement.usage.partialTurns
                  ? { partialTurns: settlement.usage.partialTurns }
                  : {}),
                providerReportedCostUsd:
                  pricing.pricingSource === "provider_reported"
                    ? (settlement.usage.providerReportedCostUsd ?? null)
                    : null,
                tariffVersion: pricing.tariffVersion,
              },
        costUsd: pricing.costUsd,
        durationMs: unclaimed
          ? 0
          : Math.max(
              0,
              endedAtMs -
                record.createdAtMs -
                pausedMs(yield* readSpans(record.dispatchId), record.createdAtMs, endedAtMs),
            ),
        pricingSource: pricing.pricingSource,
        errorMessage: settlement.errorMessage ?? null,
        nowMs: settledAtMs,
      })
      .pipe(
        Effect.mapError((err) =>
          err.reason === "store"
            ? pendingOutcome(record.dispatchId, err.message)
            : ledgerError(err),
        ),
      );
    yield* debit(record.dispatchId);
    return terminal;
  });

  const accept = Effect.fn("ProviderMeteredDispatcher.accept")(function* (
    record: DispatchOutboxRecord,
    threadId: string,
    turnId: string,
  ) {
    if (
      !threadId.trim() ||
      !turnId.trim() ||
      (record.threadId !== null && record.threadId !== threadId)
    ) {
      return yield* pendingOutcome(
        record.dispatchId,
        "Provider receipt does not match the requested thread.",
      );
    }
    const markDispatched = ledger.markDispatched({
      dispatchId: record.dispatchId,
      threadId,
      turnId,
    });
    const accepted = yield* markDispatched.pipe(
      Effect.catch(() =>
        Effect.gen(function* () {
          // A concurrent replay may already have settled this exact turn.
          const latest = yield* ledger
            .getDispatchById(record.dispatchId)
            .pipe(Effect.mapError(ledgerError));
          if (Option.isSome(latest) && latest.value.settledAtMs !== null) return latest.value;
          // Another process released the reservation as unlaunched. The turn was sent, so meter it.
          if (Option.isNone(latest) && record.inputDigest !== null) {
            const restored = yield* ledger
              .restoreReleased(record)
              .pipe(Effect.andThen(markDispatched), Effect.option);
            if (Option.isSome(restored)) return restored.value;
          }
          return yield* pendingOutcome(
            record.dispatchId,
            "Could not confirm the provider receipt.",
          );
        }),
      ),
    );
    if (accepted.threadId !== threadId || accepted.turnId !== turnId) {
      return yield* pendingOutcome(record.dispatchId, "Conflicting provider receipts.");
    }
    return accepted;
  });

  const activeDispatches = new Set<string>();
  const startedAtMs = yield* currentTimeMs();
  // Recovery can continue a turn before this layer is built, but not before the process starts.
  const serverStartedAtMs = Math.min(startedAtMs, Math.floor(performance.timeOrigin));
  // After a restart no timer watches the turn. Its step's limit and an unanswered question still end it.
  const stopOverdue = Effect.fn("ProviderMeteredDispatcher.stopOverdue")(function* (
    record: DispatchOutboxRecord,
  ) {
    const { projectId, threadId, turnId, dispatchId, createdAtMs: startMs } = record;
    if (!transport.stopAcceptedTurn || !projectId || !threadId || !turnId) return;
    if (activeDispatches.has(dispatchId)) return;
    const spans = yield* readSpans(dispatchId);
    const nowMs = yield* currentTimeMs();
    const limitMs = continuedSince(spans, serverStartedAtMs)
      ? yield* stepLimit(dispatchId)
      : Infinity;
    const { deadlineMs, remainingMs } = turnClock({ startMs, limitMs, spans }, nowMs);
    if (deadlineMs > nowMs) return;
    const timeLimit = remainingMs <= 0;
    // Passes and servers share one key. It changes every five minutes, because a refused key stays refused.
    const round = Math.floor((nowMs - deadlineMs) / 300_000);
    yield* transport.stopAcceptedTurn(
      { dispatchId, projectId, threadId, turnId },
      // A question asked after the limit moves the deadline with the clock.
      `${timeLimit ? `limit-${spans.downtime.length}` : deadlineMs}:${round}`,
      timeLimit,
    );
  });
  const recover = Effect.fn("ProviderMeteredDispatcher.recover")(function* (
    original: DispatchOutboxRecord,
    tariffs: ReadonlyArray<ProviderModelTariff>,
    timeoutMs = defaultTimeoutMs,
  ) {
    // Readback polls an existing receipt. A stalled provider must not block the whole scan.
    const lookupTimeout = Duration.millis(Math.min(timeoutMs, 5_000));
    const route = original.nodeId === REVIEW_NODE_ID ? transport.opinion : transport;
    let record = original;
    if (record.status === "reserved" && route?.findReservation) {
      const accepted = yield* route.findReservation(record).pipe(
        Effect.timeout(lookupTimeout),
        Effect.mapError(() =>
          pendingOutcome(record.dispatchId, "Provider acceptance lookup failed."),
        ),
      );
      if (!accepted) {
        // An earlier process reserved this turn and the provider has no message for it.
        // Launches reuse the dispatch's command ID, so a retry replays any late acceptance.
        // Server ownership allows one process per database; accept() restores a racing launch.
        if (
          record.createdAtMs < startedAtMs &&
          !activeDispatches.has(record.dispatchId) &&
          (yield* ledger.releaseUnlaunched(record).pipe(Effect.mapError(ledgerError)))
        )
          return null;
        return record;
      }
      record = yield* accept(record, accepted.threadId, accepted.turnId);
    }
    if (record.debitPending) yield* debit(record.dispatchId);
    if (
      record.status !== "dispatched" ||
      !record.projectId ||
      !record.threadId ||
      !record.turnId ||
      record.threadId === `factory-opinion:${record.dispatchId}` ||
      !route?.readAcceptedTurn
    )
      return record;
    const observed = yield* route
      .readAcceptedTurn(record.projectId, record.threadId, record.turnId, record)
      .pipe(
        Effect.timeout(lookupTimeout),
        Effect.mapError((error) =>
          unresolvedOutcome(
            record.dispatchId,
            error._tag === "AgentTurnTransportError" ? error : {},
            "Provider readback failed.",
          ),
        ),
      );
    if (observed === null) {
      yield* stopOverdue(record);
      return record;
    }
    if (observed.threadId !== record.threadId || observed.turnId !== record.turnId) {
      return yield* pendingOutcome(
        record.dispatchId,
        "Provider returned another turn during readback.",
      );
    }
    return yield* settle(record, tariffs, {
      status: observed.status,
      completedAtMs: observed.completedAtMs,
      structuredOutput: observed.status === "completed" ? observed.text : null,
      usage: observed.usage ?? null,
      errorMessage: observed.errorMessage ?? null,
    });
  });

  const reconcileDispatches = Effect.fn("ProviderMeteredDispatcher.reconcileDispatches")(
    function* () {
      const records = yield* ledger.listRecoverableDispatches().pipe(Effect.mapError(ledgerError));
      for (const record of records) {
        if (activeDispatches.has(record.dispatchId)) continue;
        yield* recover(record, options.extraTariffs ?? []).pipe(
          Effect.catchDefect(() =>
            Effect.fail(pendingOutcome(record.dispatchId, "Unexpected receipt recovery failure.")),
          ),
          Effect.catch((err) =>
            Effect.logWarning("factory.execution.dispatch-reconciliation-failed", {
              dispatchId: record.dispatchId,
              message: err.message,
            }),
          ),
        );
      }
    },
  );

  const receipt = (record: DispatchOutboxRecord) => {
    if (record.status === "reserved" || record.status === "dispatched") {
      return Effect.fail(
        pendingOutcome(record.dispatchId, "No terminal receipt yet. No new turn was sent."),
      );
    }
    if (
      record.status !== "completed" ||
      typeof record.structuredOutput !== "string" ||
      !record.threadId ||
      !record.turnId ||
      record.durationMs === null ||
      record.costUsd === null
    ) {
      return Effect.fail(
        new ProviderDispatchError({
          reason:
            record.status === "interrupted" || record.status === "timed_out"
              ? record.status
              : "provider_failed",
          dispatchId: record.dispatchId,
          message:
            record.status === "interrupted" && record.errorMessage === RESTART_LIMIT
              ? `${RESTART_LIMIT}. Estimated cost kept for this step: ${record.costUsd == null ? "unknown" : "$" + record.costUsd}. Starting again costs another turn.`
              : record.errorMessage === BUILDER_THREAD_DELETED
                ? `${BUILDER_THREAD_DELETED}. Try starting again.`
                : record.errorMessage === BUILDER_QUESTION_LOST
                  ? `${BUILDER_QUESTION_LOST} Its recorded usage is kept.`
                  : neverRan(record)
                    ? (record.errorMessage ?? "The turn never started. Nothing was charged.")
                    : record.status === "interrupted"
                      ? `The provider turn was stopped before it finished${record.errorMessage ? `: ${record.errorMessage.replace(/\.$/, "")}` : ""}. Its recorded usage is kept. Start again when you are ready.`
                      : record.status === "timed_out"
                        ? "The provider turn did not finish within the step's time limit. Its recorded usage is kept. Start again, or ask for a longer time limit if it keeps happening."
                        : record.errorMessage?.startsWith(OWNER_SETTLED)
                          ? `A project owner accepted the estimated cost of $${record.costUsd ?? 0} for this turn because its result could not be confirmed ("${record.errorMessage.slice(record.errorMessage.indexOf(": ") + 2)}"). Starting again can cost a second time.`
                          : record.status === "failed"
                            ? `The provider turn failed after it was sent: ${(record.errorMessage ?? "no reason given").replace(/\.$/, "")}. It may have been charged; its recorded usage is kept. If the error was temporary, such as a rate limit or outage, try starting again. Otherwise check the provider in Settings → Providers, then start again.`
                            : `Dispatch ${record.dispatchId} is ${record.status}. Review the provider receipt before starting another attempt.`,
        }),
      );
    }
    return Effect.succeed({
      dispatchId: record.dispatchId,
      threadId: record.threadId,
      turnId: record.turnId,
      text: record.structuredOutput,
      durationMs: record.durationMs,
      costUsd: record.costUsd,
      pricingSource: record.pricingSource,
    });
  };

  const executeSingleMeteredTurn = Effect.fn("ProviderMeteredDispatcher.executeSingleMeteredTurn")(
    function* (input: {
      readonly verifyLease: Effect.Effect<void, { readonly message: string }>;
      readonly verifyWorkspace: Effect.Effect<unknown, { readonly message: string }>;
      readonly correlationId: string;
      readonly projectId: ProjectId;
      readonly requestId: FactoryRequestId;
      readonly nodeId: string;
      readonly stepId: string;
      readonly attemptId: string;
      readonly providerFamily: SupportedExecutionProvider;
      readonly model: string;
      readonly effort?: string | undefined;
      readonly prompt: string;
      readonly reference?: string | undefined;
      readonly workspacePath: string | null;
      readonly threadId: string | null;
      readonly role: string | null;
      readonly timeoutMs: number;
      readonly tariffs: ReadonlyArray<ProviderModelTariff>;
    }) {
      const hash = (value: unknown) =>
        NodeCrypto.createHash("sha256").update(encodeUnknownJson(value)).digest("hex");
      const dispatchId = `disp:${hash([input.projectId, input.requestId, input.correlationId, input.nodeId, input.stepId, input.attemptId])}`;
      const inputDigest = hash([
        input.providerFamily,
        input.model,
        input.prompt,
        input.workspacePath,
        input.threadId,
        input.role,
        ...(input.effort ? [input.effort] : []),
      ]);
      const existing = yield* ledger.getDispatchById(dispatchId).pipe(Effect.mapError(ledgerError));
      if (Option.isSome(existing)) {
        if (existing.value.inputDigest !== inputDigest) {
          return yield* new ProviderDispatchError({
            reason: "ledger_error",
            dispatchId,
            message: "Dispatch input changed for an existing attempt. Start a new attempt.",
          });
        }
        const recovered = yield* recover(existing.value, input.tariffs, input.timeoutMs);
        if (recovered !== null) return yield* receipt(recovered);
      }
      // 1. Fail closed before chargeable work if pricing is unknown
      const prices = Option.isSome(ambientSql)
        ? yield* readModelPrices(ambientSql.value, input).pipe(
            Effect.tapError((cause) => Effect.logWarning("Could not read model prices", { cause })),
            Effect.mapError(
              () =>
                new ProviderDispatchError({
                  reason: "pricing_unknown",
                  message: "Could not read model prices. No turn was sent.",
                }),
            ),
          )
        : [];
      const { tariff, version } = modelPricing(
        input.providerFamily,
        input.model,
        prices,
        input.tariffs,
      );
      if (!isTariff(tariff)) {
        return yield* new ProviderDispatchError({
          reason: "pricing_unknown",
          ...(input.nodeId === REVIEW_NODE_ID ? { reviewRefused: true as const } : {}),
          message: `Factory has no price for the ${input.providerFamily} model "${input.model}", so it sent no turn and charged nothing. Ask the server administrator to choose a model with a known price, then start again.`,
        });
      }

      const request: AgentTurnDispatchRequest = {
        preparationKey: {},
        dispatchId,
        correlationId: input.correlationId,
        projectId: input.projectId,
        requestId: input.requestId,
        nodeId: input.nodeId,
        stepId: input.stepId,
        attemptId: input.attemptId,
        providerFamily: input.providerFamily,
        model: input.model,
        ...(input.effort ? { effort: input.effort } : {}),
        prompt:
          input.reference === undefined ? input.prompt : `${input.prompt}\n\n${input.reference}`,
        workspacePath: input.workspacePath,
        threadId: input.threadId,
        timeoutMs: input.timeoutMs,
        role: input.role,
      };
      const route = input.nodeId === REVIEW_NODE_ID ? transport.opinion : transport;
      if (!route)
        return yield* new ProviderDispatchError({
          reason: "provider_failed",
          message: "Check the second review in Project setup. No review was started.",
        });
      const selected = route.preflight
        ? yield* route.preflight(request).pipe(
            Effect.mapError(
              (error) =>
                new ProviderDispatchError({
                  reason: error.rejectedBeforeLaunch ?? "provider_failed",
                  ...(error.reviewRefused ? { reviewRefused: true as const } : {}),
                  dispatchId,
                  message: nothingCharged(error.message),
                }),
            ),
          )
        : undefined;
      const reserve = ledger
        .reserveDispatch({
          dispatchId,
          correlationId: input.correlationId,
          nodeId: input.nodeId,
          stepId: input.stepId,
          attemptId: input.attemptId,
          providerFamily: input.providerFamily,
          model: input.model,
          pricingSource: "tariff_estimate",
          nowMs: yield* currentTimeMs(),
          metering: {
            ...selected,
            projectId: input.projectId,
            requestId: input.requestId,
            inputDigest,
            continuationThreadId: input.threadId,
            tariff: {
              ...tariff,
              tariffVersion: version,
              ...(input.effort ? { effort: input.effort } : {}),
            },
            budget,
            verifyLease: input.verifyLease,
          },
        })
        .pipe(Effect.mapError(ledgerError));
      // Install cleanup atomically with the reservation. A cancelled wait after launch
      // still needs the row for readback, even without a server restart.
      let checkingLaunch = true;
      const reserved = yield* Effect.acquireRelease(
        reserve.pipe(Effect.tap(() => Effect.sync(() => activeDispatches.add(dispatchId)))),
        (record, exit) =>
          Effect.gen(function* () {
            activeDispatches.delete(dispatchId);
            if (checkingLaunch && (Exit.hasInterrupts(exit) || Exit.hasDies(exit))) {
              yield* ledger.releaseUnlaunched(record).pipe(Effect.ignore({ log: true }));
            }
          }),
      );
      const markAccepted = (threadId: string, turnId: string) =>
        accept(reserved, threadId, turnId).pipe(
          Effect.uninterruptible,
          Effect.asVoid,
          Effect.mapError(
            (err) =>
              new AgentTurnTransportError({
                reason: "provider_error",
                message: `Unable to persist provider receipt: ${err.message}`,
                threadId,
                turnId,
              }),
          ),
        );
      const workspaceDenied = ({ message }: { readonly message: string }) =>
        new AgentTurnTransportError({
          reason: "invalid_input",
          rejectedBeforeLaunch: "workspace_not_leased",
          message,
        });
      const verifyLaunch = (verifyThread: Effect.Effect<void, AgentTurnTransportError>) =>
        Effect.suspend(() => {
          checkingLaunch = true;
          return input.verifyWorkspace;
        }).pipe(
          Effect.mapError(workspaceDenied),
          Effect.andThen(verifyThread),
          Effect.andThen(() =>
            ledger.verifyDispatchStart(reserved, budget, input.verifyLease).pipe(
              Effect.mapError(
                ({ reason, message }) =>
                  new AgentTurnTransportError({
                    reason: "invalid_input",
                    rejectedBeforeLaunch:
                      reason === "budget_cap_reached" ||
                      reason === "frozen" ||
                      reason === "step_stopped" ||
                      reason === "workspace_not_leased" ||
                      reason === "task_limit_reached" ||
                      reason === "builds_disabled"
                        ? reason
                        : "budget_error",
                    message,
                  }),
              ),
            ),
          ),
          Effect.andThen(
            Effect.sync(() => {
              checkingLaunch = false;
            }),
          ),
        );
      let timeLimitReached = false;
      const launch = Effect.suspend(() => {
        checkingLaunch = route.verifiesLaunch === true;
        return route.dispatchTurn({
          ...request,
          ...selected,
          onAccepted: markAccepted,
          timeLimitReached: () => timeLimitReached,
          verifyLaunch: verifyLaunch(Effect.void),
          verifyContinuation: verifyLaunch,
        });
      });
      const turnOutcome = yield* (
        input.nodeId === REVIEW_NODE_ID ? Effect.andThen(verifyLaunch(Effect.void), launch) : launch
      ).pipe(
        Effect.asSome,
        Effect.raceFirst(
          turnExpired(reserved, input.timeoutMs).pipe(
            Effect.map((used) => {
              timeLimitReached = used;
              return Option.none();
            }),
          ),
        ),
        Effect.catch((err) =>
          Effect.gen(function* () {
            if (
              err.rejectedBeforeLaunch &&
              (yield* ledger.releaseUnlaunched(reserved).pipe(Effect.mapError(ledgerError)))
            ) {
              return yield* new ProviderDispatchError({
                reason: err.rejectedBeforeLaunch,
                ...(err.reviewRefused ? { reviewRefused: true as const } : {}),
                dispatchId,
                message:
                  err.rejectedBeforeLaunch === "provider_failed"
                    ? nothingCharged(err.message)
                    : err.message,
              });
            }
            return yield* unresolvedOutcome(
              dispatchId,
              err,
              err.reason === "interrupted"
                ? "Provider interruption was requested."
                : "Provider transport failed before returning a terminal receipt.",
            );
          }),
        ),
      );

      if (Option.isNone(turnOutcome)) {
        if (
          checkingLaunch &&
          (yield* ledger.releaseUnlaunched(reserved).pipe(Effect.mapError(ledgerError)))
        ) {
          return yield* new ProviderDispatchError({
            reason: "timed_out",
            dispatchId,
            message:
              "The provider did not accept the turn in time, so nothing was sent or charged. Try starting again.",
          });
        }
        return yield* pendingOutcome(
          dispatchId,
          `Provider wait timed out after ${input.timeoutMs}ms. Cancellation is unconfirmed.`,
        );
      }

      const turn = turnOutcome.value;

      // Simple synchronous transports can return their acceptance and result together.
      const accepted = yield* accept(reserved, turn.threadId, turn.turnId);
      return yield* receipt(
        yield* settle(accepted, input.tariffs, {
          status: turn.status,
          completedAtMs: turn.completedAtMs,
          usage: turn.usage ?? null,
          structuredOutput: turn.status === "completed" ? turn.text : null,
          errorMessage: turn.errorMessage ?? null,
        }),
      );
    },
    Effect.scoped,
  );

  const dispatchStep: ProviderMeteredDispatcher["Service"]["dispatchStep"] = Effect.fn(
    "ProviderMeteredDispatcher.dispatchStep",
  )(function* <A = Schema.Json, I = unknown>(
    input: DispatchMeteredStepInput<A, I>,
  ): Effect.fn.Return<MeteredStepResult<A>, ProviderDispatchError> {
    if (!isSupportedProvider(input.providerFamily)) {
      return yield* new ProviderDispatchError({
        reason: "unsupported_provider",
        message: unsupportedProviderMessage(input.providerFamily),
      });
    }
    const timeoutMs = Math.max(50, input.timeoutMs ?? defaultTimeoutMs);
    const tariffs = [...(input.extraTariffs ?? []), ...(options.extraTariffs ?? [])];

    const firstTurn = yield* executeSingleMeteredTurn({
      verifyLease: input.verifyLease ?? Effect.void,
      verifyWorkspace: input.verifyWorkspace ?? Effect.void,
      correlationId: input.correlationId,
      projectId: input.projectId,
      requestId: input.requestId,
      nodeId: input.nodeId,
      stepId: input.stepId,
      attemptId: input.attemptId,
      providerFamily: input.providerFamily,
      model: input.model,
      ...(input.effort ? { effort: input.effort } : {}),
      prompt: input.prompt,
      reference: input.reference,
      workspacePath: input.workspacePath ?? null,
      threadId: input.threadId ?? null,
      role: input.role ?? null,
      timeoutMs,
      tariffs,
    });

    if (input.outputSchema === undefined) {
      return {
        dispatchId: firstTurn.dispatchId,
        repairDispatchId: null,
        providerFamily: input.providerFamily,
        model: input.model,
        threadId: firstTurn.threadId,
        turnId: firstTurn.turnId,
        text: firstTurn.text,
        structuredOutput: { text: firstTurn.text } as unknown as A,
        turnsUsed: 1,
        durationMs: firstTurn.durationMs,
        costUsd: firstTurn.costUsd,
        pricingSource: firstTurn.pricingSource,
        repaired: false,
      };
    }

    const firstValidation = validateStepOutputWithSchema(
      input.outputSchema,
      firstTurn.text,
      input.allowBareJson !== undefined ? { allowBareJson: input.allowBareJson } : {},
    );
    if (firstValidation.ok) {
      return {
        dispatchId: firstTurn.dispatchId,
        repairDispatchId: null,
        providerFamily: input.providerFamily,
        model: input.model,
        threadId: firstTurn.threadId,
        turnId: firstTurn.turnId,
        text: firstTurn.text,
        structuredOutput: firstValidation.value,
        turnsUsed: 1,
        durationMs: firstTurn.durationMs,
        costUsd: firstTurn.costUsd,
        pricingSource: firstTurn.pricingSource,
        repaired: false,
      };
    }

    const repairPrompt = buildSchemaRepairPrompt({
      schemaDescription:
        input.outputSchemaDescription ?? "Return a valid JSON object matching the step schema.",
      diagnostic: firstValidation.diagnostic,
      errors: firstValidation.errors,
      maxInputChars: input.maxRepairPromptChars ?? DEFAULT_REPAIR_PROMPT_MAX_CHARS,
    });
    if (repairPrompt === null) {
      return yield* new ProviderDispatchError({
        reason: "output_contract_failed",
        dispatchId: firstTurn.dispatchId,
        message: `The agent's answer did not match the step's required format (${firstValidation.errors.join("; ")}), and a correction would not fit the prompt limit. The turn is charged. Start again; if it keeps happening, make the step's output instructions clearer.`,
      });
    }

    // Bounded 1-shot repair turn — checks budget again inside executeSingleMeteredTurn!
    const repairTurn = yield* executeSingleMeteredTurn({
      verifyLease: input.verifyLease ?? Effect.void,
      verifyWorkspace: input.verifyWorkspace ?? Effect.void,
      correlationId: input.correlationId,
      projectId: input.projectId,
      requestId: input.requestId,
      nodeId: input.nodeId,
      stepId: input.stepId,
      attemptId: `${input.attemptId}:repair`,
      providerFamily: input.providerFamily,
      model: input.model,
      ...(input.effort ? { effort: input.effort } : {}),
      prompt: repairPrompt,
      workspacePath: input.workspacePath ?? null,
      threadId: firstTurn.threadId,
      role: input.role ?? null,
      timeoutMs,
      tariffs,
    });

    const secondValidation = validateStepOutputWithSchema(
      input.outputSchema,
      repairTurn.text,
      input.allowBareJson !== undefined ? { allowBareJson: input.allowBareJson } : {},
    );
    if (!secondValidation.ok) {
      return yield* new ProviderDispatchError({
        reason: "output_contract_failed",
        dispatchId: repairTurn.dispatchId,
        message: `The agent's answer still did not match the step's required format after one correction (${secondValidation.errors.join("; ")}). Both turns are charged. Start again; if it keeps happening, make the step's output instructions clearer.`,
      });
    }

    return {
      dispatchId: firstTurn.dispatchId,
      repairDispatchId: repairTurn.dispatchId,
      providerFamily: input.providerFamily,
      model: input.model,
      threadId: repairTurn.threadId,
      turnId: repairTurn.turnId,
      text: repairTurn.text,
      structuredOutput: secondValidation.value,
      turnsUsed: 2,
      durationMs: firstTurn.durationMs + repairTurn.durationMs,
      costUsd: Math.round((firstTurn.costUsd + repairTurn.costUsd) * 1_000_000) / 1_000_000,
      pricingSource:
        firstTurn.pricingSource === "provider_reported" &&
        repairTurn.pricingSource === "provider_reported"
          ? "provider_reported"
          : "tariff_estimate",
      repaired: true,
    };
  });

  const makeInterpreterStepHook: ProviderMeteredDispatcher["Service"]["makeInterpreterStepHook"] =
    (hookOptions) => (context) =>
      Effect.gen(function* () {
        const corrOpt = yield* ledger.getCorrelationByInterpretedRun(context.runId).pipe(
          Effect.mapError(
            (err) =>
              new FactoryAuthoringError({
                reason: "store",
                message: `Failed resolving execution correlation for run ${context.runId}: ${err.message}`,
              }),
          ),
        );

        if (
          Option.isNone(corrOpt) ||
          corrOpt.value.projectId !== context.definition.projectId ||
          (context.requestId !== undefined && corrOpt.value.requestId !== context.requestId)
        ) {
          return yield* new FactoryAuthoringError({
            reason: "store",
            message: "workspace_not_leased: Missing execution correlation for this project.",
          });
        }

        const corr = corrOpt.value;
        const opinion = context.node.nodeId === REVIEW_NODE_ID;
        const reviewPin =
          opinion || context.definition.nodes?.some((n) => n.nodeId === REVIEW_NODE_ID)
            ? starterReview(context.definition, canonicalDefinitionSha256)
            : null;
        if (
          reviewPin === undefined ||
          (opinion && !reviewPin) ||
          (reviewPin && corr.workflowDigest !== canonicalDefinitionSha256(context.definition))
        )
          return yield* new StepFailed({ reason: "invalid_input", message: REVIEW_EDIT_WARNING });
        if (!matchesWorkflowDefinition(corr, context.definition)) {
          return yield* new FactoryAuthoringError({
            reason: "store",
            message: "The selected workflow changed. Review and submit again.",
          });
        }
        // A sent task's turn limit and the repair limit. A step already dispatched is a replay:
        // it recovers that receipt and sends no turn, so only a new step is counted.
        const isBuilderStep = context.node.role === "builder" || context.node.role == null;
        let prior: { providerFamily: string; model: string; effort: string | null } | undefined;
        let repairRounds = 0;
        if (Option.isSome(ambientSql)) {
          const db = ambientSql.value;
          const exceeded = yield* Effect.gen(function* () {
            [prior] = yield* db<NonNullable<typeof prior>>`
              SELECT provider_family AS providerFamily, model, json_extract(tariff_json,'$.effort') AS effort FROM factory_dispatch_outbox
              WHERE correlation_id = ${corr.correlationId}
                AND attempt_id = ${`${context.runId}:${context.node.nodeId}`}
            `;
            if (prior) return null;
            if (isBuilderStep)
              repairRounds = yield* countRepairRounds(db, corr.correlationId, corr.intentRevision);
            return yield* checkDetachedBudget(db, corr.requestId);
          }).pipe(
            Effect.tapError((cause) => Effect.logWarning("Failed to read task limits", { cause })),
            Effect.mapError(
              () =>
                new FactoryAuthoringError({
                  reason: "store",
                  message: "Could not read this task's limits, so no turn was started. Try again.",
                }),
            ),
          );
          // A new step waits for builds before any lease or worktree; a replay only reads its receipt.
          if (!prior && !opinion)
            yield* ledger
              .verifyBuilds(corr.projectId)
              .pipe(
                Effect.mapError(({ reason, message }) =>
                  reason === "builds_disabled"
                    ? new StepFailed({ reason: "builds_disabled", message })
                    : new FactoryAuthoringError({ reason: "store", message }),
                ),
              );
          if (exceeded !== null)
            return yield* new StepFailed({
              reason: "store",
              message: detachedBudgetRefusal(exceeded),
            });
          if (repairRounds >= maxRepairRounds)
            return yield* new StepFailed({
              reason: "repair_limit",
              message: repairLimitRefusal(repairRounds),
            });
        }

        const saved =
          prior ??
          (Option.isSome(ambientSql)
            ? yield* readSavedBuilderModel(ambientSql.value, corr.projectId).pipe(
                Effect.tapError((cause) =>
                  Effect.logWarning("Failed to read the project's default model", { cause }),
                ),
                Effect.mapError(
                  () =>
                    new FactoryAuthoringError({
                      reason: "store",
                      message:
                        "Could not read this project's default model, so no turn was started. Try again.",
                    }),
                ),
              )
            : null);
        const defaultProviderFamily = saved?.providerFamily ?? hookOptions.defaultProviderFamily;
        const ext = (context.node.extensions ?? {}) as Record<string, unknown>;
        const rawProvider =
          typeof ext.providerFamily === "string" ? ext.providerFamily : defaultProviderFamily;
        if (rawProvider === null || !isSupportedProvider(rawProvider)) {
          return yield* new FactoryAuthoringError({
            reason: "invalid_input",
            message: unsupportedProviderMessage(rawProvider ?? "T3CODE_FACTORY_DEFAULT_PROVIDER"),
          });
        }
        const modelOverride = typeof ext.model === "string" ? ext.model.trim() : "";
        if (rawProvider !== defaultProviderFamily && !modelOverride) {
          return yield* new FactoryAuthoringError({
            reason: "invalid_input",
            message: `Step "${context.node.nodeId}" must specify a model for ${rawProvider}.`,
          });
        }
        const model = modelOverride || (saved ? saved.model : hookOptions.defaultModel);
        if (!model) {
          return yield* new FactoryAuthoringError({
            reason: "invalid_input",
            message: defaultModelUnsetMessage(rawProvider),
          });
        }

        const stepOptions = ext.options;
        const stepEffort = Option.getOrUndefined(decodeStepOptions(stepOptions))?.find(
          ({ id }) => id === "reasoningEffort" || id === "effort",
        )?.value;
        const remoteReview =
          context.node.role === "reviewer" && transport.hasRemoteReviewer?.(corr.projectId);
        const effort = prior
          ? prior.effort
          : typeof stepEffort === "string"
            ? stepEffort
            : !modelOverride && stepOptions === undefined && !remoteReview
              ? saved?.effort
              : undefined;

        const correlationId = corr.correlationId;
        const projectId = ProjectId.make(corr.projectId);
        const requestId = FactoryRequestId.make(corr.requestId);
        const prompt = opinion
          ? ""
          : yield* renderWorkflowStepPrompt(
              context,
              requestId,
              corr.intentRevision,
              hookOptions.templateResolver,
            );
        const correction = Predicate.isObject(context.input)
          ? context.input.reviewCorrection
          : undefined;
        let reviewedHead: string | undefined;
        if (correction !== undefined) {
          if (
            !Predicate.isObject(correction) ||
            typeof correction.note !== "string" ||
            !correction.note.trim() ||
            correction.note.length > 1000
          )
            return yield* new FactoryAuthoringError({
              reason: "invalid_input",
              message: "The correction is invalid. Refresh the review.",
            });
          const source =
            Option.isSome(ambientSql) && typeof correction.candidateId === "string"
              ? yield* ambientSql.value<{ head_sha: string; feature: number }>`
            SELECT m.head_sha, EXISTS(SELECT 1 FROM factory_feature_runs f WHERE f.active_run_id=${corr.outerRunId}
              AND f.project_id=${projectId} AND f.request_id=m.request_id AND f.retired=0) AS feature
            FROM factory_candidate_manifests m JOIN factory_steering_decisions d ON d.request_id=m.request_id
            WHERE m.candidate_id=${correction.candidateId} AND m.correlation_id=${correlationId} AND m.base_sha=${corr.baseSha}
            AND d.action='superseded' AND d.decide_json->>'rationale'=${correction.note} AND d.decide_json->>'action'='send_back' AND d.decide_json->>'$.correction.candidateId'=m.candidate_id
          `.pipe(
                  Effect.tapError((cause) =>
                    Effect.logWarning("Could not read the correction receipt", { cause }),
                  ),
                  Effect.mapError(
                    () =>
                      new FactoryAuthoringError({
                        reason: "store",
                        message: "Cannot read the reviewed commit.",
                      }),
                  ),
                )
              : [];
          if (!source[0] || source[0].head_sha !== correction.head)
            return yield* new FactoryAuthoringError({
              reason: "store",
              message: "The reviewed commit changed. Refresh the review.",
            });
          if (!source[0].feature) reviewedHead = source[0].head_sha;
        }
        const worktreeCoordinator =
          hookOptions.worktreeCoordinator ?? Option.getOrUndefined(ambientWorktreeOpt);
        const leasePort = hookOptions.leasePort ?? Option.getOrUndefined(ambientLeaseOpt);
        const workerRegistry =
          hookOptions.workerRegistry ?? Option.getOrUndefined(ambientWorkerRegistryOpt);

        // Re-read project authority on resume. A previously admitted run cannot grant
        // access to a moved or removed project, even with a genuine old Git marker.
        const sql = Option.isSome(ambientSql)
          ? ambientSql
          : yield* Effect.serviceOption(SqlClient.SqlClient);
        const ticket = opinion && !reviewPin?.legacy && requestId.startsWith("freq:");
        let verifyTicket: Effect.Effect<void, FactoryAuthoringError> = Effect.void;
        let checkedCandidateId: string | undefined;
        if (ticket) {
          const key = Predicate.isObject(context.input) ? context.input.childKey : undefined;
          const latest = yield* ledger.getLatestCandidateManifest(correlationId).pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("Could not read the ticket build", { cause }),
            ),
            Effect.mapError(
              () =>
                new FactoryAuthoringError({
                  reason: "store",
                  message: "Could not read the recorded build.",
                }),
            ),
          );
          if (
            Option.isNone(sql) ||
            typeof key !== "string" ||
            Option.isNone(latest) ||
            latest.value.runId !== context.runId ||
            latest.value.requestId !== requestId ||
            latest.value.projectId !== projectId
          )
            return yield* new FactoryAuthoringError({
              reason: "store",
              message: "No recorded ticket build for the second review.",
            });
          const manifest = latest.value;
          checkedCandidateId = manifest.candidateId;
          const check = ticketCheck(sql.value, manifest, corr.intentRevision, key);
          const status = yield* check;
          if (!prior && (status === "pending" || status === "running"))
            return yield* new DispatchHold({
              reason: "store",
              dispatchHold: "reconciling",
              message: WAIT_FOR_TICKET,
            });
          if (!prior && status !== "verified") {
            const saved = yield* saveReview(
              sql.value,
              manifest,
              context.runId + ":" + REVIEW_NODE_ID,
              { status: "skipped", text: CHECK_NOT_PASSED },
            );
            return { output: { secondReview: saved.status }, turnsUsed: 0, durationMs: 0 };
          }
          // The ledger repeats this check inside both reservation and launch transactions.
          verifyTicket = Effect.gen(function* () {
            if ((yield* check) !== "verified")
              return yield* new FactoryAuthoringError({
                reason: "store",
                message: WAIT_FOR_TICKET,
              });
          });
        }
        const targets: unknown[] = [];
        if (Predicate.isObject(context.input)) {
          const { targetPlatforms, acceptedCriteria, frozenCriteria } = context.input;
          if (Array.isArray(targetPlatforms)) targets.push(...targetPlatforms);
          // A pinned run can carry the frozen criteria without a separate platform list.
          const criteria = acceptedCriteria ?? frozenCriteria;
          if (Array.isArray(criteria)) {
            for (const criterion of criteria) {
              if (Predicate.isObject(criterion) && typeof criterion.platform === "string")
                targets.push(criterion.platform);
            }
          }
        }
        const setupError = ({ message }: { readonly message: string }) =>
          new FactoryAuthoringError({ reason: "store", message });
        const candidate =
          targets.length > 0 &&
          (yield* requiresCandidateVerification(
            { definition: context.definition },
            hookOptions.getVersion,
          ).pipe(Effect.mapError(setupError)));
        // Reservation and launch both use the ledger's lease check. Retain the
        // typed refusal across that boundary for approval recovery.
        const admittedBase =
          candidate &&
          corr.pmThreadId === corr.requestId &&
          Option.isSome(sql) &&
          (yield* projectAdmissionBase(
            sql.value,
            projectId,
            requestId,
            corr.intentRevision,
            corr.criteriaHash,
          ));
        const readBinding = resolveServerProjectWorkspaceBinding(projectId, sql);
        const binding = yield* readBinding;
        const repoPath = binding?.repoPath ?? hookOptions.defaultRepoPath;
        if (admittedBase && !(yield* Effect.promise(() => isolationAvailable(repoPath))))
          return yield* setupError({ message: isolationProblem });
        let hold: VerifierSetupHold | undefined;
        const verifyTargets = (checkComputer: boolean) =>
          candidate
            ? requireMobileVerifiers(projectId, targets, sql, checkComputer).pipe(
                Effect.andThen(
                  !admittedBase && targets.includes("web")
                    ? requireWebVerifier(projectId, sql)
                    : Effect.void,
                ),
                Effect.mapError(VerifierSetupHold.fromRefusal),
                Effect.tapError((error) =>
                  Effect.sync(() => {
                    hold = error;
                  }),
                ),
              )
            : Effect.void;
        // The ledger runs verifyLease inside a write transaction. Device processes must stay outside it.
        const verifySettings = verifyTargets(false);
        const verifyComputer = verifyTargets(true);
        yield* verifyComputer;
        if (candidate && !admittedBase && targets.includes("web")) {
          const tool = Option.isSome(sql)
            ? yield* checkProjectBuildTool(projectId, sql.value)
            : "node";
          const message =
            tool === webVerifierRefusals.isolation
              ? tool
              : tool
                ? webVerifierRefusals.tool
                : !(yield* checkWebBrowser(repoPath))
                  ? webVerifierRefusals.browser
                  : undefined;
          if (message)
            return yield* VerifierSetupHold.fromRefusal(
              new FactoryIntakeError({
                reason: "invalid_input",
                webVerifierHold: "unavailable",
                message,
              }),
            );
        }
        const worktreeRoot = binding?.worktreeRoot ?? hookOptions.defaultWorktreeRoot;
        const baseRef = binding?.baseBranch ?? hookOptions.defaultBaseRef;
        if (
          !repoPath ||
          !worktreeRoot ||
          !baseRef ||
          (corr.repoPath !== null && corr.repoPath !== repoPath) ||
          (corr.worktreeRoot !== null && corr.worktreeRoot !== worktreeRoot) ||
          (corr.baseBranch !== null && corr.baseBranch !== baseRef)
        ) {
          return yield* new FactoryAuthoringError({
            reason: "store",
            message: "workspace_not_leased: Missing or changed project workspace binding.",
          });
        }

        let workspacePath =
          hookOptions.resolveWorkspacePath !== undefined
            ? yield* hookOptions.resolveWorkspacePath(context.runId)
            : corr.workspacePath;

        if (workspacePath === null || workspacePath.trim().length === 0) {
          const latestManifestOpt = yield* ledger
            .getLatestCandidateManifest(corr.correlationId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          // A restarted run never inherits the failed run's checkout.
          if (Option.isSome(latestManifestOpt) && latestManifestOpt.value.runId === context.runId) {
            workspacePath = latestManifestOpt.value.workspacePath;
          }
        }

        let preparedBaseSha = corr.baseSha;
        let preparedBinding: Pick<typeof corr, "repoPath" | "worktreeRoot" | "baseBranch"> = corr;
        let preparedBranchName = corr.prBranch;
        let preparedLockfileDigest: string | undefined;

        const timeoutMs =
          context.node.budget?.maxDurationMs ?? hookOptions.defaultTimeoutMs ?? defaultTimeoutMs;

        const stepId = FactoryStepId.make(context.node.nodeId);
        const attemptId = FactoryAttemptId.make(`${context.runId}:${context.node.nodeId}`);
        const workerId = LOCAL_COORDINATOR_WORKER_ID;
        const poolKind = context.node.requiredPool ?? "headless";
        const slotId = SlotId.make(
          poolKind === "interactive" ? `${workerId}:interactive:1` : `slot:local:${attemptId}`,
        );
        const emitterId = FactoryEmitterId.make(`emitter:local:${workerId}`);
        const emitterEpoch = FactoryEmitterEpoch.make(1);
        const leaseFailure = (message: string) =>
          new FactoryAuthoringError({
            reason: "store",
            message: `workspace_not_leased: ${context.runId}/${stepId}: ${message}`,
          });
        if (!worktreeCoordinator || !leasePort) {
          return yield* leaseFailure(
            "Missing project-bound worktree, lease service or correlation.",
          );
        }

        const ttlMs = Math.max(60_000, timeoutMs + 60_000);
        const acquire = Effect.gen(function* () {
          const existing = yield* leasePort.getActiveLease(stepId, requestId);
          if (Option.isSome(existing)) return { lease: existing.value, owned: false };
          if (workerRegistry !== undefined) {
            const worker = yield* ensureLocalCoordinator(workerRegistry);
            if (worker?.status === "draining")
              return yield* new FactoryAuthoringError({
                reason: "store",
                message: LOCAL_COORDINATOR_PAUSED,
              });
            if (worker?.status !== "active")
              return yield* leaseFailure(`Worker is ${worker?.status ?? "not enrolled"}.`);
          }
          const lease = yield* leasePort.acquire({
            workerId,
            projectId,
            requestId,
            runId: context.runId,
            stepId,
            attemptId,
            slotId,
            poolKind,
            slotPolicy: "exclusive",
            emitterId,
            emitterEpoch,
            ttlMs,
          });
          return { lease, owned: true };
        }).pipe(
          Effect.mapError((err) =>
            err._tag === "FactoryAuthoringError" ? err : leaseFailure(err.message),
          ),
        );

        return yield* Effect.acquireUseRelease(
          acquire,
          ({ lease, owned }) =>
            Effect.gen(function* () {
              if (
                lease.projectId !== projectId ||
                lease.requestId !== requestId ||
                lease.runId !== context.runId ||
                lease.stepId !== stepId ||
                lease.attemptId !== attemptId ||
                lease.workerId !== workerId ||
                lease.slotId !== slotId ||
                lease.poolKind !== poolKind ||
                lease.emitterId !== emitterId ||
                lease.emitterEpoch !== emitterEpoch
              ) {
                return yield* leaseFailure(
                  "Active lease belongs to another worker, slot or attempt.",
                );
              }
              const verifyBinding = Effect.gen(function* () {
                if (corr.pmThreadId !== null) {
                  const unavailable = () =>
                    leaseFailure("Could not verify current project access.");
                  if (Option.isNone(sql) || Option.isNone(projectRoles))
                    return yield* unavailable();
                  const denial = yield* chatRunDenial(
                    sql.value,
                    projectRoles.value,
                    corr,
                    context.input,
                  ).pipe(Effect.mapError(unavailable));
                  if (denial) return yield* leaseFailure(denial);
                }
                const required = context.node.requiredCapabilities ?? [];
                if (workerRegistry || required.length || poolKind === "interactive") {
                  const worker = workerRegistry
                    ? yield* workerRegistry
                        .getWorker(workerId)
                        .pipe(Effect.mapError((err) => leaseFailure(err.message)))
                    : Option.none();
                  if (
                    Option.isNone(worker) ||
                    worker.value.blockedPools?.includes(poolKind) ||
                    (poolKind === "interactive"
                      ? worker.value.interactiveSlotsTotal
                      : worker.value.headlessSlotsTotal) < 1
                  )
                    return yield* leaseFailure(
                      `Waiting for a compatible ${poolKind} worker (${required.join(", ") || poolKind}). No active matching slots available.`,
                    );
                  const missing = required.filter(
                    (cap) => !worker.value.capabilities.includes(cap),
                  );
                  if (missing.length)
                    return yield* leaseFailure(
                      `Node "${stepId}" cannot be scheduled: missing capabilities [${missing.join(", ")}].`,
                    );
                }
                const current = yield* ledger
                  .getCorrelationById(correlationId)
                  .pipe(Effect.mapError((err) => leaseFailure(err.message)));
                const latest = yield* readBinding;
                if (
                  latest?.repo !== binding?.repo ||
                  latest?.repoPath !== binding?.repoPath ||
                  latest?.worktreeRoot !== binding?.worktreeRoot ||
                  latest?.baseBranch !== binding?.baseBranch ||
                  Option.isNone(current) ||
                  current.value.repo !== corr.repo ||
                  current.value.repoPath !== preparedBinding.repoPath ||
                  current.value.worktreeRoot !== preparedBinding.worktreeRoot ||
                  current.value.baseBranch !== preparedBinding.baseBranch ||
                  current.value.workspacePath !== workspacePath ||
                  current.value.baseSha !== preparedBaseSha ||
                  current.value.prBranch !== preparedBranchName
                )
                  return yield* leaseFailure("Missing or changed project workspace binding.");
                if (isExecutionStopped(current.value.status))
                  return yield* leaseFailure(
                    `${current.value.status}. Refresh the workflow status before retrying.`,
                  );
                if (
                  current.value.outerRunId !== corr.outerRunId ||
                  current.value.interpretedRunId !== context.runId ||
                  current.value.intentRevision !== corr.intentRevision ||
                  current.value.specId !== corr.specId ||
                  current.value.criteriaHash !== corr.criteriaHash ||
                  current.value.workflowId !== corr.workflowId ||
                  current.value.workflowVersion !== corr.workflowVersion ||
                  current.value.workflowDigest !== corr.workflowDigest ||
                  current.value.pmActorId !== corr.pmActorId ||
                  current.value.pmThreadId !== corr.pmThreadId
                )
                  return yield* leaseFailure(
                    "This request has a newer revision. Refresh the request before retrying.",
                  );
              });
              const verifyFence = Effect.gen(function* () {
                const fence = yield* leasePort
                  .verifyActiveFence({
                    requestId,
                    stepId,
                    attemptId,
                    workerId,
                    emitterId,
                    fenceToken: lease.fenceToken,
                  })
                  .pipe(Effect.mapError((err) => leaseFailure(err.message)));
                if (!fence.valid)
                  return yield* leaseFailure(fence.message ?? "Invalid lease fence");
              });
              const verifyLease = Effect.andThen(verifyBinding, verifyFence);
              yield* verifyLease;
              if (!workspacePath?.trim()) {
                const prepared = yield* worktreeCoordinator
                  .prepareSession({
                    verifyLease,
                    repoPath,
                    worktreeRoot,
                    correlationId,
                    baseRef,
                    ...(reviewedHead ? { reviewedHead } : {}),
                    ...(preparedBranchName !== null ? { branchName: preparedBranchName } : {}),
                    ...(preparedBranchName?.startsWith("factory/feature-")
                      ? { sessionKey: preparedBranchName.slice(8) }
                      : {}),
                  })
                  .pipe(
                    Effect.mapError(
                      (err) =>
                        new FactoryAuthoringError({
                          reason: "store",
                          message: `Failed preparing isolated worktree session for run ${context.runId}: ${err.message}`,
                        }),
                    ),
                  );
                workspacePath = prepared.workspacePath;
                preparedBinding = prepared;
                preparedBaseSha = prepared.baseSha;
                preparedBranchName = prepared.branchName;
                preparedLockfileDigest = prepared.lockfileDigest;
                yield* verifyLease;
              }

              if (!workspacePath || !preparedBaseSha || !preparedBranchName) {
                return yield* leaseFailure(
                  "Missing project-bound worktree, lease service or correlation.",
                );
              }
              if (admittedBase && preparedBaseSha !== admittedBase)
                return yield* leaseFailure(
                  "The base branch changed after you chose the project checks. Start a new request.",
                );
              // A saved path (including one recovered from a manifest) is only a hint.
              // Verify the current checkout and its private Git marker under the active lease.
              const verifyWorkspace = worktreeCoordinator
                .verifyWorkspace({
                  correlationId,
                  projectId,
                  requestId,
                  worktreeRoot,
                  workspacePath,
                  baseSha: preparedBaseSha,
                  branchName: preparedBranchName,
                })
                .pipe(Effect.mapError((err) => leaseFailure(err.message)));
              yield* verifyWorkspace;
              // Read after the project, lease and checkout checks, so a moved project or a
              // revoked member gets nothing, and again on every resume.
              const checkout = workspacePath;
              const reference = isBuilderStep
                ? renderBuilderReference({
                    repair: { round: repairRounds, limit: maxRepairRounds },
                    repoInstructions: yield* readBuilderRepoInstructions({
                      git: (args) => runGit(checkout, args),
                      streamRecords: (args, onRecord) => streamGitRecords(checkout, args, onRecord),
                      revision: preparedBaseSha,
                    }).pipe(
                      Effect.catch((cause) =>
                        Effect.logWarning("factory.builder.repo-instructions-unreadable", {
                          cause,
                        }).pipe(Effect.as(undefined)),
                      ),
                    ),
                    decisions: yield* readBuilderDecisions({
                      projectId,
                      actorId:
                        corr.pmActorId === null ? null : SteeringAuthorId.make(corr.pmActorId),
                      projectRoles: Option.getOrUndefined(projectRoles),
                    }).pipe(
                      Option.isSome(decisionMemory)
                        ? Effect.provideService(DecisionRetrievalPort, decisionMemory.value)
                        : (effect) => effect,
                    ),
                    // Lessons are optional guidance: if they cannot be read, the step runs without them.
                    lessons: Option.isSome(sql)
                      ? yield* readLessonsForRun(sql.value, {
                          projectId,
                          requestId,
                          runId: context.runId,
                        }).pipe(
                          Effect.tapError((cause) =>
                            Effect.logWarning("Failed to read lessons", { cause }),
                          ),
                          Effect.orElseSucceed((): ReadonlyArray<string> => []),
                        )
                      : undefined,
                  })
                : undefined;
              const heartbeat = Effect.forever(
                Effect.gen(function* () {
                  yield* Effect.sleep(
                    Duration.millis(
                      Math.max(
                        1,
                        Math.min(10_000, Math.floor((lease.expiresAtMs - lease.acquiredAtMs) / 3)),
                      ),
                    ),
                  );
                  yield* verifyLease;
                  if (owned) {
                    yield* leasePort
                      .renew({
                        leaseId: lease.leaseId,
                        workerId,
                        fenceToken: lease.fenceToken,
                        extendTtlMs: ttlMs,
                      })
                      .pipe(Effect.mapError((err) => leaseFailure(err.message)));
                  }
                }),
              );
              // Only the server-owned integration record can replace the builder turn.
              const combinedHead =
                (opinion ||
                  (context.node.role === "builder" &&
                    context.node.nodeId === context.definition.entryNodeId)) &&
                corr.pmThreadId &&
                corr.outerRunId &&
                Option.isSome(sql)
                  ? yield* readCombinedHead(sql.value, corr.outerRunId, requestId).pipe(
                      Effect.mapError(() => leaseFailure("Could not confirm the feature build.")),
                    )
                  : undefined;
              const reviewHold = (message: string) =>
                new DispatchHold({
                  reason: "store",
                  dispatchHold: "reconciling",
                  message,
                });
              const unavailableReview = (
                message = "Choose a signed-in Claude model with a price.",
              ) => reviewHold(message + " Check the second review in Project setup.");
              const checkReview = () => reviewHold(REVIEW_STARTED);
              if (reviewPin && !opinion && !prior && !combinedHead) {
                if (Option.isNone(sql) || !transport.opinion?.preflight)
                  return yield* unavailableReview();
                const prices = yield* readModelPrices(sql.value).pipe(
                  Effect.mapError(() => unavailableReview("Could not read Claude prices.")),
                );
                if (!modelPricing("claude", reviewPin.model, prices).tariff)
                  return yield* unavailableReview();
                yield* transport.opinion
                  .preflight({
                    preparationKey: {},
                    dispatchId: "check",
                    correlationId,
                    projectId,
                    requestId,
                    nodeId: REVIEW_NODE_ID,
                    stepId: REVIEW_NODE_ID,
                    attemptId: `${context.runId}:${REVIEW_NODE_ID}`,
                    providerFamily: "claude",
                    ...reviewPin,
                    prompt: "Check review availability.",
                    role: "reviewer",
                    timeoutMs,
                  })
                  .pipe(Effect.mapError((e) => unavailableReview(e.message)));
              }
              if (opinion && reviewPin) {
                if (Option.isNone(sql)) return yield* checkReview();
                const db = sql.value;
                const latest = yield* ledger
                  .getLatestCandidateManifest(correlationId)
                  .pipe(Effect.mapError(() => leaseFailure("Could not read the recorded build.")));
                if (
                  Option.isNone(latest) ||
                  (checkedCandidateId !== undefined &&
                    latest.value.candidateId !== checkedCandidateId) ||
                  latest.value.runId !== context.runId ||
                  latest.value.projectId !== projectId ||
                  latest.value.requestId !== requestId
                )
                  return yield* leaseFailure("No recorded candidate for the second review.");
                const manifest = latest.value;
                const finished = (
                  status: Outcome["status"],
                  turnsUsed = 0,
                  durationMs = 0,
                  costUsd?: number,
                ) => ({
                  output: { secondReview: status },
                  turnsUsed,
                  durationMs,
                  ...(costUsd === undefined ? {} : { costUsd }),
                });
                const savedReview = yield* readReview(db, manifest, attemptId);
                if (savedReview) return finished(savedReview.status);
                if (combinedHead) {
                  if (combinedHead !== manifest.headSha)
                    return yield* leaseFailure(
                      "The combined branch moved. Review the feature again.",
                    );
                  yield* saveReview(db, manifest, attemptId, {
                    status: "skipped",
                    text: SEPARATE_TICKETS,
                  });
                  return finished("skipped");
                }
                const [builder] =
                  yield* db`SELECT 1 FROM factory_dispatch_outbox WHERE correlation_id=${correlationId} AND node_id=${context.definition.entryNodeId} AND attempt_id=${manifest.attemptId} AND status='completed' AND turn_id IS NOT NULL`.pipe(
                    Effect.mapError(checkReview),
                  );
                if (!builder)
                  return yield* leaseFailure("No recorded builder turn for the second review.");
                const off = yield* buildsDecision(db, projectId);
                if (off === "unchecked" || off === "unreadable")
                  return yield* reviewHold(REVIEW_SWITCH_UNREADABLE);
                if (!transport.opinion && !transport.opinionDisabled)
                  return yield* unavailableReview();
                const record = (outcome: Outcome) => saveReview(db, manifest, attemptId, outcome);
                const noCharge = Effect.gen(function* () {
                  const [existing] =
                    yield* db`SELECT 1 FROM factory_dispatch_outbox WHERE correlation_id=${correlationId} AND attempt_id=${attemptId}`.pipe(
                      Effect.mapError(checkReview),
                    );
                  if (existing) return yield* checkReview();
                  const saved = yield* record({
                    status: "failed",
                    text: "The second review could not start. Nothing was charged.",
                  });
                  return finished(saved.status);
                });
                if (off || transport.opinionDisabled) return yield* noCharge;
                const input = yield* reviewInput(repoPath, manifest, context.input);
                if (input == null && prior)
                  return yield* reviewHold(
                    "Restore the recorded candidate to reconcile the second review. " +
                      REVIEW_STARTED,
                  );
                if (input === undefined) {
                  const saved = yield* record({
                    status: "failed",
                    text: "The recorded change could not be read for the second review.",
                  });
                  return finished(saved.status);
                }
                if (input === null) {
                  const saved = yield* record({
                    status: "skipped",
                    text: "This change is too large for the second review",
                  });
                  return finished(saved.status);
                }
                const result = yield* Effect.raceFirst(
                  heartbeat,
                  Effect.result(
                    dispatchStep({
                      verifyLease: verifyLease.pipe(
                        Effect.andThen(verifySettings),
                        Effect.andThen(verifyTicket),
                      ),
                      verifyWorkspace: Effect.andThen(verifyWorkspace, verifyComputer),
                      correlationId,
                      projectId,
                      requestId,
                      nodeId: REVIEW_NODE_ID,
                      stepId,
                      attemptId,
                      providerFamily: "claude",
                      ...reviewPin,
                      prompt: input,
                      role: "reviewer",
                      timeoutMs,
                    }),
                  ),
                );
                yield* verifyLease;
                if (result._tag === "Success") {
                  const turn = result.success;
                  const saved = yield* record({ status: "opinion", text: turn.text });
                  return finished(saved.status, turn.turnsUsed, turn.durationMs, turn.costUsd);
                }
                const error = result.failure;
                if (error.reason === "step_stopped" || error.reason === "interrupted")
                  return yield* new StepFailed({ reason: "store", message: error.message });
                if (error.reason === "budget_cap_reached" || error.reason === "frozen")
                  return yield* new DispatchHold({
                    reason: "store",
                    dispatchHold: error.reason,
                    message: error.message,
                  });
                if (
                  (error.reviewRefused || error.reason === "builds_disabled") &&
                  !error.debitPending
                )
                  return yield* noCharge;
                const [launch] = yield* db<{
                  status: string;
                  error_message: string | null;
                  cost_usd: number | null;
                  duration_ms: number | null;
                }>`SELECT status,error_message,cost_usd,duration_ms FROM factory_dispatch_outbox WHERE correlation_id=${correlationId} AND attempt_id=${attemptId} AND node_id=${REVIEW_NODE_ID} AND thread_id='factory-opinion:'||dispatch_id`.pipe(
                  Effect.mapError(checkReview),
                );
                if (error.message === REVIEW_SWITCH_UNREADABLE)
                  return yield* reviewHold(error.message);
                if (!launch && !prior && !error.debitPending)
                  return yield* unavailableReview(error.message);
                if (!launch || error.debitPending || launch.status === "completed")
                  return yield* reviewHold(error.message + " " + REVIEW_STARTED);
                const saved = yield* record(
                  launch.status === "dispatched"
                    ? {
                        status: "unknown",
                        text: "The second review may have been charged. Its cost is still being checked.",
                      }
                    : {
                        status: "failed",
                        text:
                          [
                            "Claude's usage limit was reached.",
                            "Claude refused the sign-in.",
                            "Claude was too busy.",
                            "Claude declined the second review. Nothing was charged.",
                          ].find((t) => t === launch.error_message) ??
                          "Claude did not return a usable second review.",
                      },
                );
                return finished(
                  saved.status,
                  1,
                  launch.duration_ms ?? 0,
                  launch.cost_usd ?? undefined,
                );
              }
              if (
                reviewedHead &&
                !prior &&
                context.node.nodeId === context.definition.entryNodeId &&
                (yield* runGit(checkout, ["rev-parse", "HEAD"]).pipe(
                  Effect.mapError(() => leaseFailure("Cannot read the reviewed checkout.")),
                )).stdout.trim() !== reviewedHead
              )
                return yield* leaseFailure(
                  "The reviewed checkout moved. Refresh before requesting a fix.",
                );
              const integrated = combinedHead;
              if (
                integrated &&
                (yield* runGit(checkout, ["rev-parse", "HEAD"]).pipe(
                  Effect.mapError(() => leaseFailure("Cannot read the feature checkout.")),
                )).stdout.trim() !== integrated
              )
                return yield* leaseFailure("The combined branch moved. Review the feature again.");
              if (integrated) {
                yield* verifyLease;
                yield* verifyWorkspace;
                yield* verifyComputer;
              }
              const result = integrated
                ? undefined
                : yield* Effect.raceFirst(
                    // The provider may already have accepted the turn. Keep it for readback.
                    heartbeat.pipe(
                      Effect.mapError(
                        ({ message }) =>
                          new DispatchHold({
                            reason: "store",
                            message,
                            dispatchHold: "reconciling",
                          }),
                      ),
                    ),
                    dispatchStep({
                      verifyLease: Effect.andThen(verifyLease, verifySettings),
                      verifyWorkspace: Effect.andThen(verifyWorkspace, verifyComputer),
                      correlationId,
                      projectId,
                      requestId,
                      nodeId: context.node.nodeId,
                      stepId: context.node.nodeId,
                      attemptId,
                      providerFamily: rawProvider,
                      model,
                      ...(effort ? { effort } : {}),
                      prompt,
                      ...(reference === undefined ? {} : { reference }),
                      workspacePath,
                      role: context.node.role ?? null,
                      timeoutMs,
                    }).pipe(
                      Effect.mapError((err) => {
                        if (hold) return hold;
                        const message =
                          stepRefusalOutcome(err.reason) === "fail"
                            ? `Step "${context.node.nodeId}" stopped: ${err.message} (code ${err.reason})`
                            : `Provider step "${context.node.nodeId}" failed (${err.reason}): ${err.message}`;
                        if (
                          err.reason === "effort_unavailable" ||
                          err.reason === "outcome_unknown" ||
                          err.debitPending
                        )
                          return new DispatchHold({
                            reason: "store",
                            message,
                            dispatchHold: "reconciling",
                          });
                        if (err.reason === "budget_cap_reached" || err.reason === "frozen")
                          return new DispatchHold({
                            reason: "store",
                            message,
                            dispatchHold: err.reason,
                          });
                        const failure = {
                          reason:
                            err.reason === "unsupported_provider"
                              ? ("invalid_input" as const)
                              : ("store" as const),
                          message,
                        };
                        return stepRefusalOutcome(err.reason) === "fail"
                          ? new StepFailed(failure)
                          : new FactoryAuthoringError(failure);
                      }),
                    ),
                  );

              const receiptHold = () =>
                new DispatchHold({
                  reason: "store",
                  dispatchHold: "reconciling",
                  message:
                    "Could not save the workflow receipt. Reconcile the existing run before resubmitting.",
                });
              const verifySettledLease = Effect.andThen(
                verifyBinding,
                verifyFence.pipe(Effect.mapError(receiptHold)),
              );
              yield* verifySettledLease;
              // Only builder and legacy untyped steps may create candidates.
              if (context.node.role === "builder" || context.node.role == null) {
                const previous = yield* ledger
                  .getLatestCandidateManifest(correlationId)
                  .pipe(Effect.mapError(receiptHold));
                // A restarted interpreter can replay a completed receipt. It must not mint
                // another candidate or enqueue a second verification of the same attempt.
                if (
                  Option.isNone(previous) ||
                  previous.value.runId !== context.runId ||
                  previous.value.stepId !== stepId ||
                  previous.value.attemptId !== attemptId
                ) {
                  // Metering recovery can run without a lease. Only the interpreter owns
                  // the isolated checkout and may materialize a settled remote patch.
                  if (
                    result &&
                    (result.threadId.startsWith("factory-build:") ||
                      result.turnId.startsWith("build:"))
                  ) {
                    if (context.node.role !== "builder" || !transport.loadBuilderPatch)
                      return yield* leaseFailure("Missing remote builder patch authority.");
                    const { revision, patch } = yield* transport
                      .loadBuilderPatch({
                        correlationId,
                        projectId,
                        requestId,
                        dispatchId: result.dispatchId,
                        threadId: result.threadId,
                        turnId: result.turnId,
                        text: result.text,
                      })
                      .pipe(
                        Effect.mapError(() =>
                          leaseFailure("Cannot verify remote builder receipt."),
                        ),
                      );
                    yield* verifyWorkspace;
                    yield* verifySettledLease;
                    yield* Effect.raceFirst(
                      heartbeat,
                      applyBuilderPatch(workspacePath, revision, patch, result.dispatchId).pipe(
                        Effect.tapError((cause) =>
                          Effect.logWarning("Builder patch failed to apply", { cause }),
                        ),
                        Effect.mapError(
                          () =>
                            new FactoryAuthoringError({
                              reason: "store",
                              message:
                                "Builder patch rejected. Inspect the isolated workspace and the completed dispatch before retrying.",
                            }),
                        ),
                      ),
                    );
                    yield* verifySettledLease;
                    yield* verifyWorkspace;
                  }
                  yield* worktreeCoordinator
                    .finalizeCandidate({
                      verifyBinding,
                      ...(reviewedHead ? { reviewedHead } : {}),
                      worktreeRoot,
                      workspacePath,
                      correlationId,
                      projectId,
                      requestId,
                      runId: context.runId,
                      stepId,
                      attemptId,
                      workerId: lease.workerId,
                      leaseId: lease.leaseId,
                      leaseFence: lease.fenceToken,
                      baseSha: preparedBaseSha,
                      branchName: preparedBranchName,
                      ...(preparedLockfileDigest !== undefined
                        ? { lockfileDigest: preparedLockfileDigest }
                        : {}),
                    })
                    .pipe(
                      Effect.catch((err) => {
                        // Non-code steps that did not advance commits do not fail; security/fence/path errors propagate!
                        if (err.reason === "no_commit_advance" && context.node.role !== "builder") {
                          return Effect.void;
                        }
                        if (err.reason === "stale_fence" || err.reason === "ledger_error") {
                          return Effect.fail(receiptHold());
                        }
                        const failure = {
                          reason: "store" as const,
                          message: `Candidate finalization failed after step "${context.node.nodeId}" (${err.reason}): ${err.message}`,
                        };
                        // The settled turn replays on resume, so a builder without a commit never advances.
                        return Effect.fail(
                          err.reason === "no_commit_advance"
                            ? new StepFailed(failure)
                            : new FactoryAuthoringError(failure),
                        );
                      }),
                    );
                }
              }

              if (!result)
                return { output: { head: integrated! }, turnsUsed: 0, durationMs: 0, costUsd: 0 };
              return {
                output: result.structuredOutput as Schema.Json,
                turnsUsed: result.turnsUsed,
                durationMs: result.durationMs,
                costUsd: result.costUsd,
              };
            }),
          ({ lease, owned }) =>
            owned
              ? leasePort
                  .release({ leaseId: lease.leaseId, workerId, fenceToken: lease.fenceToken })
                  .pipe(
                    Effect.catch((err) =>
                      Effect.logWarning("factory.execution.lease-release", {
                        message: err.message,
                      }),
                    ),
                  )
              : Effect.void,
        );
      });

  const estimateUnresolvedDispatch = (record: UnresolvedDispatchPricing) =>
    isSupportedProvider(record.providerFamily)
      ? resolveTurnPricing({
          providerFamily: record.providerFamily,
          model: record.model,
          usage: null,
          savedTariff: record.tariff,
          extraTariffs: options.extraTariffs ?? [],
        }).costUsd
      : null;

  const settleUnresolvedDispatch = Effect.fn("ProviderMeteredDispatcher.settleUnresolvedDispatch")(
    function* (input: SettleUnresolvedDispatchInput) {
      const refuse = (
        refusal: DispatchSettleRefused["refusal"],
        message: string,
        detail?: DispatchSettleRefused["detail"],
      ) => new DispatchSettleRefused({ refusal, message, ...(detail ? { detail } : {}) });
      const first = yield* ledger
        .getDispatchResolution(input.dispatchId)
        .pipe(Effect.mapError(ledgerError));
      if (Option.isSome(first)) return first.value;
      const found = yield* ledger
        .getDispatchById(input.dispatchId)
        .pipe(Effect.mapError(ledgerError));
      const record = Option.getOrUndefined(found);
      if (
        !record ||
        record.settledAtMs !== null ||
        record.inputDigest === null ||
        (record.status !== "reserved" &&
          record.status !== "dispatched" &&
          record.status !== "interrupted")
      ) {
        return yield* refuse(
          "not_unresolved",
          `Dispatch ${input.dispatchId} has no unresolved metered turn to settle.`,
        );
      }
      if (activeDispatches.has(record.dispatchId)) {
        return yield* refuse(
          "active",
          "This server is still running the turn. Wait for it to finish before settling.",
        );
      }
      const lookupTimeout = Duration.millis(Math.min(defaultTimeoutMs, 5_000));
      const route = record.nodeId === REVIEW_NODE_ID ? transport.opinion : transport;
      let outcome: "settled_estimate" | "released" = "settled_estimate";
      if (record.status === "reserved" && route?.findReservation) {
        const accepted = yield* route
          .findReservation(record)
          .pipe(Effect.timeout(lookupTimeout), Effect.option);
        if (Option.isSome(accepted) && accepted.value !== null) {
          return yield* refuse(
            "readback_available",
            "The provider accepted this turn. Reconciliation will read its result and charge it.",
          );
        }
        // The provider has no message for it, so nothing was sent and nothing is charged.
        if (Option.isSome(accepted)) outcome = "released";
      }
      if (
        record.status === "dispatched" &&
        record.projectId &&
        record.threadId &&
        record.turnId &&
        record.threadId !== `factory-opinion:${record.dispatchId}` &&
        route?.readAcceptedTurn
      ) {
        const observed = yield* route
          .readAcceptedTurn(record.projectId, record.threadId, record.turnId, record)
          .pipe(Effect.timeout(lookupTimeout), Effect.option);
        if (Option.isSome(observed) && observed.value === null) {
          return yield* refuse(
            "readback_available",
            "The provider reports this turn is still running. Wait for it to finish.",
            "still_running",
          );
        }
        if (
          Option.isSome(observed) &&
          observed.value?.threadId === record.threadId &&
          observed.value.turnId === record.turnId
        ) {
          return yield* refuse(
            "readback_available",
            "The provider has this turn's result. Reconciliation will settle it at the reported cost.",
          );
        }
      }
      const estimate = estimateUnresolvedDispatch(record);
      if (outcome === "settled_estimate" && estimate === null) {
        return yield* refuse(
          "pricing_unknown",
          `No tariff estimate is pinned for ${record.providerFamily}/${record.model}.`,
        );
      }
      const resolution = yield* ledger
        .resolveUnresolvedDispatch({
          dispatchId: record.dispatchId,
          actorId: input.actorId,
          reason: input.reason,
          outcome,
          costUsd: estimate ?? 0,
          budget,
          reservation: record,
          nowMs: yield* currentTimeMs(),
        })
        .pipe(
          // Reconciliation settled or released it meanwhile. Its charge stands alone.
          Effect.mapError((err) =>
            err.reason === "conflict" ? refuse("not_unresolved", err.message) : ledgerError(err),
          ),
        );
      yield* Effect.logInfo("factory.execution.dispatch-settled-by-owner", resolution);
      return resolution;
    },
  );

  return ProviderMeteredDispatcher.of({
    reconcileDispatches,
    isDispatchActive: (id) => activeDispatches.has(id),
    settleUnresolvedDispatch,
    estimateUnresolvedDispatch,
    dispatchStep,
    makeInterpreterStepHook,
  });
});

export const layerWithState = (options: ProviderMeteredDispatcherOptions = {}) =>
  Layer.effect(
    ProviderMeteredDispatcher,
    Effect.flatMap(SqlClient.SqlClient, (sql) => make(options, Option.some(sql))),
  );

export const layerWith = (
  options: ProviderMeteredDispatcherOptions = {},
): Layer.Layer<
  ProviderMeteredDispatcher,
  never,
  ExecutionLedgerStore | BudgetEnforcementPort | AgentTurnTransportPort
> =>
  Layer.effect(
    ProviderMeteredDispatcher,
    Effect.flatMap(Effect.serviceOption(SqlClient.SqlClient), (sql) => make(options, sql)),
  );

export const layer: Layer.Layer<
  ProviderMeteredDispatcher,
  never,
  ExecutionLedgerStore | BudgetEnforcementPort | AgentTurnTransportPort
> = layerWith();

const readCombinedHead = Effect.fn("ProviderMeteredDispatcher.readCombinedHead")(function* (
  sql: SqlClient.SqlClient,
  runId: string,
  requestId: string,
) {
  const [installed] = yield* sql`SELECT 1 FROM sqlite_schema WHERE name='factory_feature_runs'`;
  if (!installed) return;
  const [row] = yield* sql<{
    ready_head: string | null;
    project_id: string;
    active: number;
  }>`SELECT f.ready_head,f.project_id,(f.retired=0 AND f.restart_key IS NULL AND EXISTS(
      SELECT 1 FROM factory_execution_correlations c WHERE c.outer_run_id=f.active_run_id AND c.request_id=f.request_id AND c.project_id=f.project_id AND c.status='running'
    )) AS active FROM factory_feature_runs f WHERE f.active_run_id=${runId} AND f.request_id=${requestId}`;
  if (!row) return;
  if (
    !row.ready_head ||
    !row.active ||
    (yield* buildsDecision(sql, row.project_id)) !== null ||
    (yield* readInstalledControlMode(sql)) !== "open"
  )
    return yield* new FactoryAuthoringError({
      reason: "store",
      message: "The feature is not ready.",
    });
  return row.ready_head;
});
