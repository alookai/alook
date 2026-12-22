export interface CachedSelfUploadAttachment {
  bytes: Uint8Array;
  filename: string;
  contentType: string;
  size: number;
  piiPolicyRevision?: string;
}

export interface LocalSelfUploadCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  maxTotalBytes?: number;
  maxEntryBytes?: number;
  now?: () => number;
}

interface CacheEntry {
  agentId: string;
  attachmentId: string;
  attachment: CachedSelfUploadAttachment;
  expiresAt: number;
}

const DEFAULT_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_ENTRY_BYTES = 25 * 1024 * 1024;

function cacheKey(agentId: string, attachmentId: string): string {
  return `${agentId}\0${attachmentId}`;
}

export class LocalSelfUploadCache {
  readonly maxEntryBytes: number;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CacheEntry>();
  private totalBytes = 0;

  constructor(options: LocalSelfUploadCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    this.maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    this.pruneExpired();
    return this.entries.size;
  }

  get bytes(): number {
    this.pruneExpired();
    return this.totalBytes;
  }

  set(agentId: string, attachmentId: string, attachment: CachedSelfUploadAttachment): boolean {
    if (!agentId || !attachmentId) return false;
    const size = attachment.bytes.byteLength;
    if (size === 0 || size > this.maxEntryBytes || size > this.maxTotalBytes) return false;
    this.pruneExpired();

    const key = cacheKey(agentId, attachmentId);
    const existing = this.entries.get(key);
    if (existing) {
      this.totalBytes -= existing.attachment.size;
      this.entries.delete(key);
    }

    while (this.entries.size >= this.maxEntries || this.totalBytes + size > this.maxTotalBytes) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) this.totalBytes -= oldest.attachment.size;
    }

    const copied = new Uint8Array(size);
    copied.set(attachment.bytes);
    this.entries.set(key, {
      agentId,
      attachmentId,
      attachment: {
        bytes: copied,
        filename: attachment.filename,
        contentType: attachment.contentType,
        size,
        ...(attachment.piiPolicyRevision !== undefined
          ? { piiPolicyRevision: attachment.piiPolicyRevision }
          : {}),
      },
      expiresAt: this.now() + this.ttlMs,
    });
    this.totalBytes += size;
    return true;
  }

  get(agentId: string, attachmentId: string): CachedSelfUploadAttachment | null {
    if (!agentId || !attachmentId) return null;
    const key = cacheKey(agentId, attachmentId);
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.agentId !== agentId || entry.attachmentId !== attachmentId || this.now() >= entry.expiresAt) {
      this.entries.delete(key);
      this.totalBytes -= entry.attachment.size;
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return {
      bytes: entry.attachment.bytes,
      filename: entry.attachment.filename,
      contentType: entry.attachment.contentType,
      size: entry.attachment.size,
      ...(entry.attachment.piiPolicyRevision !== undefined
        ? { piiPolicyRevision: entry.attachment.piiPolicyRevision }
        : {}),
    };
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  private pruneExpired(): void {
    const nowMs = this.now();
    for (const [key, entry] of this.entries) {
      if (nowMs >= entry.expiresAt) {
        this.entries.delete(key);
        this.totalBytes -= entry.attachment.size;
      }
    }
  }
}
