import {
  NonNegativeInt,
  TrimmedNonEmptyString,
  type CredentialRecordView,
  type FactoryOrgRevokeCredentialInput,
  type FactoryOrgRevokeCredentialResult,
  type FactoryOrgRotateCredentialInput,
  type FactoryOrgRotateCredentialResult,
  type ProjectId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

export interface CredentialVaultDrawerProps {
  readonly projectId: ProjectId;
  readonly credentials: ReadonlyArray<CredentialRecordView>;
  readonly includeRevoked?: boolean;
  readonly onToggleIncludeRevoked?: (next: boolean) => void;
  readonly onRotateCredential?: (
    input: FactoryOrgRotateCredentialInput,
  ) => void | Promise<FactoryOrgRotateCredentialResult | undefined>;
  readonly onRevokeCredential?: (
    input: FactoryOrgRevokeCredentialInput,
  ) => void | Promise<FactoryOrgRevokeCredentialResult | undefined>;
}

function shortFingerprint(sha256: string | undefined): string {
  if (!sha256) return "-";
  return sha256.length > 14 ? `${sha256.slice(0, 12)}…` : sha256;
}

/**
 * E-6 Credential Vault Drawer:
 * Displays credential metadata and SHA-256 fingerprints ONLY (never plaintext secrets), supports
 * hot atomic credential rotation without restarting the coordinator, and supports immediate
 * credential revocation with active-session termination counts.
 */
export function CredentialVaultDrawer(props: CredentialVaultDrawerProps) {
  const gt = useGT();
  const {
    projectId,
    credentials,
    includeRevoked = false,
    onToggleIncludeRevoked,
    onRotateCredential,
    onRevokeCredential,
  } = props;

  const [secretName, setSecretName] = useState("");
  const [secretMaterialRef, setSecretMaterialRef] = useState("");
  const [gracePeriodMs, setGracePeriodMs] = useState("0");
  const [revokeReason, setRevokeReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [feedbackMessage, setFeedbackMessage] = useState<string | null>(null);

  const visibleCredentials = includeRevoked
    ? credentials
    : credentials.filter((item) => item.status !== "revoked");

  const handleRotate = async () => {
    if (!onRotateCredential) return;
    const trimmedName = secretName.trim();
    const trimmedRef = secretMaterialRef.trim();
    if (trimmedName.length === 0 || trimmedRef.length === 0) {
      setErrorMessage(gt`Secret name and secret reference are required.`);
      return;
    }
    const parsedGrace = Number.parseInt(gracePeriodMs.trim() || "0", 10);
    if (!Number.isFinite(parsedGrace) || parsedGrace < 0) {
      setErrorMessage(gt`Grace period must be a non-negative integer in milliseconds.`);
      return;
    }

    setErrorMessage(null);
    setFeedbackMessage(null);
    setBusy(true);
    try {
      const result = await onRotateCredential({
        projectId,
        secretName: TrimmedNonEmptyString.make(trimmedName),
        secretMaterialRef: TrimmedNonEmptyString.make(trimmedRef),
        ...(parsedGrace > 0 ? { gracePeriodMs: NonNegativeInt.make(parsedGrace) } : {}),
      });
      setSecretMaterialRef("");
      if (result) {
        setFeedbackMessage(
          gt`Rotated credential to v${result.credential.version} (active immediately without restart).`,
        );
      } else {
        setFeedbackMessage(gt`Credential rotation requested.`);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async (cred: CredentialRecordView) => {
    if (!onRevokeCredential) return;
    const reason = revokeReason.trim() || "operator_revoked";
    setErrorMessage(null);
    setFeedbackMessage(null);
    setBusy(true);
    try {
      const result = await onRevokeCredential({
        projectId,
        credentialId: cred.credentialId,
        secretName: cred.secretName,
        reason: TrimmedNonEmptyString.make(reason),
      });
      setRevokeReason("");
      if (result) {
        setFeedbackMessage(
          gt`Revoked credential; terminated ${result.terminatedSessionsCount} active session(s) and triggered ${result.reconciliationTriggeredCount} reconciliation(s).`,
        );
      } else {
        setFeedbackMessage(gt`Credential revocation requested.`);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      data-testid="org-credential-vault-drawer"
      aria-label={gt`Credential vault`}
      className="space-y-3 rounded-md border border-border bg-background p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h3 className="font-semibold text-foreground">{gt`Hot Credential Rotation & Revocation`}</h3>
          <p className="text-2xs text-muted-foreground">
            {gt`Metadata and SHA-256 fingerprints only. Rotations take effect on the very next call without coordinator restart.`}
          </p>
        </div>
        <label className="flex items-center gap-1.5 text-2xs text-muted-foreground">
          <input
            type="checkbox"
            checked={includeRevoked}
            data-testid="org-cred-include-revoked"
            onChange={(event) => onToggleIncludeRevoked?.(event.target.checked)}
          />
          <span>{gt`Show revoked`}</span>
        </label>
      </div>

      <div className="grid grid-cols-1 gap-2 rounded border border-border bg-muted/10 p-2.5 sm:grid-cols-4">
        <input
          type="text"
          value={secretName}
          onChange={(event) => setSecretName(event.target.value)}
          placeholder={gt`Secret name (e.g. GITHUB_TOKEN)`}
          data-testid="org-cred-secret-name"
          className="rounded border border-border bg-background px-2 py-1 font-mono text-2xs"
        />
        <input
          type="text"
          value={secretMaterialRef}
          onChange={(event) => setSecretMaterialRef(event.target.value)}
          placeholder={gt`Secret ref only (e.g. env:GITHUB_TOKEN, file:/path, vault:key)`}
          aria-label={gt`Secret reference (reference-only, never raw secret)`}
          data-testid="org-cred-secret-ref"
          className="rounded border border-border bg-background px-2 py-1 font-mono text-2xs"
        />
        <input
          type="number"
          min={0}
          value={gracePeriodMs}
          onChange={(event) => setGracePeriodMs(event.target.value)}
          placeholder={gt`Grace ms (0 = immediate)`}
          data-testid="org-cred-grace-ms"
          className="rounded border border-border bg-background px-2 py-1 font-mono text-2xs"
        />
        <button
          type="button"
          disabled={busy || !onRotateCredential}
          onClick={() => void handleRotate()}
          data-testid="org-cred-rotate-submit"
          className="rounded border border-info/50 bg-info/15 px-2.5 py-1 text-2xs font-medium text-info hover:bg-info/25 disabled:opacity-50"
        >
          {busy ? gt`Rotating…` : gt`Hot rotate secret`}
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <input
          type="text"
          value={revokeReason}
          onChange={(event) => setRevokeReason(event.target.value)}
          placeholder={gt`Revocation reason (e.g. suspected exposure)`}
          data-testid="org-cred-revoke-reason"
          className="min-w-56 flex-1 rounded border border-border bg-background px-2 py-1 text-2xs"
        />
      </div>

      {errorMessage ? (
        <p data-testid="org-cred-error" className="text-2xs text-destructive">
          {errorMessage}
        </p>
      ) : null}
      {feedbackMessage ? (
        <p data-testid="org-cred-feedback" className="text-2xs text-success">
          {feedbackMessage}
        </p>
      ) : null}

      {visibleCredentials.length === 0 ? (
        <p data-testid="org-cred-empty" className="text-2xs text-muted-foreground">
          {gt`No credentials registered for this project yet.`}
        </p>
      ) : (
        <div className="space-y-1.5">
          {visibleCredentials.map((cred) => (
            <div
              key={cred.credentialId}
              data-testid={`org-cred-row-${cred.secretName}-v${cred.version}`}
              className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-muted/10 px-2.5 py-1.5"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono font-semibold text-foreground">{cred.secretName}</span>
                <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-3xs">
                  v{cred.version}
                </span>
                <span
                  data-testid={`org-cred-status-${cred.secretName}-v${cred.version}`}
                  className={`rounded px-1.5 py-0.5 font-mono text-3xs ${
                    cred.status === "active"
                      ? "bg-success/15 text-success"
                      : cred.status === "rotated_grace"
                        ? "bg-warning/15 text-warning"
                        : "bg-destructive/15 text-destructive"
                  }`}
                >
                  {cred.status}
                </span>
                <span className="font-mono text-3xs text-muted-foreground">
                  sha256:{shortFingerprint(cred.fingerprintSha256)}
                </span>
              </div>

              {cred.status !== "revoked" ? (
                <button
                  type="button"
                  disabled={busy || !onRevokeCredential}
                  onClick={() => void handleRevoke(cred)}
                  data-testid={`org-cred-revoke-${cred.secretName}-v${cred.version}`}
                  className="rounded border border-destructive/40 bg-destructive/10 px-2 py-0.5 text-2xs font-medium text-destructive hover:bg-destructive/20 disabled:opacity-50"
                >
                  {gt`Revoke now`}
                </button>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
