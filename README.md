# photo-uploader

Upload and storage endpoint for screenshot and photo apps, running on a Cloudflare Worker with images in R2.
Images are served at `https://img.example.com/img/<id>.<ext>`. The `workers.dev` address is disabled.

## API

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `POST` | `/upload?key=KEY` | yes | Multipart field `file`. Replies `SUCCESS: <url>` or `ERR: <reason>` |
| `GET` | `/img/<id>.<ext>` | no | In a browser tab: viewer page with upload date. Embedded, unfurled or curl: the image |
| `GET` | `/img/<id>.<ext>?raw` | no | Always the image |
| `POST` | `/img/<id>.<ext>/keep?key=KEY` | yes | Pin it so it never expires |
| `DELETE` | `/img/<id>.<ext>?key=KEY` | yes | Delete it |

Only PNG, JPEG, GIF and WebP are accepted, detected from file bytes (the client's MIME type is ignored). Max 25 MB.

## Retention

New uploads are stored under `tmp/` in the `photo-uploads` bucket. An R2 lifecycle rule deletes `tmp/` objects after 30 days.
`keep` moves an object to `keep/`, which has no rule. Served images are cached at the edge for 1 day, so a deleted image can stay visible for up to a day.

## Setup

```sh
npm install
npx wrangler login
npx wrangler r2 bucket create photo-uploads
npx wrangler r2 bucket lifecycle add photo-uploads expire-tmp-30d tmp/ --expire-days 30
openssl rand -base64 32 | tr -d '/+=' | npx wrangler secret put UPLOAD_KEY
npm run deploy
```

To deploy with your own domain, Worker or bucket names without committing them, copy `wrangler.jsonc` to `wrangler.local.jsonc` (gitignored) and edit it. `npm run deploy` uses it when it exists.

## Connecting an app

Point any screenshot or photo app that supports a custom upload URL at:

```
https://img.example.com/upload?key=KEY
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
