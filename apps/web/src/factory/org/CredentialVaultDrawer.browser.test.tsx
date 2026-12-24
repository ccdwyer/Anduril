import {
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { OrgCredentialId, type CredentialRecordView } from "@t3tools/contracts/factoryOrg";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { CredentialVaultDrawer } from "./CredentialVaultDrawer";

const PROJECT_A = ProjectId.make("project-alpha");

const ACTIVE_CRED: CredentialRecordView = {
  credentialId: OrgCredentialId.make("cred:project-alpha:GITHUB_TOKEN:v1"),
  projectId: PROJECT_A,
  secretName: TrimmedNonEmptyString.make("GITHUB_TOKEN"),
  version: PositiveInt.make(1),
  status: "active",
  fingerprintSha256: "a".repeat(64),
  rotatedAtMs: null,
  revokedAtMs: null,
};

const REVOKED_CRED: CredentialRecordView = {
  credentialId: OrgCredentialId.make("cred:project-alpha:OLD_TOKEN:v1"),
  projectId: PROJECT_A,
  secretName: TrimmedNonEmptyString.make("OLD_TOKEN"),
  version: PositiveInt.make(1),
  status: "revoked",
  fingerprintSha256: "b".repeat(64),
  rotatedAtMs: null,
  revokedAtMs: NonNegativeInt.make(5000),
};

describe("CredentialVaultDrawer (E-6)", () => {
  it("supports hot rotation and immediate revocation without exposing secret bytes", async () => {
    const onRotateCredential = vi.fn().mockResolvedValue({
      credential: { ...ACTIVE_CRED, version: PositiveInt.make(2) },
      previousVersion: PositiveInt.make(1),
    });
    const onRevokeCredential = vi.fn().mockResolvedValue({
      credential: { ...ACTIVE_CRED, status: "revoked", revokedAtMs: NonNegativeInt.make(9000) },
      terminatedSessionsCount: NonNegativeInt.make(3),
      reconciliationTriggeredCount: NonNegativeInt.make(1),
    });

    await using screen = await render(
      <CredentialVaultDrawer
        projectId={PROJECT_A}
        credentials={[ACTIVE_CRED, REVOKED_CRED]}
        includeRevoked={false}
        onRotateCredential={onRotateCredential}
        onRevokeCredential={onRevokeCredential}
      />,
    );

    await expect.element(screen.getByTestId("org-cred-row-GITHUB_TOKEN-v1")).toBeVisible();
    expect(screen.container.querySelector('[data-testid="org-cred-row-OLD_TOKEN-v1"]')).toBeNull();

    // Hot rotate
    await userEvent.fill(screen.getByTestId("org-cred-secret-name"), "GITHUB_TOKEN");
    await userEvent.fill(screen.getByTestId("org-cred-secret-ref"), "env:GH_TOKEN_V2");
    await userEvent.click(screen.getByTestId("org-cred-rotate-submit"));

    expect(onRotateCredential).toHaveBeenCalledWith({
      projectId: PROJECT_A,
      secretName: "GITHUB_TOKEN",
      secretMaterialRef: "env:GH_TOKEN_V2",
    });
    await expect.element(screen.getByTestId("org-cred-feedback")).toBeVisible();

    // Immediate revocation

    await userEvent.click(screen.getByTestId("org-cred-revoke-GITHUB_TOKEN-v1"));

    expect(onRevokeCredential).not.toHaveBeenCalled();
    await expect.element(screen.getByTestId("org-cred-confirm")).toBeDisabled();
    await userEvent.fill(screen.getByTestId("org-cred-revoke-reason"), "leak detected");
    await userEvent.click(screen.getByTestId("org-cred-confirm"));
    expect(onRevokeCredential).toHaveBeenCalledWith({
      projectId: PROJECT_A,
      credentialId: ACTIVE_CRED.credentialId,
      secretName: ACTIVE_CRED.secretName,
      reason: "leak detected",
    });
    await expect.element(screen.getByTestId("org-cred-feedback")).toBeVisible();
    const feedbackText = screen.getByTestId("org-cred-feedback").element().textContent ?? "";
    expect(feedbackText).toContain("Revoked GITHUB_TOKEN v1");
    expect(feedbackText).toContain("3");
    expect(feedbackText).toContain("1");
  });
  it("keeps invalid material local, isolates project rows and surfaces unconfirmed changes safely", async () => {
    const canary = "disposable-canary";
    const rotate = vi.fn().mockResolvedValue(undefined);
    const revoke = vi.fn().mockRejectedValue(new Error(canary));
    await using screen = await render(
      <CredentialVaultDrawer
        projectId={PROJECT_A}
        credentials={[ACTIVE_CRED, { ...REVOKED_CRED, projectId: ProjectId.make("other") }]}
        includeRevoked
        onRotateCredential={rotate}
        onRevokeCredential={revoke}
      />,
    );
    expect(screen.container.textContent).not.toContain("OLD_TOKEN");
    await userEvent.click(screen.getByRole("button", { name: "Rotate", exact: true }));
    const ref = screen.getByTestId("org-cred-secret-ref");
    const submit = screen.getByTestId("org-cred-rotate-submit");
    await userEvent.fill(ref, canary);
    await userEvent.click(submit);
    expect(rotate).not.toHaveBeenCalled();
    await expect.element(ref).toHaveValue("");
    await userEvent.fill(ref, "env:CANARY");
    await userEvent.fill(screen.getByTestId("org-cred-grace-ms"), "1.2");
    await userEvent.click(submit);
    expect(rotate).not.toHaveBeenCalled();
    await userEvent.fill(screen.getByTestId("org-cred-grace-ms"), "1000");
    await userEvent.click(submit);
    expect(screen.getByRole("alert").element().textContent).toContain("Rotation unconfirmed");
    await expect.element(ref).toHaveValue("");
    const open = screen.getByTestId("org-cred-revoke-GITHUB_TOKEN-v1");
    await userEvent.click(open);
    await userEvent.fill(screen.getByTestId("org-cred-revoke-reason"), "test");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(revoke).not.toHaveBeenCalled();
    await userEvent.click(open);
    await expect.element(screen.getByTestId("org-cred-revoke-reason")).toHaveValue("");
    await userEvent.fill(screen.getByTestId("org-cred-revoke-reason"), "test");
    await userEvent.click(screen.getByTestId("org-cred-confirm"));
    expect(screen.getByRole("alert").element().textContent).toContain("Revocation unconfirmed");
    expect(screen.container.textContent).not.toContain(canary);
  });
});
