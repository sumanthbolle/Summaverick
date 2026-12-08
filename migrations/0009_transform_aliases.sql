-- Canonical field aliases per firm: variant source names ("Company Registration
-- Number", "UEN", "Entity Number") learned to map to one template field key, so
-- future applications auto-map regardless of which source supplied the value.
CREATE TABLE IF NOT EXISTS tr_aliases (
  org_id        TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  target_key    TEXT NOT NULL,     -- normalised template field key
  source_norm   TEXT NOT NULL,     -- normalised source field key/label
  label         TEXT,              -- the source label as the user saw it
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (org_id, target_key, source_norm)
);
CREATE INDEX IF NOT EXISTS idx_tr_aliases_org ON tr_aliases(org_id);
