import { getCounts, resend, sendPending } from "../queue.js";
import { getFilters, getQuery, getResults } from "../results.js";
import { isAllowed } from "../token.js";

const hasDatabase = (application) =>
  Boolean(application?.collections?.get("posts"));

/** How the page shows each result of sending again */
const MESSAGES = {
  sent: "success",
  done: "success",
  failed: "error",
  offline: "error",
  unknown: "error",
  skipped: "notice",
  busy: "notice",
};

export const webmentionSenderController = {
  /**
   * GET / - Dashboard view (protected)
   */
  async get(request, response, next) {
    try {
      const { application } = request.app.locals;
      const list = hasDatabase(application)
        ? await getResults(application, request.query)
        : { results: [], filters: [], pages: {}, domains: [] };

      const { result, url } = request.query;
      response.render("webmention-sender", {
        title: response.locals.__("webmention-sender.title"),
        ...list,
        action: `${request.baseUrl}/resend`,
        open: url,
        ...(Object.hasOwn(MESSAGES, result) && {
          [MESSAGES[result]]: response.locals.__(
            `webmention-sender.resend.${result}`,
          ),
        }),
      });
    } catch (error) {
      console.error("[webmention] Dashboard error:", error);
      next(error);
    }
  },

  /**
   * POST /resend - Send one webmention again (protected)
   */
  async resend(request, response, next) {
    try {
      const { application, publication } = request.app.locals;
      const url = String(request.body?.url);
      const result =
        (hasDatabase(application) &&
          (await resend({
            application,
            me: publication.me || application.url,
            options: application.webmentionSenderConfig,
            url,
            target: request.body?.target,
          }))) ||
        "unknown";

      const filters = getFilters(request.body);
      response.redirect(
        `${request.baseUrl}/${getQuery({ ...filters, result, url })}`,
      );
    } catch (error) {
      console.error("[webmention] Error:", error);
      next(error);
    }
  },

  /**
   * GET /api/status - JSON status (public)
   */
  async status(request, response) {
    try {
      const { application } = request.app.locals;

      if (!hasDatabase(application)) {
        return response.json({
          status: "unavailable",
          message: "Database not connected",
        });
      }

      response.json({ status: "ok", ...(await getCounts(application)) });
    } catch (error) {
      response.status(500).json({
        status: "error",
        message: error.message,
      });
    }
  },

  /**
   * POST / - Send webmentions now (public, requires a token or webhook secret)
   */
  async post(request, response, next) {
    try {
      const { application, publication } = request.app.locals;

      if (!isAllowed(request)) {
        return response.status(401).json({
          error: "unauthorized",
          error_description: "Invalid or missing token",
        });
      }

      if (!hasDatabase(application)) {
        return response.status(501).json({
          error: "not_implemented",
          error_description: "Database not configured",
        });
      }

      const sourceUrl = request.query.source_url || request.body?.source_url;
      const { busy, results } = await sendPending({
        application,
        me: publication.me || application.url,
        options: application.webmentionSenderConfig,
        sourceUrl: sourceUrl && String(sourceUrl),
      });

      if (busy || results.length === 0) {
        return response.json({
          success: "OK",
          success_description: busy
            ? "Webmentions are already being sent"
            : sourceUrl
              ? `No pending webmentions for ${sourceUrl}`
              : "No posts pending webmentions",
        });
      }

      // Counts of links (sent, failed, skipped) are separate from counts of
      // posts (unreachable, abandoned)
      const count = (key) =>
        results.reduce((sum, result) => sum + result[key].length, 0);
      const unreachable = results.filter((result) => result.unreachable).length;
      const abandoned = results.filter((result) => result.abandoned).length;

      return response.json({
        success: "OK",
        success_description:
          `Processed ${results.length} post(s): ${count("sent")} sent, ` +
          `${count("failed")} failed, ${count("skipped")} target(s) skipped` +
          (unreachable > 0 ? `, ${unreachable} post(s) not reachable` : "") +
          (abandoned > 0 ? ` (${abandoned} abandoned)` : ""),
        results,
      });
    } catch (error) {
      console.error("[webmention] Error:", error);
      next(error);
    }
  },
};
