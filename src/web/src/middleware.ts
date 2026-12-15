import { NextRequest, NextResponse } from "next/server"

function isLocalHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname.startsWith("127.")
}

export function middleware(request: NextRequest) {
  const hostname = request.nextUrl.hostname.toLowerCase()
  if (
    request.headers.get("x-forwarded-proto") === "http" &&
    !isLocalHostname(hostname)
  ) {
    const httpsUrl = request.nextUrl.clone()
    httpsUrl.protocol = "https:"
    return NextResponse.redirect(httpsUrl, 301)
  }

  if (request.nextUrl.pathname === "/c/demo") {
    const rewriteUrl = request.nextUrl.clone()
    rewriteUrl.pathname = "/demo"
    return NextResponse.rewrite(rewriteUrl)
  }

  return NextResponse.next()
}

export const config = {
  matcher: ["/sitemap.xml", "/robots.txt", "/((?!_next|favicon\\.ico|.*\\..*).*)"],
}
