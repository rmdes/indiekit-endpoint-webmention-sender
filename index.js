import { fileURLToPath } from "node:url";
import path from "node:path";
import express from "express";
import { webmentionSenderController } from "./lib/controllers/webmention-sender.js";
import { COLLECTION, startSending } from "./lib/queue.js";

// Module-level routers (matching Indiekit's endpoint pattern)
const protectedRouter = express.Router();
const publicRouter = express.Router();

const defaults = {
  mountPath: "/webmention-sender",
  // How often to look for new posts (ms)
  interval: 300_000,
  // How long to wait for another site to answer (ms)
  timeout: 10_000,
  // User agent for requests
  userAgent: "Indiekit Webmention Sender (https://getindiekit.com)",
};

export default class WebmentionSenderEndpoint {
  name = "Webmention sender endpoint";

  constructor(options = {}) {
    this.options = { ...defaults, ...options };
    this.mountPath = this.options.mountPath;
  }

  get localesDirectory() {
    return path.join(path.dirname(fileURLToPath(import.meta.url)), "locales");
  }

  get navigationItems() {
    return {
      href: this.options.mountPath,
      text: "webmention-sender.title",
      requiresDatabase: true,
    };
  }

  /**
   * Protected routes (require authentication)
   * Dashboard page in Indiekit admin UI
   */
  get routes() {
    protectedRouter.get("/", webmentionSenderController.get);
    protectedRouter.post("/resend", webmentionSenderController.resend);
    return protectedRouter;
  }

  /**
   * Public routes (no authentication for GET, token auth for POST)
   * JSON status, and address for webhooks
   */
  get routesPublic() {
    // JSON API for status
    publicRouter.get("/api/status", webmentionSenderController.status);

    // POST endpoint for sending webmentions (requires a token or webhook secret)
    publicRouter.post("/", webmentionSenderController.post);

    return publicRouter;
  }

  init(Indiekit) {
    Indiekit.addEndpoint(this);

    // Indiekit sets this at each request, but background work can start before
    // the first one
    Indiekit.config.application.collections = Indiekit.collections;
    Indiekit.addCollection(COLLECTION, [{ key: { url: 1 }, unique: true }]);

    // Store config in application for controller access
    Indiekit.config.application.webmentionSenderConfig = this.options;
    Indiekit.config.application._webmentionSenderPath = this.options.mountPath;

    this._stopSending = startSending(Indiekit, this.options);
  }

  destroy() {
    this._stopSending?.();
  }
}
