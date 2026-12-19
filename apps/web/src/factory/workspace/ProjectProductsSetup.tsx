import { RegistryContext } from "@effect/atom-react";
import {
  FACTORY_PRODUCTS_PLUGIN,
  type EnvironmentId,
  type FactoryProducts,
  type FactoryRolesListProjectMembersResult,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { useContext, useId, useState } from "react";
import { Button } from "../../components/ui/button";
import { saveConnection } from "./connectionRpc";
import { projectChecks } from "./projectChecks";

export function ProjectProductsSetup({
  environmentId,
  roster,
  refresh,
  editable,
  webHold,
}: {
  environmentId: EnvironmentId;
  roster: FactoryRolesListProjectMembersResult;
  refresh: (saved?: boolean) => void;
  editable: boolean;
  webHold: boolean;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const group = useId();
  const { choice } = projectChecks(roster);
  const [editing, setEditing] = useState(false);
  const [picked, setPicked] = useState<FactoryProducts>();
  const [status, setStatus] = useState<"idle" | "saving" | "failed">("idle");
  const setup = roster.readiness;
  if (!setup) return null;
  const labels = { web: gt`Website`, phone: gt`Phone app`, both: gt`Both` };
  const selected = picked ?? choice ?? setup.suggestedProducts;
  if (choice && !editing)
    return (
      <>
        {labels[choice]}
        {webHold ? (
          <span id="factory-web-verifier" className="flex basis-full flex-wrap items-center gap-2">
            {gt`This request needs a website check. Choose Both to set up the browser check.`}
            {editable ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  setPicked("both");
                  setEditing(true);
                }}
              >{gt`Change project type to Both`}</Button>
            ) : (
              gt`Ask a project owner to choose what this project makes.`
            )}
          </span>
        ) : (
          editable && (
            <Button
              size="xs"
              variant="outline"
              onClick={() => setEditing(true)}
            >{gt`Change`}</Button>
          )
        )}
      </>
    );
  if (!editable) return <>{gt`Ask a project owner to choose what this project makes.`}</>;
  const save = async (value: FactoryProducts) => {
    setStatus("saving");
    let saved = false;
    try {
      const result = await saveConnection(registry, environmentId, {
        projectId: setup.projectId,
        pluginName: FACTORY_PRODUCTS_PLUGIN,
        enabled: true,
        config: { choice: value },
        secretBindings: {},
        expectedUpdatedAtMs: roster.projectProducts?.updatedAtMs ?? null,
      });
      const binding = AsyncResult.isSuccess(result) && result.value.binding;
      saved =
        !!binding &&
        binding.projectId === setup.projectId &&
        binding.pluginName === FACTORY_PRODUCTS_PLUGIN &&
        binding.enabled &&
        binding.config.choice === value;
    } catch {
      // A lost response may still have committed the change.
    }
    setStatus(saved ? "idle" : "failed");
    if (saved) {
      setPicked(undefined);
      setEditing(false);
    }
    refresh(saved);
  };
  return (
    <fieldset disabled={status === "saving"} className="flex flex-wrap items-center gap-2">
      <legend>{gt`What does this project make?`}</legend>
      {!choice && setup.suggestedProducts && (
        <p className="basis-full">{gt`Suggested from your project: ${{ product: labels[setup.suggestedProducts] }}`}</p>
      )}
      {(["web", "phone", "both"] as const).map((value) => (
        <label key={value} className="flex items-center gap-1">
          <input
            type="radio"
            name={group}
            checked={selected === value}
            onChange={() => setPicked(value)}
          />
          {labels[value]}
        </label>
      ))}
      <Button
        size="xs"
        disabled={!selected || selected === choice}
        onClick={() => selected && void save(selected)}
      >{gt`Save`}</Button>
      {choice && (
        <Button
          size="xs"
          variant="ghost"
          onClick={() => {
            setEditing(false);
            setPicked(undefined);
            setStatus("idle");
          }}
        >{gt`Cancel`}</Button>
      )}
      {status === "failed" && (
        <p role="alert">{gt`Could not confirm your choice. Refresh project setup and try again.`}</p>
      )}
    </fieldset>
  );
}
