-- Read recent documents in display order and stop at the MCP result limit.
-- The same index covers the live project counts and latest update times.
CREATE INDEX IF NOT EXISTS idx_documents_listing
  ON documents(deleted_at, updated_at DESC, created_at DESC, project_id);
