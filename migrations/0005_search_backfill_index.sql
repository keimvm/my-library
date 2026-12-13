-- My Library D1 migration 0005: partial index for the search normalization backfill.
-- Every keyword search first looks for rows still waiting for search_meta (migration 0003). Without
-- an index that check scans the whole documents table even after the backfill has finished; this
-- index holds only the pending rows, so it stays empty (and the check reads nothing) afterwards.

CREATE INDEX IF NOT EXISTS idx_documents_search_pending
  ON documents(id) WHERE search_meta = '';
