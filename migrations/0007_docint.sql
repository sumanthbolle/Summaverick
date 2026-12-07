-- Document Intelligence (hosted product): firms, members, templates, jobs.
-- Document bytes, IRs and outputs live encrypted in R2 under docint/<org>/...;
-- these tables hold metadata and small JSON state only.

CREATE TABLE IF NOT EXISTS orgs (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  created_by    TEXT NOT NULL REFERENCES users(id),
  -- Retention for jobs after completion (days); never-completed jobs expire at created + 30 days.
  job_retention_days INTEGER NOT NULL DEFAULT 14
);

CREATE TABLE IF NOT EXISTS org_members (
  org_id        TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role          TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  added_at      INTEGER NOT NULL,
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_org_members_user ON org_members(user_id);

CREATE TABLE IF NOT EXISTS org_invites (
  token_hash    TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  email         TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  invited_by    TEXT NOT NULL,
  expires_at    INTEGER NOT NULL,
  accepted_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_org_invites_org ON org_invites(org_id);

-- A template being built: uploaded documents, AI suggestions, the reviewer's mapping.
CREATE TABLE IF NOT EXISTS di_drafts (
  id            TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  state_json    TEXT NOT NULL,           -- SessionSnapshot (fields, review items, document metadata)
  template_id   TEXT,                    -- set when this draft revises a saved template
  created_by    TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL         -- unfinished drafts are swept
);
CREATE INDEX IF NOT EXISTS idx_di_drafts_org ON di_drafts(org_id);
CREATE INDEX IF NOT EXISTS idx_di_drafts_expiry ON di_drafts(expires_at);

-- An approved, reusable template (kept until the firm deletes it). Versioned.
CREATE TABLE IF NOT EXISTS di_templates (
  id            TEXT NOT NULL,
  version       INTEGER NOT NULL,
  org_id        TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  description   TEXT,
  schema_json   TEXT NOT NULL,           -- approved fields with anchors, schemaVersion
  documents_json TEXT NOT NULL,          -- [{id, fileName, format, sha256}]
  approved_by   TEXT NOT NULL,
  approved_at   INTEGER NOT NULL,
  archived_at   INTEGER,
  PRIMARY KEY (id, version)
);
CREATE INDEX IF NOT EXISTS idx_di_templates_org ON di_templates(org_id);

-- One use of a template for one matter. Values and outputs are encrypted in R2.
CREATE TABLE IF NOT EXISTS di_jobs (
  id            TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  template_id   TEXT NOT NULL,
  template_version INTEGER NOT NULL,
  title         TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('draft', 'awaiting_client', 'in_review', 'approved', 'signing', 'completed', 'cancelled')),
  due_at        INTEGER,
  reviewer_id   TEXT,
  created_by    TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  completed_at  INTEGER,
  expires_at    INTEGER NOT NULL,
  reminded_at   INTEGER,
  outputs_json  TEXT                     -- [{id, name, mime, sha256, bytes, final}]
);
CREATE INDEX IF NOT EXISTS idx_di_jobs_org ON di_jobs(org_id, status);
CREATE INDEX IF NOT EXISTS idx_di_jobs_expiry ON di_jobs(expires_at);
CREATE INDEX IF NOT EXISTS idx_di_jobs_due ON di_jobs(due_at);

-- Public links: client questionnaire and signing. Only the token hash is stored.
CREATE TABLE IF NOT EXISTS di_links (
  token_hash    TEXT PRIMARY KEY,
  job_id        TEXT NOT NULL REFERENCES di_jobs(id) ON DELETE CASCADE,
  org_id        TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('questionnaire', 'signing')),
  email         TEXT,
  name          TEXT,
  field_keys_json TEXT,                  -- questionnaire: which fields the client may fill
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  used_at       INTEGER
);
CREATE INDEX IF NOT EXISTS idx_di_links_job ON di_links(job_id);

CREATE TABLE IF NOT EXISTS di_signatures (
  id            TEXT PRIMARY KEY,
  job_id        TEXT NOT NULL REFERENCES di_jobs(id) ON DELETE CASCADE,
  signer_name   TEXT NOT NULL,
  signer_email  TEXT NOT NULL,
  signed_at     INTEGER NOT NULL,
  ip_hash       TEXT NOT NULL,
  ua_hash       TEXT NOT NULL,
  document_sha256 TEXT NOT NULL,         -- hash of the exact package that was signed
  consent_text  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_di_signatures_job ON di_signatures(job_id);

-- Who did what (no document content).
CREATE TABLE IF NOT EXISTS di_audit (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id        TEXT NOT NULL,
  actor         TEXT NOT NULL,           -- user id, or 'client:<link>' / 'signer:<link>' / 'system'
  action        TEXT NOT NULL,
  target        TEXT,
  at            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_di_audit_org ON di_audit(org_id, at);
