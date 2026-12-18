-- The extractor's suggestion to share a private memory with the family, until the owner shares or dismisses it.
ALTER TABLE memories ADD COLUMN suggested_scope TEXT CHECK (suggested_scope = 'family');
