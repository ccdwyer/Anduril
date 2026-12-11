// @effect-diagnostics nodeBuiltinImport:off -- Uses node:crypto for deterministic dispatch and settlement keys.
import * as NodeCrypto from "node:crypto";

import {
  FactoryAttemptId,
  FactoryAuthoringError,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryRequestId,
  FactoryStepId,
  ProjectId,
  SlotId,
  TrimmedNonEmptyString,
  WorkerId,
  type LeaseRecord,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { LeasePort } from "../c1/ports/LeasePort.ts";
import { WorkerRegistryPort } from "../c1/ports/WorkerRegistryPort.ts";
import { BudgetEnforcementPort } from "../e/ports/BudgetEnforcementPort.ts";
import type { StepHandler } from "../interpreter/ControlFlowExecutor.ts";
import {
  ExecutionLedgerStore,
  type ExecutionProviderFamily,
  type PricingSource,
  type TerminalDispatchStatus,
} from "./ExecutionLedgerStore.ts";
import {
  DEFAULT_REPAIR_PROMPT_MAX_CHARS,
  buildSchemaRepairPrompt,
  validateStepOutputWithSchema,
} from "./StepOutputContract.ts";
import { WorktreeSessionCoordinator } from "./WorktreeSessionCoordinator.ts";

const SUPPORTED_EXECUTION_PROVIDERS = ["claude", "codex", "grok", "gemini"] as const;
export type SupportedExecutionProvider = (typeof SUPPORTED_EXECUTION_PROVIDERS)[number];

const TARIFF_TABLE_VERSION = "2026-12-11-v2";

export interface ProviderModelTariff {
  readonly providerFamily: SupportedExecutionProvider;
  readonly modelPrefix: string;
  readonly inputUsdPer1M: number;
  readonly outputUsdPer1M: number;
  readonly cachedInputUsdPer1M: number;
  readonly fallbackTurnEstimateUsd: number;
}

/**
 * Pinned fallback tariff table for all 4 execution providers (`claude`, `codex`, `grok`, `gemini`).
 * Covers current model generations across each family while keeping unknown arbitrary models fail-closed.
 * Used whenever the provider transport does not emit authoritative `providerReportedCostUsd`.
 */
const PINNED_PROVIDER_TARIFFS: ReadonlyArray<ProviderModelTariff> = [
  // Anthropic Claude
  {
    providerFamily: "claude",
    modelPrefix: "claude-fable-5-2",
    inputUsdPer1M: 15.0,
    outputUsdPer1M: 75.0,
    cachedInputUsdPer1M: 1.5,
    fallbackTurnEstimateUsd: 0.25,
  },
  {
    providerFamily: "claude",
    modelPrefix: "claude-fable-5-1",
    inputUsdPer1M: 15.0,
    outputUsdPer1M: 75.0,
    cachedInputUsdPer1M: 1.5,
    fallbackTurnEstimateUsd: 0.25,
  },
  {
    providerFamily: "claude",
    modelPrefix: "claude-opus-5-5",
    inputUsdPer1M: 15.0,
    outputUsdPer1M: 75.0,
    cachedInputUsdPer1M: 1.5,
    fallbackTurnEstimateUsd: 0.25,
  },
  {
    providerFamily: "claude",
    modelPrefix: "claude-opus-4",
    inputUsdPer1M: 15.0,
    outputUsdPer1M: 75.0,
    cachedInputUsdPer1M: 1.5,
    fallbackTurnEstimateUsd: 0.25,
  },
  {
    providerFamily: "claude",
    modelPrefix: "claude-opus-",
    inputUsdPer1M: 15.0,
    outputUsdPer1M: 75.0,
    cachedInputUsdPer1M: 1.5,
    fallbackTurnEstimateUsd: 0.25,
  },
  {
    providerFamily: "claude",
    modelPrefix: "claude-sonnet-",
    inputUsdPer1M: 3.0,
    outputUsdPer1M: 15.0,
    cachedInputUsdPer1M: 0.3,
    fallbackTurnEstimateUsd: 0.08,
  },
  {
    providerFamily: "claude",
    modelPrefix: "claude-haiku-",
    inputUsdPer1M: 0.8,
    outputUsdPer1M: 4.0,
    cachedInputUsdPer1M: 0.08,
    fallbackTurnEstimateUsd: 0.02,
  },
  // OpenAI Codex (ChatGPT)
  {
    providerFamily: "codex",
    modelPrefix: "gpt-6.2-astra",
    inputUsdPer1M: 5.0,
    outputUsdPer1M: 20.0,
    cachedInputUsdPer1M: 1.25,
    fallbackTurnEstimateUsd: 0.12,
  },
  {
    providerFamily: "codex",
    modelPrefix: "gpt-6-astra",
    inputUsdPer1M: 4.0,
    outputUsdPer1M: 16.0,
    cachedInputUsdPer1M: 1.0,
    fallbackTurnEstimateUsd: 0.1,
  },
  {
    providerFamily: "codex",
    modelPrefix: "gpt-5.3-codex",
    inputUsdPer1M: 2.0,
    outputUsdPer1M: 8.0,
    cachedInputUsdPer1M: 0.5,
    fallbackTurnEstimateUsd: 0.06,
  },
  {
    providerFamily: "codex",
    modelPrefix: "gpt-5-codex",
    inputUsdPer1M: 1.5,
    outputUsdPer1M: 6.0,
    cachedInputUsdPer1M: 0.375,
    fallbackTurnEstimateUsd: 0.05,
  },
  {
    providerFamily: "codex",
    modelPrefix: "gpt-5.",
    inputUsdPer1M: 1.5,
    outputUsdPer1M: 10.0,
    cachedInputUsdPer1M: 0.25,
    fallbackTurnEstimateUsd: 0.05,
  },
  {
    providerFamily: "codex",
    modelPrefix: "gpt-5",
    inputUsdPer1M: 1.25,
    outputUsdPer1M: 10.0,
    cachedInputUsdPer1M: 0.125,
    fallbackTurnEstimateUsd: 0.05,
  },
  // xAI Grok
  {
    providerFamily: "grok",
    modelPrefix: "grok-4",
    inputUsdPer1M: 3.0,
    outputUsdPer1M: 15.0,
    cachedInputUsdPer1M: 0.75,
    fallbackTurnEstimateUsd: 0.08,
  },
  {
    providerFamily: "grok",
    modelPrefix: "grok-code",
    inputUsdPer1M: 0.5,
    outputUsdPer1M: 2.0,
    cachedInputUsdPer1M: 0.125,
    fallbackTurnEstimateUsd: 0.02,
  },
  {
    providerFamily: "grok",
    modelPrefix: "grok-",
    inputUsdPer1M: 3.0,
    outputUsdPer1M: 15.0,
    cachedInputUsdPer1M: 0.75,
    fallbackTurnEstimateUsd: 0.08,
  },
  // Google Gemini
  {
    providerFamily: "gemini",
    modelPrefix: "gemini-4-neon",
    inputUsdPer1M: 2.5,
    outputUsdPer1M: 15.0,
    cachedInputUsdPer1M: 0.625,
    fallbackTurnEstimateUsd: 0.08,
  },
  {
    providerFamily: "gemini",
    modelPrefix: "gemini-4-",
    inputUsdPer1M: 2.5,
    outputUsdPer1M: 15.0,
    cachedInputUsdPer1M: 0.625,
    fallbackTurnEstimateUsd: 0.08,
  },
  {
    providerFamily: "gemini",
    modelPrefix: "gemini-3-pro",
    inputUsdPer1M: 2.0,
    outputUsdPer1M: 12.0,
    cachedInputUsdPer1M: 0.5,
    fallbackTurnEstimateUsd: 0.06,
  },
  {
    providerFamily: "gemini",
    modelPrefix: "gemini-3-",
    inputUsdPer1M: 1.5,
    outputUsdPer1M: 10.0,
    cachedInputUsdPer1M: 0.375,
    fallbackTurnEstimateUsd: 0.05,
  },
  {
    providerFamily: "gemini",
    modelPrefix: "gemini-2.5-pro",
    inputUsdPer1M: 1.25,
    outputUsdPer1M: 10.0,
    cachedInputUsdPer1M: 0.3125,
    fallbackTurnEstimateUsd: 0.05,
  },
  {
    providerFamily: "gemini",
    modelPrefix: "gemini-2.5-flash",
    inputUsdPer1M: 0.3,
    outputUsdPer1M: 2.5,
    cachedInputUsdPer1M: 0.075,
    fallbackTurnEstimateUsd: 0.015,
  },
];

export interface TurnTokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly providerReportedCostUsd?: number | null;
}

export interface ResolvedTurnPricing {
  readonly costUsd: number | null;
  readonly pricingSource: PricingSource;
  readonly tariffVersion: string;
}

const lookupModelTariff = (
  providerFamily: SupportedExecutionProvider,
  model: string,
  extraTariffs?: ReadonlyArray<ProviderModelTariff>,
): ProviderModelTariff | null => {
  const normalized = model.trim().toLowerCase();
  const candidates = [...(extraTariffs ?? []), ...PINNED_PROVIDER_TARIFFS]
    .filter((entry) => entry.providerFamily === providerFamily)
    .toSorted((a, b) => b.modelPrefix.length - a.modelPrefix.length);
  for (const entry of candidates) {
    if (normalized.startsWith(entry.modelPrefix.toLowerCase())) {
      return entry;
    }
  }
  return null;
};

const resolveTurnPricing = (input: {
  readonly providerFamily: SupportedExecutionProvider;
  readonly model: string;
  readonly usage?: TurnTokenUsage | null;
  readonly extraTariffs?: ReadonlyArray<ProviderModelTariff>;
}): ResolvedTurnPricing => {
  const reported = input.usage?.providerReportedCostUsd;
  if (typeof reported === "number" && Number.isFinite(reported) && reported >= 0) {
    return {
      costUsd: Math.round(reported * 1_000_000) / 1_000_000,
      pricingSource: "provider_reported",
      tariffVersion: TARIFF_TABLE_VERSION,
    };
  }
  const tariff = lookupModelTariff(input.providerFamily, input.model, input.extraTariffs);
  if (tariff === null) {
    return {
      costUsd: null,
      pricingSource: "unknown",
      tariffVersion: TARIFF_TABLE_VERSION,
    };
  }
  if (input.usage === undefined || input.usage === null) {
    return {
      costUsd: tariff.fallbackTurnEstimateUsd,
      pricingSource: "tariff_estimate",
      tariffVersion: TARIFF_TABLE_VERSION,
    };
  }
  const cachedTokens = Math.max(0, input.usage.cachedInputTokens ?? 0);
  const billableInput = Math.max(0, input.usage.inputTokens - cachedTokens);
  const outputTokens = Math.max(0, input.usage.outputTokens);
  const rawCost =
    (billableInput / 1_000_000) * tariff.inputUsdPer1M +
    (cachedTokens / 1_000_000) * tariff.cachedInputUsdPer1M +
    (outputTokens / 1_000_000) * tariff.outputUsdPer1M;
  return {
    costUsd: Math.round(rawCost * 1_000_000) / 1_000_000,
    pricingSource: "tariff_estimate",
    tariffVersion: TARIFF_TABLE_VERSION,
  };
};

export class AgentTurnTransportError extends Schema.TaggedError<AgentTurnTransportError>()(
  "AgentTurnTransportError",
  {
    reason: Schema.Literals(["provider_error", "interrupted", "invalid_input"]),
    message: Schema.String,
    threadId: Schema.optional(Schema.String),
    turnId: Schema.optional(Schema.String),
    usage: Schema.optional(Schema.Unknown),
  },
) {}

export interface AgentTurnDispatchRequest {
  readonly dispatchId: string;
  readonly correlationId: string;
  readonly projectId: string;
  readonly requestId: string;
  readonly nodeId: string;
  readonly stepId: string;
  readonly attemptId: string;
  readonly providerFamily: SupportedExecutionProvider;
  readonly model: string;
  readonly prompt: string;
  readonly workspacePath?: string | null;
  readonly threadId?: string | null;
  readonly timeoutMs: number;
  readonly role?: string | null;
}

export interface AgentTurnDispatchResult {
  readonly threadId: string;
  readonly turnId: string;
  readonly text: string;
  readonly status: "completed" | "failed" | "interrupted";
  readonly usage?: TurnTokenUsage | null;
  readonly errorMessage?: string | null;
}

/**
 * Pluggable live agent turn transport port.
 * Wave 2 binds this to `WorkflowAgentThreads` / orchestration-v2; unit tests inject deterministic mocks.
 */
export class AgentTurnTransportPort extends Context.Service<
  AgentTurnTransportPort,
  {
    readonly dispatchTurn: (
      request: AgentTurnDispatchRequest,
    ) => Effect.Effect<AgentTurnDispatchResult, AgentTurnTransportError>;
  }
>()("t3/factory/execution/ProviderMeteredDispatcher/AgentTurnTransportPort") {}

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export class ProviderDispatchError extends Schema.TaggedError<ProviderDispatchError>()(
  "ProviderDispatchError",
  {
    reason: Schema.Literals([
      "unsupported_provider",
      "pricing_unknown",
      "budget_cap_reached",
      "workspace_not_leased",
      "timed_out",
      "interrupted",
      "provider_failed",
      "output_contract_failed",
      "ledger_error",
      "budget_error",
    ]),
    message: Schema.String,
    dispatchId: Schema.optional(Schema.String),
  },
) {}

export interface DispatchMeteredStepInput<A = Schema.Json, I = unknown> {
  readonly correlationId: string;
  readonly projectId: ProjectId;
  readonly requestId: FactoryRequestId;
  readonly nodeId: string;
  readonly stepId: string;
  readonly attemptId: string;
  readonly providerFamily: ExecutionProviderFamily;
  readonly model: string;
  readonly prompt: string;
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
  readonly extraTariffs?: ReadonlyArray<ProviderModelTariff>;
  readonly now?: () => number;
}

export interface InterpreterStepHookOptions {
  readonly defaultProviderFamily: SupportedExecutionProvider;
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

export class ProviderMeteredDispatcher extends Context.Service<
  ProviderMeteredDispatcher,
  {
    readonly dispatchStep: <A = Schema.Json, I = unknown>(
      input: DispatchMeteredStepInput<A, I>,
    ) => Effect.Effect<MeteredStepResult<A>, ProviderDispatchError>;
    readonly makeInterpreterStepHook: (options: InterpreterStepHookOptions) => StepHandler;
  }
>()("t3/factory/execution/ProviderMeteredDispatcher") {}

const isSupportedProvider = (value: string): value is SupportedExecutionProvider =>
  (SUPPORTED_EXECUTION_PROVIDERS as ReadonlyArray<string>).includes(value);

const extractTurnUsageFromUnknown = (value: unknown): TurnTokenUsage | null => {
  if (typeof value !== "object" || value === null) return null;
  const obj = value as Record<string, unknown>;
  if (typeof obj.inputTokens !== "number" || typeof obj.outputTokens !== "number") return null;
  return {
    inputTokens: obj.inputTokens,
    outputTokens: obj.outputTokens,
    ...(typeof obj.cachedInputTokens === "number"
      ? { cachedInputTokens: obj.cachedInputTokens }
      : {}),
    ...(typeof obj.providerReportedCostUsd === "number"
      ? { providerReportedCostUsd: obj.providerReportedCostUsd }
      : {}),
  };
};

const make = Effect.fn("ProviderMeteredDispatcher.make")(function* (
  options: ProviderMeteredDispatcherOptions = {},
) {
  const ledger = yield* ExecutionLedgerStore;
  const budget = yield* BudgetEnforcementPort;
  const transport = yield* AgentTurnTransportPort;
  const ambientWorktreeOpt = yield* Effect.serviceOption(WorktreeSessionCoordinator);
  const ambientLeaseOpt = yield* Effect.serviceOption(LeasePort);
  const ambientWorkerRegistryOpt = yield* Effect.serviceOption(WorkerRegistryPort);

  const defaultTimeoutMs = Math.max(100, options.defaultTimeoutMs ?? 300_000);
  const currentTimeMs = (): Effect.Effect<number> =>
    options.now !== undefined ? Effect.sync(options.now) : Clock.currentTimeMillis;

  const checkBudgetBeforeDispatch = Effect.fn(
    "ProviderMeteredDispatcher.checkBudgetBeforeDispatch",
  )(function* (input: { readonly projectId: ProjectId; readonly requestId: FactoryRequestId }) {
    const decision = yield* budget
      .checkCanProceed({
        projectId: input.projectId,
        requestId: input.requestId,
      })
      .pipe(
        Effect.mapError(
          (err) =>
            new ProviderDispatchError({
              reason: "budget_error",
              message: `Budget pre-dispatch check failed: ${err.message}`,
            }),
        ),
      );
    if (!decision.allowed) {
      return yield* new ProviderDispatchError({
        reason: "budget_cap_reached",
        message: `Dispatch blocked before chargeable work (${decision.scopeKind}:${decision.scopeId}, ${decision.reason}): ${decision.message}`,
      });
    }
  });

  const executeSingleMeteredTurn = Effect.fn("ProviderMeteredDispatcher.executeSingleMeteredTurn")(
    function* (input: {
      readonly correlationId: string;
      readonly projectId: ProjectId;
      readonly requestId: FactoryRequestId;
      readonly nodeId: string;
      readonly stepId: string;
      readonly attemptId: string;
      readonly providerFamily: SupportedExecutionProvider;
      readonly model: string;
      readonly prompt: string;
      readonly workspacePath: string | null;
      readonly threadId: string | null;
      readonly role: string | null;
      readonly timeoutMs: number;
      readonly tariffs: ReadonlyArray<ProviderModelTariff>;
    }) {
      // 1. Fail closed before chargeable work if pricing is unknown
      const tariff = lookupModelTariff(input.providerFamily, input.model, input.tariffs);
      if (tariff === null) {
        return yield* new ProviderDispatchError({
          reason: "pricing_unknown",
          message: `Refusing dispatch for ${input.providerFamily}/${input.model}: pricing is unknown (no pinned tariff).`,
        });
      }

      // 2. Atomic pre-dispatch budget gate
      yield* checkBudgetBeforeDispatch({
        projectId: input.projectId,
        requestId: input.requestId,
      });

      // 3. Reserve durable dispatch row BEFORE calling provider transport
      const startedAtMs = yield* currentTimeMs();
      const dispatchId = `disp:${NodeCrypto.randomUUID()}`;
      yield* ledger
        .reserveDispatch({
          dispatchId,
          correlationId: input.correlationId,
          nodeId: input.nodeId,
          stepId: input.stepId,
          attemptId: input.attemptId,
          providerFamily: input.providerFamily,
          model: input.model,
          pricingSource: "tariff_estimate",
          nowMs: startedAtMs,
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new ProviderDispatchError({
                reason: "ledger_error",
                dispatchId,
                message: `Failed to reserve dispatch: ${err.message}`,
              }),
          ),
        );

      const settleAndRecordBudget = Effect.fn("ProviderMeteredDispatcher.settleAndRecordBudget")(
        function* (settlement: {
          readonly status: TerminalDispatchStatus;
          readonly structuredOutput?: Schema.Json | null;
          readonly usage?: TurnTokenUsage | null;
          readonly errorMessage?: string | null;
        }) {
          const endedAtMs = yield* currentTimeMs();
          const durationMs = Math.max(0, endedAtMs - startedAtMs);
          const pricing = resolveTurnPricing({
            providerFamily: input.providerFamily,
            model: input.model,
            usage: settlement.usage ?? null,
            extraTariffs: input.tariffs,
          });
          const costUsd = pricing.costUsd ?? tariff.fallbackTurnEstimateUsd;

          const settled = yield* ledger
            .settleDispatchOnce({
              dispatchId,
              status: settlement.status,
              structuredOutput: settlement.structuredOutput ?? null,
              usage:
                settlement.usage === undefined || settlement.usage === null
                  ? null
                  : {
                      inputTokens: settlement.usage.inputTokens,
                      outputTokens: settlement.usage.outputTokens,
                      cachedInputTokens: settlement.usage.cachedInputTokens ?? 0,
                      providerReportedCostUsd: settlement.usage.providerReportedCostUsd ?? null,
                      tariffVersion: pricing.tariffVersion,
                    },
              costUsd,
              durationMs,
              pricingSource: pricing.pricingSource,
              errorMessage: settlement.errorMessage ?? null,
              nowMs: endedAtMs,
            })
            .pipe(
              Effect.mapError(
                (err) =>
                  new ProviderDispatchError({
                    reason: "ledger_error",
                    dispatchId,
                    message: `Failed to settle dispatch ${dispatchId}: ${err.message}`,
                  }),
              ),
            );

          if (settled.settled) {
            yield* budget
              .recordUsage({
                projectId: input.projectId,
                requestId: input.requestId,
                turnsDelta: 1,
                durationMsDelta: durationMs,
                costUsdDelta: costUsd,
                nowMs: endedAtMs,
              })
              .pipe(
                Effect.mapError(
                  (err) =>
                    new ProviderDispatchError({
                      reason: "budget_error",
                      dispatchId,
                      message: `Failed to record budget usage for dispatch ${dispatchId}: ${err.message}`,
                    }),
                ),
              );
          }

          return { durationMs, costUsd, pricingSource: pricing.pricingSource };
        },
      );

      // 4. Dispatch turn with monotonic timeout AND exact-once interrupt settlement
      const turnOutcome = yield* transport
        .dispatchTurn({
          dispatchId,
          correlationId: input.correlationId,
          projectId: input.projectId,
          requestId: input.requestId,
          nodeId: input.nodeId,
          stepId: input.stepId,
          attemptId: input.attemptId,
          providerFamily: input.providerFamily,
          model: input.model,
          prompt: input.prompt,
          workspacePath: input.workspacePath,
          threadId: input.threadId,
          timeoutMs: input.timeoutMs,
          role: input.role,
        })
        .pipe(
          Effect.timeoutOption(Duration.millis(input.timeoutMs)),
          Effect.onInterrupt(() =>
            settleAndRecordBudget({
              status: "interrupted",
              errorMessage: "Turn interrupted before completion.",
            }).pipe(Effect.ignore),
          ),
          Effect.catch((transportErr) =>
            Effect.gen(function* () {
              const status: TerminalDispatchStatus =
                transportErr.reason === "interrupted" ? "interrupted" : "failed";
              yield* settleAndRecordBudget({
                status,
                usage: extractTurnUsageFromUnknown(transportErr.usage),
                errorMessage: transportErr.message,
              });
              return yield* new ProviderDispatchError({
                reason: status === "interrupted" ? "interrupted" : "provider_failed",
                dispatchId,
                message: transportErr.message,
              });
            }),
          ),
        );

      if (Option.isNone(turnOutcome)) {
        yield* settleAndRecordBudget({
          status: "timed_out",
          errorMessage: `Turn exceeded monotonic wall-clock timeout (${input.timeoutMs}ms).`,
        });
        return yield* new ProviderDispatchError({
          reason: "timed_out",
          dispatchId,
          message: `Dispatch ${dispatchId} timed out after ${input.timeoutMs}ms.`,
        });
      }

      const turn = turnOutcome.value;

      // Record thread/turn identity before settling
      yield* ledger
        .markDispatched({
          dispatchId,
          threadId: turn.threadId,
          turnId: turn.turnId,
          nowMs: yield* currentTimeMs(),
        })
        .pipe(Effect.ignore);

      if (turn.status !== "completed") {
        const status: TerminalDispatchStatus =
          turn.status === "interrupted" ? "interrupted" : "failed";
        yield* settleAndRecordBudget({
          status,
          usage: turn.usage ?? null,
          errorMessage: turn.errorMessage ?? `Turn ended with status "${turn.status}".`,
        });
        return yield* new ProviderDispatchError({
          reason: status === "interrupted" ? "interrupted" : "provider_failed",
          dispatchId,
          message: turn.errorMessage ?? `Provider turn ended with status "${turn.status}".`,
        });
      }

      const settledMeta = yield* settleAndRecordBudget({
        status: "completed",
        usage: turn.usage ?? null,
      });

      return {
        dispatchId,
        threadId: turn.threadId,
        turnId: turn.turnId,
        text: turn.text,
        durationMs: settledMeta.durationMs,
        costUsd: settledMeta.costUsd,
        pricingSource: settledMeta.pricingSource,
      };
    },
  );

  const dispatchStep: ProviderMeteredDispatcher["Service"]["dispatchStep"] = Effect.fn(
    "ProviderMeteredDispatcher.dispatchStep",
  )(function* <A = Schema.Json, I = unknown>(
    input: DispatchMeteredStepInput<A, I>,
  ): Effect.fn.Return<MeteredStepResult<A>, ProviderDispatchError> {
    if (!isSupportedProvider(input.providerFamily)) {
      return yield* new ProviderDispatchError({
        reason: "unsupported_provider",
        message: `Unsupported execution provider "${String(input.providerFamily)}". Supported: ${SUPPORTED_EXECUTION_PROVIDERS.join(", ")}.`,
      });
    }
    const timeoutMs = Math.max(50, input.timeoutMs ?? defaultTimeoutMs);
    const tariffs = [...(input.extraTariffs ?? []), ...(options.extraTariffs ?? [])];

    const firstTurn = yield* executeSingleMeteredTurn({
      correlationId: input.correlationId,
      projectId: input.projectId,
      requestId: input.requestId,
      nodeId: input.nodeId,
      stepId: input.stepId,
      attemptId: input.attemptId,
      providerFamily: input.providerFamily,
      model: input.model,
      prompt: input.prompt,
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
        message: `Step output failed schema validation and repair prompt did not fit budget: ${firstValidation.errors.join("; ")}`,
      });
    }

    // Bounded 1-shot repair turn — checks budget again inside executeSingleMeteredTurn!
    const repairTurn = yield* executeSingleMeteredTurn({
      correlationId: input.correlationId,
      projectId: input.projectId,
      requestId: input.requestId,
      nodeId: input.nodeId,
      stepId: input.stepId,
      attemptId: `${input.attemptId}:repair`,
      providerFamily: input.providerFamily,
      model: input.model,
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
        message: `Step output still failed schema validation after 1 repair attempt: ${secondValidation.errors.join("; ")}`,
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
      pricingSource: repairTurn.pricingSource,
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

        const ext = (context.node.extensions ?? {}) as Record<string, unknown>;
        const rawProvider =
          typeof ext.providerFamily === "string"
            ? ext.providerFamily
            : hookOptions.defaultProviderFamily;
        const model = typeof ext.model === "string" ? ext.model : hookOptions.defaultModel;
        const prompt =
          typeof ext.prompt === "string"
            ? ext.prompt
            : encodeUnknownJson({
                workflowId: context.definition.workflowId,
                nodeId: context.node.nodeId,
                label: context.node.label,
                role: context.node.role ?? null,
                templateId: context.node.templateId ?? null,
                pinnedTemplateVersion: context.pinnedTemplateVersion,
                input: context.input,
                outputs: context.outputs,
              });

        const correlationId = Option.isSome(corrOpt)
          ? corrOpt.value.correlationId
          : `corr:run:${context.runId}`;
        const projectId = ProjectId.make(
          Option.isSome(corrOpt) ? corrOpt.value.projectId : context.definition.projectId,
        );
        const requestId = FactoryRequestId.make(
          Option.isSome(corrOpt) ? corrOpt.value.requestId : `req:run:${context.runId}`,
        );
        const corr = Option.getOrUndefined(corrOpt);
        const worktreeCoordinator =
          hookOptions.worktreeCoordinator ?? Option.getOrUndefined(ambientWorktreeOpt);
        const leasePort = hookOptions.leasePort ?? Option.getOrUndefined(ambientLeaseOpt);
        const workerRegistry =
          hookOptions.workerRegistry ?? Option.getOrUndefined(ambientWorkerRegistryOpt);

        let workspacePath =
          hookOptions.resolveWorkspacePath !== undefined
            ? yield* hookOptions.resolveWorkspacePath(context.runId)
            : (corr?.workspacePath ?? null);

        if ((workspacePath === null || workspacePath.trim().length === 0) && corr !== undefined) {
          const latestManifestOpt = yield* ledger
            .getLatestCandidateManifest(corr.correlationId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          if (Option.isSome(latestManifestOpt)) {
            workspacePath = latestManifestOpt.value.workspacePath;
          }
        }

        let preparedBaseSha: string | null = corr?.baseSha ?? null;
        let preparedBranchName: string | null = corr?.prBranch ?? null;
        let preparedWorktreeRoot: string | null =
          corr?.worktreeRoot ?? hookOptions.defaultWorktreeRoot ?? null;
        let preparedLockfileDigest: string | undefined;

        // C-1 & C-2: Automatically prepare isolated worktree session BEFORE dispatching builder
        // when WorktreeSessionCoordinator is mounted and repo/baseRef are bound on the correlation.
        if (
          (workspacePath === null || workspacePath.trim().length === 0) &&
          worktreeCoordinator !== undefined
        ) {
          const repoPath = corr?.repoPath ?? hookOptions.defaultRepoPath ?? null;
          const baseRef = corr?.baseBranch ?? corr?.baseSha ?? hookOptions.defaultBaseRef ?? null;
          if (
            repoPath !== null &&
            repoPath.trim().length > 0 &&
            preparedWorktreeRoot !== null &&
            preparedWorktreeRoot.trim().length > 0 &&
            baseRef !== null &&
            baseRef.trim().length > 0
          ) {
            const prepared = yield* worktreeCoordinator
              .prepareSession({
                repoPath,
                worktreeRoot: preparedWorktreeRoot,
                correlationId,
                baseRef,
                ...(preparedBranchName !== null ? { branchName: preparedBranchName } : {}),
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
            preparedBaseSha = prepared.baseSha;
            preparedBranchName = prepared.branchName;
            preparedLockfileDigest = prepared.lockfileDigest;
          }
        }

        // C-2: Fail closed with `workspace_not_leased` if no isolated worktree is leased.
        // NEVER fall back to project root or process.cwd().
        if (
          (hookOptions.requireLeasedWorkspace ?? true) &&
          (workspacePath === null || workspacePath.trim().length === 0)
        ) {
          return yield* new FactoryAuthoringError({
            reason: "store",
            message: `workspace_not_leased: Refusing to dispatch step "${context.node.nodeId}" for run ${context.runId} without an active leased worktree workspace.`,
          });
        }

        const timeoutMs =
          context.node.budget?.maxDurationMs ?? hookOptions.defaultTimeoutMs ?? defaultTimeoutMs;

        // Glue 2 (C-1): Resolve or auto-acquire a scoped C1 lease when WorktreeSessionCoordinator
        // & LeasePort are mounted so interpreter builder steps genuinely finalize a CandidateManifest
        // in production (and release auto-acquired leases cleanly on completion or failure).
        const typedStepId = FactoryStepId.make(context.node.nodeId);
        let activeLease: LeaseRecord | undefined;
        let autoAcquiredLease: LeaseRecord | null = null;

        if (
          worktreeCoordinator !== undefined &&
          leasePort !== undefined &&
          workspacePath !== null &&
          workspacePath.trim().length > 0 &&
          preparedWorktreeRoot !== null &&
          preparedBaseSha !== null &&
          preparedBranchName !== null
        ) {
          const stepLeaseOpt = yield* leasePort
            .getActiveLease(typedStepId, requestId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          activeLease = Option.isSome(stepLeaseOpt)
            ? stepLeaseOpt.value
            : (yield* leasePort
                .listLeases({ projectId, requestId, activeOnly: true })
                .pipe(Effect.orElseSucceed(() => [])))[0];

          if (activeLease === undefined) {
            const localWorkerId = WorkerId.make("worker:local-coordinator");
            let workerReady = workerRegistry === undefined;
            if (workerRegistry !== undefined) {
              const existingWorkerOpt = yield* workerRegistry
                .getWorker(localWorkerId)
                .pipe(Effect.orElseSucceed(() => Option.none()));
              if (Option.isSome(existingWorkerOpt)) {
                workerReady = existingWorkerOpt.value.status === "active";
              } else {
                const platform = yield* HostProcess.Platform;
                const workerOs =
                  platform === "darwin" ? "macos" : platform === "win32" ? "windows" : "linux";
                const enrolled = yield* workerRegistry
                  .enroll({
                    workerId: localWorkerId,
                    hostName: "local-coordinator",
                    os: workerOs,
                    capabilities: [TrimmedNonEmptyString.make("headless.build")],
                    interactiveSlotsTotal: 1,
                    headlessSlotsTotal: 8,
                    allowedProjectIds: null,
                  })
                  .pipe(
                    Effect.as(true),
                    Effect.catch((err) => Effect.succeed(err.reason === "already_exists")),
                  );
                workerReady = enrolled;
              }
            }

            if (workerReady) {
              const acquired = yield* leasePort
                .acquire({
                  workerId: localWorkerId,
                  projectId,
                  requestId,
                  runId: context.runId,
                  stepId: typedStepId,
                  attemptId: FactoryAttemptId.make(`${context.runId}:${context.node.nodeId}`),
                  slotId: SlotId.make(`slot:local:${context.node.nodeId}`),
                  poolKind: "headless",
                  emitterId: FactoryEmitterId.make(`emitter:local:${localWorkerId}`),
                  emitterEpoch: FactoryEmitterEpoch.make(1),
                  ttlMs: Math.max(60_000, timeoutMs + 60_000),
                })
                .pipe(Effect.orElseSucceed(() => null));
              if (acquired !== null) {
                activeLease = acquired;
                autoAcquiredLease = acquired;
              }
            }
          }
        }

        const runAndFinalize = Effect.gen(function* () {
          const result = yield* dispatchStep({
            correlationId,
            projectId,
            requestId,
            nodeId: context.node.nodeId,
            stepId: context.node.nodeId,
            attemptId: `${context.runId}:${context.node.nodeId}`,
            providerFamily: rawProvider as ExecutionProviderFamily,
            model,
            prompt,
            workspacePath,
            role: context.node.role ?? null,
            timeoutMs,
          }).pipe(
            Effect.mapError(
              (err) =>
                new FactoryAuthoringError({
                  reason: err.reason === "unsupported_provider" ? "invalid_input" : "store",
                  message: `Provider step "${context.node.nodeId}" failed (${err.reason}): ${err.message}`,
                }),
            ),
          );

          // C-1: Finalize CandidateManifest after builder step commits inside the leased worktree.
          if (
            worktreeCoordinator !== undefined &&
            leasePort !== undefined &&
            workspacePath !== null &&
            workspacePath.trim().length > 0 &&
            preparedWorktreeRoot !== null &&
            preparedBaseSha !== null &&
            preparedBranchName !== null
          ) {
            // Re-check lease in case an external worker acquired one during the step.
            const leaseForFinalize =
              activeLease ??
              Option.getOrUndefined(
                yield* leasePort
                  .getActiveLease(typedStepId, requestId)
                  .pipe(Effect.orElseSucceed(() => Option.none())),
              ) ??
              (yield* leasePort
                .listLeases({ projectId, requestId, activeOnly: true })
                .pipe(Effect.orElseSucceed(() => [])))[0];

            if (leaseForFinalize !== undefined) {
              yield* worktreeCoordinator
                .finalizeCandidate({
                  worktreeRoot: preparedWorktreeRoot,
                  workspacePath,
                  correlationId,
                  projectId,
                  requestId,
                  runId: context.runId,
                  stepId: leaseForFinalize.stepId,
                  attemptId: leaseForFinalize.attemptId,
                  workerId: leaseForFinalize.workerId,
                  leaseId: leaseForFinalize.leaseId,
                  leaseFence: leaseForFinalize.fenceToken,
                  baseSha: preparedBaseSha,
                  branchName: preparedBranchName,
                  ...(preparedLockfileDigest !== undefined
                    ? { lockfileDigest: preparedLockfileDigest }
                    : {}),
                })
                .pipe(
                  Effect.catch((err) => {
                    // Non-code steps that did not advance commits do not fail; security/fence/path errors propagate!
                    if (err.reason === "no_commit_advance") {
                      return Effect.void;
                    }
                    return Effect.fail(
                      new FactoryAuthoringError({
                        reason: "store",
                        message: `Candidate finalization failed after step "${context.node.nodeId}" (${err.reason}): ${err.message}`,
                      }),
                    );
                  }),
                );
            }
          }

          return {
            output: result.structuredOutput as Schema.Json,
            turnsUsed: result.turnsUsed,
            durationMs: result.durationMs,
            costUsd: result.costUsd,
          };
        });

        return yield* autoAcquiredLease !== null && leasePort !== undefined
          ? runAndFinalize.pipe(
              Effect.ensuring(
                leasePort
                  .release({
                    leaseId: autoAcquiredLease.leaseId,
                    workerId: autoAcquiredLease.workerId,
                    fenceToken: autoAcquiredLease.fenceToken,
                  })
                  .pipe(Effect.ignore),
              ),
            )
          : runAndFinalize;
      });

  return ProviderMeteredDispatcher.of({
    dispatchStep,
    makeInterpreterStepHook,
  });
});

export const layerWith = (
  options: ProviderMeteredDispatcherOptions = {},
): Layer.Layer<
  ProviderMeteredDispatcher,
  never,
  ExecutionLedgerStore | BudgetEnforcementPort | AgentTurnTransportPort
> => Layer.effect(ProviderMeteredDispatcher, make(options));

export const layer: Layer.Layer<
  ProviderMeteredDispatcher,
  never,
  ExecutionLedgerStore | BudgetEnforcementPort | AgentTurnTransportPort
> = layerWith();
