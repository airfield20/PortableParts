-- Accounts with several logins (owner, 2026-12-19). A login (the users table) is a person signed in
-- through WorkOS; an account owns parts and projects. One login can be in several accounts and picks
-- one at sign-in; a Team account has several logins (seats). Every existing user gets an account with
-- the same ID, so part owners and links stay exactly as they are.
--
-- Parts and folders are rebuilt so their owner is an account. The rebuild never drops a table that
-- another table still references with ON DELETE CASCADE (that would delete versions): the new tables
-- reference each other, the old ones are dropped from the bottom up, and the renames carry the
-- references along.

CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT 'free',          -- 'free' | 'pro' | 'team'
  seats INTEGER NOT NULL DEFAULT 1,           -- Team: logins it may have (2 to 10); Free and Pro: 1
  brand_json TEXT,                            -- default branding for new parts
  created_at INTEGER NOT NULL
);

CREATE TABLE account_members (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  login_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member',        -- 'admin' | 'member'
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, login_id)
);
CREATE INDEX account_members_login ON account_members(login_id);

-- An invitation by email (shown to that email's login at sign-in), or the account's invite link
-- (only the link's SHA-256 is kept). Both last 7 days.
CREATE TABLE account_invites (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  email TEXT,
  token_hash TEXT UNIQUE,
  invited_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX account_invites_account ON account_invites(account_id);
CREATE INDEX account_invites_email ON account_invites(email);

INSERT INTO accounts (id, name, plan, seats, brand_json, created_at)
  SELECT id, COALESCE(NULLIF(name, ''), email), plan, 1, brand_json, created_at FROM users;
INSERT INTO account_members (account_id, login_id, role, joined_at)
  SELECT id, id, 'admin', created_at FROM users;

-- The account a session is using, and the one a login used last (chosen first at the next sign-in).
ALTER TABLE sessions ADD COLUMN account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL;
UPDATE sessions SET account_id = user_id;
ALTER TABLE users ADD COLUMN last_account_id TEXT;
UPDATE users SET last_account_id = id;

CREATE TABLE folders_new (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('public', 'private')),
  brand_json TEXT
);
CREATE TABLE parts_new (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private',
  encrypted INTEGER NOT NULL DEFAULT 0,
  current_version INTEGER NOT NULL DEFAULT 1,
  bytes INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER,
  reminded_at INTEGER,
  deleted_at INTEGER,
  content_key TEXT,
  folder_id TEXT REFERENCES folders_new(id),
  uploaded_by TEXT REFERENCES users(id) ON DELETE SET NULL
);
CREATE TABLE versions_new (
  part_id TEXT NOT NULL REFERENCES parts_new(id) ON DELETE CASCADE,
  n INTEGER NOT NULL,
  r2_key TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  session TEXT,
  PRIMARY KEY (part_id, n)
);
CREATE TABLE part_thumbnails_new (
  part_id TEXT PRIMARY KEY REFERENCES parts_new(id) ON DELETE CASCADE,
  jpeg BLOB NOT NULL
);

INSERT INTO folders_new (id, owner_id, title, visibility, brand_json)
  SELECT id, owner_id, title, visibility, brand_json FROM folders;
INSERT INTO parts_new (id, owner_id, title, visibility, encrypted, current_version, bytes, created_at, updated_at, expires_at, reminded_at, deleted_at, content_key, folder_id, uploaded_by)
  SELECT id, owner_id, title, visibility, encrypted, current_version, bytes, created_at, updated_at, expires_at, reminded_at, deleted_at, content_key, folder_id, owner_id FROM parts;
INSERT INTO versions_new (part_id, n, r2_key, bytes, sha256, pinned, created_at, session)
  SELECT part_id, n, r2_key, bytes, sha256, pinned, created_at, session FROM versions;
INSERT INTO part_thumbnails_new (part_id, jpeg) SELECT part_id, jpeg FROM part_thumbnails;

DROP TABLE part_thumbnails;
DROP TABLE versions;
DROP TABLE parts;
DROP TABLE folders;
ALTER TABLE folders_new RENAME TO folders;
ALTER TABLE parts_new RENAME TO parts;
ALTER TABLE versions_new RENAME TO versions;
ALTER TABLE part_thumbnails_new RENAME TO part_thumbnails;

CREATE INDEX folders_owner ON folders(owner_id);
CREATE INDEX parts_owner ON parts(owner_id, deleted_at, updated_at);
CREATE INDEX parts_content ON parts(owner_id, content_key);
CREATE INDEX parts_folder ON parts(folder_id);

-- Plan and branding now belong to the account.
ALTER TABLE users DROP COLUMN plan;
ALTER TABLE users DROP COLUMN brand_json;
