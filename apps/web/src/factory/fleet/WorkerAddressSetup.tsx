import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkerAddress } from "@t3tools/contracts/factoryFleet";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";
import { computerSetup } from "../../components/onboarding/computerSetupApi";
import { WorkerCopy } from "./WorkerCopy";
import { Button } from "../../components/ui/button";

const operatorCommand = "sudo tailscale set --operator=$USER";

export async function requestAddress(
  environmentId: EnvironmentId,
  operation: "inspect" | "publish" | "remove",
  signal: AbortSignal,
) {
  try {
    const reply = await computerSetup(
      environmentId,
      { action: "worker-address", operation },
      signal,
    );
    return {
      owned: !!reply.addressOwned,
      address:
        reply.address ??
        (reply.error === "denied" ? "denied" : reply.error === "busy" ? "busy" : "unavailable"),
    };
  } catch {
    return { owned: false, address: "unavailable" } as const;
  }
}

// Project operators can still use an existing verified address through the fleet RPC.
async function existingAddress(
  result: Awaited<ReturnType<typeof requestAddress>>,
  check: () => Promise<WorkerAddress>,
) {
  if (result.address !== "denied") return result;
  const address = await check().catch(() => "denied" as const);
  return typeof address === "string" ? result : { address, owned: false };
}

export function WorkerAddressSetup({
  check,
  linux,
  environmentId,
  request,
  connection,
  setConnection,
  disabled,
  clearToken,
}: {
  environmentId: EnvironmentId;
  request: typeof requestAddress;
  check: () => Promise<WorkerAddress>;
  linux: boolean;
  connection: WorkerAddress | null;
  setConnection: (address: WorkerAddress | null) => void;
  disabled: boolean;
  clearToken: () => void;
}) {
  const gt = useGT();
  const [owned, setOwned] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Recheck the live Serve mapping when Workers opens, including after a server restart.
  useEffect(() => {
    const controller = new AbortController();
    setConnection(null);
    void request(environmentId, "inspect", controller.signal)
      .then((result) => existingAddress(result, check))
      .then((result) => {
        if (controller.signal.aborted) return;
        setOwned(result.owned);
        setConnection(result.address);
        setBusy(false);
      });
    return () => controller.abort();
  }, [environmentId, request, setConnection, check]);
  async function change(operation: "publish" | "remove" | "inspect") {
    setBusy(true);
    clearToken();
    setConnection(null);
    setConfirm(false);
    const result = await request(environmentId, operation, AbortSignal.timeout(60_000)).then(
      (result) => existingAddress(result, check),
    );
    setOwned(result.owned);
    setConnection(result.address);
    setBusy(false);
  }
  const messages = {
    install: gt`Install Tailscale on the server computer, then open it.`,
    login: gt`Open Tailscale on the server computer and sign in to your network.`,
    disabled: gt`Ask your Tailscale administrator to turn on MagicDNS and HTTPS certificates.`,
    permission: linux
      ? gt`On the server, sign in as the account running Anduril and run this command in a terminal.`
      : gt`Ask the server administrator to allow the account running Anduril to manage Tailscale Serve.`,
    policy: gt`Your organization blocks remote access. Ask your administrator for help.`,
    managed: gt`The server administrator controls this address. Ask them to check Tailscale Serve.`,
    denied: gt`Ask a server operator to set up the private address. Before the first owner signs in, use the server’s startup link.`,
    starting: gt`The address isn’t answering yet. The first certificate can take a minute. Wait a moment and try again.`,
    occupied: gt`Another service uses this Tailscale port. Ask the server administrator to free it or choose another port for Anduril.`,
    target: gt`Tailscale can’t reach this server. Ask the administrator to run Anduril on localhost over HTTP.`,
    stale: owned
      ? gt`The server address changed. Turn off the old address, then set it up again.`
      : gt`The saved address changed. Check the server’s Tailscale network and set up the address again.`,
    different: gt`This address doesn’t match this server. Ask the server owner to check Tailscale Serve.`,
    busy: gt`Another setup is in progress. Wait a moment and try again.`,
    unavailable: gt`Couldn’t check the address. Make sure Tailscale is running on the server computer and try again.`,
    missing: null,
  };
  const ready = connection && typeof connection !== "string";
  const blocked = connection === "denied" || connection === "policy" || connection === "managed";
  return (
    <div className="space-y-2 rounded-md border border-border bg-background p-3">
      <h4 className="font-medium">{gt`Set up another computer`}</h4>
      {!ready && !blocked && !owned && (
        <p>{gt`This gives the server a private HTTPS address on your Tailscale network that stays on after restarts and still requires sign-in.`}</p>
      )}
      <div role="status" className="break-words">
        {busy ? (
          gt`Checking…`
        ) : ready ? (
          <>
            <code className="break-all">{connection.origin}</code>
            {!owned && (
              <p>{gt`This address was set up elsewhere. Turn it off where it was created.`}</p>
            )}
          </>
        ) : (
          connection && messages[connection]
        )}
        {connection === "permission" && linux && (
          <div className="break-all">
            <WorkerCopy text={operatorCommand} />
          </div>
        )}
        {connection === "disabled" && (
          <>
            {" "}
            <a
              className="underline"
              href="https://login.tailscale.com/admin/dns"
              target="_blank"
              rel="noreferrer"
            >{gt`Open Tailscale DNS settings`}</a>
          </>
        )}
        {connection === "install" && (
          <>
            {" "}
            <a
              className="underline"
              href="https://tailscale.com/download"
              target="_blank"
              rel="noreferrer"
            >{gt`Download Tailscale`}</a>
          </>
        )}
      </div>
      {!busy && !confirm && (
        <div className="flex flex-wrap gap-2">
          {!ready && !(owned && connection === "stale") && (
            <Button
              type="button"
              size="sm-multiline"
              disabled={disabled}
              onClick={() => void change(connection === "missing" ? "publish" : "inspect")}
            >
              {connection === "missing" ? gt`Let other computers connect` : gt`Try again`}
            </Button>
          )}
          {owned && (
            <Button
              type="button"
              size="sm-multiline"
              variant="outline"
              disabled={disabled}
              onClick={() => setConfirm(true)}
            >{gt`Turn off private address`}</Button>
          )}
        </div>
      )}
      {confirm && (
        <>
          <p>{gt`Turning this off disconnects workers and people using this address.`}</p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm-multiline"
              variant="destructive"
              disabled={disabled}
              onClick={() => void change("remove")}
            >{gt`Turn off and disconnect`}</Button>
            <Button
              type="button"
              size="sm-multiline"
              variant="outline"
              onClick={() => setConfirm(false)}
            >{gt`Cancel`}</Button>
          </div>
        </>
      )}
    </div>
  );
}
