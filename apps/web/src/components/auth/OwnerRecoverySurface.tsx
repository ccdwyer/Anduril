import { APP_CLI_NAME } from "@t3tools/contracts/appIdentity";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";
import { CommandBlock } from "../CommandBlock";
import { Button } from "../ui/button";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";

type Result = "failed" | "conflict" | "unsupported" | "recovered" | { name: string };

async function requestRecovery(credential: string, action: "preview" | "confirm"): Promise<Result> {
  if (!/^[\w-]{43}$/.test(credential)) return "failed";
  try {
    const response = await fetch("/api/factory/owner-recovery", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action, credential }),
      redirect: "error",
      cache: "no-store",
    });
    if (response.status === 409) return "conflict";
    if (response.status === 404 || response.status === 405) return "unsupported";
    if (!response.ok) return "failed";
    const data: unknown = await response.json();
    if (!data || typeof data !== "object") return "failed";
    if (action === "confirm")
      return "recovered" in data && data.recovered === true ? "recovered" : "failed";
    if ("displayName" in data && typeof data.displayName === "string" && data.displayName.trim())
      return { name: data.displayName };
  } catch {
    // A lost response gives no indication whether the server committed the exchange.
  }
  return "failed";
}

export function OwnerRecoverySurface({
  hash,
  onRecovered,
}: {
  hash: string;
  onRecovered: () => void;
}) {
  const incoming = new URLSearchParams(hash).get("recoverOwner") ?? "";
  const [credential, setCredential] = useState(incoming);
  // The router also reports the empty fragment left by replaceState.
  if (incoming && credential !== incoming) setCredential(incoming);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Remove the secret from browser history after capturing it.
  useEffect(() => {
    if (incoming) window.history.replaceState(window.history.state, "", "/pair#recoverOwner=");
  }, [incoming]);
  return (
    <RecoveryConfirmation key={credential} credential={credential} onRecovered={onRecovered} />
  );
}

function RecoveryConfirmation({
  credential,
  onRecovered,
}: {
  credential: string;
  onRecovered: () => void;
}) {
  const gt = useGT();
  const [result, setResult] = useState<Result | null>(null);
  const [submitted, setSubmitted] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Check the link with the server without exchanging it.
  useEffect(() => {
    let active = true;
    void requestRecovery(credential, "preview").then((value) => {
      if (active) setResult(value);
    });
    return () => {
      active = false;
    };
  }, [credential]);
  const confirm = async () => {
    if (submitted) return;
    setSubmitted(true);
    const value = await requestRecovery(credential, "confirm");
    if (value === "recovered") onRecovered();
    else setResult(value);
  };
  const ready = result && typeof result === "object";
  return (
    <StandalonePage>
      <StandalonePageHeader
        title={gt`Recover owner access`}
        description={
          !result ? (
            gt`Checking the recovery link…`
          ) : ready ? (
            <span className="wrap-anywhere">{gt`This browser will sign in as ${{ name: result.name }}, replacing its current sign-in. This owner's other browsers will be signed out.`}</span>
          ) : result === "conflict" ? (
            gt`This browser is signed in as someone else. Open the link in a private window or another browser.`
          ) : result === "unsupported" ? (
            gt`This server doesn't support owner recovery. Update and restart it, then try again.`
          ) : (
            gt`This recovery link didn't work. Run the command on the server's computer to get a new link.`
          )
        }
      />
      {ready ? (
        <div className="mt-5 flex flex-wrap gap-2">
          <Button disabled={submitted} onClick={() => void confirm()}>
            {submitted ? gt`Signing in…` : gt`Recover owner access`}
          </Button>
          <Button
            disabled={submitted}
            variant="outline"
            onClick={() => window.location.replace("/")}
          >{gt`Cancel`}</Button>
        </div>
      ) : (
        result && (
          <div className="mt-4 space-y-3">
            {submitted && (
              <p
                role="alert"
                className="text-sm"
              >{gt`If you're still signed out, run the command again.`}</p>
            )}
            {(result === "failed" || submitted) && (
              <CommandBlock command={`${APP_CLI_NAME} pair --recover-owner`} />
            )}
          </div>
        )
      )}
    </StandalonePage>
  );
}
