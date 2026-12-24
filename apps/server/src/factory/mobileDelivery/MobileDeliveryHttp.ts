import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { MobileDeliveryGateway } from "./MobileDeliveryRuntime.ts";

/** Under /api so the dev proxy forwards it to remote browsers and phones. */
export const MOBILE_INSTALL_ROUTE_PREFIX = "/api/factory/mobile-install/";

// Issued tokens are base64url, so anything else is answered as unknown before any decoding.
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;

const tokenFromUrl = (url: string): string => {
  const path = url.split(/[?#]/, 1)[0] ?? "";
  const raw = path.startsWith(MOBILE_INSTALL_ROUTE_PREFIX)
    ? path.slice(MOBILE_INSTALL_ROUTE_PREFIX.length)
    : "";
  return TOKEN_SHAPE.test(raw) ? raw : "";
};

/** Public: the token is the credential, and the answer never says whether it exists. */
export const layer = HttpRouter.add(
  "GET",
  // A wildcard, so a token of any length reaches this handler rather than the router's bare 404.
  `${MOBILE_INSTALL_ROUTE_PREFIX}*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const gateway = yield* MobileDeliveryGateway;
    const response = yield* gateway.openInstallLink(tokenFromUrl(request.url));
    return response.status === 302
      ? HttpServerResponse.empty({ status: 302, headers: response.headers })
      : HttpServerResponse.text(response.body, {
          status: response.status,
          headers: response.headers,
        });
  }),
  { redactedParams: ["*"] },
);
