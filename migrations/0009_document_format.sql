ALTER TABLE documents ADD COLUMN format TEXT NOT NULL DEFAULT 'html'
  CHECK (format IN ('html', 'pdf'));
