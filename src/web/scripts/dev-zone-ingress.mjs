import http from "node:http"
import { STATUS_CODES } from "node:http"

export const DEV_ZONE_HEADER = "x-alook-dev-zone"

/** @param {string | number | null | undefined} [value] */
export function parsePortOffset(value = 0) {
  if (value === undefined || value === null || value === "") return 0
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 30_000) {
    throw new Error(`Invalid E2E port offset: ${String(value)}`)
  }
  return parsed
}

export function resolveZoneBackends(portOffset = 0) {
  const offset = parsePortOffset(portOffset)
  return Object.freeze({
    main: Object.freeze({ hostname: "127.0.0.1", port: 3001 + offset }),
    blog: Object.freeze({ hostname: "127.0.0.1", port: 3002 + offset }),
    api: Object.freeze({ hostname: "127.0.0.1", port: 8791 + offset }),
  })
}

export const ZONE_BACKENDS = resolveZoneBackends(0)

export const BLOG_ROUTE_PREFIXES = Object.freeze(["/blog", "/og/blog", "/guides", "/tutorials", "/usecases"])
export const API_EXACT_ROUTES = Object.freeze([
  "/api/health",
  "/api/community/users/me/read-state",
  "/api/community/servers/channels",
  "/api/daemon/latest-version",
  "/api/pricing",
  "/api/ws/token",
])
export const API_ROUTE_PREFIXES = Object.freeze([])
export const API_READ_PATTERNS = Object.freeze([
  /^\/api\/community\/channels\/[^/]+\/attachments\/[^/]+(?:\/thumbnail)?$/,
  /^\/api\/desktop\/update\/[^/]+\/[^/]+\/[^/]+$/,
])
const READ_METHODS = Object.freeze(["GET", "HEAD"])
export const API_METHOD_ROUTES = Object.freeze([
  Object.freeze({ pattern: /^\/api\/auth\/native\/(?:attempt|cancel|exchange|status)$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/auth\/(?!native\/).+$/, methods: Object.freeze(["GET", "HEAD", "POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/pages$/, methods: Object.freeze(["GET", "HEAD", "POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/pages\/public-resolve$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/pages\/(?!public-resolve$)[^/]+$/, methods: Object.freeze(["DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/pages\/[^/]+\/doc$/, methods: Object.freeze(["GET", "HEAD", "PUT"]) }),
  Object.freeze({ pattern: /^\/api\/community\/pages\/[^/]+\/cover$/, methods: Object.freeze(["GET", "HEAD", "PUT"]) }),
  Object.freeze({ pattern: /^\/api\/community\/pages\/[^/]+\/share$/, methods: Object.freeze(["GET", "HEAD", "PATCH"]) }),
  Object.freeze({ pattern: /^\/api\/community\/pages\/[^/]+\/viewer-token$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/public\/pages\/[^/]+\/viewer-token$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/billing$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/billing\/(?:checkout|portal|cancel-change)$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/stripe\/webhook$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/webhooks\/bot\/[^/]+$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/releases\/sync$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/newsletter\/subscribe$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/privacy\/analytics-consent$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/internal\/account-maintenance$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/servers$/, methods: Object.freeze(["GET", "HEAD", "POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/servers\/setup-requests$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/servers\/setup-requests\/[^/]+$/, methods: Object.freeze(["PATCH"]) }),
  Object.freeze({ pattern: /^\/api\/community\/servers\/(?!(?:channels|setup-requests)$)[^/]+$/, methods: Object.freeze(["PATCH", "DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/servers\/[^/]+\/bans$/, methods: Object.freeze(["GET", "HEAD", "POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/servers\/[^/]+\/bans\/[^/]+$/, methods: Object.freeze(["DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/servers\/[^/]+\/categories$/, methods: Object.freeze(["GET", "HEAD", "POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/servers\/[^/]+\/categories\/reorder$/, methods: Object.freeze(["PATCH"]) }),
  Object.freeze({ pattern: /^\/api\/community\/servers\/[^/]+\/categories\/[^/]+$/, methods: Object.freeze(["PATCH", "DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/servers\/[^/]+\/channels$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/servers\/[^/]+\/channels\/admin$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/servers\/[^/]+\/channels\/reorder$/, methods: Object.freeze(["PATCH"]) }),
  Object.freeze({ pattern: /^\/api\/community\/servers\/[^/]+\/following-bots$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/servers\/[^/]+\/forum-counts$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/servers\/[^/]+\/icon$/, methods: Object.freeze(["GET", "HEAD", "POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/servers\/[^/]+\/invites$/, methods: Object.freeze(["GET", "HEAD", "POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/servers\/[^/]+\/leave$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/servers\/[^/]+\/members$/, methods: Object.freeze(["GET", "HEAD", "POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/servers\/[^/]+\/members\/search$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/servers\/[^/]+\/members\/[^/]+$/, methods: Object.freeze(["PATCH", "DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/servers\/[^/]+\/my-preferences$/, methods: Object.freeze(["GET", "HEAD", "PATCH"]) }),
  Object.freeze({ pattern: /^\/api\/community\/servers\/[^/]+\/onboard$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/servers\/[^/]+\/presence$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/servers\/[^/]+\/transfer-ownership$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/friends\/(?:accepted|blocked|pending|presence)$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/friends\/request$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/friends\/[^/]+$/, methods: Object.freeze(["DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/friends\/[^/]+\/(?:accept|reject|owner-decision)$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/channels$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/channels\/participants\/batch$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/channels\/[^/]+$/, methods: Object.freeze(["GET", "HEAD", "PATCH", "DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/channels\/[^/]+\/attachments$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/channels\/[^/]+\/following-bots$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/channels\/[^/]+\/members$/, methods: Object.freeze(["GET", "HEAD", "POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/channels\/[^/]+\/members\/[^/]+$/, methods: Object.freeze(["DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/channels\/[^/]+\/participants$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/channels\/[^/]+\/participants\/[^/]+$/, methods: Object.freeze(["DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/channels\/[^/]+\/permissions$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/channels\/[^/]+\/permissions\/[^/]+$/, methods: Object.freeze(["PUT", "DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/channels\/[^/]+\/pins$/, methods: Object.freeze(["GET", "HEAD", "POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/channels\/[^/]+\/pins\/[^/]+$/, methods: Object.freeze(["DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/channels\/[^/]+\/posters$/, methods: Object.freeze(["GET", "HEAD", "POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/channels\/[^/]+\/posters\/[^/]+$/, methods: Object.freeze(["DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/channels\/[^/]+\/presence$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/channels\/[^/]+\/read$/, methods: Object.freeze(["PUT"]) }),
  Object.freeze({ pattern: /^\/api\/community\/channels\/[^/]+\/threads$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/channels\/[^/]+\/messages$/, methods: Object.freeze(["GET", "HEAD", "POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/channels\/[^/]+\/messages\/seq\/[^/]+$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/channels\/[^/]+\/messages\/tags$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/messages\/batch$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/messages\/external-send$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/messages\/forward$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/messages\/tags\/batch$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/messages\/(?!(?:batch|external-send|forward)$)[^/]+$/, methods: Object.freeze(["GET", "HEAD", "DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/messages\/[^/]+\/marks$/, methods: Object.freeze(["GET", "HEAD", "PUT", "DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/messages\/[^/]+\/properties$/, methods: Object.freeze(["GET", "HEAD", "PUT", "DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/messages\/[^/]+\/reactions$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/messages\/[^/]+\/reactions\/[^/]+$/, methods: Object.freeze(["PUT", "DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/messages\/[^/]+\/tags$/, methods: Object.freeze(["PUT"]) }),
  Object.freeze({ pattern: /^\/api\/community\/bots$/, methods: Object.freeze(["GET", "HEAD", "POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/bots\/me\/nap$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/bots\/usage$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/bots\/creation-requests$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/bots\/creation-requests\/[^/]+$/, methods: Object.freeze(["PATCH"]) }),
  Object.freeze({ pattern: /^\/api\/community\/bots\/trigger-requests$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/bots\/trigger-requests\/[^/]+$/, methods: Object.freeze(["PATCH"]) }),
  Object.freeze({ pattern: /^\/api\/community\/bots\/(?!(?:me|usage|creation-requests|trigger-requests)$)[^/]+$/, methods: Object.freeze(["PATCH", "DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/bots\/[^/]+\/active$/, methods: Object.freeze(["PATCH"]) }),
  Object.freeze({ pattern: /^\/api\/community\/bots\/[^/]+\/audit-log$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/bots\/[^/]+\/avatar$/, methods: Object.freeze(["GET", "HEAD", "POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/bots\/[^/]+\/diagnostics$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/bots\/[^/]+\/marks$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/bots\/[^/]+\/notifications\/channel\/[^/]+$/, methods: Object.freeze(["GET", "HEAD", "PUT", "DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/bots\/[^/]+\/notifications\/server\/[^/]+$/, methods: Object.freeze(["GET", "HEAD", "PUT", "DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/bots\/[^/]+\/pii$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/bots\/[^/]+\/reset-session$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/bots\/[^/]+\/webhooks$/, methods: Object.freeze(["GET", "HEAD", "POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/bots\/[^/]+\/webhooks\/[^/]+$/, methods: Object.freeze(["PATCH", "DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/bots\/[^/]+\/webhooks\/[^/]+\/allow-sender$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/bots\/[^/]+\/webhooks\/[^/]+\/deliveries$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/bots\/[^/]+\/webhooks\/[^/]+\/im-qr$/, methods: Object.freeze(["GET", "HEAD", "POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/bots\/[^/]+\/webhooks\/[^/]+\/test$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/daemon\/(?:activate|enroll-agent|im-deliveries|resync-diagnostics|resync-wakes)$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/daemon\/(?:bots|identity|im-triggers)$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/daemon\/follow$/, methods: Object.freeze(["GET", "HEAD", "DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/daemon\/diagnostics\/[^/]+$/, methods: Object.freeze(["PATCH"]) }),
  Object.freeze({ pattern: /^\/api\/community\/daemon\/diagnostics\/[^/]+\/bundle$/, methods: Object.freeze(["PUT"]) }),
  Object.freeze({ pattern: /^\/api\/community\/machines$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/machines\/pair$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/machines\/(?!pair$)[^/]+$/, methods: Object.freeze(["GET", "HEAD", "DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/machines\/[^/]+\/models$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/machines\/[^/]+\/(?:discover-models|reconnect|refresh|reset-agents|stop|update)$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/automation\/access-codes$/, methods: Object.freeze(["GET", "HEAD", "POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/automation\/access-codes\/[^/]+$/, methods: Object.freeze(["PATCH", "DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/automation\/(?:bots|expire|messages|onboard-setup)$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/automation\/(?:friends|machines)$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/automation\/machines\/[^/]+\/discover-models$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/automation\/servers$/, methods: Object.freeze(["GET", "HEAD", "POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/automation\/servers\/[^/]+\/invites$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/automation\/servers\/[^/]+\/members$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/users\/search$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/users\/(?!me\/)[^/]+\/(?:avatar|profile)$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/users\/(?!me\/)[^/]+\/(?:block|unblock)$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/users\/me\/account-deletion(?:\/code)?$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/users\/me\/(?:attention|channel-directory|dms|marks|server-folders)$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/users\/me\/avatar$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/users\/me\/dms\/following-bots$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/users\/me\/(?:dms|threads)\/[^/]+\/pin$/, methods: Object.freeze(["PUT", "DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/users\/me\/group-dms$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/users\/me\/inbox\/(?:ack|pull)$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/users\/me\/inbox\/(?:dms|mentions|unreads)\/read-all$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/users\/me\/inbox\/(?:mentions|todos)\/[^/]+$/, methods: Object.freeze(["DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/users\/me\/inbox\/snapshot$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/users\/me\/notifications$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/users\/me\/notifications\/(?:channel|server)\/[^/]+$/, methods: Object.freeze(["PUT", "DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/users\/me\/profile$/, methods: Object.freeze(["GET", "HEAD", "PATCH"]) }),
  Object.freeze({ pattern: /^\/api\/community\/users\/me\/server-rail$/, methods: Object.freeze(["PATCH"]) }),
  Object.freeze({ pattern: /^\/api\/community\/invites\/[^/]+\/info$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/invites\/[^/]+\/join$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/invites\/[^/]+$/, methods: Object.freeze(["DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/notifications\/devices$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/notifications\/devices\/[^/]+$/, methods: Object.freeze(["DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/schedule\/events$/, methods: Object.freeze(["GET", "HEAD", "POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/schedule\/events\/[^/]+$/, methods: Object.freeze(["GET", "HEAD", "PATCH", "DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/community\/channel-ref$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/share-image\/avatar\/[^/]+$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/analytics\/funnel-events$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/community\/diagnostics\/[^/]+$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/community\/platform\/feedback$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/work\/projects$/, methods: Object.freeze(["GET", "HEAD", "POST"]) }),
  Object.freeze({ pattern: /^\/api\/work\/projects\/(?:check-cwd|list-dirs)$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/work\/projects\/(?!(?:check-cwd|list-dirs)$)[^/]+$/, methods: Object.freeze(["PATCH", "DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/work\/threads$/, methods: Object.freeze(["GET", "HEAD", "POST"]) }),
  Object.freeze({ pattern: /^\/api\/work\/threads\/[^/]+$/, methods: Object.freeze(["PATCH", "DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/work\/threads\/[^/]+\/live$/, methods: READ_METHODS }),
  Object.freeze({ pattern: /^\/api\/work\/threads\/[^/]+\/queue\/[^/]+$/, methods: Object.freeze(["DELETE"]) }),
  Object.freeze({ pattern: /^\/api\/work\/threads\/[^/]+\/(?:respond|send|stop)$/, methods: Object.freeze(["POST"]) }),
  Object.freeze({ pattern: /^\/api\/work\/usage$/, methods: READ_METHODS }),
])

const API_WS_EXCLUDED_PATH = "/api/ws/token"
const API_DAEMON_EXCLUDED_PATH = "/api/daemon/latest-version"

function normalizeZoneOptions(methodOrOptions) {
  if (typeof methodOrOptions === "string") {
    return { method: methodOrOptions.toUpperCase(), upgrade: false }
  }
  if (typeof methodOrOptions === "object" && methodOrOptions !== null) {
    return {
      method: typeof methodOrOptions.method === "string" ? methodOrOptions.method.toUpperCase() : "GET",
      upgrade: Boolean(methodOrOptions.upgrade),
    }
  }
  return { method: "GET", upgrade: false }
}

export function selectZone(pathname, methodOrOptions) {
  const { method, upgrade } = normalizeZoneOptions(methodOrOptions)
  const isReadMethod = method === "GET" || method === "HEAD"

  if (
    upgrade
    && (pathname === "/api/ws" || pathname.startsWith("/api/ws/"))
    && pathname !== API_WS_EXCLUDED_PATH
  ) {
    return "api"
  }

  if (
    (pathname === "/api/daemon" || pathname.startsWith("/api/daemon/"))
    && pathname !== API_DAEMON_EXCLUDED_PATH
  ) {
    return "api"
  }

  if (
    API_METHOD_ROUTES.some((route) => route.methods.includes(method) && route.pattern.test(pathname))
  ) {
    return "api"
  }

  if (
    isReadMethod
    && (
      API_EXACT_ROUTES.includes(pathname)
      || API_ROUTE_PREFIXES.some((prefix) => pathname.startsWith(prefix))
      || API_READ_PATTERNS.some((pattern) => pattern.test(pathname))
    )
  ) {
    return "api"
  }

  return BLOG_ROUTE_PREFIXES.some((prefix) => pathname.startsWith(prefix))
    ? "blog"
    : "main"
}

export function selectZoneForRequest(request, options = {}) {
  const pathname = new URL(request.url ?? "/", "http://dev.alook.local").pathname
  const method = request.method ?? "GET"
  const upgrade =
    options.upgrade !== undefined
      ? Boolean(options.upgrade)
      : request.headers?.upgrade?.toLowerCase() === "websocket"
  return selectZone(pathname, { method, upgrade })
}

function targetForRequest(request, backends, options = {}) {
  const zone = selectZoneForRequest(request, options)
  return backends[zone] ?? backends.main
}

function forwardedHeaders(request, publicPort, extraHeaders) {
  const headers = { ...request.headers }
  const publicHost = request.headers.host ?? `127.0.0.1:${publicPort}`

  delete headers[DEV_ZONE_HEADER]
  headers.host = publicHost
  headers["x-forwarded-host"] = publicHost
  headers["x-forwarded-port"] = String(publicPort)
  // The local ingress emulates Cloudflare's HTTPS edge. OpenNext treats an
  // explicit HTTP forwarding protocol as a canonical HTTPS redirect, which
  // would otherwise loop back to the same local URL.
  headers["x-forwarded-proto"] = "https"

  if (extraHeaders) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      headers[name.toLowerCase()] = value
    }
  }

  return headers
}

function writeUpgradeResponse(socket, response) {
  const statusCode = response.statusCode ?? 101
  const statusMessage = response.statusMessage ?? STATUS_CODES[statusCode] ?? ""
  const headers = response.rawHeaders
    .reduce((lines, value, index, values) => {
      if (index % 2 === 0) lines.push(`${value}: ${values[index + 1]}`)
      return lines
    }, [])
    .join("\r\n")

  socket.write(`HTTP/${response.httpVersion} ${statusCode} ${statusMessage}\r\n${headers}\r\n\r\n`)
}

export function createZoneIngress({
  hostname = "127.0.0.1",
  port = 3000,
  backends = ZONE_BACKENDS,
  phaseGate,
  wsBackend,
} = {}) {
  const upgrades = createUpgradeSocketOwner()
  let closing = false
  let pendingListen
  const server = http.createServer((request, response) => {
    void (async () => {
    if (phaseGate) {
      try { await phaseGate.ready() } catch {
        response.writeHead(503, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" })
        response.end("Managed release transition failed")
        return
      }
    }
    if (request.destroyed || response.destroyed) return
    const target = targetForRequest(request, backends, { upgrade: false })
    const proxy = http.request({
      hostname: target.hostname,
      port: target.port,
      method: request.method,
      path: request.url,
      headers: forwardedHeaders(request, port, target.headers),
    })

    proxy.on("response", (backendResponse) => {
      response.writeHead(
        backendResponse.statusCode ?? 502,
        backendResponse.statusMessage,
        backendResponse.headers,
      )
      backendResponse.pipe(response)
    })
    proxy.on("error", (error) => {
      if (!response.headersSent) {
        response.writeHead(502, { "content-type": "text/plain; charset=utf-8" })
      }
      response.end(`Development backend unavailable: ${error.message}`)
    })
    request.pipe(proxy)
    })()
  })

  server.on("upgrade", (request, socket, head) => {
    if (closing) { socket.destroy(); return }
    upgrades.own(socket)
    const pathname = new URL(request.url ?? "/", "http://dev.alook.local").pathname
    const target = wsBackend && (pathname === "/api/ws" || pathname.startsWith("/api/ws/"))
      ? wsBackend : targetForRequest(request, backends)
    const proxy = http.request({
      hostname: target.hostname,
      port: target.port,
      method: request.method,
      path: request.url,
      headers: forwardedHeaders(request, port, target.headers),
    })

    proxy.on("upgrade", (backendResponse, backendSocket, backendHead) => {
      if (closing) { backendSocket.destroy(); socket.destroy(); return }
      upgrades.own(socket, backendSocket)
      writeUpgradeResponse(socket, backendResponse)
      if (backendHead.length > 0) socket.write(backendHead)
      if (head.length > 0) backendSocket.write(head)
      backendSocket.pipe(socket)
      socket.pipe(backendSocket)
    })
    proxy.on("response", (backendResponse) => {
      writeUpgradeResponse(socket, backendResponse)
      backendResponse.pipe(socket)
    })
    proxy.on("error", () => socket.destroy())
    socket.on("error", () => proxy.destroy())
    socket.once("close", () => proxy.destroy())
    proxy.end()
  })

  return {
    server,
    listen() {
      if (closing || pendingListen) return Promise.reject(new Error("Development ingress is closed or already starting"))
      pendingListen = new Promise((resolve, reject) => {
        server.once("error", reject)
        server.listen(port, hostname, () => {
          server.off("error", reject)
          if (closing) {
            server.close(() => reject(new Error("Development ingress retired during startup")))
            return
          }
          resolve(server.address())
        })
      })
      return pendingListen
    },
    async close() {
      closing = true
      const results = await Promise.allSettled([
        upgrades.close(),
        (async () => {
          await pendingListen?.catch(() => {})
          if (!server.listening) return
          await new Promise((resolve, reject) => { server.close(error => error ? reject(error) : resolve()) })
        })(),
      ])
      const failures = results.filter(result => result.status === "rejected").map(result => result.reason)
      if (failures.length) throw new AggregateError(failures, "Development ingress cleanup failed")
    },
  }
}

export function createUpgradeSocketOwner() {
  const pairs = new Set()
  const pending = new Set()
  let closing = false
  const closed = socket => socket.closed ? Promise.resolve() : new Promise(resolve => socket.once("close", resolve))
  return {
    own(client, backend = client) {
      if (closing) { client.destroy(); backend.destroy(); throw new Error("Upgrade socket owner is closed") }
      let retired = false
      const pair = { retire: () => {
        if (retired) return
        retired = true
        pairs.delete(pair)
        client.destroy()
        backend.destroy()
      } }
      const complete = Promise.all([closed(client), closed(backend)])
      pending.add(complete)
      void complete.then(() => pending.delete(complete))
      for (const socket of [client, backend]) {
        socket.on("error", pair.retire)
        socket.once("close", pair.retire)
      }
      pairs.add(pair)
      return pair.retire
    },
    async close() {
      closing = true
      for (const pair of [...pairs]) pair.retire()
      let timer
      try {
        await Promise.race([
          Promise.all([...pending]),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Owned upgraded sockets did not close")), 5_000) }),
        ])
      } finally { if (timer) clearTimeout(timer) }
    },
  }
}

export function createPhaseGate() {
  let pending
  let release
  let reject
  let failure
  return {
    hold() {
      if (pending || failure) throw new Error("Managed release gate is already held or failed")
      pending = new Promise((resolve, rejectPromise) => { release = resolve; reject = rejectPromise })
      pending.catch(() => {})
    },
    ready() {
      return failure ? Promise.reject(failure) : pending ?? Promise.resolve()
    },
    release() {
      release?.()
      pending = undefined
      release = undefined
      reject = undefined
    },
    fail(error) {
      failure = error
      reject?.(error)
      pending = undefined
    },
  }
}
