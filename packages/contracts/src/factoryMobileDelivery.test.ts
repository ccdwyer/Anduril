import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId } from "./baseSchemas.ts";
import {
  factoryDeliveryTrackingLink,
  parseFactoryDeliveryTrackingLink,
} from "./factoryMobileDelivery.ts";

const environmentId = EnvironmentId.make("env-home mac/1");

describe("factory delivery tracking link", () => {
  it("round-trips the environment and delivery for each app variant", () => {
    for (const scheme of ["anduril", "anduril-preview", "anduril-dev"] as const) {
      const link = factoryDeliveryTrackingLink({ scheme, environmentId, deliveryId: "delivery-1" });
      expect(link).toBe(
        `${scheme}://factory/delivery?environment=env-home%20mac%2F1&delivery=delivery-1`,
      );
      expect(parseFactoryDeliveryTrackingLink(link)).toEqual({
        environmentId,
        deliveryId: "delivery-1",
      });
    }
  });

  it("refuses anything that is not exactly an environment and a delivery", () => {
    for (const link of [
      "https://app.t3.codes/factory/delivery?environment=e&delivery=d",
      "other-app://factory/delivery?environment=e&delivery=d",
      "anduril://factory/deliveries?environment=e&delivery=d",
      "anduril://factory/delivery?environment=e",
      "anduril://factory/delivery?environment=e&delivery=d&delivery=x",
      // A link never carries a secret, so one with a token is not ours.
      "anduril://factory/delivery?environment=e&delivery=d&token=abc",
      "anduril://factory/delivery?environment=e&delivery=%E0%A4%A",
      `anduril://factory/delivery?environment=e&delivery=${"d".repeat(129)}`,
      "anduril://factory/delivery?environment=&delivery=d",
    ]) {
      expect(parseFactoryDeliveryTrackingLink(link), link).toBeNull();
    }
  });
});
