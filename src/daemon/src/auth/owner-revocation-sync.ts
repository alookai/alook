import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import type { OwnerTrustStore } from "./owner-trust-store.js";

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
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (refreshTimer !== null) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
  };
  const safeTelemetry = (ev: DaemonOpEvent) => {
    try { (opts.onOpTelemetry ?? fallbackTelemetry)?.(ev); } catch {}
  };
  const sleepRetry = (ms: number): Promise<void> => new Promise((resolve) => {
    if (opts.stopSignal.aborted) {
      resolve();
      return;
    }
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
          const hasLocalCrl = store.hasValidLocalRevocationList();
          let valid = true;
          if (data.revocationList) {
            const applied = store.applyRevocationList(data.revocationList);
            if (applied.ok) {
              opts.log.info("synced owner revocation list on reconnect", { rev: applied.trust.revocationRev });
            } else if (applied.code !== "OWNER_REVOCATION_STALE") {
              if (applied.code === "OWNER_UNTRUSTED_SIGNER" && hasLocalCrl) {
                opts.log.info("retained valid local CRL (cloud CRL signed by different root)");
              } else {
                opts.log.warn("rejected invalid owner revocation list on reconnect", { code: applied.code });
                lastErrCode = applied.code;
                valid = false;
              }
            }
          } else if (hasLocalCrl) {
            opts.log.info("retained valid local CRL (cloud CRL not yet published)");
          } else {
            opts.log.warn("rejected null owner revocation list while owner trust is pinned");
            lastErrCode = "null_revocation_list";
            valid = false;
          }
          if (valid) {
            if (syncEpoch > 0) store.markRevocationSyncSucceeded(syncEpoch);
            succeeded = true;
            break;
          }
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
    safeTelemetry({
      kind: "operation", name: "owner_auth.revocation_sync", outcome: "error", errorCode: lastErrCode,
    });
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
