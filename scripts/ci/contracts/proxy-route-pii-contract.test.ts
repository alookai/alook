import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import * as http from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Readable } from "node:stream"
import { crc32 } from "node:zlib"
import ts from "typescript"
import { afterEach, describe, expect, it } from "vitest"
import type { InternalRegistration } from "../../../src/daemon/src/credentials/credential-broker"
import { CredentialBroker, startCredentialProxy } from "../../../src/daemon/src/credentials/credential-proxy"
import { prepareRequestBodyAndAckState } from "../../../src/daemon/src/credentials/proxy-ack-rewrite"
import {
  PROXY_ROUTE_TABLE,
  type MatchedProxyRoute,
  type ProxyRouteSpec,
} from "../../../src/daemon/src/credentials/route-policy"
import type { PiiProxy } from "../../../src/daemon/src/pii/proxy"

type RequestTransform = NonNullable<MatchedProxyRoute["requestTransform"]>

const READ_ONLY_METHODS = new Set(["GET", "HEAD", "OPTIONS"])

const NON_TEXT_WRITE_EXEMPTIONS: Readonly<Record<string, string>> = {
  "POST machines.discoverModels": "Control-plane model discovery trigger ({ runtimeIds?, force? }); no persisted user text.",
  "POST channels.attachments.download": "Attachment download endpoint (API only accepts GET); no persisted text payload.",
  "DELETE channels.members": "Channel membership removal; no request body.",
  "DELETE channels.participants.self": "Thread participant removal; no request body.",
  "DELETE messages.properties": "Message property/mark/tag removal by query params; no free-text payload.",
  "POST users.inbox.pull": "Inbox pull control payload ({ max, ack, ackPulled }); cursors/beacons only.",
  "POST users.inbox.ack": "Inbox cursor ack payload ({ cursors }); channel/seq IDs only.",
  "POST users.inbox.snapshot": "Read-only inbox snapshot request; no persisted text.",
  "PUT users.notifications.channel": "Fixed enum notification level ({ level: 'all' | 'mentions' | 'none' }).",
  "DELETE users.notifications.channel": "Notification override deletion; no request body.",
  "PUT users.notifications.server": "Fixed enum notification level ({ level: 'all' | 'mentions' | 'none' }).",
  "DELETE users.notifications.server": "Notification override deletion; no request body.",
  "POST servers.leave": "Server membership removal; no request body.",
  "POST servers.list": "Human-only upstream route (bots rejected 403 by rejectBotResponse); bots use piiJsonStrings-filtered servers.setupRequests.",
  "POST invites.join": "Invite token in URL path only; no free-text payload.",
  "POST friends.request": "Structured handle lookup only ({ username: 'name#0042' } validated by parseNameAndTag); no free-text message.",
  "DELETE friends.remove": "Friendship deletion; no request body.",
  "POST bots.me.webhooks.test": "Empty-body webhook test trigger (and human-only requireHumanAuth on API).",
  "DELETE schedule.events.item": "Scheduled event deletion; no request body.",
  "DELETE pages.assets.delete": "Page asset deletion; no request body.",
  "DELETE pages.writers.item": "Page writer revocation; no request body.",
  "DELETE pages.delete": "Page deletion; no request body.",
}

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const PROXY_ACK_REWRITE_PATH = resolve(REPO_ROOT, "src/daemon/src/credentials/proxy-ack-rewrite.ts")
const PII_PROXY_PATH = resolve(REPO_ROOT, "src/daemon/src/pii/proxy.ts")
const PII_ATTACHMENT_FILTER_PATH = resolve(REPO_ROOT, "src/daemon/src/pii/attachment-filter.ts")

function resolveRequestTransform(spec: ProxyRouteSpec, method: string): RequestTransform | undefined {
  return typeof spec.requestTransform === "function"
    ? spec.requestTransform(method)
    : spec.requestTransform
}

function collectWriteRoutes(table: readonly ProxyRouteSpec[]): Array<{
  key: string
  spec: ProxyRouteSpec
  method: string
  transform: RequestTransform | undefined
}> {
  const out: Array<{
    key: string
    spec: ProxyRouteSpec
    method: string
    transform: RequestTransform | undefined
  }> = []
  for (const spec of table) {
    if (spec.locality.kind === "denied" || spec.locality.kind === "local_only") continue
    if (spec.methods === "*") {
      out.push({
        key: `* ${spec.id}`,
        spec,
        method: "*",
        transform: resolveRequestTransform(spec, "POST"),
      })
      continue
    }
    for (const method of spec.methods) {
      if (READ_ONLY_METHODS.has(method)) continue
      out.push({
        key: `${method} ${spec.id}`,
        spec,
        method,
        transform: resolveRequestTransform(spec, method),
      })
    }
  }
  return out
}

function parseTsFile(filePath: string): ts.SourceFile {
  return ts.createSourceFile(filePath, readFileSync(filePath, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
}

function extractWiredRequestTransforms(sourceFile: ts.SourceFile): Set<string> {
  const wired = new Set<string>()
  const isRequestTransformAccess = (expr: ts.Expression): boolean =>
    ts.isPropertyAccessExpression(expr) && expr.name.text === "requestTransform"

  const visit = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node)
      && node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
    ) {
      if (isRequestTransformAccess(node.left) && ts.isStringLiteral(node.right)) {
        wired.add(node.right.text)
      } else if (isRequestTransformAccess(node.right) && ts.isStringLiteral(node.left)) {
        wired.add(node.left.text)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return wired
}

function extractExportedFunctions(sourceFile: ts.SourceFile): Set<string> {
  const exported = new Set<string>()
  for (const stmt of sourceFile.statements) {
    if (
      ts.isFunctionDeclaration(stmt)
      && stmt.name
      && stmt.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      exported.add(stmt.name.text)
    }
  }
  return exported
}

function extractPiiFilterImports(sourceFile: ts.SourceFile): string[] {
  const imported: string[] = []
  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const spec = stmt.moduleSpecifier.text
    if (!spec.includes("../pii/proxy") && !spec.includes("../pii/attachment-filter")) continue
    const bindings = stmt.importClause?.namedBindings
    if (!bindings || !ts.isNamedImports(bindings)) continue
    for (const el of bindings.elements) {
      if (!el.isTypeOnly && el.name.text.startsWith("filterPii")) {
        imported.push(el.name.text)
      }
    }
  }
  return imported
}

function createMockJsonRequest(method: string, body: string, contentType = "application/json"): http.IncomingMessage {
  const stream = Readable.from([Buffer.from(body, "utf8")]) as unknown as http.IncomingMessage
  stream.method = method
  stream.headers = {
    "content-type": contentType,
    "content-length": String(Buffer.byteLength(body, "utf8")),
  }
  return stream
}

function createMockResponse(): {
  res: http.ServerResponse
  getStatus: () => number
  getBody: () => string
} {
  let status = 0
  let body = ""
  const res = {
    destroyed: false,
    writableEnded: false,
    writeHead(code: number) {
      status = code
      return res
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) body += typeof chunk === "string" ? chunk : chunk.toString("utf8")
      res.writableEnded = true
      return res
    },
  } as unknown as http.ServerResponse
  return {
    res,
    getStatus: () => status,
    getBody: () => body,
  }
}

function samplePayloadForTransform(transform: RequestTransform): { contentType: string; body: string } {
  switch (transform) {
    case "piiSend":
      return {
        contentType: "application/json",
        body: JSON.stringify({ channel: "/test#1234/general", content: { text: "contact alice@example.com" } }),
      }
    case "piiForward":
      return {
        contentType: "application/json",
        body: JSON.stringify({
          target: "/test#1234/digest",
          messageRefs: ["/test#1234/general#1"],
          comment: "contact alice@example.com",
        }),
      }
    case "piiExternalSend":
      return {
        contentType: "application/json",
        body: JSON.stringify({ externalRef: "ext_tg_1", text: "contact alice@example.com" }),
      }
    case "piiDocWrite":
      return {
        contentType: "application/json",
        body: JSON.stringify({ markdown: "contact alice@example.com", ifMatch: '"v1"' }),
      }
    case "piiAttachmentUpload": {
      const boundary = "----AlookContractBoundary"
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="note.txt"',
        "Content-Type: text/plain",
        "",
        "contact alice@example.com",
        `--${boundary}--`,
        "",
      ].join("\r\n")
      return {
        contentType: `multipart/form-data; boundary=${boundary}`,
        body,
      }
    }
    case "piiJsonStrings":
    case "piiPageUpload":
      return {
        contentType: "application/json",
        body: JSON.stringify({ title: "contact alice@example.com" }),
      }
  }
}

describe("PROXY_ROUTE_TABLE write-route PII classification contract", () => {
  it("requires every cloud/local_first write route to declare an active PII transform or a documented non-text exemption with zero stale entries", () => {
    const writeRoutes = collectWriteRoutes(PROXY_ROUTE_TABLE)
    expect(writeRoutes.length).toBeGreaterThan(20)

    const seenKeys = new Set<string>()
    const unclassified: string[] = []
    const overlappingExemptions: string[] = []
    const wildcardWrites: string[] = []

    for (const route of writeRoutes) {
      expect(seenKeys.has(route.key), `Duplicate write route key ${route.key}`).toBe(false)
      seenKeys.add(route.key)

      if (route.method === "*") {
        wildcardWrites.push(route.key)
      }

      const hasExemption = Object.hasOwn(NON_TEXT_WRITE_EXEMPTIONS, route.key)
      if (route.transform) {
        if (hasExemption) overlappingExemptions.push(`${route.key} (declares ${route.transform})`)
      } else if (!hasExemption) {
        unclassified.push(route.key)
      }
    }

    const staleExemptions = Object.keys(NON_TEXT_WRITE_EXEMPTIONS).filter((key) => !seenKeys.has(key))
    const emptyRationales = Object.entries(NON_TEXT_WRITE_EXEMPTIONS)
      .filter(([, rationale]) => rationale.trim().length < 15)
      .map(([key]) => key)

    expect(wildcardWrites, "Non-denied cloud/local_first routes must list explicit HTTP methods").toEqual([])
    expect(unclassified, "Unclassified PROXY_ROUTE_TABLE write routes missing PII requestTransform or exemption").toEqual([])
    expect(overlappingExemptions, "Routes with an active PII transform must not also appear in NON_TEXT_WRITE_EXEMPTIONS").toEqual([])
    expect(staleExemptions, "Stale entries in NON_TEXT_WRITE_EXEMPTIONS no longer exist in PROXY_ROUTE_TABLE").toEqual([])
    expect(emptyRationales, "Every exemption must carry a concrete rationale").toEqual([])
  })

  it("wires every declared RequestTransform in prepareRequestBodyAndAckState to real exported PII filter handlers", () => {
    const declaredTransforms = new Set<RequestTransform>()
    for (const route of collectWriteRoutes(PROXY_ROUTE_TABLE)) {
      if (route.transform) declaredTransforms.add(route.transform)
    }
    expect(declaredTransforms.size).toBeGreaterThanOrEqual(6)

    const ackRewriteAst = parseTsFile(PROXY_ACK_REWRITE_PATH)
    const wiredTransforms = extractWiredRequestTransforms(ackRewriteAst)
    for (const transform of declaredTransforms) {
      expect(
        wiredTransforms.has(transform),
        `RequestTransform "${transform}" is declared in PROXY_ROUTE_TABLE but not dispatched in proxy-ack-rewrite.ts`,
      ).toBe(true)
    }

    const exportedPiiHandlers = new Set([
      ...extractExportedFunctions(parseTsFile(PII_PROXY_PATH)),
      ...extractExportedFunctions(parseTsFile(PII_ATTACHMENT_FILTER_PATH)),
    ])
    const importedFilters = extractPiiFilterImports(ackRewriteAst)
    expect(importedFilters.length).toBeGreaterThanOrEqual(5)
    for (const fnName of importedFilters) {
      expect(
        exportedPiiHandlers.has(fnName),
        `Imported PII handler "${fnName}" is not exported from src/daemon/src/pii/{proxy,attachment-filter}.ts`,
      ).toBe(true)
    }
  })

  it("executes every declared RequestTransform through prepareRequestBodyAndAckState and blocks PII with 422 PII_BLOCKED", async () => {
    const routesByTransform = new Map<RequestTransform, { spec: ProxyRouteSpec; method: string }>()
    for (const route of collectWriteRoutes(PROXY_ROUTE_TABLE)) {
      if (route.transform && !routesByTransform.has(route.transform)) {
        routesByTransform.set(route.transform, { spec: route.spec, method: route.method })
      }
    }

    const blockingPiiProxy = createBlockingEmailPiiProxy()

    const reg = {
      agentId: "bot_contract",
      launchId: "launch_contract",
      capabilities: new Set(["read", "send", "attach", "profile", "server"]),
      runnerKey: "synthetic-key",
    } as unknown as InternalRegistration

    for (const [transform, { spec, method }] of routesByTransform) {
      const sample = samplePayloadForTransform(transform)
      const req = createMockJsonRequest(method, sample.body, sample.contentType)
      const mockRes = createMockResponse()
      const matched: MatchedProxyRoute = {
        spec,
        params: {},
        capability: "send",
        auditOperation: null,
        requestTransform: transform,
      }

      const result = await prepareRequestBodyAndAckState({
        req,
        res: mockRes.res,
        reg,
        matched,
        piiProxy: blockingPiiProxy,
        ackBeacons: undefined,
      })

      expect(result.handled, `Transform "${transform}" silently fell through without blocking PII`).toBe(true)
      expect(mockRes.getStatus(), `Transform "${transform}" did not return 422`).toBe(422)
      expect(JSON.parse(mockRes.getBody()), `Transform "${transform}" did not emit PII_BLOCKED`).toMatchObject({
        code: "PII_BLOCKED",
      })
    }
  })
})

const CLEAN_PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lqkAAAAASUVORK5CYII=",
  "base64",
)

function makePngWithTextChunk(secretText: string): Buffer {
  const iendOffset = CLEAN_PNG_1X1.length - 12
  const payload = Buffer.from(`Comment\0${secretText}`, "latin1")
  const typeAndData = Buffer.concat([Buffer.from("tEXt", "ascii"), payload])
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(payload.byteLength, 0)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0)
  return Buffer.concat([
    CLEAN_PNG_1X1.subarray(0, iendOffset),
    lenBuf,
    typeAndData,
    crcBuf,
    CLEAN_PNG_1X1.subarray(iendOffset),
  ])
}

function createBlockingEmailPiiProxy(secret = "alice@example.com"): PiiProxy {
  const hit = [{ id: "builtin.emails", name: "Email addresses" }]
  return {
    hasEnabledFilters: () => true,
    async filterWithResult(_botId, text) {
      return { text, triggeredFilters: text.includes(secret) ? hit : [] }
    },
    async filterBatchWithResult(_botId, texts) {
      return {
        texts: [...texts],
        triggeredFilters: texts.some((value) => value.includes(secret)) ? hit : [],
      }
    },
    async local() {
      throw new Error("unused in contract test")
    },
  }
}

describe("live credential-proxy fail-closed PII egress contracts (Slides assets, Page cover, forward sender)", () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => undefined)
    }
  })

  async function startLiveHarness(
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => boolean | void,
  ): Promise<{
    proxyUrl: string
    voucher: string
    upstreamCalls: Array<{ method: string; url: string }>
    publish: (pageId: string, text?: string) => Promise<Response>
  }> {
    const upstreamCalls: Array<{ method: string; url: string }> = []
    const upstream = http.createServer((req, res) => {
      const method = req.method ?? "GET"
      const url = req.url ?? "/"
      upstreamCalls.push({ method, url })
      if (handler(req, res) === true || res.writableEnded) return
      if (method === "POST" && url === "/api/community/channels/resolve/messages") {
        req.resume()
        req.on("end", () => {
          res.writeHead(201, { "content-type": "application/json" })
          res.end(JSON.stringify({ state: "sent", message: { seq: "#1", channel: "/test#1234/general" } }))
        })
        return
      }
      res.writeHead(404, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: "not found" }))
    })
    await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", done))
    const addr = upstream.address()
    if (!addr || typeof addr === "string") throw new Error("missing upstream listen address")
    const tmpDir = mkdtempSync(join(tmpdir(), "alook-pii-contract-"))
    const broker = new CredentialBroker({
      upstreamBaseUrl: `http://127.0.0.1:${addr.port}`,
      voucherDir: join(tmpDir, "vouchers"),
    })
    const { voucher } = broker.mint(
      "bot_pii_contract",
      "launch_pii_contract",
      ["read", "send", "attach"],
      "crk_pii_contract",
    )
    const proxy = await startCredentialProxy(broker, { pii: createBlockingEmailPiiProxy() })
    cleanups.push(async () => {
      await proxy.close()
      await new Promise<void>((done) => upstream.close(() => done()))
      rmSync(tmpDir, { recursive: true, force: true })
    })
    const publish = (pageId: string, text = "page") =>
      fetch(`${proxy.url}/api/community/channels/resolve/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${voucher}`, "content-type": "application/json" },
        body: JSON.stringify({
          channel: "/test#1234/general",
          content: { text },
          page: { id: pageId },
          nonce: `n_${pageId}`,
        }),
      })
    return { proxyUrl: proxy.url, voucher, upstreamCalls, publish }
  }

  it("blocks Slides ./assets/* PNG tEXt PII (markdown & themeCss) with 422 PII_BLOCKED", async () => {
    const secretPng = makePngWithTextChunk("alice@example.com")
    const { upstreamCalls, publish } = await startLiveHarness((req, res) => {
      const url = req.url ?? ""
      if (req.method === "GET" && /^\/api\/community\/pages\/[^/]+\/assets$/.test(url)) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ assets: [], truncated: false }))
      } else if (req.method === "GET" && url === "/api/community/pages/page_sld_md_pii/doc") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ type: "slides", title: "Deck", markdown: "# Hi\n\n![chart](./assets/chart.png)" }))
      } else if (req.method === "GET" && url === "/api/community/pages/page_sld_md_pii/assets/chart.png") {
        res.writeHead(200, { "content-type": "image/png" })
        res.end(secretPng)
      } else if (req.method === "GET" && url === "/api/community/pages/page_sld_css_pii/doc") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            type: "slides",
            title: "Deck",
            markdown: "# Hi",
            themeCss: '.alook-slide-canvas { background-image: url("./assets/bg.png"); }',
          }),
        )
      } else if (req.method === "GET" && url === "/api/community/pages/page_sld_css_pii/assets/bg.png") {
        res.writeHead(200, { "content-type": "image/png" })
        res.end(secretPng)
      } else if (req.method === "GET" && url === "/api/community/pages/page_sld_clean/doc") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ type: "slides", title: "Deck", markdown: "# Clean\n\n![ok](./assets/ok.png)" }))
      } else if (req.method === "GET" && url === "/api/community/pages/page_sld_clean/assets/ok.png") {
        res.writeHead(200, { "content-type": "image/png" })
        res.end(CLEAN_PNG_1X1)
      }
    })

    for (const id of ["page_sld_md_pii", "page_sld_css_pii"]) {
      const res = await publish(id, "deck")
      expect(res.status, id).toBe(422)
      await expect(res.json(), id).resolves.toMatchObject({ code: "PII_BLOCKED" })
    }
    expect(
      upstreamCalls.filter((c) => c.method === "POST" && c.url === "/api/community/channels/resolve/messages"),
    ).toHaveLength(0)

    const cleanRes = await publish("page_sld_clean", "deck")
    expect(cleanRes.status).toBe(201)
    expect(
      upstreamCalls.filter((c) => c.method === "POST" && c.url === "/api/community/channels/resolve/messages"),
    ).toHaveLength(1)
  })

  it("blocks Page/Slides cover PNG tEXt PII (GET /pages/:id/cover) with 422 PII_BLOCKED", async () => {
    const secretPng = makePngWithTextChunk("alice@example.com")
    const { upstreamCalls, publish } = await startLiveHarness((req, res) => {
      const url = req.url ?? ""
      if (
        req.method === "GET"
        && (url === "/api/community/pages/page_cover_pii/kv?meta=1"
          || url === "/api/community/pages/page_cover_clean/kv?meta=1")
      ) {
        const isClean = url.includes("clean")
        res.writeHead(isClean ? 403 : 200, { "content-type": "application/json" })
        res.end(
          JSON.stringify(
            isClean
              ? { error: "Live disabled", code: "NOT_LIVE", title: "Clean App", archiveAttachmentId: "att_clean" }
              : { entries: {}, title: "Clean App", archiveAttachmentId: "att_clean" },
          ),
        )
      } else if (req.method === "GET" && url.includes("/attachments/att_clean")) {
        res.writeHead(200, { "content-type": "text/html", "x-alook-filename": "index.html" })
        res.end("<html>clean</html>")
      } else if (
        req.method === "GET"
        && (url === "/api/community/pages/page_cover_pii/cover"
          || url === "/api/community/pages/page_sld_cover_pii/cover")
      ) {
        res.writeHead(200, { "content-type": "image/png" })
        res.end(secretPng)
      } else if (req.method === "GET" && url === "/api/community/pages/page_cover_clean/cover") {
        res.writeHead(200, { "content-type": "image/png" })
        res.end(CLEAN_PNG_1X1)
      } else if (req.method === "GET" && url === "/api/community/pages/page_sld_cover_pii/doc") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ type: "slides", title: "Deck", markdown: "# Clean slide" }))
      } else if (req.method === "GET" && url === "/api/community/pages/page_sld_cover_pii/assets") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ assets: [], truncated: false }))
      }
    })

    for (const id of ["page_cover_pii", "page_sld_cover_pii"]) {
      const res = await publish(id)
      expect(res.status, id).toBe(422)
      await expect(res.json(), id).resolves.toMatchObject({ code: "PII_BLOCKED" })
    }
    expect(
      upstreamCalls.filter((c) => c.method === "POST" && c.url === "/api/community/channels/resolve/messages"),
    ).toHaveLength(0)

    const cleanRes = await publish("page_cover_clean")
    expect(cleanRes.status).toBe(201)
    expect(
      upstreamCalls.filter((c) => c.method === "POST" && c.url === "/api/community/channels/resolve/messages"),
    ).toHaveLength(1)
  })

  it("blocks message forward when resolved msg.sender carries PII with 422 PII_BLOCKED", async () => {
    const { proxyUrl, voucher, upstreamCalls } = await startLiveHarness((req, res) => {
      const url = req.url ?? ""
      if (req.method === "GET" && url.startsWith("/api/community/messages/resolve?")) {
        const seq = new URL(url, "http://upstream").searchParams.get("seq")
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            message: {
              seq: `#${seq}`,
              channel: "/test#1234/general",
              sender: seq === "1" ? "@alice@example.com#0001" : "@bob#0002",
              content: { text: "completely benign message body" },
              time: "",
            },
          }),
        )
      } else if (req.method === "POST" && url === "/api/community/messages/forward") {
        req.resume()
        req.on("end", () => {
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ state: "sent", message: { seq: "#9", channel: "/test#1234/digest" } }))
        })
        return true
      }
    })

    const forward = (ref: string) =>
      fetch(`${proxyUrl}/api/community/messages/forward`, {
        method: "POST",
        headers: { authorization: `Bearer ${voucher}`, "content-type": "application/json" },
        body: JSON.stringify({ target: "/test#1234/digest", messageRefs: [ref] }),
      })

    const blocked = await forward("/test#1234/general#1")
    expect(blocked.status).toBe(422)
    await expect(blocked.json()).resolves.toMatchObject({ code: "PII_BLOCKED" })
    expect(
      upstreamCalls.filter((c) => c.method === "POST" && c.url === "/api/community/messages/forward"),
    ).toHaveLength(0)

    const clean = await forward("/test#1234/general#2")
    expect(clean.status).toBe(200)
    expect(
      upstreamCalls.filter((c) => c.method === "POST" && c.url === "/api/community/messages/forward"),
    ).toHaveLength(1)
  })

  it("blocks Skill nested asset PII and fails closed on asset fetch errors before message send", async () => {
    const { proxyUrl, voucher, upstreamCalls, publish } = await startLiveHarness((req, res) => {
      const url = req.url ?? ""
      if (req.method === "GET" && url === "/api/community/pages/page_skl_pii/doc") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({
          type: "skill",
          title: "Audit",
          markdown: "# Clean SKILL.md",
          assets: [{ path: "scripts/run.py", size: 32, contentType: "text/x-python", updatedAt: "" }],
          assetsTruncated: false,
        }))
      } else if (req.method === "GET" && url === "/api/community/pages/page_skl_pii/assets/scripts/run.py") {
        res.writeHead(200, { "content-type": "text/x-python" })
        res.end("EMAIL = 'alice@example.com'\n")
      } else if (req.method === "GET" && url === "/api/community/pages/page_skl_fail/doc") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({
          type: "skill",
          title: "Audit",
          markdown: "# Clean",
          assets: [{ path: "scripts/run.py", size: 12, contentType: "text/x-python", updatedAt: "" }],
          assetsTruncated: false,
        }))
      } else if (req.method === "GET" && url === "/api/community/pages/page_skl_fail/assets/scripts/run.py") {
        res.writeHead(503, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: "R2 down" }))
      } else if (req.method === "GET" && url === "/api/community/pages/page_skl_clean/doc") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({
          type: "skill",
          title: "Audit",
          markdown: "# Clean",
          assets: [{ path: "scripts/run.py", size: 12, contentType: "text/x-python", updatedAt: "" }],
          assetsTruncated: false,
        }))
      } else if (req.method === "GET" && url === "/api/community/pages/page_skl_clean/assets/scripts/run.py") {
        res.writeHead(200, { "content-type": "text/x-python" })
        res.end("print('ok')\n")
      } else if (req.method === "DELETE" && url === "/api/community/pages/page_skl_clean/assets/scripts/run.py") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ deleted: true, path: "scripts/run.py" }))
      }
    })

    const blocked = await publish("page_skl_pii", "use skill")
    expect(blocked.status).toBe(422)
    await expect(blocked.json()).resolves.toMatchObject({ code: "PII_BLOCKED" })

    const failedClosed = await publish("page_skl_fail", "use skill")
    expect(failedClosed.status).toBe(503)

    expect(
      upstreamCalls.filter((c) => c.method === "POST" && c.url === "/api/community/channels/resolve/messages"),
    ).toHaveLength(0)

    const clean = await publish("page_skl_clean", "use skill")
    expect(clean.status).toBe(201)

    // Nested GET & DELETE asset routes pass through proxy cleanly, while multipart POST blocks PII
    const getAsset = await fetch(`${proxyUrl}/api/community/pages/page_skl_clean/assets/scripts/run.py`, {
      headers: { authorization: `Bearer ${voucher}` },
    })
    expect(getAsset.status).toBe(200)
    const delAsset = await fetch(`${proxyUrl}/api/community/pages/page_skl_clean/assets/scripts/run.py`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${voucher}` },
    })
    expect(delAsset.status).toBe(200)
    const piiForm = new FormData()
    piiForm.append("file", new Blob(["alice@example.com"], { type: "text/plain" }), "note.txt")
    piiForm.append("path", "references/note.txt")
    const blockedUpload = await fetch(`${proxyUrl}/api/community/pages/page_skl_clean/assets`, {
      method: "POST",
      headers: { authorization: `Bearer ${voucher}` },
      body: piiForm,
    })
    expect(blockedUpload.status).toBe(422)
    await expect(blockedUpload.json()).resolves.toMatchObject({ code: "PII_BLOCKED" })
  })
})
