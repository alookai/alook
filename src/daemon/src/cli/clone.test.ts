import * as http from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { LOCAL_CLONES_PATH } from "../credentials/local-paths.js";
import { registerCloneCommands } from "./clone.js";
import { registerMessageSendCommand } from "./cli-message-send.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function setupMockProxy(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("listen failed");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-clone-cli-"));
  const tokenFile = path.join(dir, "voucher.token");
  fs.writeFileSync(tokenFile, "vch_test_main", { mode: 0o600 });

  const prevUrl = process.env.ALOOK_PROXY_URL;
  const prevToken = process.env.ALOOK_PROXY_TOKEN_FILE;
  const prevAgentId = process.env.ALOOK_AGENT_ID;
  process.env.ALOOK_PROXY_URL = `http://127.0.0.1:${addr.port}`;
  process.env.ALOOK_PROXY_TOKEN_FILE = tokenFile;
  process.env.ALOOK_AGENT_ID = "agent_test_main";

  cleanups.push(async () => {
    if (prevUrl === undefined) delete process.env.ALOOK_PROXY_URL;
    else process.env.ALOOK_PROXY_URL = prevUrl;
    if (prevToken === undefined) delete process.env.ALOOK_PROXY_TOKEN_FILE;
    else process.env.ALOOK_PROXY_TOKEN_FILE = prevToken;
    if (prevAgentId === undefined) delete process.env.ALOOK_AGENT_ID;
    else process.env.ALOOK_AGENT_ID = prevAgentId;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

describe("alook clone CLI commands (black-box)", () => {
  it("creates a clone with required --purpose and deletes by name#NNNN#XXXX handle", async () => {
    const requests: Array<{ method: string; url: string; auth?: string; body: string }> = [];
    await setupMockProxy((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        requests.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization, body });
        res.setHeader("content-type", "application/json");
        if (req.method === "POST" && req.url === LOCAL_CLONES_PATH) {
          const parsed = JSON.parse(body) as { purpose: string };
          res.end(
            JSON.stringify({
              handle: "@Elwira#8700#4829",
              purpose: parsed.purpose,
              channel: "/.local/clones",
            }),
          );
          return;
        }
        if (req.method === "DELETE" && req.url === `${LOCAL_CLONES_PATH}/${encodeURIComponent("@Elwira#8700#4829")}`) {
          res.end(JSON.stringify({ deleted: true, handle: "@Elwira#8700#4829" }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "not_found" }));
      });
    });

    const outputs: unknown[] = [];
    const program = new Command().exitOverride();
    registerCloneCommands(program, (val) => outputs.push(val));

    await program.parseAsync(["node", "alook", "clone", "create", "--purpose", "Review PR #1940"]);
    expect(outputs[0]).toEqual({
      success: {
        handle: "@Elwira#8700#4829",
        purpose: "Review PR #1940",
        channel: "/.local/clones",
      },
    });

    await program.parseAsync(["node", "alook", "clone", "delete", "@Elwira#8700#4829"]);
    expect(outputs[1]).toEqual({
      success: { deleted: true, handle: "@Elwira#8700#4829" },
    });

    expect(requests[0]).toMatchObject({
      method: "POST",
      url: LOCAL_CLONES_PATH,
      auth: "Bearer vch_test_main",
    });
    expect(JSON.parse(requests[0]!.body)).toEqual({ purpose: "Review PR #1940" });
    expect(requests[1]).toMatchObject({
      method: "DELETE",
      url: `${LOCAL_CLONES_PATH}/${encodeURIComponent("@Elwira#8700#4829")}`,
    });
  });

  it("rejects create without --purpose at CLI validation layer", async () => {
    const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
    registerCloneCommands(program, () => {});
    await expect(program.parseAsync(["node", "alook", "clone", "create"])).rejects.toThrow();
  });

  it("allows >64 KiB UTF-8 --stdin bodies when sending to /.local/clones (regression for 64 KiB stdin read cap)", async () => {
    let receivedBody = "";
    await setupMockProxy((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        receivedBody = Buffer.concat(chunks).toString("utf8");
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            state: "sent",
            message: {
              channel: "/.local/clones",
              seq: "#1",
              content: { text: "" },
            },
          }),
        );
      });
    });

    const largeText = `big-local-report:${"z".repeat(80_000)}`;
    const stdin = Object.assign(Readable.from([largeText]), { isTTY: false });
    const stdoutSpy = { chunks: [] as string[] };
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutSpy.chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;
    cleanups.push(() => {
      process.stdout.write = origWrite;
    });

    const program = new Command().exitOverride();
    const message = program.command("message");
    registerMessageSendCommand(message, program, stdin);

    await program.parseAsync(["node", "alook", "message", "send", "--target", "/.local/clones", "--stdin"]);
    const parsed = JSON.parse(receivedBody) as { channel: string; content: { text: string } };
    expect(parsed.channel).toBe("/.local/clones");
    expect(parsed.content.text).toBe(largeText);
  });
});
