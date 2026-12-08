-- Transform reliability: immutable data revisions, queue leases, residual-value
-- acknowledgements, per-source options (XLSX sheets) and isolated demo workspaces.

-- The active dataset is an immutable, revision-specific blob; this column is the pointer.
-- Updated only together with data_revision, in one conditional UPDATE.
ALTER TABLE tr_applications ADD COLUMN data_key TEXT;
-- Acknowledged residual-value findings: [{id, by, at}] (ids are hashes; no customer values).
ALTER TABLE tr_applications ADD COLUMN residual_ack_json TEXT;

-- Per-attachment options, e.g. which worksheets of a workbook to read.
ALTER TABLE tr_attachments ADD COLUMN options_json TEXT;

-- Lease and fencing for queue consumers.
ALTER TABLE tr_executions ADD COLUMN lease_owner TEXT;
ALTER TABLE tr_executions ADD COLUMN lease_until INTEGER;
ALTER TABLE tr_executions ADD COLUMN available_at INTEGER;

CREATE INDEX IF NOT EXISTS idx_tr_exec_recover ON tr_executions(status, lease_until);

-- Per-user synthetic demonstration workspace (never a shared firm).
ALTER TABLE orgs ADD COLUMN demo INTEGER NOT NULL DEFAULT 0;
