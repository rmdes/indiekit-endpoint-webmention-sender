/**
 * Replace `fetch` with a small web: a function, or a response, by address
 * @param {Record<string, Function|object>} pages - What each address answers
 * @returns {{sent: object[], fetched: string[]}} What was requested
 */
export const web = (pages) => {
  const log = { sent: [], fetched: [] };

  globalThis.fetch = async (url, { method = "GET", body, signal } = {}) => {
    const page = pages[url];
    if (method === "POST") {
      log.sent.push({ endpoint: url, ...Object.fromEntries(new URLSearchParams(body)) });
    } else {
      log.fetched.push(url);
    }
    if (page === undefined) throw new TypeError("fetch failed");
    if (page === "never") {
      return new Promise((_, reject) => {
        // Keeps the process alive, as an open connection does
        const open = setInterval(() => {}, 1000);
        signal?.addEventListener("abort", () => {
          clearInterval(open);
          reject(signal.reason);
        });
      });
    }
    const { status = 200, html = "", headers = {}, redirected = url } =
      typeof page === "function" ? page() : page;
    const response = new Response(status === 204 ? null : html, {
      status,
      headers: { "content-type": "text/html", ...headers },
    });
    Object.defineProperty(response, "url", { value: redirected });
    return response;
  };

  return log;
};

export const entry = (...links) => ({
  html: `<article class="h-entry">${links.map((link) => `<a href="${link}">x</a>`).join("")}</article>`,
});
