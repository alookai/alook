import {
  ALOOK_DOC_MAX_BYTES,
  ALOOK_PAGE_STATE_MAX_BYTES,
  PAGE_COVER_MAX_BYTES,
  parseForwardMessageRefs,
} from "@alook/shared";
import { parseSlideAssetPath, parseSlideBlocks, parseSlidesDeck } from "@alook/shared/slide-markdown";
import { scopeSlideThemeCss } from "@alook/shared/slide-theme-css";
import type * as http from "http";
import type * as https from "https";
import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from "node:zlib";
import type { URL } from "url";
import type { CachedSelfUploadAttachment } from "../daemon/local-self-upload-cache.js";
import type { DaemonLocalServices } from "../daemon/local-services.js";
import {
  PII_ATTACHMENT_SCAN_TIMEOUT_MS,
  scanAttachmentForPii,
  scanBytesForPii,
} from "../pii/attachment-filter.js";
import { PiiError } from "../pii/evaluator.js";
import { checkJsonValueForPii, checkTextsForPii, type PiiProxy } from "../pii/proxy.js";
import type { CredentialBroker, InternalRegistration } from "./credential-broker.js";
import {
  decodeAttachmentHeaderFilename,
  extractUploadedFileFromMultipart,
  firstHeaderValue,
  joinPath,
} from "./proxy-body-helpers.js";
import {
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  type MatchedProxyRoute,
  type ProxyRouteSpec,
} from "./route-policy.js";

const SELF_UPLOAD_MULTIPART_OVERHEAD_BYTES = 256 * 1024;
const MAX_LOCAL_IM_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const DEFAULT_UPSTREAM_FETCH_MAX_BYTES = 2 * 1024 * 1024;
const DOC_SCAN_MAX_BYTES = 2 * ALOOK_DOC_MAX_BYTES + 256 * 1024;
const STATE_SCAN_MAX_BYTES = 2 * ALOOK_PAGE_STATE_MAX_BYTES + 16 * 1024;
const FORWARD_MESSAGE_SCAN_MAX_BYTES = 256 * 1024;
const SLIDE_ASSET_SCAN_MAX_BYTES = 5 * 1024 * 1024;
const SLIDE_ASSET_SCAN_MAX_COUNT = 200;
const SLIDE_ASSETS_TOTAL_SCAN_MAX_BYTES = 50 * 1024 * 1024;
const SLIDE_ASSET_FETCH_CONCURRENCY = 4;
const SLIDE_ASSET_SCAN_BASE = "/__alook_scan_slide_asset__";
const LOOKS_LIKE_SLIDE_ASSET_RE = /^(?:\.\/)?assets\//i;
const SCOPED_SLIDE_ASSET_RE = /url\("\/__alook_scan_slide_asset__\/([^"]+)"\)/g;
const PAGE_PASS_STATUSES = new Set([400, 403, 404, 429, 503, 504]);

function mapAttachmentErrorStatus(status: number): number {
  return status === 403 || status === 404 || status === 503 || status === 504 ? status : 502;
}

export type LocalExternalSendAttachment = CachedSelfUploadAttachment;

export interface UpstreamFetchInit {
  method: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  maxBytes?: number;
}

export interface UpstreamFetchResponse {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
  bytes?(): Promise<Uint8Array>;
}

export interface SelfUploadCapture {
  readonly active: boolean;
  setBufferedBody(body: Buffer, contentType?: string): void;
  attachRequestStream(req: http.IncomingMessage): void;
  observeJsonBody(parsed: Record<string, unknown>, agentId: string): void;
}

export function resolveUpstreamTimeoutMs(
  matched: MatchedProxyRoute | null,
  requestUrl: URL,
  explicitOverride: number | undefined,
): number {
  if (explicitOverride !== undefined) return explicitOverride;
  if (!matched) return DEFAULT_UPSTREAM_TIMEOUT_MS;
  const locality = matched.spec.locality;
  switch (locality.kind) {
    case "local_first":
      return locality.cloudTimeoutMs ? locality.cloudTimeoutMs(requestUrl) : DEFAULT_UPSTREAM_TIMEOUT_MS;
    case "cloud_only":
      return locality.timeoutMs ? locality.timeoutMs(requestUrl) : DEFAULT_UPSTREAM_TIMEOUT_MS;
    case "local_only":
    case "denied":
      return DEFAULT_UPSTREAM_TIMEOUT_MS;
  }
}

function fetchUpstreamAttachmentViaPool(
  upstream: URL,
  upstreamClient: typeof http | typeof https,
  upstreamAgent: http.Agent,
  broker: CredentialBroker,
  reg: InternalRegistration,
  attachmentId: string,
  timeoutMs: number,
  options?: { purpose?: "external_send" },
): Promise<
  | { ok: true; attachment: LocalExternalSendAttachment }
  | { ok: false; status: number; error: string; code?: string; hint?: string }
> {
  const basePath = `/api/community/channels/resolve/attachments/${encodeURIComponent(attachmentId)}`;
  const pathname = options?.purpose ? `${basePath}?purpose=${encodeURIComponent(options.purpose)}` : basePath;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (
      result:
        | { ok: true; attachment: LocalExternalSendAttachment }
        | { ok: false; status: number; error: string; code?: string; hint?: string },
    ) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const upstreamReq = upstreamClient.request(
      {
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port || (upstream.protocol === "https:" ? 443 : 80),
        method: "GET",
        path: joinPath(upstream.pathname, pathname),
        headers: {
          authorization: `Bearer ${reg.runnerKey}`,
          [broker.headerNames.agentId.toLowerCase()]: reg.agentId,
          [broker.headerNames.client.toLowerCase()]: broker.clientLabel,
          [broker.headerNames.capabilities.toLowerCase()]: [...reg.capabilities].join(","),
          connection: "keep-alive",
        },
        agent: upstreamAgent,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          const errChunks: Buffer[] = [];
          let errLen = 0;
          res.on("data", (chunk: Buffer) => {
            if (errLen < 4096) {
              errChunks.push(chunk.subarray(0, 4096 - errLen));
              errLen += chunk.byteLength;
            }
          });
          res.on("end", () => {
            const outStatus = mapAttachmentErrorStatus(status);
            let error = `Attachment unavailable (${attachmentId}: HTTP ${status})`;
            let code: string | undefined;
            let hint: string | undefined;
            try {
              const parsed = JSON.parse(Buffer.concat(errChunks).toString("utf8")) as Record<string, unknown>;
              if (typeof parsed.error === "string" && parsed.error) error = parsed.error;
              if (typeof parsed.code === "string" && parsed.code) code = parsed.code;
              if (typeof parsed.hint === "string" && parsed.hint) hint = parsed.hint;
            } catch {
              // Non-JSON upstream error body; fall back to default status message.
            }
            finish({
              ok: false,
              status: outStatus,
              error,
              ...(code ? { code } : {}),
              ...(hint ? { hint } : {}),
            });
          });
          res.on("error", () => {
            finish({
              ok: false,
              status: mapAttachmentErrorStatus(status),
              error: `Attachment unavailable (${attachmentId}: HTTP ${status})`,
            });
          });
          return;
        }
        const declared = Number(firstHeaderValue(res.headers["content-length"]) ?? "");
        if (Number.isFinite(declared) && declared > MAX_LOCAL_IM_ATTACHMENT_BYTES) {
          res.destroy();
          finish({ ok: false, status: 413, error: `Attachment exceeds max size (${attachmentId})` });
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          if (settled) return;
          total += chunk.byteLength;
          if (total > MAX_LOCAL_IM_ATTACHMENT_BYTES) {
            res.destroy();
            finish({ ok: false, status: 413, error: `Attachment exceeds max size (${attachmentId})` });
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", (err) => {
          finish({
            ok: false,
            status: 502,
            error: err instanceof Error ? err.message : "Failed to fetch attachment for local IM send",
          });
        });
        res.on("end", () => {
          if (settled) return;
          const combined = total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
          const bytes = new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength);
          const rawContentType = firstHeaderValue(res.headers["content-type"]) ?? "application/octet-stream";
          finish({
            ok: true,
            attachment: {
              bytes,
              filename: decodeAttachmentHeaderFilename(firstHeaderValue(res.headers["x-alook-filename"]), attachmentId),
              contentType: rawContentType.split(";")[0]?.trim() || "application/octet-stream",
              size: bytes.byteLength,
            },
          });
        });
      },
    );

    upstreamReq.on("error", (err) => {
      finish({
        ok: false,
        status: 502,
        error: err instanceof Error ? err.message : "Failed to fetch attachment for local IM send",
      });
    });
    upstreamReq.setTimeout(timeoutMs, () => {
      upstreamReq.destroy();
      finish({
        ok: false,
        status: 502,
        error: `Attachment download timed out (${attachmentId})`,
      });
    });
    upstreamReq.end();
  });
}

export type ReferencedAttachmentsGateResult =
  | { ok: true; attachments: LocalExternalSendAttachment[] }
  | { ok: false; kind: "pii"; error: unknown }
  | { ok: false; kind: "fetch"; status: number; error: string; code?: string; hint?: string };

export async function resolveAndScanReferencedAttachments(params: {
  attachmentIds: readonly string[];
  needBytes: boolean;
  upstream: URL;
  upstreamClient: typeof http | typeof https;
  upstreamAgent: http.Agent;
  broker: CredentialBroker;
  reg: InternalRegistration;
  timeoutMs: number;
  purpose?: "external_send";
  selfUploads?: DaemonLocalServices["selfUploads"];
  piiProxy?: PiiProxy;
}): Promise<ReferencedAttachmentsGateResult> {
  const {
    attachmentIds,
    needBytes,
    upstream,
    upstreamClient,
    upstreamAgent,
    broker,
    reg,
    timeoutMs,
    purpose,
    selfUploads,
    piiProxy,
  } = params;
  if (attachmentIds.length === 0) return { ok: true, attachments: [] };

  const piiSubjectId = reg.agentId;
  let piiActive = Boolean(piiProxy);
  if (piiProxy?.hasEnabledFilters) {
    try {
      piiActive = piiProxy.hasEnabledFilters(piiSubjectId);
    } catch (error) {
      return { ok: false, kind: "pii", error };
    }
  }
  if (!needBytes && !piiActive) return { ok: true, attachments: [] };

  let currentPiiRevision: string | undefined;
  if (piiActive && piiProxy?.policyRevision) {
    try {
      currentPiiRevision = piiProxy.policyRevision(piiSubjectId);
    } catch (error) {
      return { ok: false, kind: "pii", error };
    }
  }

  const resolved: LocalExternalSendAttachment[] = [];
  const seen = new Map<string, LocalExternalSendAttachment | null>();
  for (const attachmentId of attachmentIds) {
    if (seen.has(attachmentId)) {
      const prev = seen.get(attachmentId);
      if (needBytes && prev) resolved.push(prev);
      continue;
    }
    const cached = selfUploads?.get(reg.agentId, attachmentId) ?? null;
    if (cached) {
      if (piiActive && piiProxy && (currentPiiRevision === undefined || cached.piiPolicyRevision !== currentPiiRevision)) {
        try {
          await scanAttachmentForPii(piiProxy, piiSubjectId, cached);
        } catch (error) {
          return { ok: false, kind: "pii", error };
        }
        if (currentPiiRevision !== undefined) {
          selfUploads?.set(reg.agentId, attachmentId, { ...cached, piiPolicyRevision: currentPiiRevision });
        }
      }
      seen.set(attachmentId, cached);
      if (needBytes) resolved.push(cached);
      continue;
    }
    const fetched = await fetchUpstreamAttachmentViaPool(
      upstream,
      upstreamClient,
      upstreamAgent,
      broker,
      reg,
      attachmentId,
      timeoutMs,
      purpose ? { purpose } : undefined,
    );
    if (!fetched.ok) {
      return {
        ok: false,
        kind: "fetch",
        status: fetched.status,
        error: fetched.error,
        ...(fetched.code ? { code: fetched.code } : {}),
        ...(fetched.hint ? { hint: fetched.hint } : {}),
      };
    }
    if (piiActive && piiProxy) {
      try {
        await scanAttachmentForPii(piiProxy, piiSubjectId, fetched.attachment);
      } catch (error) {
        return { ok: false, kind: "pii", error };
      }
    }
    seen.set(attachmentId, fetched.attachment);
    if (needBytes) resolved.push(fetched.attachment);
  }
  return { ok: true, attachments: resolved };
}

export type ReferencedPageGateResult =
  | { ok: true }
  | { ok: false; kind: "pii"; error: unknown }
  | { ok: false; kind: "fetch"; status: number; error: string; code?: string; hint?: string };

type PageFetchFail = Extract<ReferencedPageGateResult, { ok: false; kind: "fetch" }>;
type PageGateParams = Omit<Parameters<typeof resolveAndScanReferencedAttachments>[0], "attachmentIds" | "needBytes"> & {
  pageId: string;
  fetchUpstream: (pathname: string, init: UpstreamFetchInit) => Promise<UpstreamFetchResponse>;
  signal?: AbortSignal;
};

const failFetch = (status: number, error: string, code?: string, hint?: string): PageFetchFail => ({
  ok: false, kind: "fetch", status, error, ...(code ? { code } : {}), ...(hint ? { hint } : {}),
});

type PagePiiFail = Extract<ReferencedPageGateResult, { ok: false; kind: "pii" }>;

const unscannablePage = (
  message: string,
  hint = "Unable to verify Page media assets locally; message was NOT sent.",
): PagePiiFail => ({
  ok: false, kind: "pii", error: new PiiError("PII_ARCHIVE_UNSCANNABLE", undefined, { message, hint }),
});

function extractSlidesAssetNames(
  pageId: string, markdown: string, themeCss: unknown,
): { ok: true; names: string[] } | PagePiiFail {
  const names: string[] = [];
  const seen = new Set<string>();
  const addAsset = (name: string): PagePiiFail | null => {
    if (seen.has(name)) return null;
    if (names.length >= SLIDE_ASSET_SCAN_MAX_COUNT) {
      return unscannablePage(`Slides Page "${pageId}" exceeds ${SLIDE_ASSET_SCAN_MAX_COUNT} asset limit.`);
    }
    seen.add(name);
    names.push(name);
    return null;
  };
  for (const slide of parseSlidesDeck(markdown).slides) {
    for (const block of parseSlideBlocks(slide.body)) {
      if (block.type !== "image") continue;
      const src = block.src.trim();
      const name = parseSlideAssetPath(src);
      if (name) {
        const err = addAsset(name);
        if (err) return err;
      } else if (LOOKS_LIKE_SLIDE_ASSET_RE.test(src)) {
        return unscannablePage(`Slides Page "${pageId}" markdown contains an invalid asset reference.`);
      }
    }
  }
  if (typeof themeCss === "string" && themeCss.length > 0) {
    const scoped = scopeSlideThemeCss(themeCss, '[data-slide-scope="scan"]', SLIDE_ASSET_SCAN_BASE);
    for (const match of scoped.matchAll(SCOPED_SLIDE_ASSET_RE)) {
      const name = parseSlideAssetPath(`./assets/${match[1]!}`);
      const err = name
        ? addAsset(name)
        : unscannablePage(`Slides Page "${pageId}" themeCss contains an invalid asset reference.`);
      if (err) return err;
    }
  }
  return { ok: true, names };
}

async function readJsonObject(res: UpstreamFetchResponse): Promise<Record<string, unknown> | null> {
  const parsed = await res.json().catch(() => null);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>) : null;
}

async function fetchPageUpstream(
  p: PageGateParams, pathname: string, maxBytes: number, label: string, allow404 = false,
): Promise<{ ok: true; res: UpstreamFetchResponse | null } | PageFetchFail> {
  const timeout = AbortSignal.timeout(p.timeoutMs);
  let res: UpstreamFetchResponse;
  try {
    res = await p.fetchUpstream(pathname, {
      method: "GET",
      headers: {
        authorization: `Bearer ${p.reg.runnerKey}`,
        [p.broker.headerNames.agentId.toLowerCase()]: p.reg.agentId,
        [p.broker.headerNames.client.toLowerCase()]: p.broker.clientLabel,
        [p.broker.headerNames.capabilities.toLowerCase()]: [...p.reg.capabilities].join(","),
        "accept-encoding": "identity",
      },
      maxBytes,
      signal: p.signal ? AbortSignal.any([timeout, p.signal]) : timeout,
    });
  } catch (err) {
    return (err as { status?: unknown } | null)?.status === 413
      ? failFetch(413, `${label} exceeds max scan size`)
      : failFetch(502, err instanceof Error ? err.message : `${label} fetch failed`);
  }
  if (res.ok) return { ok: true, res };
  if (allow404 && res.status === 404) return { ok: true, res: null };
  const obj = await readJsonObject(res);
  const error = typeof obj?.error === "string" && obj.error ? obj.error : `${label} unavailable (HTTP ${res.status})`;
  const code = typeof obj?.code === "string" && obj.code ? obj.code : undefined;
  const hint = typeof obj?.hint === "string" && obj.hint ? obj.hint : undefined;
  const status = res.status === 401 ? 403 : PAGE_PASS_STATUSES.has(res.status) ? res.status : 502;
  return failFetch(status, error, code, hint);
}

async function fetchPageJson(
  p: PageGateParams, pathname: string, maxBytes: number, label: string,
): Promise<{ ok: true; data: Record<string, unknown> } | PageFetchFail> {
  const fetched = await fetchPageUpstream(p, pathname, maxBytes, label);
  if (!fetched.ok) return fetched;
  const obj = await readJsonObject(fetched.res!);
  return obj ? { ok: true, data: obj } : failFetch(502, `${label} returned invalid JSON`);
}

async function fetchAndScanPageMedia(
  p: PageGateParams,
  spec: { pathname: string; maxBytes: number; label: string; filename: string; allow404: boolean },
  deadlineMs: number,
  budget: { totalBytes: number },
): Promise<ReferencedPageGateResult> {
  const fetched = await fetchPageUpstream(p, spec.pathname, spec.maxBytes, spec.label, spec.allow404);
  if (!fetched.ok) return fetched;
  if (!fetched.res) return { ok: true };
  const bytes = await fetched.res.bytes?.();
  if (!bytes) return failFetch(502, `${spec.label} binary reader unavailable`);
  budget.totalBytes += bytes.byteLength;
  if (budget.totalBytes > SLIDE_ASSETS_TOTAL_SCAN_MAX_BYTES) {
    return unscannablePage(`Page "${p.pageId}" media exceeds total PII scan byte cap.`);
  }
  const contentType = fetched.res.headers?.get("content-type")?.split(";")[0]?.trim() || undefined;
  try {
    await scanBytesForPii(p.piiProxy!, p.reg.agentId, bytes, deadlineMs, spec.filename, contentType);
    return { ok: true };
  } catch (error) {
    return { ok: false, kind: "pii", error };
  }
}

const scanPageCover = (
  p: PageGateParams, base: string, deadlineMs: number, budget: { totalBytes: number },
): Promise<ReferencedPageGateResult> =>
  fetchAndScanPageMedia(
    p,
    {
      pathname: `${base}/cover`, maxBytes: PAGE_COVER_MAX_BYTES,
      label: `Page cover (${p.pageId})`, filename: "cover", allow404: true,
    },
    deadlineMs,
    budget,
  );

async function scanSlidesAssets(
  p: PageGateParams, base: string, names: readonly string[], deadlineMs: number, budget: { totalBytes: number },
): Promise<ReferencedPageGateResult> {
  if (names.length === 0) return { ok: true };
  const ac = new AbortController();
  const workerParams: PageGateParams = {
    ...p, signal: p.signal ? AbortSignal.any([p.signal, ac.signal]) : ac.signal,
  };
  let nextIdx = 0;
  let failure: ReferencedPageGateResult | null = null;
  const failWith = (res: ReferencedPageGateResult) => {
    if (!failure) {
      failure = res;
      ac.abort();
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(SLIDE_ASSET_FETCH_CONCURRENCY, names.length) }, async () => {
      while (!failure) {
        const idx = nextIdx++;
        if (idx >= names.length) return;
        if (Date.now() > deadlineMs) {
          failWith({ ok: false, kind: "pii", error: new PiiError("PII_PLUGIN_TIMEOUT") });
          return;
        }
        const name = names[idx]!;
        const scanRes = await fetchAndScanPageMedia(
          workerParams,
          {
            pathname: `${base}/assets/${encodeURIComponent(name)}`,
            maxBytes: SLIDE_ASSET_SCAN_MAX_BYTES,
            label: `Slides asset (${p.pageId}/${name})`,
            filename: name,
            allow404: false,
          },
          deadlineMs,
          budget,
        );
        if (!scanRes.ok) failWith(scanRes);
      }
    }),
  );
  return failure ?? { ok: true };
}

export async function resolveAndScanReferencedPage(p: PageGateParams): Promise<ReferencedPageGateResult> {
  const { pageId, reg, piiProxy } = p;
  if (!piiProxy) return { ok: true };
  try {
    if (piiProxy.hasEnabledFilters && !piiProxy.hasEnabledFilters(reg.agentId)) return { ok: true };
  } catch (error) {
    return { ok: false, kind: "pii", error };
  }
  const base = `/api/community/pages/${encodeURIComponent(pageId)}`;
  const docRes = await fetchPageJson(p, `${base}/doc`, DOC_SCAN_MAX_BYTES, `Page doc (${pageId})`);
  if (docRes.ok) {
    const { type, title, markdown, themeCss, excerpt } = docRes.data;
    if (typeof markdown !== "string") return failFetch(502, `Page doc (${pageId}) missing markdown`);
    const fields = [markdown, title, themeCss, excerpt].filter(
      (v): v is string => typeof v === "string" && v.length > 0,
    );
    try {
      await checkTextsForPii(piiProxy, reg.agentId, fields);
    } catch (error) {
      return { ok: false, kind: "pii", error };
    }
    if (type === "slides") {
      const extracted = extractSlidesAssetNames(pageId, markdown, themeCss);
      if (!extracted.ok) return extracted;
      const deadlineMs = Date.now() + PII_ATTACHMENT_SCAN_TIMEOUT_MS;
      const budget = { totalBytes: 0 };
      const assetsRes = await scanSlidesAssets(p, base, extracted.names, deadlineMs, budget);
      if (!assetsRes.ok) return assetsRes;
      const coverRes = await scanPageCover(p, base, deadlineMs, budget);
      if (!coverRes.ok) return coverRes;
    }
    return { ok: true };
  }
  if (docRes.status !== 404) return docRes;

  const stateRes = await fetchPageJson(p, `${base}/state`, STATE_SCAN_MAX_BYTES, `Page state (${pageId})`);
  if (!stateRes.ok) return stateRes.status === 404 ? failFetch(404, "Page not found") : stateRes;
  const rawArchive = stateRes.data.archiveAttachmentId;
  const archiveId = typeof rawArchive === "string" ? rawArchive.trim() : "";
  if (!archiveId) {
    return unscannablePage(
      `Static Page "${pageId}" archive reference is unavailable for local PII verification.`,
      "Unable to verify static Page archive locally; message was NOT sent.",
    );
  }
  try {
    const { title, state } = stateRes.data;
    if (typeof title === "string" && title.length > 0) await checkTextsForPii(piiProxy, reg.agentId, [title]);
    if (state !== undefined && state !== null) await checkJsonValueForPii(piiProxy, reg.agentId, state);
  } catch (error) {
    return { ok: false, kind: "pii", error };
  }
  const attCheck = await resolveAndScanReferencedAttachments({ ...p, attachmentIds: [archiveId], needBytes: false });
  if (!attCheck.ok) return attCheck;
  return scanPageCover(p, base, Date.now() + PII_ATTACHMENT_SCAN_TIMEOUT_MS, { totalBytes: 0 });
}

type ForwardScanParams = Omit<PageGateParams, "pageId"> & {
  messageRefs: readonly string[];
};

export async function resolveAndScanForwardedMessages(
  p: ForwardScanParams,
): Promise<ReferencedPageGateResult> {
  const { messageRefs, reg, piiProxy } = p;
  if (!piiProxy || messageRefs.length === 0) return { ok: true };
  try {
    if (piiProxy.hasEnabledFilters && !piiProxy.hasEnabledFilters(reg.agentId)) return { ok: true };
  } catch (error) {
    return { ok: false, kind: "pii", error };
  }
  const parsed = parseForwardMessageRefs(messageRefs);
  if (!parsed.ok) {
    return failFetch(400, parsed.error, parsed.code);
  }

  const fetched = await Promise.all(
    parsed.seqs.map((seq) => {
      const qs = new URLSearchParams({ ref: parsed.sourceChannelRef, seq: String(seq) }).toString();
      return fetchPageJson(
        { ...p, pageId: "" },
        `/api/community/messages/resolve?${qs}`,
        FORWARD_MESSAGE_SCAN_MAX_BYTES,
        `Forwarded message (${parsed.sourceChannelRef}#${seq})`,
      );
    }),
  );

  const texts: string[] = [];
  const structuredValues: unknown[] = [];
  const attachmentIds: string[] = [];
  const seenAttachmentIds = new Set<string>();
  const pageIds: string[] = [];
  const seenPageIds = new Set<string>();

  for (let i = 0; i < fetched.length; i++) {
    const res = fetched[i]!;
    if (!res.ok) return res;
    const msg = res.data.message;
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return failFetch(502, "Forwarded message lookup returned invalid payload");
    }
    const expectedSeq = `#${parsed.seqs[i]}`;
    if ((msg as { seq?: unknown }).seq !== expectedSeq) {
      return failFetch(502, "Forwarded message lookup returned mismatched seq");
    }
    const sender = (msg as { sender?: unknown }).sender;
    if (typeof sender === "string" && sender.length > 0) texts.push(sender);
    const content = (msg as { content?: unknown }).content;
    if (!content || typeof content !== "object" || Array.isArray(content)) {
      return failFetch(502, "Forwarded message lookup missing content");
    }
    const c = content as Record<string, unknown>;
    if (typeof c.text === "string" && c.text.length > 0) texts.push(c.text);
    if (c.question !== undefined) structuredValues.push(c.question);
    if (c.memoryUpdate !== undefined) structuredValues.push(c.memoryUpdate);
    if (Array.isArray(c.attachments)) {
      for (const att of c.attachments) {
        if (!att || typeof att !== "object" || Array.isArray(att)) continue;
        const a = att as { id?: unknown; filename?: unknown };
        if (typeof a.filename === "string" && a.filename.length > 0) texts.push(a.filename);
        if (typeof a.id === "string" && a.id.trim().length > 0) {
          const id = a.id.trim();
          if (!seenAttachmentIds.has(id)) {
            seenAttachmentIds.add(id);
            attachmentIds.push(id);
          }
        }
      }
    }
    if (Array.isArray(c.pages)) {
      for (const page of c.pages) {
        if (!page || typeof page !== "object" || Array.isArray(page)) continue;
        const pg = page as { id?: unknown; title?: unknown; excerpt?: unknown };
        if (typeof pg.title === "string" && pg.title.length > 0) texts.push(pg.title);
        if (typeof pg.excerpt === "string" && pg.excerpt.length > 0) texts.push(pg.excerpt);
        if (typeof pg.id === "string" && pg.id.trim().length > 0) {
          const id = pg.id.trim();
          if (!seenPageIds.has(id)) {
            seenPageIds.add(id);
            pageIds.push(id);
          }
        }
      }
    }
  }

  try {
    if (texts.length > 0) await checkTextsForPii(piiProxy, reg.agentId, texts);
    for (const value of structuredValues) {
      await checkJsonValueForPii(piiProxy, reg.agentId, value);
    }
  } catch (error) {
    return { ok: false, kind: "pii", error };
  }

  if (attachmentIds.length > 0) {
    const attCheck = await resolveAndScanReferencedAttachments({
      ...p,
      attachmentIds,
      needBytes: false,
    });
    if (!attCheck.ok) return attCheck;
  }

  for (const pageId of pageIds) {
    const pageCheck = await resolveAndScanReferencedPage({ ...p, pageId });
    if (!pageCheck.ok) return pageCheck;
  }

  return { ok: true };
}

export function createSelfUploadCapture(
  req: http.IncomingMessage,
  observer: ProxyRouteSpec["responseObserver"],
  selfUploads: DaemonLocalServices["selfUploads"] | undefined,
  piiPolicyRevision?: string,
): SelfUploadCapture {
  let activeContentType = firstHeaderValue(req.headers["content-type"]) ?? "";
  const shouldCaptureSelfUpload = Boolean(
    observer === "selfUploadCache"
    && selfUploads
    && activeContentType.toLowerCase().includes("multipart/form-data"),
  );
  const maxUploadCaptureBytes = selfUploads
    ? selfUploads.maxEntryBytes + SELF_UPLOAD_MULTIPART_OVERHEAD_BYTES
    : 0;
  const declaredUploadLength = Number(req.headers["content-length"] ?? "");
  let captureSelfUpload = shouldCaptureSelfUpload
    && (!Number.isFinite(declaredUploadLength) || declaredUploadLength <= maxUploadCaptureBytes);
  const uploadReqChunks: Buffer[] = [];
  let uploadCapturedBytes = 0;

  const pushChunk = (chunk: Buffer): void => {
    if (!captureSelfUpload) return;
    uploadCapturedBytes += chunk.byteLength;
    if (uploadCapturedBytes > maxUploadCaptureBytes) {
      captureSelfUpload = false;
      uploadReqChunks.length = 0;
    } else {
      uploadReqChunks.push(Buffer.from(chunk));
    }
  };

  return {
    get active(): boolean {
      return captureSelfUpload;
    },
    setBufferedBody(body: Buffer, contentType?: string): void {
      if (!shouldCaptureSelfUpload) return;
      if (contentType) activeContentType = contentType;
      uploadReqChunks.length = 0;
      uploadCapturedBytes = 0;
      if (body.byteLength > maxUploadCaptureBytes) {
        captureSelfUpload = false;
        return;
      }
      captureSelfUpload = true;
      uploadReqChunks.push(body);
      uploadCapturedBytes = body.byteLength;
    },
    attachRequestStream(incomingReq: http.IncomingMessage): void {
      if (!captureSelfUpload) return;
      incomingReq.on("data", pushChunk);
    },
    observeJsonBody(parsed: Record<string, unknown>, agentId: string): void {
      if (!captureSelfUpload || !selfUploads || uploadReqChunks.length === 0) return;
      try {
        if (typeof parsed.id === "string" && parsed.id.length > 0) {
          const extracted = extractUploadedFileFromMultipart(
            Buffer.concat(uploadReqChunks, uploadCapturedBytes),
            activeContentType,
            parsed,
          );
          if (extracted) {
            selfUploads.set(agentId, parsed.id, {
              ...extracted,
              ...(piiPolicyRevision !== undefined ? { piiPolicyRevision } : {}),
            });
          }
        }
      } catch {
        // Best-effort cache population — never disrupt upload response.
      } finally {
        uploadReqChunks.length = 0;
      }
    },
  };
}

const MAX_CONTENT_ENCODING_LAYERS = 3;

function payloadTooLargeError(maxBytes: number): Error & { status: number; code: string } {
  return Object.assign(new Error(`upstream response exceeds ${maxBytes} bytes`), {
    status: 413,
    code: "payload_too_large",
  });
}

function isZlibOutputTooLarge(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "ERR_BUFFER_TOO_LARGE";
}

function decompressLayer(buf: Buffer, encoding: string, maxBytes: number): Buffer {
  const opts = { maxOutputLength: maxBytes };
  if (encoding === "gzip" || encoding === "x-gzip") return gunzipSync(buf, opts);
  if (encoding === "br") return brotliDecompressSync(buf, opts);
  if (encoding === "deflate") {
    try {
      return inflateSync(buf, opts);
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === "Z_DATA_ERROR") {
        return inflateRawSync(buf, opts);
      }
      throw err;
    }
  }
  throw new Error(`unsupported upstream content-encoding: ${encoding}`);
}

function decodeUpstreamResponseBody(
  combined: Buffer,
  rawEncoding: string | null | undefined,
  maxBytes: number,
): { body: Buffer; decoded: boolean } {
  if (!rawEncoding || combined.byteLength === 0) return { body: combined, decoded: false };
  const encodings = rawEncoding
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (encodings.length === 0 || encodings.every((enc) => enc === "identity")) {
    return { body: combined, decoded: false };
  }
  if (encodings.length > MAX_CONTENT_ENCODING_LAYERS) {
    throw new Error(`too many upstream content-encoding layers (${encodings.length})`);
  }
  let current = combined;
  for (let i = encodings.length - 1; i >= 0; i -= 1) {
    const enc = encodings[i]!;
    if (enc === "identity") continue;
    try {
      current = decompressLayer(current, enc, maxBytes);
    } catch (err) {
      if (isZlibOutputTooLarge(err)) throw payloadTooLargeError(maxBytes);
      throw err;
    }
    if (current.byteLength > maxBytes) throw payloadTooLargeError(maxBytes);
  }
  return { body: current, decoded: true };
}

export function createUpstreamFetch(
  upstream: URL,
  upstreamClient: typeof http | typeof https,
  upstreamAgent: http.Agent,
): (pathname: string, init: UpstreamFetchInit) => Promise<UpstreamFetchResponse> {
  return (pathname: string, init: UpstreamFetchInit): Promise<UpstreamFetchResponse> => {
    const bodyBuf = init.body === undefined ? undefined : Buffer.from(init.body, "utf8");
    return new Promise<UpstreamFetchResponse>((resolve, reject) => {
      if (init.signal?.aborted) {
        reject(init.signal.reason ?? new Error("upstream request aborted"));
        return;
      }
      const headers: http.OutgoingHttpHeaders = {
        ...(init.headers ?? {}),
        connection: "keep-alive",
      };
      if (!Object.keys(headers).some((key) => key.toLowerCase() === "accept-encoding")) {
        headers["accept-encoding"] = "identity";
      }
      if (bodyBuf !== undefined) {
        headers["content-length"] = String(bodyBuf.byteLength);
      }
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        upstreamReq.destroy();
        reject(init.signal?.reason ?? new Error("upstream request aborted"));
      };
      const cleanupAbort = () => {
        init.signal?.removeEventListener("abort", onAbort);
      };
      const upstreamReq = upstreamClient.request(
        {
          protocol: upstream.protocol,
          hostname: upstream.hostname,
          port: upstream.port || undefined,
          method: init.method,
          path: joinPath(upstream.pathname, pathname),
          headers,
          agent: upstreamAgent,
        },
        (upstreamRes) => {
          const maxBytes = init.maxBytes ?? DEFAULT_UPSTREAM_FETCH_MAX_BYTES;
          const declaredLength = Number(firstHeaderValue(upstreamRes.headers["content-length"]) ?? "");
          if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
            settled = true;
            cleanupAbort();
            upstreamRes.destroy();
            reject(payloadTooLargeError(maxBytes));
            return;
          }
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          upstreamRes.on("data", (chunk: Buffer) => {
            if (settled) return;
            totalBytes += chunk.byteLength;
            if (totalBytes > maxBytes) {
              settled = true;
              cleanupAbort();
              upstreamRes.destroy();
              reject(payloadTooLargeError(maxBytes));
              return;
            }
            chunks.push(chunk);
          });
          upstreamRes.on("error", (err) => {
            if (settled) return;
            settled = true;
            cleanupAbort();
            reject(err);
          });
          upstreamRes.on("end", () => {
            if (settled) return;
            settled = true;
            cleanupAbort();
            const status = upstreamRes.statusCode ?? 0;
            const combined = Buffer.concat(chunks, totalBytes);
            let body: Buffer;
            let decoded: boolean;
            try {
              const res = decodeUpstreamResponseBody(
                combined,
                firstHeaderValue(upstreamRes.headers["content-encoding"]),
                maxBytes,
              );
              body = res.body;
              decoded = res.decoded;
            } catch (err) {
              reject(err);
              return;
            }
            resolve({
              ok: status >= 200 && status < 300,
              status,
              headers: {
                get: (name: string) => {
                  const lower = name.toLowerCase();
                  if (decoded && lower === "content-encoding") return null;
                  if (decoded && lower === "content-length") return String(body.byteLength);
                  return firstHeaderValue(upstreamRes.headers[lower]);
                },
              },
              json: async () => JSON.parse(body.toString("utf8")),
              bytes: async () => new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
            });
          });
        },
      );
      upstreamReq.on("error", (err) => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        reject(err);
      });
      init.signal?.addEventListener("abort", onAbort, { once: true });
      if (bodyBuf !== undefined) upstreamReq.end(bodyBuf);
      else upstreamReq.end();
    });
  };
}
