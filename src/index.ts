/**
 * Image upload endpoint for screenshot and photo apps.
 *
 *   POST   /upload?key=SECRET      multipart field "file" -> "SUCCESS: <url>" | "ERR: <reason>"
 *   GET    /img/<id>.<ext>         serve image (public)
 *   POST   /img/<id>.<ext>/keep?key=SECRET   pin: exempt from 30-day expiry
 *   DELETE /img/<id>.<ext>?key=SECRET        delete
 *
 * Storage layout in R2:
 *   tmp/<id>.<ext>   default; removed by an R2 lifecycle rule after 30 days
 *   keep/<id>.<ext>  pinned; never expires
 */

const MAX_BYTES = 25 * 1024 * 1024;
const ID_LENGTH = 8;
const ID_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
const NAME_RE = /^[A-Za-z0-9]{4,32}\.(png|jpg|gif|webp)$/;

type ImageType = { ext: string; mime: string };

/** Identify the image by its magic bytes; the client-supplied MIME type is ignored. */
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

async function handleUpload(request: Request, env: Env, url: URL): Promise<Response> {
	const len = Number(request.headers.get("content-length") ?? 0);
	if (len > MAX_BYTES + 64 * 1024) return err("File too large (max 25 MB)", 413);

	let form: FormData;
	try {
		form = await request.formData();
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

	const name = `${randomId()}.${type.ext}`;
	await env.BUCKET.put(`tmp/${name}`, bytes, {
		httpMetadata: { contentType: type.mime },
		customMetadata: { originalName: file.name.slice(0, 200) },
	});
	return text(`SUCCESS: ${url.origin}/img/${name}`);
}

async function findObject(env: Env, name: string): Promise<string | null> {
	for (const key of [`keep/${name}`, `tmp/${name}`]) {
		if (await env.BUCKET.head(key)) return key;
	}
	return null;
}

async function handleGet(request: Request, env: Env, name: string): Promise<Response> {
	for (const key of [`keep/${name}`, `tmp/${name}`]) {
		const obj = await env.BUCKET.get(key, { onlyIf: request.headers });
		if (obj === null) continue;
		const headers = new Headers();
		obj.writeHttpMetadata(headers);
		headers.set("etag", obj.httpEtag);
		headers.set("cache-control", "public, max-age=86400");
		headers.set("x-content-type-options", "nosniff");
		headers.set("content-security-policy", "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'");
		if (!("body" in obj)) return new Response(null, { status: 304, headers });
		return new Response(request.method === "HEAD" ? null : obj.body, { headers });
	}
	return text("Not found", 404);
}

async function handleKeep(env: Env, name: string): Promise<Response> {
	if (await env.BUCKET.head(`keep/${name}`)) return text(`OK: already kept`);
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
	const key = await findObject(env, name);
	if (!key) return err("Not found", 404);
	await env.BUCKET.delete(key);
	return text("OK: deleted");
}

export default {
	async fetch(request, env): Promise<Response> {
		const url = new URL(request.url);
		const { pathname } = url;
		const method = request.method;
		const authed = () => keyMatches(url.searchParams.get("key"), env.UPLOAD_KEY);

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
			if (method === "GET" || method === "HEAD") return handleGet(request, env, name);
			if (method === "DELETE") {
				if (!(await authed())) return err("Unauthorized", 401);
				return handleDelete(env, name);
			}
			return err("Method not allowed", 405);
		}

		return text("Not found", 404);
	},
} satisfies ExportedHandler<Env>;
