import { beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";

import { getResults } from "../lib/results.js";
import { processTargets } from "../lib/webmention.js";
import { createApplication } from "./support/database.js";
import { web } from "./support/web.js";

const target = "https://b.example/";
const announces = {
  webmention: { headers: { link: "</end>; rel=webmention" } },
  pingback: { headers: { "x-pingback": "/end" } },
};
/** What becomes of a link when its endpoint answers this */
const send = async (type, status, html) => {
  web({ [target]: announces[type], "https://b.example/end": { status, html } });
  const results = await processTargets("https://example.com/a", [target], {});
  const [outcome] = Object.keys(results).filter((name) => results[name].length > 0);
  const { error, reason, temporary } = results[outcome][0];
  return [outcome, error ?? reason, temporary];
};
const page = (title) => `<!DOCTYPE html>\n<html><head><style>html { color: red }</style><title>${title}</title></head><body><h1>x</h1></body></html>`;
const fault = (code, message = "") => `<?xml version="1.0"?><methodResponse><fault><value><struct><member><name>faultCode</name><value><int>${code}</int></value></member><member><name>faultString</name><value><string>${message}</string></value></member></struct></value></fault></methodResponse>`;

beforeEach(() => mock.method(console, "log", () => {}));

test("a site that cannot receive webmentions is no failure", async () => {
  for (const [status, body, reason] of [
    [404, '{"error":"invalid_target","error_description":"target domain not found on this account"}', "The website is not set up to receive webmentions: target domain not found on this account"],
    [404, '{"error":"not_found","error_description":"account b.example not found"}', "The website is not set up to receive webmentions: account b.example not found"],
    [400, '{"error":"target_not_supported"}', "The website is not set up to receive webmentions: target_not_supported"],
    [404, page("Page not found &ndash; B"), "The website is not set up to receive webmentions: Page not found – B"],
    [405, "", "The website is not set up to receive webmentions: HTTP 405"],
  ]) {
    assert.deepEqual(await send("webmention", status, body), ["skipped", reason, undefined]);
  }
});

test("a refused or broken webmention is a failure, with a reason one can read", async () => {
  for (const [status, body, error, temporary] of [
    [400, "Can't find target link.", "HTTP 400: Can't find target link.", false],
    [400, '{"error":"Source not allowed"}', "HTTP 400: Source not allowed", false],
    [403, page("403 Forbidden"), "HTTP 403: 403 Forbidden", false],
    [500, "", "HTTP 500", true],
    [503, page("Your access to this site has been limited"), "HTTP 503: Your access to this site has been limited", true],
    [400, "<p>No  link\n found</p>", "HTTP 400: No link found", false],
    [400, "[1]", "HTTP 400: [1]", false],
    [400, "null", "HTTP 400: null", false],
  ]) {
    assert.deepEqual(await send("webmention", status, body), ["failed", error, temporary]);
  }
  assert.ok((await send("webmention", 400, "x".repeat(5000)))[1].length <= 220);
});

test("a pingback is only sent when the answer says so", async () => {
  const ok = "<methodResponse><params><param><value><string>Registered</string></value></param></params></methodResponse>";
  assert.equal((await send("pingback", 200, ok))[0], "sent");
  assert.equal((await send("pingback", 200, fault(48, "Already registered")))[0], "sent");
  // WordPress leaves out why
  assert.deepEqual(await send("pingback", 200, fault(0)), ["skipped", "The website does not accept pingbacks", undefined]);
  assert.deepEqual(await send("pingback", 200, fault(33, "Not a pingback-enabled resource")), ["skipped", "The website does not accept pingbacks: Not a pingback-enabled resource", undefined]);
  assert.deepEqual(await send("pingback", 403, page("Your request has been blocked - OVHcloud")), ["skipped", "The website does not accept pingbacks: Your request has been blocked - OVHcloud", undefined]);
  assert.deepEqual(await send("pingback", 200, page("Security check...")), ["skipped", "The website does not accept pingbacks: Security check...", undefined]);
  assert.deepEqual(await send("pingback", 503, page("Limited")), ["failed", "HTTP 503: Limited", true]);
});

test("results recorded by earlier versions are shown the same way", async () => {
  const link = (type, error, others) => ({ target, endpoint: "https://b.example/end", type, error, ...others });
  const failed = [
    link("webmention", 'HTTP 404 {"error":"invalid_target","error_description":"target domain not found on this account"}', { temporary: false }),
    link("webmention", '{"error":"not_found","error_description":"account b.example not found"}'),
    link("pingback", page("Your request has been blocked - OVHcloud").slice(0, 200)),
    link("pingback", ""),
    link("webmention", page("InvalidRequestError - Indiekit"), { endpoint: "http://127.0.0.1:8080/webmentions" }),
    link("pingback", `HTTP 503 ${page("Your access to this site has been limited")}`, { temporary: true }),
    link("webmention", "Can't find target link."),
    { target, error: "fetch failed", temporary: true },
  ];
  const application = createApplication({
    posts: [],
    webmentionSender: [
      { url: "https://example.com/a", status: "sent", timestamp: "2026-12-01T00:00:00.000Z", sent: 0, failed: failed.length, skipped: 0, details: { sent: [], failed, skipped: [] } },
      { url: "https://example.com/b", status: "sent", timestamp: "2026-11-01T00:00:00.000Z", sent: 0, failed: 2, skipped: 0 },
    ],
  });
  const { results: [a, b], filters } = await getResults(application);
  assert.deepEqual([a.sent, a.failed, a.skipped], [0, 3, 5]);
  assert.deepEqual(a.details.failed.map(({ error }) => error), ["HTTP 503: Your access to this site has been limited", "Can't find target link.", "fetch failed"]);
  assert.deepEqual(a.details.skipped.map(({ reason }) => reason), [
    "The website is not set up to receive webmentions: target domain not found on this account",
    "The website is not set up to receive webmentions: account b.example not found",
    "The website does not accept pingbacks: Your request has been blocked - OVHcloud",
    "The website does not accept pingbacks",
    "Endpoint is a local address",
  ]);
  assert.equal(b.failed, 2, "without details, the number stays");
  assert.deepEqual(filters.map(({ name, count }) => [name, count]), [["all", 2], ["failed", 2], ["skipped", 1]]);
  assert.equal(application.collections.get("webmentionSender").writes, 0);
});

test("sends nothing for a link that leads back to the website itself", async () => {
  const old = "https://old.example/a";
  const log = web({ [old]: { ...announces.webmention, redirected: "https://example.com/a" } });
  const { skipped } = await processTargets("https://example.com/b", [old], {});
  assert.deepEqual(skipped, [{ target: old, reason: "The link leads to your own website" }]);
  assert.deepEqual(log.sent, []);
});
