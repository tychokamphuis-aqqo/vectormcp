import "dotenv/config";
import chokidar, { FSWatcher } from "chokidar";
import path from "node:path";
import { makeDb } from "./db.js";
import { indexFile, deleteFile } from "./indexer.js";
import { listGitTrackedFiles, gitIndexPath } from "./gitTracked.js";

const REPO_ROOT = process.env.REPO_ROOT!;
const REPO = process.env.REPO_NAME ?? "default";

if (!REPO_ROOT) throw new Error("Missing REPO_ROOT");

class DebouncedQueue {
  private timers = new Map<string, NodeJS.Timeout>();
  private running = new Set<string>();
  constructor(private debounceMs: number) {}

  enqueue(key: string, job: () => Promise<void>) {
    const existing = this.timers.get(key);
    if (existing) clearTimeout(existing);

    this.timers.set(
      key,
      setTimeout(async () => {
        this.timers.delete(key);
        if (this.running.has(key)) return;
        this.running.add(key);
        try {
          await job();
        } finally {
          this.running.delete(key);
        }
      }, this.debounceMs)
    );
  }
}

async function main() {
  const pg = await makeDb();
  const q = new DebouncedQueue(Number(process.env.WATCH_DEBOUNCE_MS ?? 250));

  let watcher: FSWatcher | null = null;

  async function setWatchList() {
    const allFiles = await listGitTrackedFiles(REPO_ROOT);
    const files = allFiles.filter((f) => f.endsWith(".php"));

    // close old watcher
    if (watcher) await watcher.close();

    watcher = chokidar.watch(files, {
      ignoreInitial: false,
      persistent: true,
      awaitWriteFinish: {
        stabilityThreshold: 200,
        pollInterval: 50,
      },
    });

    watcher
      .on("add", (abs) => {
        q.enqueue(abs, async () => indexFile(pg, { repo: REPO, repoRoot: REPO_ROOT, absPath: abs }));
      })
      .on("change", (abs) => {
        q.enqueue(abs, async () => indexFile(pg, { repo: REPO, repoRoot: REPO_ROOT, absPath: abs }));
      })
      .on("unlink", (abs) => {
        const rel = path.relative(REPO_ROOT, abs).replace(/\\/g, "/");
        q.enqueue(abs, async () => deleteFile(pg, { repo: REPO, relPath: rel }));
      });

    console.log(`Watching ${files.length} git-tracked files in ${REPO_ROOT}`);
  }

  // initial
  await setWatchList();

  // refresh when git index changes (new tracked files / branch switch / checkout)
  const idxPath = gitIndexPath(REPO_ROOT);
  const gitWatcher = chokidar.watch(idxPath, {
    ignoreInitial: true,
    persistent: true,
  });

  const refreshQ = new DebouncedQueue(500);
  gitWatcher.on("change", () => {
    refreshQ.enqueue("git-index", async () => {
      console.log("git index changed; refreshing watch list...");
      await setWatchList();
    });
  });

  process.on("SIGINT", async () => {
    console.log("Shutting down watcher...");
    await gitWatcher.close();
    if (watcher) await watcher.close();
    await pg.end();
    process.exit(0);
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
