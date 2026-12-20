import { afterEach, describe, expect, it } from "vitest";
import { once } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { resolveProxyEnv, tryResolveProxyEnv } from "./proxy-env.js";
import { proxyServerApiFromEnv } from "./proxy-server-api.js";

const tmpDirs: string[] = [];
function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-env-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("proxy-env resolution", () => {
  it("prefers direct PROXY_URL + PROXY_TOKEN_FILE over PROXY_CONFIG", () => {
    const dir = mkTmp();
    const directToken = path.join(dir, "direct.token");
    const configToken = path.join(dir, "config.token");
    const configPath = path.join(dir, "proxy-config.json");
    fs.writeFileSync(directToken, "vch_direct\n", { mode: 0o600 });
    fs.writeFileSync(configToken, "vch_config\n", { mode: 0o600 });
    fs.writeFileSync(configPath, JSON.stringify({ proxyUrl: "http://127.0.0.1:2/", tokenFile: configToken }), { mode: 0o600 });

    const env = {
      ALOOK_PROXY_URL: "http://127.0.0.1:1///",
      ALOOK_PROXY_TOKEN_FILE: directToken,
      ALOOK_PROXY_CONFIG: configPath,
    };
    expect(tryResolveProxyEnv("ALOOK", env)).toEqual({
      ok: true,
      credentials: {
        proxyUrl: "http://127.0.0.1:1///",
        baseUrl: "http://127.0.0.1:1",
        tokenFile: directToken,
        voucher: "vch_direct",
      },
    });
    expect(resolveProxyEnv("ALOOK", env)?.voucher).toBe("vch_direct");
  });

  it("reads proxy credentials from <PREFIX>_PROXY_CONFIG and authenticates via proxyServerApiFromEnv", async () => {
    const dir = mkTmp();
    const tokenFile = path.join(dir, "voucher.token");
    const configPath = path.join(dir, "proxy-config.json");
    fs.writeFileSync(tokenFile, "  vch_from_config  \n", { mode: 0o600 });

    const server = http.createServer((req, res) => {
      if (req.url === "/api/community/servers" && req.headers.authorization === "Bearer vch_from_config") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ servers: [{ name: "Demo", discriminator: "1234" }] }));
        return;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("missing port");
      fs.writeFileSync(configPath, JSON.stringify({ proxyUrl: `http://127.0.0.1:${addr.port}/`, tokenFile }), { mode: 0o600 });

      const env = { HOUSE_PROXY_CONFIG: configPath };
      expect(tryResolveProxyEnv("HOUSE", env)).toEqual({
        ok: true,
        credentials: {
          proxyUrl: `http://127.0.0.1:${addr.port}/`,
          baseUrl: `http://127.0.0.1:${addr.port}`,
          tokenFile,
          voucher: "vch_from_config",
        },
      });
      const api = proxyServerApiFromEnv("HOUSE", env);
      expect(api).not.toBeNull();
      await expect(api!.listServers({ agentId: "ignored" })).resolves.toEqual({
        servers: [{ handle: "Demo#1234" }],
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each([
    { label: "empty env", setup: () => ({}), reason: "missing_env" as const },
    { label: "only proxy url", setup: () => ({ ALOOK_PROXY_URL: "http://127.0.0.1:9" }), reason: "missing_env" as const },
    { label: "missing config file", setup: (dir: string) => ({ ALOOK_PROXY_CONFIG: path.join(dir, "nope.json") }), reason: "unreadable_config" as const },
    { label: "config path is a directory", setup: (dir: string) => ({ ALOOK_PROXY_CONFIG: dir }), reason: "unreadable_config" as const },
    {
      label: "malformed JSON",
      setup: (dir: string) => {
        const p = path.join(dir, "bad.json");
        fs.writeFileSync(p, "{not-json");
        return { ALOOK_PROXY_CONFIG: p };
      },
      reason: "unreadable_config" as const,
    },
    {
      label: "JSON array payload",
      setup: (dir: string) => {
        const p = path.join(dir, "arr.json");
        fs.writeFileSync(p, "[]");
        return { ALOOK_PROXY_CONFIG: p };
      },
      reason: "unreadable_config" as const,
    },
    {
      label: "blank proxyUrl or tokenFile",
      setup: (dir: string) => {
        const p = path.join(dir, "blank.json");
        fs.writeFileSync(p, JSON.stringify({ proxyUrl: "   ", tokenFile: "/tmp/vch" }));
        return { ALOOK_PROXY_CONFIG: p };
      },
      reason: "unreadable_config" as const,
    },
    {
      label: "oversized config file (> 65536 bytes)",
      setup: (dir: string) => {
        const p = path.join(dir, "huge.json");
        fs.writeFileSync(p, JSON.stringify({ proxyUrl: "http://127.0.0.1:9", tokenFile: "/tmp/vch", pad: "x".repeat(66_000) }));
        return { ALOOK_PROXY_CONFIG: p };
      },
      reason: "unreadable_config" as const,
    },
    {
      label: "missing voucher file",
      setup: (dir: string) => {
        const p = path.join(dir, "cfg.json");
        fs.writeFileSync(p, JSON.stringify({ proxyUrl: "http://127.0.0.1:9", tokenFile: path.join(dir, "missing.tok") }));
        return { ALOOK_PROXY_CONFIG: p };
      },
      reason: "unreadable_voucher" as const,
    },
    {
      label: "whitespace-only voucher",
      setup: (dir: string) => {
        const tok = path.join(dir, "empty.tok");
        const p = path.join(dir, "cfg.json");
        fs.writeFileSync(tok, "   \n");
        fs.writeFileSync(p, JSON.stringify({ proxyUrl: "http://127.0.0.1:9", tokenFile: tok }));
        return { ALOOK_PROXY_CONFIG: p };
      },
      reason: "empty_voucher" as const,
    },
  ])("fails closed ($reason) for $label", ({ setup, reason }) => {
    const env = setup(mkTmp());
    expect(tryResolveProxyEnv("ALOOK", env)).toEqual({ ok: false, reason });
    expect(resolveProxyEnv("ALOOK", env)).toBeNull();
    expect(proxyServerApiFromEnv("ALOOK", env)).toBeNull();
  });

  it.skipIf(process.platform === "win32")("rejects symlinked ALOOK_PROXY_CONFIG fail-closed", () => {
    const dir = mkTmp();
    const tokenFile = path.join(dir, "voucher.token");
    const realConfig = path.join(dir, "real.json");
    const linkConfig = path.join(dir, "link.json");
    fs.writeFileSync(tokenFile, "vch_secret", { mode: 0o600 });
    fs.writeFileSync(realConfig, JSON.stringify({ proxyUrl: "http://127.0.0.1:9", tokenFile }), { mode: 0o600 });
    fs.symlinkSync(realConfig, linkConfig);

    expect(tryResolveProxyEnv("ALOOK", { ALOOK_PROXY_CONFIG: linkConfig })).toEqual({
      ok: false,
      reason: "unreadable_config",
    });
    expect(resolveProxyEnv("ALOOK", { ALOOK_PROXY_CONFIG: linkConfig })).toBeNull();
  });
});
