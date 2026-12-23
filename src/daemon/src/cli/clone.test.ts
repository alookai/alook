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
  const prevConfig = process.env.ALOOK_PROXY_CONFIG;
  const prevAgentId = process.env.ALOOK_AGENT_ID;
  process.env.ALOOK_PROXY_URL = `http://127.0.0.1:${addr.port}`;
  process.env.ALOOK_PROXY_TOKEN_FILE = tokenFile;
  delete process.env.ALOOK_PROXY_CONFIG;
  process.env.ALOOK_AGENT_ID = "agent_test_main";

  cleanups.push(async () => {
    if (prevUrl === undefined) delete process.env.ALOOK_PROXY_URL;
    else process.env.ALOOK_PROXY_URL = prevUrl;
    if (prevToken === undefined) delete process.env.ALOOK_PROXY_TOKEN_FILE;
    else process.env.ALOOK_PROXY_TOKEN_FILE = prevToken;
    if (prevConfig === undefined) delete process.env.ALOOK_PROXY_CONFIG;
    else process.env.ALOOK_PROXY_CONFIG = prevConfig;
    if (prevAgentId === undefined) delete process.env.ALOOK_AGENT_ID;
    else process.env.ALOOK_AGENT_ID = prevAgentId;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

describe("alook clone CLI commands (black-box)", () => {
  it("lists clones via structured GET /.local/clones endpoint, creates with --purpose/--backend/--model, propagates error details, and deletes handles with optional leading @ and spaces", async () => {
    const requests: Array<{ method: string; url: string; auth?: string; body: string }> = [];
    await setupMockProxy((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        requests.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization, body });
        res.setHeader("content-type", "application/json");
        if (req.method === "GET" && req.url === LOCAL_CLONES_PATH) {
          res.end(
            JSON.stringify({
              clones: [
                {
                  handle: "Alex Rivera#6524#4829",
                  status: "working",
                  purpose: "Review PR",
                  backend: "codex-cli",
                  model: "gpt-5.4",
                  createdAt: "2026-12-19T00:00:00.000Z",
                },
              ],
            }),
          );
          return;
        }
        if (req.method === "POST" && req.url === LOCAL_CLONES_PATH) {
          const parsed = JSON.parse(body) as { purpose: string; backend?: string; model?: string };
          if (parsed.backend === "unhealthy-one") {
            res.statusCode = 409;
            res.end(JSON.stringify({
              error: 'backend "unhealthy-one" is currently unhealthy on this machine',
              code: "backend_unhealthy",
              hint: "Choose a healthy backend.",
              availableBackends: ["claude", "codex-cli"],
              lastError: "ENOENT",
              ignoredExtra: "should_not_leak",
            }));
            return;
          }
          if (parsed.backend === "empty-error-500") {
            res.statusCode = 500;
            res.end(JSON.stringify({}));
            return;
          }
          if (parsed.backend === "non-object-500") {
            res.statusCode = 500;
            res.end("null");
            return;
          }
          res.end(
            JSON.stringify({
              handle: "Alex Rivera#6524#4829",
              purpose: parsed.purpose,
              channel: "/.local/clones",
              status: "idle",
              backend: parsed.backend ?? "claude",
              model: parsed.model ?? null,
              createdAt: "2026-12-19T00:00:00.000Z",
            }),
          );
          return;
        }
        if (req.method === "DELETE" && req.url === `${LOCAL_CLONES_PATH}/${encodeURIComponent("Alex Rivera#6524#4829")}`) {
          res.end(JSON.stringify({ deleted: true, handle: "Alex Rivera#6524#4829" }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "not_found" }));
      });
    });

    const outputs: unknown[] = [];
    const program = new Command().exitOverride();
    registerCloneCommands(program, (val) => outputs.push(val));

    await program.parseAsync(["node", "alook", "clone", "create", "--purpose", "Review PR", "--backend", "codex-cli", "--model", "gpt-5.4"]);
    expect(outputs[0]).toEqual({
      success: {
        handle: "Alex Rivera#6524#4829",
        purpose: "Review PR",
        channel: "/.local/clones",
        status: "idle",
        backend: "codex-cli",
        model: "gpt-5.4",
        createdAt: "2026-12-19T00:00:00.000Z",
      },
    });

    await program.parseAsync(["node", "alook", "clone", "list"]);
    expect(outputs[1]).toEqual({
      success: {
        clones: [
          {
            handle: "Alex Rivera#6524#4829",
            status: "working",
            purpose: "Review PR",
            backend: "codex-cli",
            model: "gpt-5.4",
            createdAt: "2026-12-19T00:00:00.000Z",
          },
        ],
      },
    });

    // Propagates code, hint, and allowlisted availableBackends/lastError via platformDetails (omitting unknown keys)
    await expect(
      program.parseAsync(["node", "alook", "clone", "create", "--purpose", "Bad", "--backend", "unhealthy-one"]),
    ).rejects.toSatisfy((err: { code?: string; hint?: string; platformDetails?: Record<string, unknown> }) => (
      err.code === "backend_unhealthy"
      && err.hint === "Choose a healthy backend."
      && JSON.stringify(err.platformDetails) === JSON.stringify({ availableBackends: ["claude", "codex-cli"], lastError: "ENOENT" })
    ));
    await expect(
      program.parseAsync(["node", "alook", "clone", "create", "--purpose", "Err", "--backend", "empty-error-500"]),
    ).rejects.toThrow("clone post failed (500)");
    await expect(
      program.parseAsync(["node", "alook", "clone", "create", "--purpose", "NonObj", "--backend", "non-object-500"]),
    ).rejects.toThrow("clone post failed (500)");

    // Fail closed locally on explicit empty --backend "" or --model ""
    await expect(
      program.parseAsync(["node", "alook", "clone", "create", "--purpose", "Empty backend", "--backend", "   "]),
    ).rejects.toMatchObject({ code: "invalid_backend" });
    await expect(
      program.parseAsync(["node", "alook", "clone", "create", "--purpose", "Empty model", "--model", ""]),
    ).rejects.toMatchObject({ code: "invalid_model" });

    // Quoted handle with leading @ and space
    await program.parseAsync(["node", "alook", "clone", "delete", "@Alex Rivera#6524#4829"]);
    expect(outputs[2]).toEqual({
      success: { deleted: true, handle: "Alex Rivera#6524#4829" },
    });

    // Unquoted handle split across argv tokens with leading @
    await program.parseAsync(["node", "alook", "clone", "delete", "@Alex", "Rivera#6524#4829"]);
    expect(outputs[3]).toEqual({
      success: { deleted: true, handle: "Alex Rivera#6524#4829" },
    });

    expect(requests[0]).toMatchObject({
      method: "POST",
      url: LOCAL_CLONES_PATH,
      auth: "Bearer vch_test_main",
    });
    expect(JSON.parse(requests[0]!.body)).toEqual({ purpose: "Review PR", backend: "codex-cli", model: "gpt-5.4" });
    expect(requests[1]).toMatchObject({
      method: "GET",
      url: LOCAL_CLONES_PATH,
      auth: "Bearer vch_test_main",
    });
    expect(requests[5]).toMatchObject({
      method: "DELETE",
      url: `${LOCAL_CLONES_PATH}/${encodeURIComponent("Alex Rivera#6524#4829")}`,
    });
    expect(requests[6]).toMatchObject({
      method: "DELETE",
      url: `${LOCAL_CLONES_PATH}/${encodeURIComponent("Alex Rivera#6524#4829")}`,
    });
  });

  it("allows 16 KiB UTF-8 briefs in /.local/clones/#1 side threads while keeping cloud channels capped at 1 KiB", async () => {
    const sentPayloads: Array<{ channel: string; text: string }> = [];
    await setupMockProxy((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { channel: string; content: { text: string } };
        sentPayloads.push({ channel: parsed.channel, text: parsed.content.text });
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            state: "sent",
            message: { channel: parsed.channel, seq: "#2", content: { text: "" } },
          }),
        );
      });
    });

    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;
    cleanups.push(() => {
      process.stdout.write = origWrite;
    });

    const localBrief16k = "b".repeat(16 * 1024);
    const localStdin = Object.assign(Readable.from([localBrief16k]), { isTTY: false });
    const localProg = new Command().exitOverride();
    registerMessageSendCommand(localProg.command("message"), localProg, localStdin);
    await localProg.parseAsync(["node", "alook", "message", "send", "--target", "/.local/clones/#1", "--stdin"]);
    expect(sentPayloads).toEqual([{ channel: "/.local/clones/#1", text: localBrief16k }]);

    const cloudOver1k = "c".repeat(1025);
    const cloudStdin = Object.assign(Readable.from([cloudOver1k]), { isTTY: false });
    const cloudProg = new Command().exitOverride();
    registerMessageSendCommand(cloudProg.command("message"), cloudProg, cloudStdin);
    await expect(
      cloudProg.parseAsync(["node", "alook", "message", "send", "--target", "/demo#1234/general", "--stdin"]),
    ).rejects.toThrow("max 1024");
    expect(sentPayloads).toHaveLength(1);
  });

  it("rejects create without --purpose at CLI validation layer and documents no 1 KiB body cap in clone -h", async () => {
    let helpOut = "";
    const program = new Command()
      .exitOverride()
      .configureOutput({ writeOut: (str) => { helpOut += str; }, writeErr: () => {} });
    registerCloneCommands(program, () => {});
    await expect(program.parseAsync(["node", "alook", "clone", "-h"])).rejects.toThrow();
    expect(helpOut).toContain("no 1 KiB body cap");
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

  it("supports clone list --deleted, clone recover (quoted + spaced handles), and documents 72h soft-delete/recover in CLI -h", async () => {
    const requests: Array<{ method: string; url: string }> = [];
    const deletedClone = {
      handle: "Alex Rivera#6524#4829",
      purpose: "Review PR",
      createdAt: "2026-12-18T00:00:00.000Z",
      deletedAt: "2026-12-18T01:00:00.000Z",
      expiresAt: "2026-12-21T00:00:00.000Z",
    };
    const recoverUrl = `${LOCAL_CLONES_PATH}/${encodeURIComponent(deletedClone.handle)}/recover`;
    await setupMockProxy((req, res) => {
      req.resume();
      requests.push({ method: req.method ?? "", url: req.url ?? "" });
      res.setHeader("content-type", "application/json");
      if (req.method === "GET" && req.url === `${LOCAL_CLONES_PATH}/deleted`) {
        res.end(JSON.stringify({ clones: [deletedClone] }));
        return;
      }
      if (req.method === "POST" && req.url === recoverUrl) {
        res.end(JSON.stringify({ recovered: deletedClone.handle, handle: deletedClone.handle, purpose: "Review PR", channel: "/.local/clones", status: "idle", createdAt: deletedClone.createdAt }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not_found" }));
    });

    const outputs: unknown[] = [];
    const program = new Command().exitOverride();
    registerCloneCommands(program, (val) => outputs.push(val));
    await program.parseAsync(["node", "alook", "clone", "list", "--deleted"]);
    await program.parseAsync(["node", "alook", "clone", "recover", "@Alex Rivera#6524#4829"]);
    await program.parseAsync(["node", "alook", "clone", "recover", "@Alex", "Rivera#6524#4829"]);
    expect(outputs[0]).toEqual({ success: { clones: [deletedClone] } });
    expect(outputs[1]).toMatchObject({ success: { recovered: deletedClone.handle, status: "idle" } });
    expect(outputs[2]).toMatchObject({ success: { recovered: deletedClone.handle, status: "idle" } });
    expect(requests).toEqual([
      { method: "GET", url: `${LOCAL_CLONES_PATH}/deleted` },
      { method: "POST", url: recoverUrl },
      { method: "POST", url: recoverUrl },
    ]);

    for (const [args, expected] of [
      [["clone", "-h"], "72h"],
      [["clone", "-h"], "--backend"],
      [["clone", "-h"], "omit --backend and --model by default to inherit your own runtime/model"],
      [["clone", "-h"], "Only pass --backend <id> or --model <id> when your owner explicitly asks"],
      [["clone", "create", "-h"], "--model"],
      [["clone", "create", "-h"], "override agent backend ID ONLY when your owner explicitly asks (omit by default to inherit host bot's backend"],
      [["clone", "create", "-h"], "override full model ID ONLY when your owner explicitly asks (omit by default to inherit host bot's model, or use the selected backend's default when --backend is set)"],
      [["clone", "delete", "-h"], "soft-delete"],
      [["clone", "recover", "-h"], "prior session context"],
      [["clone", "list", "-h"], "--deleted"],
    ] as const) {
      let helpOut = "";
      const helpProg = new Command().exitOverride().configureOutput({ writeOut: (s) => { helpOut += s; }, writeErr: () => {} });
      registerCloneCommands(helpProg, () => {});
      await expect(helpProg.parseAsync(["node", "alook", ...args])).rejects.toThrow();
      expect(helpOut.replace(/\s+/g, " ")).toContain(expected);
    }
  });

  it("validates and forwards --machine <self|cm_<id>> across clone list|create|delete|recover", async () => {
    const requests: Array<{ method: string; url: string }> = [];
    const handle = "Elwira#8700#4829";
    await setupMockProxy((req, res) => {
      req.resume();
      requests.push({ method: req.method ?? "", url: req.url ?? "" });
      res.setHeader("content-type", "application/json");
      const body = req.method === "GET" ? { clones: [] }
        : req.method === "DELETE" ? { deleted: true, handle, softDeleted: true, expiresAt: "2026-12-23T00:00:00.000Z" }
        : req.url?.includes("/recover") ? { recovered: handle, handle, purpose: "p", channel: "/.local/cm_B", status: "idle", createdAt: "2026-12-20T00:00:00.000Z" }
        : { handle, purpose: "p", channel: "/.local/cm_B", status: "idle", createdAt: "2026-12-20T00:00:00.000Z" };
      res.end(JSON.stringify(body));
    });

    const program = new Command().exitOverride();
    registerCloneCommands(program, () => {});
    for (const argv of [
      ["clone", "list", "--machine", "cm_B"],
      ["clone", "list", "--deleted", "--machine", "cm_B"],
      ["clone", "create", "--purpose", "remote build", "--machine", "cm_B"],
      ["clone", "delete", handle, "--machine", "cm_B"],
      ["clone", "recover", handle, "--machine", "cm_B"],
      ["clone", "list", "--machine", "self"],
    ]) {
      await program.parseAsync(["node", "alook", ...argv]);
    }
    expect(requests).toEqual([
      { method: "GET", url: `${LOCAL_CLONES_PATH}?machine=cm_B` },
      { method: "GET", url: `${LOCAL_CLONES_PATH}/deleted?machine=cm_B` },
      { method: "POST", url: `${LOCAL_CLONES_PATH}?machine=cm_B` },
      { method: "DELETE", url: `${LOCAL_CLONES_PATH}/${encodeURIComponent(handle)}?machine=cm_B` },
      { method: "POST", url: `${LOCAL_CLONES_PATH}/${encodeURIComponent(handle)}/recover?machine=cm_B` },
      { method: "GET", url: `${LOCAL_CLONES_PATH}?machine=self` },
    ]);
    await expect(program.parseAsync(["node", "alook", "clone", "list", "--machine", "bad_id"])).rejects.toMatchObject({ code: "invalid_machine" });
  });

  it("formats HTTP 202 queued responses consistently across message send, clone delete, and clone recover", async () => {
    const handle = "Elwira#8700#4829";
    await setupMockProxy((req, res) => {
      req.resume();
      res.statusCode = 202;
      res.setHeader("content-type", "application/json");
      if (req.url === `${LOCAL_CLONES_PATH}/messages`) {
        res.end(JSON.stringify({
          state: "queued",
          queued: true,
          requestId: "req_msg_q1",
          channel: "/.local/cm_B",
          targetMachineId: "cm_B",
          hint: "Queued locally for E2EE delivery.",
        }));
        return;
      }
      res.end(JSON.stringify({
        state: "queued",
        queued: true,
        requestId: req.method === "DELETE" ? "req_del_q1" : "req_rec_q1",
        targetMachineId: "cm_B",
        hint: "Queued locally for E2EE delivery.",
      }));
    });

    const outputs: unknown[] = [];
    const program = new Command().exitOverride();
    registerCloneCommands(program, (v) => outputs.push(v));
    await program.parseAsync(["node", "alook", "clone", "delete", handle, "--machine", "cm_B"]);
    await program.parseAsync(["node", "alook", "clone", "recover", handle, "--machine", "cm_B"]);

    const msgLogs: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      msgLogs.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      const msgProg = new Command().exitOverride();
      const msgCmd = msgProg.command("message").exitOverride();
      const stdin = Readable.from(["queued task for cm_B"]) as Readable & { isTTY?: boolean };
      stdin.isTTY = false;
      registerMessageSendCommand(msgCmd, msgProg, stdin);
      await msgProg.parseAsync(["node", "alook", "message", "send", "--target", "/.local/cm_B", "--stdin"]);
    } finally {
      process.stdout.write = origWrite;
    }

    expect(outputs[0]).toEqual({
      success: {
        queued: true,
        action: "delete",
        handle,
        requestId: "req_del_q1",
        targetMachineId: "cm_B",
        hint: "Queued locally for E2EE delivery.",
      },
    });
    expect(outputs[1]).toEqual({
      success: {
        queued: true,
        action: "recover",
        handle,
        requestId: "req_rec_q1",
        targetMachineId: "cm_B",
        hint: "Queued locally for E2EE delivery.",
      },
    });
    expect(JSON.parse(msgLogs[0]!)).toEqual({
      success: {
        queued: true,
        requestId: "req_msg_q1",
        target: "/.local/cm_B",
        targetMachineId: "cm_B",
        hint: "Queued locally for E2EE delivery.",
      },
    });
  });
});
