-- A family memory keeps no author after its author was deleted (#76): owner_user_id may be null, but only for family.
-- SQLite cannot drop NOT NULL, so the table is rebuilt (runs with foreign keys off, see db.ts). Ids, rowids for the
-- index and the id sequence stay, so no id is reused.
CREATE TABLE memories_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL CHECK (scope IN ('family', 'user')),
  owner_user_id INTEGER REFERENCES users (id),
  content TEXT NOT NULL,
  previous_content TEXT,
  sensitive INTEGER NOT NULL DEFAULT 0 CHECK (sensitive IN (0, 1)),
  lang TEXT,
  embedding BLOB,
  embedding_model TEXT,
  source_message_id INTEGER REFERENCES messages (id) ON DELETE SET NULL,
  created_by TEXT NOT NULL CHECK (created_by IN ('user', 'tool', 'extractor')),
  updated_at INTEGER NOT NULL,
  suggested_scope TEXT CHECK (suggested_scope = 'family'),
  CHECK (scope = 'family' OR owner_user_id IS NOT NULL)
);
INSERT INTO memories_new (id, scope, owner_user_id, content, previous_content, sensitive, lang, embedding,
  embedding_model, source_message_id, created_by, updated_at, suggested_scope)
SELECT id, scope, owner_user_id, content, previous_content, sensitive, lang, embedding, embedding_model,
  source_message_id, created_by, updated_at, suggested_scope FROM memories;
DELETE FROM sqlite_sequence WHERE name = 'memories_new';
INSERT INTO sqlite_sequence (name, seq) SELECT 'memories_new', seq FROM sqlite_sequence WHERE name = 'memories';

DROP TRIGGER memories_fts_insert;
DROP TRIGGER memories_fts_update;
DROP TRIGGER memories_fts_delete;
DROP TABLE memories;
ALTER TABLE memories_new RENAME TO memories;
CREATE INDEX memories_owner ON memories (owner_user_id);

CREATE TRIGGER memories_fts_insert AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts (rowid, content, normalized) VALUES (new.id, new.content,
    lower(replace(replace(replace(replace(replace(replace(replace(replace(new.content, 'Ä', 'ae'), 'Ö', 'oe'), 'Ü', 'ue'), 'ä', 'ae'), 'ö', 'oe'), 'ü', 'ue'), 'ß', 'ss'), 'ẞ', 'ss')));
END;
CREATE TRIGGER memories_fts_update AFTER UPDATE OF content ON memories BEGIN
  DELETE FROM memories_fts WHERE rowid = old.id;
  INSERT INTO memories_fts (rowid, content, normalized) VALUES (new.id, new.content,
    lower(replace(replace(replace(replace(replace(replace(replace(replace(new.content, 'Ä', 'ae'), 'Ö', 'oe'), 'Ü', 'ue'), 'ä', 'ae'), 'ö', 'oe'), 'ü', 'ue'), 'ß', 'ss'), 'ẞ', 'ss')));
END;
CREATE TRIGGER memories_fts_delete AFTER DELETE ON memories BEGIN
  DELETE FROM memories_fts WHERE rowid = old.id;
END;
