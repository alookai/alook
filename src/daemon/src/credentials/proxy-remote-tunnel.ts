import { randomUUID } from "node:crypto";
import { E2eeEnvelopeError, openTunnelRes, sealTunnelReq, type MachineE2eeKeyPair } from "../clones/e2ee.js";
import {
  E2EE_KEY_MISMATCH_ACTIONABLE_ERROR,
  E2EE_KEY_PIN_MISMATCH_CODE,
  E2EE_PIN_STORE_CORRUPT_CODE,
  E2EE_PIN_STORE_CORRUPT_ERROR,
  E2EE_UPGRADE_REQUIRED_CODE,
  E2EE_UPGRADE_REQUIRED_ERROR,
  E2eeTrustStoreError,
  PeerKeyPinStore,
} from "../clones/e2ee-trust.js";
import {
  E2EE_PUBKEY_RE,
  REMOTE_TUNNEL_TIMEOUT_MS,
  isSamePhysicalHost,
  sameHostForbiddenBody,
  type MachineTunnelResFrame,
} from "../server/contract.js";
import { WORK_THREADS_PII_ID } from "../pii/store.js";
import type { CredentialBroker, InternalRegistration } from "./credential-broker.js";
import type { UpstreamFetchInit, UpstreamFetchResponse } from "./proxy-attachment-transport.js";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import type { RemoteBlobDownloadSpec, RemoteBlobUploadSpec, RemoteTransferTicket } from "./remote-transfer.js";

export type RemoteComputerTunnelRequest =
  | {
      kind: "computer";
      payload: unknown;
      screenshotTransfer?: RemoteBlobUploadSpec;
    }
  | {
      kind: "file_pull";
      path: string;
      transfer: RemoteBlobUploadSpec;
    }
  | {
      kind: "file_push";
      path: string;
      sourceFilename?: string;
      mkdirp?: boolean;
      bytes: number;
      sha256: string;
      transfer?: RemoteBlobDownloadSpec;
    };

export interface RemoteTunnelClient {
  sendTunnelRpc(
    targetMachineId: string,
    reg: InternalRegistration,
    inner: RemoteComputerTunnelRequest,
  ): Promise<{ status: number; body: unknown }>;
  requestTransferTicket(
    targetMachineId: string,
    reg: InternalRegistration,
  ): Promise<{ ok: true; ticket: RemoteTransferTicket } | { ok: false; status: number; body: unknown }>;
}

interface CachedPeerInfo {
  pubKey: string;
  hostFingerprint?: string;
}

const WORK_THREAD_KEY_MISMATCH_ERROR =
  "Target machine's E2EE key changed (reinstalled or rotated). Remove the stale peer pin or re-pair the target machine to trust the new key.";

export function createRemoteTunnelClient(deps: {
  fetchUpstream: (pathname: string, init: UpstreamFetchInit) => Promise<UpstreamFetchResponse>;
  broker: CredentialBroker;
  selfMachineId?: string;
  selfHostFingerprint?: string;
  e2eeKey?: MachineE2eeKeyPair;
  peerKeyPinStore?: PeerKeyPinStore;
  timeoutMs?: number;
  onOpTelemetry?: (event: DaemonOpEvent) => void;
}): RemoteTunnelClient {
  const peerCache = new Map<string, CachedPeerInfo>();
  const peerKeyPinStore = deps.peerKeyPinStore ?? new PeerKeyPinStore();
  const timeoutMs = deps.timeoutMs ?? (REMOTE_TUNNEL_TIMEOUT_MS + 2_000);

  const botHeaders = (reg: InternalRegistration, extra?: Record<string, string>) => ({
    authorization: `Bearer ${reg.runnerKey}`,
    [deps.broker.headerNames.agentId.toLowerCase()]: reg.agentId,
    [deps.broker.headerNames.client.toLowerCase()]: deps.broker.clientLabel,
    [deps.broker.headerNames.capabilities.toLowerCase()]: [...reg.capabilities].join(","),
    ...(reg.workThread ? { "x-work-thread-id": reg.workThread.channelId } : {}),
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

  const classifyRpcError = (err: unknown, label: string): { status: number; body: Record<string, unknown> } => {
    if (err instanceof E2eeTrustStoreError) return tunnelErr(503, err.code, err.message);
    const timeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return tunnelErr(
      timeout ? 504 : 502,
      timeout ? "RPC_TIMEOUT" : "rpc_failed",
      timeout ? `${label} timed out` : err instanceof Error ? err.message : `${label} failed`,
    );
  };

  const pinNamespaceFor = (reg: InternalRegistration): string =>
    reg.workThread ? WORK_THREADS_PII_ID : reg.agentId;

  const keyMismatchMsg = (reg: InternalRegistration): string =>
    reg.workThread ? WORK_THREAD_KEY_MISMATCH_ERROR : E2EE_KEY_MISMATCH_ACTIONABLE_ERROR;

  const resolvePeerInfo = async (
    targetMachineId: string,
    reg: InternalRegistration,
  ): Promise<{ ok: true; peer: CachedPeerInfo } | { ok: false; status: number; body: unknown }> => {
    const pinAgentId = pinNamespaceFor(reg);
    const cacheKey = `${pinAgentId}\0${targetMachineId}`;
    let pinned: string | undefined;
    try {
      pinned = peerKeyPinStore.get(pinAgentId, targetMachineId);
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
      if (!pinned) {
        peerCache.delete(cacheKey);
      } else if (cached.pubKey !== pinned) {
        return { ok: false, ...tunnelErr(403, E2EE_KEY_PIN_MISMATCH_CODE, keyMismatchMsg(reg)) };
      } else {
        return { ok: true, peer: cached };
      }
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
      return { ok: false, ...tunnelErr(426, E2EE_UPGRADE_REQUIRED_CODE, E2EE_UPGRADE_REQUIRED_ERROR) };
    }
    if (pinned && json.e2eePubKey !== pinned) {
      return { ok: false, ...tunnelErr(403, E2EE_KEY_PIN_MISMATCH_CODE, keyMismatchMsg(reg)) };
    }
    return {
      ok: true,
      peer: {
        pubKey: json.e2eePubKey,
        ...(typeof json.hostFingerprint === "string" && json.hostFingerprint
          ? { hostFingerprint: json.hostFingerprint }
          : {}),
      },
    };
  };

  const reportableClientCodes = new Set([E2EE_KEY_PIN_MISMATCH_CODE, E2EE_UPGRADE_REQUIRED_CODE, "E2EE_STALE_ENVELOPE", "RPC_TIMEOUT", "TUNNEL_TIMEOUT"]);
  const reportClientTunnelError = (result: { status: number; body: unknown }, startedAt: number) => {
    const code = result.body && typeof result.body === "object" && typeof (result.body as { code?: unknown }).code === "string" ? (result.body as { code: string }).code : undefined;
    if (code && reportableClientCodes.has(code)) {
      const normalized = code === "RPC_TIMEOUT" ? "tunnel_timeout" : code.toLowerCase();
      try { deps.onOpTelemetry?.({ kind: "operation", name: "daemon.tunnel", surface: "e2ee_client", target: "rpc", outcome: normalized === "tunnel_timeout" ? "timeout" : "error", errorCode: normalized, durationMs: Math.max(0, Date.now() - startedAt) }); } catch {}
    }
    return result;
  };

  return {
    async requestTransferTicket(targetMachineId, reg) {
      if (!deps.selfMachineId || !deps.e2eeKey) {
        return { ok: false, ...tunnelErr(503, "tunnel_unavailable", "remote machine E2EE tunnel unavailable") };
      }
      try {
        const ticketPath = reg.workThread
          ? `/api/community/machines/${encodeURIComponent(targetMachineId)}/work-transfer-ticket`
          : `/api/community/machines/${encodeURIComponent(targetMachineId)}/transfer-ticket`;
        const up = await deps.fetchUpstream(ticketPath, {
          method: "POST",
          headers: botHeaders(reg, { "content-type": "application/json" }),
          body: "{}",
          signal: AbortSignal.timeout(timeoutMs),
        });
        const json = (await up.json().catch(() => null)) as Partial<RemoteTransferTicket> & {
          error?: string;
          code?: string;
          hint?: string;
        } | null;
        if (!up.ok) {
          return {
            ok: false,
            status: up.status || 502,
            body: json ?? { error: "failed to obtain remote transfer ticket", code: "TRANSFER_UNAVAILABLE" },
          };
        }
        if (
          typeof json?.transferId !== "string"
          || typeof json.uploadToken !== "string"
          || typeof json.downloadToken !== "string"
          || typeof json.maxBytes !== "number"
          || typeof json.expiresAt !== "string"
        ) {
          return { ok: false, ...tunnelErr(502, "invalid_upstream_response", "server returned invalid transfer ticket") };
        }
        return {
          ok: true,
          ticket: {
            transferId: json.transferId,
            uploadToken: json.uploadToken,
            downloadToken: json.downloadToken,
            maxBytes: json.maxBytes,
            expiresAt: json.expiresAt,
          },
        };
      } catch (err) {
        return { ok: false, ...classifyRpcError(err, "remote transfer ticket request") };
      }
    },

    async sendTunnelRpc(targetMachineId, reg, inner) {
      if (!deps.selfMachineId || !deps.e2eeKey) {
        return tunnelErr(503, "tunnel_unavailable", "remote machine E2EE tunnel unavailable");
      }
      const startedAt = Date.now();
      try {
        const resolved = await resolvePeerInfo(targetMachineId, reg);
        if (!resolved.ok) return reportClientTunnelError({ status: resolved.status, body: resolved.body }, startedAt);
        if (
          isSamePhysicalHost(
            { hostFingerprint: deps.selfHostFingerprint },
            { hostFingerprint: resolved.peer.hostFingerprint },
          )
        ) {
          return { status: 400, body: sameHostForbiddenBody() };
        }
        const requestId = randomUUID();
        const aadCtx = {
          src: deps.selfMachineId,
          dst: targetMachineId,
          agentId: reg.agentId,
          requestId,
          kind: "rpc" as const,
        };
        const { envelope, resKey } = sealTunnelReq(deps.e2eeKey, resolved.peer.pubKey, aadCtx, inner);
        const tunnelPath = reg.workThread
          ? `/api/community/machines/${encodeURIComponent(targetMachineId)}/work-tunnel`
          : `/api/community/machines/${encodeURIComponent(targetMachineId)}/local-clones/tunnel`;
        const up = await deps.fetchUpstream(
          tunnelPath,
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
          return reportClientTunnelError(tunnelErr(426, E2EE_UPGRADE_REQUIRED_CODE, E2EE_UPGRADE_REQUIRED_ERROR), startedAt);
        }
        if (up.status === 409 && wire.code === "E2EE_KEY_MISMATCH") {
          return tunnelErr(409, "E2EE_KEY_MISMATCH", keyMismatchMsg(reg));
        }
        if (up.status === 403 && wire.code === E2EE_KEY_PIN_MISMATCH_CODE) {
          return reportClientTunnelError(tunnelErr(403, E2EE_KEY_PIN_MISMATCH_CODE, keyMismatchMsg(reg)), startedAt);
        }
        if (up.status !== 200 || !wire.envelope) {
          return reportClientTunnelError(
            tunnelErr(
              up.status || 502,
              wire.code ?? "rpc_failed",
              wire.error ?? "remote tunnel failed",
              typeof wire.hint === "string" && wire.hint ? wire.hint : undefined,
            ),
            startedAt,
          );
        }
        let decrypted: { status: number; body: unknown };
        try {
          decrypted = openTunnelRes<{ status: number; body: unknown }>(resKey, aadCtx, wire.envelope);
        } catch (err) {
          if (err instanceof E2eeEnvelopeError && err.code === E2EE_UPGRADE_REQUIRED_CODE) {
            return reportClientTunnelError(tunnelErr(426, E2EE_UPGRADE_REQUIRED_CODE, E2EE_UPGRADE_REQUIRED_ERROR), startedAt);
          }
          if (err instanceof E2eeEnvelopeError && err.code === "E2EE_STALE_ENVELOPE") {
            return reportClientTunnelError(tunnelErr(409, "E2EE_STALE_ENVELOPE", err.message), startedAt);
          }
          throw err;
        }
        if (
          !decrypted
          || typeof decrypted !== "object"
          || typeof decrypted.status !== "number"
          || !Number.isInteger(decrypted.status)
          || decrypted.status < 200
          || decrypted.status > 599
        ) {
          return tunnelErr(502, "invalid_upstream_response", "remote machine returned invalid tunnel response");
        }
        const pinAgentId = pinNamespaceFor(reg);
        peerKeyPinStore.pin(pinAgentId, targetMachineId, resolved.peer.pubKey);
        peerCache.set(`${pinAgentId}\0${targetMachineId}`, resolved.peer);
        return { status: decrypted.status, body: decrypted.body };
      } catch (err) {
        return reportClientTunnelError(classifyRpcError(err, "remote tunnel"), startedAt);
      }
    },
  };
}
