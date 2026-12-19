/**
 * Moving or copying a part or project to another of my accounts (owner, 2026-12-19), for example from a
 * personal account to a Team account or back.
 *
 *   POST /api/parts/:id/transfer     {to, keep}
 *   POST /api/folders/:id/transfer   {to, keep}
 *
 * keep false (move): the part, or the project and its parts, changes account. Links, saved versions,
 * thumbnails and privacy stay the same; the other account's plan applies from then on (a Free or Team
 * account deletes files 90 days after upload; a part that already had a date keeps it).
 * keep true (copy): the other account gets a copy of the current version with a new link; the original
 * stays where it is.
 *
 * The login must be in both accounts, and the parts must fit the other account's part size and storage.
 */
import { env } from "cloudflare:workers";
import { randomId, type Session } from "./auth.ts";
import { planOf } from "./plans.ts";
import { canStore } from "./storage.ts";
import { pruneVersions } from "./versions.ts";
import { body, fail, json, usedBytes } from "./index.ts";

const DAY = 86_400_000;
const mb = (n: number) => `${Math.round(n / 1_000_000)} MB`;
const gb = (n: number) => `${Number((n / 1_000_000_000).toFixed(2))} GB`;

interface Part {
	id: string;
	title: string;
	visibility: string;
	encrypted: number;
	bytes: number;
	current_version: number;
	expires_at: number | null;
	content_key: string | null;
}

export async function transferRoute(request: Request, session: Session | null, kind: "part" | "folder", id: string): Promise<Response> {
	if (!session) return fail(request, 401, "Sign in first.");
	const from = session.account;
	if (!from) return fail(request, 409, "Choose an account first.");
	const b = await body<{ to: string; keep: boolean }>(request);
	if (typeof b.to !== "string" || b.to === from.id) return fail(request, 400, "Choose another of your accounts.");
	const to = await env.DB.prepare("SELECT a.id, a.name, a.plan, a.seats FROM account_members m JOIN accounts a ON a.id = m.account_id WHERE m.account_id = ? AND m.login_id = ?")
		.bind(b.to, session.login.id).first<{ id: string; name: string; plan: string; seats: number }>();
	if (!to) return fail(request, 404, "You aren't in that account.");
	const keep = b.keep === true;

	let folder: { id: string; title: string; visibility: string; brand_json: string | null } | null = null;
	let parts: Part[];
	if (kind === "folder") {
		folder = await env.DB.prepare("SELECT id, title, visibility, brand_json FROM folders WHERE id = ? AND owner_id = ?").bind(id, from.id).first();
		if (!folder) return fail(request, 404, "Folder not found.");
		parts = (await env.DB.prepare("SELECT * FROM parts WHERE folder_id = ? AND owner_id = ? AND deleted_at IS NULL").bind(id, from.id).all<Part>()).results;
	} else {
		const part = await env.DB.prepare("SELECT * FROM parts WHERE id = ? AND owner_id = ? AND deleted_at IS NULL").bind(id, from.id).first<Part>();
		if (!part) return fail(request, 404, "This part doesn't exist, or it's private.");
		parts = [part];
	}

	const plan = planOf(to);
	const big = parts.find((p) => p.bytes > plan.maxPart);
	if (big) return fail(request, 413, `“${big.title}” is ${mb(big.bytes)}; parts can be up to ${mb(plan.maxPart)} in ${to.name}.`);
	const ids = parts.map((p) => p.id);
	const marks = ids.map(() => "?").join(",");
	// A move brings every kept version; a copy only the current one.
	const add = !parts.length ? 0 : keep
		? parts.reduce((n, p) => n + p.bytes, 0)
		: (await env.DB.prepare(`SELECT COALESCE(SUM(bytes), 0) AS n FROM versions WHERE part_id IN (${marks})`).bind(...ids).first<{ n: number }>())?.n ?? 0;
	if ((await usedBytes(to)) + add > plan.storage) return fail(request, 413, `That would pass ${to.name}'s ${gb(plan.storage)} of storage.`);
	const now = Date.now();

	if (!keep) {
		const writes = [];
		if (folder) {
			writes.push(env.DB.prepare("UPDATE folders SET owner_id = ? WHERE id = ?").bind(to.id, folder.id));
			// Deleted parts waiting for cleanup stay behind, out of the project.
			writes.push(env.DB.prepare("UPDATE parts SET folder_id = NULL WHERE folder_id = ? AND deleted_at IS NOT NULL").bind(folder.id));
		}
		for (const p of parts) {
			const expires = plan.expires ? (p.expires_at ?? now + 90 * DAY) : null;
			writes.push(env.DB.prepare("UPDATE parts SET owner_id = ?, folder_id = ?, expires_at = ?, updated_at = ? WHERE id = ? AND owner_id = ?").bind(to.id, folder?.id ?? null, expires, now, p.id, from.id));
		}
		if (writes.length) await env.DB.batch(writes);
		for (const p of parts) await pruneVersions(env.DB, env.FILES, p.id, plan.versions);
		return json(request, { id, account: to.id });
	}

	if (!(await env.UPLOAD_LIMIT.limit({ key: session.login.id })).success) return fail(request, 429, "Too many uploads. Wait a minute and try again.", { "Retry-After": "60" });
	if (!(await canStore(env.DB, add))) return fail(request, 507, "Cloud storage is full right now. Try again later.");
	const folderId = folder ? randomId() : null;
	if (folder) {
		await env.DB.prepare("INSERT INTO folders (id, owner_id, title, visibility, brand_json) VALUES (?, ?, ?, ?, ?)").bind(folderId, to.id, folder.title, folder.visibility, folder.brand_json).run();
	}
	let first: string | null = null;
	for (const p of parts) {
		const v = await env.DB.prepare("SELECT r2_key, bytes, sha256 FROM versions WHERE part_id = ? AND n = ?").bind(p.id, p.current_version).first<{ r2_key: string; bytes: number; sha256: string }>();
		const obj = v ? await env.FILES.get(v.r2_key) : null;
		if (!v || !obj) return fail(request, 404, `“${p.title}”'s file is missing.`);
		const newId = randomId();
		const key = `parts/${newId}/v1.ppart`;
		const { readable, writable } = new FixedLengthStream(obj.size);
		await Promise.all([obj.body.pipeTo(writable), env.FILES.put(key, readable, { httpMetadata: { contentType: "application/octet-stream" } })]);
		try {
			await env.DB.batch([
				env.DB.prepare(`
					INSERT INTO parts (id, owner_id, title, visibility, encrypted, current_version, bytes, created_at, updated_at, expires_at, content_key, folder_id, uploaded_by)
					VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
				`).bind(newId, to.id, p.title, p.visibility, p.encrypted, v.bytes, now, now, plan.expires ? now + 90 * DAY : null, p.content_key, folderId, session.login.id),
				env.DB.prepare("INSERT INTO versions (part_id, n, r2_key, bytes, sha256, created_at) VALUES (?, 1, ?, ?, ?, ?)").bind(newId, key, v.bytes, v.sha256, now),
				env.DB.prepare("INSERT INTO part_thumbnails (part_id, jpeg) SELECT ?, jpeg FROM part_thumbnails WHERE part_id = ?").bind(newId, p.id),
			]);
		} catch (err) {
			await env.FILES.delete(key).catch(() => undefined);
			throw err;
		}
		first ??= newId;
	}
	return json(request, { id: folderId ?? first, account: to.id }, 201);
}
