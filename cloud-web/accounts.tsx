/**
 * Portable Parts Cloud: Which account? (owner, 2026-12-19). Shown after sign-in when a login is in
 * several accounts or has invitations to answer, and when it has no account left.
 *
 * /join#<token> is an account's invite link. Signed in, it asks whether to join. Signed out, it keeps
 * the token in this tab (sessionStorage) through sign-in, and My parts or this page come back here.
 */
import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import './cloud.css';
import { answerInvite, createFreeAccount, joinWithLink, login, previewJoin, switchAccount, type CloudLogin } from '../src/cloud/api';
import { Header, JOIN_KEY, PLAN_NAMES, resumeJoin } from './shell';

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function forgetJoin() {
  try {
    sessionStorage.removeItem(JOIN_KEY);
  } catch {
    /* storage off */
  }
}

function AccountsPage() {
  const [me, setMe] = useState<CloudLogin | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  const load = async () => {
    const m = await login();
    if (!m) return location.replace('/login');
    setMe(m);
  };
  useEffect(() => {
    if (resumeJoin()) return;
    void load();
  }, []);

  async function act(key: string, work: () => Promise<unknown>, then: () => void) {
    setBusy(key);
    setError('');
    try {
      await work();
      then();
    } catch (err) {
      setError(message(err));
      setBusy('');
    }
  }
  const toParts = () => location.assign('/');

  if (!me) return <Header />;
  return (
    <>
      <Header me={me} />
      <main>
        <div class="wrap narrow">
          <h1>Which account?</h1>
          <p class="lede">Signed in as {me.email}.</p>
          {error && <p class="error" role="alert">{error}</p>}
          {me.invites.length > 0 && (
            <section class="choose-list" aria-label="Invitations">
              <h2>Invitations</h2>
              {me.invites.map((i) => (
                <div key={i.id} class="choose-item invite" data-testid="invite">
                  <span>
                    <strong>{i.account}</strong>
                    <small>{i.invitedBy ? `${i.invitedBy} invited you` : 'You were invited'}</small>
                  </span>
                  <span class="choose-actions">
                    <button type="button" class="btn" disabled={!!busy} onClick={() => void act(i.id + 'no', () => answerInvite(i.id, false), () => { setBusy(''); void load(); })}>Decline</button>
                    <button type="button" class="btn primary" disabled={!!busy} onClick={() => void act(i.id, () => answerInvite(i.id, true), toParts)} data-testid="invite-join">
                      {busy === i.id ? 'Joining…' : 'Join'}
                    </button>
                  </span>
                </div>
              ))}
            </section>
          )}
          {me.accounts.length > 0 && (
            <section class="choose-list" aria-label="Your accounts">
              {me.invites.length > 0 && <h2>Your accounts</h2>}
              {me.accounts.map((a) => (
                <button key={a.id} type="button" class="choose-item" disabled={!!busy} onClick={() => void act(a.id, () => switchAccount(a.id), toParts)} data-testid="choose-account">
                  <span>
                    <strong>{a.name}</strong>
                    <small>{PLAN_NAMES[a.plan]} plan{a.plan === 'team' ? ` · ${a.role === 'admin' ? 'Admin' : 'Member'}` : ''}</small>
                  </span>
                  <span class="choose-go" aria-hidden="true">{busy === a.id ? '…' : '›'}</span>
                </button>
              ))}
            </section>
          )}
          {me.accounts.length === 0 && (
            <div class="card">
              <p>You aren't in any account. Make a free one to upload parts{me.invites.length ? ', or join one you were invited to' : ''}.</p>
              <button type="button" class="btn primary" disabled={!!busy} onClick={() => void act('free', createFreeAccount, toParts)} data-testid="create-free">
                {busy === 'free' ? 'Making it…' : 'Create a free account'}
              </button>
            </div>
          )}
        </div>
      </main>
    </>
  );
}

/** /join#<token>: join the account an invite link is for. */
function JoinPage() {
  const token = location.hash.slice(1);
  const [me, setMe] = useState<CloudLogin | null | undefined>(undefined);
  const [account, setAccount] = useState('');
  const [member, setMember] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void (async () => {
      const m = await login();
      setMe(m);
      try {
        const found = await previewJoin(token);
        setAccount(found.account);
        setMember(found.member);
      } catch (err) {
        forgetJoin();
        setError(message(err));
      }
    })();
  }, []);

  function signIn() {
    try {
      sessionStorage.setItem(JOIN_KEY, token);
    } catch {
      /* storage off: sign in, then open the link again */
    }
    location.assign('/login');
  }

  async function join() {
    setBusy(true);
    setError('');
    try {
      await joinWithLink(token);
      forgetJoin();
      location.assign('/');
    } catch (err) {
      setError(message(err));
      setBusy(false);
    }
  }

  return (
    <>
      <Header me={me} />
      <main>
        <div class="wrap narrow">
          <h1>{account ? `Join ${account}?` : 'Join an account'}</h1>
          {error && <p class="error" role="alert" data-testid="join-error">{error}</p>}
          {account && (
            <div class="card">
              {member ? (
                <p>You're already in {account}.</p>
              ) : me ? (
                <p>You'll see {account}'s parts and can upload, edit and delete them. Switch between your accounts from the menu at the top right.</p>
              ) : (
                <p>Sign in or create an account, then come back here to join {account}.</p>
              )}
              <div class="card-actions">
                <a class="btn" href="/" onClick={forgetJoin}>Not now</a>
                {me ? (
                  <button type="button" class="btn primary" disabled={busy} onClick={() => void join()} data-testid="join-confirm">
                    {member ? `Open ${account}` : busy ? 'Joining…' : 'Join'}
                  </button>
                ) : me === null ? (
                  <button type="button" class="btn primary" onClick={signIn} data-testid="join-signin">Sign in to join</button>
                ) : null}
              </div>
            </div>
          )}
        </div>
      </main>
    </>
  );
}

render(location.pathname.startsWith('/join') ? <JoinPage /> : <AccountsPage />, document.getElementById('root')!);
