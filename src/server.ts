import "dotenv/config";
import { z } from "zod";
import { makeDb } from "./db.js";
import { embedQuery, EMBEDDING_DIM } from "./embeddings.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

type ChunkRow = {
  id: number;
  repo: string;
  path: string;
  language: string;
  chunk_type: string;
  start_line: number;
  end_line: number;
  symbol_name: string | null;
  content: string;
  score: number;
};

function clamp(n: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, n));
}

function rrfFuse<T extends { id: number; path: string }>(
  vec: Array<T & { score: number }>,
  lex: Array<T & { score: number }>
): Array<T & { fusedScore: number; sources: string[] }> {
  const K = 60;
  const map = new Map<number, { item: T; fusedScore: number; sources: Set<string> }>();

  function add(arr: Array<T & { score: number }>, source: string) {
    arr.forEach((r, idx) => {
      const addScore = 1 / (K + idx + 1);
      const prev = map.get(r.id);
      if (!prev) {
        map.set(r.id, { item: r, fusedScore: addScore, sources: new Set([source]) });
      } else {
        prev.fusedScore += addScore;
        prev.sources.add(source);
      }
    });
  }

  add(vec, "vector");
  add(lex, "lexical");

  return Array.from(map.values())
    .map((v) => ({ ...v.item, fusedScore: v.fusedScore, sources: Array.from(v.sources) }))
    .sort((a, b) => b.fusedScore - a.fusedScore);
}

function sanitizePath(p: string): string {
  if (p.includes("..") || p.startsWith("/") || p.startsWith("\\")) throw new Error("Invalid path");
  return p.replace(/\\/g, "/");
}

function sliceByLines(content: string, startLine: number, endLine: number): string {
  const lines = content.split("\n");
  const s = clamp(startLine, 1, lines.length);
  const e = clamp(endLine, s, Math.min(lines.length, s + 2000));
  return lines.slice(s - 1, e).join("\n");
}

const SearchInput = z.object({
  query: z.string().min(1),
  repo: z.string().optional(),
  k: z.number().int().min(1).max(30).optional(),
  pathPrefix: z.string().optional(),
  excludePathPrefix: z.array(z.string()).optional(),
  language: z.array(z.string()).optional(),
  chunkType: z.array(z.string()).optional(),
  vecN: z.number().int().min(10).max(200).optional(),
  lexN: z.number().int().min(10).max(200).optional(),
  maxCharsPerChunk: z.number().int().min(500).max(12000).optional()
});

const SnippetInput = z.object({
  repo: z.string().optional(),
  path: z.string().min(1),
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1)
});

async function main() {
  const pg = await makeDb();

  const envRepo = process.env.DEFAULT_REPO ?? "default";

  const server = new McpServer({
    name: "code-retrieval-pgvector",
    version: "0.1.0",
  });

  server.tool(
    "search_code",
    "Hybrid code search (pgvector + full-text) returning grounded snippets with path:lines.",
    SearchInput.shape,
    async (input: z.infer<typeof SearchInput>) => {
      const repo = input.repo ?? envRepo;
      const k = clamp(input.k ?? 8, 1, 30);
      const vecN = clamp(input.vecN ?? 60, 10, 200);
      const lexN = clamp(input.lexN ?? 60, 10, 200);
      const maxCharsPerChunk = clamp(input.maxCharsPerChunk ?? 6000, 500, 12000);

      const emb = await embedQuery(input.query);
      if (emb.length !== EMBEDDING_DIM) {
        throw new Error(`Embedding dim mismatch: got ${emb.length}, expected ${EMBEDDING_DIM}`);
      }

      // filters for vector query (pgvector expects [1,2,3] format, not {1,2,3})
      const where: string[] = ["repo = $2", "embedding IS NOT NULL"];
      const params: any[] = [`[${emb.join(",")}]`, repo];
      let pIndex = 3;

      if (input.pathPrefix) {
        where.push(`path LIKE $${pIndex++}`);
        params.push(`${input.pathPrefix}%`);
      }
      if (input.excludePathPrefix?.length) {
        for (const ex of input.excludePathPrefix) {
          where.push(`path NOT LIKE $${pIndex++}`);
          params.push(`${ex}%`);
        }
      }
      if (input.language?.length) {
        where.push(`language = ANY($${pIndex++})`);
        params.push(input.language);
      }
      if (input.chunkType?.length) {
        where.push(`chunk_type = ANY($${pIndex++})`);
        params.push(input.chunkType);
      }

      const vecSql = `
        SELECT id, repo, path, language, chunk_type, start_line, end_line, symbol_name,
               content,
               1 - (embedding <=> $1::vector) AS score
        FROM code_chunks
        WHERE ${where.join(" AND ")}
        ORDER BY embedding <=> $1::vector
        LIMIT ${vecN};
      `;

      // filters for lexical query
      const lexWhere: string[] = [
        "repo = $1",
        "content_tsv @@ plainto_tsquery('simple', $2)"
      ];
      const lexParams: any[] = [repo, input.query];
      let lIndex = 3;

      if (input.pathPrefix) {
        lexWhere.push(`path LIKE $${lIndex++}`);
        lexParams.push(`${input.pathPrefix}%`);
      }
      if (input.excludePathPrefix?.length) {
        for (const ex of input.excludePathPrefix) {
          lexWhere.push(`path NOT LIKE $${lIndex++}`);
          lexParams.push(`${ex}%`);
        }
      }
      if (input.language?.length) {
        lexWhere.push(`language = ANY($${lIndex++})`);
        lexParams.push(input.language);
      }
      if (input.chunkType?.length) {
        lexWhere.push(`chunk_type = ANY($${lIndex++})`);
        lexParams.push(input.chunkType);
      }

      const lexSql = `
        SELECT id, repo, path, language, chunk_type, start_line, end_line, symbol_name,
               content,
               ts_rank_cd(content_tsv, plainto_tsquery('simple', $2)) AS score
        FROM code_chunks
        WHERE ${lexWhere.join(" AND ")}
        ORDER BY score DESC
        LIMIT ${lexN};
      `;

      const [vecRes, lexRes] = await Promise.all([
        pg.query<ChunkRow>(vecSql, params),
        pg.query<ChunkRow>(lexSql, lexParams),
      ]);

      const fused = rrfFuse(vecRes.rows, lexRes.rows);

      // per-file diversity
      const perFileCap = Number(process.env.PER_FILE_CAP ?? 2);
      const counts = new Map<string, number>();
      const selected: any[] = [];
      for (const c of fused) {
        const cnt = counts.get(c.path) ?? 0;
        if (cnt >= perFileCap && selected.length < k) continue;
        counts.set(c.path, cnt + 1);
        selected.push(c);
        if (selected.length >= k) break;
      }

      const results = selected.map((c: any) => ({
        id: c.id,
        path: c.path,
        language: c.language,
        chunkType: c.chunk_type,
        startLine: c.start_line,
        endLine: c.end_line,
        symbol: c.symbol_name,
        sources: c.sources,
        fusedScore: c.fusedScore,
        content: (c.content as string).slice(0, maxCharsPerChunk),
        cite: `${c.path}:${c.start_line}-${c.end_line}`
      }));

      return {
        content: [{
          type: "text",
          text: JSON.stringify({ repo, query: input.query, results }, null, 2)
        }]
      };
    }
  );

  server.tool(
    "get_snippet",
    "Fetch exact snippet (path + line-range) from indexed file content.",
    SnippetInput.shape,
    async (input: z.infer<typeof SnippetInput>) => {
      const repo = input.repo ?? envRepo;
      const p = sanitizePath(input.path);

      const res = await pg.query(
        "SELECT content, language FROM code_files WHERE repo=$1 AND path=$2",
        [repo, p]
      );
      if (res.rowCount !== 1) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({ repo, path: p, found: false }, null, 2)
          }]
        };
      }

      const content = res.rows[0].content as string;
      const lang = res.rows[0].language as string;
      const snippet = sliceByLines(content, input.startLine, input.endLine);

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            repo,
            path: p,
            language: lang,
            startLine: input.startLine,
            endLine: input.endLine,
            cite: `${p}:${input.startLine}-${input.endLine}`,
            content: snippet
          }, null, 2)
        }]
      };
    }
  );

  const IndexStatusInput = z.object({ repo: z.string().optional() });
  server.tool(
    "index_status",
    "Returns basic indexing status for a repo.",
    IndexStatusInput.shape,
    async (input: z.infer<typeof IndexStatusInput>) => {
      const repo = input.repo ?? envRepo;
      const res = await pg.query(
        "SELECT COUNT(*)::int AS chunks, MAX(updated_at) AS last_updated FROM code_chunks WHERE repo=$1",
        [repo]
      );
      return {
        content: [{
          type: "text",
          text: JSON.stringify({ repo, ...res.rows[0] }, null, 2)
        }]
      };
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);

  process.on("SIGINT", async () => {
    await pg.end();
    process.exit(0);
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
