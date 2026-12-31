import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { mapWithConcurrency } from "@alook/shared/concurrency";
import { assertNoPageSecrets } from "./page-secret-scan.js";
import { archiveKeeps, createPageZip, foldedName, type PageZipInputEntry } from "./page-zip.js";

const PAGE_ARCHIVE_LIMITS = { compressed: 16 * 1024 * 1024, expanded: 32 * 1024 * 1024, files: 2000 } as const;

/**
 * Single source of truth for which relative paths inside a static HTML Page
 * directory are exposed to both archive packaging and local static preview.
 * Excludes hidden machine/repo files (.env, .git, _agent, .DS_Store) and any
 * node_modules tree.
 */
export function isAllowedPageRelativePath(relPath: string): boolean {
  const normalized = relPath.replace(/^\/+/, "");
  if (!normalized || normalized.includes("\\")) return false;
  const segments = normalized.split("/");
  if (segments.some(seg => !seg || seg === "." || seg === ".." || seg.toLowerCase() === "node_modules")) {
    return false;
  }
  return archiveKeeps(normalized) && archiveKeeps(foldedName(normalized));
}

const PAGE_READ_CONCURRENCY = 32;
const PAGE_READ_CHUNK_BYTES = 64 * 1024;

export async function readPageFileBounded(
  fullPath: string,
  expectedSize: number,
  budget: { remaining: number; aborted: boolean },
): Promise<Uint8Array> {
  if (budget.aborted) return new Uint8Array(0);
  const file = await open(fullPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    let buf = Buffer.allocUnsafe(Math.min(expectedSize + 1, Math.max(budget.remaining, 0) + 1));
    let off = 0;
    while (!budget.aborted) {
      const { bytesRead } = await file.read(buf, off, buf.length - off, null);
      if (bytesRead === 0) break;
      budget.remaining -= bytesRead;
      if (budget.remaining < 0) throw new Error("Page exceeds 32 MiB unpacked");
      total += bytesRead;
      off += bytesRead;
      if (off === buf.length) {
        chunks.push(buf);
        buf = Buffer.allocUnsafe(Math.min(PAGE_READ_CHUNK_BYTES, budget.remaining + 1));
        off = 0;
      }
    }
    if (off > 0) chunks.push(buf.subarray(0, off));
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  } catch (err) {
    budget.aborted = true;
    throw err;
  } finally {
    await file.close();
  }
}

export async function preparePageDirectory(directory: string, typeOverride?: "page" | "game") {
  const root = resolve(directory);
  if (!(await lstat(root)).isDirectory()) throw new Error("Page source must be a directory");
  let count = 0;
  let plannedExpanded = 0;
  const seen = new Set<string>();
  const plannedFiles: Array<{ path: string; fullPath: string; expectedSize: number }> = [];

  const walk = async (relative: string): Promise<void> => {
    for (const name of (await readdir(join(root, relative))).sort()) {
      const path = relative ? `${relative}/${name}` : name;
      if (name.toLowerCase() === "node_modules" || !archiveKeeps(path) || !archiveKeeps(foldedName(path))) continue;
      if (name.includes("\\")) throw new Error(`Invalid Page path: ${path}`);
      const fullPath = join(root, path);
      const info = await lstat(fullPath);
      if (info.isSymbolicLink()) throw new Error(`Page files cannot be symbolic links: ${path}`);
      if (info.isDirectory()) {
        await walk(path);
        continue;
      }
      if (!info.isFile()) throw new Error(`Page holds a non-file entry: ${path}`);
      if (++count > PAGE_ARCHIVE_LIMITS.files) throw new Error("Page exceeds 2000 files");
      const key = foldedName(path);
      if (seen.has(key)) throw new Error(`Duplicate Page path after case/Unicode normalization: ${path}`);
      seen.add(key);
      if (info.size > PAGE_ARCHIVE_LIMITS.expanded - plannedExpanded) throw new Error("Page exceeds 32 MiB unpacked");
      plannedExpanded += info.size;
      plannedFiles.push({ path, fullPath, expectedSize: info.size });
    }
  };

  await walk("");

  const byPath = new Map<string, Uint8Array>();
  const budget = { remaining: PAGE_ARCHIVE_LIMITS.expanded, aborted: false };
  const entries: PageZipInputEntry[] = await mapWithConcurrency(
    plannedFiles,
    PAGE_READ_CONCURRENCY,
    async (item) => {
      const data = await readPageFileBounded(item.fullPath, item.expectedSize, budget);
      byPath.set(item.path, data);
      return { path: item.path, data };
    },
  );
  const expanded = PAGE_ARCHIVE_LIMITS.expanded - budget.remaining;

  let manifestType: "page" | "game" | undefined;
  if (byPath.has(".artifact.json")) {
    let manifest: unknown;
    try {
      const file = byPath.get(".artifact.json")!;
      if (file.byteLength > 64 * 1024) throw new Error();
      manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file));
    } catch {
      throw new Error("Page .artifact.json must be a valid UTF-8 JSON object");
    }
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
      throw new Error("Page .artifact.json must be a valid UTF-8 JSON object");
    }
    const rawType = "type" in manifest ? manifest.type : undefined;
    if (rawType !== undefined && rawType !== "page" && rawType !== "game") {
      throw new Error("Only static HTML Pages (type: \"page\" or \"game\") are supported");
    }
    if (rawType === "page" || rawType === "game") manifestType = rawType;
  }

  if (!byPath.has("index.html")) {
    throw new Error("Static HTML Page directory requires root index.html");
  }

  assertNoPageSecrets(entries);

  const resolvedType: "page" | "game" = typeOverride ?? manifestType ?? "page";
  const bytes = createPageZip(entries, "page");
  if (bytes.byteLength > PAGE_ARCHIVE_LIMITS.compressed) {
    throw new Error("Page archive exceeds 16 MiB compressed");
  }
  return { bytes, type: resolvedType, files: count, expandedBytes: expanded };
}
