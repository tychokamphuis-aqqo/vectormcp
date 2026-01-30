import crypto from "node:crypto";

export const MAX_CHUNK_CHARS = Number(process.env.MAX_CHUNK_CHARS ?? 6000);

export function sha256(s: string) {
  return crypto.createHash("sha256").update(s).digest("hex");
}

export function extToLang(relPath: string): string | null {
  if (relPath.endsWith(".php")) return "php";
  if (relPath.endsWith(".ts")) return "typescript";
  if (relPath.endsWith(".tsx")) return "tsx";
  if (relPath.endsWith(".js")) return "javascript";
  if (relPath.endsWith(".jsx")) return "javascript";
  if (relPath.endsWith(".py")) return "python";
  if (relPath.endsWith(".go")) return "go";
  if (relPath.endsWith(".java")) return "java";
  if (relPath.endsWith(".rb")) return "ruby";
  return null;
}

export type Chunk = {
  chunkType: string;
  symbol: string | null;
  startLine: number;
  endLine: number;
  content: string;
  chunkHash: string;
};

function sliceLines(lines: string[], s: number, e: number) {
  return lines.slice(s - 1, e).join("\n");
}

export function fastChunk(relPath: string, code: string): Chunk[] {
  const lang = extToLang(relPath) ?? "text";
  const lines = code.split("\n");
  const n = lines.length;

  const chunks: Chunk[] = [];

  // header chunk
  const headerEnd = Math.min(80, n);
  if (headerEnd >= 1) {
    const c = sliceLines(lines, 1, headerEnd).trim();
    if (c.length >= 40) {
      chunks.push({
        chunkType: "file_header",
        symbol: null,
        startLine: 1,
        endLine: headerEnd,
        content: c.slice(0, MAX_CHUNK_CHARS),
        chunkHash: sha256(c),
      });
    }
  }

  const boundaryRegexes: RegExp[] = [];
  if (lang === "python") {
    boundaryRegexes.push(/^(def)\s+([A-Za-z_]\w*)\s*\(/);
    boundaryRegexes.push(/^(class)\s+([A-Za-z_]\w*)\s*[:(]/);
  } else if (lang === "go") {
    boundaryRegexes.push(/^\s*func\s+([A-Za-z_]\w*)\s*\(/);
    boundaryRegexes.push(/^\s*type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/);
  } else if (lang === "php") {
    boundaryRegexes.push(/^\s*function\s+([A-Za-z_]\w*)\s*\(/);
    boundaryRegexes.push(/^\s*class\s+([A-Za-z_]\w*)\b/);
    boundaryRegexes.push(/^\s*interface\s+([A-Za-z_]\w*)\b/);
    boundaryRegexes.push(/^\s*trait\s+([A-Za-z_]\w*)\b/);
  } else {
    boundaryRegexes.push(/^\s*export\s+function\s+([A-Za-z_]\w*)\s*\(/);
    boundaryRegexes.push(/^\s*function\s+([A-Za-z_]\w*)\s*\(/);
    boundaryRegexes.push(/^\s*export\s+class\s+([A-Za-z_]\w*)\b/);
    boundaryRegexes.push(/^\s*class\s+([A-Za-z_]\w*)\b/);
    boundaryRegexes.push(/^\s*interface\s+([A-Za-z_]\w*)\b/);
    boundaryRegexes.push(/^\s*type\s+([A-Za-z_]\w*)\s*=/);
  }

  const starts: Array<{ line: number; symbol: string | null; type: string }> = [];
  for (let i = 1; i <= n; i++) {
    const line = lines[i - 1];
    for (const rx of boundaryRegexes) {
      const m = line.match(rx);
      if (m) {
        let sym: string | null = null;
        let typ = "function";

        if (lang === "python") {
          sym = m[2] ?? null;
          typ = m[1] === "class" ? "class" : "function";
        } else if (lang === "go") {
          sym = m[1] ?? null;
          typ = line.trim().startsWith("type ") ? "type" : "function";
        } else if (lang === "php") {
          sym = m[1] ?? null;
          if (line.includes("trait ")) typ = "trait";
          else if (line.includes("interface ")) typ = "interface";
          else if (line.includes("class ")) typ = "class";
          else typ = "function";
        } else {
          sym = m[1] ?? null;
          if (line.includes("class")) typ = "class";
          else if (line.includes("interface")) typ = "interface";
          else if (line.includes("type ")) typ = "type";
          else typ = "function";
        }

        starts.push({ line: i, symbol: sym, type: typ });
        break;
      }
    }
  }

  for (let i = 0; i < starts.length; i++) {
    const s = starts[i].line;
    const e = (i + 1 < starts.length) ? (starts[i + 1].line - 1) : n;
    if (e < s) continue;

    const content = sliceLines(lines, s, e).trim();
    if (content.length < 80) continue;

    chunks.push({
      chunkType: starts[i].type,
      symbol: starts[i].symbol,
      startLine: s,
      endLine: e,
      content: content.slice(0, MAX_CHUNK_CHARS),
      chunkHash: sha256(content),
    });
  }

  if (starts.length === 0) {
    // fallback rolling windows
    const window = 140;
    const step = 110;
    for (let s = 1; s <= n; s += step) {
      const e = Math.min(n, s + window - 1);
      const content = sliceLines(lines, s, e).trim();
      if (content.length < 80) continue;
      chunks.push({
        chunkType: "block",
        symbol: null,
        startLine: s,
        endLine: e,
        content: content.slice(0, MAX_CHUNK_CHARS),
        chunkHash: sha256(content),
      });
    }
  }

  return chunks;
}
