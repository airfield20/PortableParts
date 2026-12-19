/**
 * Sign-in (plan §6): WorkOS AuthKit proves who someone is (Google, Microsoft, GitHub or an email
 * code; src/workos.ts); this Worker keeps its own session. No passwords are stored anywhere.
 *
 * A login (the users table) is a person; an account owns parts (owner, 2026-12-19). One login can be
 * in several accounts, and a session uses one of them. Everything else asks "who is this, and which
 * account?" through currentSession().
 *
 * Sessions: a random token in an HttpOnly cookie; only its SHA-256 is stored. A session lasts
 * 90 days and renews while the account is in use, so people rarely go back through WorkOS
 * (WorkOS bills by users who sign in during a month).
 */

/** A person signed in through WorkOS. */
export interface Login {
	id: string;
	email: string;
	name: string | null;
}

/** The account a session is using, as seen by its login (the login's role in it). */
export interface Account {
	id: string;
	name: string;
	plan: "free" | "pro" | "team";
	seats: number;
	brand_json?: string | null;
	role: "admin" | "member";
}

export interface Session {
	login: Login;
	/** Null when the session hasn't chosen one, or was removed from it. */
	account: Account | null;
}

export const SESSION_COOKIE = "pp_session";
const DAY = 86_400_000;
export const SESSION_DAYS = 90;
/** Renew a session once it has under this many days left: at most one write every 10 days of use. */
const RENEW_BELOW_DAYS = 80;
/** The browser keeps the cookie for its maximum (400 days); the stored expiry decides. */
const COOKIE_MAX_AGE = 400 * 86_400;

const enc = new TextEncoder();

export function hex(bytes: ArrayBuffer | Uint8Array): string {
	return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256(text: string): Promise<string> {
	return hex(await crypto.subtle.digest("SHA-256", enc.encode(text)));
}

export function randomHex(bytes: number): string {
	return hex(crypto.getRandomValues(new Uint8Array(bytes)));
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** A random ID of base62 characters (22 characters ≈ 131 bits). */
export function randomId(length = 22): string {
	const out: string[] = [];
	while (out.length < length) {
		for (const b of crypto.getRandomValues(new Uint8Array(length * 2))) {
			// 248 = 4 × 62: drop the top values so every character is equally likely.
			if (b < 248 && out.length < length) out.push(BASE62[b % 62]);
		}
	}
	return out.join("");
}

/** Constant-time comparison of two hex strings of the same length. */
export function sameHex(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

/** How the screens name a login: the name WorkOS gave, else the email. */
export function displayName(login: Pick<Login, "name" | "email">): string {
	return login.name || login.email;
}

/**
 * The login for a WorkOS user: updated if it exists, else created with a Free account of its own
 * (sign-ups are open, owner 2026-12-15).
 */
export async function loginFor(
	db: D1Database,
	who: { workosId: string; email: string; name: string | null },
): Promise<{ login: Login; created: boolean }> {
	const found = await db.prepare("SELECT id, email, name FROM users WHERE workos_id = ?").bind(who.workosId).first<Login>();
	if (found) {
		if (found.email !== who.email || found.name !== who.name) {
			await db.prepare("UPDATE users SET email = ?, name = ? WHERE id = ?").bind(who.email, who.name, found.id).run();
		}
		return { login: { ...found, email: who.email, name: who.name }, created: false };
	}
	const id = randomId();
	const now = Date.now();
	// Two first sign-ins racing for the same WorkOS user: the second keeps the first one's login.
	const inserted = await db
		.prepare("INSERT INTO users (id, workos_id, email, name, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(workos_id) DO NOTHING")
		.bind(id, who.workosId, who.email, who.name, now)
		.run();
	if (!inserted.meta.changes) return loginFor(db, who);
	const login = { id, email: who.email, name: who.name };
	await createAccount(db, login.id, displayName(login), "free", 1);
	return { login, created: true };
}

/** A new account with this login as its admin; it becomes the login's last used account. */
export async function createAccount(db: D1Database, loginId: string, name: string, plan: Account["plan"], seats: number): Promise<string> {
	const id = randomId();
	const now = Date.now();
	await db.batch([
		db.prepare("INSERT INTO accounts (id, name, plan, seats, created_at) VALUES (?, ?, ?, ?, ?)").bind(id, name, plan, seats, now),
		db.prepare("INSERT INTO account_members (account_id, login_id, role, joined_at) VALUES (?, ?, 'admin', ?)").bind(id, loginId, now),
		db.prepare("UPDATE users SET last_account_id = ? WHERE id = ?").bind(id, loginId),
	]);
	return id;
}

/** The account a sign-in starts in: the last one used, else the first joined; null with none. */
export async function startingAccount(db: D1Database, loginId: string): Promise<string | null> {
	const row = await db.prepare(`
		SELECT m.account_id FROM account_members m JOIN users u ON u.id = m.login_id
		WHERE m.login_id = ? ORDER BY (m.account_id = u.last_account_id) DESC, m.joined_at LIMIT 1
	`).bind(loginId).first<{ account_id: string }>();
	return row?.account_id ?? null;
}

/** Starts a session in an account; returns the Set-Cookie header value. */
export async function startSession(db: D1Database, loginId: string, accountId: string | null): Promise<string> {
	const token = randomHex(32);
	const now = Date.now();
	await db
		.prepare("INSERT INTO sessions (token_hash, user_id, account_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
		.bind(await sha256(token), loginId, accountId, now, now + SESSION_DAYS * DAY)
		.run();
	return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE}`;
}

/** The session's token hash, for changing which account it uses. */
export async function sessionHash(request: Request): Promise<string | null> {
	const token = cookieValue(request, SESSION_COOKIE);
	return token && /^[0-9a-f]{64}$/.test(token) ? sha256(token) : null;
}

export function cookieValue(request: Request, name: string): string | null {
	const header = request.headers.get("Cookie") ?? "";
	for (const part of header.split(";")) {
		const [k, ...v] = part.trim().split("=");
		if (k === name) return v.join("=");
	}
	return null;
}

/** The signed-in login and its current account, or null. The single "who is this?" question for the whole Worker. */
export async function currentSession(request: Request, db: D1Database): Promise<Session | null> {
	const tokenHash = await sessionHash(request);
	if (!tokenHash) return null;
	const now = Date.now();
	// The account only counts while the login is still a member of it.
	const row = await db
		.prepare(`
			SELECT u.id, u.email, u.name, s.expires_at, a.id AS account_id, a.name AS account_name, a.plan, a.seats, a.brand_json, m.role
			FROM sessions s JOIN users u ON u.id = s.user_id
			LEFT JOIN account_members m ON m.account_id = s.account_id AND m.login_id = u.id
			LEFT JOIN accounts a ON a.id = m.account_id
			WHERE s.token_hash = ? AND s.expires_at > ?
		`)
		.bind(tokenHash, now)
		.first<Login & { expires_at: number; account_id: string | null; account_name: string; plan: Account["plan"]; seats: number; brand_json: string | null; role: Account["role"] }>();
	if (!row) return null;
	if (row.expires_at - now < RENEW_BELOW_DAYS * DAY) {
		await db.prepare("UPDATE sessions SET expires_at = ? WHERE token_hash = ?").bind(now + SESSION_DAYS * DAY, tokenHash).run();
	}
	return {
		login: { id: row.id, email: row.email, name: row.name },
		account: row.account_id ? { id: row.account_id, name: row.account_name, plan: row.plan, seats: row.seats, brand_json: row.brand_json, role: row.role } : null,
	};
}

/** Ends the session; returns the Set-Cookie header that clears it. */
export async function endSession(request: Request, db: D1Database): Promise<string> {
	const token = cookieValue(request, SESSION_COOKIE);
	if (token) await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(token)).run();
	return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}
