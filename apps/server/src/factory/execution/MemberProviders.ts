import { APP_ENV_PREFIX } from "@t3tools/contracts/appIdentity";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import {
  ClaudeSettings,
  resolveReportedProviderEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { isAwaitedWork } from "../../orchestration-v2/RestartBackgroundNote.ts";
import { BUILDER_DRIVERS } from "../builder/BuilderSessions.ts";
import type {
  AgentTurnDispatchRequest,
  SupportedExecutionProvider,
} from "./ProviderMeteredDispatcher.ts";

const PROVIDER_DRIVER_ALIASES: Readonly<Record<SupportedExecutionProvider, ReadonlyArray<string>>> =
  {
    claude: ["claude", "claudecode", "claudeagent", "claude-agent", "anthropic"],
    codex: ["codex", "openai"],
    grok: ["grok", "xai", "opencode"],
    gemini: ["gemini", "google", "opencode"],
  };

const Pin = Schema.Struct({
  projectId: ProjectId,
  actorId: SteeringAuthorId,
  providerFamily: Schema.Literals(["codex", "claude", "grok", "gemini"]),
  instanceId: ProviderInstanceId,
});
type Pin = typeof Pin.Type;
const keyFor = (pin: Pin) => JSON.stringify([pin.projectId, pin.actorId, pin.providerFamily]);
const decodePins = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Pin)), {
  onExcessProperty: "error",
});

// Only an absent setting permits the legacy router. Never expose raw configuration in an error.
export const readMemberProviderPins = Effect.gen(function* () {
  const provider = yield* ConfigProvider.ConfigProvider;
  const key = "T3CODE_FACTORY_MEMBER_PROVIDERS";
  const raw = yield* provider.load([key]);
  if (raw === undefined) {
    // Effect treats an empty string as missing. The parent still lists it, either
    // as a literal key for fromUnknown or split on underscores for fromEnv.
    const root = yield* provider.load([]);
    if (root?._tag === "Record" && root.keys.has(key)) return [];
    const parent = yield* provider.load(["T3CODE", "FACTORY", "MEMBER"]);
    return parent?._tag === "Record" && parent.keys.has("PROVIDERS") ? [] : undefined;
  }
  if (raw._tag !== "Value") return null;
  const pins = yield* decodePins(raw.value);
  const instances = new Set<string>();
  const assignments = new Set<string>();
  for (const pin of pins) {
    const key = keyFor(pin);
    if (instances.has(pin.instanceId) || assignments.has(key)) return null;
    assignments.add(key);
    instances.add(pin.instanceId);
  }
  return pins;
});
export const memberProviderPins = readMemberProviderPins.pipe(
  Effect.map((pins) => (pins === null ? [] : pins)),
  Effect.orElseSucceed(() => []),
);

const findPin = (
  pins: readonly Pin[],
  projectId: string,
  actorId: string | null | undefined,
  family: SupportedExecutionProvider,
) =>
  pins.find(
    (p) => p.projectId === projectId && p.actorId === actorId && p.providerFamily === family,
  );

type ProviderRequest = Pick<AgentTurnDispatchRequest, "projectId" | "providerFamily" | "model">;

const isProviderFamily = Schema.is(Pin.fields.providerFamily);

export const executionDefaults = (provider: string | undefined, model: string | undefined) => {
  const family = provider?.trim() || "claude";
  const providerFamily = isProviderFamily(family) ? family : null;
  // No built-in model: one this server's provider does not offer fails every build.
  return { providerFamily, model: model?.trim() ?? "" };
};

export const defaultModelUnsetMessage = (family: string) =>
  `No default model is chosen for Factory builds, so no turn was sent. A project owner can choose one under Board → Project setup → Default model (a ${family} model), then start again. A server administrator can also set ${APP_ENV_PREFIX}FACTORY_DEFAULT_MODEL.`;

// Catalog selection and receipt readback must agree before spending a turn.
export const matchesMeteredModel = (requested: string, reported: string) => {
  const model = requested.replace(/\[1m\]$/i, "");
  const observed = reported.replace(/\[1m\]$/i, "");
  return observed === model || observed.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, "") === model;
};

export const supportsMeteredModel = (provider: ServerProvider, requested: string) => {
  if (provider.models.some((model) => model.slug === requested)) return true;
  const matches = provider.models.filter((model) => model.aliases?.includes(requested));
  return matches.length === 1 && matchesMeteredModel(requested, matches[0]!.slug);
};

const canBuild = (provider: ServerProvider, family: SupportedExecutionProvider) =>
  provider.enabled &&
  provider.installed &&
  isProviderAvailable(provider) &&
  provider.status !== "error" &&
  provider.status !== "disabled" &&
  provider.auth.status !== "unauthenticated" &&
  provider.supportedRuntimeModes?.includes("full-access") !== false &&
  BUILDER_DRIVERS.has(provider.driver) &&
  PROVIDER_DRIVER_ALIASES[family].includes(provider.driver.toLowerCase());

const supportsRequest = (provider: ServerProvider, request: ProviderRequest) =>
  canBuild(provider, request.providerFamily) &&
  provider.models.some(
    (model) => model.slug === request.model || model.aliases?.includes(request.model),
  );

const decodeReviewerConfig = Schema.decodeUnknownOption(ClaudeSettings);
export function reviewerConfig(
  current: ServerSettings,
  projectId: ProjectId,
  provider: ServerProvider,
  model: string,
  policy?: ManagedPolicySummary,
) {
  const entry = current.providerInstances[provider.instanceId];
  if (
    provider.driver !== "claudeAgent" ||
    provider.auth.status !== "authenticated" ||
    !provider.version ||
    compareSemverVersions(provider.version, "2.1.350") < 0 ||
    !/^claude-[a-z0-9-]+$/.test(model) ||
    !provider.models.some((m) => !m.isCustom && m.slug === model) ||
    !resolveReportedProviderEnabled(current, projectId, provider) ||
    (entry && entry.driver !== provider.driver) ||
    entry?.environment?.length ||
    (policy?.limits?.maxRuntimeMode && policy.limits.maxRuntimeMode !== "full-access")
  )
    return;
  const config = decodeReviewerConfig(entry?.config ?? {});
  return config._tag === "Some" && !config.value.launchArgs.trim() ? config.value : undefined;
}
const FAMILIES = Object.keys(PROVIDER_DRIVER_ALIASES) as SupportedExecutionProvider[];

export const builderEffortDescriptor = (model: ServerProvider["models"][number]) => {
  const descriptor = model.capabilities?.optionDescriptors?.find(
    (option) =>
      option.id === "reasoningEffort" || option.id === "effort" || option.role === "reasoning",
  );
  if (descriptor?.type !== "select") return undefined;
  const options = descriptor.options.filter(
    ({ id }) => !descriptor.promptInjectedValues?.includes(id),
  );
  return options.length ? { ...descriptor, options } : undefined;
};

/** Models a connected provider can build with, for the Board's default model choice. */
export const builderModelChoices = (providers: readonly ServerProvider[]) => {
  const seen = new Set<string>();
  return providers.flatMap((provider) =>
    provider.models.flatMap((model) => {
      // OpenCode serves several families; its model names say which.
      const family = FAMILIES.find(
        (candidate) =>
          canBuild(provider, candidate) &&
          (provider.driver.toLowerCase() !== "opencode" || model.slug.startsWith(candidate)),
      );
      const key = family && JSON.stringify([family, model.slug]);
      if (!family || !key || seen.has(key)) return [];
      seen.add(key);
      const descriptor = builderEffortDescriptor(model);
      const defaultId =
        descriptor?.options.find((option) => option.id === descriptor.currentValue)?.id ??
        descriptor?.options.find((option) => option.isDefault)?.id;
      return [
        {
          providerFamily: family,
          model: model.slug,
          label: model.name,
          ...(descriptor
            ? {
                efforts: descriptor.options.map(({ id, label }) => ({
                  id,
                  label,
                  ...(id === defaultId ? { isDefault: true } : {}),
                })),
              }
            : {}),
        },
      ];
    }),
  );
};

export const matchLocalProvider = (
  pins: readonly Pin[] | undefined,
  actorId: string | null | undefined,
  request: ProviderRequest,
  providers: readonly ServerProvider[],
): ServerProvider | "ambiguous" | "unsupported" | "unassigned" => {
  const pin = pins && findPin(pins, request.projectId, actorId, request.providerFamily);
  if (pins && !pin) return "unassigned";
  const matches = providers.filter((provider) =>
    pin ? provider.instanceId === pin.instanceId : supportsRequest(provider, request),
  );
  if (matches.length > 1) return "ambiguous";
  const match = matches[0];
  return match && (!pin || supportsRequest(match, request)) ? match : "unsupported";
};

/** Why no provider can run the step, for the owner; null when one can. */
export const explainNoProvider = (
  pins: readonly Pin[] | undefined,
  actorId: string | null | undefined,
  request: ProviderRequest,
  providers: readonly ServerProvider[],
): string | null => {
  const family = request.providerFamily;
  if (!request.model) return defaultModelUnsetMessage(family);
  const pin = pins && findPin(pins, request.projectId, actorId, family);
  if (pins && !pin)
    return `No ${family} provider is assigned to the person who started this request in this project. Ask the server administrator to assign one, then start again.`;
  const candidates = providers.filter((provider) =>
    pin
      ? provider.instanceId === pin.instanceId
      : PROVIDER_DRIVER_ALIASES[family].includes(provider.driver.toLowerCase()),
  );
  if (pin && candidates.length === 0)
    return `The ${family} provider assigned to this project ("${pin.instanceId}") is no longer on this server. Ask the server administrator to assign another, then start again.`;
  if (candidates.length === 0)
    return `No ${family} provider is set up on this server. Add one in Settings → Providers, then start again.`;
  const ready = candidates.filter(
    (provider) =>
      supportsRequest(provider, request) && supportsMeteredModel(provider, request.model),
  );
  if (ready.length > 1)
    return `More than one ${family} provider could run this step, so Factory did not pick one. Ask the server administrator to assign one to this project, then start again.`;
  if (ready.length === 1) return null;
  const [first] = candidates;
  if (!first) return null;
  const label = first.displayName ?? first.instanceId;
  const name = `The ${label} provider`;
  if (!first.enabled || first.status === "disabled")
    return `${name} is turned off on this server. Turn it on in Settings → Providers, then start again.`;
  if (!first.installed)
    return `${name} is not installed on this server. Install it and check it in Settings → Providers, then start again.`;
  if (first.auth.status === "unauthenticated")
    return `${name} is signed out. Sign in to it in Settings → Providers, then start again.`;
  if (!isProviderAvailable(first) || first.status === "error")
    return `${name} is not working right now. Settings → Providers shows why; fix it there, then start again.`;
  if (
    !BUILDER_DRIVERS.has(first.driver) ||
    first.supportedRuntimeModes?.includes("full-access") === false
  )
    return `${name} cannot run Factory builds, which need full access to the checkout. Ask the server administrator to choose another provider, then start again.`;
  if (
    !first.models.some(
      (model) => model.slug === request.model || model.aliases?.includes(request.model),
    )
  )
    return `${name} does not offer the model "${request.model}". Ask the server administrator to choose a model it offers, then start again.`;
  return `Factory has no price for the model "${request.model}" on the ${label} provider, so it sent no turn. Ask the server administrator to choose a model with a known price, then start again.`;
};

/** The default model is unset, or no provider that could run the request offers it. */
export const defaultModelProblem = (
  pins: readonly Pin[] | undefined,
  actorId: string | null | undefined,
  request: ProviderRequest,
  providers: readonly ServerProvider[] | undefined,
) => {
  if (!request.model) return { reason: "unset" as const };
  if (!providers) return undefined;
  const pin = pins && findPin(pins, request.projectId, actorId, request.providerFamily);
  if (pins && !pin) return undefined;
  // An unusable provider, or one with no model list yet, is a provider problem: it cannot show
  // that a model is not offered.
  const candidates = providers.filter(
    (provider) =>
      (pin
        ? provider.instanceId === pin.instanceId
        : PROVIDER_DRIVER_ALIASES[request.providerFamily].includes(
            provider.driver.toLowerCase(),
          )) &&
      provider.enabled &&
      provider.installed &&
      isProviderAvailable(provider) &&
      provider.status !== "error" &&
      provider.status !== "disabled" &&
      provider.auth.status !== "unauthenticated" &&
      provider.models.length > 0,
  );
  const offered = candidates.some((provider) =>
    provider.models.some(
      (model) => model.slug === request.model || model.aliases?.includes(request.model),
    ),
  );
  return candidates.length > 0 && !offered
    ? { reason: "not_offered" as const, model: request.model }
    : undefined;
};

/** A provider that could serve the request has not finished its first check, so no match is not yet a verdict. */
export const awaitsFirstCheck = (
  pins: readonly Pin[] | undefined,
  actorId: string | null | undefined,
  request: ProviderRequest,
  providers: readonly ServerProvider[],
  awaiting: readonly ProviderInstanceId[],
) => {
  const pin = pins && findPin(pins, request.projectId, actorId, request.providerFamily);
  if (pins && !pin) return false;
  return providers.some(
    (provider) =>
      awaiting.includes(provider.instanceId) &&
      (pin
        ? provider.instanceId === pin.instanceId
        : provider.enabled &&
          PROVIDER_DRIVER_ALIASES[request.providerFamily].includes(provider.driver.toLowerCase())),
  );
};

export const selectLocalProvider = Effect.fn("MemberProviders.selectLocalProvider")(function* (
  pins: readonly Pin[] | undefined,
  sql: SqlClient.SqlClient | undefined,
  request: AgentTurnDispatchRequest,
  providers: readonly ServerProvider[],
) {
  let actorId: string | null | undefined;
  if (pins !== undefined) {
    if (!sql) return null;
    const [owner] = yield* sql<{ pm_actor_id: string | null }>`
    SELECT pm_actor_id FROM factory_execution_correlations WHERE correlation_id=${request.correlationId}
      AND project_id=${request.projectId} AND request_id=${request.requestId}
  `;
    actorId = owner?.pm_actor_id;
  }
  const match = matchLocalProvider(pins, actorId, request, providers);
  return typeof match === "string" || !supportsMeteredModel(match, request.model)
    ? null
    : match.instanceId;
});

export const allowsMemberProviderReservation = (
  projectId: string,
  actorId: string | null | undefined,
  family: SupportedExecutionProvider,
) =>
  memberProviderPins.pipe(
    Effect.map(
      (pins) => pins === undefined || findPin(pins, projectId, actorId, family) !== undefined,
    ),
  );

interface PriorReceipt {
  readonly turn_id: string;
  readonly attempt_id: string;
  readonly node_id: string;
  readonly step_id: string;
  readonly debit_pending: number;
  readonly settled_at_ms: number | null;
  readonly project_id: string | null;
  readonly request_id: string | null;
  readonly billing_actor_id: string | null;
  readonly provider_family: string;
  readonly provider_instance_id: string | null;
  readonly model: string;
  readonly input_digest: string | null;
  readonly status: string;
}

export const resolveMemberProvider = Effect.fn("MemberProviders.resolve")(function* (
  pins: readonly Pin[] | undefined,
  sql: SqlClient.SqlClient | undefined,
  request: AgentTurnDispatchRequest,
  providers: readonly ServerProvider[],
) {
  if (!sql || pins?.length === 0) return null;
  const [owner] = yield* sql<{
    billing_actor_id: string | null;
    provider_instance_id: string | null;
    run_id: string;
  }>`
    SELECT d.billing_actor_id, d.provider_instance_id, c.interpreted_run_id AS run_id
    FROM factory_dispatch_outbox d JOIN factory_execution_correlations c
      ON c.correlation_id=d.correlation_id AND c.project_id=d.project_id AND c.request_id=d.request_id
      AND c.pm_actor_id IS d.billing_actor_id
    WHERE d.dispatch_id=${request.dispatchId} AND d.correlation_id=${request.correlationId}
      AND d.project_id=${request.projectId} AND d.request_id=${request.requestId}
      AND d.node_id=${request.nodeId} AND d.step_id=${request.stepId} AND d.attempt_id=${request.attemptId}
      AND d.provider_family=${request.providerFamily} AND d.model=${request.model}
      AND d.status='reserved' AND d.settled_at_ms IS NULL AND d.turn_id IS NULL
      AND d.thread_id IS ${request.threadId ?? null} AND length(d.input_digest)>0
      AND length(c.interpreted_run_id)>0
      AND d.attempt_id IN (c.interpreted_run_id || ':' || d.node_id,c.interpreted_run_id || ':' || d.node_id || ':repair')
  `;
  if (!owner) return null;
  const instanceId =
    pins === undefined
      ? yield* selectLocalProvider(undefined, sql, request, providers)
      : findPin(pins, request.projectId, owner.billing_actor_id, request.providerFamily)
          ?.instanceId;
  if (
    !instanceId ||
    (owner.provider_instance_id !== null && owner.provider_instance_id !== instanceId)
  )
    return null;
  const matches = providers.filter((p) => p.instanceId === instanceId);
  const provider = matches[0];
  if (
    matches.length !== 1 ||
    !provider ||
    !supportsRequest(provider, request) ||
    !supportsMeteredModel(provider, request.model)
  )
    return null;
  if (request.threadId == null) return { instanceId, model: request.model, turnIds: [] };

  // Correlations survive corrections. Only completed receipts from the currently bound
  // interpreted run may establish a continuation. The new reservation is never evidence.
  const receipts = yield* sql<PriorReceipt>`
    SELECT turn_id,attempt_id,node_id,step_id,project_id,request_id,billing_actor_id,provider_family,
           provider_instance_id,model,input_digest,status,debit_pending,settled_at_ms
    FROM factory_dispatch_outbox
    WHERE correlation_id=${request.correlationId} AND thread_id=${request.threadId}
      AND dispatch_id<>${request.dispatchId} AND turn_id IS NOT NULL
  `;
  const original = owner.run_id + ":" + request.nodeId;
  if (
    request.attemptId === original + ":repair" &&
    receipts.filter(
      (row) =>
        row.attempt_id === original &&
        row.node_id === request.nodeId &&
        row.step_id === request.stepId,
    ).length !== 1
  )
    return null;
  if (
    !receipts.length ||
    receipts.some((row) => {
      const attempt = owner.run_id + ":" + row.node_id;
      return (
        !row.input_digest ||
        row.status !== "completed" ||
        row.settled_at_ms === null ||
        row.debit_pending !== 0 ||
        row.billing_actor_id !== owner.billing_actor_id ||
        row.project_id !== request.projectId ||
        row.request_id !== request.requestId ||
        row.provider_family !== request.providerFamily ||
        (row.provider_instance_id !== null && row.provider_instance_id !== instanceId) ||
        row.model !== request.model ||
        (row.attempt_id !== attempt && row.attempt_id !== attempt + ":repair")
      );
    })
  )
    return null;
  return { instanceId, model: request.model, turnIds: receipts.map((r) => r.turn_id) };
});

export function matchesRestartContinuation(
  source:
    | {
        readonly id: string;
        readonly status: string;
        readonly restartCancelledBackgroundWork?: OrchestrationV2Run["restartCancelledBackgroundWork"];
      }
    | undefined,
  continuation: {
    readonly restartContinuationOfRunId?: string | undefined;
    readonly userMessageId?: string;
  },
) {
  if (!source || source.id !== continuation.restartContinuationOfRunId) return false;
  const lostAwaitedWork =
    (source.status === "completed" || source.status === "waiting") &&
    source.restartCancelledBackgroundWork?.some(isAwaitedWork);
  return (
    (lostAwaitedWork || ["cancelled", "interrupted", "failed"].includes(source.status)) &&
    continuation.userMessageId === `message:restart-continuation:${source.id}`
  );
}

export function matchesMemberThread(
  pin: { readonly instanceId: string; readonly model: string; readonly turnIds: readonly string[] },
  projection: {
    readonly thread: {
      readonly modelSelection: { readonly instanceId: string; readonly model: string };
    };
    readonly runs: readonly {
      readonly id: string;
      readonly providerInstanceId: string;
      readonly modelSelection: { readonly instanceId: string; readonly model: string };
      readonly status: string;
      readonly restartContinuationOfRunId?: string | undefined;
      readonly restartCancelledBackgroundWork?: OrchestrationV2Run["restartCancelledBackgroundWork"];
      readonly userMessageId?: string;
    }[];
  },
) {
  const ids = new Set(pin.turnIds);
  return (
    ids.size > 0 &&
    ids.size === pin.turnIds.length &&
    projection.thread.modelSelection.instanceId === pin.instanceId &&
    projection.thread.modelSelection.model === pin.model &&
    projection.runs.every((run, index, runs) => {
      if (
        run.providerInstanceId !== pin.instanceId ||
        run.modelSelection.instanceId !== pin.instanceId ||
        run.modelSelection.model !== pin.model
      )
        return false;
      const continued = runs[index + 1]?.restartContinuationOfRunId === run.id;
      if (!continued && run.status !== "completed") return false;
      if (run.restartContinuationOfRunId === undefined) return ids.delete(run.id);
      return matchesRestartContinuation(runs[index - 1], run);
    }) &&
    ids.size === 0
  );
}
