import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { FACTORY_LIVE_VIEWING_HTTP_PREFIX } from "@t3tools/contracts/factoryLiveViewing";
import { fetchFactoryHttp } from "../../factoryHttp";
export async function fetchLiveViewing(
  environmentId: EnvironmentId,
  path: string,
  init: RequestInit = {},
) {
  if (
    !path.startsWith(FACTORY_LIVE_VIEWING_HTTP_PREFIX + "/") ||
    !new URL(path, "https://local.invalid").pathname.startsWith(
      FACTORY_LIVE_VIEWING_HTTP_PREFIX + "/",
    )
  )
    throw new Error("Invalid live viewing path");
  return fetchFactoryHttp(environmentId, path, init);
}
