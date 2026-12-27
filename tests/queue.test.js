import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";

import { getCounts, sendPending, startSending } from "../lib/queue.js";
import { createApplication } from "./support/database.js";
import { entry, web } from "./support/web.js";

const HOUR = 3_600_000;
const ME = "https://example.com";
const post = (path, properties = {}) => ({
  properties: { url: `${ME}/${path}`, published: "2026-12-01T00:00:00Z", ...properties },
});
const accepts = {
  "https://b.example/": { headers: { link: "</wm>; rel=webmention" } },
  "https://b.example/wm": { status: 202 },
};
const records = (application) => application.collections.get("webmentionSender").docs;
const record = (application, path) =>
  records(application).find((each) => each.url === `${ME}/${path}`);
const run = (application, sourceUrl) =>
  sendPending({ application, me: ME, options: { timeout: 20 }, sourceUrl });
/** An application whose plug-in ran once, before `posts` were published */
const started = async (...posts) => {
  const application = createApplication({ posts: [] });
  await run(application);
  application.collections.get("posts").docs = posts;
  return application;
};

beforeEach(() => {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-27T00:00:00Z") });
  mock.method(console, "log", () => {});
});
afterEach(() => mock.reset() ?? mock.timers.reset());

test("sends nothing for posts published before the plug-in was installed", async () => {
  const application = createApplication({ posts: [post("old"), post("draft", { "post-status": "draft" })] });
  const log = web({ ...accepts, [`${ME}/old`]: entry("https://b.example/"), [`${ME}/draft`]: entry("https://b.example/"), [`${ME}/new`]: entry("https://b.example/") });

  await run(application);
  assert.deepEqual(log.sent, []);

  const { docs } = application.collections.get("posts");
  docs.push(post("new", { published: "2020-01-01T00:00:00Z" }));
  docs[1].properties["post-status"] = "published";
  await run(application);
  assert.deepEqual(log.sent.map((each) => each.source).sort(), [`${ME}/draft`, `${ME}/new`]);

  await run(application);
  assert.equal(log.sent.length, 2, "each post is sent once");
});

test("sends an old post when asked for by address", async () => {
  const application = createApplication({ posts: [post("old")] });
  const log = web({ ...accepts, [`${ME}/old`]: entry("https://b.example/") });
  await run(application);
  await run(application, `${ME}/old`);
  await run(application, `${ME}/old`);
  assert.deepEqual(log.sent, [{ endpoint: "https://b.example/wm", source: `${ME}/old`, target: "https://b.example/" }]);
});

test("takes over the marks earlier versions left on posts", async () => {
  const results = { sent: 1, failed: 0, skipped: 0, timestamp: "2026-01-01T00:00:00.000Z", details: { sent: [{ target: "https://b.example/" }], failed: [], skipped: [] } };
  const application = createApplication({
    posts: [
      post("done", { "webmention-sent": true, "webmention-results": results }),
      post("gone", { "webmention-unreachable": { attempts: 5 } }),
      post("waiting"),
    ],
  });
  const log = web({ ...accepts, [`${ME}/done`]: entry("https://b.example/"), [`${ME}/waiting`]: entry("https://b.example/") });
  await run(application);

  assert.deepEqual(log.sent.map((each) => each.source), [`${ME}/waiting`]);
  assert.deepEqual(record(application, "done"), { url: `${ME}/done`, status: "sent", ...results });
  assert.deepEqual(await getCounts(application), { pending: 0, sent: 2, unreachable: 1 });

  // The post’s entry is created again, without its marks
  delete application.collections.get("posts").docs[0].properties["webmention-sent"];
  await run(application);
  assert.equal(log.sent.length, 1);
});

test("never writes to a post", async () => {
  const application = await started(post("a"));
  web({ ...accepts, [`${ME}/a`]: entry("https://b.example/") });
  await run(application);
  assert.equal(application.collections.get("posts").writes, 0);
  assert.equal(record(application, "a").sent, 1);
});

test("waits a day for a page to appear", async () => {
  const application = await started(post("a"));
  const pages = { ...accepts, [`${ME}/a`]: { status: 404 } };
  const log = web(pages);
  for (let i = 0; i < 20; i++) await run(application);
  assert.deepEqual(await getCounts(application), { pending: 1, sent: 0, unreachable: 0 });

  mock.timers.tick(24 * HOUR);
  const { results } = await run(application);
  assert.equal(results[0].abandoned, true);
  assert.deepEqual(await getCounts(application), { pending: 0, sent: 0, unreachable: 1 });

  pages[`${ME}/a`] = entry("https://b.example/");
  await run(application);
  assert.equal(log.sent.length, 0);
  await run(application, `${ME}/a`);
  assert.equal(log.sent.length, 1);
});

test("pages that do not appear do not hold up new posts", async () => {
  const missing = Array.from({ length: 10 }, (_, i) => post(`missing${i}`, { published: "2026-01-01T00:00:00Z" }));
  const application = await started(...missing, post("new"));
  const log = web({ ...accepts, [`${ME}/new`]: entry("https://b.example/") });
  await run(application);
  mock.timers.tick(1000);
  await run(application);
  assert.equal(log.sent.length, 1);
});

test("tries again when a site is down, and only that site", async () => {
  const application = await started(post("a"));
  const pages = { ...accepts, [`${ME}/a`]: entry("https://b.example/", "https://c.example/") };
  const log = web(pages);
  await run(application);
  assert.equal(record(application, "a").status, "retry");

  pages["https://c.example/"] = accepts["https://b.example/"];
  pages["https://c.example/wm"] = {};
  await run(application);
  assert.equal(log.sent.length, 1, "not before an hour");

  mock.timers.tick(HOUR);
  await run(application);
  assert.deepEqual(log.sent.map((each) => each.target), ["https://b.example/", "https://c.example/"]);
  const { status, sent, failed } = record(application, "a");
  assert.deepEqual([status, sent, failed], ["sent", 2, 0]);
});

test("stops trying after four attempts, and at once when refused", async () => {
  const application = await started(post("a"), post("b"));
  web({
    [`${ME}/a`]: entry("https://down.example/"),
    [`${ME}/b`]: entry("https://b.example/"),
    "https://b.example/": accepts["https://b.example/"],
    "https://b.example/wm": { status: 400 },
  });
  await run(application);
  assert.equal(record(application, "b").status, "sent");
  for (let i = 0; i < 2; i++) {
    mock.timers.tick(HOUR);
    await run(application);
  }
  assert.equal(record(application, "a").status, "retry");
  mock.timers.tick(HOUR);
  await run(application);
  assert.deepEqual([record(application, "a").status, record(application, "a").failed], ["sent", 1]);
});

test("runs once at a time", async () => {
  const application = await started(post("a"));
  const log = web({ ...accepts, [`${ME}/a`]: entry("https://b.example/") });
  const [, second] = await Promise.all([run(application), run(application)]);
  assert.equal(second.busy, true);
  assert.equal(log.sent.length, 1);
});

test("ignores deleted posts", async () => {
  const application = await started(post("a", { deleted: "2026-12-02T00:00:00Z" }));
  const log = web({});
  await run(application);
  assert.deepEqual(log.fetched, []);
});

test("starts without a database, sends once there is one, and stops", async () => {
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
  const application = {};
  const log = web({ ...accepts, [`${ME}/a`]: entry("https://b.example/") });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const stop = startSending({ config: { application }, publication: { me: ME } }, { interval: 300_000 });
  mock.timers.tick(5000);
  await settle();

  application.collections = (await started(post("a"))).collections;
  mock.timers.tick(300_000);
  for (let i = 0; i < 20; i++) await settle();
  assert.equal(log.sent.length, 1);

  application.collections.get("posts").docs.push(post("b"));
  stop();
  const before = log.fetched.length;
  mock.timers.tick(900_000);
  await settle();
  assert.equal(log.fetched.length, before);
});
