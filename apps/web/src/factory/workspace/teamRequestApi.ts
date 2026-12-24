import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type FactoryTeamCommand,
  FactoryTeamResponse,
} from "@t3tools/contracts/factoryTeamRequests";
import * as Schema from "effect/Schema";
import { fetchFactoryHttp } from "../factoryHttp";

const decode = Schema.decodeUnknownSync(FactoryTeamResponse);
export async function teamRequest(
  environmentId: EnvironmentId,
  command: FactoryTeamCommand,
  signal?: AbortSignal,
): Promise<FactoryTeamResponse> {
  const response = await fetchFactoryHttp(environmentId, "/api/factory/team-requests", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(command),
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(60000)])
      : AbortSignal.timeout(60000),
  });
  if (response.status === 401 || response.status === 403) return { error: "denied" };
  if (!response.ok) throw new Error("Team request failed");
  return decode(await response.json());
}
