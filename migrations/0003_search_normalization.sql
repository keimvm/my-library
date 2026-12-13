-- My Library D1 migration 0003: normalized search key for title + summary.
-- search_meta holds NFKC-normalized, lower-cased "title\nsummary" so searches match regardless of
-- full-width / half-width forms. Existing rows keep '' until the Worker backfills them on the next
-- search (NFKC is not available in SQLite), which also normalizes their legacy search_text.

ALTER TABLE documents ADD COLUMN search_meta TEXT NOT NULL DEFAULT '';
