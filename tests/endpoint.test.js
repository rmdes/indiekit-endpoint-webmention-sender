import { beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";

import { webmentionSenderController as controller } from "../lib/controllers/webmention-sender.js";
import { call, createApplication } from "./support/database.js";
import { web } from "./support/web.js";

const post = async (request) =>
  (await call(controller.post, createApplication({ posts: [] }), request)).statusCode;

beforeEach(() => {
  process.env.SECRET = "secret";
  process.env.WEBHOOK_SECRET = "hook";
  mock.method(console, "log", () => {});
  web({});
});

test("accepts a token with the update scope, as before", async () => {
  const token = jwt.sign({ me: "https://example.com", scope: "create update" }, "secret");
  assert.equal(await post({ headers: { authorization: `Bearer ${token}` } }), 200);
  assert.equal(await post({ query: { token } }), 200);
  assert.equal(await post({ body: { token } }), 200);
  for (const wrong of [
    jwt.sign({ scope: "create" }, "secret"),
    jwt.sign({ scope: "update" }, "other"),
    jwt.sign({ scope: "update" }, "secret", { expiresIn: -10 }),
  ]) {
    assert.equal(await post({ query: { token: wrong } }), 401);
  }
});

test("accepts a webhook signed by Netlify", async () => {
  const signed = (secret, options) => ({
    headers: { "x-webhook-signature": jwt.sign({ sha256: "x" }, secret, options) },
    body: { url: "https://example.com" },
  });
  assert.equal(await post(signed("hook", { issuer: "netlify" })), 200);
  assert.equal(await post(signed("hook", { issuer: "other" })), 401);
  assert.equal(await post(signed("other", { issuer: "netlify" })), 401);
});

test("accepts the webhook secret itself", async () => {
  assert.equal(await post({ headers: { authorization: "Bearer hook" } }), 200);
  assert.equal(await post({ query: { token: "hook" } }), 200);
  assert.equal(await post({ query: { token: "nope" } }), 401);
  assert.equal(await post({ query: { token: ["hook"] } }), 401);
  assert.equal(await post({}), 401);
});

test("refuses everything when no secret is set", async () => {
  delete process.env.SECRET;
  delete process.env.WEBHOOK_SECRET;
  assert.equal(await post({}), 401);
  assert.equal(await post({ query: { token: "" } }), 401);
  assert.equal(await post({ query: { token: "undefined" } }), 401);
  assert.equal(await post({ query: { token: jwt.sign({ scope: "update" }, "x") } }), 401);
});

test("answers without a database", async () => {
  const { body } = await call(controller.status, {});
  assert.equal(body.status, "unavailable");
  const { body: page } = await call(controller.get, {});
  assert.deepEqual([page.filters, page.results], [[], []]);
  assert.equal((await call(controller.post, {}, { query: { token: "hook" } })).statusCode, 501);
});
