-- A NULL or outdated key identifies documents indexed by a previous Worker.
ALTER TABLE documents ADD COLUMN search_indexed_key TEXT;

ALTER TABLE documents ADD COLUMN search_retries INTEGER NOT NULL DEFAULT 0;

CREATE INDEX idx_documents_search_rebuild ON documents(search_retries, id)
  WHERE deleted_at IS NULL AND (search_indexed_key IS NOT r2_key OR search_meta = '');

-- The first part stays in documents.search_text. Only long documents need extra rows.
CREATE TABLE document_search_chunks (
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  part INTEGER NOT NULL,
  search_text TEXT NOT NULL,
  PRIMARY KEY (document_id, part)
);
