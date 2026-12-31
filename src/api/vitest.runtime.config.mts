import path from "node:path"
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin"
import { defineProject } from "vitest/config"
import { BUSINESS_SCHEMA_VERSION } from "../shared/src/business-schema-version.ts"

const migrations = await readD1Migrations(path.resolve(import.meta.dirname, "../web/migrations"))

function okStub(): Response {
  return Response.json({ ok: true })
}

const wsDoWorkerScript = `
export default {
  fetch(request) {
    const url = new URL(request.url);
    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();
      server.send(JSON.stringify({
        forwarded: true,
        pathname: url.pathname,
        search: url.search,
        hasInternal: request.headers.has("X-Alook-Internal"),
      }));
      server.close(1000, "done");
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === "/internal/ready" && (request.method === "GET" || request.method === "HEAD")) {
      const headers = {
        "Cache-Control": "no-store",
        "Content-Type": "application/json; charset=utf-8",
      };
      if (request.method === "HEAD") {
        return new Response(null, { status: 200, headers });
      }
      return Response.json(
        {
          ok: true,
          service: "alook-ws-do",
          schemaVersion: ${BUSINESS_SCHEMA_VERSION},
          versionId: "ws-do-runtime-v1",
          versionTimestamp: null,
        },
        { status: 200, headers: { "Cache-Control": "no-store" } },
      );
    }
    if (url.pathname === "/presence/users") {
      return Response.json({ online: [], offline: [] });
    }
    if (url.pathname === "/presence/server") {
      return Response.json({ onlineUserIds: [] });
    }
    if (url.pathname === "/rate-limit/check") {
      return Response.json({ allowed: true, retryAfterSec: 0 });
    }
    if (url.pathname === "/broadcast/community/message-delivery") {
      return Response.json({ failedUserIds: [] });
    }
    if (url.pathname === "/rate-limit/automation") {
      return Response.json({ allowed: true });
    }
    if (url.pathname.endsWith("/forward-diagnostics-collect")) {
      return Response.json({ attempted: 1 });
    }
    return Response.json({ ok: true, sent: 1, unsupported: 0 });
  },
};
`

export default defineProject({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: migrations,
          BETTER_AUTH_SECRET: "api-runtime-test-secret",
          MEDIA_SIGNING_SECRET: "api-runtime-media-signing-secret-32b",
          ALOOK_INTERNAL_TOKEN: "api-runtime-internal-token-32bytes",
          ALOOK_PAGE_ORIGIN: "https://alook.page",
          ALOOK_PAGE_SERVICE_KEY: "runtime-page-service-key-32bytes-ok",
          ENCRYPTION_KEY: "api-runtime-encryption-key",
        },
        compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public", "enable_request_signal"],
        serviceBindings: {
          EMAIL_WORKER: okStub,
          ALOOK_PAGE_HOST: (request: Request) => {
            const url = new URL(request.url)
            if (url.pathname.startsWith("/alook/direct-open/")) {
              return Response.json({
                directUrl: "https://alook.page/direct/runtime-open",
                contentOrigin: "https://alook.page",
              })
            }
            return okStub()
          },
          QUEUE_WORKER: okStub,
        },
        workers: [
          {
            name: "alook-ws-do",
            modules: true,
            script: wsDoWorkerScript,
            compatibilityDate: "2026-09-07",
          },
        ],
      },
    }),
  ],
  test: {
    name: "api-runtime",
    // Match web runtime timeout: first workerd request under Istanbul coverage can exceed Vitest's 5s default.
    testTimeout: 30_000,
    // workerd rejects oversized WebSocket RPC frames when @cloudflare/vitest-plugin inlines fsModuleCache warm modules.
    fsModuleCache: false,
    include: ["test-runtime/**/*.runtime.test.ts"],
    setupFiles: [
      path.resolve(import.meta.dirname, "../ws-do/test-runtime/apply-migrations.ts"),
      path.resolve(import.meta.dirname, "test-runtime/setup-secrets.ts"),
    ],
    fileParallelism: false,
    isolate: false,
    maxWorkers: 1,
    sequence: { groupOrder: 14 },
  },
})
