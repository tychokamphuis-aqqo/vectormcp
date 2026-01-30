import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import fs from "node:fs/promises";

const execFileAsync = promisify(execFile);

export async function listGitTrackedFiles(repoRoot: string): Promise<string[]> {
  // Ensure repoRoot exists
  await fs.access(repoRoot);

  const { stdout } = await execFileAsync("git", ["-C", repoRoot, "ls-files", "-z"], {
    maxBuffer: 1024 * 1024 * 50
  });

  // split \0
  const files = stdout
    .split("\u0000")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((rel) => path.join(repoRoot, rel));

  return files;
}

export function gitIndexPath(repoRoot: string): string {
  return path.join(repoRoot, ".git", "index");
}
