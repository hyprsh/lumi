-- Result URLs of a web search, the only ones besides the user's own that web_fetch may read.
CREATE TABLE message_urls (
  message_id INTEGER NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  PRIMARY KEY (message_id, url)
);
