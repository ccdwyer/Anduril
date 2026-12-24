import { RegistryContext } from "@effect/atom-react";
import { AuthEnvironmentMaintainScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { MIN_MODEL_TOKEN_PRICE } from "@t3tools/contracts/factoryPlugins";
import type { FactoryRolesListProjectMembersResult } from "@t3tools/contracts/factoryRoles";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { useContext, useState } from "react";
import { Button } from "../../components/ui/button";
import { useEnvironmentScope } from "../../state/session";
import { saveModelPrice } from "./connectionRpc";

type Setup = NonNullable<FactoryRolesListProjectMembersResult["readiness"]>;
type Choice = NonNullable<Setup["modelChoices"]>[number];
type Props = { environmentId: EnvironmentId; refresh: (saved?: boolean) => void };
const keyOf = (choice: Choice) => JSON.stringify([choice.providerFamily, choice.model]);

export function ModelPriceSetup({ setup, ...props }: Props & { setup: Setup }) {
  const gt = useGT();
  const admin = useEnvironmentScope(props.environmentId, AuthEnvironmentMaintainScope);
  const [picked, setPicked] = useState<string>();
  const choices = setup.modelChoices ?? [];
  const choice =
    choices.find((item) => keyOf(item) === picked) ??
    choices.find(
      (item) =>
        item.providerFamily === setup.defaultModel?.providerFamily &&
        item.model === setup.defaultModel.model,
    ) ??
    choices[0];
  if (!admin || !choice) return null;
  return (
    <details className="min-w-0">
      <summary className="cursor-pointer font-medium">{gt`Manage model prices for this server`}</summary>
      <div className="mt-2 flex flex-col gap-2">
        <label>
          {gt`Model to price`}{" "}
          <select
            className="max-w-full rounded-md border bg-background px-2 py-1"
            value={keyOf(choice)}
            onChange={(event) => setPicked(event.target.value)}
          >
            {choices.map((item) => (
              <option key={keyOf(item)} value={keyOf(item)}>
                {item.providerFamily} · {item.model}
              </option>
            ))}
          </select>
        </label>
        <PriceForm key={JSON.stringify(choice)} choice={choice} {...props} />
      </div>
    </details>
  );
}

function PriceForm({ choice, environmentId, refresh }: Props & { choice: Choice }) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const { builtInPrice, suppliedPrice, providerFamily, model } = choice;
  const inactive = builtInPrice && suppliedPrice && !suppliedPrice.overrideBuiltIn;
  const initial = inactive ? builtInPrice : (suppliedPrice ?? builtInPrice);
  const [status, setStatus] = useState<"idle" | "saving" | "failed" | "saved">("idle");
  const [override, setOverride] = useState(suppliedPrice?.overrideBuiltIn ?? false);
  const [input, setInput] = useState(String(initial?.inputUsdPer1M ?? ""));
  const [cached, setCached] = useState(String(initial?.cachedInputUsdPer1M ?? ""));
  const [output, setOutput] = useState(String(initial?.outputUsdPer1M ?? ""));
  const valid =
    [input, cached, output].every(
      (value) => Number(value) >= MIN_MODEL_TOKEN_PRICE && Number(value) <= 1_000_000,
    ) && Number(cached) <= Number(input);
  const save = async (remove: boolean) => {
    if (status === "saving") return;
    setStatus("saving");
    let saved = false;
    try {
      const result = await saveModelPrice(registry, environmentId, {
        providerFamily,
        model,
        expectedUpdatedAtMs: suppliedPrice?.updatedAtMs ?? null,
        overrideBuiltIn: override,
        price: remove
          ? null
          : {
              inputUsdPer1M: Number(input),
              cachedInputUsdPer1M: Number(cached),
              outputUsdPer1M: Number(output),
            },
      });
      saved = AsyncResult.isSuccess(result) && !!result.value.saved;
    } catch {
      // The refreshed settings show whether the price was saved.
    }
    setStatus(saved ? "saved" : "failed");
    refresh(saved);
  };
  return (
    <fieldset disabled={status === "saving"} className="flex min-w-0 flex-col gap-2">
      <legend>{gt`USD per million tokens for all projects`}</legend>
      {inactive ? (
        <div className="text-muted-foreground">
          {gt`Price entered by a server administrator`} · {gt`Not in use`}
          <div>
            {gt`Input`} {suppliedPrice.inputUsdPer1M} · {gt`Cached input`}{" "}
            {suppliedPrice.cachedInputUsdPer1M} · {gt`Output`} {suppliedPrice.outputUsdPer1M}
          </div>
        </div>
      ) : (
        suppliedPrice && <span>{gt`Price entered by a server administrator`}</span>
      )}
      <div className="flex flex-wrap gap-2">
        {(
          [
            [gt`Input`, input, setInput],
            [gt`Cached input`, cached, setCached],
            [gt`Output`, output, setOutput],
          ] as const
        ).map(([label, value, setValue]) => (
          <label key={label} className="flex flex-col gap-1">
            {label}
            <input
              className="w-28 rounded-md border bg-background px-2 py-1"
              type="number"
              min={MIN_MODEL_TOKEN_PRICE}
              step="any"
              value={value}
              onChange={(event) => setValue(event.target.value)}
            />
          </label>
        ))}
      </div>
      {!valid && (
        <span>
          {gt`Enter positive rates. Cached input cannot cost more than input.`} (≥{" "}
          {MIN_MODEL_TOKEN_PRICE})
        </span>
      )}
      {builtInPrice && (
        <label>
          <input
            type="checkbox"
            checked={override}
            onChange={(event) => setOverride(event.target.checked)}
          />{" "}
          {gt`Replace the built-in price for all projects`}
        </label>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          size="xs"
          disabled={!valid || (!!builtInPrice && !override)}
          onClick={() => save(false)}
        >{gt`Save price`}</Button>
        {suppliedPrice && (
          <Button
            variant="outline"
            size="xs"
            onClick={() => save(true)}
          >{gt`Remove administrator price`}</Button>
        )}
      </div>
      {status === "failed" && (
        <span role="alert">{gt`Could not save the price. Refresh and try again.`}</span>
      )}
      {status === "saved" && <span role="status">{gt`Saved`}</span>}
    </fieldset>
  );
}
