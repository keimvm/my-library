-- A document can be restored and trashed again without changing its content version.
ALTER TABLE documents ADD COLUMN trash_generation INTEGER NOT NULL DEFAULT 0;
