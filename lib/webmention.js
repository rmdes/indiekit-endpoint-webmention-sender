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
 * @param {object} options - Options (timeout, userAgent)
 * @returns {Promise<{url: string, type: string}|null>} Endpoint info or null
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
function isLoopback(url) {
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
 * Post to an endpoint
 * @param {string} endpoint - Endpoint URL
 * @param {string} contentType - Content type of body
 * @param {string} body - Body
 * @param {object} options - Options (timeout, userAgent)
 * @returns {Promise<{success: boolean, status: number, error?: string, temporary?: boolean}>}
 */
async function post(endpoint, contentType, body, options) {
  try {
    const response = await request(endpoint, options, {
      method: "POST",
      headers: { "Content-Type": contentType },
      body,
    });
    const { ok, status } = response;
    if (ok) return { success: true, status };

    const error = await response.text().catch(() => "");
    return {
      success: false,
      status,
      error: `HTTP ${status} ${error}`.trim().slice(0, 300),
      temporary: isTemporary(status),
    };
  } catch (error) {
    return { success: false, status: 0, error: error.message, temporary: true };
  }
}

/**
 * Send a webmention
 * @param {string} source - Source URL (your post)
 * @param {string} target - Target URL (the page you're mentioning)
 * @param {string} endpoint - Webmention endpoint URL
 * @param {object} options - Options (timeout, userAgent)
 * @returns {Promise<{success: boolean, status: number, error?: string}>}
 */
export const sendWebmention = (source, target, endpoint, options = {}) =>
  post(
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
 * @returns {Promise<{success: boolean, status: number, error?: string}>}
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

  return post(endpoint, "application/xml", xmlBody, options);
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
      const endpoint = await discoverEndpoint(target, options);

      if (!endpoint) {
        results.skipped.push({ target, reason: "No webmention endpoint found" });
        continue;
      }

      const { url, type } = endpoint;
      if (isLoopback(url)) {
        results.skipped.push({ target, reason: "Endpoint is a local address" });
        continue;
      }

      const send = type === "webmention" ? sendWebmention : sendPingback;
      const { success, status, error, temporary } = await send(
        postUrl,
        target,
        url,
        options,
      );

      if (success) {
        results.sent.push({ target, endpoint: url, type, status });
      } else {
        results.failed.push({ target, endpoint: url, type, error, temporary });
      }
    } catch (error) {
      results.failed.push({ target, error: error.message, temporary: true });
    }
  }

  return results;
}
