import type { DevPortProfile } from "@alook/shared";
import { SELF_HOSTED_SERVICES, type ServiceKey } from "./service-topology.js";
import { readFileSync, existsSync, unlinkSync } from "fs";
import { PID_FILE } from "./constants.js";
import { writePrivateFile } from "./secrets.js";

type PidRecord = Partial<Record<ServiceKey, number>> & { ports?: Partial<DevPortProfile> };

export function isValidServicePid(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 1;
}

export function readPids(): PidRecord {
  if (!existsSync(PID_FILE)) return {};
  try {
    const raw: unknown = JSON.parse(readFileSync(PID_FILE, "utf-8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const parsed = raw as Record<string, unknown>;
    const record: PidRecord = {};
    for (const { key } of SELF_HOSTED_SERVICES) {
      if (isValidServicePid(parsed[key])) record[key] = parsed[key];
    }
    if (parsed.ports && typeof parsed.ports === "object" && !Array.isArray(parsed.ports)) {
      record.ports = parsed.ports as Partial<DevPortProfile>;
    }
    return record;
  } catch {
    return {};
  }
}

export function writePids(pids: PidRecord): void {
  writePrivateFile(PID_FILE, JSON.stringify(pids, null, 2));
}

export function clearPids(): void {
  if (existsSync(PID_FILE)) unlinkSync(PID_FILE);
}

export function isAlive(pid: number): boolean {
  if (!isValidServicePid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
