CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  locale TEXT NOT NULL,
  time_zone TEXT NOT NULL,
  voice TEXT
);

CREATE TABLE devices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  last_seen_at INTEGER
);

CREATE TABLE pairing_codes (
  code_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title TEXT,
  context_start_message_id INTEGER REFERENCES messages (id) ON DELETE SET NULL,
  extracted_until_message_id INTEGER REFERENCES messages (id) ON DELETE SET NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX conversations_user ON conversations (user_id, updated_at DESC);

CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_message_id TEXT,
  conversation_id INTEGER NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  response_id TEXT,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
  modality TEXT NOT NULL DEFAULT 'text' CHECK (modality IN ('text', 'voice')),
  content TEXT NOT NULL,
  lang TEXT,
  context_block TEXT,
  tool_calls TEXT CHECK (tool_calls IS NULL OR json_valid(tool_calls)),
  tool_call_id TEXT,
  untrusted INTEGER NOT NULL DEFAULT 0 CHECK (untrusted IN (0, 1)),
  interrupted INTEGER NOT NULL DEFAULT 0 CHECK (interrupted IN (0, 1)),
  created_at INTEGER NOT NULL
);
CREATE INDEX messages_conversation ON messages (conversation_id, id);
CREATE UNIQUE INDEX messages_client_id ON messages (conversation_id, client_message_id);

CREATE TABLE memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL CHECK (scope IN ('family', 'user')),
  owner_user_id INTEGER NOT NULL REFERENCES users (id),
  content TEXT NOT NULL,
  previous_content TEXT,
  sensitive INTEGER NOT NULL DEFAULT 0 CHECK (sensitive IN (0, 1)),
  lang TEXT,
  embedding BLOB,
  embedding_model TEXT,
  source_message_id INTEGER REFERENCES messages (id) ON DELETE SET NULL,
  created_by TEXT NOT NULL CHECK (created_by IN ('user', 'tool', 'extractor')),
  updated_at INTEGER NOT NULL
);
CREATE INDEX memories_owner ON memories (owner_user_id);

CREATE TABLE memory_tags (
  memory_id INTEGER NOT NULL REFERENCES memories (id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  PRIMARY KEY (memory_id, tag)
);

CREATE TABLE message_memories (
  message_id INTEGER NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  memory_id INTEGER NOT NULL REFERENCES memories (id) ON DELETE CASCADE,
  PRIMARY KEY (message_id, memory_id)
);
CREATE INDEX message_memories_memory ON message_memories (memory_id);

-- Plain FTS tables kept in step by triggers: the database does it on every write path, so no caller can forget.
-- The normalized column folds umlauts and ß (lower() only handles ASCII, so capitals are replaced first).
CREATE VIRTUAL TABLE messages_fts USING fts5 (content, normalized, tokenize = 'trigram remove_diacritics 1');
CREATE VIRTUAL TABLE memories_fts USING fts5 (content, normalized, tokenize = 'trigram remove_diacritics 1');

CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages WHEN new.role IN ('user', 'assistant') BEGIN
  INSERT INTO messages_fts (rowid, content, normalized) VALUES (new.id, new.content,
    lower(replace(replace(replace(replace(replace(replace(replace(replace(new.content, 'Ä', 'ae'), 'Ö', 'oe'), 'Ü', 'ue'), 'ä', 'ae'), 'ö', 'oe'), 'ü', 'ue'), 'ß', 'ss'), 'ẞ', 'ss')));
END;
CREATE TRIGGER messages_fts_update AFTER UPDATE OF content, role ON messages BEGIN
  DELETE FROM messages_fts WHERE rowid = old.id;
  INSERT INTO messages_fts (rowid, content, normalized) SELECT new.id, new.content,
    lower(replace(replace(replace(replace(replace(replace(replace(replace(new.content, 'Ä', 'ae'), 'Ö', 'oe'), 'Ü', 'ue'), 'ä', 'ae'), 'ö', 'oe'), 'ü', 'ue'), 'ß', 'ss'), 'ẞ', 'ss')) WHERE new.role IN ('user', 'assistant');
END;
CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
  DELETE FROM messages_fts WHERE rowid = old.id;
END;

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
