import * as cheerio from "cheerio";

/**
 * Extract external links from HTML content
 * @param {string} html - HTML content
 * @param {string} siteUrl - Site URL to filter out internal links
 * @returns {string[]} Array of external URLs
 */
export function extractLinks(html, siteUrl) {
  const $ = cheerio.load(html);
  const links = new Set();
  const siteHost = new URL(siteUrl).hostname;

  // Scope to post content area only, so that sidebar/nav/footer links
  // from a live-fetched full page are excluded. Use .h-entry (not .e-content)
  // so that microformat property links like u-in-reply-to, u-like-of,
  // u-repost-of, u-bookmark-of are included — these are rendered outside
  // .e-content but still inside the .h-entry root.
  // Falls back to the whole document for stored content fragments.
  const contentRoot = $(".h-entry").first().length
    ? $(".h-entry").first()
    : $("article").first().length
      ? $("article").first()
      : $("main").first().length
        ? $("main").first()
        : null;

  const scope = contentRoot ?? $.root();

  scope.find("a[href]").each((_, el) => {
    const href = $(el).attr("href");
    if (!href) return;

    try {
      const url = new URL(href, siteUrl);

      // Only include http/https links
      if (!url.protocol.startsWith("http")) return;

      // Exclude internal links
      if (url.hostname === siteHost) return;

      links.add(url.href);
    } catch {
      // Invalid URL, skip
    }
  });

  return [...links];
}

const DEFAULT_TIMEOUT = 10_000;
const DEFAULT_USER_AGENT = "Indiekit Webmention Sender";

/** Says the site may work later: it is overloaded, or has an error */
const isTemporary = (status) => status === 429 || status >= 500;

/**
 * Make a request that cannot take longer than the configured timeout
 * @param {string} url - URL
 * @param {object} options - Options (timeout, userAgent)
 * @param {object} [init] - Fetch options
 * @returns {Promise<Response>} Response
 */
const request = (url, options, init = {}) =>
  fetch(url, {
    ...init,
    headers: {
      "User-Agent": options.userAgent ?? DEFAULT_USER_AGENT,
      ...init.headers,
    },
    signal: AbortSignal.timeout(options.timeout ?? DEFAULT_TIMEOUT),
  });

/**
 * Fetch the page of a post
 * @param {string} url - Post URL
 * @param {object} options - Options (timeout, userAgent)
 * @returns {Promise<string|undefined>} HTML, if the page is online
 */
export async function fetchPage(url, options = {}) {
  try {
    const response = await request(url, options);
    if (response.ok) return await response.text();
  } catch (error) {
    console.log(`[webmention] Could not fetch ${url}: ${error.message}`);
  }
}

/**
 * Discover webmention endpoint for a target URL
 * @param {string} targetUrl - URL to check for webmention endpoint
 * @param {object} options - Options (timeout, userAgent, source)
 * @returns {Promise<{url: string, type: string}|null>} Endpoint info or null.
 *   Its type is `own` when the address leads to the website of `source`
 * @throws {Error} If the site is down
 */
export async function discoverEndpoint(targetUrl, options = {}) {
  const response = await request(targetUrl, options, {
    headers: { Accept: "text/html, application/xhtml+xml" },
  });

  if (isTemporary(response.status)) {
    throw new Error(`HTTP ${response.status}`);
  }

  if (!response.ok) {
    return null;
  }

  // An earlier address of the website, for example
  const { source } = options;
  if (source && new URL(response.url).hostname === new URL(source).hostname) {
    return { url: response.url, type: "own" };
  }

  // Check Link header first
  const linkHeader = response.headers.get("link");
  if (linkHeader) {
    const endpoint = parseLinkHeader(linkHeader, response.url);
    if (endpoint) return endpoint;
  }

  // Only parse HTML content
  const contentType = response.headers.get("content-type") || "";
  const html =
    contentType.includes("text/html") ||
    contentType.includes("application/xhtml")
      ? await response.text()
      : "";
  const endpoint = findEndpointInHtml(html, response.url);
  if (endpoint?.type === "webmention") return endpoint;

  // Pingback is the fallback, wherever it is announced
  const pingbackHeader = response.headers.get("x-pingback");
  return pingbackHeader
    ? { url: new URL(pingbackHeader, response.url).href, type: "pingback" }
    : endpoint;
}

/**
 * Parse Link header for webmention endpoint
 * @param {string} header - Link header value
 * @param {string} baseUrl - Base URL for resolving relative URLs
 * @returns {{url: string, type: string}|null}
 */
function parseLinkHeader(header, baseUrl) {
  // <url>; parameter="value"; rel="webmention other", <url>; …
  for (const [, url, parameters] of header.matchAll(/<([^>]*)>([^<]*)/g)) {
    const [, quoted, bare] =
      parameters.match(/;\s*rel\s*=\s*(?:"([^"]*)"|([^\s;,"]+))/i) ?? [];
    const rels = (quoted ?? bare ?? "").toLowerCase().split(/\s+/);

    if (rels.includes("webmention") || rels.includes("http://webmention.org/")) {
      return {
        url: new URL(url, baseUrl).href,
        type: "webmention",
      };
    }
  }

  return null;
}

/**
 * Whether a URL is on this machine. The page we link to chooses the endpoint,
 * and should not be able to have us post to services running next to Indiekit.
 * @param {string} url - URL
 * @returns {boolean} URL is a loopback address
 * @see {@link https://www.w3.org/TR/webmention/#avoid-sending-webmentions-to-localhost}
 */
export function isLoopback(url) {
  const { hostname } = new URL(url);
  return (
    /(^|\.)localhost$/.test(hostname) ||
    /^(127\.|0\.0\.0\.0$)/.test(hostname) ||
    ["[::1]", "[::]"].includes(hostname)
  );
}

/**
 * Find webmention endpoint in HTML
 * @param {string} html - HTML content
 * @param {string} baseUrl - Base URL for resolving relative URLs
 * @returns {{url: string, type: string}|null}
 */
function findEndpointInHtml(html, baseUrl) {
  const $ = cheerio.load(html);

  // Look for link and a elements with rel="webmention"
  const elements = $('link[rel~="webmention"], a[rel~="webmention"]');

  for (const el of elements) {
    const href = $(el).attr("href");
    if (href !== undefined) {
      try {
        return {
          url: new URL(href, baseUrl).href,
          type: "webmention",
        };
      } catch {
        // Invalid URL
      }
    }
  }

  // Fallback: look for pingback
  const pingback = $('link[rel~="pingback"]').attr("href");
  if (pingback) {
    try {
      return {
        url: new URL(pingback, baseUrl).href,
        type: "pingback",
      };
    } catch {
      // Invalid URL
    }
  }

  return null;
}

/**
 * Get a short reason from an answer: often JSON, or a page made for people
 * @param {string} body - Body of the answer
 * @returns {string} Reason, if any
 */
function getReason(body) {
  let text = body;
  try {
    const json = JSON.parse(body);
    text = json?.error_description ?? json?.error ?? json?.message ?? body;
  } catch {
    if (body.includes("<")) {
      const $ = cheerio.load(body);
      text = $("title").first().text() || $("body").text();
    }
  }
  return String(text).replace(/\s+/g, " ").trim().slice(0, 200);
}

/** Errors that say the endpoint is not meant for the page we link to */
const NOT_SET_UP = new Set([
  "invalid_target",
  "not_found",
  "target_not_found",
  "target_not_supported",
]);

const getErrorCode = (body) => {
  try {
    return JSON.parse(body)?.error;
  } catch {
    return;
  }
};

/**
 * Understand the answer of an endpoint. A website that cannot receive what we
 * send is no failure: it is skipped, like one without an endpoint.
 * @param {string} type - `webmention` or `pingback`
 * @param {number} status - HTTP status
 * @param {string} body - Body of the answer
 * @returns {{success?: boolean, reason?: string, error?: string, temporary?: boolean}}
 *   Success, a reason to skip the website, or an error
 */
export function readAnswer(type, status, body) {
  const isOk = status >= 200 && status < 300;
  const reason = getReason(body);

  if (type === "webmention" && isOk) return { success: true };

  if (!isTemporary(status)) {
    if (type === "pingback") {
      // Errors come with status 200 too. WordPress announces pingbacks on every
      // website, also where they are switched off or blocked by a firewall.
      const isAnswer = body.includes("<methodResponse");
      const [, code] =
        body.match(/faultCode[\s\S]*?<(?:int|i4)>\s*(-?\d+)/) ?? [];
      // 48: it already has this pingback
      if (isOk && isAnswer && (!code || code === "48")) return { success: true };

      const [, message = ""] =
        body.match(/faultString[\s\S]*?<string>([\s\S]*?)<\/string>/) ?? [];
      const why = isAnswer ? getReason(message) : reason;
      return {
        reason: `The website does not accept pingbacks${why && `: ${why}`}`,
      };
    }

    if ([404, 405, 410].includes(status) || NOT_SET_UP.has(getErrorCode(body))) {
      return {
        reason: `The website is not set up to receive webmentions: ${reason || `HTTP ${status}`}`,
      };
    }
  }

  return {
    error: `HTTP ${status}${reason && `: ${reason}`}`,
    temporary: isTemporary(status),
  };
}

/**
 * Post to an endpoint
 * @param {string} type - `webmention` or `pingback`
 * @param {string} endpoint - Endpoint URL
 * @param {string} contentType - Content type of body
 * @param {string} body - Body
 * @param {object} options - Options (timeout, userAgent)
 * @returns {Promise<object>} HTTP status, and what the answer means
 */
async function post(type, endpoint, contentType, body, options) {
  try {
    const response = await request(endpoint, options, {
      method: "POST",
      headers: { "Content-Type": contentType },
      body,
    });
    const { status } = response;
    const answer = await response.text().catch(() => "");
    return { status, ...readAnswer(type, status, answer) };
  } catch (error) {
    return { status: 0, error: error.message, temporary: true };
  }
}

/**
 * Send a webmention
 * @param {string} source - Source URL (your post)
 * @param {string} target - Target URL (the page you're mentioning)
 * @param {string} endpoint - Webmention endpoint URL
 * @param {object} options - Options (timeout, userAgent)
 * @returns {Promise<object>} HTTP status, and what the answer means
 */
export const sendWebmention = (source, target, endpoint, options = {}) =>
  post(
    "webmention",
    endpoint,
    "application/x-www-form-urlencoded",
    `source=${encodeURIComponent(source)}&target=${encodeURIComponent(target)}`,
    options,
  );

/**
 * Send a pingback (legacy fallback)
 * @param {string} source - Source URL
 * @param {string} target - Target URL
 * @param {string} endpoint - Pingback endpoint URL
 * @param {object} options - Options (timeout, userAgent)
 * @returns {Promise<object>} HTTP status, and what the answer means
 */
export function sendPingback(source, target, endpoint, options = {}) {
  // XML-RPC pingback request
  const xmlBody = `<?xml version="1.0" encoding="UTF-8"?>
<methodCall>
  <methodName>pingback.ping</methodName>
  <params>
    <param><value><string>${escapeXml(source)}</string></value></param>
    <param><value><string>${escapeXml(target)}</string></value></param>
  </params>
</methodCall>`;

  return post("pingback", endpoint, "application/xml", xmlBody, options);
}

function escapeXml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Send webmentions from a post to the pages it links to
 * @param {string} postUrl - URL of the post
 * @param {string[]} targets - URLs the post links to
 * @param {object} options - Options (timeout, userAgent)
 * @returns {Promise<{sent: object[], failed: object[], skipped: object[]}>}
 */
export async function processTargets(postUrl, targets, options = {}) {
  const results = { sent: [], failed: [], skipped: [] };

  for (const target of targets) {
    try {
      const endpoint = await discoverEndpoint(target, {
        ...options,
        source: postUrl,
      });

      if (!endpoint) {
        results.skipped.push({ target, reason: "No webmention endpoint found" });
        continue;
      }

      const { url, type } = endpoint;
      if (type === "own") {
        results.skipped.push({ target, reason: "The link leads to your own website" });
        continue;
      }

      if (isLoopback(url)) {
        results.skipped.push({ target, reason: "Endpoint is a local address" });
        continue;
      }

      const send = type === "webmention" ? sendWebmention : sendPingback;
      const { success, status, reason, error, temporary } = await send(
        postUrl,
        target,
        url,
        options,
      );

      if (success) {
        results.sent.push({ target, endpoint: url, type, status });
      } else if (reason) {
        results.skipped.push({ target, reason });
      } else {
        results.failed.push({ target, endpoint: url, type, error, temporary });
      }
    } catch (error) {
      results.failed.push({ target, error: error.message, temporary: true });
    }
  }

  return results;
}
