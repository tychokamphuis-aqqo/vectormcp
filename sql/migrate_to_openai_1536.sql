-- Migration: switch from Ollama (768 dims) to OpenAI text-embedding-3-small (1536 dims)
-- Run this before using EMBEDDING_PROVIDER=openai with text-embedding-3-small
--
-- WARNING: This truncates code_chunks. You must re-run the indexer after migration.

DROP INDEX IF EXISTS idx_code_chunks_embedding;
TRUNCATE code_chunks;
ALTER TABLE code_chunks ALTER COLUMN embedding TYPE vector(1536);
CREATE INDEX idx_code_chunks_embedding ON code_chunks USING ivfflat (embedding vector_cosine_ops) WITH (lists = 200);
