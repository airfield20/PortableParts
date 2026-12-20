/**
 * Live editing in the browser (owner, 2026-12-19, first step; the room is cloud/src/room.ts). When
 * someone in a Team account has one of the account's parts open on the Cloud, their callout and note
 * changes go to everyone else who has it open, and theirs come back.
 *
 * - Each shared change (an action in SHARED) is sent as it happens. Typing in a note, and dragging
 *   a balloon, send at most every 200 ms: later edits of the same thing replace earlier unsent ones.
 * - Changes from others are applied to the store as they are; they aren't sent back.
 * - Joining (and rejoining after a dropped connection) brings every change since the room opened.
 *   Changes are whole values, so replaying ones the saved copy already has changes nothing. Changes
 *   made while disconnected are sent when the connection returns.
 */
import type { Action } from '../store/state';
import { parseCallouts } from '../callouts/model';
import type { Store } from '../store/store';

const SHARED = new Set<Action['type']>(['callout/add', 'callout/update', 'callout/remove', 'callout/move', 'note/add', 'note/update', 'note/remove']);
const SEND_EVERY = 200;

export interface LivePerson {
  id: string;
  name: string;
}

export interface LiveStatus {
  state: 'connecting' | 'live' | 'offline';
  /** Everyone with the part open, you included. */
  people: LivePerson[];
  you: string | null;
}

/** What makes two unsent changes the same thing, so the later replaces the earlier. */
function sameThing(a: Action, b: Action): boolean {
  if (a.type === 'note/update' && b.type === 'note/update') return a.id === b.id;
  return a.type === 'callout/update' && b.type === 'callout/update' && a.id === b.id;
}

/**
 * Another browser's change, checked as a saved part's would be (parseCallouts): a bad change from
 * anyone in the account is dropped instead of breaking this page. A callout change becomes the whole
 * checked callout.
 */
function checked(op: Action, store: Store): Action | null {
  if (!op || typeof op !== 'object' || !SHARED.has(op.type)) return null;
  const callouts = store.getState().manifest.callouts ?? [];
  switch (op.type) {
    case 'callout/add': {
      const [c] = parseCallouts([op.callout]);
      return c ? { type: 'callout/add', callout: c } : null;
    }
    case 'callout/update': {
      const old = callouts.find((c) => c.id === op.id);
      if (!old || !op.patch || typeof op.patch !== 'object') return null;
      const [c] = parseCallouts([{ ...old, ...op.patch, id: old.id, n: old.n }]);
      if (!c) return null;
      const { id: _id, n: _n, ...patch } = c;
      return { type: 'callout/update', id: old.id, patch };
    }
    case 'callout/remove':
      return typeof op.id === 'string' ? op : null;
    case 'callout/move':
      return typeof op.id === 'string' && Number.isInteger(op.to) ? op : null;
    case 'note/add':
      return op.note && typeof op.note.id === 'string' && typeof op.note.text === 'string' ? { type: 'note/add', note: { id: op.note.id.slice(0, 40), text: op.note.text } } : null;
    case 'note/update':
      return typeof op.id === 'string' && typeof op.text === 'string' ? op : null;
    case 'note/remove':
      return typeof op.id === 'string' ? op : null;
    default:
      return null;
  }
}

export function startLive(partId: string, store: Store, onStatus: (status: LiveStatus) => void): () => void {
  let ws: WebSocket | null = null;
  let stopped = false;
  let applying = false;
  let epoch: string | null = null;
  let lastSeq = 0;
  let retry = 1000;
  let retryTimer = 0;
  let flushTimer = 0;
  let nextId = 0;
  /** Changes not yet confirmed by the room, oldest first. */
  let pending: { id: string; op: Action; sent: boolean }[] = [];
  let status: LiveStatus = { state: 'connecting', people: [], you: null };
  const set = (patch: Partial<LiveStatus>) => {
    status = { ...status, ...patch };
    onStatus(status);
  };

  const apply = (raw: Action) => {
    const op = checked(raw, store);
    if (!op) return;
    applying = true;
    try {
      store.dispatch(op);
    } finally {
      applying = false;
    }
  };

  const flush = () => {
    flushTimer = 0;
    if (ws?.readyState !== WebSocket.OPEN) return;
    for (const p of pending) {
      if (p.sent) continue;
      ws.send(JSON.stringify({ t: 'op', id: p.id, op: p.op }));
      p.sent = true;
    }
  };

  const stopObserving = store.observe((action) => {
    if (applying || !SHARED.has(action.type)) return;
    const last = pending[pending.length - 1];
    if (last && !last.sent && sameThing(last.op, action)) {
      // Merge into the unsent change: a callout's patches combine, a note's text is replaced.
      last.op = last.op.type === 'callout/update' && action.type === 'callout/update' ? { ...action, patch: { ...last.op.patch, ...action.patch } } : action;
    } else {
      pending.push({ id: `c${++nextId}`, op: action, sent: false });
    }
    if (!flushTimer) flushTimer = window.setTimeout(flush, SEND_EVERY);
  });

  const connect = () => {
    if (stopped) return;
    set({ state: status.state === 'live' ? 'connecting' : status.state });
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/parts/${partId}/live`;
    const socket = new WebSocket(url);
    ws = socket;
    socket.onmessage = (event) => {
      let msg: { t?: string; epoch?: string; you?: string; ops?: { seq: number; op: Action }[]; seq?: number; op?: Action; id?: string; people?: LivePerson[] };
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg.t === 'log') {
        // A new epoch means the room started afresh: take its whole log.
        if (msg.epoch !== epoch) lastSeq = 0;
        epoch = msg.epoch ?? null;
        for (const o of msg.ops ?? []) if (o.seq > lastSeq) apply(o.op);
        lastSeq = Math.max(lastSeq, ...(msg.ops ?? []).map((o) => o.seq));
        retry = 1000;
        // Anything sent before the connection dropped may not have arrived: send it again.
        for (const p of pending) p.sent = false;
        set({ state: 'live', you: msg.you ?? null });
        flush();
      } else if (msg.t === 'op' && msg.op && typeof msg.seq === 'number') {
        if (msg.seq > lastSeq) {
          lastSeq = msg.seq;
          apply(msg.op);
        }
      } else if (msg.t === 'ack' && typeof msg.seq === 'number') {
        lastSeq = Math.max(lastSeq, msg.seq);
        pending = pending.filter((p) => p.id !== msg.id);
      } else if (msg.t === 'people' && Array.isArray(msg.people)) {
        set({ people: msg.people });
      }
    };
    socket.onclose = () => {
      if (ws !== socket) return;
      ws = null;
      if (stopped) return;
      set({ state: 'offline', people: [] });
      retryTimer = window.setTimeout(connect, retry);
      retry = Math.min(retry * 2, 15_000);
    };
  };

  // Back online, or the tab shown again after sleeping: reconnect now.
  const wake = () => {
    if (!ws && !stopped) {
      clearTimeout(retryTimer);
      connect();
    }
  };
  window.addEventListener('online', wake);
  document.addEventListener('visibilitychange', wake);
  connect();

  return () => {
    stopped = true;
    stopObserving();
    clearTimeout(retryTimer);
    clearTimeout(flushTimer);
    window.removeEventListener('online', wake);
    document.removeEventListener('visibilitychange', wake);
    ws?.close();
  };
}
