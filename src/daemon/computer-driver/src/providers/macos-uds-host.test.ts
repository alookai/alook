import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

const servers: Server[] = [];
const launchMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({
  execFile: (file: string, args: string[], opts: unknown, cb?: (err: Error | null, res?: { stdout: string; stderr: string }) => void) => {
    const done = typeof opts === "function" ? (opts as (err: Error | null, res?: { stdout: string; stderr: string }) => void) : cb;
    Promise.resolve(launchMock(file, args)).then(() => done?.(null, { stdout: "", stderr: "" }), (err) => done?.(err as Error));
  },
}));

import { MacosUdsProcessHost } from "./macos-uds-host.js";

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
  launchMock.mockReset();
});

describe("MacosUdsProcessHost lifecycle", () => {
  it("starts disconnected and rejects calls after dispose", async () => {
    const host = new MacosUdsProcessHost({ bundlePath: "/Fake.app" });
    expect(host.isRunning).toBe(false);
    expect(host.pid).toBeUndefined();
    await host.dispose();
    await expect(host.call({ op: "echo" })).rejects.toMatchObject({ code: "helper_unavailable" });
  });
});

if (process.platform !== "win32") {
  describe("MacosUdsProcessHost over mock UDS", () => {
    it("authenticates, serves NDJSON, handles timeout/bad-JSON/drop, and shuts down on idle", async () => {
      let shutdowns = 0;
      launchMock.mockImplementation((_file: string, args: string[]) => new Promise<void>((resolve) => {
        const socketPath = args[args.indexOf("--socket") + 1]!;
        const token = readFileSync(args[args.indexOf("--token-file") + 1]!, "utf8").trim();
        const srv = createServer((conn) => {
          let buf = "";
          conn.on("data", (chunk) => {
            buf += chunk.toString("utf8");
            for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
              const req = JSON.parse(buf.slice(0, nl)) as { auth?: string; op?: string; v?: number };
              buf = buf.slice(nl + 1);
              if (req.auth) conn.write(`${JSON.stringify({ ok: req.auth === token })}\n`);
              else if (req.op === "echo") conn.write(`${JSON.stringify({ ok: true, v: req.v })}\n`);
              else if (req.op === "badjson") conn.write("not-json\n");
              else if (req.op === "drop") conn.destroy();
              else if (req.op === "shutdown") { shutdowns += 1; conn.end(); }
            }
          });
        });
        servers.push(srv);
        srv.listen(socketPath, resolve);
      }));
      const host = new MacosUdsProcessHost({ bundlePath: "/Fake.app", requestTimeoutMs: 80, idleTimeoutMs: 90 });
      try {
        await expect(host.call({ op: "echo", v: 1 })).resolves.toEqual({ ok: true, v: 1 });
        await expect(host.call({ op: "hang" }, { replayable: false })).rejects.toMatchObject({ code: "action_timeout", details: { committed: "unproven" } });
        await expect(host.call({ op: "badjson" }, { replayable: false })).rejects.toMatchObject({
          code: "helper_unavailable",
          details: { committed: "unproven" },
        });
        await expect(host.call({ op: "drop" }, { replayable: false })).rejects.toMatchObject({
          code: "helper_unavailable",
          details: { committed: "unproven" },
        });
        await expect(host.call({ op: "echo", v: 2 })).resolves.toEqual({ ok: true, v: 2 });
        expect(host.isRunning).toBe(true);
        await new Promise((r) => setTimeout(r, 220));
        expect(host.isRunning).toBe(false);
        expect(shutdowns).toBeGreaterThanOrEqual(1);
      } finally {
        await host.dispose();
      }
    });
  });
}
