export function GET() {
  const body = [
    "User-agent: *",
    "Allow: /",
    "Disallow: /w/",
    "Disallow: /studio/new",
    "Disallow: /invite/",
    "Disallow: /workspaces",
    "Disallow: /api/",
    "",
    "Sitemap: https://teams.ameyacloud.workers.dev/sitemap.xml",
    "",
    "# Agent discovery map (https://llmstxt.org/)",
    "# https://teams.ameyacloud.workers.dev/llms.txt",
    "",
  ].join("\n");

  return new Response(body, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    },
  });
}
