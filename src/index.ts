const MAX_BYTES = 25 * 1024 * 1024;
const ID_LENGTH = 8;
const ID_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
const NAME_RE = /^[A-Za-z0-9]{4,32}\.(png|jpg|gif|webp)$/;
const BODY_CAP = MAX_BYTES + 64 * 1024;
const IMAGE_CACHE = "public, max-age=300";

type ImageType = { ext: string; mime: string };

export function detectImageType(bytes: Uint8Array): ImageType | null {
	const starts = (sig: number[], offset = 0) => sig.every((b, i) => bytes[offset + i] === b);
	if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { ext: "png", mime: "image/png" };
	if (starts([0xff, 0xd8, 0xff])) return { ext: "jpg", mime: "image/jpeg" };
	if (starts([0x47, 0x49, 0x46, 0x38])) return { ext: "gif", mime: "image/gif" };
	if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return { ext: "webp", mime: "image/webp" };
	return null;
}

function randomId(): string {
	// Rejection sampling avoids modulo bias.
	const limit = 256 - (256 % ID_ALPHABET.length);
	let out = "";
	while (out.length < ID_LENGTH) {
		for (const b of crypto.getRandomValues(new Uint8Array(ID_LENGTH * 2))) {
			if (b < limit && out.length < ID_LENGTH) out += ID_ALPHABET[b % ID_ALPHABET.length];
		}
	}
	return out;
}

async function keyMatches(given: string | null, expected: string | undefined): Promise<boolean> {
	if (!given || !expected) return false;
	const enc = new TextEncoder();
	const [a, b] = await Promise.all([
		crypto.subtle.digest("SHA-256", enc.encode(given)),
		crypto.subtle.digest("SHA-256", enc.encode(expected)),
	]);
	return crypto.subtle.timingSafeEqual(a, b);
}

const text = (body: string, status = 200) =>
	new Response(body + "\n", { status, headers: { "content-type": "text/plain; charset=utf-8" } });
const err = (msg: string, status: number) => text(`ERR: ${msg}`, status);

export function requestKey(request: Request, url: URL): string | null {
	const auth = request.headers.get("authorization");
	if (auth?.startsWith("Bearer ")) return auth.slice(7);
	return request.headers.get("x-upload-key") ?? url.searchParams.get("key");
}

async function readCapped(body: ReadableStream<Uint8Array>, cap: number): Promise<Uint8Array | null> {
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > cap) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		out.set(c, offset);
		offset += c.byteLength;
	}
	return out;
}

async function unusedName(env: Env, ext: string): Promise<string> {
	for (;;) {
		const name = `${randomId()}.${ext}`;
		const [kept, tmp] = await Promise.all([env.BUCKET.head(`keep/${name}`), env.BUCKET.head(`tmp/${name}`)]);
		if (!kept && !tmp) return name;
	}
}

async function handleUpload(request: Request, env: Env, url: URL): Promise<Response> {
	const tooLarge = () => err("File too large (max 25 MB)", 413);
	if (Number(request.headers.get("content-length")) > BODY_CAP) return tooLarge();
	const body = request.body ? await readCapped(request.body, BODY_CAP) : new Uint8Array();
	if (body === null) return tooLarge();

	let form: FormData;
	try {
		form = await new Response(body, { headers: { "content-type": request.headers.get("content-type") ?? "" } }).formData();
	} catch {
		return err("Expected multipart/form-data with a 'file' field", 400);
	}
	const file = form.get("file");
	if (!(file instanceof File)) return err("Missing 'file' field", 400);
	if (file.size === 0) return err("Empty file", 400);
	if (file.size > MAX_BYTES) return err("File too large (max 25 MB)", 413);

	const bytes = new Uint8Array(await file.arrayBuffer());
	const type = detectImageType(bytes);
	if (!type) return err("Unsupported file type (png, jpg, gif, webp only)", 415);

	const name = await unusedName(env, type.ext);
	await env.BUCKET.put(`tmp/${name}`, bytes, {
		httpMetadata: { contentType: type.mime },
		customMetadata: { originalName: file.name.slice(0, 200), uploadedAt: new Date().toISOString() },
	});
	return text(`SUCCESS: ${url.origin}/img/${name}`);
}

export function wantsViewer(request: Request, url: URL): boolean {
	if (url.searchParams.has("raw")) return false;
	const dest = request.headers.get("sec-fetch-dest");
	if (dest) return dest === "document";
	return (request.headers.get("accept") ?? "").includes("text/html");
}

export function uploadedAt(obj: R2Object): Date {
	const stored = new Date(obj.customMetadata?.uploadedAt ?? NaN);
	return Number.isNaN(stored.getTime()) ? obj.uploaded : stored;
}

export function preconditionStatus(headers: Headers, obj: R2Object): 304 | 412 {
	const ifMatch = headers.get("if-match");
	if (ifMatch !== null) {
		const tags = ifMatch.split(",").map((t) => t.trim());
		if (!tags.includes("*") && !tags.includes(obj.httpEtag)) return 412;
	} else {
		const since = Date.parse(headers.get("if-unmodified-since") ?? "");
		if (Math.floor(obj.uploaded.getTime() / 1000) * 1000 > since) return 412;
	}
	return 304;
}

export function formatDate(date: Date, timeZone: string | undefined): string {
	const opts: Intl.DateTimeFormatOptions = { year: "numeric", month: "long", day: "numeric" };
	try {
		return date.toLocaleDateString("en-US", { ...opts, timeZone });
	} catch {
		return date.toLocaleDateString("en-US", { ...opts, timeZone: "UTC" });
	}
}

/** `name` is pre-validated against NAME_RE (alphanumerics + extension), so it is HTML-safe. */
function viewerPage(name: string, uploaded: Date, dateLabel: string, origin: string): string {
	const raw = `/img/${name}?raw`;
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${name}</title>
<meta name="robots" content="noindex">
<meta property="og:type" content="website">
<meta property="og:title" content="${name}">
<meta property="og:image" content="${origin}${raw}">
<meta name="twitter:card" content="summary_large_image">
<style>
:root { color-scheme: dark; --bg: #121212; --fg: #e8e6e3; --dim: #8a8784; --line: #262626; }
* { box-sizing: border-box; margin: 0; }
html, body { height: 100%; }
body { display: grid; grid-template-rows: 1fr auto; background: var(--bg); color: var(--fg);
	font: 14px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
main { display: grid; place-items: center; padding: 24px; min-height: 0; }
.frame { max-width: 100%; max-height: calc(100vh - 110px); line-height: 0; border-radius: 6px; overflow: hidden;
	box-shadow: 0 0 0 1px var(--line), 0 12px 40px rgb(0 0 0 / .45);
	background: repeating-conic-gradient(#1c1c1c 0 25%, #232323 0 50%) 0 0 / 16px 16px; }
.frame img { display: block; max-width: 100%; max-height: calc(100vh - 110px); width: auto; height: auto; }
footer { display: flex; align-items: center; gap: 20px; padding: 14px 24px; border-top: 1px solid var(--line);
	font: 12px/1 ui-monospace, "SF Mono", Menlo, monospace; color: var(--dim); }
footer .name { color: var(--fg); }
footer .spacer { flex: 1; }
footer a { color: var(--dim); text-decoration: none; }
footer a:hover { color: var(--fg); }
@media (max-width: 520px) { footer { flex-wrap: wrap; gap: 10px 16px; } footer .spacer { flex-basis: 100%; height: 0; } }
</style>
</head>
<body>
<main><a class="frame" href="${raw}"><img src="${raw}" alt="${name}"></a></main>
<footer>
	<span class="name">${name}</span>
	<time datetime="${uploaded.toISOString()}">Uploaded ${dateLabel}</time>
	<span class="spacer"></span>
	<a href="${raw}">Original</a>
	<a href="${raw}" download="${name}">Download</a>
</footer>
</body>
</html>`;
}

async function handleViewer(request: Request, env: Env, url: URL, name: string): Promise<Response> {
	for (const key of [`keep/${name}`, `tmp/${name}`]) {
		const obj = await env.BUCKET.head(key);
		if (!obj) continue;
		const tz = (request.cf?.timezone as string | undefined) ?? "UTC";
		const uploaded = uploadedAt(obj);
		const html = viewerPage(name, uploaded, formatDate(uploaded, tz), url.origin);
		return new Response(request.method === "HEAD" ? null : html, {
			headers: {
				"content-type": "text/html; charset=utf-8",
				"cache-control": "private, max-age=300",
				vary: "Accept, Sec-Fetch-Dest",
				"x-content-type-options": "nosniff",
				"referrer-policy": "no-referrer",
				"content-security-policy":
					"default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
			},
		});
	}
	return text("Not found", 404);
}

async function handleGet(request: Request, env: Env, url: URL, name: string): Promise<Response> {
	if (wantsViewer(request, url)) return handleViewer(request, env, url, name);
	for (const key of [`keep/${name}`, `tmp/${name}`]) {
		const obj = await env.BUCKET.get(key, { onlyIf: request.headers });
		if (obj === null) continue;
		const headers = new Headers();
		obj.writeHttpMetadata(headers);
		headers.set("etag", obj.httpEtag);
		headers.set("cache-control", IMAGE_CACHE);
		headers.set("vary", "Accept, Sec-Fetch-Dest");
		headers.set("x-content-type-options", "nosniff");
		headers.set("content-security-policy", "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'");
		if (!("body" in obj)) return new Response(null, { status: preconditionStatus(request.headers, obj), headers });
		return new Response(request.method === "HEAD" ? null : obj.body, { headers });
	}
	return text("Not found", 404);
}

async function handleKeep(env: Env, name: string): Promise<Response> {
	if (await env.BUCKET.head(`keep/${name}`)) {
		await env.BUCKET.delete(`tmp/${name}`);
		return text("OK: already kept");
	}
	const obj = await env.BUCKET.get(`tmp/${name}`);
	if (!obj) return err("Not found", 404);
	// Buffer: R2 put() needs a known length; images are capped at 25 MB.
	await env.BUCKET.put(`keep/${name}`, await obj.arrayBuffer(), {
		httpMetadata: obj.httpMetadata,
		customMetadata: obj.customMetadata,
	});
	await env.BUCKET.delete(`tmp/${name}`);
	return text("OK: kept");
}

async function handleDelete(env: Env, name: string): Promise<Response> {
	const keys = [`keep/${name}`, `tmp/${name}`];
	const found = await Promise.all(keys.map((k) => env.BUCKET.head(k)));
	if (!found.some(Boolean)) return err("Not found", 404);
	await env.BUCKET.delete(keys);
	return text("OK: deleted");
}

export default {
	async fetch(request, env): Promise<Response> {
		const url = new URL(request.url);
		const { pathname } = url;
		const method = request.method;
		const authed = () => keyMatches(requestKey(request, url), env.UPLOAD_KEY);

		if (pathname === "/upload") {
			if (method !== "POST") return err("Method not allowed", 405);
			if (!(await authed())) return err("Unauthorized", 401);
			return handleUpload(request, env, url);
		}

		const m = pathname.match(/^\/img\/([^/]+?)(\/keep)?$/);
		if (m && NAME_RE.test(m[1])) {
			const [, name, keep] = m;
			if (keep) {
				if (method !== "POST") return err("Method not allowed", 405);
				if (!(await authed())) return err("Unauthorized", 401);
				return handleKeep(env, name);
			}
			if (method === "GET" || method === "HEAD") return handleGet(request, env, url, name);
			if (method === "DELETE") {
				if (!(await authed())) return err("Unauthorized", 401);
				return handleDelete(env, name);
			}
			return err("Method not allowed", 405);
		}

		return text("Not found", 404);
	},
} satisfies ExportedHandler<Env>;
