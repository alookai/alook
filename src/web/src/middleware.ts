import { NextRequest, NextResponse } from "next/server"
import { safeRedirectPath } from "@/lib/safe-redirect"
import { SIGN_OUT_ENTRY_HEADER } from "@/lib/sign-out-navigation"

const PUBLIC_SHARE_HOSTS = new Set(["alook.page", "alook.page.localhost"])
const PUBLIC_SHARE_ROOT_TOKEN_PATH = /^\/([A-Za-z0-9_-]{43})$/
const PUBLIC_SHARE_PREFIX_TOKEN_PATH = /^\/p\/([A-Za-z0-9_-]{43})$/
const MAIN_SITE_ORIGIN = "https://alook.ai/"

function isLocalHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname.startsWith("127.")
}

function handlePublicShareHost(request: NextRequest): NextResponse {
  const { pathname } = request.nextUrl
  if (pathname === "/robots.txt") {
    return new NextResponse("User-agent: *\nDisallow: /\n", {
      status: 200,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "public, max-age=3600",
      },
    })
  }
  if (pathname.startsWith("/api/public/pages/")) {
    return NextResponse.next()
  }
  if (pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "Not found" }, { status: 404 })
  }
  const rootToken = PUBLIC_SHARE_ROOT_TOKEN_PATH.exec(pathname)
  if (rootToken) {
    const rewriteUrl = request.nextUrl.clone()
    rewriteUrl.pathname = `/p/${rootToken[1]}`
    return NextResponse.rewrite(rewriteUrl)
  }
  if (PUBLIC_SHARE_PREFIX_TOKEN_PATH.test(pathname)) {
    return NextResponse.next()
  }
  return NextResponse.redirect(MAIN_SITE_ORIGIN, 302)
}

export async function middleware(request: NextRequest) {
  const hostname = request.nextUrl.hostname.toLowerCase()
  if (
    request.headers.get("x-forwarded-proto") === "http" &&
    !isLocalHostname(hostname)
  ) {
    const httpsUrl = request.nextUrl.clone()
    httpsUrl.protocol = "https:"
    return NextResponse.redirect(httpsUrl, 301)
  }

  if (PUBLIC_SHARE_HOSTS.has(hostname)) {
    return handlePublicShareHost(request)
  }

  const { pathname } = request.nextUrl
  const signOutEntry = pathname === "/sign-in" && request.nextUrl.searchParams.get("logout") === "1"
  let forwardedHeaders: Headers | undefined
  if (signOutEntry || request.headers.has(SIGN_OUT_ENTRY_HEADER)) {
    forwardedHeaders = new Headers(request.headers)
    forwardedHeaders.delete(SIGN_OUT_ENTRY_HEADER)
    if (signOutEntry) {
      forwardedHeaders.set(SIGN_OUT_ENTRY_HEADER, "1")
      return NextResponse.next({ request: { headers: forwardedHeaders } })
    }
  }
  if (pathname === "/c/demo" || pathname === "/c/demo/") {
    const rewriteUrl = new URL("/demo", request.url)
    rewriteUrl.search = request.nextUrl.search
    return NextResponse.rewrite(
      rewriteUrl,
      forwardedHeaders ? { request: { headers: forwardedHeaders } } : undefined,
    )
  }
  if ((pathname === "/sign-in" || pathname === "/sign-up") &&
    (request.headers.has("Cookie") || request.headers.has("Authorization"))) {
    const [{ getCloudflareContext }, { getAuth }] = await Promise.all([
      import("@opennextjs/cloudflare"), import("@/lib/auth"),
    ])
    const { env } = await getCloudflareContext({ async: true })
    const auth = getAuth(env as Env)
    const result = await auth.api.getSession({
      headers: request.headers,
      returnHeaders: true,
    }) as { headers: Headers; response: unknown } | null

    if (result?.response) {
      const redirect = request.nextUrl.searchParams.get("redirect")
      const target = new URL(safeRedirectPath(redirect), request.url)
      const res = NextResponse.redirect(target)
      for (const cookie of result.headers.getSetCookie()) {
        res.headers.append("Set-Cookie", cookie)
      }
      return res
    }
  }

  return NextResponse.next(forwardedHeaders ? { request: { headers: forwardedHeaders } } : undefined)
}

export const config = {
  matcher: ["/sitemap.xml", "/robots.txt", "/((?!_next|favicon\\.ico|.*\\..*).*)"],
}
