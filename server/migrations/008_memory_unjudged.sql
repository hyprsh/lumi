-- 1 while a tool wrote the memory's text and the extractor has not yet judged whether it is sensitive (#134). The
-- extractor clears it. Existing memories stay 0: they are not judged again.
ALTER TABLE memories ADD COLUMN unjudged INTEGER NOT NULL DEFAULT 0 CHECK (unjudged IN (0, 1));
CREATE INDEX memories_unjudged ON memories (id) WHERE unjudged = 1;
