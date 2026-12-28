import assert from "node:assert/strict";
import { it } from "node:test";

import Endpoint from "../index.js";

// Indiekit only sets application.collections when the first request arrives,
// which on a quiet server can be long after background work has started
it("finds its collections before Indiekit has had a request", () => {
  const application = {};
  const Indiekit = {
    config: { application, publication: {} },
    publication: { me: "https://example.com" },
    collections: new Map(),
    installedPlugins: new Set(),
    addCollection() {},
    addEndpoint() {},
  };
  const endpoint = new Endpoint();
  endpoint.init(Indiekit);
  endpoint.destroy?.();
  assert.equal(application.collections, Indiekit.collections);
});
