import type { FactoryRolesListProjectMembersResult } from "@t3tools/contracts";

export function projectChecks(roster: FactoryRolesListProjectMembersResult) {
  const saved = roster.projectProducts;
  const setup = roster.readiness;
  const defaultWeb =
    setup?.webBuild === "configured" ||
    setup?.suggestedProducts === "web" ||
    setup?.suggestedProducts === undefined;
  const choice = saved?.choice ?? (defaultWeb ? "web" : undefined);
  const web = choice === "web" || choice === "both";
  const phone = choice === "phone" || choice === "both";
  const phones = saved?.phones ?? [];
  const phoneConfigured =
    phones.length > 0 && phones.every((p) => roster.mobileVerifiers?.[p] === null);
  const phoneReady = phoneConfigured && phones.every((p) => roster.phoneChecks?.[p] === null);
  return { choice, web, phone, phoneConfigured, phoneReady, phones };
}
