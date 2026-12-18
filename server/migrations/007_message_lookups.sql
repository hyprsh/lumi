-- Seeks for the extraction sweep, a conversation's last activity and a stored reply's segments.
CREATE INDEX messages_conversation_created_at ON messages (conversation_id, created_at);
CREATE INDEX messages_assistant_response ON messages (conversation_id, response_id)
  WHERE role = 'assistant' AND response_id IS NOT NULL;
