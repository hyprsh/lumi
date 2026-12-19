-- A memory written without the user's yes while untrusted content was in the context keeps that mark, so it is shown to
-- the model as untrusted content again (#103). `previous_untrusted` is the mark of `previous_content`, which an Undo
-- writes back. No memory before this was marked: who wrote one beside a web page can't be told now.
ALTER TABLE memories ADD COLUMN untrusted INTEGER NOT NULL DEFAULT 0 CHECK (untrusted IN (0, 1));
ALTER TABLE memories ADD COLUMN previous_untrusted INTEGER NOT NULL DEFAULT 0 CHECK (previous_untrusted IN (0, 1));
