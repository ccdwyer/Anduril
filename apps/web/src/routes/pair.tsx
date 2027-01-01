import { OwnerRecoverySurface } from "../components/auth/OwnerRecoverySurface";
import { createFileRoute, redirect, useRouter, useLocation } from "@tanstack/react-router";

import {
  HostedPairingRouteSurface,
  TeamPairingSurface,
  PairingPendingSurface,
  PairingRouteSurface,
} from "../components/auth/PairingRouteSurface";

export const Route = createFileRoute("/pair")({
  beforeLoad: async ({ context, location }) => {
    const { authGateState } = context;
    if (authGateState.status === "hosted-pairing") {
      return {
        authGateState,
      };
    }

    if (authGateState.status === "authenticated" && location.hash.startsWith("factory-connect=")) {
      return { authGateState };
    }
    // "guest" gets here only when a link on the guest page is preloaded. Sending it to "/" would
    // loop, because "/" sends it back here and a preload follows redirects without a limit.
    if (authGateState.status === "authenticated" || authGateState.status === "hosted-static") {
      throw redirect({ to: "/", replace: true });
    }
    return {
      authGateState,
    };
  },
  component: PairRouteView,
  pendingComponent: PairRoutePendingView,
});

function PairRouteView() {
  const router = useRouter();
  const hash = useLocation({ select: (location) => location.hash });
  const { authGateState } = Route.useRouteContext();

  if (!authGateState || authGateState.status === "guest") {
    return null;
  }

  if (authGateState.status === "hosted-pairing") {
    return <HostedPairingRouteSurface />;
  }

  if (hash.startsWith("recoverOwner="))
    return <OwnerRecoverySurface hash={hash} onRecovered={() => window.location.replace("/")} />;
  if (hash.startsWith("factory-connect=")) {
    return (
      <TeamPairingSurface
        key={hash}
        hash={hash}
        connected={authGateState.status === "authenticated"}
      />
    );
  }
  if (authGateState.status === "authenticated") return null;

  return (
    <PairingRouteSurface
      auth={authGateState.auth}
      onAuthenticated={() => {
        // Recreate the connection so WebSocket and cached scopes use the new pairing cookie.
        router.history.replace("/");
        router.history.flush();
        window.location.reload();
      }}
      {...(authGateState.errorMessage ? { initialErrorMessage: authGateState.errorMessage } : {})}
      {...(authGateState.credentialRejected ? { initialCredentialRejected: true } : {})}
    />
  );
}

function PairRoutePendingView() {
  return <PairingPendingSurface />;
}
