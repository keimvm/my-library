-- Stable keyset order for the timeline, trash, and individual project pages.
-- Include the filter columns so counts don't have to read the stored search text.
CREATE INDEX idx_documents_listing_page
  ON documents(deleted_at DESC, updated_at DESC, created_at DESC, id DESC,
               project_id, is_favorite, read_version_at);
CREATE INDEX idx_documents_project_page
  ON documents(project_id, deleted_at, updated_at DESC, created_at DESC, id DESC);

-- All three Workers advance this single row in the transaction that changes the list.
CREATE TABLE listing_revision (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL
);
INSERT INTO listing_revision (id, revision) VALUES (1, 0);
