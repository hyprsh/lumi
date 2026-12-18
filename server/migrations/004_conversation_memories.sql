-- Memories shown in a conversation (context block or tool result), with the text and tags as shown, one showing per
-- line. Unlike message_memories, an edit or retag does not remove a row, so a web search keeps asking before it sends
-- words the model saw (#57). Read only by that check; never shown or sent to the model.
CREATE TABLE conversation_memories (
  conversation_id INTEGER NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  memory_id INTEGER NOT NULL REFERENCES memories (id) ON DELETE CASCADE,
  shown TEXT NOT NULL,
  PRIMARY KEY (conversation_id, memory_id)
);
CREATE INDEX conversation_memories_memory ON conversation_memories (memory_id);

-- The memories still linked, with their text and tags as they are now.
INSERT INTO conversation_memories (conversation_id, memory_id, shown)
SELECT DISTINCT msg.conversation_id, m.id, replace(m.content, char(10), ' ')
  || coalesce(' ' || (SELECT group_concat(tag, ' ') FROM (SELECT tag FROM memory_tags WHERE memory_id = m.id ORDER BY tag)), '')
FROM message_memories l JOIN messages msg ON msg.id = l.message_id JOIN memories m ON m.id = l.memory_id;

-- An edit or retag before this migration erased a memory's links, so what an old conversation showed can't be
-- rebuilt: every sensitive memory its owner can see today (own or family) counts as shown. This over-asks in old
-- conversations only.
INSERT OR IGNORE INTO conversation_memories (conversation_id, memory_id, shown)
SELECT c.id, m.id, replace(m.content, char(10), ' ')
  || coalesce(' ' || (SELECT group_concat(tag, ' ') FROM (SELECT tag FROM memory_tags WHERE memory_id = m.id ORDER BY tag)), '')
FROM conversations c JOIN memories m ON m.sensitive = 1 AND (m.scope = 'family' OR m.owner_user_id = c.user_id);
