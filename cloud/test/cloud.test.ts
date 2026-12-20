import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { previewTags } from "../src/index.ts";
import { purgeParts, sweepOrphans, DAY } from "../src/versions.ts";
import m1 from "../migrations/0001_init.sql?raw";
import m2 from "../migrations/0002_meta.sql?raw";
import m3 from "../migrations/0003_content_key.sql?raw";
import m4 from "../migrations/0004_folders.sql?raw";
import m5 from "../migrations/0005_part_thumbnails.sql?raw";
import m6 from "../migrations/0006_branding.sql?raw";
import m7 from "../migrations/0007_version_session.sql?raw";
import m8 from "../migrations/0008_workos.sql?raw";
import m9 from "../migrations/0009_accounts.sql?raw";

const ORIGIN = "https://cloud.portable.parts";
const STAGING = "https://cloud-staging.portable.parts";
const APP = "https://portable.parts";
const call = (path: string, init: RequestInit & { cookie?: string; origin?: string | null } = {}) => {
	const headers = new Headers(init.headers);
	if (init.cookie) headers.set("Cookie", init.cookie);
	const origin = init.origin === undefined ? ORIGIN : init.origin;
	if (origin) headers.set("Origin", origin);
	return exports.default.fetch(new Request(ORIGIN + path, { redirect: "manual", ...init, headers }));
};
const post = (path: string, data: unknown, cookie = "", origin?: string | null) =>
	call(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data), cookie, origin });
const cookieOf = (r: Response) => (r.headers.get("Set-Cookie") ?? "").split(";")[0];
const sessionOf = (r: Response) => (r.headers.getSetCookie().find((c) => c.startsWith("pp_session=")) ?? "").split(";")[0];

/**
 * A stand-in for WorkOS's code exchange: codes handed out by the test, each good once, and only with
 * the right client ID and API key. Anything else still goes to the real fetch.
 */
const workosCodes = new Map<string, { id: string; email: string; first_name: string | null; last_name: string | null }>();
const workosCalls: Record<string, unknown>[] = [];
function fakeWorkos() {
	const real = globalThis.fetch;
	if (vi.isMockFunction(real)) return;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		if (url !== "https://api.workos.com/user_management/authenticate") return real(input, init);
		const b = JSON.parse(String(init?.body)) as Record<string, string>;
		workosCalls.push(b);
		const user = workosCodes.get(b.code);
		workosCodes.delete(b.code);
		const ok = user && b.client_id === env.WORKOS_CLIENT_ID && b.client_secret === env.WORKOS_API_KEY && b.grant_type === "authorization_code";
		return ok ? Response.json({ user: { object: "user", email_verified: true, ...user }, access_token: "x", refresh_token: "y" }) : Response.json({ error: "invalid_grant" }, { status: 400 });
	});
}

/** Starts a sign-in, as the sign-in page's form does (Create account sends signup=1). */
const startSignIn = (ip: string, signUp = false) =>
	call("/api/auth/start", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "CF-Connecting-IP": ip }, body: signUp ? "signup=1" : "" });

/** The whole round trip through (fake) WorkOS; returns the callback's response. */
async function signIn(name: string, workosId = `user_${name}`): Promise<Response> {
	fakeWorkos();
	const start = await startSignIn(name);
	const location = start.headers.get("Location") ?? "";
	if (!location.startsWith("https://api.workos.com/")) return start;
	const state = new URL(location).searchParams.get("state") ?? "";
	const code = `code_${name}_${crypto.randomUUID()}`;
	workosCodes.set(code, { id: workosId, email: `${name}@Example.com`, first_name: name, last_name: null });
	return call(`/api/auth/callback?code=${code}&state=${state}`, { cookie: cookieOf(start), origin: null, headers: { "CF-Connecting-IP": name, "User-Agent": "Mozilla/5.0 test" } });
}
const signup = async (name: string) => sessionOf(await signIn(name));

/** A minimal valid package header (format 1, Brotli) plus payload bytes. */
const fakePackage = (size: number, flags = 0x01) => {
	const b = new Uint8Array(size);
	b[0] = 1;
	b[1] = flags;
	return b;
};
const upload = (cookie: string, bytes: Uint8Array, headers: Record<string, string> = {}, origin: string = ORIGIN) =>
	call("/api/parts", { method: "POST", body: bytes, cookie, origin, headers: { "Content-Type": "application/octet-stream", "X-Title": encodeURIComponent("Flange <rev B>"), ...headers } });

const migrate = async (sql: string) => {
	const statements = sql.replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean);
	await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
};

/** A session token from before accounts (migration 0009), to check it still signs in afterwards. */
const LEGACY_TOKEN = "ab".repeat(32);

beforeAll(async () => {
	for (const sql of [m1, m2, m3, m4, m5, m6, m7, m8]) await migrate(sql);
	// Someone who signed up before accounts existed: a project, a part with two versions and a thumbnail, a session.
	const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(LEGACY_TOKEN)))].map((x) => x.toString(16).padStart(2, "0")).join("");
	await env.DB.batch([
		env.DB.prepare("INSERT INTO users (id, workos_id, email, name, plan, brand_json, created_at) VALUES ('Legacy0000000000000000', 'user_legacy', 'legacy@example.com', 'Lee Gacy', 'pro', '{\"title\":\"Lee Shop\"}', 1)"),
		env.DB.prepare("INSERT INTO folders (id, owner_id, title, visibility, brand_json) VALUES ('LegacyFolder0000000000', 'Legacy0000000000000000', 'Old project', 'private', NULL)"),
		env.DB.prepare("INSERT INTO parts (id, owner_id, title, visibility, current_version, bytes, created_at, updated_at, folder_id, content_key) VALUES ('LegacyPart000000000000', 'Legacy0000000000000000', 'Old part', 'public', 2, 300, 1, 2, 'LegacyFolder0000000000', 'ff')"),
		env.DB.prepare("INSERT INTO versions (part_id, n, r2_key, bytes, sha256, pinned, created_at) VALUES ('LegacyPart000000000000', 1, 'parts/LegacyPart000000000000/v1.ppart', 200, 'aa', 1, 1), ('LegacyPart000000000000', 2, 'parts/LegacyPart000000000000/v2.ppart', 300, 'bb', 0, 2)"),
		env.DB.prepare("INSERT INTO part_thumbnails (part_id, jpeg) VALUES ('LegacyPart000000000000', x'ffd8')"),
		env.DB.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, 'Legacy0000000000000000', ?, ?)").bind(hash, Date.now(), Date.now() + 80 * 86_400_000),
	]);
	await migrate(m9);
});

/** The account a test login signed up with (its own Free account). */
const accountOf = async (name: string) =>
	(await env.DB.prepare("SELECT m.account_id FROM account_members m JOIN users u ON u.id = m.login_id WHERE u.workos_id = ? ORDER BY m.joined_at LIMIT 1").bind(`user_${name}`).first<{ account_id: string }>())!.account_id;
const setPlan = async (name: string, plan: string) => env.DB.prepare("UPDATE accounts SET plan = ? WHERE id = ?").bind(plan, await accountOf(name)).run();

describe("accounts migration (0009)", () => {
	it("gives every existing user an account with the same ID, keeping parts, versions, projects, branding, plan and sessions", async () => {
		const cookie = `pp_session=${LEGACY_TOKEN}`;
		const me = await (await call("/api/me", { cookie })).json<Record<string, unknown>>();
		expect(me).toMatchObject({
			username: "Lee Gacy",
			account: { id: "Legacy0000000000000000", name: "Lee Gacy", plan: "pro", role: "admin", seats: 1 },
			plan: "pro", used: 500, brand: { title: "Lee Shop" },
			accounts: [{ id: "Legacy0000000000000000", name: "Lee Gacy" }], invites: [],
		});
		const list = await (await call("/api/parts", { cookie })).json<{ parts: Record<string, unknown>[]; folders: { id: string }[] }>();
		expect(list.parts).toMatchObject([{ id: "LegacyPart000000000000", title: "Old part", folderId: "LegacyFolder0000000000", hasThumbnail: true, mine: true }]);
		expect(list.folders).toMatchObject([{ id: "LegacyFolder0000000000", title: "Old project" }]);
		expect(await (await call("/api/parts/LegacyPart000000000000/versions", { cookie })).json()).toMatchObject({ current: 2, versions: [{ n: 2 }, { n: 1, kept: true }] });
		expect(await env.DB.prepare("SELECT uploaded_by FROM parts WHERE id = 'LegacyPart000000000000'").first()).toEqual({ uploaded_by: "Legacy0000000000000000" });
		// The link opens for anyone, as before.
		expect(await (await call("/api/parts/LegacyPart000000000000")).json()).toMatchObject({ title: "Old part", mine: false });
		// Foreign keys came through the rebuild: deleting a part still deletes its versions and thumbnail.
		const fks = await env.DB.prepare("SELECT \"table\", \"on_delete\" FROM pragma_foreign_key_list('versions')").all();
		expect(fks.results).toEqual([{ table: "parts", on_delete: "CASCADE" }]);
		const partFks = (await env.DB.prepare("SELECT \"table\" FROM pragma_foreign_key_list('parts')").all<{ table: string }>()).results.map((r) => r.table).sort();
		expect(partFks).toEqual(["accounts", "folders", "users"]);
	});
});

describe("project folders", () => {
	const patch = (path: string, data: unknown, cookie: string) =>
		call(path, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data), cookie });

	it("keeps project folders owner-only; each part's own privacy decides, and Make all sets every part", async () => {
		const owner = await signup("folderowner");
		const other = await signup("folderother");
		const created = await post("/api/folders", { title: "  Gearbox  " }, owner);
		expect(created.status).toBe(201);
		const folder = await created.json<{ id: string; title: string }>();
		expect(folder).toMatchObject({ title: "Gearbox" });
		expect(folder).not.toHaveProperty("visibility");
		const folderPath = `/api/folders/${folder.id}`;
		const part = await (await upload(owner, fakePackage(500), { "X-Visibility": "public" })).json<{ id: string }>();
		const partPath = `/api/parts/${part.id}`;
		expect((await patch(folderPath, { title: "Mine" }, other)).status).toBe(404);
		expect((await patch(folderPath, { allParts: "private" }, other)).status).toBe(404);
		expect((await upload(other, fakePackage(500), { "X-Folder-Id": folder.id })).status).toBe(404);
		const otherPart = await (await upload(other, fakePackage(500))).json<{ id: string }>();
		expect((await patch(`/api/parts/${otherPart.id}`, { folderId: folder.id }, other)).status).toBe(404);

		// A public part stays public inside a project: the project has no privacy of its own.
		const moved = await patch(partPath, { title: "Drive gear", folderId: folder.id }, owner);
		expect(await moved.json()).toMatchObject({ title: "Drive gear", visibility: "public", folderId: folder.id });
		expect((await call(partPath + "/package")).status).toBe(200);
		const visible = await call(partPath, { cookie: other });
		expect(visible.status).toBe(200);
		expect(await visible.json()).not.toHaveProperty("folderId");
		expect(await (await call("/api/parts", { cookie: owner })).json()).toMatchObject({ folders: [folder] });
		expect(await (await call("/api/parts", { cookie: other })).json()).toMatchObject({ folders: [] });

		// Make all private / Make all public change every part in the project, and only those.
		const nested = await (await upload(owner, fakePackage(600), { "X-Folder-Id": folder.id, "X-Visibility": "public" })).json<{ id: string }>();
		const loose = await (await upload(owner, fakePackage(700), { "X-Visibility": "public" })).json<{ id: string }>();
		expect((await patch(folderPath, { allParts: "sideways" }, owner)).status).toBe(400);
		expect((await patch(folderPath, { allParts: "private" }, owner)).status).toBe(200);
		expect((await call(partPath + "/package")).status).toBe(404);
		expect((await call(`/api/parts/${nested.id}/package`)).status).toBe(404);
		expect((await call(`/api/parts/${loose.id}/package`)).status).toBe(200);
		await patch(folderPath, { allParts: "public" }, owner);
		expect((await call(`/api/parts/${nested.id}/package`)).status).toBe(200);
		await patch(`/api/parts/${nested.id}`, { visibility: "private" }, owner);
		expect((await call(`/api/parts/${nested.id}/package`)).status).toBe(404);

		// Deleting the project unfiles its parts; each keeps its own privacy.
		expect((await call(folderPath, { method: "DELETE", cookie: other })).status).toBe(404);
		expect((await call(folderPath, { method: "DELETE", cookie: owner })).status).toBe(200);
		expect(await (await call("/api/parts", { cookie: owner })).json()).toMatchObject({ folders: [] });
		expect(await (await call(partPath, { cookie: owner })).json()).toMatchObject({ folderId: null, visibility: "public" });
		expect(await (await call(`/api/parts/${nested.id}`, { cookie: owner })).json()).toMatchObject({ folderId: null, visibility: "private" });
	});

	it("uses project branding when set and otherwise returns the account defaults", async () => {
		const owner = await signup("brandowner");
		const other = await signup("brandother");
		const account = { title: "Machine Shop", theme: { id: "blueprint" } };
		const branding = "/api/branding";
		expect((await call(branding)).status).toBe(401);
		expect(await (await patch(branding, { brand: account }, owner)).json()).toEqual({ brand: account });
		expect(await (await call("/api/me", { cookie: owner })).json()).toMatchObject({ brand: account });
		const { id } = await (await post("/api/folders", { title: "Press" }, owner)).json<{ id: string }>();
		const folder = `/api/folders/${id}`;
		const scoped = `${branding}?folder=${id}`;
		expect(await (await call(scoped, { cookie: owner })).json()).toEqual({ brand: account });
		expect((await call(scoped, { cookie: other })).status).toBe(404);
		const project = { title: "Press Line", icon: "data:image/svg+xml;base64,AAAA", theme: { id: "shop" } };
		const sanitized = { title: project.title, theme: project.theme };
		expect(await (await patch(folder, { brand: project }, owner)).json()).toMatchObject({ brand: sanitized });
		expect(await (await call(scoped, { cookie: owner })).json()).toEqual({ brand: sanitized });
		expect(await (await call("/api/parts", { cookie: owner })).json()).toMatchObject({ folders: [{ id, brand: sanitized }] });
		await patch(folder, { title: "Press A" }, owner);
		expect(await (await call(scoped, { cookie: owner })).json()).toEqual({ brand: sanitized });
		await patch(folder, { brand: null }, owner);
		expect(await (await call(scoped, { cookie: owner })).json()).toEqual({ brand: account });
	});
});

it("stores small upload thumbnails for the owner and skips them for encrypted parts", async () => {
	const owner = await signup("previewowner");
	const other = await signup("previewother");
	const jpeg = Uint8Array.from(atob("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAAIAAgBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAABf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8ADf/Z"), (c) => c.charCodeAt(0));
	const submit = (image: Uint8Array<ArrayBuffer>, flags = 1) => {
		const form = new FormData();
		form.set("package", new Blob([fakePackage(500, flags)]), "part.ppart");
		form.set("thumbnail", new Blob([image], { type: "image/jpeg" }), "thumb.jpg");
		return call("/api/parts", { method: "POST", body: form, cookie: owner, headers: { "X-Visibility": "public" } });
	};
	const tooWide = jpeg.slice();
	const frame = tooWide.findIndex((byte, i) => byte === 0xff && tooWide[i + 1] === 0xc0);
	new DataView(tooWide.buffer).setUint16(frame + 7, 513);
	expect((await submit(tooWide)).status).toBe(400);
	const uploaded = await submit(jpeg);
	expect(uploaded.status).toBe(201);
	const { id } = await uploaded.json<{ id: string }>();
	expect(await (await call("/api/parts", { cookie: owner })).json()).toMatchObject({ parts: [{ id, hasThumbnail: true }] });
	const path = `/api/parts/${id}/thumbnail`;
	const img = await call(path, { cookie: owner });
	expect(img.headers.get("Content-Type")).toBe("image/jpeg");
	expect(new Uint8Array(await img.arrayBuffer())).toEqual(jpeg);
	// Public part: anyone may fetch the thumbnail (messaging apps need it for link previews).
	expect((await call(path)).status).toBe(200);
	expect((await call(path, { cookie: other })).status).toBe(200);
	expect((await call(path)).headers.get("Cache-Control")).toContain("public");
	// Private part: only the owner.
	await call(`/api/parts/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: '{"visibility":"private"}', cookie: owner });
	expect((await call(path)).status).toBe(404);
	expect((await call(path, { cookie: other })).status).toBe(404);
	expect((await call(path, { cookie: owner })).headers.get("Cache-Control")).toContain("private");
	const encrypted = await submit(jpeg, 0x11);
	expect(encrypted.status).toBe(201);
	const locked = await encrypted.json<{ id: string }>();
	expect((await call(`/api/parts/${locked.id}/thumbnail`, { cookie: owner })).status).toBe(404);
});

describe("sign-in", () => {
	it("goes to WorkOS AuthKit with a one-time state, creates an account on first sign-in, and emails the owner", async () => {
		const me = await call("/api/me");
		expect(me.status).toBe(401);
		expect(me.headers.get("X-Robots-Tag")).toContain("noindex");
		const mail = vi.spyOn(env.ALERTS, "send").mockResolvedValue(undefined as never);

		// The start page sends the browser to AuthKit with our callback and a random state in an HttpOnly cookie.
		const start = await startSignIn("198.51.100.1", true);
		expect(start.status).toBe(303);
		const to = new URL(start.headers.get("Location")!);
		expect(to.origin + to.pathname).toBe("https://api.workos.com/user_management/authorize");
		expect(Object.fromEntries(to.searchParams)).toMatchObject({ response_type: "code", client_id: env.WORKOS_CLIENT_ID, provider: "authkit", redirect_uri: `${ORIGIN}/api/auth/callback`, screen_hint: "sign-up" });
		expect(to.searchParams.get("state")).toMatch(/^[0-9a-f]{64}$/);
		expect(start.headers.get("Set-Cookie")).toMatch(/^pp_auth_state=[0-9a-f]{64}; Path=\/api\/auth; HttpOnly; Secure; SameSite=Lax/);
		expect(to.toString()).not.toContain(env.WORKOS_API_KEY);
		expect(new URL((await startSignIn("198.51.100.1")).headers.get("Location")!).searchParams.get("screen_hint")).toBe("sign-in");

		// Back from WorkOS: a new account, a 90-day session, on to My parts, and one email to the owner.
		const back = await signIn("ana");
		expect(back.status).toBe(303);
		expect(back.headers.get("Location")).toBe("/");
		const cookie = sessionOf(back);
		expect(cookie).toMatch(/^pp_session=[0-9a-f]{64}$/);
		expect(back.headers.getSetCookie().join("\n")).toContain("pp_auth_state=; Path=/api/auth");
		// The browser's user agent goes to WorkOS with the code (a rename once sent it empty and every sign-in failed).
		expect(workosCalls.at(-1)).toMatchObject({ grant_type: "authorization_code", client_secret: env.WORKOS_API_KEY, ip_address: "ana", user_agent: "Mozilla/5.0 test" });
		const info = (await (await call("/api/me", { cookie })).json()) as { username: string; email: string; plan: string; limit: number };
		expect(info).toMatchObject({ username: "ana", email: "ana@example.com", plan: "free", limit: 1_000_000_000 });
		const row = await env.DB.prepare("SELECT workos_id, email FROM users WHERE workos_id = 'user_ana'").first();
		expect(row).toEqual({ workos_id: "user_ana", email: "ana@example.com" });
		expect(mail).toHaveBeenCalledTimes(1);
		const sent = mail.mock.calls[0][0] as unknown as { from: string; to: string };
		expect(sent.from).toBe("alerts@portable.parts");

		await post("/api/auth/logout", {}, cookie);
		expect((await call("/api/me", { cookie })).status).toBe(401);

		// Signing in again reuses the account and sends no email.
		const again = await signIn("ana");
		expect(sessionOf(again)).toMatch(/^pp_session=/);
		expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE workos_id = 'user_ana'").first<{ n: number }>())!.n).toBe(1);
		expect(mail).toHaveBeenCalledTimes(1);

		// A failed email never blocks a sign-up.
		mail.mockRejectedValueOnce(new Error("mail down"));
		expect(sessionOf(await signIn("bea"))).toMatch(/^pp_session=/);
	});

	it("refuses a callback with a missing, mismatched, reused or expired state, or a code WorkOS rejects", async () => {
		fakeWorkos();
		const begin = async () => {
			const start = await startSignIn("198.51.100.2");
			return { cookie: cookieOf(start), state: new URL(start.headers.get("Location")!).searchParams.get("state")! };
		};
		const back = (state: string, cookie: string, code = "code_x") => call(`/api/auth/callback?code=${code}&state=${state}`, { cookie, origin: null, headers: { "CF-Connecting-IP": "198.51.100.2" } });
		const where = (r: Response) => r.headers.get("Location");

		const a = await begin();
		expect(where(await back(a.state, ""))).toBe("/login?error=expired"); // no cookie: someone else's link
		const b = await begin();
		expect(where(await back(b.state, a.cookie))).toBe("/login?error=expired"); // another browser's state

		const c = await begin();
		workosCodes.set("code_once", { id: "user_once", email: "once@example.com", first_name: null, last_name: null });
		expect(where(await back(c.state, c.cookie, "code_once"))).toBe("/");
		expect(where(await back(c.state, c.cookie, "code_once"))).toBe("/login?error=expired"); // used once

		const d = await begin();
		expect(where(await back(d.state, d.cookie, "code_unknown"))).toBe("/login?error=signin"); // WorkOS says no

		const e = await begin();
		await env.DB.prepare("UPDATE auth_states SET expires_at = 1").run();
		expect(where(await back(e.state, e.cookie))).toBe("/login?error=expired");
	});

	it("renews a session in use and ends an expired one", async () => {
		const cookie = await signup("renewer");
		const token = cookie.split("=")[1];
		const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)))].map((x) => x.toString(16).padStart(2, "0")).join("");
		const expiry = async () => (await env.DB.prepare("SELECT expires_at FROM sessions WHERE token_hash = ?").bind(hash).first<{ expires_at: number }>())!.expires_at;
		expect(await expiry()).toBeGreaterThan(Date.now() + 89 * DAY);
		await env.DB.prepare("UPDATE sessions SET expires_at = ? WHERE token_hash = ?").bind(Date.now() + 5 * DAY, hash).run();
		expect((await call("/api/me", { cookie })).status).toBe(200);
		expect(await expiry()).toBeGreaterThan(Date.now() + 89 * DAY);
		await env.DB.prepare("UPDATE sessions SET expires_at = ? WHERE token_hash = ?").bind(Date.now() - 1, hash).run();
		expect((await call("/api/me", { cookie })).status).toBe(401);
	});

	it("refuses changes from other sites and answers CORS only for our own", async () => {
		const start = (origin: string | null) => call("/api/auth/start", { method: "POST", origin, headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "" });
		expect((await start("https://evil.example")).status).toBe(403);
		expect((await start(null)).status).toBe(403);
		expect((await start(STAGING)).status).toBe(403);
		const fromApp = await call("/api/me", { origin: APP });
		expect(fromApp.headers.get("Access-Control-Allow-Origin")).toBe(APP);
		expect(fromApp.headers.get("Access-Control-Allow-Credentials")).toBe("true");
		const fromElsewhere = await call("/api/me", { origin: "https://evil.example" });
		expect(fromElsewhere.headers.get("Access-Control-Allow-Origin")).toBeNull();
		expect((await call("/api/me", { origin: STAGING })).headers.get("Access-Control-Allow-Origin")).toBeNull();
	});

	it("slows down repeated sign-in starts from one IP", async () => {
		const places: (string | null)[] = [];
		for (let i = 0; i < 12; i++) places.push((await startSignIn("203.0.113.9")).headers.get("Location"));
		expect(places.slice(0, 10).every((l) => l?.startsWith("https://api.workos.com/"))).toBe(true);
		expect(places.at(-1)).toBe("/login?error=busy");
	});

});

describe("parts", () => {
	it("uploads package bytes, lists them, finds them by content, serves them to the right people", async () => {
		const owner = await signup("owner1");
		const other = await signup("other1");
		const key = "a".repeat(64);
		const res = await upload(owner, fakePackage(48_312), { "X-Visibility": "private", "X-Content-Key": key }, APP);
		expect(res.status).toBe(201);
		expect(res.headers.get("Access-Control-Allow-Origin")).toBe(APP);
		const { id, link } = (await res.json()) as { id: string; link: string };
		expect(id).toMatch(/^[0-9A-Za-z]{22}$/);
		// Tagged with the part's last change, so messaging apps refresh their preview after a change.
		expect(link).toMatch(new RegExp(`^${ORIGIN}/p/${id}\\?v=[0-9a-z]+$`));

		const list = (await (await call("/api/parts", { cookie: owner })).json()) as { parts: { id: string; title: string; visibility: string; expiresAt: number }[]; used: number };
		expect(list.parts).toHaveLength(1);
		expect(list.parts[0]).toMatchObject({ id, title: "Flange <rev B>", visibility: "private" });
		expect(list.parts[0].expiresAt - Date.now()).toBeGreaterThan(89 * 86_400_000);
		expect(list.used).toBe(48_312);
		expect(((await (await call("/api/parts", { cookie: other })).json()) as { parts: unknown[] }).parts).toHaveLength(0);

		expect(((await (await call(`/api/parts/lookup?key=${key}`, { cookie: owner })).json()) as { id: string }).id).toBe(id);
		expect((await call(`/api/parts/lookup?key=${key}`, { cookie: other })).status).toBe(404);

		// The stored object is the package bytes, served as data with no-transform (no analytics on parts).
		const stored = await env.FILES.get(`parts/${id}/v1.ppart`);
		expect(stored!.httpMetadata!.contentType).toBe("application/octet-stream");
		const pkg = await call(`/api/parts/${id}/package`, { cookie: owner });
		expect(pkg.status).toBe(200);
		expect(pkg.headers.get("Content-Type")).toBe("application/octet-stream");
		expect(pkg.headers.get("Cache-Control")).toContain("no-transform");
		expect(new Uint8Array(await pkg.arrayBuffer()).length).toBe(48_312);

		// Private: only the owner.
		expect((await call(`/api/parts/${id}/package`, { cookie: other })).status).toBe(404);
		expect((await call(`/api/parts/${id}/package`)).status).toBe(404);
		expect((await call(`/api/parts/${id}`, { cookie: other, method: "PATCH", headers: { "Content-Type": "application/json" }, body: '{"visibility":"public"}' })).status).toBe(404);

		// Public: anyone.
		const pub = await call(`/api/parts/${id}`, { cookie: owner, method: "PATCH", headers: { "Content-Type": "application/json" }, body: '{"visibility":"public"}' });
		expect(((await pub.json()) as { visibility: string }).visibility).toBe("public");
		expect((await call(`/api/parts/${id}/package`)).status).toBe(200);
		expect(((await (await call(`/api/parts/${id}`)).json()) as { mine: boolean; title: string })).toMatchObject({ mine: false, title: "Flange <rev B>" });

		// Deleted: gone at once.
		expect((await call(`/api/parts/${id}`, { cookie: owner, method: "DELETE" })).status).toBe(200);
		expect((await call(`/api/parts/${id}/package`)).status).toBe(404);
	});

	it("refuses things that aren't packages, oversized parts, and uploads past the storage limit", async () => {
		const c = await signup("limits1");
		expect((await upload(c, new TextEncoder().encode("<html><script>alert(1)</script></html>"))).status).toBe(400);
		expect((await upload(c, fakePackage(1000, 0x07))).status).toBe(400);
		expect((await upload(c, fakePackage(50_000_001))).status).toBe(413);
		expect((await call("/api/parts", { method: "POST", body: fakePackage(100) })).status).toBe(401);
		// Pretend 999.99 MB is already stored: the next upload would pass the free 1 GB.
		await env.DB.prepare("INSERT INTO parts (id, owner_id, title, bytes, created_at, updated_at) VALUES ('Fill000000000000000000', ?, 'fill', 999990000, 0, 0)").bind(await accountOf("limits1")).run();
		await env.DB.prepare("INSERT INTO versions (part_id, n, r2_key, bytes, sha256, created_at) VALUES ('Fill000000000000000000', 1, 'none', 999990000, '', 0)").run();
		const over = await upload(c, fakePackage(20_000));
		expect(over.status).toBe(413);
		expect(((await over.json()) as { error: string }).error).toContain("1 GB");
	});

	it("hides expired free files", async () => {
		const c = await signup("expiry1");
		const { id } = (await (await upload(c, fakePackage(500), { "X-Visibility": "public" })).json()) as { id: string };
		await env.DB.prepare("UPDATE parts SET expires_at = ? WHERE id = ?").bind(Date.now() - 1000, id).run();
		expect((await call(`/api/parts/${id}/package`)).status).toBe(404);
	});
});

describe("share-link previews", () => {
	const viewer = '<!doctype html><html><head><title>3D Model Author View</title></head><body><div id="app"></div></body></html>';
	afterEach(() => vi.restoreAllMocks());
	const open = async (id: string) => {
		// The viewer page comes from Pages (the origin); here a stand-in page.
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(viewer, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store, no-transform" } }));
		const r = await exports.default.fetch(new Request(`${ORIGIN}/p/${id}`));
		return { r, html: await r.text() };
	};

	it("shows a public part's name and thumbnail, and nothing about private ones", async () => {
		const owner = await signup("shareowner");
		const jpeg = Uint8Array.from(atob("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAAIAAgBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAABf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8ADf/Z"), (c) => c.charCodeAt(0));
		const form = new FormData();
		form.set("package", new Blob([fakePackage(500)]), "part.ppart");
		form.set("thumbnail", new Blob([jpeg], { type: "image/jpeg" }), "thumb.jpg");
		const { id } = await (await call("/api/parts", { method: "POST", body: form, cookie: owner, headers: { "X-Visibility": "public", "X-Title": encodeURIComponent('Gear "B" <rev 2>') } })).json<{ id: string }>();

		const pub = await open(id);
		expect(pub.r.status).toBe(200);
		expect(pub.r.headers.get("Cache-Control")).toContain("no-transform");
		expect(pub.html).toContain('<meta property="og:title" content="Gear &quot;B&quot; &lt;rev 2&gt;">');
		expect(pub.html).toContain(`<meta property="og:image" content="${ORIGIN}/api/parts/${id}/thumbnail">`);
		expect(pub.html).toContain('<meta name="twitter:card" content="summary">');
		expect(pub.html).toContain(`<title>Gear "B" &lt;rev 2&gt; · Portable Parts</title>`);
		expect(pub.html).toContain('<div id="app"></div>');

		await call(`/api/parts/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: '{"visibility":"private"}', cookie: owner });
		const priv = await open(id);
		expect(priv.html).toContain('<meta property="og:title" content="Portable Parts">');
		expect(priv.html).not.toContain("Gear");
		expect(priv.html).not.toContain("og:image");
		const missing = await open("ZZZZZZZZZZZZZZZZZZZZZZ");
		expect(missing.html).toContain('<meta property="og:title" content="Portable Parts">');
	});

	it("leaves out the image when a public part has no thumbnail", () => {
		const t = previewTags(new URL(`${ORIGIN}/p/AbCdEfGhIjKlMnOpQrStUv`), { id: "AbCdEfGhIjKlMnOpQrStUv", title: "Bracket", thumbnail: false });
		expect(t.tags).toContain('content="Bracket"');
		expect(t.tags).not.toContain("og:image");
		expect(t.pageTitle).toBe("Bracket · Portable Parts");
	});
});

it("treats stored branding that doesn't parse as no branding", async () => {
	const c = await signup("brokenbrand");
	await env.DB.prepare("UPDATE accounts SET brand_json = '{not json' WHERE id = ?").bind(await accountOf("brokenbrand")).run();
	const me = await call("/api/me", { cookie: c });
	expect(me.status).toBe(200);
	expect((await me.json<{ brand: unknown }>()).brand).toBeNull();
	expect((await call("/api/parts", { cookie: c })).status).toBe(200);
});

it("gives a part in a branded project that project's branding and name, and previews it as Project - Part", async () => {
	vi.restoreAllMocks();
	const owner = await signup("projbrand");
	const brand = { title: "Acme Machining", theme: { id: "light" } };
	const folder = await (await post("/api/folders", { title: "Gearbox", brand }, owner)).json<{ id: string }>();
	const { id } = await (await upload(owner, fakePackage(600), { "X-Visibility": "public", "X-Title": "Housing" })).json<{ id: string }>();
	await call(`/api/parts/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ folderId: folder.id }), cookie: owner });
	const info = await (await call(`/api/parts/${id}`)).json<{ brand: unknown; folderTitle: string }>();
	expect(info).toMatchObject({ brand, folderTitle: "Gearbox" });

	vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("<html><head><title>x</title></head><body></body></html>", { headers: { "Content-Type": "text/html" } }));
	const html = await (await exports.default.fetch(new Request(`${ORIGIN}/p/${id}`))).text();
	expect(html).toContain('<meta property="og:title" content="Gearbox - Housing">');
	vi.restoreAllMocks();

	// Outside a project, or in a project without its own branding: no override, just the part's name.
	await call(`/api/parts/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ folderId: null }), cookie: owner });
	const loose = await (await call(`/api/parts/${id}`)).json<Record<string, unknown>>();
	expect(loose.brand).toBeUndefined();
	expect(loose.folderTitle).toBeUndefined();
});

it("previews a tagged share link like the plain one", async () => {
	vi.restoreAllMocks();
	const owner = await signup("taglink");
	const { id, link } = await (await upload(owner, fakePackage(600), { "X-Visibility": "public", "X-Title": "Bracket" })).json<{ id: string; link: string }>();
	vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("<html><head><title>x</title></head><body></body></html>", { headers: { "Content-Type": "text/html" } }));
	const html = await (await exports.default.fetch(new Request(link))).text();
	expect(link).toContain(`/p/${id}?v=`);
	expect(html).toContain('<meta property="og:title" content="Bracket">');
	vi.restoreAllMocks();
});

describe("saved versions and cleanup", () => {
	const put = (id: string, cookie: string, bytes: Uint8Array) =>
		call(`/api/parts/${id}`, { method: "PUT", body: bytes, cookie, headers: { "Content-Type": "application/octet-stream" } });
	const versions = async (id: string, cookie: string) =>
		(await (await call(`/api/parts/${id}/versions`, { cookie })).json()) as { current: number; keeps: number; versions: { n: number; current: boolean; kept: boolean }[] };
	const objects = async (id: string) => (await env.FILES.list({ prefix: `parts/${id}/` })).objects.map((o) => o.key).sort();

	it("saves edits under the same link; the free plan keeps only the current version", async () => {
		const owner = await signup("saver1");
		const other = await signup("saver2");
		const { id } = await (await upload(owner, fakePackage(500), { "X-Visibility": "public" })).json<{ id: string }>();
		expect((await put(id, other, fakePackage(600))).status).toBe(404);
		expect((await put(id, "", fakePackage(600))).status).toBe(401);
		const saved = await put(id, owner, fakePackage(700));
		expect(saved.status).toBe(200);
		expect(await saved.json()).toMatchObject({ id, version: 2 });
		// The same link opens the new version; the old file is gone.
		expect((await (await call(`/api/parts/${id}/package`)).arrayBuffer()).byteLength).toBe(700);
		expect(await objects(id)).toEqual([`parts/${id}/v2.ppart`]);
		expect(await versions(id, owner)).toMatchObject({ current: 2, keeps: 1, versions: [{ n: 2, current: true }] });
		expect((await call(`/api/parts/${id}/versions`, { cookie: other })).status).toBe(404);
		expect((await call(`/api/parts/${id}/versions/2/keep`, { method: "POST", cookie: owner, headers: { "Content-Type": "application/json" }, body: '{"keep":true}' })).status).toBe(403);
	});

	it("Pro keeps the last 10, plus versions kept permanently, and can restore one", async () => {
		// 13 saves in a row would trip the upload rate limit, which isn't under test here.
		vi.spyOn(env.UPLOAD_LIMIT, "limit").mockResolvedValue({ success: true });
		const owner = await signup("saverpro");
		await setPlan("saverpro", "pro");
		const { id } = await (await upload(owner, fakePackage(100))).json<{ id: string }>();
		const keep = (n: number, on: boolean) => call(`/api/parts/${id}/versions/${n}/keep`, { method: "POST", cookie: owner, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ keep: on }) });
		expect((await keep(1, true)).status).toBe(200);
		for (let i = 2; i <= 13; i++) expect((await put(id, owner, fakePackage(100 + i))).status).toBe(200);
		const list = await versions(id, owner);
		// Version 1 (kept permanently) plus the newest 10: 4..13.
		expect(list.versions.map((v) => v.n)).toEqual([13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 1]);
		expect(list.versions.find((v) => v.n === 1)?.kept).toBe(true);
		expect((await objects(id)).length).toBe(11);
		// Restore version 1: same link, its bytes again.
		const restored = await call(`/api/parts/${id}/versions/1/restore`, { method: "POST", cookie: owner });
		expect(restored.status).toBe(200);
		expect((await (await call(`/api/parts/${id}/package`, { cookie: owner })).arrayBuffer()).byteLength).toBe(100);
		expect((await versions(id, owner)).current).toBe(1);
		expect((await call(`/api/parts/${id}/versions/2/restore`, { method: "POST", cookie: owner })).status).toBe(404);
		// Storage counts every kept version.
		const me = (await (await call("/api/me", { cookie: owner })).json()) as { used: number };
		expect(me.used).toBe(100 + [4, 5, 6, 7, 8, 9, 10, 11, 12, 13].reduce((a, i) => a + 100 + i, 0));
		vi.restoreAllMocks();
	});

	it("autosaves from one editing session update that session's version; a new session starts a new one", async () => {
		const owner = await signup("autosaver");
		await setPlan("autosaver", "pro");
		const { id } = await (await upload(owner, fakePackage(100))).json<{ id: string }>();
		const save = (bytes: Uint8Array, session: string) =>
			call(`/api/parts/${id}`, { method: "PUT", body: bytes, cookie: owner, headers: { "Content-Type": "application/octet-stream", "X-Save-Session": session } });
		expect(await (await save(fakePackage(200), "session-aaaa")).json()).toMatchObject({ version: 2 });
		expect(await (await save(fakePackage(300), "session-aaaa")).json()).toMatchObject({ version: 2 });
		expect(await (await save(fakePackage(400), "session-aaaa")).json()).toMatchObject({ version: 2 });
		expect((await (await call(`/api/parts/${id}/package`, { cookie: owner })).arrayBuffer()).byteLength).toBe(400);
		expect((await versions(id, owner)).versions.map((v) => v.n)).toEqual([2, 1]);
		expect(await objects(id)).toEqual([`parts/${id}/v1.ppart`, `parts/${id}/v2.ppart`]);
		// Storage counts the version's latest size only.
		expect(((await (await call("/api/me", { cookie: owner })).json()) as { used: number }).used).toBe(500);
		// A new session (the part opened again to edit) starts a new version.
		expect(await (await save(fakePackage(500), "session-bbbb")).json()).toMatchObject({ version: 3 });
		// A version kept permanently is never changed in place.
		await call(`/api/parts/${id}/versions/3/keep`, { method: "POST", cookie: owner, headers: { "Content-Type": "application/json" }, body: '{"keep":true}' });
		expect(await (await save(fakePackage(600), "session-bbbb")).json()).toMatchObject({ version: 4 });
	});

	it("the daily cleanup removes expired parts and parts deleted over 30 days ago", async () => {
		const owner = await signup("purger");
		const make = async () => (await (await upload(owner, fakePackage(300))).json<{ id: string }>()).id;
		const [expired, oldDeleted, newDeleted, live] = [await make(), await make(), await make(), await make()];
		const now = Date.now();
		await env.DB.prepare("UPDATE parts SET expires_at = ? WHERE id = ?").bind(now - 1000, expired).run();
		await env.DB.prepare("UPDATE parts SET deleted_at = ? WHERE id = ?").bind(now - 31 * DAY, oldDeleted).run();
		await env.DB.prepare("UPDATE parts SET deleted_at = ? WHERE id = ?").bind(now - 2 * DAY, newDeleted).run();
		const result = await purgeParts(env.DB, env.FILES, now);
		expect(result.parts).toBeGreaterThanOrEqual(2);
		for (const id of [expired, oldDeleted]) {
			expect(await objects(id)).toEqual([]);
			expect(await env.DB.prepare("SELECT id FROM parts WHERE id = ?").bind(id).first()).toBeNull();
			expect(await env.DB.prepare("SELECT part_id FROM versions WHERE part_id = ?").bind(id).first()).toBeNull();
		}
		for (const id of [newDeleted, live]) expect(await objects(id)).toEqual([`parts/${id}/v1.ppart`]);
	});
});

it("sweeps stored files that no version points to, once they're a day old", async () => {
	const owner = await signup("sweeper");
	const { id } = await (await upload(owner, fakePackage(300))).json<{ id: string }>();
	await env.FILES.put("parts/Orphan0000000000000000/v1.ppart", new Uint8Array(10));
	const later = Date.now() + 2 * DAY;
	expect((await sweepOrphans(env.DB, env.FILES, Date.now())).deleted).toBe(0); // too new to judge
	const swept = await sweepOrphans(env.DB, env.FILES, later);
	expect(swept.deleted).toBeGreaterThanOrEqual(1);
	expect(await env.FILES.head("parts/Orphan0000000000000000/v1.ppart")).toBeNull();
	expect(await env.FILES.head(`parts/${id}/v1.ppart`)).not.toBeNull(); // still in use
});

describe("downloaded copies and account deletion", () => {
	it("answers whether a downloaded copy of a public part is the latest, from any page", async () => {
		vi.restoreAllMocks();
		const owner = await signup("latest1");
		const { id } = await (await upload(owner, fakePackage(400), { "X-Visibility": "public" })).json<{ id: string }>();
		const info = (await (await call(`/api/parts/${id}`)).json()) as { sha: string };
		expect(info.sha).toMatch(/^[0-9a-f]{64}$/);
		// A file opened from disk sends Origin: null.
		const r = await call(`/api/parts/${id}/latest`, { origin: "null" });
		expect(r.status).toBe(200);
		expect(r.headers.get("Access-Control-Allow-Origin")).toBe("*");
		expect(r.headers.get("Access-Control-Allow-Credentials")).toBeNull();
		expect(await r.json()).toEqual({ sha: info.sha });
		await call(`/api/parts/${id}`, { method: "PUT", body: fakePackage(500), cookie: owner, headers: { "Content-Type": "application/octet-stream" } });
		expect(((await (await call(`/api/parts/${id}/latest`, { origin: "null" })).json()) as { sha: string }).sha).not.toBe(info.sha);
		// Private parts answer "not found".
		await call(`/api/parts/${id}`, { method: "PATCH", cookie: owner, headers: { "Content-Type": "application/json" }, body: '{"visibility":"private"}' });
		expect((await call(`/api/parts/${id}/latest`, { origin: "null" })).status).toBe(404);
	});

	it("deletes an account and everything in it after its email is confirmed", async () => {
		const owner = await signup("leaver1");
		const other = await signup("stayer1");
		const folder = await (await post("/api/folders", { title: "Jobs" }, owner)).json<{ id: string }>();
		const { id } = await (await upload(owner, fakePackage(400), { "X-Folder-Id": folder.id })).json<{ id: string }>();
		const kept = await (await upload(other, fakePackage(400))).json<{ id: string }>();
		const del = (email: string, cookie = owner) => call("/api/me", { method: "DELETE", cookie, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }) });
		expect((await call("/api/me", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: '{"email":"x"}' })).status).toBe(401);
		expect((await del("stayer1@example.com")).status).toBe(403);
		const done = await del(" Leaver1@example.com ");
		expect(done.status).toBe(200);
		expect(done.headers.get("Set-Cookie")).toContain("Max-Age=0");
		expect((await call("/api/me", { cookie: owner })).status).toBe(401);
		expect((await env.FILES.list({ prefix: `parts/${id}/` })).objects).toEqual([]);
		for (const sql of ["SELECT id FROM parts WHERE id = ?", "SELECT part_id FROM versions WHERE part_id = ?", "SELECT id FROM folders WHERE id = ?"]) {
			expect(await env.DB.prepare(sql).bind(sql.includes("folders") ? folder.id : id).first()).toBeNull();
		}
		expect(await env.DB.prepare("SELECT id FROM users WHERE workos_id = 'user_leaver1'").first()).toBeNull();
		// Other accounts are untouched.
		expect((await call(`/api/parts/${kept.id}/package`, { cookie: other })).status).toBe(200);
	});
});

describe("accounts, Team members and invitations", () => {
	afterEach(() => vi.restoreAllMocks());
	const send = (path: string, method: string, data: unknown, cookie: string) =>
		call(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(data), cookie });
	type Me = { account: { id: string; name: string; plan: string; role: string } | null; accounts: { id: string; name: string; role: string }[]; invites: { id: string; account: string }[]; limit: number };
	const meOf = async (cookie: string) => (await call("/api/me", { cookie })).json<Me>();
	const settings = async (cookie: string) => (await call("/api/account", { cookie })).json<{ members: { id: string; role: string; you: boolean }[]; invites: { id: string; email: string }[]; seats: number; link: unknown; limit: number }>();
	const quiet = () => vi.spyOn(env.AUTH_LIMIT, "limit").mockResolvedValue({ success: true });

	it("one login in several accounts: a Team account, switching, and parts that follow the current account", async () => {
		quiet();
		const ana = await signup("teamana");
		const own = (await meOf(ana)).account!;
		expect(own).toMatchObject({ plan: "free", role: "admin" });
		const mine = await (await upload(ana, fakePackage(500))).json<{ id: string }>();

		expect((await send("/api/accounts", "POST", { plan: "team", name: "", seats: 3 }, ana)).status).toBe(400);
		expect((await send("/api/accounts", "POST", { plan: "team", name: "Acme", seats: 11 }, ana)).status).toBe(400);
		expect((await send("/api/accounts", "POST", { plan: "free" }, ana)).status).toBe(409); // already has one
		const team = await (await send("/api/accounts", "POST", { plan: "team", name: " Acme Machining ", seats: 3 }, ana)).json<{ id: string }>();
		// Creating it switches to it: 3 seats × 1 GB, no parts yet.
		const now = await meOf(ana);
		expect(now.account).toMatchObject({ id: team.id, name: "Acme Machining", plan: "team", role: "admin" });
		expect(now.limit).toBe(3_000_000_000);
		expect(now.accounts.map((a) => a.id)).toEqual([team.id, own.id]);
		expect((await (await call("/api/parts", { cookie: ana })).json<{ parts: unknown[] }>()).parts).toEqual([]);
		expect((await call(`/api/parts/${mine.id}`, { method: "DELETE", cookie: ana })).status).toBe(404);
		const teamPart = await (await upload(ana, fakePackage(600))).json<{ id: string }>();
		expect((await (await call("/api/parts", { cookie: ana })).json<{ parts: { id: string; uploadedBy: string }[] }>()).parts).toMatchObject([{ id: teamPart.id, uploadedBy: "teamana" }]);
		// Team during the preview: the Free plan's 90-day deletion.
		expect((await (await call(`/api/parts/${teamPart.id}`, { cookie: ana })).json<{ expiresAt: number }>()).expiresAt).toBeGreaterThan(Date.now());

		expect((await send("/api/account/switch", "POST", { id: "Nope000000000000000000" }, ana)).status).toBe(404);
		expect((await send("/api/account/switch", "POST", { id: own.id }, ana)).status).toBe(200);
		expect((await (await call("/api/parts", { cookie: ana })).json<{ parts: { id: string }[] }>()).parts.map((p) => p.id)).toEqual([mine.id]);
		// The next sign-in starts in the account used last, and goes to the chooser (several accounts).
		await send("/api/account/switch", "POST", { id: team.id }, ana);
		const again = await signIn("teamana");
		expect(again.headers.get("Location")).toBe("/accounts");
		expect((await meOf(sessionOf(again))).account?.id).toBe(team.id);
	});

	it("invites by email and by link, within the seats; members work on parts, admins manage the account", async () => {
		quiet();
		const boss = await signup("teamboss");
		const team = await (await send("/api/accounts", "POST", { plan: "team", name: "Shop", seats: 3 }, boss)).json<{ id: string }>();
		const ben = await signup("teamben");
		const cy = await signup("teamcy");
		const dee = await signup("teamdee");

		// By email: the invitation shows at the next sign-in and on /api/me.
		expect((await send("/api/account/invites", "POST", { email: "nope" }, boss)).status).toBe(400);
		expect((await send("/api/account/invites", "POST", { email: "teamboss@example.com" }, boss)).status).toBe(409);
		expect((await send("/api/account/invites", "POST", { email: " TeamBen@Example.com " }, boss)).status).toBe(201);
		expect((await signIn("teamben")).headers.get("Location")).toBe("/accounts");
		const invite = (await meOf(ben)).invites[0];
		expect(invite).toMatchObject({ account: "Shop", invitedBy: "teamboss" });
		expect((await call(`/api/invites/${invite.id}/accept`, { method: "POST", cookie: cy })).status).toBe(404); // someone else's
		expect(await (await call(`/api/invites/${invite.id}/accept`, { method: "POST", cookie: ben })).json()).toEqual({ id: team.id });
		expect((await meOf(ben)).account).toMatchObject({ id: team.id, role: "member" });

		// By link: shown once, joins straight in; the preview works signed out.
		expect((await call("/api/account/link", { method: "POST", cookie: ben })).status).toBe(403); // members can't
		const { link } = await (await call("/api/account/link", { method: "POST", cookie: boss })).json<{ link: string }>();
		const token = new URL(link).hash.slice(1);
		expect(link).toBe(`${ORIGIN}/join#${token}`);
		expect(await (await post("/api/join/preview", { token })).json()).toEqual({ account: "Shop", member: false });
		expect((await post("/api/join", { token }, cy)).status).toBe(200);
		// Seats: 3 taken (boss, ben, cy). An email invitation or the link can't add a fourth.
		expect((await send("/api/account/invites", "POST", { email: "teamdee@example.com" }, boss)).status).toBe(409);
		expect((await post("/api/join", { token }, dee)).status).toBe(409);
		expect((await send("/api/account", "PATCH", { seats: 2 }, boss)).status).toBe(409);
		expect((await send("/api/account", "PATCH", { seats: 4 }, ben)).status).toBe(403);
		expect((await settings(boss))).toMatchObject({ seats: 3, limit: 3_000_000_000 });
		expect((await send("/api/account", "PATCH", { seats: 4, name: "Shop B" }, boss)).status).toBe(200);
		expect((await post("/api/join", { token }, dee)).status).toBe(200);
		// Turning the link off stops it.
		await call("/api/account/link", { method: "DELETE", cookie: boss });
		expect((await post("/api/join/preview", { token })).status).toBe(404);

		// A member edits and deletes any of the account's parts, but can't change branding or manage people.
		const part = await (await upload(boss, fakePackage(500))).json<{ id: string }>();
		expect((await send(`/api/parts/${part.id}`, "PATCH", { title: "Renamed by Ben" }, ben)).status).toBe(200);
		expect((await send("/api/branding", "PATCH", { brand: { title: "X" } }, ben)).status).toBe(403);
		const members = (await settings(boss)).members;
		const benId = members.find((m) => !m.you && m.role === "member")!.id;
		expect((await send(`/api/account/members/${benId}`, "PATCH", { role: "admin" }, ben)).status).toBe(403);
		expect((await call(`/api/parts/${part.id}`, { method: "DELETE", cookie: ben })).status).toBe(200);

		// Roles: an account keeps at least one admin.
		const bossId = members.find((m) => m.you)!.id;
		expect((await send(`/api/account/members/${bossId}`, "PATCH", { role: "member" }, boss)).status).toBe(409);
		expect((await send(`/api/account/members/${benId}`, "PATCH", { role: "admin" }, boss)).status).toBe(200);
		expect((await send(`/api/account/members/${bossId}`, "PATCH", { role: "member" }, boss)).status).toBe(200);
		expect((await send(`/api/account/members/${benId}`, "PATCH", { role: "member" }, ben)).status).toBe(409);

		// Removing someone: their session no longer reaches the account.
		const cyId = (await settings(ben)).members.find((m) => m.id !== bossId && m.id !== benId)!.id;
		expect((await call(`/api/account/members/${cyId}`, { method: "DELETE", cookie: boss })).status).toBe(403); // boss is a member now
		expect((await call(`/api/account/members/${cyId}`, { method: "DELETE", cookie: ben })).status).toBe(200);
		expect((await meOf(cy)).account).toBeNull();
		expect((await call("/api/parts", { cookie: cy })).status).toBe(409);
	});

	it("leaving hands the account to the earliest member when the last admin goes; the last member deletes it instead", async () => {
		quiet();
		const ada = await signup("leaveada");
		const team = await (await send("/api/accounts", "POST", { plan: "team", name: "Pair", seats: 2 }, ada)).json<{ id: string }>();
		const bo = await signup("leavebo");
		const { link } = await (await call("/api/account/link", { method: "POST", cookie: ada })).json<{ link: string }>();
		await post("/api/join", { token: new URL(link).hash.slice(1) }, bo);
		const left = await call("/api/account/leave", { method: "POST", cookie: ada });
		expect(await left.json()).toEqual({ next: await accountOf("leaveada") });
		expect((await meOf(bo)).account).toMatchObject({ id: team.id, role: "admin" });
		expect((await call("/api/account/leave", { method: "POST", cookie: bo })).status).toBe(409);
		const part = await (await upload(bo, fakePackage(400))).json<{ id: string }>();
		expect((await send("/api/account", "DELETE", { name: "Wrong" }, bo)).status).toBe(403);
		const gone = await send("/api/account", "DELETE", { name: " pair " }, bo);
		expect(await gone.json()).toEqual({ next: await accountOf("leavebo") });
		expect((await env.FILES.list({ prefix: `parts/${part.id}/` })).objects).toEqual([]);
		expect(await env.DB.prepare("SELECT id FROM accounts WHERE id = ?").bind(team.id).first()).toBeNull();
	});

	it("Free and Pro accounts have one seat; deleting a login keeps shared accounts and deletes ones left empty", async () => {
		quiet();
		const solo = await signup("solofree");
		expect((await send("/api/account/invites", "POST", { email: "x@example.com" }, solo)).status).toBe(400);
		expect((await call("/api/account/link", { method: "POST", cookie: solo })).status).toBe(400);
		expect((await send("/api/account", "PATCH", { seats: 3 }, solo)).status).toBe(400);
		await setPlan("solofree", "pro");
		expect((await send("/api/account/invites", "POST", { email: "x@example.com" }, solo)).status).toBe(400);

		const kim = await signup("delkim");
		const team = await (await send("/api/accounts", "POST", { plan: "team", name: "Kim & Lou", seats: 2 }, kim)).json<{ id: string }>();
		const lou = await signup("dellou");
		const { link } = await (await call("/api/account/link", { method: "POST", cookie: kim })).json<{ link: string }>();
		await post("/api/join", { token: new URL(link).hash.slice(1) }, lou);
		const shared = await (await upload(kim, fakePackage(400))).json<{ id: string }>();
		const kimOwn = await accountOf("delkim");
		const done = await call("/api/me", { method: "DELETE", cookie: kim, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "delkim@example.com" }) });
		expect(done.status).toBe(200);
		// Kim's own account went with the login; the Team account stays with Lou as its admin, parts and all.
		expect(await env.DB.prepare("SELECT id FROM accounts WHERE id = ?").bind(kimOwn).first()).toBeNull();
		expect((await meOf(lou)).account).toMatchObject({ id: team.id, role: "admin" });
		expect((await (await call("/api/parts", { cookie: lou })).json<{ parts: { id: string; uploadedBy: string | null }[] }>()).parts).toMatchObject([{ id: shared.id, uploadedBy: null }]);
	});

	it("with no account left, sign-in goes to the chooser, which can make a Free account again", async () => {
		quiet();
		const nia = await signup("nomore");
		await send("/api/account", "DELETE", { name: "nomore" }, nia);
		expect((await meOf(nia))).toMatchObject({ account: null, accounts: [] });
		expect((await call("/api/parts", { cookie: nia })).status).toBe(409);
		expect((await signIn("nomore")).headers.get("Location")).toBe("/accounts");
		expect((await send("/api/accounts", "POST", { plan: "free" }, nia)).status).toBe(201);
		expect((await meOf(nia)).account).toMatchObject({ name: "nomore", plan: "free" });
	});
});

describe("moving and copying to another account", () => {
	afterEach(() => vi.restoreAllMocks());
	const send = (path: string, data: unknown, cookie: string) =>
		call(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data), cookie });
	const ids = async (cookie: string) => (await (await call("/api/parts", { cookie })).json<{ parts: { id: string; folderId: string | null }[]; folders: { id: string; title: string }[] }>());
	const sw = (id: string, cookie: string) => send("/api/account/switch", { id }, cookie);

	it("moves a part to a Team account and back, keeping its link and versions; copies give a new link", async () => {
		vi.spyOn(env.AUTH_LIMIT, "limit").mockResolvedValue({ success: true });
		const me = await signup("mover");
		const own = await accountOf("mover");
		const team = (await (await send("/api/accounts", { plan: "team", name: "Movers", seats: 2 }, me)).json<{ id: string }>()).id;
		await sw(own, me);
		const part = await (await upload(me, fakePackage(700), { "X-Visibility": "public" })).json<{ id: string }>();
		const stranger = await signup("notmover");
		expect((await send(`/api/parts/${part.id}/transfer`, { to: team }, stranger)).status).toBe(404); // not their part
		expect((await send(`/api/parts/${part.id}/transfer`, { to: await accountOf("notmover") }, me)).status).toBe(404); // not my account
		expect((await send(`/api/parts/${part.id}/transfer`, { to: own }, me)).status).toBe(400);

		// Move: gone from here, there under the same link, still public.
		expect((await send(`/api/parts/${part.id}/transfer`, { to: team, keep: false }, me)).status).toBe(200);
		expect((await ids(me)).parts).toEqual([]);
		expect((await call(`/api/parts/${part.id}/package`)).status).toBe(200);
		await sw(team, me);
		expect((await ids(me)).parts.map((p) => p.id)).toEqual([part.id]);

		// Copy back: a new link in the personal account; the Team keeps its part.
		const copied = await send(`/api/parts/${part.id}/transfer`, { to: own, keep: true }, me);
		expect(copied.status).toBe(201);
		const copy = (await copied.json<{ id: string }>()).id;
		expect(copy).not.toBe(part.id);
		expect((await ids(me)).parts.map((p) => p.id)).toEqual([part.id]);
		expect((await (await call(`/api/parts/${copy}/package`)).arrayBuffer()).byteLength).toBe(700);
		await sw(own, me);
		expect((await ids(me)).parts.map((p) => p.id)).toEqual([copy]);
	});

	it("moves or copies a whole project; refuses what the other account can't hold", async () => {
		vi.spyOn(env.AUTH_LIMIT, "limit").mockResolvedValue({ success: true });
		const me = await signup("projmover");
		const own = await accountOf("projmover");
		const team = (await (await send("/api/accounts", { plan: "team", name: "Proj Team", seats: 2 }, me)).json<{ id: string }>()).id;
		await sw(own, me);
		const folder = await (await post("/api/folders", { title: "Gearbox" }, me)).json<{ id: string }>();
		const a = await (await upload(me, fakePackage(300), { "X-Folder-Id": folder.id })).json<{ id: string }>();
		const b = await (await upload(me, fakePackage(400), { "X-Folder-Id": folder.id })).json<{ id: string }>();

		const copied = await (await send(`/api/folders/${folder.id}/transfer`, { to: team, keep: true }, me)).json<{ id: string }>();
		expect((await ids(me)).parts.length).toBe(2);
		expect(await (await send(`/api/folders/${folder.id}/transfer`, { to: team }, me)).json()).toEqual({ id: folder.id, account: team });
		expect(await ids(me)).toMatchObject({ parts: [], folders: [] });
		await sw(team, me);
		const there = await ids(me);
		expect(there.folders.map((f) => f.title)).toEqual(["Gearbox", "Gearbox"]);
		expect(there.parts.filter((p) => p.folderId === folder.id).map((p) => p.id).sort()).toEqual([a.id, b.id].sort());
		expect(there.parts.filter((p) => p.folderId === copied.id)).toHaveLength(2);

		// The personal Free account can't take a part over its 50 MB limit.
		await env.DB.prepare("UPDATE parts SET bytes = 60000000 WHERE id = ?").bind(a.id).run();
		const refused = await send(`/api/parts/${a.id}/transfer`, { to: own }, me);
		expect(refused.status).toBe(413);
		expect((await refused.json<{ error: string }>()).error).toContain("50 MB");
	});
});

describe("live editing in Team accounts", () => {
	afterEach(() => vi.restoreAllMocks());
	const send = (path: string, data: unknown, cookie: string) =>
		call(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data), cookie });
	/** Opens the part's live connection; returns it with every message it receives. */
	async function connect(id: string, cookie: string, origin: string | null = ORIGIN) {
		const r = await call(`/api/parts/${id}/live`, { cookie, origin, headers: { Upgrade: "websocket" } });
		if (r.status !== 101) return { status: r.status };
		const ws = r.webSocket!;
		const got: Record<string, unknown>[] = [];
		ws.addEventListener("message", (e) => got.push(JSON.parse(e.data as string)));
		ws.accept();
		const next = async (t: string, n = 1) => {
			for (let i = 0; i < 100 && got.filter((m) => m.t === t).length < n; i++) await new Promise((r) => setTimeout(r, 10));
			return got.filter((m) => m.t === t)[n - 1];
		};
		return { status: 101, ws, got, next };
	}

	it("shares callout and note changes between members, catches latecomers up, and refuses everyone else", async () => {
		vi.spyOn(env.AUTH_LIMIT, "limit").mockResolvedValue({ success: true });
		const ana = await signup("liveana");
		const team = (await (await send("/api/accounts", { plan: "team", name: "Live Shop", seats: 3 }, ana)).json<{ id: string }>()).id;
		const ben = await signup("liveben");
		const { link } = await (await call("/api/account/link", { method: "POST", cookie: ana })).json<{ link: string }>();
		await post("/api/join", { token: new URL(link).hash.slice(1) }, ben);
		const part = await (await upload(ana, fakePackage(400))).json<{ id: string }>();

		// Refused: other sites, people outside the account, Free accounts, missing parts.
		expect((await connect(part.id, ana, "https://evil.example")).status).toBe(403);
		const eve = await signup("liveeve");
		expect((await connect(part.id, eve)).status).toBe(403); // her own Free account
		const evePart = await (await upload(eve, fakePackage(400))).json<{ id: string }>();
		expect((await connect(evePart.id, eve)).status).toBe(403);
		expect((await connect("ZZZZZZZZZZZZZZZZZZZZZZ", ana)).status).toBe(404);

		const a = await connect(part.id, ana);
		const b = await connect(part.id, ben);
		expect(a.status).toBe(101);
		expect(await b.next!("log")).toMatchObject({ ops: [] });
		// Both see both people.
		const people = (await a.next!("people", 2)) as { people: { name: string }[] };
		expect(people.people.map((p) => p.name).sort()).toEqual(["liveana", "liveben"]);

		const callout = { id: "c1", name: "Bore", type: "diameter" };
		a.ws!.send(JSON.stringify({ t: "op", id: "x1", op: { type: "callout/add", callout } }));
		expect(await a.next!("ack")).toMatchObject({ id: "x1", seq: 1 });
		expect(await b.next!("op")).toMatchObject({ seq: 1, op: { type: "callout/add", callout } });
		b.ws!.send(JSON.stringify({ t: "op", id: "y1", op: { type: "note/add", note: { id: "n1", text: "Deburr all edges." } } }));
		expect(await a.next!("op")).toMatchObject({ seq: 2, op: { type: "note/add", note: { id: "n1", text: "Deburr all edges." } } });
		// The old single-text notes aren't shared any more.
		b.ws!.send(JSON.stringify({ t: "op", id: "y2", op: { type: "notepad/set", text: "Old" } }));
		// Anything else is ignored (only callouts and notes are shared so far).
		a.ws!.send(JSON.stringify({ t: "op", id: "x2", op: { type: "zero/moved", offset: [1, 2, 3] } }));
		a.ws!.send("not json");

		// A latecomer gets every change so far, in order.
		const c = await connect(part.id, ana);
		const log = (await c.next!("log")) as { epoch: string; ops: { seq: number; op: { type: string } }[] };
		expect(log.ops.map((o) => [o.seq, o.op.type])).toEqual([[1, "callout/add"], [2, "note/add"]]);
		a.ws!.close();
		b.ws!.close();
		c.ws!.close();
		// Removed from the account: no more access to the room.
		const members = (await (await call("/api/account", { cookie: ana })).json<{ members: { id: string; you: boolean }[] }>()).members;
		await call(`/api/account/members/${members.find((m) => !m.you)!.id}`, { method: "DELETE", cookie: ana });
		expect((await connect(part.id, ben)).status).toBe(409);
		void team;
	});
});
