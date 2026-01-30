-- Schema for OpenAI text-embedding-3-small (1536 dimensions)
-- Use this for fresh installs when EMBEDDING_PROVIDER=openai

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS code_files (
  id BIGSERIAL PRIMARY KEY,
  repo TEXT NOT NULL,
  path TEXT NOT NULL,
  language TEXT NOT NULL,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  file_hash TEXT NOT NULL,
  git_commit TEXT,
  git_modified_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE(repo, path)
);

CREATE TABLE IF NOT EXISTS code_chunks (
  id BIGSERIAL PRIMARY KEY,
  repo TEXT NOT NULL,
  path TEXT NOT NULL,
  language TEXT NOT NULL,
  chunk_type TEXT NOT NULL,
  start_line INT NOT NULL,
  end_line INT NOT NULL,

  symbol_name TEXT,

  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,

  file_hash TEXT NOT NULL,
  chunk_hash TEXT NOT NULL,
  chunk_key TEXT NOT NULL,

  git_commit TEXT,
  git_modified_at TIMESTAMPTZ,

  content_tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED,
  embedding vector(1536),

  updated_at TIMESTAMPTZ DEFAULT now(),

  UNIQUE(repo, chunk_key)
);

CREATE INDEX IF NOT EXISTS idx_code_chunks_repo_path ON code_chunks(repo, path);
CREATE INDEX IF NOT EXISTS idx_code_chunks_tsv ON code_chunks USING GIN(content_tsv);
CREATE INDEX IF NOT EXISTS idx_code_chunks_embedding ON code_chunks USING ivfflat (embedding vector_cosine_ops) WITH (lists = 200);
