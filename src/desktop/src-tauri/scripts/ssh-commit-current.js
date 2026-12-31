"use strict";
const crypto = require("node:crypto"), fs = require("node:fs"), path = require("node:path");
const [root, nodeVersion, slot, minSec, tsRaw, updatedAt] = process.argv.slice(2);
const ts = Number(tsRaw), envTo = Number(process.env.ALOOK_SSH_LOCK_TIMEOUT_MS);
const EXCL = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
const LOCK_TIMEOUT_MS = Number.isFinite(envTo) && envTo > 0 ? envTo : 30000;
const DEAD_AGE_MS = 15000, CORRUPT_AGE_MS = 20000, MAX_BYTES = 65536;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/;
const okOr = (code, fn) => {
  try {
    fn();
    return true;
  } catch (e) {
    if (e?.code === code) return false;
    throw e;
  }
};
const parseVer = (raw) => {
  const m = typeof raw === "string" && SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  const c = [Number(m[1]), Number(m[2]), Number(m[3])], p = m[4] ? m[4].split(".") : [];
  return c.every(Number.isSafeInteger) && !p.some((s) => !s || /^0\d+$/.test(s)) ? { c, p } : null;
};
const cmpVer = (aRaw, bRaw) => {
  const a = parseVer(aRaw), b = parseVer(bRaw);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i += 1) if (a.c[i] !== b.c[i]) return Math.sign(a.c[i] - b.c[i]);
  if (!a.p.length || !b.p.length) return Math.sign(b.p.length - a.p.length);
  for (let i = 0; i < Math.max(a.p.length, b.p.length); i += 1) {
    const x = a.p[i], y = b.p[i];
    if (x === y) continue;
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
    return xn && yn ? Math.sign(Number(x) - Number(y)) : (xn !== yn ? (xn ? -1 : 1) : (x < y ? -1 : 1));
  }
  return 0;
};
const writeExcl = (dest, data) => {
  const fd = fs.openSync(dest, EXCL, 0o600);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
};
const isPidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e?.code === "ESRCH") return false;
    if (e?.code === "EPERM") return true;
  }
  if (process.platform === "linux") {
    try {
      const s = fs.readFileSync(`/proc/${pid}/stat`, "utf8"), rp = s.lastIndexOf(")");
      if (rp !== -1 && s.slice(rp + 1).trimStart().startsWith("Z")) return false;
    } catch (e) {
      if (e?.code === "ENOENT") return false;
    }
  }
  return true;
};
const inspectLock = (p, nowMs) => {
  let st = null, raw = null;
  okOr("ENOENT", () => {
    st = fs.lstatSync(p);
    if (st.isSymbolicLink()) throw new Error(`symlink_rejected: ${p}`);
    if (st.isFile() && st.size <= MAX_BYTES) raw = fs.readFileSync(p);
  });
  if (!raw) return null;
  let rec = null;
  try {
    const r = JSON.parse(raw.toString("utf8"));
    if (r && Number.isInteger(r.pid) && r.pid > 1 && r.ownerToken && r.acquiredAt) rec = r;
  } catch {}
  const stale = nowMs !== undefined
    && (rec ? (!isPidAlive(rec.pid) && nowMs - st.mtimeMs >= DEAD_AGE_MS) : nowMs - st.mtimeMs >= CORRUPT_AGE_MS);
  return { dev: st.dev, ino: st.ino, ms: st.mtimeMs, raw, rec, stale };
};
const sameObs = (a, b) => Boolean(a && b && a.dev === b.dev && a.ino === b.ino && a.ms === b.ms && a.raw.equals(b.raw));
const lockJson = (tok, ms) => JSON.stringify({ pid: process.pid, ownerToken: tok, acquiredAt: new Date(ms) });
const releaseOwned = (p, tok) => {
  try {
    if (inspectLock(p)?.rec?.ownerToken === tok) fs.unlinkSync(p);
  } catch {}
};
const evictStale = (lockPath, exp, nowMs) => {
  const gate = path.join(root, ".current.node-evict.lock"), owner = crypto.randomBytes(16).toString("hex");
  const grab = () => okOr("EEXIST", () => writeExcl(gate, lockJson(owner, nowMs)));
  const rmSame = (p, e) => {
    const c = inspectLock(p, Date.now());
    return Boolean(c?.stale && sameObs(c, e)) && (okOr("ENOENT", () => fs.unlinkSync(p)) || true);
  };
  let g;
  if (!grab() && !((g = inspectLock(gate, nowMs))?.stale && rmSame(gate, g) && grab())) return false;
  try {
    return rmSame(lockPath, exp);
  } finally {
    releaseOwned(gate, owner);
  }
};
if (!root || !parseVer(nodeVersion) || !parseVer(slot) || !parseVer(minSec)
  || !Number.isSafeInteger(ts) || ts < 0 || typeof updatedAt !== "string" || !updatedAt.trim()) {
  throw new Error("invalid_commit_args");
}
const lockPath = path.join(root, "current.lock"), target = path.join(root, "current.json");
const token = crypto.randomBytes(16).toString("hex"), tag = `${process.pid}.${token.slice(0, 8)}`;
const lockTmp = path.join(root, `.current.lock.tmp.${tag}`), tmp = path.join(root, `.current.json.tmp.${tag}`);
const sleepBuf = new Int32Array(new SharedArrayBuffer(4)), deadline = Date.now() + LOCK_TIMEOUT_MS;
writeExcl(lockTmp, lockJson(token, Date.now()));
let locked = false, prevObs = null, wroteTmp = false;
try {
  while (!locked) {
    if ((locked = okOr("EEXIST", () => fs.linkSync(lockTmp, lockPath)))) break;
    const nowMs = Date.now(), cur = inspectLock(lockPath, nowMs), obs = cur?.stale ? cur : null;
    if (obs && sameObs(obs, prevObs) && nowMs < deadline) {
      prevObs = null;
      if (evictStale(lockPath, obs, nowMs)) continue;
    } else prevObs = obs;
    if (Date.now() >= deadline) throw new Error("lock_timeout");
    Atomics.wait(sleepBuf, 0, 0, 50);
  }
  let prev = null;
  const hasPrev = okOr("ENOENT", () => {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_BYTES) throw new Error("unsafe_current_json");
    prev = JSON.parse(fs.readFileSync(target, "utf8"));
  });
  if (hasPrev) {
    const okOpt = (v) => v === undefined || parseVer(v) !== null;
    if (!prev || typeof prev !== "object" || Array.isArray(prev) || prev.schemaVersion !== 1
      || !parseVer(prev.currentSlot) || !parseVer(prev.minSecurityVersion) || !okOpt(prev.previousSlot)
      || !okOpt(prev.nodeVersion) || !Number.isSafeInteger(prev.highestManifestTimestamp)
      || prev.highestManifestTimestamp < 0 || typeof prev.updatedAt !== "string" || !prev.updatedAt.trim()) {
      throw new Error("corrupt_current_json");
    }
    if (ts < prev.highestManifestTimestamp || cmpVer(minSec, prev.minSecurityVersion) < 0
      || cmpVer(slot, prev.currentSlot) < 0) throw new Error("downgrade_rejected");
  }
  if (cmpVer(slot, minSec) < 0) throw new Error("slot_below_security_floor");
  const cand = prev && (prev.currentSlot !== slot ? prev.currentSlot : prev.previousSlot);
  const previousSlot = cand && parseVer(cand) && cmpVer(cand, minSec) >= 0 && cand !== slot ? cand : null;
  const next = {
    schemaVersion: 1, nodeVersion, currentSlot: slot, ...(previousSlot ? { previousSlot } : {}),
    minSecurityVersion: minSec, highestManifestTimestamp: prev ? Math.max(ts, prev.highestManifestTimestamp) : ts,
    updatedAt,
  };
  writeExcl(tmp, `${JSON.stringify(next, null, 2)}\n`);
  wroteTmp = true;
  fs.renameSync(tmp, target);
  wroteTmp = false;
} finally {
  fs.rmSync(lockTmp, { force: true });
  if (wroteTmp) fs.rmSync(tmp, { force: true });
  if (locked) releaseOwned(lockPath, token);
}
