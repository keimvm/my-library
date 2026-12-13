-- My Library D1 migration 0002: MCP document metadata (summary, tags, source)
-- Backward-compatible with existing rows, Admin console, Viewer, and CLI workflows.

ALTER TABLE documents ADD COLUMN summary TEXT NOT NULL DEFAULT '';
ALTER TABLE documents ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE documents ADD COLUMN source TEXT;

CREATE TABLE IF NOT EXISTS document_tags (
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  tag_lower TEXT NOT NULL,
  PRIMARY KEY (document_id, tag_lower)
);

CREATE INDEX IF NOT EXISTS idx_document_tags_lower
  ON document_tags(tag_lower, document_id);
