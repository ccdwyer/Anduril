import { Link } from "@tanstack/react-router";
import { RegistryContext } from "@effect/atom-react";
import {
  FACTORY_BUILDER_MODEL_PLUGIN,
  type EnvironmentId,
  type FactoryRolesListProjectMembersResult,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { useContext, useId, useState } from "react";
import { Button } from "../../components/ui/button";
import { ModelPriceSetup } from "./ModelPriceSetup";
import { saveConnection } from "./connectionRpc";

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
  const selected = picked ?? (current && currentChoice?.priced ? keyOf(current) : "");
  const target = choices.find((choice) => keyOf(choice) === selected && choice.priced);
  const efforts = setup.remoteBuilder ? [] : (target?.efforts ?? []);
  const defaultEffort = efforts.find((level) => level.isDefault)?.id;
  const selection = pickedEffort ?? (picked === null ? current?.effort : undefined);
  const level = efforts.find((item) => item.id === selection)?.id ?? defaultEffort;
  const effort = level === defaultEffort ? undefined : level;
  const changed =
    !!target && (!current || keyOf(target) !== keyOf(current) || effort !== current.effort);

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
          <Button size="sm" render={<Link to="/welcome" hash={`agents:${environmentId}`} />}>
            {gt`Set up an agent`}
          </Button>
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
                      {choice.priced ? choice.label : gt`${{ model: choice.label }} (no price yet)`}
                    </option>
                  ))}
              </optgroup>
            ))}
          </select>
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
    </div>
  );
}
