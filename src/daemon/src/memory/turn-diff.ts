import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  BOT_MEMORY_EXPERIENCE_PATH_MAX_LENGTH,
  BOT_MEMORY_LINE_MAX_LENGTH,
  BOT_MEMORY_MAX_EXPERIENCES,
  BOT_MEMORY_MAX_LINES_PER_SECTION,
  BOT_MEMORY_MAX_SECTIONS,
  BOT_MEMORY_SECTION_MAX_LENGTH,
  BOT_MEMORY_UPDATE_MAX_BYTES,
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
const MAX_LCS_CELLS = 250_000;
const SECTION_HEADING_RE = /^##\s+(.+?)\s*$/;

export interface BotMemorySnapshot {
  memoryHash: string | null;
  memoryText: string;
  experiences: Map<string, string>;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function readRegularFileBounded(filePath: string, maxBytes: number): { buf: Buffer; size: number } | null {
  let fd: number | null = null;
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile()) return null;
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const target = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(target);
    let offset = 0;
    while (offset < target) {
      const read = fs.readSync(fd, buf, offset, target - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return { buf: offset === target ? buf : buf.subarray(0, offset), size: stat.size };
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

export function snapshotBotMemory(workdir: string): BotMemorySnapshot {
  const memoryFile = readRegularFileBounded(path.join(workdir, MEMORY_FILE_NAME), MAX_MEMORY_READ_BYTES);
  const memoryHash = memoryFile ? sha256(memoryFile.buf) : null;
  const memoryText = memoryFile ? memoryFile.buf.toString("utf8") : "";

  const experiences = new Map<string, string>();
  const expDir = path.join(workdir, EXPERIENCES_DIR_NAME);
  try {
    const dirStat = fs.lstatSync(expDir);
    if (dirStat.isDirectory()) {
      const entries = fs.readdirSync(expDir)
        .filter((name) => name.endsWith(".md"))
        .sort()
        .slice(0, BOT_MEMORY_MAX_EXPERIENCES);
      for (const name of entries) {
        const relPath = `${EXPERIENCES_DIR_NAME}/${name}`;
        if (relPath.length > BOT_MEMORY_EXPERIENCE_PATH_MAX_LENGTH) continue;
        const expFile = readRegularFileBounded(path.join(expDir, name), MAX_EXPERIENCE_HASH_BYTES);
        if (!expFile) continue;
        const hash = sha256(`${expFile.size}:${sha256(expFile.buf)}`);
        experiences.set(relPath, hash);
      }
    }
  } catch {
    // Missing or unreadable experiences directory is fine.
  }

  return { memoryHash, memoryText, experiences };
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

function diffLines(before: readonly string[], after: readonly string[]): BotMemoryLineChange[] {
  const n = before.length;
  const m = after.length;
  if (n === 0) return after.map((text) => ({ op: "added", text }));
  if (m === 0) return before.map((text) => ({ op: "removed", text }));

  if (n * m <= MAX_LCS_CELLS) {
    const dp = new Uint32Array((n + 1) * (m + 1));
    const cols = m + 1;
    for (let i = n - 1; i >= 0; i -= 1) {
      const rowOffset = i * cols;
      const nextRowOffset = (i + 1) * cols;
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[rowOffset + j] = before[i] === after[j]
          ? dp[nextRowOffset + j + 1]! + 1
          : Math.max(dp[nextRowOffset + j]!, dp[rowOffset + j + 1]!);
      }
    }
    const changes: BotMemoryLineChange[] = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (before[i] === after[j]) {
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
        changes.push({ op: "removed", text: before[i]! });
        i += 1;
      } else {
        changes.push({ op: "added", text: after[j]! });
        j += 1;
      }
    }
    while (i < n) {
      changes.push({ op: "removed", text: before[i]! });
      i += 1;
    }
    while (j < m) {
      changes.push({ op: "added", text: after[j]! });
      j += 1;
    }
    return changes;
  }

  // Linear fallback for unusually large sections.
  const afterCounts = new Map<string, number>();
  for (const line of after) afterCounts.set(line, (afterCounts.get(line) ?? 0) + 1);
  const removed: BotMemoryLineChange[] = [];
  for (const line of before) {
    const count = afterCounts.get(line) ?? 0;
    if (count > 0) afterCounts.set(line, count - 1);
    else removed.push({ op: "removed", text: line });
  }
  const beforeCounts = new Map<string, number>();
  for (const line of before) beforeCounts.set(line, (beforeCounts.get(line) ?? 0) + 1);
  const added: BotMemoryLineChange[] = [];
  for (const line of after) {
    const count = beforeCounts.get(line) ?? 0;
    if (count > 0) beforeCounts.set(line, count - 1);
    else added.push({ op: "added", text: line });
  }
  return [...removed, ...added];
}

function truncateLine(text: string): string {
  if (text.length <= BOT_MEMORY_LINE_MAX_LENGTH) return text;
  return `${text.slice(0, BOT_MEMORY_LINE_MAX_LENGTH - 1).trimEnd()}…`;
}

function diffMemorySnapshots(
  before: BotMemorySnapshot,
  after: BotMemorySnapshot,
): {
  memoryChanged: boolean;
  addedLines: number;
  removedLines: number;
  sections: BotMemorySectionChange[];
  experiences: BotMemoryExperienceChange[];
} | null {
  const sections: BotMemorySectionChange[] = [];
  let addedLines = 0;
  let removedLines = 0;

  if (before.memoryHash !== after.memoryHash) {
    const beforeSections = parseSections(before.memoryText);
    const afterSections = parseSections(after.memoryText);
    const sectionOrder: string[] = [];
    for (const key of afterSections.keys()) sectionOrder.push(key);
    for (const key of beforeSections.keys()) {
      if (!afterSections.has(key)) sectionOrder.push(key);
    }
    for (const section of sectionOrder) {
      const changes = diffLines(beforeSections.get(section) ?? [], afterSections.get(section) ?? []);
      if (changes.length === 0) continue;
      for (const change of changes) {
        if (change.op === "added") addedLines += 1;
        else removedLines += 1;
      }
      sections.push({ section, changes });
    }
  }

  const experiences: BotMemoryExperienceChange[] = [];
  const allExpPaths = new Set([...before.experiences.keys(), ...after.experiences.keys()]);
  for (const expPath of [...allExpPaths].sort()) {
    const prevHash = before.experiences.get(expPath);
    const nextHash = after.experiences.get(expPath);
    if (prevHash === undefined && nextHash !== undefined) {
      experiences.push({ path: expPath, op: "added" });
    } else if (prevHash !== undefined && nextHash === undefined) {
      experiences.push({ path: expPath, op: "deleted" });
    } else if (prevHash !== nextHash) {
      experiences.push({ path: expPath, op: "modified" });
    }
  }

  const memoryChanged = addedLines > 0 || removedLines > 0;
  if (!memoryChanged && experiences.length === 0) return null;

  return {
    memoryChanged,
    addedLines,
    removedLines,
    sections,
    experiences: experiences.slice(0, BOT_MEMORY_MAX_EXPERIENCES),
  };
}

function fitPayloadToByteBudget(base: {
  memoryChanged: boolean;
  addedLines: number;
  removedLines: number;
  sections: BotMemorySectionChange[];
  experiences: BotMemoryExperienceChange[];
}): BotMemoryUpdatePayload {
  const experiences = base.experiences.length > 0 ? base.experiences : undefined;
  let truncated = false;
  const boundedSections: BotMemorySectionChange[] = [];

  for (const section of base.sections) {
    if (boundedSections.length >= BOT_MEMORY_MAX_SECTIONS) {
      truncated = true;
      break;
    }
    const heading = scrubAuditSecrets(section.section).trim().slice(0, BOT_MEMORY_SECTION_MAX_LENGTH) || "Memory";
    const keptChanges: BotMemoryLineChange[] = [];
    for (const change of section.changes) {
      if (keptChanges.length >= BOT_MEMORY_MAX_LINES_PER_SECTION) {
        truncated = true;
        break;
      }
      const cleaned = truncateLine(scrubAuditSecrets(change.text));
      if (!cleaned) continue;
      keptChanges.push({ op: change.op, text: cleaned });
      const candidate: BotMemoryUpdatePayload = {
        memoryChanged: base.memoryChanged,
        addedLines: base.addedLines,
        removedLines: base.removedLines,
        ...(truncated ? { truncated: true } : {}),
        sections: [...boundedSections, { section: heading, changes: keptChanges }],
        ...(experiences ? { experiences } : {}),
      };
      if (Buffer.byteLength(JSON.stringify({ ...candidate, truncated: true }), "utf8") > BOT_MEMORY_UPDATE_MAX_BYTES) {
        keptChanges.pop();
        truncated = true;
        break;
      }
    }
    if (keptChanges.length > 0) {
      boundedSections.push({ section: heading, changes: keptChanges });
    }
    if (truncated) break;
  }

  return {
    memoryChanged: base.memoryChanged,
    addedLines: base.addedLines,
    removedLines: base.removedLines,
    ...(truncated ? { truncated: true } : {}),
    ...(boundedSections.length > 0 ? { sections: boundedSections } : {}),
    ...(experiences ? { experiences } : {}),
  };
}

export async function buildBotMemoryUpdatePayload(args: {
  botId: string;
  before: BotMemorySnapshot;
  after: BotMemorySnapshot;
  pii?: PiiProxy;
}): Promise<BotMemoryUpdatePayload | null> {
  const diff = diffMemorySnapshots(args.before, args.after);
  if (!diff) return null;

  const shouldCheckPii = Boolean(args.pii && args.pii.hasEnabledFilters?.(args.botId) !== false);

  // Filter experience filenames fail-closed if PII rules are active.
  let safeExperiences = diff.experiences;
  let experiencePiiFiltered = false;
  if (shouldCheckPii && safeExperiences.length > 0) {
    try {
      const joinedNames = safeExperiences.map((entry) => entry.path).join("\n");
      const nameCheck = await args.pii!.filterWithResult(args.botId, joinedNames);
      if (nameCheck.triggeredFilters.length > 0) {
        const kept: BotMemoryExperienceChange[] = [];
        for (const entry of safeExperiences) {
          const single = await args.pii!.filterWithResult(args.botId, entry.path);
          if (single.triggeredFilters.length === 0) kept.push(entry);
          else experiencePiiFiltered = true;
        }
        safeExperiences = kept;
      }
    } catch {
      safeExperiences = [];
      experiencePiiFiltered = true;
    }
  }

  if (!diff.memoryChanged && experiencePiiFiltered) {
    return {
      memoryChanged: false,
      addedLines: 0,
      removedLines: 0,
      piiFiltered: true,
      ...(safeExperiences.length > 0 ? { experiences: safeExperiences } : {}),
    };
  }

  // Whole-event fail-closed PII check on memory.md changed lines.
  if (diff.memoryChanged && diff.sections.length > 0 && shouldCheckPii) {
    const joinedDiffText = diff.sections
      .flatMap((section) => [section.section, ...section.changes.map((c) => c.text)])
      .join("\n");
    let blocked = false;
    try {
      const result = await args.pii!.filterWithResult(args.botId, joinedDiffText);
      blocked = result.triggeredFilters.length > 0;
    } catch {
      // Fail-closed: evaluator error hides memory.md concrete lines.
      blocked = true;
    }
    if (blocked) {
      return {
        memoryChanged: true,
        addedLines: diff.addedLines,
        removedLines: diff.removedLines,
        piiFiltered: true,
        ...(safeExperiences.length > 0 ? { experiences: safeExperiences } : {}),
      };
    }
  }

  return fitPayloadToByteBudget({
    memoryChanged: diff.memoryChanged,
    addedLines: diff.addedLines,
    removedLines: diff.removedLines,
    sections: diff.sections,
    experiences: safeExperiences,
  });
}

export interface MemoryTurnTracker {
  beginTurn(agentId: string): void;
  finishTurn(agentId: string, context?: Pick<BotAuditContext, "sessionId" | "launchId">): Promise<void>;
  clearAgent(agentId: string): void;
}

export function createMemoryTurnTracker(deps: {
  workdirFor: (agentId: string) => string;
  pii?: PiiProxy;
  emitBotAuditEvent: EmitBotAuditEventFn;
  log?: Logger;
}): MemoryTurnTracker {
  const baselines = new Map<string, BotMemorySnapshot>();

  return {
    beginTurn(agentId) {
      if (baselines.has(agentId)) return;
      try {
        baselines.set(agentId, snapshotBotMemory(deps.workdirFor(agentId)));
      } catch (err) {
        deps.log?.debug("memory baseline snapshot failed", { agentId, err: String(err) });
      }
    },

    async finishTurn(agentId, context) {
      const before = baselines.get(agentId);
      baselines.delete(agentId);
      if (!before) return;
      try {
        const after = snapshotBotMemory(deps.workdirFor(agentId));
        const payload = await buildBotMemoryUpdatePayload({
          botId: agentId,
          before,
          after,
          pii: deps.pii,
        });
        if (!payload) return;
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
      } catch (err) {
        deps.log?.debug("memory turn diff emit failed", { agentId, err: String(err) });
      }
    },

    clearAgent(agentId) {
      baselines.delete(agentId);
    },
  };
}
