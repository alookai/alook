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

export async function preparePageDirectory(directory: string) {
  const root = resolve(directory);
  if (!(await lstat(root)).isDirectory()) throw new Error("Page source must be a directory");
  let count = 0;
  let expanded = 0;
  const seen = new Set<string>();
  const entries: PageZipInputEntry[] = [];
  const byPath = new Map<string, Uint8Array>();

  const walk = async (relative: string): Promise<void> => {
    for (const name of (await readdir(join(root, relative))).sort()) {
      const path = relative ? `${relative}/${name}` : name;
      if (name.toLowerCase() === "node_modules" || !archiveKeeps(path) || !archiveKeeps(foldedName(path))) continue;
      if (name.includes("\\")) throw new Error(`Invalid Page path: ${path}`);
      const info = await lstat(join(root, path));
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
      if (info.size > PAGE_ARCHIVE_LIMITS.expanded - expanded) throw new Error("Page exceeds 32 MiB unpacked");
      const file = await open(join(root, path), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of file.createReadStream({ autoClose: false })) {
          size += chunk.length;
          if (size > PAGE_ARCHIVE_LIMITS.expanded - expanded) throw new Error("Page exceeds 32 MiB unpacked");
          chunks.push(chunk);
        }
        expanded += size;
        const data = new Uint8Array(Buffer.concat(chunks));
        entries.push({ path, data });
        byPath.set(path, data);
      } finally {
        await file.close();
      }
    }
  };

  await walk("");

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
