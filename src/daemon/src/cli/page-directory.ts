import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { archiveKeeps, createPageZip, foldedName, type PageZipInputEntry } from "./page-zip.js";

export const PAGE_ARCHIVE_LIMITS = { compressed: 16 * 1024 * 1024, expanded: 32 * 1024 * 1024, files: 2000 } as const;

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

interface PlannedPageFile {
  readonly path: string;
  readonly fullPath: string;
  readonly expectedSize: number;
}

async function readPageFileBounded(fullPath: string, expectedSize: number, maxBytes: number): Promise<Uint8Array> {
  const file = await open(fullPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    let buf = Buffer.allocUnsafe(Math.min(Math.max(expectedSize, 1), maxBytes + 1));
    while (true) {
      const { bytesRead } = await file.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) throw new Error("Page exceeds 32 MiB unpacked");
      chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      buf = Buffer.allocUnsafe(PAGE_READ_CHUNK_BYTES);
    }
    const merged = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
  } finally {
    await file.close();
  }
}

export async function preparePageDirectory(directory: string) {
  const root = resolve(directory);
  if (!(await lstat(root)).isDirectory()) throw new Error("Page source must be a directory");
  let count = 0;
  let plannedExpanded = 0;
  const seen = new Set<string>();
  const plannedFiles: PlannedPageFile[] = [];

  const walk = async (relative: string): Promise<void> => {
    for (const name of (await readdir(join(root, relative))).sort()) {
      const relPath = relative ? `${relative}/${name}` : name;
      if (name.toLowerCase() === "node_modules" || !archiveKeeps(relPath) || !archiveKeeps(foldedName(relPath))) continue;
      if (name.includes("\\")) throw new Error(`Invalid Page path: ${relPath}`);
      const fullPath = join(root, relPath);
      const info = await lstat(fullPath);
      if (info.isSymbolicLink()) throw new Error(`Page files cannot be symbolic links: ${relPath}`);
      if (info.isDirectory()) {
        await walk(relPath);
        continue;
      }
      if (!info.isFile()) throw new Error(`Page holds a non-file entry: ${relPath}`);
      if (++count > PAGE_ARCHIVE_LIMITS.files) throw new Error("Page exceeds 2000 files");
      const key = foldedName(relPath);
      if (seen.has(key)) throw new Error(`Duplicate Page path after case/Unicode normalization: ${relPath}`);
      seen.add(key);
      if (info.size > PAGE_ARCHIVE_LIMITS.expanded - plannedExpanded) throw new Error("Page exceeds 32 MiB unpacked");
      plannedExpanded += info.size;
      plannedFiles.push({ path: relPath, fullPath, expectedSize: info.size });
    }
  };

  await walk("");

  const entries: PageZipInputEntry[] = new Array(plannedFiles.length);
  const byPath = new Map<string, Uint8Array>();
  let expanded = 0;
  let nextIndex = 0;

  const workerCount = Math.min(PAGE_READ_CONCURRENCY, plannedFiles.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < plannedFiles.length) {
        const idx = nextIndex++;
        const item = plannedFiles[idx]!;
        const data = await readPageFileBounded(
          item.fullPath,
          item.expectedSize,
          Math.max(0, PAGE_ARCHIVE_LIMITS.expanded - expanded),
        );
        expanded += data.byteLength;
        if (expanded > PAGE_ARCHIVE_LIMITS.expanded) throw new Error("Page exceeds 32 MiB unpacked");
        entries[idx] = { path: item.path, data };
        byPath.set(item.path, data);
      }
    }),
  );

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
    if ("type" in manifest && manifest.type !== undefined && manifest.type !== "page") {
      throw new Error("Only static HTML Pages (type: \"page\") are supported");
    }
  }

  if (!byPath.has("index.html")) {
    throw new Error("Static HTML Page directory requires root index.html");
  }

  const bytes = createPageZip(entries, "page");
  if (bytes.byteLength > PAGE_ARCHIVE_LIMITS.compressed) {
    throw new Error("Page archive exceeds 16 MiB compressed");
  }
  return { bytes, type: "page" as const, files: count, expandedBytes: expanded };
}
