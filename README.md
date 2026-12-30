# @rmdes/indiekit-endpoint-webmention-sender

Tells the websites you link to that you mentioned them, by sending [webmentions](https://indieweb.org/Webmention) for your posts.

It needs no scheduled task or script, and works wherever your website is built and hosted, as long as Indiekit can open its pages.

## Installation

```sh
npm install @rmdes/indiekit-endpoint-webmention-sender
```

Add the plug-in to your Indiekit configuration:

```js
export default {
  plugins: ["@rmdes/indiekit-endpoint-webmention-sender"],
};
```

Requires Node.js 22.1 or later and a database, MongoDB or SQLite.

## Usage

Publish a post that links to another website. Every 5 minutes, the plug-in:

1. Looks for new posts.
2. Opens each post on your website. If the page isn't online yet, it tries again at the next run, for up to 24 hours.
3. Finds the links to other websites inside the post's `h-entry`, including those for replies, likes, reposts and bookmarks.
4. Sends a webmention to each website that accepts them, or a pingback to those that only accept that.

If a website is down, the plug-in tries again up to 3 times, an hour apart. The results are on the ‘Webmention Sender’ page in Indiekit.

**Posts you published before installing the plug-in are left alone.** To send webmentions for one of them, find it under ‘Not sent’ on the ‘Webmention Sender’ page, or [ask for it by address](#send-now).

Webmentions are sent once per post. They are not sent again when you edit or delete it.

To send one again, open the post on the ‘Webmention Sender’ page. Every link has a button: ‘Retry’ when it failed or the website did not accept webmentions, ‘Send again’ when it was sent. ‘Send now’ sends for a post that is not sent yet, was unreachable or is older than the plug-in.

To find a post, filter the list by what happened, by the website you linked to, or both.

- **Failed**: the website can receive webmentions, but refused this one or was down. The reason is next to it.
- **Skipped**: there was nothing to send to. Most websites cannot receive webmentions, and many WordPress websites announce pingbacks but block them. Links that lead back to your own website are skipped too.
- **Unreachable**: the page of your post was not online in time.

## Send now

You don't need this for the plug-in to work. It is useful to send webmentions as soon as your website is deployed, and for Indiekit servers that sleep when nobody uses them, because the request wakes them up.

First, create an environment variable for your Indiekit server called `WEBHOOK_SECRET` and give it a secret, hard-to-guess value. This is the variable Indiekit also uses for its syndication webhook.

If a proxy in front of Indiekit only forwards some paths, add `/webmention-sender` to them.

### Netlify

In your site's ‘Build & Deploy’ settings, add an [outgoing webhook](https://docs.netlify.com/site-deploys/notifications/#outgoing-webhooks):

- **Event to listen for:** ‘Deploy succeeded’
- **URL to notify:** `[YOUR_INDIEKIT_URL]/webmention-sender`
- **JWS secret token:** the value of `WEBHOOK_SECRET`

### Docker, Cloudron, GitHub Actions and others

Run this once your website is deployed, for example as the last line of your build script:

```sh
curl -X POST -H "Authorization: Bearer $WEBHOOK_SECRET" https://indiekit.example/webmention-sender
```

If a service can only call an address, use `https://indiekit.example/webmention-sender?token=[WEBHOOK_SECRET]`. Prefer the header where you can, as addresses are often kept in logs.

### One post

Add `source_url` to send webmentions for a single post. This also works for posts older than the plug-in, and for posts whose page took too long to appear:

```sh
curl -X POST -H "Authorization: Bearer $WEBHOOK_SECRET" "https://indiekit.example/webmention-sender?source_url=https://example.com/notes/1"
```

## Options

| Option      | Type     | Description                                                                              |
| :---------- | :------- | :--------------------------------------------------------------------------------------- |
| `interval`  | `number` | Time between runs, in milliseconds. _Optional_, defaults to `300000` (5 minutes).          |
| `timeout`   | `number` | How long to wait for a website to answer, in milliseconds. _Optional_, defaults to `10000`. |
| `userAgent` | `string` | How the plug-in introduces itself to other websites. _Optional_.                         |
| `mountPath` | `string` | Path to the plug-in. _Optional_, defaults to `/webmention-sender`.                       |

## API

| Request                             | Access                                                   | Response                                          |
| :---------------------------------- | :------------------------------------------------------- | :------------------------------------------------ |
| `GET /webmention-sender/api/status` | Public                                                   | Number of `pending`, `sent` and `unreachable` posts |
| `POST /webmention-sender`           | `WEBHOOK_SECRET`, or a token with the `update` scope     | What was sent, failed and skipped for each post   |

One request processes up to 10 posts. Only one run happens at a time: a request made during a run gets an answer saying so, and sends nothing.

## Upgrading from 1.1

- You can remove the script that called `POST /webmention-sender` every few minutes. If you keep it, it still works.
- Results used to be saved in the post itself, and could end up in its file. They now have their own database collection, `webmentionSender`. Results from earlier versions are copied there, and nothing is sent twice.
- If you go back to 1.1, it will send again the posts that 1.2 has processed.

## License

MIT
