import { getRecords } from "./queue.js";

const PAGE_SIZE = 20;

/** Ways to filter the list, and which posts each shows */
const FILTERS = {
  all: () => true,
  failed: (post) => post.failed > 0,
  unreachable: (post) => post.state === "unreachable",
  pending: (post) => post.state === "pending",
  sent: (post) => post.sent > 0,
  skipped: (post) => post.skipped > 0,
  none: (post) => post.state === "none",
  old: (post) => post.state === "old",
};

/** What to say about a post without a result for any link */
const STATES = { unreachable: "unreachable", old: "old", waiting: "pending" };

const getHostname = (url) => {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
};

const describe = (record) => {
  const links = Object.values(record.details ?? {}).flat();
  const hasResult = record.sent > 0 || record.failed > 0 || record.skipped > 0;
  return {
    ...record,
    domains: [...new Set(links.map(({ target }) => getHostname(target)))].filter(Boolean),
    state: hasResult ? undefined : (STATES[record.status] ?? "none"),
  };
};

/**
 * Get the address of a page of the list
 * @param {object} parameters - Parameters; those that change nothing are left out
 * @returns {string} Query
 */
export const getQuery = ({ status, domain, page, ...others }) =>
  `?${new URLSearchParams({
    ...others,
    ...(status && status !== "all" && { status }),
    ...(domain && { domain }),
    ...(page > 1 && { page }),
  })}`;

/**
 * Read the filters from a request
 * @param {object} [values] - Query, or body of a form
 * @returns {{status: string, domain: string}} Filters
 */
export const getFilters = ({ status, domain } = {}) => ({
  status: Object.hasOwn(FILTERS, String(status)) ? status : "all",
  domain: typeof domain === "string" ? domain.trim().toLowerCase() : "",
});

/**
 * Get links to the pages of the list, for Indiekit’s pagination component
 * @param {number} page - Current page
 * @param {number} last - Last page
 * @param {object} filters - Filters in use
 * @returns {object} Links
 */
function getPages(page, last, filters) {
  if (last === 1) return {};

  const link = (number) => ({ href: getQuery({ ...filters, page: number }) });
  const shown = Array.from({ length: last }, (_, index) => index + 1).filter(
    (number) => number === 1 || number === last || Math.abs(number - page) <= 2,
  );

  return {
    ...(page > 1 && { previous: link(page - 1) }),
    ...(page < last && { next: link(page + 1) }),
    items: shown.flatMap((number, index) => [
      ...(index > 0 && number - shown[index - 1] > 1 ? [{ divider: true }] : []),
      { ...link(number), text: number, current: number === page },
    ]),
  };
}

/**
 * Get posts and what happened to their webmentions, latest first
 * @param {object} application - Application, with a database
 * @param {object} [query] - Query of the request: status, domain and page
 * @returns {Promise<object>} One page of posts, and what the list can be filtered by
 */
export async function getResults(application, query = {}) {
  const { status, domain } = getFilters(query);

  // ponytail: reads every record, as the Collection API cannot look inside
  // lists; store the domains in a collection of their own if this gets slow
  const all = (await getRecords(application)).map((record) => describe(record));

  // An address pasted from the browser works too
  const search = getHostname(domain) || domain;
  const found = search
    ? all.filter(({ domains }) => domains.some((each) => each.includes(search)))
    : all;
  const posts = found.filter((post) => FILTERS[status](post));

  const last = Math.max(1, Math.ceil(posts.length / PAGE_SIZE));
  const asked = /^\d+$/.test(query.page) ? Number(query.page) : 1;
  const page = Math.min(Math.max(asked, 1), last);

  return {
    results: posts.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
    pages: getPages(page, last, { status, domain }),
    filters: Object.keys(FILTERS)
      .map((name) => ({
        name,
        count: found.filter((post) => FILTERS[name](post)).length,
        current: name === status,
        href: getQuery({ status: name, domain }),
      }))
      .filter(({ name, count, current }) => count > 0 || current || name === "all"),
    status,
    domain,
    domains: [...new Set(all.flatMap((post) => post.domains))].toSorted(),
  };
}
