import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Schema from "effect/Schema";
import { AuthAccessWriteScope, AuthEnvironmentMaintainScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";
import { requestConfirmDialog } from "../../confirmDialog";
import { isLocalEnvironmentDisabled } from "../../localEnvironment";
import { usePrimaryEnvironmentId, readPrimaryEnvironmentId } from "../../state/environments";
import { useManagedPolicy } from "../../state/managedPolicy";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import {
  desktopNetworkAccessStateAtom,
  refreshDesktopNetworkAccessState,
} from "../../state/desktopNetworkAccess";
import { useEnvironmentQuery } from "../../state/query";
import { fetchFactoryHttp } from "../factoryHttp";
import { teamOrigin } from "./teamLink";

const withoutSSO = Schema.is(Schema.Struct({ enabled: Schema.Literal(false) }));

export function useTeamConnection(environmentId: EnvironmentId, disabled: boolean) {
  const gt = useGT();
  const m = useMessages();
  const primary = usePrimaryEnvironmentId() === environmentId;
  const canShare = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const canMaintain = useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope);
  const managed = managedCapabilityDenial(useManagedPolicy(environmentId), "remoteClients", m);
  const desktop = !!window.desktopBridge && !isLocalEnvironmentDisabled() && canMaintain;
  const webOrigin = !window.desktopBridge && teamOrigin(window.location.origin);
  const localAddress = !window.desktopBridge && isLocalLoopbackHost(window.location.hostname);
  const eligible = primary && canShare && !managed && (desktop || !!webOrigin || localAddress);
  const [allowed, setAllowed] = useState<EnvironmentId>();
  const [status, setStatus] = useState<"idle" | "saving" | "failed">("idle");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A server with SSO requires an invitation bound to the recipient's existing sign-in.
  useEffect(() => {
    if (!eligible) return;
    const controller = new AbortController();
    void fetchFactoryHttp(environmentId, "/api/factory/identity", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "status" }),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
    })
      .then(async (response) => {
        const result: unknown = response.ok && (await response.json());
        if (!controller.signal.aborted && withoutSSO(result)) setAllowed(environmentId);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [eligible, environmentId]);
  const available = eligible && allowed === environmentId && !localAddress;
  const network = useEnvironmentQuery(
    available && desktop ? desktopNetworkAccessStateAtom : null,
    m,
  );
  const exposure = !network.error && network.data?.serverExposureState;
  const origin = !available
    ? null
    : desktop
      ? exposure && exposure.mode === "network-accessible"
        ? teamOrigin(exposure.endpointUrl)
        : null
      : webOrigin || null;
  const enable = async () => {
    if (
      disabled ||
      status === "saving" ||
      !available ||
      !desktop ||
      !exposure ||
      exposure.mode !== "local-only"
    )
      return;
    const confirmed = await requestConfirmDialog(
      gt`Let your other devices connect to Anduril over the network. Pair devices to give them access. Anduril will restart.`,
      { initialFocus: "cancel" },
    );
    if (
      !confirmed ||
      readPrimaryEnvironmentId() !== environmentId ||
      !readEnvironmentScope(environmentId, AuthEnvironmentMaintainScope) ||
      !window.desktopBridge
    )
      return;
    setStatus("saving");
    try {
      await window.desktopBridge.setServerExposureMode("network-accessible");
      refreshDesktopNetworkAccessState();
      setStatus("idle");
    } catch {
      setStatus("failed");
    }
  };
  return {
    available,
    explainLocalAddress: localAddress && eligible && allowed === environmentId && !disabled,
    origin,
    enable,
    status,
    localOnly: !!exposure && exposure.mode === "local-only",
    loading: network.isPending,
  };
}
