-- ============================================================================
-- 002_document_search.sql — FTS5 index over converted document text.
--
-- One row per retrieval chunk. A chunk NEVER spans a page boundary, so the
-- `page` column is always an exact citation for every hit — that invariant is
-- what makes the summary evidence trustworthy.
--
-- FTS5 ships with the bundled SQLite (3.53.4): no new dependency, no service to
-- provision, works air-gapped. Deliberately not a vector store — see
-- documents/DOCUMENT_INGESTION.md §"Retrieval".
-- ============================================================================

CREATE VIRTUAL TABLE IF NOT EXISTS document_chunks USING fts5(
  text,
  chunk_id    UNINDEXED,
  document_id UNINDEXED,
  page        UNINDEXED,
  self_ref    UNINDEXED,
  kind        UNINDEXED,
  token_count UNINDEXED,
  tokenize = 'unicode61 remove_diacritics 2'
);
