-- What a user message did to a memory last (saved, updated or shared), with the memory's updated_at after it and the
-- previous_content its event showed, so the message list shows the chip under the message that caused it and knows
-- whether it changed again since (#102).
CREATE TABLE memory_changes (
  message_id INTEGER NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  memory_id INTEGER NOT NULL REFERENCES memories (id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('saved', 'updated', 'shared')),
  updated_at INTEGER NOT NULL,
  previous_content TEXT,
  PRIMARY KEY (message_id, memory_id)
);
CREATE INDEX memory_changes_memory ON memory_changes (memory_id);

-- Existing memories count as saved by their source message, as the list showed them before. What happened to them
-- since can't be told, so their updated_at is 0, which no memory has: they always count as changed, and offer no Undo.
INSERT INTO memory_changes (message_id, memory_id, action, updated_at)
SELECT source_message_id, id, 'saved', 0 FROM memories WHERE source_message_id IS NOT NULL;

-- The `sources` events a web search or fetch sent, as a JSON array, for the call's stored result: a reopened chat shows
-- them. The stored result is the model's text, which can't be read back into titles and URLs without guessing.
CREATE TABLE message_sources (
  message_id INTEGER PRIMARY KEY REFERENCES messages (id) ON DELETE CASCADE,
  sources TEXT NOT NULL
);
