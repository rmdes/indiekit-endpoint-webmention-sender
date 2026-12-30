import { beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";

import { webmentionSenderController as controller } from "../lib/controllers/webmention-sender.js";
import { call, createApplication } from "./support/database.js";
import { entry, web } from "./support/web.js";

const ME = "https://example.com";
let day = 0;
const record = (path, status, lists) => {
  const details = lists && {
    sent: (lists.sent ?? []).map((target) => ({ target })),
    failed: (lists.failed ?? []).map((target) => ({ target })),
    skipped: (lists.skipped ?? []).map((target) => ({ target })),
  };
  return {
    url: `${ME}/${path}`,
    status,
    // Later ones are older
    timestamp: new Date(Date.UTC(2026, 11, 30) - day++ * 86_400_000).toISOString(),
    ...(details && { details, sent: details.sent.length, failed: details.failed.length, skipped: details.skipped.length }),
  };
};
const create = (records, posts = []) =>
  createApplication({
    posts: posts.map((path) => ({ properties: { url: `${ME}/${path}`, published: "2026-12-30T00:00:00Z" } })),
    webmentionSender: [...records, { url: "started", status: "started", timestamp: "2020-01-01T00:00:00.000Z" }],
  });
const get = async (application, query = {}) => (await call(controller.get, application, { query })).body;
const paths = ({ results }) => results.map(({ url }) => url.slice(ME.length + 1));
const mixed = () =>
  create(
    [
      record("a", "sent", { sent: ["https://b.example/1"], skipped: ["https://www.c.example/"] }),
      record("b", "retry", { failed: ["https://b.example/2"] }),
      record("c", "unreachable"),
      record("d", "sent", {}),
      record("e", "waiting"),
      record("f", "old"),
    ],
    ["e", "new"],
  );

beforeEach(() => {
  day = 0;
  mock.method(console, "log", () => {});
});

test("lists every post, latest first, each with what happened", async () => {
  const page = await get(mixed());
  assert.deepEqual(paths(page).sort(), ["a", "b", "c", "d", "e", "f", "new"]);
  assert.deepEqual(
    Object.fromEntries(page.results.map(({ url, state }) => [url.slice(ME.length + 1), state])),
    { a: undefined, b: undefined, c: "unreachable", d: "none", e: "pending", f: "old", new: "pending" },
  );
  assert.deepEqual(page.results.find(({ url }) => url.endsWith("/a")).domains, ["b.example", "www.c.example"]);
});

test("filters by status, and counts each", async () => {
  const application = mixed();
  const counts = { all: 7, failed: 1, unreachable: 1, pending: 2, sent: 1, skipped: 1, none: 1, old: 1 };
  for (const [status, count] of Object.entries(counts)) {
    const page = await get(application, { status });
    assert.equal(page.results.length, count, status);
    assert.deepEqual(Object.fromEntries(page.filters.map((each) => [each.name, each.count])), counts);
    assert.deepEqual(page.filters.filter(({ current }) => current).map(({ name }) => name), [status]);
  }
  assert.equal((await get(application, { status: "toString" })).results.length, 7);
});

test("leaves out statuses without posts", async () => {
  const { filters } = await get(create([record("a", "sent", { sent: ["https://b.example/"] })]));
  assert.deepEqual(filters.map(({ name }) => name), ["all", "sent"]);
});

test("filters by the website linked to, in part or as an address, along with the status", async () => {
  const application = mixed();
  assert.deepEqual(paths(await get(application, { domain: "b.example" })), ["a", "b"]);
  assert.deepEqual(paths(await get(application, { domain: " C.Example " })), ["a"]);
  assert.deepEqual(paths(await get(application, { domain: "https://b.example/2" })), ["a", "b"]);
  const page = await get(application, { domain: "b.example", status: "failed" });
  assert.deepEqual(paths(page), ["b"]);
  assert.deepEqual(page.filters.map(({ name, count }) => [name, count]), [["all", 2], ["failed", 1], ["sent", 1], ["skipped", 1]]);
  assert.equal(page.filters[0].href, "?domain=b.example");
  assert.deepEqual(page.domains, ["b.example", "www.c.example"]);
  assert.deepEqual(paths(await get(application, { domain: "nowhere" })), []);
  assert.equal((await get(application, { domain: ["b.example", "x"] })).results.length, 7);
});

test("shows 20 posts a page, and keeps the filters", async () => {
  const application = create(Array.from({ length: 45 }, (_, i) => record(`p${i}`, "sent", { failed: ["https://b.example/"] })));
  const first = await get(application, { status: "failed", domain: "b.example" });
  assert.deepEqual([paths(first).length, paths(first)[0]], [20, "p0"]);
  assert.equal(first.pages.previous, undefined);
  assert.equal(first.pages.next.href, "?status=failed&domain=b.example&page=2");
  const last = await get(application, { page: "3" });
  assert.deepEqual([paths(last).length, paths(last)[0], last.pages.next], [5, "p40", undefined]);
  assert.deepEqual(last.pages.items.map(({ text, current }) => [text, Boolean(current)]), [[1, false], [2, false], [3, true]]);
  for (const page of ["0", "-1", "x", "1.5"]) assert.equal(paths(await get(application, { page }))[0], "p0");
  assert.equal(paths(await get(application, { page: "99" })).length, 5, "past the end is the last page");
});

test("leaves out most pages in between when there are many", async () => {
  const application = create(Array.from({ length: 400 }, (_, i) => record(`p${i}`, "sent", {})));
  const { pages } = await get(application, { page: "10" });
  assert.deepEqual(pages.items.map(({ text, divider }) => (divider ? "…" : text)), [1, "…", 8, 9, 10, 11, 12, "…", 20]);
});

test("sends for posts that were unreachable, old or not tried yet, and returns to the filter", async () => {
  const accepts = { headers: { link: "</wm>; rel=webmention" } };
  for (const path of ["c", "f", "new"]) {
    const application = mixed();
    const log = web({ [`${ME}/${path}`]: entry("https://b.example/"), "https://b.example/": accepts, "https://b.example/wm": { status: 202 } });
    const { headers } = await call(controller.resend, application, { body: { url: `${ME}/${path}`, status: "unreachable", domain: "b" } });
    const { searchParams } = new URL(headers.location, ME);
    assert.deepEqual([searchParams.get("result"), searchParams.get("status"), searchParams.get("domain")], ["done", "unreachable", "b"]);
    assert.equal(log.sent.length, 1);
  }
});
