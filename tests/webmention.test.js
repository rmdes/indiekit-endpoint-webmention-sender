import { test } from "node:test";
import assert from "node:assert/strict";

import { discoverEndpoint, processTargets } from "../lib/webmention.js";
import { web } from "./support/web.js";

const TARGET = "https://b.example/post";
const discover = (page) => {
  web({ [TARGET]: page });
  return discoverEndpoint(TARGET, { timeout: 20 });
};
const found = (url, type = "webmention") => ({ url, type });

test("finds the endpoint in a Link header", async () => {
  for (const [link, url] of [
    ['<https://b.example/wm>; rel="webmention"', "https://b.example/wm"],
    ["</wm?a=1>; rel=webmention", "https://b.example/wm?a=1"],
    ['</wm>; rel="webmention other"', "https://b.example/wm"],
    ['</wm>; rel="other webmention"', "https://b.example/wm"],
    ['</a,b>; rel="other", </wm>; title="x"; rel="webmention"', "https://b.example/wm"],
  ]) {
    assert.deepEqual(await discover({ headers: { link } }), found(url), link);
  }
});

test("finds the endpoint in HTML", async () => {
  assert.deepEqual(
    await discover({ html: '<link rel="webmention" href=""><a rel="webmention" href="/no">' }),
    found(TARGET),
  );
});

test("prefers a webmention in HTML to a pingback header", async () => {
  const headers = { "x-pingback": "https://b.example/xmlrpc" };
  assert.deepEqual(
    await discover({ headers, html: '<link rel="webmention" href="/wm">' }),
    found("https://b.example/wm"),
  );
  assert.deepEqual(
    await discover({ headers }),
    found("https://b.example/xmlrpc", "pingback"),
  );
});

test("a page without an endpoint is not a failure, a site that is down is", async () => {
  assert.equal(await discover({ html: "<p>Hi" }), null);
  assert.equal(await discover({ status: 404 }), null);
  await assert.rejects(discover({ status: 503 }), /503/);
  await assert.rejects(discover("never"));
  await assert.rejects(discover(undefined));
});

test("says which failures may pass", async () => {
  const link = (url) => ({ headers: { link: `<${url}>; rel=webmention` } });
  web({
    "https://a.example/": link("https://a.example/wm"),
    "https://a.example/wm": { status: 400, html: "x".repeat(5000) },
    "https://b.example/": link("https://b.example/wm"),
    "https://b.example/wm": { status: 502 },
    "https://c.example/": link("https://c.example/wm"),
    "https://c.example/wm": "never",
  });
  const { failed } = await processTargets(
    "https://example.com/1",
    ["https://a.example/", "https://b.example/", "https://c.example/", "https://d.example/"],
    { timeout: 20 },
  );
  assert.deepEqual(failed.map((each) => each.temporary), [false, true, true, true]);
  assert.ok(failed[0].error.length <= 300);
});

test("never sends to an address on this machine", async () => {
  for (const host of ["localhost:27017", "127.0.0.1", "[::1]", "a.localhost", "0.0.0.0"]) {
    const log = web({
      [TARGET]: { headers: { link: `<http://${host}/x>; rel=webmention` } },
      [`http://${host}/x`]: {},
    });
    const { skipped } = await processTargets("https://example.com/1", [TARGET]);
    assert.equal(skipped.length, 1, host);
    assert.deepEqual(log.sent, [], host);
  }
});
