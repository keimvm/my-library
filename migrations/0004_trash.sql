-- My Library D1 migration 0004: trash (soft delete with 30-day retention).
-- deleted_at is NULL for live documents. Deleting from the console sets it; the Admin Worker's daily
-- Cron Trigger permanently removes rows (and their R2 objects) once deleted_at is older than 30 days.
-- Existing rows stay live (NULL), so this migration is backward-compatible.

ALTER TABLE documents ADD COLUMN deleted_at TEXT;

CREATE INDEX IF NOT EXISTS idx_documents_deleted
  ON documents(deleted_at);
