/** The cloud API (cloud/src/index.ts), with the visitor's session cookie. */
import { cloudOrigin } from './config';
import type { Brand } from '../branding/brand';

export type CloudPlan = 'free' | 'pro' | 'team';
export type CloudRole = 'admin' | 'member';

/** One of the accounts a login is in (owner, 2026-12-19): a login is a person, an account owns parts. */
export interface CloudAccount {
  id: string;
  name: string;
  plan: CloudPlan;
  role: CloudRole;
}

/** An invitation to the login's email, waiting for an answer. */
export interface CloudInvite {
  id: string;
  account: string;
  invitedBy: string | null;
}

/** The signed-in login: who it is, the account it's using (null until one is chosen), and the rest. */
export interface CloudLogin {
  signedIn: true;
  /** How the screens name the login: the name WorkOS gave, else the email. */
  username: string;
  email: string;
  account: (CloudAccount & { seats: number }) | null;
  accounts: CloudAccount[];
  invites: CloudInvite[];
}

/** A login using an account: the account's plan, storage and default branding. */
export interface CloudMe extends CloudLogin {
  account: CloudAccount & { seats: number };
  plan: CloudPlan;
  used: number;
  limit: number;
  maxPart: number;
  limits: { step: number; pdf: number; dxf: number; image: number };
  brand?: Brand | null;
}

export interface CloudSettings {
  id: string;
  name: string;
  plan: CloudPlan;
  role: CloudRole;
  seats: number;
  minSeats: number;
  maxSeats: number;
  used: number;
  limit: number;
  brand: Brand | null;
  members: { id: string; name: string; email: string; role: CloudRole; joinedAt: number; you: boolean }[];
  invites: { id: string; email: string; expiresAt: number }[];
  link: { expiresAt: number } | null;
}

interface CloudEntry {
  id: string;
  title: string;
}

/** A project. It has no privacy of its own: each part's decides (owner, 2026-12-15). */
export interface CloudFolder extends CloudEntry {
  brand?: Brand | null;
}

export interface CloudPart extends CloudEntry {
  visibility: 'public' | 'private';
  folderId?: string | null;
  hasThumbnail?: boolean;
  encrypted: boolean;
  bytes: number;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
  mine: boolean;
  /** In a Team account's list: who uploaded it (null once they've deleted their login). */
  uploadedBy?: string | null;
  /** The project's branding, when the part is in a project with its own; it wins over the part's (owner). */
  brand?: Brand | null;
  folderTitle?: string;
  /** The current version's SHA-256 (downloaded copies compare it to tell they're out of date). */
  sha?: string;
}

export class CloudError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

function base(): string {
  const o = cloudOrigin();
  if (!o) throw new CloudError("Portable Parts Cloud isn't available here.", 0);
  return o;
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  let r: Response;
  try {
    r = await fetch(base() + path, { ...init, credentials: 'include' });
  } catch {
    throw new CloudError("Couldn't reach Portable Parts Cloud. Check your connection.", 0);
  }
  if (!r.ok) {
    let msg = `Portable Parts Cloud answered ${r.status}.`;
    try {
      msg = ((await r.json()) as { error?: string }).error ?? msg;
    } catch {
      /* not JSON */
    }
    throw new CloudError(msg, r.status);
  }
  return (r.status === 204 ? undefined : await r.json()) as T;
}

const jsonInit = (method: string, data: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });

/** The signed-in login, or null (signed out, or the cloud can't be reached). */
export async function login(): Promise<CloudLogin | null> {
  try {
    return await call<CloudLogin>('/api/me');
  } catch {
    return null;
  }
}

/** The signed-in login with the account it's using, or null (signed out, no account chosen yet, or unreachable). */
export async function me(): Promise<CloudMe | null> {
  const m = await login();
  return m?.account ? (m as CloudMe) : null;
}

// Signing in is a plain form post to /api/auth/start (cloud-web/login.tsx): the browser goes to WorkOS and back.
export const logout = () => call<{ ok: true }>('/api/auth/logout', jsonInit('POST', {}));

export const listParts = () =>
  call<{ parts: CloudPart[]; folders: CloudFolder[]; used: number; limit: number; maxPart: number; limits: CloudMe['limits']; plan: CloudPlan }>('/api/parts');

export const cloudBranding = (folderId: string | null) =>
  call<{ brand: Brand | null }>('/api/branding' + (folderId ? '?folder=' + encodeURIComponent(folderId) : ''));
export const saveAccountBranding = (brand: Brand | null) => call<{ brand: Brand | null }>('/api/branding', jsonInit('PATCH', { brand }));

type FolderSettings = { title?: string; brand?: Brand | null; allParts?: CloudPart['visibility'] };
export const createFolder = (settings: FolderSettings) => call<CloudFolder>('/api/folders', jsonInit('POST', settings));
export const editFolder = (id: string, settings: FolderSettings) => call<CloudFolder>(`/api/folders/${id}`, jsonInit('PATCH', settings));
export const deleteFolder = (id: string) => call<{ ok: true }>(`/api/folders/${id}`, { method: 'DELETE' });
export const editPart = (id: string, settings: Pick<CloudPart, 'title' | 'visibility'> & { folderId: string | null }) =>
  call<CloudPart>(`/api/parts/${id}`, jsonInit('PATCH', settings));
export const deletePart = (id: string) => call<{ ok: true }>(`/api/parts/${id}`, { method: 'DELETE' });
export const partInfo = (id: string) => call<CloudPart>(`/api/parts/${id}`);
/** Move (keep false: same links) or copy (keep true: new links) a part or project to another of my accounts. */
export const transferEntry = (kind: 'part' | 'folder', id: string, to: string, keep: boolean) =>
  call<{ id: string; account: string }>(`/api/${kind === 'part' ? 'parts' : 'folders'}/${id}/transfer`, jsonInit('POST', { to, keep }));

/** Is content with this key already in my cloud? */
export async function lookup(key: string): Promise<{ id: string; link: string } | null> {
  try {
    return await call<{ id: string; link: string }>(`/api/parts/lookup?key=${key}`);
  } catch (err) {
    if (err instanceof CloudError && err.status === 404) return null;
    throw err;
  }
}

export function uploadPackage(bytes: Uint8Array, title: string, visibility: 'public' | 'private', contentKey: string, options: {
  folderId?: string | null;
  thumbnail?: Blob | null;
} = {}): Promise<{ id: string; link: string }> {
  const headers = new Headers({ 'X-Title': encodeURIComponent(title), 'X-Visibility': visibility, 'X-Content-Key': contentKey });
  if (options.folderId) headers.set('X-Folder-Id', options.folderId);
  let body: BodyInit = bytes as BodyInit;
  if (options.thumbnail) {
    const form = new FormData();
    form.set('package', new Blob([bytes as BlobPart]), 'part.ppart');
    form.set('thumbnail', options.thumbnail, 'thumbnail.jpg');
    body = form;
  } else {
    headers.set('Content-Type', 'application/octet-stream');
  }
  return call('/api/parts', {
    method: 'POST',
    headers,
    body,
  });
}

/** Save edits under the same link: a new version becomes current (owner, 2026-12-15). */
export function savePartVersion(id: string, bytes: Uint8Array, contentKey: string, thumbnail?: Blob | null, session?: string): Promise<{ id: string; version: number; link: string }> {
  const headers = new Headers({ 'X-Content-Key': contentKey });
  // Saves from one editing session update that session's version (autosave).
  if (session) headers.set('X-Save-Session', session);
  let body: BodyInit = bytes as BodyInit;
  if (thumbnail) {
    const form = new FormData();
    form.set('package', new Blob([bytes as BlobPart]), 'part.ppart');
    form.set('thumbnail', thumbnail, 'thumbnail.jpg');
    body = form;
  } else {
    headers.set('Content-Type', 'application/octet-stream');
  }
  return call(`/api/parts/${id}`, { method: 'PUT', headers, body });
}

export interface CloudVersion { n: number; bytes: number; kept: boolean; createdAt: number; current: boolean }
/** Deletes the login (its email confirms it); accounts left with nobody in them are deleted too. */
export const deleteLogin = (email: string) => call<{ ok: true }>('/api/me', jsonInit('DELETE', { email }));

// Accounts, members and invitations (owner, 2026-12-19; cloud/src/accounts.ts).
export const switchAccount = (id: string) => call<{ id: string }>('/api/account/switch', jsonInit('POST', { id }));
export const createTeamAccount = (name: string, seats: number) => call<{ id: string }>('/api/accounts', jsonInit('POST', { plan: 'team', name, seats }));
export const createFreeAccount = () => call<{ id: string }>('/api/accounts', jsonInit('POST', { plan: 'free' }));
export const accountSettings = () => call<CloudSettings>('/api/account');
export const editAccount = (settings: { name?: string; seats?: number }) => call<CloudSettings>('/api/account', jsonInit('PATCH', settings));
/** Deletes the current account and its parts; its name confirms it. Answers the account now in use, if any. */
export const deleteAccount = (name: string) => call<{ next: string | null }>('/api/account', jsonInit('DELETE', { name }));
export const leaveAccount = () => call<{ next: string | null }>('/api/account/leave', jsonInit('POST', {}));
export const setMemberRole = (id: string, role: CloudRole) => call<{ ok: true }>(`/api/account/members/${id}`, jsonInit('PATCH', { role }));
export const removeMember = (id: string) => call<{ ok: true }>(`/api/account/members/${id}`, { method: 'DELETE' });
export const inviteEmail = (email: string) => call<{ id: string }>('/api/account/invites', jsonInit('POST', { email }));
export const cancelInvite = (id: string) => call<{ ok: true }>(`/api/account/invites/${id}`, { method: 'DELETE' });
export const makeInviteLink = () => call<{ link: string; expiresAt: number }>('/api/account/link', jsonInit('POST', {}));
export const turnOffInviteLink = () => call<{ ok: true }>('/api/account/link', { method: 'DELETE' });
export const answerInvite = (id: string, accept: boolean) => call<{ id?: string }>(`/api/invites/${id}/${accept ? 'accept' : 'decline'}`, jsonInit('POST', {}));
export const previewJoin = (token: string) => call<{ account: string; member: boolean }>('/api/join/preview', jsonInit('POST', { token }));
export const joinWithLink = (token: string) => call<{ id: string }>('/api/join', jsonInit('POST', { token }));

export const partVersions = (id: string) => call<{ current: number; keeps: number; versions: CloudVersion[] }>(`/api/parts/${id}/versions`);
export const restoreVersion = (id: string, n: number) => call<{ id: string; version: number; link: string }>(`/api/parts/${id}/versions/${n}/restore`, { method: 'POST' });
export const keepVersion = (id: string, n: number, keep: boolean) => call<{ ok: true }>(`/api/parts/${id}/versions/${n}/keep`, jsonInit('POST', { keep }));

export async function fetchPackage(id: string): Promise<Uint8Array> {
  let r: Response;
  try {
    r = await fetch(`${base()}/api/parts/${id}/package`, { credentials: 'include' });
  } catch {
    throw new CloudError("Couldn't reach Portable Parts Cloud. Check your connection.", 0);
  }
  if (!r.ok) throw new CloudError(r.status === 404 ? "This part doesn't exist, or it's private." : `Portable Parts Cloud answered ${r.status}.`, r.status);
  return new Uint8Array(await r.arrayBuffer());
}
