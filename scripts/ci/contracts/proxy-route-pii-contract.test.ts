import { readFileSync } from "node:fs"
import type * as http from "node:http"
import { resolve } from "node:path"
import { Readable } from "node:stream"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import type { InternalRegistration } from "../../../src/daemon/src/credentials/credential-broker"
import { prepareRequestBodyAndAckState } from "../../../src/daemon/src/credentials/proxy-ack-rewrite"
import {
  PROXY_ROUTE_TABLE,
  type MatchedProxyRoute,
  type ProxyRouteSpec,
  type RequestTransform,
} from "../../../src/daemon/src/credentials/route-policy"
import type { PiiProxy } from "../../../src/daemon/src/pii/proxy"

const READ_ONLY_METHODS = new Set(["GET", "HEAD", "OPTIONS"])

const NON_TEXT_WRITE_EXEMPTIONS: Readonly<Record<string, string>> = {
  "POST machines.discoverModels": "Control-plane model discovery trigger ({ runtimeIds?, force? }); no persisted user text.",
  "POST channels.attachments.download": "Attachment download endpoint (API only accepts GET); no persisted text payload.",
  "DELETE channels.members": "Channel membership removal; no request body.",
  "DELETE channels.participants.self": "Thread participant removal; no request body.",
  "DELETE messages.properties": "Message property/mark/tag removal by query params; no free-text payload.",
  "PUT messages.reactions": "Reaction toggle via URL emoji segment only; no request body.",
  "DELETE messages.reactions": "Reaction removal via URL emoji segment only; no request body.",
  "POST users.inbox.pull": "Inbox pull control payload ({ max, ack, ackPulled }); cursors/beacons only.",
  "POST users.inbox.ack": "Inbox cursor ack payload ({ cursors }); channel/seq IDs only.",
  "POST users.inbox.snapshot": "Read-only inbox snapshot request; no persisted text.",
  "POST users.avatar": "Binary raster avatar upload; API sniffs PNG/JPEG/WebP/GIF and rejects non-images with 415.",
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
  "PUT pages.cover": "Binary raster cover upload; API sniffs PNG/JPEG/WebP and rejects non-images with 415.",
  "POST pages.assets.upload": "Binary raster slide asset upload; API sniffs PNG/JPEG/WebP/GIF and rejects non-images with 415.",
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

    const triggerHit = [{ id: "builtin.emails", name: "Email addresses" }]
    const blockingPiiProxy: PiiProxy = {
      async filterWithResult(_botId, text) {
        return { text, triggeredFilters: text.includes("alice@example.com") ? triggerHit : [] }
      },
      async filterBatchWithResult(_botId, texts) {
        const hit = texts.some((value) => value.includes("alice@example.com"))
        return { texts: [...texts], triggeredFilters: hit ? triggerHit : [] }
      },
      async local() {
        throw new Error("unused in contract test")
      },
    }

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
