// oxlint-disable-next-line effecttsgo/node-builtin-import -- this standalone example package has no effect dependency
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- this standalone example package has no effect dependency
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { runIntakeConformanceChecks } from "@t3tools/factory-intake-sdk";
import { describe, expect, it } from "vite-plus/test";

import {
  SAMPLE_PAGER_PLUGIN_NAME,
  SAMPLE_PAGER_SOURCE_NAME,
  SamplePagerIntakePlugin,
  createSamplePagerPlugin,
} from "./index.ts";

const FIXED_NOW_MS = 1_765_240_000_000;

describe("C2-1 Outside-Core Sample Intake Plugin", () => {
  it("imports exclusively from @t3tools/factory-intake-sdk with zero core repo or contracts imports", () => {
    const dir = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
    const source = NodeFS.readFileSync(NodePath.join(dir, "index.ts"), "utf8");
    const importMatches = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]);

    expect(importMatches).toEqual(["@t3tools/factory-intake-sdk"]);
    expect(source).not.toContain("apps/server");
    expect(source).not.toContain("@t3tools/contracts");
  });

  it("passes @t3tools/factory-intake-sdk static conformance checks", () => {
    const result = runIntakeConformanceChecks(SamplePagerIntakePlugin);
    expect(result.passed).toBe(true);
    expect(result.issues).toEqual([]);
    expect(SamplePagerIntakePlugin.manifest.name).toBe(SAMPLE_PAGER_PLUGIN_NAME);
    expect(SamplePagerIntakePlugin.manifest.kind).toBe("intake");
  });

  it("polls paginated alerts, handles 429 backoff without advancing cursor, and converges with signed webhooks", async () => {
    let call = 0;
    const fakeFetch: typeof globalThis.fetch = async () => {
      call += 1;
      if (call === 1) {
        return new Response(
          JSON.stringify({
            alerts: [
              {
                id: "ALERT-101",
                title: "Checkout latency spike",
                severity: "high",
                status: "triggered",
                url: "https://pager.example.test/alerts/ALERT-101",
                triggeredAt: "2026-12-08T18:00:00Z",
                updatedAt: "2026-12-08T18:01:00Z",
              },
              {
                id: "ALERT-100",
                title: "Already resolved alert",
                severity: "low",
                status: "resolved",
                url: null,
                triggeredAt: "2026-12-08T17:00:00Z",
                updatedAt: "2026-12-08T17:15:00Z",
              },
            ],
            nextCursor: "cur-2",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: "throttled" }), {
        status: 429,
        headers: { "Retry-After": "25" },
      });
    };

    const plugin = createSamplePagerPlugin({ fetch: fakeFetch });
    const page1 = await plugin.poll!({
      projectId: "proj-sample",
      installationId: "inst-sample",
      cursorToken: null,
      maxItems: 25,
      config: { serviceId: "svc-checkout" },
      secrets: { SAMPLE_PAGER_API_TOKEN: "tok_sanitized" },
      nowMs: FIXED_NOW_MS,
    });

    expect(page1.events).toHaveLength(1);
    expect(page1.events[0]!.source).toBe(SAMPLE_PAGER_SOURCE_NAME);
    expect(page1.events[0]!.incidentKey).toBe("ALERT-101");
    expect(page1.events[0]!.occurrenceKey).toBe("initial:2026-12-08T18:00:00.000Z");
    expect(page1.events[0]!.trigger).toBe("first_seen");
    expect(page1.nextCursorToken).toBe("cur-2");
    expect(page1.hasMore).toBe(true);

    const rateLimited = await plugin.poll!({
      projectId: "proj-sample",
      installationId: "inst-sample",
      cursorToken: page1.nextCursorToken,
      maxItems: 25,
      config: { serviceId: "svc-checkout" },
      secrets: { SAMPLE_PAGER_API_TOKEN: "tok_sanitized" },
      nowMs: FIXED_NOW_MS + 1_000,
    });
    expect(rateLimited.events).toEqual([]);
    expect(rateLimited.nextCursorToken).toBe("cur-2");
    expect(rateLimited.rateLimit).toEqual({ retryAfterMs: 25_000, remaining: 0 });

    const webhookEvents = await plugin.parseWebhook!({
      projectId: "proj-sample",
      installationId: "inst-sample",
      headers: { "x-sample-pager-signature": "sha256=verified-upstream" },
      rawBody: new TextEncoder().encode(
        JSON.stringify({
          deliveryId: "deliv-101",
          alert: {
            id: "ALERT-101",
            title: "Checkout latency spike",
            severity: "high",
            status: "triggered",
            url: "https://pager.example.test/alerts/ALERT-101",
            triggeredAt: "2026-12-08T18:00:00.000Z",
            updatedAt: "2026-12-08T18:02:00Z",
          },
        }),
      ),
      receivedAtMs: FIXED_NOW_MS + 2_000,
      config: {},
      secrets: { SAMPLE_PAGER_WEBHOOK_SECRET: "whsec_sanitized" },
    });

    expect(webhookEvents).toHaveLength(1);
    expect(webhookEvents[0]!.incidentKey).toBe(page1.events[0]!.incidentKey);
    expect(webhookEvents[0]!.occurrenceKey).toBe(page1.events[0]!.occurrenceKey);
    expect(webhookEvents[0]!.trigger).toBe(page1.events[0]!.trigger);
  });
});
