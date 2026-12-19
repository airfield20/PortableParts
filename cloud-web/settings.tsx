/**
 * Portable Parts Cloud: Account settings (owner, 2026-12-19), for the account in use: its name, plan,
 * storage and seats; default branding; members and invitations (Team); downloading every part; leaving
 * or deleting it. Then the login's own part: its accounts, Create a Team account, Delete my login.
 */
import { render, type ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import './cloud.css';
import {
  accountSettings, cancelInvite, createTeamAccount, deleteAccount, deleteLogin, editAccount, inviteEmail, leaveAccount, listParts, login,
  makeInviteLink, removeMember, setMemberRole, switchAccount, turnOffInviteLink, type CloudLogin, type CloudMe, type CloudRole, type CloudSettings,
} from '../src/cloud/api';
import { copyText } from '../src/share/clipboard';
import { AccountBrandingDialog } from './branding';
import { EXPORT_VIEWER_BYTES, exportAllParts, formatDate } from './parts-list';
import { formatBytes, Header, PLAN_NAMES, planNote, resumeJoin } from './shell';

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function SettingsPage() {
  const [me, setMe] = useState<CloudMe | null>(null);
  const [settings, setSettings] = useState<CloudSettings | null>(null);
  const [error, setError] = useState('');

  const reload = async () => {
    try {
      setSettings(await accountSettings());
    } catch (err) {
      setError(message(err));
    }
  };
  useEffect(() => {
    void login().then((m) => {
      if (!m) return location.replace('https://portable.parts/cloud');
      if (resumeJoin()) return;
      if (!m.account) return location.replace('/accounts');
      setMe(m as CloudMe);
      void reload();
    });
  }, []);

  if (!me || !settings) return <><Header me={me} />{error && <main><div class="wrap"><p class="error" role="alert">{error}</p></div></main>}</>;
  const admin = settings.role === 'admin';
  const team = settings.plan === 'team';
  return (
    <>
      <Header me={me} />
      <main>
        <div class="wrap settings">
          <p class="back"><a href="/">‹ My parts</a></p>
          <h1>Account settings</h1>
          <p class="lede">{settings.name} · {PLAN_NAMES[settings.plan]} plan{team ? ` · You're ${admin ? 'an admin' : 'a member'}` : ''}</p>
          {error && <p class="error" role="alert">{error}</p>}
          <AccountSection settings={settings} me={me} onSaved={setSettings} />
          <BrandingSection settings={settings} onSaved={(brand) => setSettings({ ...settings, brand })} />
          {team && <MembersSection settings={settings} onChanged={() => void reload()} />}
          <DownloadSection />
          <LeaveOrDelete settings={settings} />
          <LoginSection me={me} />
        </div>
      </main>
    </>
  );
}

function Section({ title, children, testId }: { title: string; children: ComponentChildren; testId?: string }) {
  return (
    <section class="settings-section" aria-label={title} data-testid={testId}>
      <h2>{title}</h2>
      {children}
    </section>
  );
}

/** Runs an action with a busy flag and an error line. */
function useAction() {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  async function run(key: string, work: () => Promise<unknown>): Promise<boolean> {
    setBusy(key);
    setError('');
    try {
      await work();
      return true;
    } catch (err) {
      setError(message(err));
      return false;
    } finally {
      setBusy('');
    }
  }
  return { busy, error, run };
}

function AccountSection({ settings, me, onSaved }: { settings: CloudSettings; me: CloudMe; onSaved: (s: CloudSettings) => void }) {
  const admin = settings.role === 'admin';
  const [name, setName] = useState(settings.name);
  const [seats, setSeats] = useState(settings.seats);
  const { busy, error, run } = useAction();
  const pct = Math.min(100, (settings.used / settings.limit) * 100);
  const save = (change: { name?: string; seats?: number }) =>
    void run('save', async () => {
      onSaved(await editAccount(change));
      if (change.name) location.reload(); // the switcher shows the new name
    });
  return (
    <Section title="Account" testId="settings-account">
      {admin ? (
        <form class="inline-form" onSubmit={(e) => { e.preventDefault(); if (name.trim() && name.trim() !== settings.name) save({ name: name.trim() }); }}>
          <label>
            Account name
            <input value={name} maxLength={120} onInput={(e) => setName(e.currentTarget.value)} data-testid="account-name" />
          </label>
          <button type="submit" class="btn" disabled={!!busy || !name.trim() || name.trim() === settings.name}>Rename</button>
        </form>
      ) : (
        <p>Name: <strong>{settings.name}</strong></p>
      )}
      <div class="usage">
        <p class="usage-figure"><strong>{formatBytes(settings.used)}</strong> <span>of {formatBytes(settings.limit)} used</span></p>
        <svg class="bar" viewBox="0 0 100 8" preserveAspectRatio="none" role="img" aria-label={`${Math.round(pct)}% used`}>
          <rect width="100" height="8" class="track" />
          <rect width={settings.used > 0 ? Math.max(1, pct) : 0} height="8" class="fill" />
        </svg>
        <p>{planNote({ plan: settings.plan, account: { ...me.account, seats: settings.seats } })}</p>
      </div>
      {settings.plan === 'team' && (admin ? (
        <form class="inline-form" onSubmit={(e) => { e.preventDefault(); if (seats !== settings.seats) save({ seats }); }}>
          <label>
            Seats ({settings.minSeats} to {settings.maxSeats})
            <input type="number" min={settings.minSeats} max={settings.maxSeats} value={seats} onInput={(e) => setSeats(Number(e.currentTarget.value))} data-testid="account-seats" />
          </label>
          <button type="submit" class="btn" disabled={!!busy || seats === settings.seats}>Change seats</button>
        </form>
      ) : (
        <p>{settings.seats} seats.</p>
      ))}
      {error && <p class="error" role="alert">{error}</p>}
    </Section>
  );
}

function BrandingSection({ settings, onSaved }: { settings: CloudSettings; onSaved: (brand: CloudSettings['brand']) => void }) {
  const [editing, setEditing] = useState(false);
  return (
    <Section title="Default branding">
      <p>The icon, title and theme for new parts. A project's own branding wins for the parts in it.</p>
      {settings.role === 'admin'
        ? <button type="button" class="btn" onClick={() => setEditing(true)} data-testid="edit-branding">Default branding</button>
        : <p class="hint">Only the account's admins change it.</p>}
      {editing && <AccountBrandingDialog initial={settings.brand} onClose={() => setEditing(false)} onSaved={(brand) => { onSaved(brand); setEditing(false); }} />}
    </Section>
  );
}

function MembersSection({ settings, onChanged }: { settings: CloudSettings; onChanged: () => void }) {
  const admin = settings.role === 'admin';
  const [email, setEmail] = useState('');
  const [link, setLink] = useState('');
  const [status, setStatus] = useState('');
  const { busy, error, run } = useAction();
  const taken = settings.members.length + settings.invites.length;
  const act = async (key: string, work: () => Promise<unknown>, done?: string) => {
    setStatus('');
    if (await run(key, work)) {
      if (done) setStatus(done);
      onChanged();
    }
  };
  return (
    <Section title="Members" testId="settings-members">
      <p>{taken} of {settings.seats} seats in use{settings.invites.length ? ', counting open invitations' : ''}. Everyone here can upload, edit and delete the account's parts. Admins also manage the account.</p>
      <ul class="member-list">
        {settings.members.map((m) => (
          <li key={m.id} data-testid="member">
            <span>
              <strong>{m.name}{m.you ? ' (you)' : ''}</strong>
              {m.name !== m.email && <small>{m.email}</small>}
            </span>
            {admin && !m.you ? (
              <span class="member-actions">
                <select aria-label={`Role of ${m.name}`} value={m.role} disabled={!!busy} onChange={(e) => void act(m.id, () => setMemberRole(m.id, e.currentTarget.value as CloudRole))} data-testid="member-role">
                  <option value="member">Member</option>
                  <option value="admin">Admin</option>
                </select>
                <button type="button" class="btn danger" disabled={!!busy} onClick={() => confirm(`Remove ${m.name} from ${settings.name}?`) && void act(m.id, () => removeMember(m.id))} data-testid="member-remove">Remove</button>
              </span>
            ) : (
              <span class="tag private">{m.role === 'admin' ? 'Admin' : 'Member'}</span>
            )}
          </li>
        ))}
        {settings.invites.map((i) => (
          <li key={i.id} data-testid="pending-invite">
            <span>
              <strong>{i.email}</strong>
              <small>Invited, until {formatDate(i.expiresAt)}. They see it when they sign in.</small>
            </span>
            <button type="button" class="btn" disabled={!!busy} onClick={() => void act(i.id, () => cancelInvite(i.id))}>Cancel</button>
          </li>
        ))}
      </ul>
      {admin && (
        <>
          <form class="inline-form" onSubmit={(e) => { e.preventDefault(); if (email.trim()) void act('invite', () => inviteEmail(email.trim()), `Invited ${email.trim()}.`).then(() => setEmail('')); }}>
            <label>
              Invite by email
              <input type="email" value={email} placeholder="name@example.com" onInput={(e) => setEmail(e.currentTarget.value)} data-testid="invite-email" />
            </label>
            <button type="submit" class="btn" disabled={!!busy || !email.trim() || taken >= settings.seats} data-testid="invite-send">Invite</button>
          </form>
          <div class="invite-link">
            <h3>Invite link</h3>
            {link ? (
              <label>
                Anyone with this link can join while a seat is free. It works for 7 days.
                <input readOnly value={link} onFocus={(e) => e.currentTarget.select()} data-testid="invite-link" />
              </label>
            ) : (
              <p>{settings.link ? `An invite link works until ${formatDate(settings.link.expiresAt)}. It's shown only once, so make a new one to copy it again.` : 'Make a link to send in a message. Anyone with it can join while a seat is free.'}</p>
            )}
            <div class="card-actions start">
              {link && <button type="button" class="btn primary" onClick={() => void copyText(link).then((ok) => setStatus(ok ? 'Link copied.' : 'Copy the selected link.'))}>Copy link</button>}
              <button type="button" class="btn" disabled={!!busy} onClick={() => void act('link', async () => setLink((await makeInviteLink()).link))} data-testid="make-link">
                {settings.link || link ? 'Make a new link' : 'Make an invite link'}
              </button>
              {(settings.link || link) && <button type="button" class="btn" disabled={!!busy} onClick={() => void act('off', async () => { await turnOffInviteLink(); setLink(''); }, 'The invite link is off.')}>Turn off</button>}
            </div>
          </div>
        </>
      )}
      {status && <p class="flash" role="status">{status}</p>}
      {error && <p class="error" role="alert">{error}</p>}
    </Section>
  );
}

function DownloadSection() {
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [list, setList] = useState<Awaited<ReturnType<typeof listParts>> | null>(null);
  useEffect(() => { void listParts().then(setList, (err) => setError(message(err))); }, []);
  const parts = list?.parts ?? [];
  async function downloadAll() {
    setError('');
    try {
      await exportAllParts(parts, list!.folders, (done, total) => setProgress(done < total ? `Packing ${done + 1} of ${total}…` : 'Making the zip…'));
    } catch (err) {
      setError(message(err));
    } finally {
      setProgress('');
    }
  }
  return (
    <Section title="Download all parts">
      <p>{parts.length ? `A zip of ${parts.length} ${parts.length === 1 ? 'part' : 'parts'}, about ${formatBytes(parts.reduce((n, p) => n + p.bytes + EXPORT_VIEWER_BYTES, 0))}, with a folder for each project. Each opens offline.` : 'There are no parts to download.'}</p>
      <button type="button" class="btn" disabled={!parts.length || !!progress} onClick={() => void downloadAll()} data-testid="download-all">{progress || 'Download all parts'}</button>
      {error && <p class="error" role="alert">{error}</p>}
    </Section>
  );
}

function LeaveOrDelete({ settings }: { settings: CloudSettings }) {
  const [deleting, setDeleting] = useState(false);
  const { busy, error, run } = useAction();
  const shared = settings.members.length > 1;
  const after = (next: string | null) => location.assign(next ? '/' : '/accounts');
  return (
    <Section title={shared ? 'Leave or delete' : 'Delete this account'}>
      {shared && (
        <>
          <p>Leave {settings.name}: its parts stay with the account.{settings.role === 'admin' && settings.members.filter((m) => m.role === 'admin').length === 1 ? ' You are its only admin, so the member who joined first becomes admin.' : ''}</p>
          <button type="button" class="btn" disabled={!!busy} onClick={() => confirm(`Leave ${settings.name}?`) && void run('leave', async () => after((await leaveAccount()).next))} data-testid="leave-account">Leave this account</button>
        </>
      )}
      {settings.role === 'admin' && (
        <>
          <p>Deleting {settings.name} deletes its parts, saved versions and projects{shared ? ' for everyone in it' : ''}. Their links stop working at once. This can't be undone.</p>
          <button type="button" class="btn danger" onClick={() => setDeleting(true)} data-testid="delete-account">Delete this account</button>
        </>
      )}
      {!shared && settings.role !== 'admin' && <p>Only an admin can delete this account.</p>}
      {error && <p class="error" role="alert">{error}</p>}
      {deleting && (
        <TypedConfirm
          heading={`Delete ${settings.name}?`}
          prompt={`Type the account's name, ${settings.name}, to confirm`}
          button="Delete this account"
          onClose={() => setDeleting(false)}
          onConfirm={async (typed) => after((await deleteAccount(typed)).next)}
        >
          <p>This permanently deletes the account, its parts, every saved version and all its projects{shared ? `, for all ${settings.members.length} people in it` : ''}. Download all parts first if you want to keep copies.</p>
        </TypedConfirm>
      )}
    </Section>
  );
}

function LoginSection({ me }: { me: CloudLogin }) {
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const { busy, error, run } = useAction();
  return (
    <Section title="Your login" testId="settings-login">
      <p>Signed in as <strong>{me.email}</strong>. One login can be in several accounts; switch between them from the menu at the top right.</p>
      <ul class="member-list">
        {me.accounts.map((a) => (
          <li key={a.id}>
            <span>
              <strong>{a.name}</strong>
              <small>{PLAN_NAMES[a.plan]} plan{a.plan === 'team' ? ` · ${a.role === 'admin' ? 'Admin' : 'Member'}` : ''}</small>
            </span>
            {a.id === me.account?.id
              ? <span class="tag public">In use</span>
              : <button type="button" class="btn" disabled={!!busy} onClick={() => void run(a.id, async () => { await switchAccount(a.id); location.reload(); })}>Switch</button>}
          </li>
        ))}
      </ul>
      <div class="card-actions start">
        <button type="button" class="btn" onClick={() => setCreating(true)} data-testid="create-team">Create a Team account</button>
        <button type="button" class="btn danger" onClick={() => setDeleting(true)} data-testid="delete-login">Delete my login</button>
      </div>
      {error && <p class="error" role="alert">{error}</p>}
      {creating && <CreateTeamDialog onClose={() => setCreating(false)} />}
      {deleting && (
        <TypedConfirm
          heading="Delete your login?"
          prompt={`Type your email, ${me.email}, to confirm`}
          button="Delete my login"
          inputType="email"
          onClose={() => setDeleting(false)}
          onConfirm={async (typed) => { await deleteLogin(typed); location.href = '/login'; }}
        >
          <p>You leave every account you're in. Accounts where you're the only member are deleted with their parts, saved versions and projects, and their links stop working at once. Accounts shared with others keep their parts. This can't be undone.</p>
        </TypedConfirm>
      )}
    </Section>
  );
}

function CreateTeamDialog({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState('');
  const [seats, setSeats] = useState(3);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { dialog.current?.showModal(); }, []);
  async function create() {
    setBusy(true);
    setError('');
    try {
      await createTeamAccount(name.trim(), seats);
      location.assign('/settings');
    } catch (err) {
      setError(message(err));
      setBusy(false);
    }
  }
  return (
    <dialog ref={dialog} class="entry-dialog upload-card" aria-labelledby="create-team-heading" onCancel={(e) => { e.preventDefault(); if (!busy) onClose(); }}>
      <form onSubmit={(e) => { e.preventDefault(); if (name.trim() && !busy) void create(); }}>
        <h2 id="create-team-heading">Create a Team account</h2>
        <p>A Team account has its own parts and projects, and several people sign in to it with their own logins. You'll be its admin. Free during the preview: 1 GB for each seat, and files are deleted 90 days after upload.</p>
        <label>
          Account name
          <input value={name} maxLength={120} placeholder="Acme Machining" required onInput={(e) => setName(e.currentTarget.value)} data-testid="team-name" />
        </label>
        <label>
          Seats (2 to 10, counting you)
          <input type="number" min={2} max={10} value={seats} onInput={(e) => setSeats(Number(e.currentTarget.value))} data-testid="team-seats" />
        </label>
        {error && <p class="error" role="alert">{error}</p>}
        <div class="card-actions">
          <button type="button" class="btn" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="submit" class="btn primary" disabled={busy || !name.trim()} data-testid="team-create">{busy ? 'Creating…' : 'Create account'}</button>
        </div>
      </form>
    </dialog>
  );
}

/** A dangerous action confirmed by typing a name or email. */
function TypedConfirm({ heading, prompt, button, inputType = 'text', children, onClose, onConfirm }: {
  heading: string;
  prompt: string;
  button: string;
  inputType?: string;
  children: ComponentChildren;
  onClose: () => void;
  onConfirm: (typed: string) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { dialog.current?.showModal(); }, []);
  async function confirmIt() {
    setBusy(true);
    setError('');
    try {
      await onConfirm(typed.trim());
    } catch (err) {
      setError(message(err));
      setBusy(false);
    }
  }
  return (
    <dialog ref={dialog} class="entry-dialog upload-card" aria-label={heading} onCancel={(e) => { e.preventDefault(); if (!busy) onClose(); }}>
      <form onSubmit={(e) => { e.preventDefault(); if (typed.trim() && !busy) void confirmIt(); }}>
        <h2>{heading}</h2>
        {children}
        <label>
          {prompt}
          <input type={inputType} autocomplete="off" spellcheck={false} required value={typed} disabled={busy} onInput={(e) => setTyped(e.currentTarget.value)} data-testid="confirm-typed" />
        </label>
        {error && <p class="error" role="alert">{error}</p>}
        <div class="card-actions">
          <button type="button" class="btn" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="submit" class="btn danger filled" disabled={busy || !typed.trim()} data-testid="confirm-delete">{busy ? 'Deleting…' : button}</button>
        </div>
      </form>
    </dialog>
  );
}

render(<SettingsPage />, document.getElementById('root')!);
