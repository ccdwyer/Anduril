import { assert, describe, it } from "@effect/vitest";

import {
  DROPPED_URL,
  describeHttpResponse,
  httpRedactionPolicy,
  redactHeaders,
  redactUrl,
  redactUrlsInText,
} from "./HttpDiagnostics.ts";

const FAKE_TOKEN = "fake-token-0123456789abcdef";

describe("HttpDiagnostics", () => {
  it("masks URL credentials and sensitive query values, and keeps the rest readable", () => {
    assert.strictEqual(
      redactUrl(
        `https://builder:${FAKE_TOKEN}@api.example.test/v1/items?page=2&access_token=${FAKE_TOKEN}&X-Amz-Signature=abc123&sort=name#state=1&id_token=${FAKE_TOKEN}`,
      ),
      "https://REDACTED:REDACTED@api.example.test/v1/items?page=2&access_token=REDACTED&X-Amz-Signature=REDACTED&sort=name#state=1&id_token=REDACTED",
    );
    assert.strictEqual(
      redactUrl("https://shop.example.test/search?q=shoes"),
      "https://shop.example.test/search?q=shoes",
    );
  });

  it("masks query parameters a preset adds, on top of the defaults", () => {
    const url = `https://cdn.example.test/a.js?tenant=acme-demo&token=${FAKE_TOKEN}`;
    assert.strictEqual(
      redactUrl(url),
      "https://cdn.example.test/a.js?tenant=acme-demo&token=REDACTED",
    );
    assert.strictEqual(
      redactUrl(url, httpRedactionPolicy({ sensitiveQueryParams: ["Tenant"] })),
      "https://cdn.example.test/a.js?tenant=REDACTED&token=REDACTED",
    );
  });

  it("drops a URL it cannot read instead of storing it raw", () => {
    assert.isNull(redactUrl(`https://[bad-host/${FAKE_TOKEN}`));
    assert.isNull(redactUrl(`not a url ${FAKE_TOKEN}`));
    assert.strictEqual(
      describeHttpResponse({ status: 502, url: `http://api.example.test:99999/?k=${FAKE_TOKEN}` }),
      `HTTP 502 ${DROPPED_URL}`,
    );
  });

  it("keeps only allowlisted headers, and never a credential header's value", () => {
    const headers = {
      "Content-Type": "text/html",
      "Set-Cookie": `sid=${FAKE_TOKEN}`,
      Authorization: `Bearer ${FAKE_TOKEN}`,
      "X-Request-Id": "req-42",
      Location: `https://login.example.test/cb?code=${FAKE_TOKEN}`,
      "X-Tenant": "acme-demo",
    };
    assert.deepStrictEqual(redactHeaders(headers), {
      "content-type": "text/html",
      location: "https://login.example.test/cb?code=REDACTED",
      "x-request-id": "req-42",
    });
    assert.deepStrictEqual(
      redactHeaders(
        { ...headers, "X-Auth-Token": FAKE_TOKEN },
        httpRedactionPolicy({ allowHeaders: ["x-tenant", "set-cookie", "x-auth-token"] }),
      ),
      {
        "content-type": "text/html",
        location: "https://login.example.test/cb?code=REDACTED",
        "set-cookie": "REDACTED",
        "x-auth-token": "REDACTED",
        "x-request-id": "req-42",
        "x-tenant": "acme-demo",
      },
    );
  });

  it("describes a failed response in one redacted line", () => {
    assert.strictEqual(
      describeHttpResponse({
        status: 401,
        url: `https://api.example.test/me?api_key=${FAKE_TOKEN}`,
        headers: { "www-authenticate": "Bearer", "retry-after": "5", cookie: FAKE_TOKEN },
      }),
      "HTTP 401 https://api.example.test/me?api_key=REDACTED (retry-after: 5)",
    );
  });

  it("redacts every URL inside free text and keeps the sentence around it", () => {
    const text = `page.goto: net::ERR_CONNECTION_REFUSED at https://app.example.test/?session_token=${FAKE_TOKEN}. Retried (http://user:${FAKE_TOKEN}@10.0.0.5/health), then gave up at https://[broken/${FAKE_TOKEN}`;
    const redacted = redactUrlsInText(text);
    assert.strictEqual(
      redacted,
      `page.goto: net::ERR_CONNECTION_REFUSED at https://app.example.test/?session_token=REDACTED. Retried (http://REDACTED:REDACTED@10.0.0.5/health), then gave up at ${DROPPED_URL}`,
    );
    assert.notInclude(redacted, FAKE_TOKEN);
  });
});
