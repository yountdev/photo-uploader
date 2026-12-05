# photo-uploader

Upload and storage endpoint for screenshot and photo apps, running on a Cloudflare Worker with images in R2.
Images are served from the Worker at `/img/<id>.<ext>`.

## API

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `POST` | `/upload` | yes | Multipart field `file`. Replies `SUCCESS: <url>` or `ERR: <reason>` |
| `GET` | `/img/<id>.<ext>` | no | In a browser tab: viewer page with upload date. Embedded, unfurled or curl: the image |
| `GET` | `/img/<id>.<ext>?raw` | no | Always the image |
| `POST` | `/img/<id>.<ext>/keep` | yes | Pin it so it never expires |
| `DELETE` | `/img/<id>.<ext>` | yes | Delete it |

Auth: send the key as `Authorization: Bearer KEY` or `X-Upload-Key: KEY`. For apps that can only set a URL, `?key=KEY` also works; query strings are redacted from Workers logs.

Only PNG, JPEG, GIF and WebP are accepted, detected from file bytes (the client's MIME type is ignored). Max 25 MB.

## Retention

New uploads are stored under `tmp/` in the `photo-uploads` bucket. An R2 lifecycle rule deletes `tmp/` objects after 30 days.
`keep` moves an object to `keep/`, which has no rule. Served images may be cached by browsers and proxies for 5 minutes, so a deleted image can stay visible that long to someone who already loaded it.

## Setup

```sh
npm install
npx wrangler login
npx wrangler r2 bucket create photo-uploads
npx wrangler r2 bucket lifecycle add photo-uploads expire-tmp-30d tmp/ --expire-days 30
openssl rand -base64 32 | tr -d '/+=' | npx wrangler secret put UPLOAD_KEY
npm run deploy
```

To deploy with your own Worker or bucket names, a custom domain or other settings without committing them, copy `wrangler.jsonc` to `wrangler.local.jsonc` (gitignored) and edit it. `npm run deploy` uses it when it exists.

## Connecting an app

Point any screenshot or photo app that supports a custom upload URL at:

```
https://<your-worker-host>/upload?key=KEY
```

The app must send the image as multipart field `file`. The reply body is `SUCCESS: <url>` or `ERR: <reason>`.

## Development

```sh
cp .dev.vars.example .dev.vars
npm run dev        # local server
npm test           # vitest inside workerd
npm run typecheck
npm run types      # regenerate worker-configuration.d.ts after changing wrangler.jsonc
```
