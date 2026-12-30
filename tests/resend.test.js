import { beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";

import { webmentionSenderController as controller } from "../lib/controllers/webmention-sender.js";
import { call, createApplication } from "./support/database.js";
import { entry, web } from "./support/web.js";

const url = "https://example.com/a";
const [b, c, d] = ["https://b.example/", "https://c.example/", "https://d.example/"];
const accepts = { headers: { link: "</wm>; rel=webmention" } };
const create = (record = {}) =>
  createApplication({
    posts: [],
    webmentionSender: [
      {
        url,
        status: "sent",
        tries: 1,
        timestamp: "2026-12-01T00:00:00.000Z",
        sent: 1,
        failed: 1,
        skipped: 1,
        details: {
          sent: [{ target: b, endpoint: `${b}wm`, type: "webmention", status: 202 }],
          failed: [{ target: c, endpoint: `${c}wm`, type: "webmention", error: "HTTP 404", temporary: false }],
          skipped: [{ target: d, reason: "No webmention endpoint found" }],
        },
        ...record,
      },
    ],
  });
const resend = async (application, body) => {
  const { headers, statusCode } = await call(controller.resend, application, { body });
  return { statusCode, result: new URL(headers.location, url).searchParams.get("result") };
};
const read = (application) => application.collections.get("webmentionSender").docs[0];
const targets = (list) => list.map((each) => each.target);

beforeEach(() => mock.method(console, "log", () => {}));

test("tries a failed webmention again, and only that one", async () => {
  const application = create();
  const log = web({ [c]: accepts, [`${c}wm`]: { status: 202 } });
  assert.equal((await resend(application, { url, target: c })).result, "sent");
  assert.deepEqual(log.sent, [{ endpoint: `${c}wm`, source: url, target: c }]);

  const { status, sent, failed, skipped, details, timestamp } = read(application);
  assert.deepEqual([status, sent, failed, skipped], ["sent", 2, 0, 1]);
  assert.deepEqual([targets(details.sent), targets(details.failed)], [[b, c], []]);
  assert.ok(timestamp > "2026-12-01T00:00:00.000Z", "moves to the top of the list");
});

test("sends one again that was sent, and keeps it in the list once", async () => {
  const application = create();
  web({ [b]: accepts, [`${b}wm`]: { status: 201 } });
  assert.equal((await resend(application, { url, target: b })).result, "sent");
  assert.deepEqual(read(application).details.sent.map(({ target, status }) => [target, status]), [[b, 201]]);
});

test("looks again at a page that had no endpoint, and says when it fails", async () => {
  const application = create();
  web({ [d]: accepts, [`${d}wm`]: { status: 500, html: "Oops" } });
  assert.equal((await resend(application, { url, target: d })).result, "failed");
  const { status, details } = read(application);
  assert.equal(details.failed.at(-1).error, "HTTP 500: Oops");
  assert.deepEqual(details.skipped, []);
  assert.equal(status, "sent", "a retry by hand starts no automatic ones");

  web({ [d]: {} });
  assert.equal((await resend(application, { url, target: d })).result, "skipped");
});

test("leaves the automatic retries of other links in place", async () => {
  const application = create({ status: "retry" });
  read(application).details.failed.push({ target: "https://down.example/", error: "x", temporary: true });
  web({ [c]: accepts, [`${c}wm`]: { status: 202 } });
  await resend(application, { url, target: c });
  assert.equal(read(application).status, "retry");
});

test("sends a whole post again when its links were not recorded", async () => {
  const application = create({ details: undefined });
  delete read(application).details;
  web({ [url]: entry(b), [b]: accepts, [`${b}wm`]: { status: 202 } });
  assert.equal((await resend(application, { url })).result, "done");
  assert.deepEqual(targets(read(application).details.sent), [b]);
});

test("does not lose a post whose page is offline", async () => {
  const application = create();
  delete read(application).details;
  web({ [url]: { status: 404 } });
  assert.equal((await resend(application, { url })).result, "offline");
  assert.equal(read(application).status, "sent");
});

test("refuses links that are not in the list", async () => {
  const log = web({});
  for (const body of [{}, { url: "https://example.com/no" }, { url, target: "https://evil.example/" }, { url: ["x"], target: { $ne: 1 } }, { url }]) {
    assert.equal((await resend(create(), body)).result, "unknown");
  }
  assert.deepEqual([log.sent, log.fetched], [[], []]);
});

test("does not send while webmentions are being sent", async () => {
  const application = create();
  web({ [c]: accepts, [`${c}wm`]: { status: 202 } });
  const both = await Promise.all([resend(application, { url, target: c }), resend(application, { url, target: c })]);
  assert.deepEqual(both.map(({ result }) => result), ["sent", "busy"]);
});

test("the page says what happened, and opens that post", async () => {
  const get = async (query) => (await call(controller.get, create(), { query })).body;
  const sent = await get({ result: "sent", url });
  assert.deepEqual([sent.success, sent.error, sent.open], ["webmention-sender.resend.sent", undefined, url]);
  assert.equal((await get({ result: "failed", url })).error, "webmention-sender.resend.failed");
  assert.equal((await get({ result: "busy", url })).notice, "webmention-sender.resend.busy");
  const other = await get({ result: "<b>" });
  assert.deepEqual([other.success, other.error, other.notice], [undefined, undefined, undefined]);
});
