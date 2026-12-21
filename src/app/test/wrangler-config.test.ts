import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, expect, vi } from "vitest";
import { removeServiceBinding } from "../src/lib/wrangler-config";

const roots: string[] = [];
const ports = { web: 3000, api: 8791, emailWorker: 8788, wsDo: 8789, queueWorker: 8790 };
afterEach(() => {
  delete process.env.ALOOK_SELF_HOSTED_DEBUG;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.doUnmock("../src/lib/constants.js");
  vi.resetModules();
});
async function patch(content: string) {
  const root = mkdtempSync(join(tmpdir(), "alook-app-wrangler-"));
  roots.push(root);
  for (const service of ["web", "api", "email-worker", "ws-do", "queue-worker"]) {
    mkdirSync(join(root, service), { recursive: true });
    writeFileSync(join(root, service, "wrangler.toml"), content);
  }
  vi.resetModules();
  vi.doMock("../src/lib/constants.js", () => ({ SELF_HOSTED_DIR: root }));
  const { patchWranglerConfigs } = await import("../src/lib/wrangler-config.js");
  patchWranglerConfigs(ports);
  return Object.fromEntries(["web", "api", "email-worker", "ws-do", "queue-worker"].map(service => [service, readFileSync(join(root, service, "wrangler.toml"), "utf8")]));
}

describe("real self-hosted config file patching", () => {
  it("disables Blog discovery on web and strips ALOOK_PAGE_HOST + alook.page origins on api", async () => {
    const result = await patch('name = "service"\n[[services]]\nbinding = "WS_DO_WORKER"\nservice = "alook-ws-do"\n\n[[services]]\nbinding = "BLOG_WORKER"\nservice = "alook-blog"\n\n[[services]]\nbinding = "ALOOK_PAGE_HOST"\nservice = "alook-page-host"\n\n[vars]\nBLOG_DISCOVERY_REQUIRED = "true"\nALOOK_PUBLIC_SHARE_ORIGIN = "https://alook.page"\nALOOK_HTML_PREVIEW_ORIGIN = "https://preview.alook.page"\n');
    expect(result.web).toContain('BLOG_DISCOVERY_REQUIRED = "false"');
    expect(result.web).toContain('ALOOK_SELF_HOSTED = "1"');
    expect(result.web).not.toContain('binding = "BLOG_WORKER"');
    expect(result.web).toContain('binding = "WS_DO_WORKER"');
    expect(result.web).toContain('service = "alook-ws-do"');
    expect(result.api).not.toContain('binding = "ALOOK_PAGE_HOST"');
    expect(result.api).toContain('ALOOK_PUBLIC_SHARE_ORIGIN = ""');
    expect(result.api).toContain('ALOOK_HTML_PREVIEW_ORIGIN = ""');
  });
  it.each([
    ['existing variable', '[vars]\nDEV_WS_DO_URL = "http://localhost:9999"'],
    ['existing vars section', 'name = "web"\n[vars]\nFOO = "bar"'],
    ['missing vars', 'name = "web"\n[dev]\nport = 9999'],
    ['empty config', ''],
  ])("writes real service URLs for %s", async (_name, content) => {
    const result = await patch(content);
    expect(result.web).toContain('DEV_WS_DO_URL = "http://localhost:8789"');
    expect(result.web).toContain('DEV_EMAIL_WORKER_URL = "http://localhost:8788"');
    expect(result.web).toContain('DEV_QUEUE_WORKER_URL = "http://localhost:8790"');
    expect(result.web).not.toContain('http://localhost:9999');
    expect(result.web).toContain('NODE_ENV = "development"');
    if (content.includes('FOO')) expect(result.web).toContain('FOO = "bar"');
  });
  it.each([
    ['inspector first', '[dev]\ninspector_port = 7\nport = 9999\n'],
    ['port first', '[dev]\nport = 9999\ninspector_port = 7\n'],
    ['inspector only', '[dev]\ninspector_port = 7\n'],
    ['port only', '[dev]\nport = 9999\n'],
    ['missing dev', 'name = "service"\n'],
    ['duplicate keys', '[dev]\nport = 1\ninspector_port = 2\nport = 9999\ninspector_port = 7\n[vars]\nFOO = "bar"\n'],
  ])("patches the actual four files with %s and writes ALOOK_SELF_HOSTED=1 to api", async (_name, content) => {
    const result = await patch(content);
    expect(result.web).toContain('ALOOK_SELF_HOSTED = "1"');
    expect(result.api).toContain('ALOOK_SELF_HOSTED = "1"');
    expect(result["ws-do"]).not.toContain('ALOOK_SELF_HOSTED');
    expect(result["queue-worker"]).not.toContain('ALOOK_SELF_HOSTED');
    expect(result["queue-worker"]).toContain('DEV_WS_DO_URL = "http://localhost:8789"');
    const tokenMatch = result.api.match(/ALOOK_INTERNAL_TOKEN = "([a-f0-9]{64})"/);
    expect(tokenMatch?.[1]).toBeTruthy();
    for (const service of ["ws-do", "queue-worker", "email-worker"] as const) {
      expect(result[service]).toContain(`ALOOK_INTERNAL_TOKEN = "${tokenMatch![1]}"`);
    }
    if (process.platform !== "win32") {
      const root = roots.at(-1)!;
      for (const service of ["api", "ws-do", "queue-worker", "email-worker"] as const) {
        expect(statSync(join(root, service, "wrangler.toml")).mode & 0o777).toBe(0o600);
      }
    }
    expect(result["queue-worker"]).toContain('NODE_ENV = "development"');
    for (const [directory, port, inspector] of [['web', 3000, 19229], ['email-worker', 8788, 19231], ['ws-do', 8789, 19230], ['queue-worker', 8790, 19232]] as const) {
      expect(result[directory].match(/^port\s*=.*$/gm)).toEqual([`port = ${port}`]);
      expect(result[directory].match(/^inspector_port\s*=.*$/gm)).toEqual([`inspector_port = ${inspector}`]);
      if (content.includes('FOO')) expect(result[directory]).toContain('FOO = "bar"');
    }
  });
  describe("removeServiceBinding", () => {
    it("removes only the Blog service binding for self-hosting", () => {
      const content = `name = "web"
[[services]]
binding = "WS_DO_WORKER"
service = "alook-ws-do"

[[services]]
binding = "BLOG_WORKER"
service = "alook-blog"

[vars]
BLOG_DISCOVERY_REQUIRED = "true"
`;

      const result = removeServiceBinding(content, "BLOG_WORKER");

      expect(result).not.toContain('binding = "BLOG_WORKER"');
      expect(result).not.toContain('service = "alook-blog"');
      expect(result).toContain('binding = "WS_DO_WORKER"');
      expect(result).toContain("[vars]");
    });
  });


});
