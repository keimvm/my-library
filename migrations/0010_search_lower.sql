-- Keep the original spelling for snippets. Only parts that SQLite's ASCII LOWER
-- cannot fold need a second copy. A separate key detects writes by older Workers.
ALTER TABLE documents ADD COLUMN search_lower TEXT;
ALTER TABLE documents ADD COLUMN search_lower_key TEXT;
ALTER TABLE document_search_chunks ADD COLUMN search_lower TEXT;

CREATE INDEX idx_documents_search_lower_rebuild ON documents(search_retries, id)
  WHERE deleted_at IS NULL AND format = 'html'
    AND (search_lower_key IS NOT r2_key OR search_indexed_key IS NOT r2_key OR search_meta = '');
