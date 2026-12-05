import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const BASE = "https://img.example.com";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

const call = (path: string, init?: RequestInit) => exports.default.fetch(`${BASE}${path}`, init);

function upload(bytes: Uint8Array, key = "test-key", type = "image/png") {
	const form = new FormData();
	form.append("file", new File([bytes], "shot.png", { type }));
	return call(`/upload?key=${key}`, { method: "POST", body: form });
}

async function uploadedName(): Promise<string> {
	const body = (await (await upload(PNG)).text()).trim();
	return body.split("/img/")[1];
}

describe("upload", () => {
	it("stores a PNG and returns a SUCCESS url", async () => {
		const res = await upload(PNG);
		const body = (await res.text()).trim();
		expect(res.status).toBe(200);
		expect(body).toMatch(/^SUCCESS: https:\/\/img\.example\.com\/img\/[A-Za-z0-9]{8}\.png$/);
		const name = body.split("/img/")[1];
		expect(await env.BUCKET.head(`tmp/${name}`)).not.toBeNull();
	});

	it("rejects a wrong key", async () => {
		const res = await upload(PNG, "nope");
		expect(res.status).toBe(401);
		expect(await res.text()).toMatch(/^ERR: /);
	});

	it("rejects non-images even when labelled image/png", async () => {
		const res = await upload(new TextEncoder().encode("<html><script>alert(1)</script>"));
		expect(res.status).toBe(415);
		expect(await res.text()).toMatch(/^ERR: Unsupported/);
	});

	it("rejects a request without a file field", async () => {
		const res = await call("/upload?key=test-key", { method: "POST", body: new FormData() });
		expect(res.status).toBe(400);
	});

	it("rejects a request with no body", async () => {
		const res = await call("/upload?key=test-key", { method: "POST" });
		expect(res.status).toBe(400);
	});

	it("accepts the key in an Authorization or X-Upload-Key header", async () => {
		for (const headers of [{ authorization: "Bearer test-key" }, { "x-upload-key": "test-key" }] as Record<string, string>[]) {
			const form = new FormData();
			form.append("file", new File([PNG], "shot.png"));
			const res = await call("/upload", { method: "POST", body: form, headers });
			expect(res.status).toBe(200);
		}
	});

	it("caps bodies sent without a Content-Length", async () => {
		const chunk = new Uint8Array(1024 * 1024);
		let sent = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (sent++ < 27) controller.enqueue(chunk);
				else controller.close();
			},
		});
		const res = await call("/upload?key=test-key", {
			method: "POST",
			body,
			headers: { "content-type": "multipart/form-data; boundary=x" },
		});
		expect(res.status).toBe(413);
	});

	it("stores the upload time in metadata", async () => {
		const name = await uploadedName();
		const obj = await env.BUCKET.head(`tmp/${name}`);
		expect(Date.parse(obj!.customMetadata!.uploadedAt)).not.toBeNaN();
	});
});

describe("serve", () => {
	it("serves an uploaded image with the right content type", async () => {
		const name = await uploadedName();
		const res = await call(`/img/${name}`);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("image/png");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
	});

	it("caches images briefly", async () => {
		const name = await uploadedName();
		expect((await call(`/img/${name}`)).headers.get("cache-control")).toBe("public, max-age=300");
	});

	it("answers a matching If-None-Match with 304 and a stale If-Match with 412", async () => {
		const name = await uploadedName();
		const etag = (await call(`/img/${name}`)).headers.get("etag")!;
		expect((await call(`/img/${name}`, { headers: { "if-none-match": etag } })).status).toBe(304);
		expect((await call(`/img/${name}`, { headers: { "if-match": '"stale"' } })).status).toBe(412);
	});

	it("404s unknown images and malformed paths", async () => {
		expect((await call("/img/AAAAAAAA.png")).status).toBe(404);
		expect((await call("/img/../tmp/x.png")).status).toBe(404);
		expect((await call("/")).status).toBe(404);
	});
});

describe("viewer", () => {
	const nav = { headers: { "sec-fetch-dest": "document", accept: "text/html,*/*" } };

	it("serves an HTML viewer to a browser tab, with the upload date", async () => {
		const name = await uploadedName();
		const res = await call(`/img/${name}`, nav);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toMatch(/^text\/html/);
		const html = await res.text();
		expect(html).toContain(`<img src="/img/${name}?raw"`);
		expect(html).toMatch(/Uploaded [A-Z][a-z]+ \d{1,2}, \d{4}/);
	});

	it("serves the image to <img> embeds and to ?raw", async () => {
		const name = await uploadedName();
		const embed = await call(`/img/${name}`, { headers: { "sec-fetch-dest": "image", accept: "image/*" } });
		expect(embed.headers.get("content-type")).toBe("image/png");
		const raw = await call(`/img/${name}?raw`, nav);
		expect(raw.headers.get("content-type")).toBe("image/png");
	});

	it("shows the stored upload date, not the object's write time", async () => {
		await env.BUCKET.put("keep/Dated123.png", PNG, {
			httpMetadata: { contentType: "image/png" },
			customMetadata: { uploadedAt: "2020-01-15T12:00:00Z" },
		});
		const html = await (await call("/img/Dated123.png", nav)).text();
		expect(html).toContain("Uploaded January 15, 2020");
	});

	it("404s the viewer for unknown images", async () => {
		expect((await call("/img/AAAAAAAA.png", nav)).status).toBe(404);
	});
});

describe("keep & delete", () => {
	it("moves an image from tmp/ to keep/ and still serves it", async () => {
		const name = await uploadedName();
		const res = await call(`/img/${name}/keep?key=test-key`, { method: "POST" });
		expect(res.status).toBe(200);
		expect(await env.BUCKET.head(`tmp/${name}`)).toBeNull();
		expect(await env.BUCKET.head(`keep/${name}`)).not.toBeNull();
		expect((await call(`/img/${name}`)).status).toBe(200);
		expect((await env.BUCKET.head(`keep/${name}`))!.customMetadata!.uploadedAt).toBeTruthy();
	});

	it("removes a leftover tmp/ copy when the image is already kept", async () => {
		await env.BUCKET.put("keep/Twice123.png", PNG);
		await env.BUCKET.put("tmp/Twice123.png", PNG);
		const res = await call("/img/Twice123.png/keep?key=test-key", { method: "POST" });
		expect(res.status).toBe(200);
		expect(await env.BUCKET.head("tmp/Twice123.png")).toBeNull();
	});

	it("delete removes both copies", async () => {
		await env.BUCKET.put("keep/Both1234.png", PNG);
		await env.BUCKET.put("tmp/Both1234.png", PNG);
		expect((await call("/img/Both1234.png?key=test-key", { method: "DELETE" })).status).toBe(200);
		expect(await env.BUCKET.head("keep/Both1234.png")).toBeNull();
		expect(await env.BUCKET.head("tmp/Both1234.png")).toBeNull();
		expect((await call("/img/Both1234.png?key=test-key", { method: "DELETE" })).status).toBe(404);
	});

	it("requires the key to keep or delete", async () => {
		const name = await uploadedName();
		expect((await call(`/img/${name}/keep`, { method: "POST" })).status).toBe(401);
		expect((await call(`/img/${name}`, { method: "DELETE" })).status).toBe(401);
	});

	it("deletes an image", async () => {
		const name = await uploadedName();
		const res = await call(`/img/${name}?key=test-key`, { method: "DELETE" });
		expect(res.status).toBe(200);
		expect((await call(`/img/${name}`)).status).toBe(404);
	});
});
