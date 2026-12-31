"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const [root, nodeVersion, slot, minSec, tsRaw, updatedAt] = process.argv.slice(2);
const EXCL = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
const rawTimeout = Number(process.env.ALOOK_SSH_LOCK_TIMEOUT_MS);
const LOCK_TIMEOUT_MS = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 30000;
const DEAD_AGE_MS = 15000;
const CORRUPT_AGE_MS = 20000;
const MAX_BYTES = 65536;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/;

function onCode(fn, code, fallback) {
  try {
    return fn();
  } catch (err) {
    if (err && err.code === code) return fallback;
    throw err;
  }
}

function parseVersion(raw) {
  const m = typeof raw === "string" && SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  const core = [Number(m[1]), Number(m[2]), Number(m[3])];
  const pre = m[4] ? m[4].split(".") : [];
  if (!core.every((n) => Number.isSafeInteger(n) && n >= 0) || pre.some((s) => !s || /^0\d+$/.test(s))) return null;
  return { core, pre };
}

function compareVersion(leftRaw, rightRaw) {
  const l = parseVersion(leftRaw);
  const r = parseVersion(rightRaw);
  if (!l || !r) return null;
  for (let i = 0; i < 3; i += 1) {
    if (l.core[i] !== r.core[i]) return Math.sign(l.core[i] - r.core[i]);
  }
  if (!l.pre.length || !r.pre.length) return l.pre.length === r.pre.length ? 0 : (l.pre.length ? -1 : 1);
  for (let i = 0; i < Math.max(l.pre.length, r.pre.length); i += 1) {
    const a = l.pre[i];
    const b = r.pre[i];
    if (a === b) continue;
    if (a === undefined || b === undefined) return a === undefined ? -1 : 1;
    const an = /^\d+$/.test(a);
    const bn = /^\d+$/.test(b);
    if (an && bn) {
      const diff = Math.sign(Number(a) - Number(b));
      if (diff !== 0) return diff;
    } else {
      return an !== bn ? (an ? -1 : 1) : (a < b ? -1 : 1);
    }
  }
  return 0;
}

function writeExclusive(dest, data) {
  const fd = fs.openSync(dest, EXCL, 0o600);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function parseLock(rawBytes) {
  try {
    const r = JSON.parse(rawBytes.toString("utf8"));
    return r && Number.isInteger(r.pid) && r.pid > 1 && typeof r.ownerToken === "string"
      && r.ownerToken && typeof r.acquiredAt === "string" && r.acquiredAt ? r : null;
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err && err.code === "ESRCH") return false;
    if (err && err.code === "EPERM") return true;
  }
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const rp = stat.lastIndexOf(")");
      if (rp !== -1 && stat.slice(rp + 1).trimStart().startsWith("Z")) return false;
    } catch (err) {
      if (err && err.code === "ENOENT") return false;
    }
  }
  return true;
}

function inspectStale(lockPath, nowMs) {
  const st = onCode(() => fs.lstatSync(lockPath), "ENOENT", null);
  if (!st) return null;
  if (st.isSymbolicLink()) throw new Error(`symlink_rejected: ${lockPath}`);
  if (!st.isFile() || st.size > MAX_BYTES) return null;
  const rawBytes = onCode(() => fs.readFileSync(lockPath), "ENOENT", null);
  if (!rawBytes) return null;
  const rec = parseLock(rawBytes);
  const age = nowMs - st.mtimeMs;
  const stale = rec ? (!isPidAlive(rec.pid) && age >= DEAD_AGE_MS) : age >= CORRUPT_AGE_MS;
  return stale ? { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, rawBytes } : null;
}

function sameObs(a, b) {
  return Boolean(
    a && b && a.dev === b.dev && a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.rawBytes.equals(b.rawBytes),
  );
}

function unlinkVerified(filePath, expected) {
  if (!sameObs(inspectStale(filePath, Date.now()), expected)) return false;
  return onCode(() => {
    fs.unlinkSync(filePath);
    return true;
  }, "ENOENT", true);
}

function releaseOwned(lockPath, ownerToken) {
  try {
    const st = onCode(() => fs.lstatSync(lockPath), "ENOENT", null);
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_BYTES) return;
    const rec = parseLock(fs.readFileSync(lockPath));
    if (rec && rec.ownerToken === ownerToken) fs.unlinkSync(lockPath);
  } catch {
    // Best-effort lock cleanup.
  }
}

function tryEvict(managedRoot, lockPath, expected, nowMs) {
  const evictPath = path.join(managedRoot, ".current.node-evict.lock");
  const owner = crypto.randomBytes(16).toString("hex");
  const payload = JSON.stringify({ pid: process.pid, ownerToken: owner, acquiredAt: new Date(nowMs).toISOString() });
  const openGate = () => onCode(() => {
    writeExclusive(evictPath, payload);
    return true;
  }, "EEXIST", false);
  let ok = openGate();
  if (!ok) {
    const stale = inspectStale(evictPath, nowMs);
    ok = Boolean(stale && unlinkVerified(evictPath, stale) && openGate());
  }
  if (!ok) return false;
  try {
    return unlinkVerified(lockPath, expected);
  } finally {
    releaseOwned(evictPath, owner);
  }
}

const ts = Number(tsRaw);
if (
  !root || !parseVersion(nodeVersion) || !parseVersion(slot) || !parseVersion(minSec)
  || !Number.isSafeInteger(ts) || ts < 0 || typeof updatedAt !== "string" || !updatedAt.trim()
) {
  throw new Error("invalid_commit_args");
}

const lockPath = path.join(root, "current.lock");
const target = path.join(root, "current.json");
const token = crypto.randomBytes(16).toString("hex");
const lockTmp = path.join(root, `.current.lock.tmp.${process.pid}.${token.slice(0, 8)}`);
writeExclusive(
  lockTmp,
  JSON.stringify({ pid: process.pid, ownerToken: token, acquiredAt: new Date().toISOString() }),
);
const deadline = Date.now() + LOCK_TIMEOUT_MS;
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
let locked = false;
let prevObs = null;

try {
  while (true) {
    locked = onCode(() => {
      fs.linkSync(lockTmp, lockPath);
      return true;
    }, "EEXIST", false);
    if (locked) break;
    const nowMs = Date.now();
    const obs = inspectStale(lockPath, nowMs);
    if (obs && sameObs(obs, prevObs) && nowMs < deadline) {
      prevObs = null;
      if (tryEvict(root, lockPath, obs, nowMs)) continue;
    } else {
      prevObs = obs;
    }
    if (Date.now() >= deadline) throw new Error("lock_timeout");
    Atomics.wait(sleepBuf, 0, 0, 50);
  }
} finally {
  try {
    fs.rmSync(lockTmp, { force: true });
  } catch {
    // Best-effort temp cleanup.
  }
}

try {
  const st = onCode(() => fs.lstatSync(target), "ENOENT", null);
  let prev = null;
  if (st) {
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_BYTES) throw new Error("unsafe_current_json");
    prev = JSON.parse(fs.readFileSync(target, "utf8"));
    const optVer = (v) => v === undefined || (typeof v === "string" && parseVersion(v) !== null);
    if (
      !prev || typeof prev !== "object" || Array.isArray(prev) || prev.schemaVersion !== 1
      || !parseVersion(prev.currentSlot) || !parseVersion(prev.minSecurityVersion)
      || !optVer(prev.previousSlot) || !optVer(prev.nodeVersion)
      || !Number.isSafeInteger(prev.highestManifestTimestamp) || prev.highestManifestTimestamp < 0
      || typeof prev.updatedAt !== "string" || !prev.updatedAt.trim()
    ) {
      throw new Error("corrupt_current_json");
    }
    if (
      ts < prev.highestManifestTimestamp || compareVersion(minSec, prev.minSecurityVersion) < 0
      || compareVersion(slot, prev.currentSlot) < 0
    ) {
      throw new Error("downgrade_rejected");
    }
  }
  if (compareVersion(slot, minSec) < 0) throw new Error("slot_below_security_floor");
  const cand = prev && (prev.currentSlot !== slot ? prev.currentSlot : prev.previousSlot);
  const previousSlot = cand && parseVersion(cand) && compareVersion(cand, minSec) >= 0 && cand !== slot ? cand : null;
  const next = {
    schemaVersion: 1,
    nodeVersion,
    currentSlot: slot,
    ...(previousSlot ? { previousSlot } : {}),
    minSecurityVersion: minSec,
    highestManifestTimestamp: prev ? Math.max(ts, prev.highestManifestTimestamp) : ts,
    updatedAt,
  };
  const tmp = path.join(root, `.current.json.tmp.${process.pid}.${token.slice(0, 8)}`);
  writeExclusive(tmp, `${JSON.stringify(next, null, 2)}\n`);
  try {
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Best-effort temp cleanup.
    }
    throw err;
  }
} finally {
  if (locked) releaseOwned(lockPath, token);
}
