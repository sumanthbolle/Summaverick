-- Summaverick Transform: one application per transaction.
-- Values, source files and generated files are encrypted blobs in R2 under
-- docint/<org>/apps/<application>/; these tables hold state and metadata only.

CREATE TABLE IF NOT EXISTS tr_applications (
  id              TEXT PRIMARY KEY,
  org_id          TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  title           TEXT NOT NULL,
  state           TEXT NOT NULL CHECK (state IN ('CREATED','PROCESSING','REVIEW','TEMPLATE_SELECTION','GENERATING','GENERATED','APPROVED','CLOSED_COMPLETE','FAILED','CANCELLED')),
  failed_stage    TEXT,
  data_revision   INTEGER NOT NULL DEFAULT 0,
  confirmed_revision INTEGER,
  selection_json  TEXT,                   -- [{templateId, version}]
  mappings_json   TEXT,                   -- {templateId: TransformMapDef}
  outputs_json    TEXT,                   -- [{id, templateId, version, name, mime, sha256, bytes, kind: draft|final, dataRevision, mapHash}]
  approval_json   TEXT,                   -- {by, at, dataRevision, items:[{templateId, version, mapHash, artifactId, sha256}]}
  options_json    TEXT,                   -- {useModel}
  created_by      TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  closed_at       INTEGER,
  receipt_ack_at  INTEGER,
  expires_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tr_app_org ON tr_applications(org_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_tr_app_expiry ON tr_applications(expires_at);

CREATE TABLE IF NOT EXISTS tr_attachments (
  id              TEXT PRIMARY KEY,
  application_id  TEXT NOT NULL REFERENCES tr_applications(id) ON DELETE CASCADE,
  org_id          TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('source')),
  file_name       TEXT NOT NULL,
  format          TEXT NOT NULL,          -- docx | pdf | image | csv | json
  sha256          TEXT NOT NULL,
  bytes           INTEGER NOT NULL,
  result_json     TEXT,                   -- per-attachment retrieval status (no values)
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tr_att_app ON tr_attachments(application_id);

-- Durable, idempotent work: one row per logical job; the key includes every input version.
CREATE TABLE IF NOT EXISTS tr_executions (
  id              TEXT PRIMARY KEY,
  application_id  TEXT NOT NULL REFERENCES tr_applications(id) ON DELETE CASCADE,
  org_id          TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('retrieve','generate','finalise')),
  idem_key        TEXT NOT NULL UNIQUE,
  input_revision  INTEGER NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','superseded')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  error           TEXT,
  metrics_json    TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tr_exec_app ON tr_executions(application_id, status);

-- Reusable, approved mappings (no transaction values).
CREATE TABLE IF NOT EXISTS tr_maps (
  id              TEXT PRIMARY KEY,
  org_id          TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  template_id     TEXT NOT NULL,
  template_version INTEGER NOT NULL,
  source_fingerprint TEXT NOT NULL,
  map_json        TEXT NOT NULL,
  map_hash        TEXT NOT NULL,
  approved_by     TEXT NOT NULL,
  approved_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tr_maps_tpl ON tr_maps(org_id, template_id, approved_at);
