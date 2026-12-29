import { createHash } from "node:crypto";
import { existsSync, lstatSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  readPrivateRegularFile, writePrivateJsonAtomic, writePrivateTextAtomic,
} from "../cli/private-json-file.js";
import { isValidBotPiiId } from "../pii/store.js";
import { compileTriggerSource } from "./runner.js";
import {
  EMPTY_TRIGGER_STATS, isPlainObject, LOCAL_TRIGGER_LIMITS as L, LocalTriggerError, TRIGGER_ID_RE,
  type LocalTriggerRecord,
} from "./types.js";

const MAX_REGISTRY_BYTES = 2 * 1024 * 1024;
const VALID_STATUSES = new Set(["never", "silent", "fired", "deduped", "error", "timeout", "paused_failures"]);

export const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
const readBoundedText = (filePath: string, maxBytes: number): string | null => {
  const res = readPrivateRegularFile(filePath, maxBytes);
  return res.ok ? res.text : null;
};
const finiteNum = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const optStr = (v: unknown): string | null => (typeof v === "string" ? v : null);
const safeIntIn = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;

function parseStoredRecord(raw: unknown): LocalTriggerRecord | null {
  if (
    !isPlainObject(raw) || typeof raw.id !== "string" || !TRIGGER_ID_RE.test(raw.id)
    || typeof raw.name !== "string" || !raw.name.trim()
    || !safeIntIn(raw.intervalSec, L.minIntervalSec, L.maxIntervalSec)
    || !safeIntIn(raw.timeoutSec, L.minTimeoutSec, L.maxTimeoutSec)
    || typeof raw.sourceSha256 !== "string" || typeof raw.sourceBytes !== "number"
    || typeof raw.createdAt !== "string" || typeof raw.updatedAt !== "string"
  ) return null;
  const lastStatus = typeof raw.lastStatus === "string" && VALID_STATUSES.has(raw.lastStatus)
    ? (raw.lastStatus as LocalTriggerRecord["lastStatus"])
    : "never";
  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : false;
  const nextDueAt = typeof raw.nextDueAt === "string" && Number.isFinite(Date.parse(raw.nextDueAt))
    ? raw.nextDueAt : null;
  return {
    ...EMPTY_TRIGGER_STATS, id: raw.id, name: raw.name, intervalSec: raw.intervalSec, timeoutSec: raw.timeoutSec,
    enabled, nextDueAt,
    sourceSha256: raw.sourceSha256, sourceBytes: raw.sourceBytes, createdAt: raw.createdAt, updatedAt: raw.updatedAt,
    ...(typeof raw.description === "string" && raw.description ? { description: raw.description } : {}),
    lastRunAt: optStr(raw.lastRunAt), lastFiredAt: optStr(raw.lastFiredAt), lastStatus,
    lastDurationMs: typeof raw.lastDurationMs === "number" ? raw.lastDurationMs : null,
    lastError: optStr(raw.lastError), lastSummary: optStr(raw.lastSummary),
    lastFiredDedupeKey: optStr(raw.lastFiredDedupeKey), runCount: finiteNum(raw.runCount),
    fireCount: finiteNum(raw.fireCount), consecutiveFailures: finiteNum(raw.consecutiveFailures),
    skippedOverlaps: finiteNum(raw.skippedOverlaps),
  };
}

export class LocalTriggerStore {
  constructor(private readonly stateRootDir: string) {}

  assertAgentId(agentId: string): string {
    if (!isValidBotPiiId(agentId)) throw new LocalTriggerError("invalid_argument", 400, "Invalid agent ID");
    return agentId;
  }

  private assertId(id: string): string {
    if (!TRIGGER_ID_RE.test(id)) throw new LocalTriggerError("invalid_argument", 400, `Invalid trigger ID "${id}"`);
    return id;
  }

  private pathFor(agentId: string, ...segs: string[]): string {
    return join(this.stateRootDir, this.assertAgentId(agentId), "local-triggers", ...segs);
  }

  loadRegistry(agentId: string): LocalTriggerRecord[] {
    const raw = readBoundedText(this.pathFor(agentId, "registry.json"), MAX_REGISTRY_BYTES);
    if (raw === null) return [];
    try {
      const parsed = JSON.parse(raw) as { version?: unknown; triggers?: unknown };
      if (parsed.version !== 1 || !Array.isArray(parsed.triggers)) return [];
      const seen = new Set<string>();
      const records: LocalTriggerRecord[] = [];
      for (const item of parsed.triggers) {
        if (records.length >= L.maxPerBot) break;
        const rec = parseStoredRecord(item);
        if (!rec || seen.has(rec.id)) continue;
        seen.add(rec.id);
        records.push(rec);
      }
      return records;
    } catch { return []; }
  }

  saveRegistry(agentId: string, triggers: readonly LocalTriggerRecord[]): void {
    writePrivateJsonAtomic(this.pathFor(agentId, "registry.json"), { version: 1, triggers: [...triggers] });
  }

  writeScript(agentId: string, id: string, source: string, compiled: string): void {
    const safeId = this.assertId(id);
    writePrivateTextAtomic(this.pathFor(agentId, "scripts", `${safeId}.ts`), source);
    writePrivateTextAtomic(this.pathFor(agentId, "scripts", `${safeId}.mjs`), compiled);
  }

  readSource(agentId: string, id: string): string | null {
    return readBoundedText(this.pathFor(agentId, "scripts", `${this.assertId(id)}.ts`), L.sourceMaxBytes);
  }

  ensureCompiledScriptPath(agentId: string, id: string): string {
    const safeId = this.assertId(id);
    const mjsPath = this.pathFor(agentId, "scripts", `${safeId}.mjs`);
    let isReg = false;
    try {
      isReg = lstatSync(mjsPath).isFile();
    } catch {}
    if (isReg) return mjsPath;
    const source = this.readSource(agentId, safeId);
    if (source === null) throw new LocalTriggerError("not_found", 404, `Trigger script source missing for ${safeId}`);
    writePrivateTextAtomic(mjsPath, compileTriggerSource(source));
    return mjsPath;
  }

  readState(agentId: string, id: string): Record<string, unknown> {
    const raw = readBoundedText(this.pathFor(agentId, "state", `${this.assertId(id)}.json`), L.stateMaxBytes);
    if (raw === null) return {};
    try {
      const parsed: unknown = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : {};
    } catch { return {}; }
  }

  writeState(agentId: string, id: string, state: Record<string, unknown>): void {
    writePrivateJsonAtomic(this.pathFor(agentId, "state", `${this.assertId(id)}.json`), state);
  }

  deleteState(agentId: string, id: string): void {
    try {
      unlinkSync(this.pathFor(agentId, "state", `${this.assertId(id)}.json`));
    } catch {}
  }

  deleteTriggerFiles(agentId: string, id: string): void {
    const safeId = this.assertId(id);
    for (const segs of [["scripts", `${safeId}.ts`], ["scripts", `${safeId}.mjs`], ["state", `${safeId}.json`]]) {
      try {
        unlinkSync(this.pathFor(agentId, ...segs));
      } catch {}
    }
  }

  purgeAgentDir(agentId: string): void {
    const dir = this.pathFor(agentId);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
}
