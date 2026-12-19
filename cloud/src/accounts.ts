/**
 * Accounts, members and invitations (owner, 2026-12-19). A login is a person; an account owns parts.
 * Free and Pro accounts have one seat. A Team account has 2 to 10 seats: its admins invite people by
 * email (shown to them at their next sign-in) or with an invite link, change roles and remove people.
 * Members can do anything with the account's parts; admins also manage the account.
 *
 *   POST   /api/accounts                     create an account: {plan: "team", name, seats} or {plan: "free"} (only without a Free or Pro one)
 *   POST   /api/account/switch               use another of my accounts {id}
 *   GET    /api/account                      the current account's settings, members and invitations
 *   PATCH  /api/account                      admin: {name, seats}
 *   DELETE /api/account                      admin: delete it and its parts, confirmed with its name
 *   POST   /api/account/leave                leave the current account
 *   PATCH  /api/account/members/:id          admin: {role}
 *   DELETE /api/account/members/:id          admin: remove someone
 *   POST   /api/account/invites              admin: invite an email
 *   DELETE /api/account/invites/:id          admin: cancel an invitation
 *   POST   /api/account/link                 admin: make a new invite link (replaces the old one)
 *   DELETE /api/account/link                 admin: turn the invite link off
 *   POST   /api/invites/:id/accept|decline   an invitation to my email
 *   POST   /api/join/preview                 which account an invite link is for {token} (signed out too)
 *   POST   /api/join                         join with an invite link {token}
 */
import { env } from "cloudflare:workers";
import { createAccount, displayName, randomId, sessionHash, sha256, startingAccount, type Account, type Session } from "./auth.ts";
import { planOf, TEAM_MAX_SEATS, TEAM_MIN_SEATS } from "./plans.ts";
import { body, cleanTitle, clientIp, fail, json, savedBrand, usedBytes } from "./index.ts";

const DAY = 86_400_000;
export const INVITE_DAYS = 7;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;

/** What /api/me answers for a signed-in login. */
export async function meJson(session: Session) {
	const { login, account } = session;
	const [accounts, invites] = await env.DB.batch([
		env.DB.prepare(`
			SELECT a.id, a.name, a.plan, m.role FROM account_members m
			JOIN accounts a ON a.id = m.account_id JOIN users u ON u.id = m.login_id
			WHERE m.login_id = ? ORDER BY (a.id = u.last_account_id) DESC, m.joined_at
		`).bind(login.id),
		pendingInvites(login.id, login.email),
	]);
	const base = { signedIn: true, username: displayName(login), email: login.email, accounts: accounts.results, invites: invites.results };
	if (!account) return { ...base, account: null };
	const plan = planOf(account);
	return {
		...base,
		account: { id: account.id, name: account.name, plan: account.plan, role: account.role, seats: account.seats },
		plan: account.plan,
		used: await usedBytes(account),
		limit: plan.storage,
		maxPart: plan.maxPart,
		limits: plan.perType,
		brand: savedBrand(account.brand_json),
	};
}

/** Invitations to this login's email, from accounts it isn't in yet. */
function pendingInvites(loginId: string, email: string) {
	return env.DB.prepare(`
		SELECT i.id, a.name AS account, COALESCE(NULLIF(b.name, ''), b.email) AS invitedBy
		FROM account_invites i JOIN accounts a ON a.id = i.account_id LEFT JOIN users b ON b.id = i.invited_by
		WHERE i.email = ? AND i.token_hash IS NULL AND i.expires_at > ?
		AND NOT EXISTS (SELECT 1 FROM account_members m WHERE m.account_id = i.account_id AND m.login_id = ?)
		ORDER BY i.created_at
	`).bind(email.toLowerCase(), Date.now(), loginId);
}

/** Points this session (and the login's next sign-in) at an account, or at none. */
async function useAccount(request: Request, loginId: string, accountId: string | null): Promise<void> {
	const hash = await sessionHash(request);
	const writes = [env.DB.prepare("UPDATE sessions SET account_id = ? WHERE token_hash = ? AND user_id = ?").bind(accountId, hash, loginId)];
	if (accountId) writes.push(env.DB.prepare("UPDATE users SET last_account_id = ? WHERE id = ?").bind(accountId, loginId));
	await env.DB.batch(writes);
}

/** Members, and email invitations still open (each holds a seat). */
async function seatsTaken(accountId: string): Promise<{ members: number; invited: number }> {
	const row = await env.DB.prepare(`
		SELECT (SELECT COUNT(*) FROM account_members WHERE account_id = ?1) AS members,
			(SELECT COUNT(*) FROM account_invites WHERE account_id = ?1 AND token_hash IS NULL AND expires_at > ?2) AS invited
	`).bind(accountId, Date.now()).first<{ members: number; invited: number }>();
	return row ?? { members: 0, invited: 0 };
}

/** Deletes an account: its parts' stored files, then every row that belongs to it. */
export async function deleteAccountData(accountId: string): Promise<void> {
	const { results } = await env.DB.prepare("SELECT v.r2_key FROM versions v JOIN parts p ON p.id = v.part_id WHERE p.owner_id = ?").bind(accountId).all<{ r2_key: string }>();
	const keys = results.map((r) => r.r2_key);
	for (let i = 0; i < keys.length; i += 1000) await env.FILES.delete(keys.slice(i, i + 1000));
	await env.DB.batch([
		env.DB.prepare("DELETE FROM versions WHERE part_id IN (SELECT id FROM parts WHERE owner_id = ?)").bind(accountId),
		env.DB.prepare("DELETE FROM part_thumbnails WHERE part_id IN (SELECT id FROM parts WHERE owner_id = ?)").bind(accountId),
		env.DB.prepare("DELETE FROM parts WHERE owner_id = ?").bind(accountId),
		env.DB.prepare("DELETE FROM folders WHERE owner_id = ?").bind(accountId),
		env.DB.prepare("DELETE FROM account_invites WHERE account_id = ?").bind(accountId),
		env.DB.prepare("UPDATE sessions SET account_id = NULL WHERE account_id = ?").bind(accountId),
		env.DB.prepare("DELETE FROM account_members WHERE account_id = ?").bind(accountId),
		env.DB.prepare("DELETE FROM accounts WHERE id = ?").bind(accountId),
	]);
}

/**
 * Takes a login out of an account. When the last admin goes, the member who joined first becomes
 * admin. The last member can't leave (they delete the account instead): returns false.
 */
async function removeMember(accountId: string, loginId: string): Promise<boolean> {
	const { results: members } = await env.DB.prepare("SELECT login_id, role FROM account_members WHERE account_id = ? ORDER BY joined_at, login_id").bind(accountId).all<{ login_id: string; role: string }>();
	const others = members.filter((m) => m.login_id !== loginId);
	if (!others.length || others.length === members.length) return false;
	const writes = [];
	if (!others.some((m) => m.role === "admin")) {
		writes.push(env.DB.prepare("UPDATE account_members SET role = 'admin' WHERE account_id = ? AND login_id = ?").bind(accountId, others[0].login_id));
	}
	writes.push(
		env.DB.prepare("DELETE FROM account_members WHERE account_id = ? AND login_id = ?").bind(accountId, loginId),
		env.DB.prepare("UPDATE sessions SET account_id = NULL WHERE account_id = ? AND user_id = ?").bind(accountId, loginId),
	);
	await env.DB.batch(writes);
	return true;
}

/** Deletes a login: it leaves every account, and accounts left with nobody are deleted. */
export async function deleteLogin(loginId: string): Promise<void> {
	const { results } = await env.DB.prepare("SELECT account_id FROM account_members WHERE login_id = ?").bind(loginId).all<{ account_id: string }>();
	for (const { account_id } of results) {
		if (!(await removeMember(account_id, loginId))) await deleteAccountData(account_id);
	}
	await env.DB.batch([
		env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(loginId),
		env.DB.prepare("UPDATE parts SET uploaded_by = NULL WHERE uploaded_by = ?").bind(loginId),
		env.DB.prepare("UPDATE account_invites SET invited_by = NULL WHERE invited_by = ?").bind(loginId),
		env.DB.prepare("DELETE FROM users WHERE id = ?").bind(loginId),
	]);
}

function seatsValue(value: unknown): number | null {
	return typeof value === "number" && Number.isInteger(value) && value >= TEAM_MIN_SEATS && value <= TEAM_MAX_SEATS ? value : null;
}

const NO_SEATS = "This account has no free seats. Ask its admin to add one.";
const ONE_SEAT = "Free and Pro accounts have one seat. Create a Team account to work with other people.";

/** The current account's settings page. Admins also see invitations and whether the invite link is on. */
async function settingsJson(account: Account, loginId: string) {
	const now = Date.now();
	const admin = account.role === "admin";
	const [members, invites, link] = await env.DB.batch([
		env.DB.prepare(`
			SELECT u.id, u.name, u.email, m.role, m.joined_at FROM account_members m JOIN users u ON u.id = m.login_id
			WHERE m.account_id = ? ORDER BY m.joined_at, u.id
		`).bind(account.id),
		env.DB.prepare("SELECT id, email, expires_at FROM account_invites WHERE account_id = ? AND token_hash IS NULL AND expires_at > ? ORDER BY created_at").bind(account.id, now),
		env.DB.prepare("SELECT expires_at FROM account_invites WHERE account_id = ? AND token_hash IS NOT NULL AND expires_at > ?").bind(account.id, now),
	]);
	const plan = planOf(account);
	const linkRow = link.results[0] as { expires_at: number } | undefined;
	return {
		id: account.id,
		name: account.name,
		plan: account.plan,
		role: account.role,
		seats: account.seats,
		minSeats: TEAM_MIN_SEATS,
		maxSeats: TEAM_MAX_SEATS,
		used: await usedBytes(account),
		limit: plan.storage,
		brand: savedBrand(account.brand_json),
		members: (members.results as { id: string; name: string | null; email: string; role: string; joined_at: number }[]).map((m) => ({
			id: m.id, name: displayName(m), email: m.email, role: m.role, joinedAt: m.joined_at, you: m.id === loginId,
		})),
		invites: admin ? (invites.results as { id: string; email: string; expires_at: number }[]).map((i) => ({ id: i.id, email: i.email, expiresAt: i.expires_at })) : [],
		link: admin && linkRow ? { expiresAt: linkRow.expires_at } : null,
	};
}

/** An open invite link's account, by the link's token. */
async function linkInvite(token: unknown): Promise<{ account_id: string; name: string; plan: string; seats: number } | null> {
	if (typeof token !== "string" || !/^[0-9A-Za-z]{32}$/.test(token)) return null;
	return env.DB.prepare(`
		SELECT i.account_id, a.name, a.plan, a.seats FROM account_invites i JOIN accounts a ON a.id = i.account_id
		WHERE i.token_hash = ? AND i.expires_at > ?
	`).bind(await sha256(token), Date.now()).first();
}

async function join(request: Request, accountId: string, loginId: string): Promise<void> {
	await env.DB.prepare("INSERT INTO account_members (account_id, login_id, role, joined_at) VALUES (?, ?, 'member', ?) ON CONFLICT DO NOTHING").bind(accountId, loginId, Date.now()).run();
	await useAccount(request, loginId, accountId);
}

const limited = async (request: Request) => !(await env.AUTH_LIMIT.limit({ key: clientIp(request) })).success;
const busy = (request: Request) => fail(request, 429, "Too many attempts. Wait a minute and try again.", { "Retry-After": "60" });

export async function accountRoute(request: Request, session: Session | null, path: string): Promise<Response> {
	const method = request.method;

	// Which account an invite link is for: answered signed out too, so the page can say what you'd join.
	if (method === "POST" && path === "/api/join/preview") {
		if (await limited(request)) return busy(request);
		const invite = await linkInvite((await body<{ token: string }>(request)).token);
		return invite ? json(request, { account: invite.name, member: !!session && !!(await env.DB.prepare("SELECT 1 FROM account_members WHERE account_id = ? AND login_id = ?").bind(invite.account_id, session.login.id).first()) }) : fail(request, 404, "This invite link has expired or was turned off. Ask for a new one.");
	}

	if (!session) return fail(request, 401, "Sign in first.");
	const { login } = session;

	if (method === "POST" && path === "/api/join") {
		if (await limited(request)) return busy(request);
		const invite = await linkInvite((await body<{ token: string }>(request)).token);
		if (!invite || invite.plan !== "team") return fail(request, 404, "This invite link has expired or was turned off. Ask for a new one.");
		const already = await env.DB.prepare("SELECT 1 FROM account_members WHERE account_id = ? AND login_id = ?").bind(invite.account_id, login.id).first();
		if (!already) {
			const taken = await seatsTaken(invite.account_id);
			if (taken.members + taken.invited >= invite.seats) return fail(request, 409, NO_SEATS);
		}
		await join(request, invite.account_id, login.id);
		return json(request, { id: invite.account_id });
	}

	const inviteAction = /^\/api\/invites\/([0-9A-Za-z]{22})\/(accept|decline)$/.exec(path);
	if (method === "POST" && inviteAction) {
		const [, id, action] = inviteAction;
		const invite = await env.DB.prepare("SELECT i.account_id, a.seats FROM account_invites i JOIN accounts a ON a.id = i.account_id WHERE i.id = ? AND i.email = ? AND i.token_hash IS NULL AND i.expires_at > ?")
			.bind(id, login.email.toLowerCase(), Date.now()).first<{ account_id: string; seats: number }>();
		if (!invite) return fail(request, 404, "This invitation has expired or was cancelled.");
		if (action === "accept") {
			// The invitation already holds a seat.
			if ((await seatsTaken(invite.account_id)).members >= invite.seats) return fail(request, 409, NO_SEATS);
			await join(request, invite.account_id, login.id);
		}
		await env.DB.prepare("DELETE FROM account_invites WHERE id = ?").bind(id).run();
		return json(request, action === "accept" ? { id: invite.account_id } : { ok: true });
	}

	if (method === "POST" && path === "/api/accounts") {
		if (await limited(request)) return busy(request);
		const b = await body<{ plan: string; name: string; seats: number }>(request);
		if (b.plan === "team") {
			const name = cleanTitle(b.name);
			if (!name) return fail(request, 400, "Enter a name for the account.");
			const seats = seatsValue(b.seats);
			if (seats === null) return fail(request, 400, `Choose ${TEAM_MIN_SEATS} to ${TEAM_MAX_SEATS} seats.`);
			const id = await createAccount(env.DB, login.id, name, "team", seats);
			await useAccount(request, login.id, id);
			return json(request, { id }, 201);
		}
		if (b.plan === "free") {
			// One Free or Pro account of your own per login.
			const own = await env.DB.prepare("SELECT 1 FROM account_members m JOIN accounts a ON a.id = m.account_id WHERE m.login_id = ? AND a.plan IN ('free', 'pro')").bind(login.id).first();
			if (own) return fail(request, 409, "You already have a Free or Pro account.");
			const id = await createAccount(env.DB, login.id, displayName(login), "free", 1);
			await useAccount(request, login.id, id);
			return json(request, { id }, 201);
		}
		return fail(request, 400, "Choose a plan.");
	}

	if (method === "POST" && path === "/api/account/switch") {
		const { id } = await body<{ id: string }>(request);
		const member = typeof id === "string" ? await env.DB.prepare("SELECT 1 FROM account_members WHERE account_id = ? AND login_id = ?").bind(id, login.id).first() : null;
		if (!member) return fail(request, 404, "You aren't in that account.");
		await useAccount(request, login.id, id as string);
		return json(request, { id });
	}

	const account = session.account;
	if (!account) return fail(request, 409, "Choose an account first.");
	const admin = account.role === "admin";
	const adminOnly = () => fail(request, 403, "Only the account's admins can do that.");

	if (path === "/api/account") {
		if (method === "GET") return json(request, await settingsJson(account, login.id));
		if (method === "PATCH") {
			if (!admin) return adminOnly();
			const b = await body<{ name: string; seats: number }>(request);
			const name = b.name === undefined ? null : cleanTitle(b.name);
			if (name === "") return fail(request, 400, "Enter a name for the account.");
			let seats: number | null = null;
			if (b.seats !== undefined) {
				if (account.plan !== "team") return fail(request, 400, ONE_SEAT);
				seats = seatsValue(b.seats);
				if (seats === null) return fail(request, 400, `Choose ${TEAM_MIN_SEATS} to ${TEAM_MAX_SEATS} seats.`);
				const taken = await seatsTaken(account.id);
				if (seats < taken.members + taken.invited) return fail(request, 409, `${taken.members + taken.invited} seats are in use (members and open invitations). Remove someone or cancel an invitation first.`);
			}
			await env.DB.prepare("UPDATE accounts SET name = COALESCE(?, name), seats = COALESCE(?, seats) WHERE id = ?").bind(name, seats, account.id).run();
			return json(request, await settingsJson({ ...account, name: name ?? account.name, seats: seats ?? account.seats }, login.id));
		}
		if (method === "DELETE") {
			if (!admin) return adminOnly();
			if (await limited(request)) return busy(request);
			const { name } = await body<{ name: string }>(request);
			if (typeof name !== "string" || name.trim().toLowerCase() !== account.name.trim().toLowerCase()) return fail(request, 403, "That name doesn't match this account.");
			await deleteAccountData(account.id);
			const next = await startingAccount(env.DB, login.id);
			await useAccount(request, login.id, next);
			return json(request, { next });
		}
	}

	if (method === "POST" && path === "/api/account/leave") {
		if (!(await removeMember(account.id, login.id))) return fail(request, 409, "You're the only member. Delete the account instead.");
		const next = await startingAccount(env.DB, login.id);
		await useAccount(request, login.id, next);
		return json(request, { next });
	}

	const member = /^\/api\/account\/members\/([0-9A-Za-z]{22})$/.exec(path);
	if (member && (method === "PATCH" || method === "DELETE")) {
		if (!admin) return adminOnly();
		const target = await env.DB.prepare("SELECT role FROM account_members WHERE account_id = ? AND login_id = ?").bind(account.id, member[1]).first<{ role: string }>();
		if (!target) return fail(request, 404, "That person isn't in this account.");
		if (method === "DELETE") {
			if (member[1] === login.id) return fail(request, 400, "To take yourself out, leave the account.");
			await removeMember(account.id, member[1]);
			return json(request, { ok: true });
		}
		const { role } = await body<{ role: string }>(request);
		if (role !== "admin" && role !== "member") return fail(request, 400, "The role is admin or member.");
		if (role === "member" && target.role === "admin") {
			const admins = await env.DB.prepare("SELECT COUNT(*) AS n FROM account_members WHERE account_id = ? AND role = 'admin'").bind(account.id).first<{ n: number }>();
			if ((admins?.n ?? 0) <= 1) return fail(request, 409, "An account needs at least one admin.");
		}
		await env.DB.prepare("UPDATE account_members SET role = ? WHERE account_id = ? AND login_id = ?").bind(role, account.id, member[1]).run();
		return json(request, { ok: true });
	}

	if (method === "POST" && path === "/api/account/invites") {
		if (!admin) return adminOnly();
		if (account.plan !== "team") return fail(request, 400, ONE_SEAT);
		if (await limited(request)) return busy(request);
		const raw = (await body<{ email: string }>(request)).email;
		const email = typeof raw === "string" ? raw.trim().toLowerCase() : "";
		if (!EMAIL.test(email)) return fail(request, 400, "Enter an email address.");
		const inAlready = await env.DB.prepare("SELECT 1 FROM account_members m JOIN users u ON u.id = m.login_id WHERE m.account_id = ? AND u.email = ?").bind(account.id, email).first();
		if (inAlready) return fail(request, 409, "That person is already in this account.");
		const now = Date.now();
		const open = await env.DB.prepare("SELECT id FROM account_invites WHERE account_id = ? AND email = ? AND token_hash IS NULL AND expires_at > ?").bind(account.id, email, now).first<{ id: string }>();
		if (open) {
			await env.DB.prepare("UPDATE account_invites SET expires_at = ?, invited_by = ? WHERE id = ?").bind(now + INVITE_DAYS * DAY, login.id, open.id).run();
			return json(request, { id: open.id });
		}
		const taken = await seatsTaken(account.id);
		if (taken.members + taken.invited >= account.seats) return fail(request, 409, "Every seat is taken. Add a seat first.");
		const id = randomId();
		await env.DB.batch([
			env.DB.prepare("DELETE FROM account_invites WHERE account_id = ? AND email = ?").bind(account.id, email),
			env.DB.prepare("INSERT INTO account_invites (id, account_id, email, invited_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)").bind(id, account.id, email, login.id, now, now + INVITE_DAYS * DAY),
		]);
		return json(request, { id }, 201);
	}

	const invite = /^\/api\/account\/invites\/([0-9A-Za-z]{22})$/.exec(path);
	if (method === "DELETE" && invite) {
		if (!admin) return adminOnly();
		const removed = await env.DB.prepare("DELETE FROM account_invites WHERE id = ? AND account_id = ? AND token_hash IS NULL").bind(invite[1], account.id).run();
		return removed.meta.changes ? json(request, { ok: true }) : fail(request, 404, "That invitation isn't open.");
	}

	if (path === "/api/account/link" && (method === "POST" || method === "DELETE")) {
		if (!admin) return adminOnly();
		if (account.plan !== "team") return fail(request, 400, ONE_SEAT);
		const off = env.DB.prepare("DELETE FROM account_invites WHERE account_id = ? AND token_hash IS NOT NULL").bind(account.id);
		if (method === "DELETE") {
			await off.run();
			return json(request, { ok: true });
		}
		// Only the link's SHA-256 is kept, so the link is shown once, here.
		const token = randomId(32);
		const now = Date.now();
		await env.DB.batch([
			off,
			env.DB.prepare("INSERT INTO account_invites (id, account_id, token_hash, invited_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)").bind(randomId(), account.id, await sha256(token), login.id, now, now + INVITE_DAYS * DAY),
		]);
		return json(request, { link: `${new URL(request.url).origin}/join#${token}`, expiresAt: now + INVITE_DAYS * DAY }, 201);
	}

	return fail(request, 404, "Not found.");
}
