import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import { useGT } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { usePreparedConnection } from "../../state/session";

/** Opens this server's Factory on the web. Null while the server's address is not known. */
export function useOpenFactory(environmentId: EnvironmentId) {
  const gt = useGT();
  const prepared = usePreparedConnection(environmentId);
  if (prepared._tag !== "Some") return null;
  const { httpBaseUrl } = prepared.value;
  return async (
    projectId: ProjectId,
    section: "run" | "board",
    requestId: FactoryRequestId | null | undefined,
  ) => {
    const url = new URL("/workflows", httpBaseUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
    url.searchParams.set("env", environmentId);
    url.searchParams.set("factoryProject", projectId);
    url.searchParams.set("section", section);
    if (requestId) url.searchParams.set("request", requestId);
    if (!(await tryOpenExternalUrl(url.href))) Dialog.alert(gt`Could not open the link`);
  };
}
