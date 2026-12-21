import { Link } from "@tanstack/react-router";
import { RegistryContext } from "@effect/atom-react";
import {
  FACTORY_BUILDER_MODEL_PLUGIN,
  type EnvironmentId,
  type FactoryRolesListProjectMembersResult,
  type ProjectId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useAtomValue } from "@effect/atom-react";
import { factoryAuthoringEnvironment } from "../authoring/authoringRpc";
import { publishSecondReview } from "../authoring/IntakeStarter";
import { factoryLocation } from "./factoryLocation";
import { useGT, useMessages } from "gt-react";
import { useContext, useId, useState } from "react";
import {
  openComputerSetup,
  useCanSetUpComputer,
} from "../../components/onboarding/ComputerSetupHost";
import { Button } from "../../components/ui/button";
import { ModelPriceSetup } from "./ModelPriceSetup";
import { saveConnection } from "./connectionRpc";
import { environmentProvidersIgnoringCheckedAtAtom } from "../../state/server";
import { providerAuthLabel } from "../../components/settings/providerStatus";
import { RedactedSensitiveText } from "../../components/settings/RedactedSensitiveText";

type Setup = NonNullable<FactoryRolesListProjectMembersResult["readiness"]>;
type Choice = NonNullable<Setup["modelChoices"]>[number];

const PROVIDER_NAMES: Record<Choice["providerFamily"], string> = {
  claude: "Claude",
  codex: "Codex",
  grok: "Grok",
  gemini: "Gemini",
};

const keyOf = (choice: Pick<Choice, "providerFamily" | "model">) =>
  `${choice.providerFamily}:${choice.model}`;

/** Opens the computer setup on its agents. Offer it only to someone who may set up the computer. */
export function ConnectAiAccount({
  environmentId,
  projectId,
  refresh,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  refresh: () => void;
}) {
  const gt = useGT();
  return (
    <Button
      size="sm"
      onClick={() => openComputerSetup({ environmentId, projectId, onClose: refresh })}
    >{gt`Connect an AI account`}</Button>
  );
}

/** The project's default builder model, picked from the models its connected providers offer. */
export function DefaultModelSetup({
  environmentId,
  setup,
  owner,
  refresh,
}: {
  environmentId: EnvironmentId;
  setup: Setup;
  owner: boolean;
  refresh: (saved?: boolean) => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const canSetUp = useCanSetUpComputer(environmentId);
  const current = setup.defaultModel;
  const choices = setup.modelChoices ?? [];
  const [picked, setPicked] = useState<string | null>(null);
  const [status, setStatus] = useState<"idle" | "saving" | "failed">("idle");
  const selectId = useId();
  const effortId = useId();
  const [pickedEffort, setPickedEffort] = useState<string | null>(null);
  const currentChoice = current && choices.find((choice) => keyOf(choice) === keyOf(current));
  const currentName = current && (currentChoice?.label ?? current.model);
  const pricing = setup.defaultPricing;
  const signedIn = (
    useAtomValue(environmentProvidersIgnoringCheckedAtAtom(environmentId)) ?? []
  ).filter((p) => p.enabled && p.auth.status === "authenticated");
  const priced = choices.filter((choice) => choice.priced);
  // Before the first choice, start from the agent's own default model.
  const recommended = current
    ? undefined
    : (priced.find((choice) =>
        signedIn.some((p) => p.models.some((m) => m.isDefault && m.slug === choice.model)),
      ) ?? priced[0]);
  const selected =
    picked ??
    (current && currentChoice?.priced ? keyOf(current) : recommended ? keyOf(recommended) : "");
  const target = choices.find((choice) => keyOf(choice) === selected && choice.priced);
  const efforts = setup.remoteBuilder ? [] : (target?.efforts ?? []);
  const defaultEffort = efforts.find((level) => level.isDefault)?.id;
  const selection = pickedEffort ?? (picked === null ? current?.effort : undefined);
  const level = efforts.find((item) => item.id === selection)?.id ?? defaultEffort;
  const effort = level === defaultEffort ? undefined : level;
  const changed =
    !!target && (!current || keyOf(target) !== keyOf(current) || effort !== current.effort);
  const payer = target && signedIn.find((p) => p.models.some((m) => m.slug === target.model));
  const account = payer?.auth.email;
  const signIn = payer && !account ? providerAuthLabel(payer.auth) : undefined;

  const save = async () => {
    if (!target || status === "saving") return;
    setStatus("saving");
    let saved = false;
    try {
      const result = await saveConnection(registry, environmentId, {
        projectId: setup.projectId,
        pluginName: FACTORY_BUILDER_MODEL_PLUGIN,
        enabled: true,
        expectedUpdatedAtMs: current?.source === "project" ? (current.updatedAtMs ?? null) : null,
        secretBindings: {},
        config: {
          providerFamily: target.providerFamily,
          model: target.model,
          ...(effort ? { effort } : {}),
        },
      });
      const binding = AsyncResult.isSuccess(result) && result.value.binding;
      saved =
        !!binding &&
        binding.projectId === setup.projectId &&
        binding.pluginName === FACTORY_BUILDER_MODEL_PLUGIN &&
        binding.enabled;
    } catch {
      // Reported below; the refresh shows whatever was saved.
    }
    setStatus(saved ? "idle" : "failed");
    if (saved) {
      setPicked(null);
      setPickedEffort(null);
    }
    refresh(saved);
  };

  const families = [...new Set(choices.map((choice) => choice.providerFamily))];
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {!owner ? null : current ? (
        <span>
          {gt`Now: ${{ model: currentName ?? current.model }} (${{ provider: PROVIDER_NAMES[current.providerFamily] }})`}
          {current.effort && ` · ${gt`Effort`}: ${current.effort}`}
          {current.source === "server" && <> · {gt`set by the server`}</>}
        </span>
      ) : (
        <span>{gt`No model chosen yet.`}</span>
      )}
      {pricing && (
        <span className="text-muted-foreground">
          {gt`Price per million tokens in USD, used to track build costs: input ${{ input: pricing.inputUsdPer1M }}, cached input ${{ cached: pricing.cachedInputUsdPer1M }}, output ${{ output: pricing.outputUsdPer1M }}.`}
        </span>
      )}
      {pricing?.supplied && <span>{gt`Price entered by a server administrator`}</span>}
      <ModelPriceSetup environmentId={environmentId} setup={setup} refresh={refresh} />
      {current && pricing === null && (
        <span>
          {gt`Factory doesn't know the price of ${{ model: current.model }} yet, so it can't keep track of build costs. Choose a model that has a price.`}
        </span>
      )}
      {!owner ? (
        !pricing && <span>{gt`Ask a project owner to choose a default model.`}</span>
      ) : setup.modelChoices === undefined ? (
        <span>{gt`Couldn't load the models. Refresh to try again.`}</span>
      ) : choices.length === 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          {canSetUp ? (
            <ConnectAiAccount
              environmentId={environmentId}
              projectId={setup.projectId}
              refresh={refresh}
            />
          ) : (
            <Button size="sm" render={<Link to="/welcome" hash={`agents:${environmentId}`} />}>
              {gt`Set up an agent`}
            </Button>
          )}
          <Button size="xs" variant="outline" onClick={() => refresh()}>{gt`Refresh`}</Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={selectId}>{gt`Model`}</label>
          <select
            id={selectId}
            className="max-w-full rounded-md border bg-background px-2 py-1"
            value={selected}
            disabled={status === "saving"}
            onChange={(event) => {
              setPicked(event.target.value);
              setPickedEffort(null);
              setStatus("idle");
            }}
          >
            <option value="" disabled>
              {gt`Choose a model`}
            </option>
            {families.map((family) => (
              <optgroup key={family} label={PROVIDER_NAMES[family]}>
                {choices
                  .filter((choice) => choice.providerFamily === family)
                  .map((choice) => (
                    <option key={keyOf(choice)} value={keyOf(choice)} disabled={!choice.priced}>
                      {!choice.priced
                        ? gt`${{ model: choice.label }} (no price yet)`
                        : choice === recommended
                          ? gt`${{ model: choice.label }} (Recommended)`
                          : choice.label}
                    </option>
                  ))}
              </optgroup>
            ))}
          </select>
          <span className="w-full text-muted-foreground">{gt`Changes apply to work that hasn't started, including later tickets of a feature that is already running.`}</span>
          {efforts.length > 0 && (
            <div className="flex w-full min-w-0 flex-wrap items-center gap-2">
              <label htmlFor={effortId}>{gt`Effort`}</label>
              <select
                id={effortId}
                className="max-w-full rounded-md border bg-background px-2 py-1"
                value={level ?? ""}
                disabled={status === "saving"}
                onChange={(event) => {
                  setPickedEffort(event.target.value);
                  setStatus("idle");
                }}
              >
                {!defaultEffort && <option value="">{gt`Model default`}</option>}
                {efforts.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.isDefault
                      ? gt`${{ level: item.label }} (this model's default)`
                      : item.label}
                  </option>
                ))}
              </select>
              <span className="text-muted-foreground">{gt`Higher effort costs more and takes longer.`}</span>
            </div>
          )}
          {setup.remoteBuilder && <span>{gt`Remote workers use the model’s default effort.`}</span>}
          {target && changed && (
            <span className="w-full">
              {setup.remoteBuilder
                ? gt`Builds on another computer are charged to the Codex sign-in on that computer.`
                : signIn
                  ? gt`Builds are charged to ${{ provider: PROVIDER_NAMES[target.providerFamily] }} on this server (${{ signIn }}).`
                  : gt`Builds are charged to the ${{ provider: PROVIDER_NAMES[target.providerFamily] }} account on this server.`}{" "}
              {!setup.remoteBuilder && (
                <RedactedSensitiveText
                  key={account}
                  value={account}
                  ariaLabel={gt`Toggle account email visibility`}
                  revealTooltip={gt`Click to reveal email`}
                  hideTooltip={gt`Click to hide email`}
                />
              )}
            </span>
          )}
          <Button
            size="xs"
            variant="outline"
            disabled={!changed || status === "saving"}
            onClick={save}
          >
            {status === "failed" ? gt`Try again` : gt`Use this model`}
          </Button>
          {status === "failed" && (
            <span role="alert">{gt`Couldn't save the model. Someone may have just changed it. Check the choice above and try again.`}</span>
          )}
        </div>
      )}
      {owner && typeof setup.workflowVersion === "number" && (
        <SecondReviewSetup
          key={setup.projectId + ":" + setup.workflowVersion}
          setup={setup}
          environmentId={environmentId}
          refresh={refresh}
        />
      )}
    </div>
  );
}

function SecondReviewSetup({
  setup,
  environmentId,
  refresh,
}: {
  setup: Setup;
  environmentId: EnvironmentId;
  refresh: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const writable = useAtomValue(
    factoryAuthoringEnvironment.publishDraft.permissionAtom(environmentId),
  );
  const current = setup.secondReview === "custom" ? undefined : setup.secondReview;
  const [on, setOn] = useState(!!current);
  const [picked, setPicked] = useState(current?.model);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const choices =
    setup.modelChoices?.filter((c) => c.providerFamily === "claude" && c.canReview && c.priced) ??
    [];
  const build = setup.defaultModel;
  const selected =
    picked ?? choices.find((c) => c.model !== build?.model)?.model ?? choices[0]?.model;
  const target = choices.find((c) => c.model === selected);
  const efforts = target?.efforts?.filter((e) => /^(low|medium|high|xhigh|max)$/.test(e.id));
  const effort =
    selected === current?.model
      ? current?.effort
      : (efforts?.find((e) => e.isDefault)?.id ?? efforts?.[0]?.id);
  const upgrade = on && current?.legacy && selected === current.model;
  const changed = upgrade || on !== !!current || (on && selected !== current?.model);
  if (setup.secondReview === "custom")
    return (
      <span>
        {gt`This workflow has been customized. The second review is available only on the starter workflow.`}{" "}
        <Link
          className="text-info underline"
          {...factoryLocation(environmentId, setup.projectId, "designer")}
        >{gt`Open Designer`}</Link>
      </span>
    );
  const save = async () => {
    if (busy || !changed || (on && (!target || !effort))) return;
    setBusy(true);
    setError("");
    try {
      await publishSecondReview(
        registry,
        environmentId,
        gt,
        m,
        setup,
        on && target && effort ? { model: target.model, effort } : null,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt`Action failed`);
    }
    setBusy(false);
    refresh();
  };
  return (
    <div className="mt-2 flex min-w-0 flex-col items-start gap-1 border-t pt-2">
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={on}
          disabled={!writable || busy}
          onChange={(e) => {
            setOn(e.target.checked);
            setError("");
          }}
        />
        {gt`Ask another model to review each build`}
      </label>
      <span className="text-muted-foreground">
        {upgrade
          ? gt`Update new requests to wait for each ticket to pass its check before paying for a review.`
          : gt`For new requests, each ticket gets a paid review only after its check passes. Builds without a ticket check get a paid review right away.`}
      </span>
      {on && (
        <>
          <span>{gt`Only Claude can currently review changes with all tools turned off.`}</span>
          <label className="flex w-full min-w-0 flex-wrap items-center gap-2">
            {gt`Review model`}
            <select
              aria-label={gt`Review model`}
              className="max-w-full rounded-md border bg-background px-2 py-1"
              disabled={!writable || busy || !choices.length}
              value={selected ?? ""}
              onChange={(e) => {
                setPicked(e.target.value);
                setError("");
              }}
            >
              {!target && (
                <option value={selected ?? ""}>{selected ?? gt`No model available`}</option>
              )}
              {choices.map((c) => (
                <option key={c.model} value={c.model}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          {!target ? (
            <span>{gt`Sign in to Claude and check the model price in Project setup.`}</span>
          ) : (
            <>
              <span>
                {gt`Effort`}: {effort}
              </span>
              {build?.providerFamily === "claude" && (
                <span>
                  {build.model === selected
                    ? gt`The same model will review its own work. This isn't an independent view.`
                    : gt`You’ll get a second look from another Claude model.`}
                </span>
              )}
            </>
          )}
        </>
      )}
      {changed && (
        <Button
          size="xs"
          variant="outline"
          disabled={!writable || busy || (on && (!target || !effort))}
          onClick={save}
        >
          {upgrade ? gt`Review after ticket checks` : gt`Save`}
        </Button>
      )}
      {error && <span role="alert">{error}</span>}
    </div>
  );
}
