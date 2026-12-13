import { startRelayReceiver } from "../../../../apps/server/src/factory/liveViewing/transport/LiveViewingRelayService.ts";

const port = Number(process.env.T3CODE_FACTORY_LIVE_VIEWING_RELAY_PORT ?? "8787");
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
  throw new Error("Relay port must be between 1 and 65535.");
}
const receiver = await startRelayReceiver({
  port,
  relayId: process.env.T3CODE_FACTORY_LIVE_VIEWING_RELAY_ID?.trim() ?? "",
  signingSecret: process.env.T3CODE_FACTORY_LIVE_VIEWING_RELAY_SECRET?.trim() ?? "",
});
console.log(`Live viewing relay listening on ${receiver.forwardUrl}`);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => void receiver.close());
}
