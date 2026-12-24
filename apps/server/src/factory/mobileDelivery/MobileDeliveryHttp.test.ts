import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tracer from "effect/Tracer";

import { seedAndroidDelivery, withMobileDelivery } from "./MobileDelivery.testFixtures.ts";
import {
  MOBILE_INSTALL_ROUTE_PREFIX,
  layer as mobileDeliveryHttpLayer,
} from "./MobileDeliveryHttp.ts";
import { MobileDeliveryGateway, type InstallLinkResponse } from "./MobileDeliveryRuntime.ts";
import { MobileInstallLinks } from "./MobileInstallLinks.ts";

const GONE: InstallLinkResponse = {
  status: 404,
  headers: { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" },
  body: "This install link is not available. Ask for a new link.",
};

const fakeGateway = (opened: Array<string>) =>
  MobileDeliveryGateway.of({
    recordDeviceReceipt: () => Effect.die("unused"),
    deliveryStatus: () => Effect.die("unused"),
    openInstallLink: (token) =>
      Effect.sync(() => {
        opened.push(token);
        return token === "good-token"
          ? {
              status: 302,
              headers: {
                "cache-control": "no-store",
                location: "https://expo.dev/artifacts/eas/android-1.apk",
              },
              body: "",
            }
          : GONE;
      }),
  });

it.effect("redirects a valid install link and answers every other token the same way", () =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const opened: Array<string> = [];
      return {
        opened,
        web: HttpRouter.toWebHandler(mobileDeliveryHttpLayer, { disableLogger: true }),
      };
    }),
    ({ opened, web }) =>
      Effect.promise(async () => {
        const get = (path: string) =>
          web.handler(
            new Request(`http://127.0.0.1${path}`, { redirect: "manual" }),
            Context.make(MobileDeliveryGateway, fakeGateway(opened)),
          );
        const ok = await get(`${MOBILE_INSTALL_ROUTE_PREFIX}good-token`);
        assert.strictEqual(ok.status, 302);
        assert.strictEqual(
          ok.headers.get("location"),
          "https://expo.dev/artifacts/eas/android-1.apk",
        );
        assert.strictEqual(ok.headers.get("cache-control"), "no-store");

        const bodies = new Set<string>();
        for (const token of ["expired-token", "revoked-token", "unknown"]) {
          const gone = await get(`${MOBILE_INSTALL_ROUTE_PREFIX}${token}`);
          assert.strictEqual(gone.status, 404);
          assert.isNull(gone.headers.get("location"));
          bodies.add(`${gone.headers.get("content-type")}|${await gone.text()}`);
        }
        assert.strictEqual(bodies.size, 1);
        assert.deepStrictEqual(opened, ["good-token", "expired-token", "revoked-token", "unknown"]);
      }),
    ({ web }) => Effect.promise(() => web.dispose()),
  ),
);

const REVISION = "2".repeat(40);

it.effect(
  "the public link route keeps the token out of logs, spans and stored rows, and never caches",
  () =>
    withMobileDelivery(
      Effect.gen(function* () {
        const { artifactUrl } = yield* seedAndroidDelivery({
          deliveryId: "delivery-http",
          deviceId: "session-phone",
          revision: REVISION,
          appBuildVersion: "52",
        });
        const issued = yield* MobileInstallLinks.use((links) =>
          links.issue({ deliveryId: "delivery-http", ttlMs: 60 * 60 * 1_000 }),
        );
        const services = yield* Effect.context<MobileDeliveryGateway>();

        const recorded: Array<string> = [];
        const spans: Array<Tracer.NativeSpan> = [];
        const capture = Logger.make(({ message, fiber }) =>
          recorded.push(
            JSON.stringify({
              message,
              annotations: Object.fromEntries(
                Object.entries(fiber.getRef(References.CurrentLogAnnotations)),
              ),
            }),
          ),
        );
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const web = HttpRouter.toWebHandler(
          Layer.mergeAll(
            mobileDeliveryHttpLayer,
            Layer.succeedContext(services),
            Logger.layer([capture]),
            Layer.succeed(Tracer.Tracer, tracer),
          ),
        );
        const get = (token: string) =>
          web.handler(
            new Request(`http://127.0.0.1${MOBILE_INSTALL_ROUTE_PREFIX}${token}`, {
              redirect: "manual",
            }),
          );
        const oversized = "A".repeat(100_000);
        const responses = yield* Effect.promise(async () => {
          const responses = [
            await get(issued.token),
            await get("B".repeat(43)),
            await get(oversized),
            await get(`%E0%A4%A${"A".repeat(40)}`),
          ];
          await web.dispose();
          return responses;
        });
        const [ok, unknown, huge, encoded] = yield* Effect.forEach(responses, (response) =>
          Effect.promise(async () => ({
            status: response.status,
            cacheControl: response.headers.get("cache-control"),
            location: response.headers.get("location"),
            body: await response.text(),
          })),
        );

        assert.strictEqual(ok!.status, 302);
        assert.strictEqual(ok!.location, artifactUrl);
        for (const answer of [ok!, unknown!, huge!, encoded!]) {
          assert.strictEqual(answer.cacheControl, "no-store");
        }
        assert.deepStrictEqual(huge, unknown);
        assert.deepStrictEqual(encoded, unknown);

        const sql = yield* SqlClient.SqlClient;
        const rows = [
          ...(yield* sql`SELECT * FROM factory_mobile_install_links`),
          ...(yield* sql`SELECT * FROM factory_mobile_deliveries`),
          ...(yield* sql`SELECT * FROM factory_mobile_device_receipts`),
        ];
        const spanText = JSON.stringify(
          spans.map((span) => ({ name: span.name, attributes: [...span.attributes] })),
        );
        assert.isAbove(recorded.length, 0);
        assert.isAbove(spans.length, 0);
        for (const [where, text] of [
          ["logs", recorded.join("\n")],
          ["spans", spanText],
          ["stored rows", JSON.stringify(rows)],
        ] as const) {
          assert.notInclude(text, issued.token, `token leaked into ${where}`);
          assert.notInclude(text, "B".repeat(43), `probe token leaked into ${where}`);
        }
        assert.include(recorded.join("\n"), `${MOBILE_INSTALL_ROUTE_PREFIX}REDACTED`);
      }),
    ),
);
