import { randomUUID } from "node:crypto";
import { E2eeEnvelopeError, openTunnelRes, sealTunnelReq, type MachineE2eeKeyPair } from "../clones/e2ee.js";
import {
  E2EE_KEY_MISMATCH_ACTIONABLE_ERROR,
  E2EE_KEY_PIN_MISMATCH_CODE,
  E2EE_KEY_PIN_MISMATCH_ERROR,
  E2EE_PIN_STORE_CORRUPT_CODE,
  E2EE_PIN_STORE_CORRUPT_ERROR,
  E2EE_UPGRADE_REQUIRED_CODE,
  E2EE_UPGRADE_REQUIRED_ERROR,
  E2eeTrustStoreError,
  PeerKeyPinStore,
} from "../clones/e2ee-trust.js";
import { PiiError } from "../pii/evaluator.js";
import type { PiiProxy } from "../pii/proxy.js";
import type { SyncedPiiPipeline } from "../pii/store.js";
import {
  E2EE_PUBKEY_RE,
  REMOTE_TUNNEL_TIMEOUT_MS,
  isSamePhysicalHost,
  parseLocalClonesTarget,
  sameHostForbiddenBody,
  type MachineTunnelResFrame,
} from "../server/contract.js";
import type { CredentialBroker, InternalRegistration } from "./credential-broker.js";
import type { UpstreamFetchInit, UpstreamFetchResponse } from "./proxy-attachment-transport.js";

export interface LocalClonesInnerRequest {
  method: string;
  pathname: string;
  query?: Record<string, string>;
  body?: Record<string, unknown>;
  piiSync?: SyncedPiiPipeline;
  piiSyncRevision?: number;
}

export interface RemoteTunnelClient {
  sendTunnelRpc(
    targetMachineId: string,
    reg: InternalRegistration,
    inner: LocalClonesInnerRequest,
  ): Promise<{ status: number; body: unknown }>;
}

interface CachedPeerInfo {
  pubKey: string;
  hostFingerprint?: string;
}

function validateRemoteChannels(
  pathname: string,
  method: string,
  status: number,
  body: unknown,
  remoteMachineId: string,
): boolean {
  if (status < 200 || status >= 300) return true;
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const obj = body as Record<string, unknown>;
  const okChannel = (channel: unknown): boolean => {
    if (typeof channel !== "string") return false;
    const parsed = parseLocalClonesTarget(channel);
    return parsed?.machineId === remoteMachineId && parsed.seq === null;
  };
  if (pathname === "/__alook/local/clones/messages" && method === "GET") {
    return Array.isArray(obj.items)
      && obj.items.every((m) => okChannel((m as { channel?: unknown })?.channel));
  }
  if (pathname === "/__alook/local/clones/messages" && method === "POST") {
    return obj.state !== "sent" || okChannel((obj.message as { channel?: unknown })?.channel);
  }
  if (pathname === "/api/community/users/me/inbox/pull") {
    return (
      Array.isArray(obj.messages)
      && obj.messages.every((m) => okChannel((m as { channel?: unknown })?.channel))
      && (!Array.isArray(obj.ackApplied)
        || obj.ackApplied.every((c) => okChannel((c as { channel?: unknown })?.channel)))
    );
  }
  return true;
}

export function createRemoteTunnelClient(deps: {
  fetchUpstream: (pathname: string, init: UpstreamFetchInit) => Promise<UpstreamFetchResponse>;
  broker: CredentialBroker;
  selfMachineId?: string;
  selfHostFingerprint?: string;
  e2eeKey?: MachineE2eeKeyPair;
  peerKeyPinStore?: PeerKeyPinStore;
  piiProxy?: PiiProxy;
  timeoutMs?: number;
}): RemoteTunnelClient {
  const peerCache = new Map<string, CachedPeerInfo>();
  const piiSyncedRevisions = new Map<string, number>();
  const peerKeyPinStore = deps.peerKeyPinStore ?? new PeerKeyPinStore();
  let lastPinRevision = -1;
  const timeoutMs = deps.timeoutMs ?? (REMOTE_TUNNEL_TIMEOUT_MS + 2_000);

  const botHeaders = (reg: InternalRegistration, extra?: Record<string, string>) => ({
    authorization: `Bearer ${reg.runnerKey}`,
    [deps.broker.headerNames.agentId.toLowerCase()]: reg.agentId,
    [deps.broker.headerNames.client.toLowerCase()]: deps.broker.clientLabel,
    [deps.broker.headerNames.capabilities.toLowerCase()]: [...reg.capabilities].join(","),
    ...(extra ?? {}),
  });

  const tunnelErr = (
    status: number,
    code: string,
    error: string,
    hint?: string,
  ): { status: number; body: Record<string, unknown> } => ({
    status,
    body: { error, code, ...(hint ? { hint } : {}) },
  });

  const peerCacheKey = (agentId: string, targetMachineId: string): string =>
    `${agentId}\0${targetMachineId}`;

  const resolvePeerInfo = async (
    targetMachineId: string,
    reg: InternalRegistration,
  ): Promise<{ ok: true; peer: CachedPeerInfo } | { ok: false; status: number; body: unknown }> => {
    const cacheKey = peerCacheKey(reg.agentId, targetMachineId);
    let pinned: string | undefined;
    try {
      const rev = peerKeyPinStore.revision();
      if (lastPinRevision !== -1 && rev !== lastPinRevision) {
        peerCache.clear();
        piiSyncedRevisions.clear();
      }
      lastPinRevision = rev;
      pinned = peerKeyPinStore.get(reg.agentId, targetMachineId);
    } catch (err) {
      return {
        ok: false,
        ...(err instanceof E2eeTrustStoreError
          ? tunnelErr(503, err.code, err.message)
          : tunnelErr(503, E2EE_PIN_STORE_CORRUPT_CODE, E2EE_PIN_STORE_CORRUPT_ERROR)),
      };
    }
    const cached = peerCache.get(cacheKey);
    if (cached) {
      if (pinned && cached.pubKey !== pinned) {
        return {
          ok: false,
          ...tunnelErr(403, E2EE_KEY_PIN_MISMATCH_CODE, E2EE_KEY_PIN_MISMATCH_ERROR),
        };
      }
      return { ok: true, peer: cached };
    }
    const r = await deps.fetchUpstream(
      `/api/community/machines/${encodeURIComponent(targetMachineId)}`,
      { method: "GET", headers: botHeaders(reg), signal: AbortSignal.timeout(timeoutMs) },
    );
    const json = (await r.json().catch(() => null)) as {
      e2eePubKey?: unknown;
      hostFingerprint?: unknown;
      error?: string;
      code?: string;
    } | null;
    if (!r.ok) {
      return {
        ok: false,
        status: r.status || 502,
        body: json ?? { error: "failed to resolve target machine", code: "MACHINE_UNAVAILABLE" },
      };
    }
    if (typeof json?.e2eePubKey !== "string" || !E2EE_PUBKEY_RE.test(json.e2eePubKey)) {
      return {
        ok: false,
        ...tunnelErr(426, E2EE_UPGRADE_REQUIRED_CODE, E2EE_UPGRADE_REQUIRED_ERROR),
      };
    }
    if (pinned && json.e2eePubKey !== pinned) {
      return {
        ok: false,
        ...tunnelErr(403, E2EE_KEY_PIN_MISMATCH_CODE, E2EE_KEY_PIN_MISMATCH_ERROR),
      };
    }
    const peer: CachedPeerInfo = {
      pubKey: json.e2eePubKey,
      ...(typeof json.hostFingerprint === "string" && json.hostFingerprint
        ? { hostFingerprint: json.hostFingerprint }
        : {}),
    };
    peerCache.set(cacheKey, peer);
    return { ok: true, peer };
  };

  const executeSingleRpc = async (
    targetMachineId: string,
    reg: InternalRegistration,
    peerPubKey: string,
    sealedInner: LocalClonesInnerRequest,
  ): Promise<{ status: number; body: unknown }> => {
    const requestId = randomUUID();
    const aadCtx = {
      src: deps.selfMachineId!,
      dst: targetMachineId,
      agentId: reg.agentId,
      requestId,
      kind: "rpc" as const,
    };
    const { envelope, resKey } = sealTunnelReq(deps.e2eeKey!, peerPubKey, aadCtx, sealedInner);
    const up = await deps.fetchUpstream(
      `/api/community/machines/${encodeURIComponent(targetMachineId)}/local-clones/tunnel`,
      {
        method: "POST",
        headers: botHeaders(reg, { "content-type": "application/json" }),
        body: JSON.stringify({ requestId, envelope }),
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    const wire = (await up.json().catch(() => null)) as Partial<MachineTunnelResFrame> | null;
    if (!wire || typeof wire !== "object") {
      return tunnelErr(502, "invalid_upstream_response", "remote tunnel returned non-JSON response");
    }
    if (up.status === 426 && wire.code === E2EE_UPGRADE_REQUIRED_CODE) {
      return tunnelErr(426, E2EE_UPGRADE_REQUIRED_CODE, E2EE_UPGRADE_REQUIRED_ERROR);
    }
    if (up.status === 409 && wire.code === "E2EE_KEY_MISMATCH") {
      return tunnelErr(409, "E2EE_KEY_MISMATCH", E2EE_KEY_MISMATCH_ACTIONABLE_ERROR);
    }
    if (up.status === 403 && wire.code === E2EE_KEY_PIN_MISMATCH_CODE) {
      return tunnelErr(403, E2EE_KEY_PIN_MISMATCH_CODE, E2EE_KEY_PIN_MISMATCH_ERROR);
    }
    if (up.status !== 200 || !wire.envelope) {
      return tunnelErr(
        up.status || 502,
        wire.code ?? "rpc_failed",
        wire.error ?? "remote tunnel failed",
        typeof wire.hint === "string" && wire.hint ? wire.hint : undefined,
      );
    }
    let decrypted: { status: number; body: unknown };
    try {
      decrypted = openTunnelRes<{ status: number; body: unknown }>(resKey, aadCtx, wire.envelope);
    } catch (err) {
      if (err instanceof E2eeEnvelopeError && err.code === E2EE_UPGRADE_REQUIRED_CODE) {
        return tunnelErr(426, E2EE_UPGRADE_REQUIRED_CODE, E2EE_UPGRADE_REQUIRED_ERROR);
      }
      if (err instanceof E2eeEnvelopeError && err.code === "E2EE_STALE_ENVELOPE") {
        return tunnelErr(409, "E2EE_STALE_ENVELOPE", err.message);
      }
      throw err;
    }
    if (!validateRemoteChannels(sealedInner.pathname, sealedInner.method, decrypted.status, decrypted.body, targetMachineId)) {
      return tunnelErr(502, "invalid_upstream_response", "remote machine returned invalid channel payload");
    }
    peerKeyPinStore.pin(reg.agentId, targetMachineId, peerPubKey);
    return { status: decrypted.status, body: decrypted.body };
  };

  return {
    async sendTunnelRpc(targetMachineId, reg, inner) {
      if (!deps.selfMachineId || !deps.e2eeKey) {
        return tunnelErr(503, "clones_unavailable", "remote local clones E2EE unavailable");
      }
      try {
        const resolved = await resolvePeerInfo(targetMachineId, reg);
        if (!resolved.ok) return { status: resolved.status, body: resolved.body };
        if (
          isSamePhysicalHost(
            { hostFingerprint: deps.selfHostFingerprint },
            { hostFingerprint: resolved.peer.hostFingerprint },
          )
        ) {
          return { status: 400, body: sameHostForbiddenBody() };
        }
        const cacheKey = peerCacheKey(reg.agentId, targetMachineId);
        let currentPiiRev: number | undefined;
        let exportedPii: SyncedPiiPipeline | undefined;
        if (deps.piiProxy?.exportForSync) {
          try {
            if (deps.piiProxy.getSyncRevision) {
              currentPiiRev = deps.piiProxy.getSyncRevision(reg.agentId);
            } else {
              exportedPii = deps.piiProxy.exportForSync(reg.agentId);
              currentPiiRev = exportedPii.revision;
            }
          } catch (err) {
            const safe = err instanceof PiiError ? err : new PiiError("PII_CONFIG_UNAVAILABLE");
            return tunnelErr(422, safe.code, safe.message, safe.hint);
          }
        }
        const buildPayload = (includeFullPii: boolean): LocalClonesInnerRequest => {
          if (!deps.piiProxy?.exportForSync || currentPiiRev === undefined) return inner;
          if (!includeFullPii) return { ...inner, piiSyncRevision: currentPiiRev };
          const piiSync = exportedPii ?? deps.piiProxy.exportForSync(reg.agentId);
          currentPiiRev = piiSync.revision;
          return { ...inner, piiSync };
        };

        const needsFullPii =
          currentPiiRev !== undefined && piiSyncedRevisions.get(cacheKey) !== currentPiiRev;
        let out: { status: number; body: unknown };
        try {
          out = await executeSingleRpc(targetMachineId, reg, resolved.peer.pubKey, buildPayload(needsFullPii));
        } catch (err) {
          if (err instanceof PiiError) return tunnelErr(422, err.code, err.message, err.hint);
          throw err;
        }
        if (
          !needsFullPii
          && currentPiiRev !== undefined
          && out.status === 422
          && (out.body as { code?: unknown } | null)?.code === "PII_SYNC_REQUIRED"
        ) {
          piiSyncedRevisions.delete(cacheKey);
          try {
            out = await executeSingleRpc(targetMachineId, reg, resolved.peer.pubKey, buildPayload(true));
          } catch (err) {
            if (err instanceof PiiError) return tunnelErr(422, err.code, err.message, err.hint);
            throw err;
          }
        }
        if (currentPiiRev !== undefined && out.status >= 200 && out.status < 300) {
          piiSyncedRevisions.set(cacheKey, currentPiiRev);
        }
        return out;
      } catch (err) {
        if (err instanceof E2eeTrustStoreError) {
          return tunnelErr(503, err.code, err.message);
        }
        const timeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
        return tunnelErr(
          timeout ? 504 : 502,
          timeout ? "RPC_TIMEOUT" : "rpc_failed",
          timeout
            ? "remote tunnel timed out"
            : err instanceof Error
              ? err.message
              : "remote tunnel failed",
        );
      }
    },
  };
}
