import { extractLinks, fetchPage, processTargets } from "./webmention.js";

export const COLLECTION = "webmentionSender";

const HOUR = 60 * 60 * 1000;
/** How long to wait for the page of a new post to appear */
const GIVE_UP_AFTER = 24 * HOUR;
/** How long to wait before trying again a site that was down, and how often */
const RETRY_AFTER = HOUR;
const MAX_TRIES = 4;
/** Posts processed in one run */
const BATCH_SIZE = 10;

/** Record that says existing posts have been looked at */
const STARTED = "started";

/**
 * Posts whose page should be online. Versions before 1.2.0 marked the post
 * itself once sent; leaving those out keeps the query small on their sites.
 */
const PUBLISHED = {
  "properties.post-status": { $ne: "draft" },
  "properties.deleted": { $exists: false },
  "properties.webmention-sent": { $ne: true },
};

/** Statuses that need no more work: the others are `waiting` and `retry` */
const isDone = (record) =>
  ["sent", "unreachable", "old"].includes(record?.status);

const isDue = ({ record }) =>
  record?.status !== "retry" ||
  Date.now() - Date.parse(record.timestamp) >= RETRY_AFTER;

const getCollections = (application) => ({
  posts: application?.collections?.get("posts"),
  records: application?.collections?.get(COLLECTION),
});

const save = (records, record) =>
  records.replaceOne({ url: record.url }, record, { upsert: true });

/**
 * On the first run, record every existing post, so that installing the plug-in
 * does not send webmentions for the whole archive. Marks left on posts by
 * versions before 1.2.0 are taken over; on those sites, a post without a mark
 * is still waiting to be sent.
 * @param {object} posts - Posts collection
 * @param {object} records - This plug-in’s collection
 */
async function recordExistingPosts(posts, records) {
  if (await records.findOne({ url: STARTED })) return;

  const timestamp = new Date().toISOString();
  const existing = (await posts.find({}).toArray()).map(
    ({ properties }) => properties,
  );
  const isUpgrade = existing.some(
    (post) => post["webmention-sent"] || post["webmention-unreachable"],
  );

  for (const post of existing) {
    const record = { url: post.url, timestamp };
    if (post["webmention-sent"]) {
      await save(records, {
        ...record,
        status: "sent",
        ...post["webmention-results"],
      });
    } else if (post["webmention-unreachable"]) {
      await save(records, { ...record, status: "unreachable" });
    } else if (!isUpgrade && post["post-status"] !== "draft") {
      await save(records, { ...record, status: "old" });
    }
  }

  await save(records, { url: STARTED, status: STARTED, timestamp });
}

/**
 * Get posts still to process, least recently tried first, so that pages that
 * never appear do not hold up new posts
 * @param {object} posts - Posts collection
 * @param {object} records - This plug-in’s collection
 * @returns {Promise<{url: string, record?: object}[]>} Posts
 */
async function getQueue(posts, records) {
  // ponytail: reads every published post on each run, as the Collection API
  // has no join; keep a list of unsent posts if a site has tens of thousands
  const published = await posts
    .find(PUBLISHED)
    .sort({ "properties.published": 1 })
    .toArray();
  if (published.length === 0) return [];

  const urls = published.map((post) => post.properties.url);
  const known = await records.find({ url: { $in: urls } }).toArray();
  const byUrl = new Map(known.map((record) => [record.url, record]));

  return urls
    .map((url) => ({ url, record: byUrl.get(url) }))
    .filter(({ record }) => !isDone(record))
    .toSorted((a, b) =>
      (a.record?.timestamp ?? "").localeCompare(b.record?.timestamp ?? ""),
    );
}

/**
 * Get one post, by address. Unlike the queue, this includes old posts and
 * posts whose page did not appear in time.
 * @param {object} posts - Posts collection
 * @param {object} records - This plug-in’s collection
 * @param {string} url - Post URL
 * @returns {Promise<{url: string, record?: object}[]>} The post, unless sent
 */
async function getRequested(posts, records, url) {
  const post = await posts.findOne({ ...PUBLISHED, "properties.url": url });
  const record = await records.findOne({ url });
  if (!post || record?.status === "sent") return [];
  return [{ url, record: isDone(record) ? undefined : record }];
}

/**
 * Send webmentions for a post, and record what happened
 * @param {object} records - This plug-in’s collection
 * @param {{url: string, record?: object}} post - Post
 * @param {string} me - Publication URL
 * @param {object} options - Plug-in options
 * @returns {Promise<object>} Result
 */
async function sendPost(records, { url, record }, me, options) {
  const timestamp = new Date().toISOString();
  const previous = record?.status === "retry" ? record.details : undefined;
  let targets;

  if (previous) {
    targets = previous.failed
      .filter((each) => each.temporary)
      .map((each) => each.target);
  } else {
    // Links come from the page, not from the stored content: a theme renders
    // u-in-reply-to, u-like-of and the like outside of the content. And sites
    // that receive a webmention look for the link on that page.
    const html = await fetchPage(url, options);

    if (!html) {
      const since = record?.since ?? timestamp;
      const abandoned = Date.now() - Date.parse(since) >= GIVE_UP_AFTER;
      const status = abandoned ? "unreachable" : "waiting";
      await save(records, { url, status, since, timestamp });
      console.log(
        `[webmention] ${url} is not online${abandoned ? ", giving up" : " yet"}`,
      );
      return { url, unreachable: true, abandoned, sent: [], failed: [], skipped: [] };
    }

    targets = extractLinks(html, me);
  }

  const results = await processTargets(url, targets, options);
  const details = {
    sent: [...(previous?.sent ?? []), ...results.sent],
    failed: [
      ...(previous?.failed.filter((each) => !each.temporary) ?? []),
      ...results.failed,
    ],
    skipped: [...(previous?.skipped ?? []), ...results.skipped],
  };
  const tries = (record?.tries ?? 0) + 1;
  const isRetry =
    tries < MAX_TRIES && results.failed.some((each) => each.temporary);

  await save(records, {
    url,
    status: isRetry ? "retry" : "sent",
    tries,
    timestamp,
    sent: details.sent.length,
    failed: details.failed.length,
    skipped: details.skipped.length,
    details,
  });

  console.log(
    `[webmention] ${url}: sent=${results.sent.length}, failed=${results.failed.length}, skipped=${results.skipped.length}`,
  );
  return { url, ...results };
}

// The timer and a webhook can arrive together; the second must not send the
// same webmentions again while the first is still working
let isRunning = false;

/**
 * Send webmentions for posts waiting for it
 * @param {object} parameters - Parameters
 * @param {object} parameters.application - Application, with a database
 * @param {string} parameters.me - Publication URL
 * @param {object} parameters.options - Plug-in options
 * @param {string} [parameters.sourceUrl] - Only process this post
 * @returns {Promise<{busy?: boolean, results: object[]}>} Result by post
 */
export async function sendPending({ application, me, options, sourceUrl }) {
  if (isRunning) return { busy: true, results: [] };
  isRunning = true;

  try {
    const { posts, records } = getCollections(application);
    await recordExistingPosts(posts, records);

    const queue = sourceUrl
      ? await getRequested(posts, records, sourceUrl)
      : (await getQueue(posts, records)).filter(isDue).slice(0, BATCH_SIZE);

    const results = [];
    for (const post of queue) {
      results.push(await sendPost(records, post, me, options));
    }
    return { results };
  } finally {
    isRunning = false;
  }
}

/**
 * Send one webmention of a post again, or all of them for a post without
 * recorded links: its page was not online, or it is older than the plug-in
 * @param {object} parameters - Parameters
 * @param {object} parameters.application - Application, with a database
 * @param {string} parameters.me - Publication URL
 * @param {object} parameters.options - Plug-in options
 * @param {string} parameters.url - Post URL
 * @param {string} [parameters.target] - URL the post links to
 * @returns {Promise<string|undefined>} What happened, unless it is not in the list
 */
export async function resend({ application, me, options, url, target }) {
  if (isRunning) return "busy";
  isRunning = true;

  try {
    const { posts, records } = getCollections(application);
    const record =
      (await records.findOne({ url })) ??
      ((await posts.findOne({ ...PUBLISHED, "properties.url": url })) && { url });
    if (!record || url === STARTED) return;

    if (!record.details) {
      if (!(await fetchPage(record.url, options))) return "offline";
      await sendPost(records, { url: record.url }, me, options);
      return "done";
    }

    const lists = Object.entries(record.details);
    if (!lists.some(([, list]) => list.some((each) => each.target === target))) {
      return;
    }

    const results = await processTargets(record.url, [target], options);
    const details = { ...results };
    for (const [name, list] of lists) {
      details[name] = [
        ...list.filter((each) => each.target !== target),
        ...results[name],
      ];
    }

    const isWaiting =
      record.status === "retry" && details.failed.some((each) => each.temporary);
    await save(records, {
      ...record,
      status: isWaiting ? "retry" : "sent",
      timestamp: new Date().toISOString(),
      sent: details.sent.length,
      failed: details.failed.length,
      skipped: details.skipped.length,
      details,
    });

    return Object.keys(results).find((name) => results[name].length > 0);
  } finally {
    isRunning = false;
  }
}

/**
 * Count posts by what happened to them
 * @param {object} application - Application, with a database
 * @returns {Promise<{pending: number, sent: number, unreachable: number}>} Counts
 */
export async function getCounts(application) {
  const { posts, records } = getCollections(application);
  const [started, queue, sent, unreachable] = await Promise.all([
    records.findOne({ url: STARTED }),
    getQueue(posts, records),
    records.countDocuments({ status: "sent" }),
    records.countDocuments({ status: "unreachable" }),
  ]);
  return { pending: started ? queue.length : 0, sent, unreachable };
}

/**
 * Get what happened to each post, latest first, with posts not tried yet on top
 * @param {object} application - Application, with a database
 * @returns {Promise<object[]>} Records
 */
export async function getRecords(application) {
  const { posts, records } = getCollections(application);
  const known = await records.find({}).sort({ timestamp: -1 }).toArray();
  const started = known.some(({ url }) => url === STARTED);
  const queue = started ? await getQueue(posts, records) : [];

  return [
    ...queue
      .filter(({ record }) => !record)
      .map(({ url }) => ({ url, status: "waiting" })),
    ...known.filter(({ url }) => url !== STARTED),
  ];
}

/**
 * Send webmentions regularly
 *
 * Indiekit opens its database after plug-ins are initialised, so the database
 * is looked up when a run starts, not when it is scheduled.
 * @param {object} Indiekit - Indiekit instance
 * @param {object} options - Plug-in options
 * @returns {Function} Stop sending
 */
export function startSending(Indiekit, options) {
  const { application } = Indiekit.config;

  const run = async () => {
    if (!application.collections?.get("posts")) return;
    try {
      await sendPending({ application, me: Indiekit.publication.me, options });
    } catch (error) {
      console.error("[webmention] Error:", error.message);
    }
  };

  const initial = setTimeout(run, 5000);
  const recurring = setInterval(run, options.interval);

  return () => {
    clearTimeout(initial);
    clearInterval(recurring);
  };
}
