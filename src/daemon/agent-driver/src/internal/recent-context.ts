import path from "node:path";
import type { Dirent } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import type {
  RecentContextDiscoveryData,
  RecentContextDiscoveryRequest,
  SessionFileDiscoveryCapability,
} from "../contract.js";

export interface RecentContextCandidate {
  readonly projectPath: unknown;
  readonly modifiedAt: unknown;
  readonly sessionFilePath?: unknown;
}

interface JsonlFileCandidate {
  readonly filePath: string;
  readonly modifiedAt: Date;
}

export interface JsonlScanOptions {
  readonly includeRootFiles?: boolean;
  readonly maxDepth?: number;
  readonly readDirectory?: (directory: string) => Promise<readonly Dirent<string>[]>;
  readonly statPath?: typeof stat;
}

export interface JsonlRecentContextDependencies {
  readonly sessionsRoot?: string;
  readonly readHeader?: (filePath: string) => Promise<string | null>;
  readonly readDirectory?: JsonlScanOptions["readDirectory"];
  readonly statPath?: JsonlScanOptions["statPath"];
}

function normalizeAbsolutePath(value: unknown): string | null {
  if (typeof value !== "string" || !path.isAbsolute(value)) return null;
  return path.normalize(value);
}

function normalizeModifiedAt(value: unknown): string | null {
  const date = value instanceof Date
    ? value
    : typeof value === "string" || typeof value === "number"
      ? new Date(value)
      : null;
  if (!date || !Number.isFinite(date.getTime())) return null;
  return date.toISOString();
}

export function isValidRecentContextTopK(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export function isMissingPathError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

const FIRST_LINE_CHUNK_BYTES = 8_192;

export async function readFirstLine(filePath: string, maxBytes = 65_536): Promise<string | null> {
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(filePath, "r");
    const chunks: Buffer[] = [];
    let length = 0;
    const buffer = Buffer.allocUnsafe(Math.min(FIRST_LINE_CHUNK_BYTES, Math.max(1, maxBytes + 1)));
    while (true) {
      const remaining = maxBytes + 1 - length;
      if (remaining <= 0) return null;
      const toRead = Math.min(buffer.length, remaining);
      const { bytesRead } = await fh.read(buffer, 0, toRead, null);
      if (bytesRead === 0) break;
      const nl = buffer.subarray(0, bytesRead).indexOf(0x0a);
      if (nl !== -1) {
        if (length + nl > maxBytes) return null;
        if (nl > 0) {
          chunks.push(Buffer.from(buffer.subarray(0, nl)));
          length += nl;
        }
        break;
      }
      if (length + bytesRead > maxBytes) return null;
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
      length += bytesRead;
    }
    return length === 0 ? null : Buffer.concat(chunks, length).toString("utf8").replace(/\r$/, "");
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  } finally {
    if (fh) await fh.close();
  }
}

const JSONL_STAT_CONCURRENCY = 32;
const JSONL_RESOLVE_BATCH_MAX = 8;

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  let failed = false;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!failed && cursor < items.length) {
        const idx = cursor;
        cursor += 1;
        try {
          await worker(items[idx]!);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    }),
  );
}

async function collectJsonlFileCandidates(
  root: string,
  options: JsonlScanOptions = {},
): Promise<JsonlFileCandidate[]> {
  const candidates: JsonlFileCandidate[] = [];
  const filePaths: string[] = [];
  const readDirectory = options.readDirectory
    ?? ((directory: string) => readdir(directory, { withFileTypes: true }));
  const statPath = options.statPath ?? stat;

  const visit = async (directory: string, remainingDepth: number, includeFiles: boolean): Promise<void> => {
    let entries: readonly Dirent<string>[];
    try {
      entries = await readDirectory(directory);
    } catch (error) {
      if (isMissingPathError(error)) return;
      throw error;
    }
    const subdirs: string[] = [];
    for (const entry of entries) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory() && remainingDepth > 0) {
        subdirs.push(entryPath);
      } else if (includeFiles && entry.isFile() && entry.name.endsWith(".jsonl")) {
        filePaths.push(entryPath);
      }
    }
    if (subdirs.length > 0) {
      await runWithConcurrency(subdirs, JSONL_STAT_CONCURRENCY, (subdir) =>
        visit(subdir, remainingDepth - 1, true));
    }
  };

  await visit(root, options.maxDepth ?? Number.POSITIVE_INFINITY, options.includeRootFiles ?? true);
  if (filePaths.length > 0) {
    await runWithConcurrency(filePaths, JSONL_STAT_CONCURRENCY, async (entryPath) => {
      try {
        const metadata = await statPath(entryPath);
        if (metadata.isFile()) candidates.push({ filePath: entryPath, modifiedAt: metadata.mtime });
      } catch (error) {
        if (!isMissingPathError(error)) throw error;
      }
    });
  }
  return candidates;
}

export async function discoverJsonlRecentContext(
  request: RecentContextDiscoveryRequest,
  options: {
    readonly root: string;
    readonly scanOptions?: JsonlScanOptions;
    readonly resolveProjectPath: (filePath: string) => Promise<unknown>;
  },
): Promise<RecentContextDiscoveryData> {
  const collector = new RecentContextCollector(request, "supported");
  if (collector.satisfied) return collector.result();
  const candidates = await collectJsonlFileCandidates(options.root, options.scanOptions);
  candidates.sort((left, right) => right.modifiedAt.getTime() - left.modifiedAt.getTime());
  const batchSize = Math.min(
    JSONL_RESOLVE_BATCH_MAX,
    Math.max(2, request.recentProjectsTopK, request.recentSessionFilesTopK),
  );
  for (let start = 0; start < candidates.length && !collector.satisfied; start += batchSize) {
    const slice = candidates.slice(start, start + batchSize);
    const settled = await Promise.allSettled(
      slice.map((candidate) => options.resolveProjectPath(candidate.filePath)),
    );
    for (let i = 0; i < slice.length; i += 1) {
      const outcome = settled[i]!;
      if (outcome.status === "rejected") throw outcome.reason;
      const projectPath = outcome.value;
      if (!projectPath) continue;
      collector.add({
        sessionFilePath: slice[i]!.filePath,
        projectPath,
        modifiedAt: slice[i]!.modifiedAt,
      });
      if (collector.satisfied) break;
    }
  }
  return collector.result();
}

function retainNewest<K, V extends { readonly modifiedAt: string }>(
  values: Map<K, V>,
  key: K,
  value: V,
  topK: number,
): void {
  const existing = values.get(key);
  if (existing) {
    if (value.modifiedAt > existing.modifiedAt) values.set(key, value);
    return;
  }
  if (values.size < topK) {
    values.set(key, value);
    return;
  }
  let oldest: [K, V] | undefined;
  for (const entry of values) {
    if (!oldest || entry[1].modifiedAt < oldest[1].modifiedAt) oldest = entry;
  }
  if (oldest && value.modifiedAt > oldest[1].modifiedAt) {
    values.delete(oldest[0]);
    values.set(key, value);
  }
}

export class RecentContextCollector {
  private readonly sessions = new Map<string, {
    sessionFilePath: string;
    projectPath: string;
    modifiedAt: string;
  }>();
  private readonly projects = new Map<string, { projectPath: string; modifiedAt: string }>();

  constructor(
    private readonly request: RecentContextDiscoveryRequest,
    private readonly sessionFileCapability: SessionFileDiscoveryCapability,
  ) {}

  add(candidate: RecentContextCandidate, target: "both" | "session" | "project" = "both"): void {
    const projectPath = normalizeAbsolutePath(candidate.projectPath);
    const modifiedAt = normalizeModifiedAt(candidate.modifiedAt);
    if (!projectPath || !modifiedAt) return;

    if (target !== "session") {
      retainNewest(this.projects, projectPath, { projectPath, modifiedAt }, this.request.recentProjectsTopK);
    }

    if (
      target === "project"
      || this.sessionFileCapability !== "supported"
    ) return;
    const sessionFilePath = normalizeAbsolutePath(candidate.sessionFilePath);
    if (!sessionFilePath) return;
    retainNewest(
      this.sessions,
      sessionFilePath,
      { sessionFilePath, projectPath, modifiedAt },
      this.request.recentSessionFilesTopK,
    );
  }

  get satisfied(): boolean {
    const sessionsSatisfied = this.sessionFileCapability === "unavailable"
      || this.sessions.size >= this.request.recentSessionFilesTopK;
    return sessionsSatisfied && this.projects.size >= this.request.recentProjectsTopK;
  }

  result(): RecentContextDiscoveryData {
    const newestFirst = <T extends { readonly modifiedAt: string }>(left: T, right: T) =>
      right.modifiedAt.localeCompare(left.modifiedAt);
    return {
      sessionFiles: {
        capability: this.sessionFileCapability,
        items: [...this.sessions.values()]
          .sort(newestFirst)
          .slice(0, this.request.recentSessionFilesTopK),
      },
      recentProjects: [...this.projects.values()]
        .sort(newestFirst)
        .slice(0, this.request.recentProjectsTopK),
    };
  }
}

export function sanitizeRecentContextData(
  value: unknown,
  request: RecentContextDiscoveryRequest,
): RecentContextDiscoveryData | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (!candidate.sessionFiles || typeof candidate.sessionFiles !== "object" || Array.isArray(candidate.sessionFiles)) {
    return null;
  }
  const sessionFiles = candidate.sessionFiles as Record<string, unknown>;
  const capability = sessionFiles.capability;
  if ((capability !== "supported" && capability !== "unavailable") || !Array.isArray(sessionFiles.items)) {
    return null;
  }
  if (!Array.isArray(candidate.recentProjects)) return null;

  const collector = new RecentContextCollector(request, capability);
  if (capability === "supported") {
    for (const item of sessionFiles.items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const record = item as Record<string, unknown>;
      collector.add({
        sessionFilePath: record.sessionFilePath,
        projectPath: record.projectPath,
        modifiedAt: record.modifiedAt,
      }, "session");
    }
  }

  for (const item of candidate.recentProjects) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    collector.add({ projectPath: record.projectPath, modifiedAt: record.modifiedAt }, "project");
  }
  return collector.result();
}
