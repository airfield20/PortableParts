/**
 * Live editing (owner, 2026-12-19, first step): people in the same Team account who have the same part
 * open see each other, and each other's callout and note changes as they happen. Nobody shares a
 * link for it: being in the account and having the part open is enough.
 *
 * One PartRoom (a Durable Object) per part. The Worker checks the session, the Team plan and that the
 * part belongs to the account (src/index.ts liveRoute), then hands the WebSocket here with who it is.
 * The room numbers each change, sends it to everyone else, and keeps the changes since the room
 * opened, so someone who joins (or reconnects) late catches up. Changes are whole-value edits (a
 * callout, a note), so replaying them over a saved copy that already has some of them is harmless.
 * When the last person leaves, the room forgets; each browser's autosave has the part by then.
 *
 * Messages are JSON:
 *   to a browser:   {t:"log", epoch, you, ops:[{seq, from, op}]}   on joining: every change so far
 *                   {t:"op", seq, from, op}                         someone else's change
 *                   {t:"ack", id, seq}                              your change, numbered
 *                   {t:"people", people:[{id, name}]}               who has the part open
 *   from a browser: {t:"op", id, op}
 *
 * WebSockets hibernate: an idle room costs nothing, and messages count at 1/20 of a request.
 */
import { DurableObject } from "cloudflare:workers";

/** The changes shared in this first step (the app's store actions). */
export const SHARED_ACTIONS = new Set(["callout/add", "callout/update", "callout/remove", "callout/move", "note/add", "note/update", "note/remove"]);
/** Changes kept for latecomers; older ones are dropped (everyone has saved them by then). */
const LOG_LIMIT = 2000;
/** The largest message a browser may send (a callout with its anchor is a few KB). */
const MAX_MESSAGE = 64 * 1024;

interface Who {
	id: string;
	name: string;
}

export class PartRoom extends DurableObject {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS ops (seq INTEGER PRIMARY KEY, sender TEXT NOT NULL, op TEXT NOT NULL)");
	}

	/** The Worker hands over a checked WebSocket upgrade, with the login in X-Live-* headers. */
	async fetch(request: Request): Promise<Response> {
		const id = request.headers.get("X-Live-Login") ?? "";
		const name = request.headers.get("X-Live-Name") ?? "";
		if (request.headers.get("Upgrade") !== "websocket" || !id) return new Response("Expected a WebSocket.", { status: 426 });
		const [client, server] = Object.values(new WebSocketPair());
		this.ctx.acceptWebSocket(server);
		server.serializeAttachment({ id, name } satisfies Who);
		const ops = this.ctx.storage.sql.exec<{ seq: number; sender: string; op: string }>("SELECT seq, sender, op FROM ops ORDER BY seq").toArray();
		server.send(JSON.stringify({ t: "log", epoch: await this.epoch(), you: id, ops: ops.map((o) => ({ seq: o.seq, from: o.sender, op: JSON.parse(o.op) })) }));
		this.sendPeople();
		return new Response(null, { status: 101, webSocket: client });
	}

	async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		if (typeof message !== "string" || message.length > MAX_MESSAGE) return;
		let data: { t?: unknown; id?: unknown; op?: { type?: unknown } };
		try {
			data = JSON.parse(message);
		} catch {
			return;
		}
		if (data.t !== "op" || !data.op || typeof data.op.type !== "string" || !SHARED_ACTIONS.has(data.op.type)) return;
		const who = ws.deserializeAttachment() as Who;
		const op = JSON.stringify(data.op);
		const seq = this.ctx.storage.sql.exec<{ seq: number }>("INSERT INTO ops (sender, op) VALUES (?, ?) RETURNING seq", who.id, op).one().seq;
		if (seq % 100 === 0) this.ctx.storage.sql.exec("DELETE FROM ops WHERE seq <= ?", seq - LOG_LIMIT);
		ws.send(JSON.stringify({ t: "ack", id: data.id, seq }));
		const out = `{"t":"op","seq":${seq},"from":${JSON.stringify(who.id)},"op":${op}}`;
		for (const other of this.ctx.getWebSockets()) if (other !== ws) other.send(out);
	}

	async webSocketClose(ws: WebSocket): Promise<void> {
		await this.left(ws);
	}

	async webSocketError(ws: WebSocket): Promise<void> {
		await this.left(ws);
	}

	private async left(ws: WebSocket): Promise<void> {
		const open = this.ctx.getWebSockets().filter((w) => w !== ws && w.readyState === WebSocket.OPEN);
		if (open.length) return this.sendPeople(ws);
		// Everyone has gone: start afresh next time (a new epoch tells a late reconnect to take the whole log).
		this.ctx.storage.sql.exec("DELETE FROM ops");
		await this.ctx.storage.put("epoch", crypto.randomUUID());
	}

	private async epoch(): Promise<string> {
		let epoch = await this.ctx.storage.get<string>("epoch");
		if (!epoch) {
			epoch = crypto.randomUUID();
			await this.ctx.storage.put("epoch", epoch);
		}
		return epoch;
	}

	/** Who has the part open, one entry per person (a person may have it open twice). */
	private sendPeople(leaving?: WebSocket): void {
		const sockets = this.ctx.getWebSockets().filter((w) => w !== leaving);
		const people = new Map<string, Who>();
		for (const w of sockets) {
			const who = w.deserializeAttachment() as Who | null;
			if (who) people.set(who.id, who);
		}
		const out = JSON.stringify({ t: "people", people: [...people.values()] });
		for (const w of sockets) {
			try {
				w.send(out);
			} catch {
				/* closing */
			}
		}
	}
}
