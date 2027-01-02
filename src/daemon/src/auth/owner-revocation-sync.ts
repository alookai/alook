import * as crypto from "node:crypto";
import * as fs from "node:fs";
import type * as http from "node:http";
import * as path from "node:path";
import type { DaemonImTriggerConfig } from "@alook/shared";
import { formatHandle } from "@alook/shared/lib/discriminator";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import type { OwnerBotProfilePin, OwnerTrustStore } from "./owner-trust-store.js";

export interface RevocationSyncControllerOpts {
  serverUrl: string;
  machineKey: string;
  stopSignal: AbortSignal;
  isStopping: () => boolean;
  retryDelaysMs?: readonly number[];
  refreshIntervalMs?: number;
  log: {
    info: (m: string, f?: Record<string, unknown>) => void;
    warn: (m: string, f?: Record<string, unknown>) => void;
  };
  onOpTelemetry?: (event: DaemonOpEvent) => void;
  onMachineAuthRotated?: () => void;
}

export function createOwnerRevocationSyncController(
  store: OwnerTrustStore | undefined,
  fallbackTelemetry: ((event: DaemonOpEvent) => void) | undefined,
  opts: RevocationSyncControllerOpts,
): { start: (fromLocalBootstrap?: boolean) => void; clear: () => void } {
  const retryDelays = opts.retryDelaysMs ?? [250, 750];
  const refreshMs = opts.refreshIntervalMs ?? 12 * 3_600_000;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  const clear = () => {
    if (retryTimer !== null) clearTimeout(retryTimer);
    if (refreshTimer !== null) clearInterval(refreshTimer);
    retryTimer = null;
    refreshTimer = null;
  };
  const safeTelemetry = (ev: DaemonOpEvent) => {
    try { (opts.onOpTelemetry ?? fallbackTelemetry)?.(ev); } catch {}
  };
  const sleepRetry = (ms: number): Promise<void> => opts.stopSignal.aborted
    ? Promise.resolve()
    : new Promise((resolve) => {
      const onAbort = () => {
        clearTimeout(t);
        resolve();
      };
      const t = setTimeout(() => {
        opts.stopSignal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      t.unref?.();
      opts.stopSignal.addEventListener("abort", onAbort, { once: true });
    });
  const applyFetchedRevocationList = (revocationList: unknown): string | null => {
    const hasLocalCrl = store!.hasValidLocalRevocationList();
    if (!revocationList) {
      if (hasLocalCrl) {
        opts.log.info("retained valid local CRL (cloud CRL not yet published)");
        return null;
      }
      opts.log.warn("rejected null owner revocation list while owner trust is pinned");
      return "null_revocation_list";
    }
    const applied = store!.applyRevocationList(revocationList);
    if (applied.ok) {
      opts.log.info("synced owner revocation list on reconnect", { rev: applied.trust.revocationRev });
      if (applied.machineAuthRotated) opts.onMachineAuthRotated?.();
      return null;
    }
    if (applied.code === "OWNER_REVOCATION_STALE") return null;
    if (applied.code === "OWNER_UNTRUSTED_SIGNER" && hasLocalCrl) {
      opts.log.info("retained valid local CRL (cloud CRL signed by different root)");
      return null;
    }
    opts.log.warn("rejected invalid owner revocation list on reconnect", { code: applied.code });
    return applied.code;
  };
  const syncOnce = async (syncOpts: { syncEpoch?: number; isPeriodicRefresh?: boolean }): Promise<void> => {
    if (opts.isStopping() || !store?.isPinned()) return;
    const t0 = performance.now();
    let syncEpoch = syncOpts.syncEpoch ?? 0;
    if (syncOpts.isPeriodicRefresh && !store.hasValidLocalRevocationList()) {
      syncEpoch = store.beginRevocationSyncEpoch();
    }
    let lastErrCode = "sync_failed";
    let succeeded = false;
    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
      if (opts.isStopping() || opts.stopSignal.aborted) return;
      try {
        const res = await fetch(`${opts.serverUrl}/api/community/daemon/owner-revocations`, {
          method: "GET",
          headers: { authorization: `Bearer ${opts.machineKey}` },
          signal: AbortSignal.any([opts.stopSignal, AbortSignal.timeout(3_000)]),
        });
        if (res.ok) {
          const data = (await res.json()) as { revocationList?: unknown };
          const errCode = applyFetchedRevocationList(data.revocationList);
          if (!errCode) {
            if (syncEpoch > 0) store.markRevocationSyncSucceeded(syncEpoch);
            succeeded = true;
            break;
          }
          lastErrCode = errCode;
        } else {
          lastErrCode = `http_${res.status}`;
          opts.log.warn("owner revocation sync returned non-ok status", { status: res.status, attempt });
        }
      } catch (error) {
        lastErrCode = "network_error";
        opts.log.warn("owner revocation sync on reconnect failed", {
          attempt,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (attempt < retryDelays.length) await sleepRetry(retryDelays[attempt]!);
    }
    if (succeeded) {
      safeTelemetry({
        kind: "operation",
        name: "owner_auth.revocation_sync",
        outcome: "ok",
        durationMs: Math.max(0, Math.round(performance.now() - t0)),
      });
      return;
    }
    safeTelemetry({ kind: "operation", name: "owner_auth.revocation_sync", outcome: "error", errorCode: lastErrCode });
    if (syncOpts.isPeriodicRefresh && store.hasValidLocalRevocationList()) return;
    if (syncEpoch > 0) store.markRevocationSyncFailed(syncEpoch);
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void syncOnce({ syncEpoch });
    }, 15_000);
    retryTimer.unref?.();
  };
  const ensureRefreshTimer = () => {
    if (refreshTimer !== null) clearInterval(refreshTimer);
    if (refreshMs > 0) {
      refreshTimer = setInterval(() => {
        if (opts.isStopping() || !store?.isPinned()) return;
        void syncOnce({ isPeriodicRefresh: true }).catch(() => {});
      }, refreshMs);
      refreshTimer.unref?.();
    }
  };
  const start = (fromLocalBootstrap = false) => {
    if (opts.isStopping() || !store?.isPinned()) return;
    ensureRefreshTimer();
    if (fromLocalBootstrap && store.hasValidLocalRevocationList()) {
      void syncOnce({ isPeriodicRefresh: true }).catch(() => {});
      return;
    }
    const syncEpoch = store.beginRevocationSyncEpoch();
    if (syncEpoch <= 0) return;
    void syncOnce({ syncEpoch }).catch((error) => {
      opts.log.warn("owner revocation sync failed", { error: String(error) });
    });
  };
  return { start, clear };
}

export function watchOwnerTrustFile(
  store: Pick<OwnerTrustStore, "trustFilePath" | "getStatus">,
  onChange: () => void,
  signal?: AbortSignal,
): () => void {
  if (signal?.aborted) return () => {};
  const watchKey = (): string => {
    const st = store.getStatus(true);
    return !st.pinned ? "unpinned" : "corrupt" in st ? "corrupt" : st.trust.rootKeyId;
  };
  let lastKey = watchKey();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const baseName = path.basename(store.trustFilePath);
  let watcher: fs.FSWatcher | null = null;
  const cleanup = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    watcher?.close();
    watcher = null;
  };
  try {
    watcher = fs.watch(path.dirname(store.trustFilePath), { persistent: false }, (_ev, filename) => {
      if (filename && filename.toString() !== baseName) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        const next = watchKey();
        if (next === lastKey) return;
        lastKey = next;
        onChange();
      }, 150);
      timer.unref?.();
    });
    watcher.on("error", () => {});
  } catch { return () => {}; }
  signal?.addEventListener("abort", cleanup, { once: true });
  return () => {
    signal?.removeEventListener("abort", cleanup);
    cleanup();
  };
}

export function buildOwnerTrustSeeds(
  botSync: {
    listBotIds(): string[];
    getBot(id: string): { name?: string; description?: string; discriminator?: string } | undefined;
  },
  listTriggerConfigs: () => DaemonImTriggerConfig[],
): {
  seedBotIds: string[];
  seedBotProfiles: Record<string, OwnerBotProfilePin>;
  seedImTriggers: DaemonImTriggerConfig[];
} {
  const seedBotIds = botSync.listBotIds();
  const seedBotProfiles: Record<string, OwnerBotProfilePin> = {};
  for (const id of seedBotIds) {
    const b = botSync.getBot(id);
    if (b?.name) {
      seedBotProfiles[id] = {
        name: b.name,
        ...(b.description !== undefined ? { description: b.description } : {}),
        ...(b.discriminator !== undefined ? { discriminator: b.discriminator } : {}),
      };
    }
  }
  return { seedBotIds, seedBotProfiles, seedImTriggers: listTriggerConfigs() };
}

export const LOCAL_BRIDGE_NATIVE_REBIND_SECRET_ENV = "ALOOK_DESKTOP_NATIVE_REBIND_SECRET";
export const LOCAL_BRIDGE_NATIVE_REBIND_HEADER = "x-alook-native-rebind-secret";
const MIN_NATIVE_REBIND_SECRET_LEN = 32;
export const KNOWN_LOCAL_TRUST_PATHS = new Set<string>([
  "/v1/owner-trust/status", "/v1/owner-trust/bootstrap", "/v1/owner-trust/rebind",
  "/v1/owner-trust/machine-cert", "/v1/owner-trust/revoke",
  "/v1/owner-trust/complete-bot-pair",
]);

export function emitLocalTrustBridgeReject(
  onTelemetry: ((event: DaemonOpEvent) => void) | undefined, pathname: string, errorCode: string,
): void {
  const target = KNOWN_LOCAL_TRUST_PATHS.has(pathname) ? pathname : "unknown_route";
  try {
    onTelemetry?.({ kind: "operation", name: "owner_auth.bridge_reject", target, outcome: "error", errorCode });
  } catch {}
}

export function timingSafeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.byteLength === bufB.byteLength && crypto.timingSafeEqual(bufA, bufB);
}

export function isNativeRebindAuthorized(
  req: Pick<http.IncomingMessage, "headers">,
  secretOrEnv: string | Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const expected = (typeof secretOrEnv === "string" ? secretOrEnv : secretOrEnv[LOCAL_BRIDGE_NATIVE_REBIND_SECRET_ENV])
    ?.trim();
  if (!expected || expected.length < MIN_NATIVE_REBIND_SECRET_LEN) return false;
  const raw = req.headers[LOCAL_BRIDGE_NATIVE_REBIND_HEADER];
  const supplied = Array.isArray(raw) ? raw[0] : raw;
  return typeof supplied === "string" && supplied.length > 0 && timingSafeEqualUtf8(supplied, expected);
}

export function resolveOwnerHandleForAgent(
  botSync: { getBot(id: string): { ownerName?: string; ownerDiscriminator?: string } | undefined },
  ownerGateway: { getPinnedOwnerHandle(): string | undefined; isPinned(): boolean } | undefined,
  agentId: string,
): string | undefined {
  const bot = botSync.getBot(agentId);
  const synced = bot?.ownerName && bot?.ownerDiscriminator
    ? formatHandle(bot.ownerName, bot.ownerDiscriminator)
    : undefined;
  return synced ?? ownerGateway?.getPinnedOwnerHandle();
}
