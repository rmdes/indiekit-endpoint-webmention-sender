# CLAUDE.md

Guidance for working on `@rmdes/indiekit-endpoint-webmention-sender`. The README describes what it does for users.

## Files

- `index.js`: options, routes, the `webmentionSender` collection, starts and stops the timer
- `lib/queue.js`: which posts to process and when, what is recorded, the timer (`startSending`)
- `lib/webmention.js`: the protocol. Links in a page, endpoint discovery, sending. Knows nothing about the database
- `lib/token.js`: who may call `POST /`
- `lib/controllers/webmention-sender.js`: dashboard, status, `POST /`

Run the tests with `npm test`. `tests/support/database.js` is Indiekit's Collection API in memory, and throws on anything outside it; `tests/support/web.js` replaces `fetch`.

## Records

One document per post in `webmentionSender`, by `url`:

| `status`      | Meaning                                                                | Next                              |
| :------------ | :--------------------------------------------------------------------- | :-------------------------------- |
| `waiting`     | Page not online, first tried at `since`                                | Each run, `unreachable` after 24 h |
| `retry`       | A site was down: `details.failed` with `temporary: true`               | Only those links, after an hour   |
| `sent`        | Done. Counts in `sent`, `failed`, `skipped`; links in `details`         | None                              |
| `unreachable` | Page never appeared                                                    | Only when asked for by address    |
| `old`         | Published before the plug-in was installed                             | Only when asked for by address    |

A post without a document is new. A document with the url `started` says the first run took place.

## Rules

- **Never write to the `posts` collection.** Properties saved there end up in the user's files. Versions before 1.2.0 did this (`webmention-sent`, `webmention-results`, `webmention-unreachable`); the first run copies those marks, and `PUBLISHED` still leaves marked posts out.
- **Never send for the archive.** The first run records existing posts as `old`, unless marks from an earlier version show that an unmarked post is really pending.
- **Take links from the page, not from the stored content.** `u-in-reply-to` and the like are rendered outside of the content, so replies would yield no links.
- **Use time, not attempts, to give up on a page.** The timer, webhooks and old polling scripts all start runs, so attempts say nothing about how long a build had.
- **Look up the database when a run starts.** Indiekit opens it after `init()`.
- Only use the [Collection API](https://getindiekit.com/api/add-collection), so that the plug-in works on MongoDB and SQLite. Dates are ISO strings, and no value may be `undefined`.
- Endpoints on a loopback address are skipped: the page we link to chooses the endpoint.

## Not done

Sending again when a post is edited or deleted, as the Webmention specification recommends. That needs a way to know that the rebuilt page is online rather than the previous one.
