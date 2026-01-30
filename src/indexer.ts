import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { Db } from "./db.js";
import { embedBatch, EMBEDDING_DIM } from "./embeddings.js";
import { extToLang, fastChunk, sha256 } from "./chunker.js";

export const MAX_FILE_BYTES = Number(process.env.MAX_FILE_BYTES ?? 2_000_000);

function isProbablyBinary(buf: Buffer) {
  return buf.includes(0);
}

function clamp(n: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, n));
}

function chunkKey(relPath: string, chunkType: string, symbol: string | null, start: number, end: number, chunkHash: string) {
  return sha256(`${relPath}:${chunkType}:${symbol ?? ""}:${start}-${end}:${chunkHash}`);
}

async function getExistingChunkEmbeddings(pg: Db, repo: string, relPath: string): Promise<Map<string, number[]>> {
  const res = await pg.query(
    "SELECT chunk_hash, embedding FROM code_chunks WHERE repo=$1 AND path=$2 AND embedding IS NOT NULL",
    [repo, relPath]
  );
  const map = new Map<string, number[]>();
  for (const r of res.rows as any[]) {
    map.set(r.chunk_hash, r.embedding);
  }
  return map;
}

export async function deleteFile(pg: Db, args: { repo: string; relPath: string }) {
  await pg.query("DELETE FROM code_chunks WHERE repo=$1 AND path=$2", [args.repo, args.relPath]);
  await pg.query("DELETE FROM code_files WHERE repo=$1 AND path=$2", [args.repo, args.relPath]);
}

export async function indexFile(pg: Db, args: { repo: string; repoRoot: string; absPath: string }) {
  const relPath = path.relative(args.repoRoot, args.absPath).replace(/\\/g, "/");
  const lang = extToLang(relPath);
  if (!lang) return;

  const stat = await fs.stat(args.absPath);
  if (stat.size > MAX_FILE_BYTES) {
    // policy: still index file header only to keep search usable
    // (we’ll just read and chunk normally; chunker already truncates content)
  }

  const buf = await fs.readFile(args.absPath);
  if (isProbablyBinary(buf)) return;

  const code = buf.toString("utf8");
  const fileHash = sha256(code);

  // Skip if file unchanged
  const prev = await pg.query(
    "SELECT file_hash FROM code_files WHERE repo=$1 AND path=$2",
    [args.repo, relPath]
  );
  if (prev.rowCount === 1 && prev.rows[0].file_hash === fileHash) return;

  const chunks = fastChunk(relPath, code);
  const existing = await getExistingChunkEmbeddings(pg, args.repo, relPath);

  // Determine which need embeddings
  const needIdx: number[] = [];
  const needTexts: string[] = [];
  const needKeys: string[] = [];

  const embeddings: Array<number[] | null> = new Array(chunks.length).fill(null);

  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    const hit = existing.get(c.chunkHash);
    if (hit) {
      embeddings[i] = hit;
    } else {
      needIdx.push(i);
      needTexts.push(c.content);
      needKeys.push(c.chunkHash); // cache key for in-process cache
    }
  }

  // Embed missing in batches
  const BATCH = Number(process.env.EMBEDDING_BATCH ?? 48);
  for (let i = 0; i < needTexts.length; i += BATCH) {
    const batchTexts = needTexts.slice(i, i + BATCH);
    const batchKeys = needKeys.slice(i, i + BATCH);
    const batchEmbs = await embedBatch(batchTexts, batchKeys);

    for (let j = 0; j < batchEmbs.length; j++) {
      const vec = batchEmbs[j];
      if (vec.length !== EMBEDDING_DIM) throw new Error("Embedding dim mismatch");
      const idx = needIdx[i + j];
      embeddings[idx] = vec;
    }
  }

  // Write transaction: update file, replace chunks
  await pg.query("BEGIN");
  try {
    await pg.query(
      `INSERT INTO code_files(repo,path,language,content,content_hash,file_hash,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,now())
       ON CONFLICT (repo,path) DO UPDATE
         SET language=EXCLUDED.language,
             content=EXCLUDED.content,
             content_hash=EXCLUDED.content_hash,
             file_hash=EXCLUDED.file_hash,
             updated_at=now()`,
      [args.repo, relPath, lang, code, sha256(code), fileHash]
    );

    // simplest + robust: delete old chunks for this file
    await pg.query("DELETE FROM code_chunks WHERE repo=$1 AND path=$2", [args.repo, relPath]);

    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      const emb = embeddings[i];
      if (!emb) continue; // should not happen

      const ck = chunkKey(relPath, c.chunkType, c.symbol, c.startLine, c.endLine, c.chunkHash);

      await pg.query(
        `INSERT INTO code_chunks(
           repo,path,language,chunk_type,start_line,end_line,
           symbol_name,content,content_hash,file_hash,chunk_hash,chunk_key,embedding,updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::vector,now())
         ON CONFLICT (repo,chunk_key) DO UPDATE
           SET content=EXCLUDED.content,
               content_hash=EXCLUDED.content_hash,
               file_hash=EXCLUDED.file_hash,
               chunk_hash=EXCLUDED.chunk_hash,
               embedding=EXCLUDED.embedding,
               updated_at=now()`,
        [
          args.repo,
          relPath,
          lang,
          c.chunkType,
          clamp(c.startLine, 1, 1_000_000),
          clamp(c.endLine, c.startLine, c.startLine + 20000),
          c.symbol,
          c.content,
          sha256(c.content),
          fileHash,
          c.chunkHash,
          ck,
          `[${emb.join(",")}]`,
        ]
      );
    }

    await pg.query("COMMIT");
  } catch (e) {
    await pg.query("ROLLBACK");
    throw e;
  }
}
