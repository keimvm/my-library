-- My Library D1 initial schema

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  search_text TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  is_favorite INTEGER NOT NULL DEFAULT 0,
  is_pinned INTEGER NOT NULL DEFAULT 0,
  pinned_at TEXT,
  read_version_at TEXT,
  read_state_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_documents_project_updated
  ON documents(project_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_documents_updated
  ON documents(updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_documents_pinned
  ON documents(is_pinned, pinned_at DESC);

CREATE TABLE IF NOT EXISTS ingest_idempotency (
  idempotency_key TEXT PRIMARY KEY,
  document_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS r2_cleanup_queue (
  r2_key TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);
