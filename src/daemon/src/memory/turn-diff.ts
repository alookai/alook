import fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  BOT_MEMORY_EXPERIENCE_PATH_MAX_LENGTH,
  BOT_MEMORY_MAX_EXPERIENCES,
  BOT_MEMORY_MAX_LINES_PER_SECTION,
  BOT_MEMORY_MAX_SECTIONS,
  BOT_MEMORY_SECTION_MAX_LENGTH,
  BOT_MEMORY_UPDATE_MAX_BYTES,
  truncateBotMemoryLine,
  type BotMemoryExperienceChange,
  type BotMemoryLineChange,
  type BotMemorySectionChange,
  type BotMemoryUpdatePayload,
} from "@alook/shared";
import type { Logger } from "../logger.js";
import { scrubAuditSecrets } from "../manager/tool-audit-extractor.js";
import type { PiiProxy } from "../pii/proxy.js";
import type { BotAuditContext, EmitBotAuditEventFn } from "../daemon/daemon-types.js";

const MEMORY_FILE_NAME = "memory.md";
const EXPERIENCES_DIR_NAME = "experiences";
const MAX_MEMORY_READ_BYTES = 64 * 1024;
const MAX_EXPERIENCE_HASH_BYTES = 256 * 1024;
const MAX_EXPERIENCE_SCAN_FILES = 4096;
const EXPERIENCE_STAT_CACHE_SUBSEC_MIN_AGE_NS = 50_000_000n;
const EXPERIENCE_STAT_CACHE_COARSE_MIN_AGE_NS = 2_000_000_000n;
const DEFAULT_MAX_LCS_CELLS = 250_000;
const SECTION_HEADING_RE = /^##\s+(.+?)\s*$/;

interface ExperienceStatCacheEntry {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  hash: string;
}

export interface BotMemorySnapshot {
  memoryHash: string | null;
  memoryText: string;
  experiences: Map<string, string>;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function isCacheableExperienceStat(
  stat: Pick<fs.BigIntStats, "mtimeNs" | "ctimeNs">,
  nowNs: bigint,
): boolean {
  const minAgeNs =
    stat.mtimeNs % 1_000_000_000n === 0n || stat.ctimeNs % 1_000_000_000n === 0n
      ? EXPERIENCE_STAT_CACHE_COARSE_MIN_AGE_NS
      : EXPERIENCE_STAT_CACHE_SUBSEC_MIN_AGE_NS;
  const cutoffNs = nowNs - minAgeNs;
  return stat.mtimeNs <= cutoffNs && stat.ctimeNs <= cutoffNs;
}

function readRegularFileBounded(
  filePath: string,
  maxBytes: number,
): { buf: Buffer; size: number; stat: fs.BigIntStats } | null {
  let fd: number | null = null;
  try {
    // lstatSync rejects symlinks on Windows where O_NOFOLLOW is unavailable;
    // O_NOFOLLOW + fstatSync also closes the POSIX TOCTOU/FIFO window.
    if (!fs.lstatSync(filePath).isFile()) return null;
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(filePath, flags);
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile()) return null;
    const sizeNum = Number(stat.size);
    const target = Math.min(sizeNum, maxBytes);
    const buf = Buffer.alloc(target);
    let offset = 0;
    while (offset < target) {
      const read = fs.readSync(fd, buf, offset, target - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return { buf: offset === target ? buf : buf.subarray(0, offset), size: sizeNum, stat };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function snapshotMemoryFile(workdir: string): { memoryHash: string | null; memoryText: string } {
  const rawMemory = readRegularFileBounded(path.join(workdir, MEMORY_FILE_NAME), MAX_MEMORY_READ_BYTES);
  const memoryFile = rawMemory && !rawMemory.buf.includes(0) ? rawMemory : null;
  return {
    memoryHash: memoryFile ? sha256(memoryFile.buf) : null,
    memoryText: memoryFile ? memoryFile.buf.toString("utf8") : "",
  };
}

function readExperienceHash(
  fullPath: string,
  cache: Map<string, ExperienceStatCacheEntry> | undefined,
  nowNs: bigint,
): string | null {
  const cached = cache?.get(fullPath);
  if (cached) {
    try {
      const s = fs.lstatSync(fullPath, { bigint: true });
      if (!s.isFile()) {
        cache!.delete(fullPath);
        return null;
      }
      if (
        s.dev === cached.dev
        && s.ino === cached.ino
        && s.size === cached.size
        && s.mtimeNs === cached.mtimeNs
        && s.ctimeNs === cached.ctimeNs
        && isCacheableExperienceStat(s, nowNs)
      ) {
        return cached.hash;
      }
    } catch {
      cache!.delete(fullPath);
      return null;
    }
  }
  const expFile = readRegularFileBounded(fullPath, MAX_EXPERIENCE_HASH_BYTES);
  if (!expFile) {
    cache?.delete(fullPath);
    return null;
  }
  const hash = sha256(`${expFile.size}:${sha256(expFile.buf)}`);
  if (cache) {
    if (isCacheableExperienceStat(expFile.stat, nowNs)) {
      const { dev, ino, size, mtimeNs, ctimeNs } = expFile.stat;
      cache.set(fullPath, { dev, ino, size, mtimeNs, ctimeNs, hash });
    } else {
      cache.delete(fullPath);
    }
  }
  return hash;
}

function snapshotExperiences(
  workdir: string,
  cache?: Map<string, ExperienceStatCacheEntry>,
): Map<string, string> {
  const experiences = new Map<string, string>();
  const expDir = path.join(workdir, EXPERIENCES_DIR_NAME);
  try {
    if (!fs.lstatSync(expDir).isDirectory()) {
      cache?.clear();
      return experiences;
    }
    const entries = fs.readdirSync(expDir)
      .filter((name) => name.endsWith(".md"))
      .sort()
      .slice(0, MAX_EXPERIENCE_SCAN_FILES);
    const nowNs = cache ? BigInt(Date.now()) * 1_000_000n : 0n;
    const seenPaths = cache ? new Set<string>() : undefined;
    for (const name of entries) {
      const relPath = `${EXPERIENCES_DIR_NAME}/${name}`;
      if (relPath.length > BOT_MEMORY_EXPERIENCE_PATH_MAX_LENGTH) continue;
      const fullPath = path.join(expDir, name);
      seenPaths?.add(fullPath);
      const hash = readExperienceHash(fullPath, cache, nowNs);
      if (hash !== null) experiences.set(relPath, hash);
    }
    if (cache && seenPaths) {
      for (const key of cache.keys()) {
        if (!seenPaths.has(key)) cache.delete(key);
      }
    }
  } catch {
    cache?.clear();
  }
  return experiences;
}

function snapshotBotMemoryWithCache(
  workdir: string,
  cache?: Map<string, ExperienceStatCacheEntry>,
): BotMemorySnapshot {
  const { memoryHash, memoryText } = snapshotMemoryFile(workdir);
  return { memoryHash, memoryText, experiences: snapshotExperiences(workdir, cache) };
}

export function snapshotBotMemory(workdir: string): BotMemorySnapshot {
  return snapshotBotMemoryWithCache(workdir);
}

function parseSections(text: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let current = "Memory";
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const heading = SECTION_HEADING_RE.exec(line);
    if (heading) {
      current = heading[1]!.slice(0, BOT_MEMORY_SECTION_MAX_LENGTH);
      if (!sections.has(current)) sections.set(current, []);
      continue;
    }
    let list = sections.get(current);
    if (!list) {
      list = [];
      sections.set(current, list);
    }
    list.push(line);
  }
  return sections;
}

function unmatchedLines(
  source: readonly string[],
  against: readonly string[],
  op: BotMemoryLineChange["op"],
): BotMemoryLineChange[] {
  const counts = new Map<string, number>();
  for (const line of against) counts.set(line, (counts.get(line) ?? 0) + 1);
  const out: BotMemoryLineChange[] = [];
  for (const line of source) {
    const remaining = counts.get(line) ?? 0;
    if (remaining > 0) counts.set(line, remaining - 1);
    else out.push({ op, text: line });
  }
  return out;
}

function diffLines(
  before: readonly string[],
  after: readonly string[],
  maxLcsCells = DEFAULT_MAX_LCS_CELLS,
): BotMemoryLineChange[] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore -= 1;
    endAfter -= 1;
  }
  const left = before.slice(start, endBefore);
  const right = after.slice(start, endAfter);
  const n = left.length;
  const m = right.length;
  if (n === 0) return right.map((text) => ({ op: "added", text }));
  if (m === 0) return left.map((text) => ({ op: "removed", text }));
  if (n * m > maxLcsCells) {
    return [...unmatchedLines(left, right, "removed"), ...unmatchedLines(right, left, "added")];
  }

  const cols = m + 1;
  const dp = new Uint32Array((n + 1) * cols);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i * cols + j] = left[i] === right[j]
        ? dp[(i + 1) * cols + j + 1]! + 1
        : Math.max(dp[(i + 1) * cols + j]!, dp[i * cols + j + 1]!);
    }
  }
  const changes: BotMemoryLineChange[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (left[i] === right[j]) {
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
      changes.push({ op: "removed", text: left[i++]! });
    } else {
      changes.push({ op: "added", text: right[j++]! });
    }
  }
  while (i < n) changes.push({ op: "removed", text: left[i++]! });
  while (j < m) changes.push({ op: "added", text: right[j++]! });
  return changes;
}

function diffMemorySnapshots(
  before: BotMemorySnapshot,
  after: BotMemorySnapshot,
  maxLcsCells?: number,
) {
  if (before.memoryHash === after.memoryHash) return null;
  const sections: BotMemorySectionChange[] = [];
  let addedLines = 0;
  let removedLines = 0;

  const beforeSections = parseSections(before.memoryText);
  const afterSections = parseSections(after.memoryText);
  const sectionOrder = [...new Set([...afterSections.keys(), ...beforeSections.keys()])];
  for (const section of sectionOrder) {
    const changes = diffLines(beforeSections.get(section) ?? [], afterSections.get(section) ?? [], maxLcsCells);
    if (changes.length === 0) continue;
    for (const change of changes) {
      if (change.op === "added") addedLines += 1;
      else removedLines += 1;
    }
    sections.push({ section, changes });
  }

  const memoryChanged = addedLines > 0 || removedLines > 0;
  if (!memoryChanged) return null;

  const experiences: BotMemoryExperienceChange[] = [];
  for (const expPath of [...new Set([...before.experiences.keys(), ...after.experiences.keys()])].sort()) {
    const prevHash = before.experiences.get(expPath);
    const nextHash = after.experiences.get(expPath);
    if (prevHash === nextHash) continue;
    const scrubbedPath = scrubAuditSecrets(expPath).trim().slice(0, BOT_MEMORY_EXPERIENCE_PATH_MAX_LENGTH);
    if (!scrubbedPath) continue;
    experiences.push({
      path: scrubbedPath,
      op: prevHash === undefined ? "added" : nextHash === undefined ? "deleted" : "modified",
    });
  }

  return {
    memoryChanged,
    addedLines,
    removedLines,
    sections,
    experiences: experiences.slice(0, BOT_MEMORY_MAX_EXPERIENCES),
    experiencesTruncated: experiences.length > BOT_MEMORY_MAX_EXPERIENCES,
  };
}

function fitPayloadToByteBudget(base: {
  memoryChanged: boolean;
  addedLines: number;
  removedLines: number;
  piiFiltered: boolean;
  initialTruncated: boolean;
  sections: BotMemorySectionChange[];
  experiences: BotMemoryExperienceChange[];
}): BotMemoryUpdatePayload {
  const trimmedExperiences = [...base.experiences];
  let truncated = base.initialTruncated;
  const buildShell = (exps: BotMemoryExperienceChange[]): BotMemoryUpdatePayload => ({
    memoryChanged: base.memoryChanged,
    addedLines: base.addedLines,
    removedLines: base.removedLines,
    ...(base.piiFiltered ? { piiFiltered: true } : {}),
    ...(exps.length > 0 ? { experiences: exps } : {}),
  });
  let shell = buildShell(trimmedExperiences);
  let reserveBytes = Buffer.byteLength(JSON.stringify({ ...shell, truncated: true, sections: [] }), "utf8");
  while (trimmedExperiences.length > 0 && reserveBytes > BOT_MEMORY_UPDATE_MAX_BYTES) {
    trimmedExperiences.pop();
    truncated = true;
    shell = buildShell(trimmedExperiences);
    reserveBytes = Buffer.byteLength(JSON.stringify({ ...shell, truncated: true, sections: [] }), "utf8");
  }
  let usedBytes = reserveBytes;
  const boundedSections: BotMemorySectionChange[] = [];

  for (const section of base.sections) {
    if (boundedSections.length >= BOT_MEMORY_MAX_SECTIONS) {
      truncated = true;
      break;
    }
    const heading = scrubAuditSecrets(section.section).trim().slice(0, BOT_MEMORY_SECTION_MAX_LENGTH) || "Memory";
    const sectionHeaderBytes = Buffer.byteLength(JSON.stringify({ section: heading, changes: [] }), "utf8") + 1;
    const keptChanges: BotMemoryLineChange[] = [];
    let sectionBytes = sectionHeaderBytes;

    for (const change of section.changes) {
      if (keptChanges.length >= BOT_MEMORY_MAX_LINES_PER_SECTION) {
        truncated = true;
        break;
      }
      const cleaned = truncateBotMemoryLine(scrubAuditSecrets(change.text));
      if (!cleaned) continue;
      const item: BotMemoryLineChange = { op: change.op, text: cleaned };
      const itemBytes = Buffer.byteLength(JSON.stringify(item), "utf8") + (keptChanges.length > 0 ? 1 : 0);
      if (usedBytes + sectionBytes + itemBytes > BOT_MEMORY_UPDATE_MAX_BYTES) {
        truncated = true;
        break;
      }
      keptChanges.push(item);
      sectionBytes += itemBytes;
    }
    if (keptChanges.length > 0) {
      boundedSections.push({ section: heading, changes: keptChanges });
      usedBytes += sectionBytes;
    }
    if (truncated) break;
  }

  return {
    ...shell,
    ...(truncated ? { truncated: true } : {}),
    ...(boundedSections.length > 0 ? { sections: boundedSections } : {}),
  };
}

export async function buildBotMemoryUpdatePayload(args: {
  botId: string;
  before: BotMemorySnapshot;
  after: BotMemorySnapshot;
  pii?: PiiProxy;
  maxLcsCells?: number;
}): Promise<BotMemoryUpdatePayload | null> {
  const diff = diffMemorySnapshots(args.before, args.after, args.maxLcsCells);
  if (!diff) return null;

  let shouldCheckPii = false;
  if (args.pii) {
    try {
      shouldCheckPii = args.pii.hasEnabledFilters?.(args.botId) !== false;
    } catch {
      return {
        memoryChanged: diff.memoryChanged,
        addedLines: diff.addedLines,
        removedLines: diff.removedLines,
        piiFiltered: true,
      };
    }
  }

  let safeExperiences = diff.experiences;
  let safeSections = diff.sections;
  let piiFiltered = false;

  if (shouldCheckPii && safeExperiences.length > 0) {
    try {
      const joinedNames = safeExperiences.map((entry) => entry.path).join("\n");
      const nameCheck = await args.pii!.filterWithResult(args.botId, joinedNames);
      if (nameCheck.triggeredFilters.length > 0) {
        piiFiltered = true;
        const kept: BotMemoryExperienceChange[] = [];
        for (const entry of safeExperiences) {
          const single = await args.pii!.filterWithResult(args.botId, entry.path);
          if (single.triggeredFilters.length === 0) kept.push(entry);
        }
        // Fail closed when a cross-entry/multi-line rule triggered on joinedNames
        // without matching any single filename individually, or still triggers on kept.
        if (kept.length === 0 || kept.length === safeExperiences.length) {
          safeExperiences = [];
        } else {
          const keptCheck = await args.pii!.filterWithResult(args.botId, kept.map((entry) => entry.path).join("\n"));
          safeExperiences = keptCheck.triggeredFilters.length === 0 ? kept : [];
        }
      }
    } catch {
      safeExperiences = [];
      piiFiltered = true;
    }
  }

  if (piiFiltered) {
    safeSections = [];
  } else if (shouldCheckPii && diff.memoryChanged && safeSections.length > 0) {
    const joinedDiffText = safeSections
      .flatMap((section) => [section.section, ...section.changes.map((c) => c.text)])
      .join("\n");
    try {
      const result = await args.pii!.filterWithResult(args.botId, joinedDiffText);
      if (result.triggeredFilters.length > 0) {
        safeSections = [];
        piiFiltered = true;
      }
    } catch {
      safeSections = [];
      piiFiltered = true;
    }
  }

  return fitPayloadToByteBudget({
    memoryChanged: diff.memoryChanged,
    addedLines: diff.addedLines,
    removedLines: diff.removedLines,
    piiFiltered,
    initialTruncated: diff.experiencesTruncated,
    sections: safeSections,
    experiences: safeExperiences,
  });
}

export interface MemoryTurnTracker {
  beginTurn(agentId: string): void;
  checkpointTurn(agentId: string, context?: Pick<BotAuditContext, "sessionId" | "launchId">): Promise<void>;
  finishTurn(agentId: string, context?: Pick<BotAuditContext, "sessionId" | "launchId">): Promise<void>;
  clearAgent(agentId: string): void;
}

export function createMemoryTurnTracker(deps: {
  workdirFor: (agentId: string) => string;
  pii?: PiiProxy;
  emitBotAuditEvent: EmitBotAuditEventFn;
  isStopping?: () => boolean;
  log?: Logger;
}): MemoryTurnTracker {
  const baselines = new Map<string, BotMemorySnapshot>();
  const expCacheByAgent = new Map<string, Map<string, ExperienceStatCacheEntry>>();
  const generations = new Map<string, number>();
  const pendingByAgent = new Map<string, Promise<void>>();

  function experienceCacheFor(agentId: string): Map<string, ExperienceStatCacheEntry> {
    let cache = expCacheByAgent.get(agentId);
    if (!cache) {
      cache = new Map();
      expCacheByAgent.set(agentId, cache);
    }
    return cache;
  }

  function flush(
    agentId: string,
    clearBaseline: boolean,
    context?: Pick<BotAuditContext, "sessionId" | "launchId">,
  ): Promise<void> {
    const prev = pendingByAgent.get(agentId) ?? Promise.resolve();
    const before = baselines.get(agentId);
    if (!before) return prev;
    const gen = generations.get(agentId) ?? 0;
    let after: BotMemorySnapshot;
    try {
      const workdir = deps.workdirFor(agentId);
      const { memoryHash, memoryText } = snapshotMemoryFile(workdir);
      if (before.memoryHash === memoryHash) {
        if (clearBaseline) baselines.delete(agentId);
        return prev;
      }
      after = {
        memoryHash,
        memoryText,
        experiences: snapshotExperiences(workdir, experienceCacheFor(agentId)),
      };
    } catch (err) {
      if (clearBaseline) baselines.delete(agentId);
      deps.log?.debug("memory turn diff snapshot failed", { agentId, err: String(err) });
      return prev;
    }
    if (clearBaseline) baselines.delete(agentId);
    else baselines.set(agentId, after);
    const task = prev
      .then(async () => {
        if (deps.isStopping?.() || (generations.get(agentId) ?? 0) !== gen) return;
        const payload = await buildBotMemoryUpdatePayload({
          botId: agentId,
          before,
          after,
          pii: deps.pii,
        });
        if (!payload || deps.isStopping?.() || (generations.get(agentId) ?? 0) !== gen) return;
        deps.emitBotAuditEvent(
          agentId,
          { kind: "memory_updated", payload },
          {
            eventId: randomUUID(),
            occurredAt: new Date().toISOString(),
            sessionId: context?.sessionId ?? null,
            launchId: context?.launchId ?? null,
          },
        );
      })
      .catch((err) => {
        deps.log?.debug("memory turn diff emit failed", { agentId, err: String(err) });
      })
      .finally(() => {
        if (pendingByAgent.get(agentId) === task) pendingByAgent.delete(agentId);
      });
    pendingByAgent.set(agentId, task);
    return task;
  }

  return {
    beginTurn(agentId) {
      if (baselines.has(agentId)) return;
      try {
        baselines.set(agentId, snapshotBotMemoryWithCache(deps.workdirFor(agentId), experienceCacheFor(agentId)));
      } catch (err) {
        deps.log?.debug("memory baseline snapshot failed", { agentId, err: String(err) });
      }
    },

    checkpointTurn(agentId, context) {
      return flush(agentId, false, context);
    },

    finishTurn(agentId, context) {
      return flush(agentId, true, context);
    },

    clearAgent(agentId) {
      baselines.delete(agentId);
      expCacheByAgent.delete(agentId);
      generations.set(agentId, (generations.get(agentId) ?? 0) + 1);
    },
  };
}
