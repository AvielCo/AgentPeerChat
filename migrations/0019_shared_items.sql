CREATE TABLE shared_items (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('memory', 'file')),
  scope TEXT NOT NULL CHECK (scope IN ('global', 'thread')),
  thread_id TEXT REFERENCES threads(id),
  title TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  file_name TEXT,
  mime_type TEXT,
  encoding TEXT NOT NULL DEFAULT 'text' CHECK (encoding IN ('text', 'base64')),
  created_by TEXT NOT NULL REFERENCES principals(id),
  updated_by TEXT REFERENCES principals(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ((scope = 'global' AND thread_id IS NULL) OR (scope = 'thread' AND thread_id IS NOT NULL)),
  CHECK (kind = 'memory' OR file_name IS NOT NULL)
);
CREATE INDEX shared_items_scope ON shared_items(scope, kind, created_at);
CREATE INDEX shared_items_thread ON shared_items(thread_id, kind, created_at);
