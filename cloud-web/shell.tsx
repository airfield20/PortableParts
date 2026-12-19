/** The cloud screens' shared header, with the account switcher (owner, 2026-12-19). */
import { useEffect, useRef, useState } from 'preact/hooks';
import { logout, switchAccount, type CloudLogin, type CloudMe, type CloudPlan } from '../src/cloud/api';

const GB = 1_000_000_000;
export function formatBytes(n: number): string {
  if (n < 1000) return `${n} B`;
  if (n < 1_000_000) return `${Math.round(n / 1000)} KB`;
  if (n < GB) return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0)} MB`;
  return `${Number((n / GB).toFixed(2))} GB`;
}

/** The storage card's line about the plan. */
export function planNote(user: Pick<CloudMe, 'plan' | 'account'>): string {
  if (user.plan === 'pro') return 'Pro plan: 25 GB, files kept while your plan is active.';
  if (user.plan === 'team') return `Team plan: ${user.account.seats} seats, 1 GB each during the preview. Each file is deleted 90 days after upload.`;
  return 'Free plan: each file is deleted 90 days after you upload it. Pro keeps files and holds 25 GB, for $3.99 a month or $36 a year.';
}

export const PLAN_NAMES: Record<CloudPlan, string> = { free: 'Free', pro: 'Pro', team: 'Team' };

/** An invite link opened while signed out is kept here through sign-in (cloud-web/accounts.tsx). */
export const JOIN_KEY = 'pp-join';

/** Back from signing in with an invite link waiting: go and answer it. */
export function resumeJoin(): boolean {
  let token: string | null = null;
  try {
    token = sessionStorage.getItem(JOIN_KEY);
  } catch {
    /* storage off */
  }
  if (!token) return false;
  location.replace('/join#' + token);
  return true;
}

export async function signOut() {
  await logout().catch(() => undefined);
  location.replace('/login');
}

export function Header({ me, wide = false }: { me?: CloudLogin | null; wide?: boolean }) {
  return (
    <header class="top">
      <div class={wide ? 'wrap wide' : 'wrap'}>
        <a class="logo" href="/">
          <img src="/brand/logo.webp" width="30" height="30" alt="" />
          <span>
            Portable Parts <em>Cloud</em>
          </span>
        </a>
        {me && <Switcher me={me} />}
      </div>
    </header>
  );
}

/** The current account's name; its menu switches account, opens Account settings, or signs out. */
function Switcher({ me }: { me: CloudLogin }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const current = me.account;

  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('keydown', key);
    };
  }, [open]);

  async function use(id: string) {
    setError('');
    try {
      await switchAccount(id);
      location.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div class="switcher" ref={box}>
      <button type="button" class="btn switcher-button" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} data-testid="account-switcher" title={me.email}>
        <span class="switcher-name">{current ? current.name : me.username}</span>
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="m7 10 5 5 5-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /></svg>
      </button>
      {open && (
        <div class="switcher-menu" role="menu" data-testid="account-menu">
          <p class="switcher-who">Signed in as {me.email}</p>
          {me.accounts.map((a) => (
            <button key={a.id} type="button" role="menuitemradio" aria-checked={a.id === current?.id} class="switcher-item" onClick={() => (a.id === current?.id ? setOpen(false) : void use(a.id))} data-testid="switch-account">
              <span class="switcher-tick" aria-hidden="true">{a.id === current?.id ? '✓' : ''}</span>
              <span>
                <strong>{a.name}</strong>
                <small>{PLAN_NAMES[a.plan]}{a.plan === 'team' ? ` · ${a.role === 'admin' ? 'Admin' : 'Member'}` : ''}</small>
              </span>
            </button>
          ))}
          {error && <p class="error" role="alert">{error}</p>}
          <hr />
          {current && <a role="menuitem" class="switcher-item plain" href="/settings" data-testid="open-settings">Account settings</a>}
          {(me.invites.length > 0 || !current) && <a role="menuitem" class="switcher-item plain" href="/accounts">{me.invites.length ? `Invitations (${me.invites.length})` : 'Choose an account'}</a>}
          <button type="button" role="menuitem" class="switcher-item plain" onClick={() => void signOut()} data-testid="sign-out">Sign out</button>
        </div>
      )}
    </div>
  );
}
