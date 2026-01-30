import pLimit from "p-limit";
import { LRUCache } from "lru-cache";

/**
 * Embedding provider: ollama (default) or openai.
 *
 * Ollama (default):
 *   EMBEDDING_PROVIDER=ollama
 *   OLLAMA_BASE_URL=http://localhost:11434
 *   OLLAMA_EMBEDDING_MODEL=nomic-embed-text
 *   OLLAMA_MAX_INPUT_CHARS=1500 (truncate; raise if model has larger context)
 *   EMBEDDING_DIM=768 (schema uses vector(768))
 *
 * OpenAI text-embedding-3-small:
 *   EMBEDDING_PROVIDER=openai
 *   OPENAI_API_KEY=sk-...
 *   EMBEDDING_MODEL=text-embedding-3-small (default)
 *   EMBEDDING_DIM=1536 (default)
 *   Use sql/schema-openai.sql for fresh install, or sql/migrate_to_openai_1536.sql
 *   to migrate from Ollama (truncates chunks; re-run indexer after).
 */
export type EmbeddingProvider = "ollama" | "openai";

const PROVIDER = (process.env.EMBEDDING_PROVIDER ?? "ollama") as EmbeddingProvider;
const OLLAMA_BASE_URL = process.env.OLLAMA_BASE_URL ?? "http://localhost:11434";
const OLLAMA_MODEL = process.env.OLLAMA_EMBEDDING_MODEL ?? "nomic-embed-text";
// nomic-embed-text often loads with 2048 tokens; code ≈2 chars/token → ~1500 chars safe
const OLLAMA_MAX_INPUT_CHARS = Number(process.env.OLLAMA_MAX_INPUT_CHARS ?? 1500);

// OpenAI: only loaded when provider is openai
let openaiClient: InstanceType<typeof import("openai").default> | null = null;
async function getOpenAIClient() {
  if (!openaiClient) {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) throw new Error("OPENAI_API_KEY required when EMBEDDING_PROVIDER=openai");
    const { default: OpenAI } = await import("openai");
    openaiClient = new OpenAI({ apiKey });
  }
  return openaiClient;
}

// Dimensions: nomic-embed-text=768, text-embedding-3-small=1536
export const EMBEDDING_DIM =
  PROVIDER === "ollama"
    ? Number(process.env.EMBEDDING_DIM ?? 768)
    : Number(process.env.EMBEDDING_DIM ?? 1536);

const cache = new LRUCache<string, number[]>({
  max: Number(process.env.EMBEDDING_CACHE_MAX ?? 20000),
  ttl: Number(process.env.EMBEDDING_CACHE_TTL_MS ?? 1000 * 60 * 60), // 1h
});

const limit = pLimit(Number(process.env.EMBEDDING_CONCURRENCY ?? 3));

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function isRetryable(err: unknown) {
  const status = (err as { status?: number; response?: { status?: number } })?.status ?? (err as { response?: { status?: number } })?.response?.status;
  const code = (err as { code?: string })?.code;
  return status === 429 || (typeof status === "number" && status >= 500) || code === "ETIMEDOUT" || code === "ECONNRESET";
}

async function withRetry<T>(fn: () => Promise<T>, maxRetries = 5): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (e) {
      attempt++;
      if (attempt > maxRetries || !isRetryable(e)) throw e;
      const base = Math.min(4000, 250 * 2 ** (attempt - 1));
      const jitter = Math.floor(Math.random() * 250);
      await sleep(base + jitter);
    }
  }
}

async function embedOllama(text: string): Promise<number[]> {
  const trimmed = text.trim();
  if (!trimmed) return new Array(EMBEDDING_DIM).fill(0);

  const input = trimmed.length > OLLAMA_MAX_INPUT_CHARS
    ? trimmed.slice(0, OLLAMA_MAX_INPUT_CHARS)
    : trimmed;

  const res = await fetch(`${OLLAMA_BASE_URL}/api/embed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: OLLAMA_MODEL, input, truncate: true }),
  });

  let json: { embeddings?: number[][]; embedding?: number[]; error?: string } = {};
  try {
    json = (await res.json()) as { embeddings?: number[][]; embedding?: number[]; error?: string };
  } catch {
    json = {};
  }
  if (!res.ok) {
    const msg = json.error ?? res.statusText;
    throw new Error(`Ollama embeddings failed (${res.status}): ${msg}`);
  }
  const vecs = json.embeddings ?? (json.embedding ? [json.embedding] : []);
  return vecs[0] ?? [];
}

async function embedOpenAI(texts: string[]): Promise<number[][]> {
  const client = await getOpenAIClient();
  const model = process.env.EMBEDDING_MODEL ?? "text-embedding-3-small";
  const res = await client.embeddings.create({
    model,
    input: texts,
    encoding_format: "float",
  });
  return res.data.map((d) => d.embedding as number[]);
}

export async function embedBatch(texts: string[], cacheKeys?: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];

  const out: Array<number[] | null> = new Array(texts.length).fill(null);
  const toEmbed: string[] = [];
  const toEmbedIdx: number[] = [];

  for (let i = 0; i < texts.length; i++) {
    const key = cacheKeys?.[i];
    if (key) {
      const hit = cache.get(key);
      if (hit) {
        out[i] = hit;
        continue;
      }
    }
    toEmbed.push(texts[i]);
    toEmbedIdx.push(i);
  }

  if (toEmbed.length === 0) return out as number[][];

  if (PROVIDER === "openai") {
    const vecs = await limit(() =>
      withRetry(() => embedOpenAI(toEmbed))
    );
    for (let j = 0; j < vecs.length; j++) {
      const idx = toEmbedIdx[j];
      const vec = vecs[j];
      out[idx] = vec;
      const key = cacheKeys?.[idx];
      if (key) cache.set(key, vec);
    }
  } else {
    for (let j = 0; j < toEmbed.length; j++) {
      const t = toEmbed[j];
      const idx = toEmbedIdx[j];
      const vec = await limit(() => withRetry(() => embedOllama(t)));
      out[idx] = vec;
      const key = cacheKeys?.[idx];
      if (key) cache.set(key, vec);
    }
  }

  return out as number[][];
}

export async function embedQuery(text: string): Promise<number[]> {
  const [v] = await embedBatch([text]);
  return v;
}
