/**
 * Portable Parts Cloud: My parts (plan §7). Static page on Pages; data from /api/*.
 *
 * Upload (owner, 2026-12-14): an Upload button, or drop files anywhere on the page, brings up the
 * upload card. It takes either one .ppart.html file (its package is uploaded) or loose files (a
 * STEP and its prints), which are packed into a Portable Part first. Only package bytes are sent.
 */
import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import './cloud.css';
import { listParts, login, me, uploadPackage, type CloudFolder, type CloudMe, type CloudPart } from '../src/cloud/api';
import { makeCloudPartUrl } from '../src/cloud/config';
import { checkLooseFiles, fileTypeOf, keyOfPackage, packageFromPpartHtml, packLooseFiles } from '../src/cloud/pack';
import type { ThumbnailSource } from '../src/cloud/thumbnail';
import { downloadPartFile, EntryEditor, exportAllParts, expiringSoon, FolderPicker, formatDate, PartsIcon, PartsTable, untilDeletion, type Editing, type PartsSort } from './parts-list';
import { formatBytes, Header, planNote, resumeJoin } from './shell';

/** A .ppart.html (or older .PartView.html) file: any HTML file is read for its package. */
const isPpart = (f: File) => /\.html?$/i.test(f.name);

type Listing = Awaited<ReturnType<typeof listParts>>;

function PartsPage() {
  const [user, setUser] = useState<CloudMe | null>(null);
  const [list, setList] = useState<Listing | null>(null);
  const [error, setError] = useState('');
  const [flash, setFlash] = useState('');
  const [dropping, setDropping] = useState(false);
  const [pending, setPending] = useState<File[] | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<PartsSort>(() => {
    try {
      const saved = localStorage.getItem('pp-parts-sort');
      return saved === 'name' || saved === 'size' ? saved : 'updated';
    } catch {
      return 'updated';
    }
  });
  const picker = useRef<HTMLInputElement>(null);
  const depth = useRef(0);

  const reload = async () => {
    try {
      setList(await listParts());
      setUser(await me());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void login().then((m) => {
      // Signed out: the Cloud's landing page on the main site.
      if (!m) return location.replace('https://portable.parts/cloud');
      if (resumeJoin()) return;
      // No account chosen yet (or removed from it): the account chooser.
      if (!m.account) return location.replace('/accounts');
      setUser(m as CloudMe);
      void reload();
    });
  }, []);

  // Drop files anywhere on the page to bring up the upload card.
  useEffect(() => {
    const hasFiles = (e: DragEvent) => [...(e.dataTransfer?.types ?? [])].includes('Files');
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth.current++;
      setDropping(true);
    };
    const over = (e: DragEvent) => hasFiles(e) && e.preventDefault();
    const leave = () => {
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setDropping(false);
    };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth.current = 0;
      setDropping(false);
      const files = [...(e.dataTransfer?.files ?? [])];
      if (files.length) setPending(files);
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
    };
  }, []);

  if (!user) return <Header />;
  const folders = list?.folders ?? [];
  const used = list?.used ?? user.used;
  const limit = list?.limit ?? user.limit;
  const pct = Math.min(100, Math.round((used / limit) * 100));
  const barWidth = used > 0 ? Math.max(1, Math.min(100, (used / limit) * 100)) : 0;

  return (
    <>
      <Header me={user} wide />
      <main>
        <div class="wrap wide">
          <div class="heading">
            <h1>My parts</h1>
            <div class="head-actions">
              <button type="button" class="btn primary" onClick={() => picker.current?.click()} data-testid="upload-open">
                Upload
              </button>
              <a class="btn primary" href={makeCloudPartUrl()}>
                Make a Portable Part
              </a>
            </div>
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              accept=".html,.htm,.step,.stp,.pdf,.dxf,.png,.jpg,.jpeg,.webp,.gif"
              data-testid="upload-input"
              onChange={(e) => {
                const files = [...(e.currentTarget.files ?? [])];
                e.currentTarget.value = '';
                if (files.length) setPending(files);
              }}
            />
          </div>
          {flash && (
            <p class="flash" role="status">
              {flash}
            </p>
          )}
          {error && (
            <p class="error" role="alert">
              {error}
            </p>
          )}
          {list && <ExpiryWarning parts={list.parts} folders={folders} />}
          <div class="parts-layout">
            <aside class="parts-side" aria-label="Storage and settings">
              <section class="side-card usage" aria-label="Storage">
                <h2>Storage</h2>
                <p class="usage-figure">
                  <strong>{formatBytes(used)}</strong> <span>of {formatBytes(limit)}</span>
                </p>
                <svg class="bar" viewBox="0 0 100 8" preserveAspectRatio="none" role="img" aria-label={`${pct}% used`}>
                  <rect width="100" height="8" class="track" />
                  <rect width={barWidth} height="8" class="fill" />
                </svg>
                <p>{planNote(user)}</p>
              </section>
              <button type="button" class="side-card drop-card" onClick={() => picker.current?.click()} data-testid="drop-card">
                <PartsIcon name="part" />
                <strong>Add parts</strong>
                <span>Drop a .ppart.html, or a STEP with its prints, anywhere on this page. Or click to choose files.</span>
              </button>
              <a class="side-card settings-card" href="/settings" data-testid="settings-card">
                <strong>Account settings</strong>
                <span>Branding, {user.plan === 'team' ? 'members, ' : ''}downloading every part, and deleting the account.</span>
              </a>
            </aside>
            <section class="parts-main" aria-label="Parts">
              <div class="parts-toolbar">
                <input type="search" class="parts-search" placeholder="Search parts and projects" aria-label="Search parts and projects"
                  value={query} onInput={(e) => setQuery(e.currentTarget.value)} data-testid="parts-search" />
                <label class="parts-sort">
                  <span class="sr">Sort</span>
                  <select value={sort} aria-label="Sort parts" data-testid="parts-sort" onChange={(e) => {
                    const next = e.currentTarget.value as PartsSort;
                    setSort(next);
                    try { localStorage.setItem('pp-parts-sort', next); } catch { /* storage off */ }
                  }}>
                    <option value="updated">Newest first</option>
                    <option value="name">Name A–Z</option>
                    <option value="size">Largest first</option>
                  </select>
                </label>
                <button type="button" class="btn icon" title="New folder" aria-label="New folder" disabled={!list} onClick={() => setEditing({ kind: 'folder' })}>
                  <PartsIcon name="newFolder" />
                </button>
              </div>
              {list && (list.parts.length > 0 || folders.length > 0) ? (
                <PartsTable parts={list.parts} folders={folders} plan={user.plan} onEdit={setEditing} query={query} sort={sort} />
              ) : list ? (
                <div class="empty">
                  <h2>No parts yet</h2>
                  <p>Upload a .ppart.html file, or a STEP model with its prints, and it shows up here with its link. You can also drop files anywhere on this page.</p>
                </div>
              ) : null}
            </section>
          </div>
        </div>
      </main>
      <div class={`drop-veil ${dropping ? 'on' : ''}`} aria-hidden="true">
        Drop to upload
      </div>
      {pending && !editing && (
        <UploadCard
          files={pending}
          user={user}
          folders={folders}
          onClose={() => setPending(null)}
          onDone={(title) => {
            setPending(null);
            setFlash(`“${title}” is in your cloud.`);
            void reload();
          }}
        />
      )}
      {editing && (
        <EntryEditor
          editing={editing}
          folders={folders}
          accountBrand={user.brand ?? null}
          otherAccounts={user.accounts.filter((a) => a.id !== user.account.id)}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void reload();
          }}
        />
      )}
    </>
  );
}

function UploadCard({ files, user, folders, onClose, onDone }: { files: File[]; user: CloudMe; folders: CloudFolder[]; onClose: () => void; onDone: (title: string) => void }) {
  const pparts = files.filter(isPpart);
  const loose = files.filter((f) => !isPpart(f));
  const problems: string[] = [];
  if (pparts.length > 1) problems.push('Upload one .ppart.html file at a time.');
  if (pparts.length && loose.length) problems.push('Upload a .ppart.html file on its own, or a STEP model and its prints together.');
  if (!pparts.length) problems.push(...checkLooseFiles(loose, user.limits));
  const single = pparts.length === 1 && loose.length === 0;
  const fallbackTitle = single ? pparts[0].name.replace(/(\.ppart|\.partview)?\.html?$/i, '') : (loose.find((f) => /\.(step|stp)$/i.test(f.name)) ?? loose[0])?.name.replace(/\.[^.]+$/, '') ?? '';

  const [title, setTitle] = useState(fallbackTitle);
  const [visibility, setVis] = useState<'public' | 'private'>('private');
  const [folderId, setFolderId] = useState('');
  const [stage, setStage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !stage && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [stage]);

  const go = async () => {
    setError('');
    try {
      let bytes: Uint8Array;
      let key: string;
      let sources: ThumbnailSource[];
      let name = title.trim();
      if (single) {
        setStage('Reading the file…');
        const found = packageFromPpartHtml(await pparts[0].text());
        if (!found) throw new Error(`${pparts[0].name} doesn't contain a Portable Part.`);
        const info = await keyOfPackage(found.bytes, user.limits);
        bytes = found.bytes;
        key = info.key;
        sources = info.sources;
        name ||= info.title || found.title || fallbackTitle;
      } else {
        setStage('Packing…');
        const folder = folders.find((item) => item.id === folderId);
        const packed = await packLooseFiles(loose, name, folder?.brand ?? user.brand ?? undefined);
        bytes = packed.bytes;
        key = packed.key;
        name = packed.title;
        sources = loose.map((file) => ({ name: file.name, type: fileTypeOf(file.name)!, data: file }));
      }
      if (bytes.length > user.maxPart) throw new Error(`This part is ${formatBytes(bytes.length)} packed; parts can be up to ${formatBytes(user.maxPart)} on your plan.`);
      setStage('Making thumbnail…');
      const { partThumbnail } = await import('../src/cloud/thumbnail');
      const thumbnail = await partThumbnail(sources);
      setStage('Uploading…');
      await uploadPackage(bytes, name, visibility, key, { folderId, thumbnail });
      onDone(name);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStage('');
    }
  };

  return (
    <div class="backdrop" onClick={(e) => e.target === e.currentTarget && !stage && onClose()}>
      <div class="upload-card" role="dialog" aria-modal="true" aria-labelledby="upload-heading" data-testid="upload-card">
        <h2 id="upload-heading">{single ? 'Upload a Portable Part' : 'Make a Portable Part and upload it'}</h2>
        <ul class="files">
          {files.map((f) => (
            <li key={f.name}>
              <span>{f.name}</span>
              <small>{formatBytes(f.size)}</small>
            </li>
          ))}
        </ul>
        {problems.length > 0 ? (
          <ul class="problems" role="alert" data-testid="upload-problems">
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        ) : (
          <>
            {!single && <p class="hint">These files are packed into one Portable Part (model and prints together), then uploaded.</p>}
            <label>
              Title
              <input value={title} maxLength={120} onInput={(e) => setTitle(e.currentTarget.value)} data-testid="upload-title" />
            </label>
            {folders.length > 0 && <FolderPicker folders={folders} value={folderId} onChange={setFolderId} disabled={!!stage} />}
            <div class="choices" role="radiogroup" aria-label="Who can open it">
              {(
                [
                  ['private', 'Private', user.plan === 'team' ? `Only people in ${user.account.name}, signed in.` : 'Only you, signed in.'],
                  ['public', 'Public', 'Anyone with the link. Kept out of search engines.'],
                ] as const
              ).map(([v, label, note]) => (
                <label key={v} class={`choice ${visibility === v ? 'on' : ''}`}>
                  <input type="radio" name="vis" checked={visibility === v} onChange={() => setVis(v)} data-testid={`upload-${v}`} />
                  <span>
                    <strong>{label}</strong>
                    <small>{note}</small>
                  </span>
                </label>
              ))}
            </div>
            {user.plan !== 'pro' && <p class="hint">{user.plan === 'team' ? 'Team plan during the preview' : 'Free plan'}: this part is deleted 90 days after upload.</p>}
          </>
        )}
        {error && (
          <p class="error" role="alert" data-testid="upload-error">
            {error}
          </p>
        )}
        <div class="card-actions">
          <button type="button" class="btn" disabled={!!stage} onClick={onClose}>
            Cancel
          </button>
          {problems.length === 0 && (
            <button type="button" class="btn primary" disabled={!!stage} onClick={() => void go()} data-testid="upload-go">
              {stage || 'Upload'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

render(<PartsPage />, document.getElementById('root')!);

/**
 * Free files due for deletion within a week (owner, 2026-12-15: shown here instead of emailed). Lists
 * them with their dates and downloads them: one part as its file, several as a zip.
 */
function ExpiryWarning({ parts, folders }: { parts: CloudPart[]; folders: CloudFolder[] }) {
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const soon = expiringSoon(parts);
  if (!soon.length) return null;
  const one = soon.length === 1;
  async function save() {
    setError('');
    try {
      if (one) {
        setProgress('Preparing…');
        await downloadPartFile(soon[0], false);
      } else {
        await exportAllParts(soon, folders, (done, total) => setProgress(done < total ? `Packing ${done + 1} of ${total}…` : 'Making the zip…'), 'Portable Parts - parts due for deletion.zip');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setProgress('');
    }
  }
  return (
    <div class="expiry-warning" role="status" data-testid="expiry-warning">
      <div>
        <strong>{one ? 'A part will be deleted' : `${soon.length} parts will be deleted`} within 7 days.</strong>{' '}
        Free plan files are deleted 90 days after upload, and their links stop working. Download {one ? 'it' : 'them'} to keep a copy that opens offline.
        <ul>
          {soon.map((p) => <li key={p.id}>{p.title}: {formatDate(p.expiresAt!)} ({untilDeletion(p.expiresAt!)})</li>)}
        </ul>
        {error && <p class="error" role="alert">{error}</p>}
      </div>
      <button type="button" class="btn" disabled={!!progress} onClick={() => void save()} data-testid="download-expiring">
        {progress || (one ? 'Download it' : `Download these ${soon.length}`)}
      </button>
    </div>
  );
}
