import * as fs from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { describe, expect, it, vi } from "vitest"
import { Command } from "commander"
import {
  BotCreationSubmitSchema,
  CommunityBotCreateRequestSchema,
  ServerSetupSubmitSchema,
  parseDecisionCardCliInput,
} from "@alook/shared"
import { registerPlatformCommands } from "./platform"
import { registerUseCommands } from "./use"
import { createProxyServerApi } from "./proxy-server-api"

async function run(
  args: string[],
  fetchImpl = vi.fn(async (_input?: string | URL | Request, _init?: RequestInit) => Response.json({ machines: [] })),
  text?: string,
) {
  const output = vi.fn()
  const program = new Command("alook").exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} })
  registerPlatformCommands(program, () => createProxyServerApi({ proxyUrl: "http://proxy", voucher: "vch_private", fetchImpl }), output, async () => text)
  await program.parseAsync(args, { from: "user" })
  return { output, fetchImpl }
}
const bot = { name: "Reviewer", machineId: "m1", backendId: "codex", model: "full/model-id", reasoningEffort: "high", description: "Check sources", reason: "Independent review" }

describe("platform command registration through the real proxy API client", () => {
  it("uses exactly two action-flag entrypoints and no-argument help has no network effects", async () => {
    const fetchImpl = vi.fn()
    const result = await run(["platform", "machine"], fetchImpl)
    expect(result.output.mock.calls[0][0].success.usage).toContain("--models")
    expect(fetchImpl).not.toHaveBeenCalled()
    await expect(run(["platform", "bot", "--list", "--create", JSON.stringify(bot)], fetchImpl)).rejects.toMatchObject({ code: "INVALID_ACTION" })
    await expect(run(["platform", "machine", "--backends", "--models", "--id", "m1"], fetchImpl)).rejects.toMatchObject({ code: "INVALID_ACTION" })
    await expect(run(["platform", "bot", "--request-status", "request"], fetchImpl)).rejects.toThrow("unknown option")
    expect(fetchImpl).not.toHaveBeenCalled()
  })
  it("normalizes one or multiple --create flags to one request and preserves independent configurations", async () => {
    for (const items of [[bot], [bot, { ...bot, name: "Researcher", model: "other/model", reasoningEffort: "low" }]]) {
      const fetchImpl = vi.fn(async () => Response.json({ status: "pending", count: items.length, requestId: "request" }))
      const result = await run(["platform", "bot", ...items.flatMap((item) => ["--create", JSON.stringify(item)])], fetchImpl)
      expect(fetchImpl).toHaveBeenCalledOnce()
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
      expect(url).toBe("http://proxy/api/community/bots/creation-requests")
      expect(JSON.parse(init.body as string)).toMatchObject({ requestId: expect.any(String), bots: items })
      expect(init.headers).toEqual(expect.objectContaining({ authorization: "Bearer vch_private" }))
      expect(result.output).toHaveBeenCalledWith({ success: { status: "pending", count: items.length, requestId: "request" } })
    }
  })
  it("rejects invalid JSON, blank reason, owner injection and an oversized batch before transport", async () => {
    const fetchImpl = vi.fn()
    await expect(run(["platform", "bot", "--create", "{"], fetchImpl)).rejects.toMatchObject({ code: "INVALID_PROPOSAL", platformDetails: { itemIndex: 1 } })
    await expect(run(["platform", "bot", "--create", JSON.stringify(bot), "--create", JSON.stringify({ ...bot, reason: " " })], fetchImpl)).rejects.toMatchObject({ code: "REASON_REQUIRED", platformDetails: { itemIndex: 2, field: "reason" } })
    await expect(run(["platform", "bot", "--create", JSON.stringify({ ...bot, reason: "x".repeat(1001) })], fetchImpl)).rejects.toMatchObject({ code: "INVALID_PROPOSAL", platformDetails: { itemIndex: 1, field: "reason" } })
    await expect(run(["platform", "bot", "--create", JSON.stringify({ ...bot, ownerId: "stranger" })], fetchImpl)).rejects.toMatchObject({ code: "INVALID_PROPOSAL" })
    await expect(run(["platform", "bot", ...Array.from({ length: 21 }, () => ["--create", JSON.stringify(bot)]).flat()], fetchImpl)).rejects.toMatchObject({ code: "INVALID_PROPOSAL" })
    expect(fetchImpl).not.toHaveBeenCalled()
  })
  it("reads target models with the full model ID and never sends a self-asserted identity", async () => {
    const result = await run(["platform", "machine", "--models", "--id", "machine/one", "--backend", "codex", "--model", "provider/model"])
    expect(result.fetchImpl.mock.calls[0][0]).toBe("http://proxy/api/community/machines/machine%2Fone/discover-models?wait=1&model=provider%2Fmodel")
    const init = (result.fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1]
    expect(init.method).toBe("POST")
    expect(JSON.parse(init.body as string)).toEqual({ requestId: expect.any(String), runtimeId: "codex" })
  })
  it("defaults omitted --id on platform machine --backends/--models to self sentinel and rejects explicit empty --id", async () => {
    const backendsRes = await run(["platform", "machine", "--backends"])
    expect(backendsRes.fetchImpl.mock.calls[0][0]).toBe("http://proxy/api/community/machines/self")
    const modelsRes = await run(["platform", "machine", "--models", "--backend", "codex-cli"])
    expect(modelsRes.fetchImpl.mock.calls[0][0]).toBe("http://proxy/api/community/machines/self/discover-models?wait=1")
    const fetchImpl = vi.fn()
    await expect(run(["platform", "machine", "--backends", "--id", "   "], fetchImpl)).rejects.toMatchObject({ code: "MACHINE_REQUIRED" })
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})


describe("platform feedback transport", () => {
  it("posts the literal body with no caller-supplied owner or bot", async () => {
    const text = "  中文 😀\n\\n\n";
    const result = await run(["platform", "feedback", "--stdin"], undefined, text);
    const [url, init] = result.fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://proxy/api/community/platform/feedback");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ text });
  });
  it("accepts exact Unicode limit and rejects overflow, whitespace and absent stdin before transport", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ id: "feedback" }));
    await run(["platform", "feedback", "--stdin"], fetchImpl, "😀".repeat(2560));
    expect(fetchImpl).toHaveBeenCalledOnce();
    fetchImpl.mockClear();
    await expect(run(["platform", "feedback", "--stdin"], fetchImpl, "😀".repeat(2560) + "a")).rejects.toMatchObject({ code: "FEEDBACK_TOO_LARGE" });
    await expect(run(["platform", "feedback", "--stdin"], fetchImpl, " \n")).rejects.toMatchObject({ code: "INVALID_FEEDBACK" });
    await expect(run(["platform", "feedback"], fetchImpl)).rejects.toMatchObject({ code: "INVALID_ACTION" });
    expect(fetchImpl).not.toHaveBeenCalled();

    const dir = fs.mkdtempSync(path.join(tmpdir(), "alook-platform-fb-"));
    try {
      const fbFile = path.join(dir, "fb.txt");
      const body = "反馈中文 🎉\r\n"; // cjk-fixture
      fs.writeFileSync(fbFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body, "utf8")]));
      const ok = await run(["platform", "feedback", "--file", fbFile], fetchImpl);
      expect(ok.fetchImpl).toHaveBeenCalledOnce();
      const [, init] = ok.fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(JSON.parse(init.body as string)).toEqual({ text: body });
      await expect(run(["platform", "feedback", "--stdin", "--file", fbFile], fetchImpl, "x"))
        .rejects.toMatchObject({ code: "INVALID_ACTION" });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("platform server setup transport", () => {
  const spec = {
    name: "Growth Lab",
    description: "Weekly experiments",
    reason: "Organize product experiments by channel",
    bots: ["Thiago#0003"],
    categories: [{ name: "Workspace", private: false, channels: [{ name: "ideas", type: "text" }] }],
  };

  it("posts validated --setup and --stdin payloads through the proxy without caller identity", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ kind: "server_setup_request", status: "pending", requestId: "req" }));
    const result = await run(["platform", "server", "--setup", JSON.stringify(spec)], fetchImpl);
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://proxy/api/community/servers/setup-requests");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toMatchObject({ requestId: expect.any(String), ...spec });
    expect(result.output).toHaveBeenCalledWith({ success: { kind: "server_setup_request", status: "pending", requestId: "req" } });

    fetchImpl.mockClear();
    await run(["platform", "server", "--stdin"], fetchImpl, JSON.stringify(spec));
    expect(fetchImpl).toHaveBeenCalledOnce();

    const dir = fs.mkdtempSync(path.join(tmpdir(), "alook-platform-srv-"));
    try {
      const specFile = path.join(dir, "server.json");
      fs.writeFileSync(
        specFile,
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(spec), "utf8")]),
      );
      fetchImpl.mockClear();
      await run(["platform", "server", "--file", specFile], fetchImpl);
      expect(fetchImpl).toHaveBeenCalledOnce();
      await expect(run(["platform", "server", "--setup", JSON.stringify(spec), "--file", specFile], fetchImpl))
        .rejects.toMatchObject({ code: "INVALID_ACTION" });
      await expect(run(["platform", "server", "--stdin", "--file", specFile], fetchImpl, "{}"))
        .rejects.toMatchObject({ code: "INVALID_ACTION" });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects missing reason, invalid JSON, owner injection and conflicting flags before transport", async () => {
    const fetchImpl = vi.fn();
    const help = await run(["platform", "server"], fetchImpl);
    expect(help.output.mock.calls[0][0].success.usage).toContain("--setup");
    await expect(run(["platform", "server", "--setup", JSON.stringify(spec), "--stdin"], fetchImpl, JSON.stringify(spec))).rejects.toMatchObject({ code: "INVALID_ACTION" });
    await expect(run(["platform", "server", "--setup", "{"], fetchImpl)).rejects.toMatchObject({ code: "INVALID_PROPOSAL" });
    await expect(run(["platform", "server", "--setup", JSON.stringify({ ...spec, reason: "  " })], fetchImpl)).rejects.toMatchObject({ code: "REASON_REQUIRED", platformDetails: { field: "reason" } });
    await expect(run(["platform", "server", "--setup", JSON.stringify({ ...spec, ownerId: "stranger" })], fetchImpl)).rejects.toMatchObject({ code: "INVALID_PROPOSAL" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("embeds schema-valid JSON examples in -h help for platform and use JSON commands", () => {
    const program = new Command("alook").exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} });
    registerPlatformCommands(program, () => createProxyServerApi({ proxyUrl: "http://proxy", voucher: "vch_private", fetchImpl: vi.fn() }), vi.fn());
    registerUseCommands(program, vi.fn());

    const extractJsonExample = (helpText: string, flag: string): unknown => {
      const normalized = helpText.replace(/\s+/g, " ");
      const start = normalized.indexOf(flag);
      expect(start).toBeGreaterThanOrEqual(0);
      const afterEg = normalized.indexOf("e.g. ", start);
      expect(afterEg).toBeGreaterThan(start);
      const openBrace = normalized.indexOf("{", afterEg);
      expect(openBrace).toBeGreaterThan(afterEg);
      let depth = 0;
      let end = -1;
      for (let i = openBrace; i < normalized.length; i += 1) {
        if (normalized[i] === "{") depth += 1;
        else if (normalized[i] === "}") {
          depth -= 1;
          if (depth === 0) {
            end = i + 1;
            break;
          }
        }
      }
      expect(end).toBeGreaterThan(openBrace);
      return JSON.parse(normalized.slice(openBrace, end));
    };

    const platform = program.commands.find((cmd) => cmd.name() === "platform")!;
    const platformBotHelp = platform.commands.find((cmd) => cmd.name() === "bot")!.helpInformation();
    const platformServerHelp = platform.commands.find((cmd) => cmd.name() === "server")!.helpInformation();
    const use = program.commands.find((cmd) => cmd.name() === "use")!;
    const useBotHelp = use.commands.find((cmd) => cmd.name() === "bot")!.helpInformation();
    const useServerHelp = use.commands.find((cmd) => cmd.name() === "server")!.helpInformation();

    const botProposal = extractJsonExample(platformBotHelp, "--create");
    expect(BotCreationSubmitSchema.safeParse({ requestId: "req-1", bots: [botProposal] }).success).toBe(true);

    const serverProposal = extractJsonExample(platformServerHelp, "--setup") as Record<string, unknown>;
    expect(ServerSetupSubmitSchema.safeParse({ requestId: "req-1", ...serverProposal }).success).toBe(true);

    const useBotExample = extractJsonExample(useBotHelp, "--create") as Record<string, unknown>;
    expect(CommunityBotCreateRequestSchema.safeParse({
      name: useBotExample.name,
      machineId: useBotExample.machineId,
      runtime: useBotExample.backendId,
      description: useBotExample.description,
    }).success).toBe(true);

    const useServerCreateExample = extractJsonExample(useServerHelp, "--create");
    expect(useServerCreateExample).toEqual({ name: "CastPulse", description: "Product hub" });

    const useServerInviteExample = extractJsonExample(useServerHelp, "--invite") as { server?: string; friend?: string };
    expect(useServerInviteExample.server).toMatch(/^.+#\d{4}$/);
    expect(useServerInviteExample.friend).toMatch(/^.+#\d{4}$/);

    // Sanity-check the message send --ask inline JSON example shape too.
    expect(parseDecisionCardCliInput({
      summary: "Pick next step",
      questions: [{ header: "Priority", question: "Where should we start?", options: [{ label: "Add dev bot", recommended: true }, { label: "Ship now" }] }],
    }).success).toBe(true);
  });
});

describe("platform trigger CLI transport and zero-secret guard", () => {
  it("lists all 21 providers locally with zero network calls and rejects unknown provider names", async () => {
    const fetchImpl = vi.fn();
    const all = await run(["platform", "trigger", "--providers"], fetchImpl);
    expect(fetchImpl).not.toHaveBeenCalled();
    const providers = all.output.mock.calls[0][0].success.providers as Array<{ id: string }>;
    expect(providers.length).toBe(21);
    expect(providers.some((p) => p.id === "telegram")).toBe(true);
    expect(providers.some((p) => p.id === "lark")).toBe(true);
    expect(providers.some((p) => p.id === "gmail")).toBe(true);
    expect(providers.some((p) => p.id === "github")).toBe(true);

    const one = await run(["platform", "trigger", "--providers", "feishu"], fetchImpl);
    expect(one.output.mock.calls[0][0].success.providers).toHaveLength(1);
    expect(one.output.mock.calls[0][0].success.providers[0]).toMatchObject({ id: "feishu", label: "Feishu", category: "im" });

    const lark = await run(["platform", "trigger", "--providers", "lark"], fetchImpl);
    expect(lark.output.mock.calls[0][0].success.providers).toHaveLength(1);
    expect(lark.output.mock.calls[0][0].success.providers[0]).toMatchObject({ id: "lark", label: "Lark", category: "im" });

    await expect(run(["platform", "trigger", "--providers", "nonexistent"], fetchImpl)).rejects.toMatchObject({
      code: "UNKNOWN_PROVIDER",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("routes self-only read/test/qr commands to /api/community/bots/me/webhooks*", async () => {
    const fetchImpl = vi.fn(
      async (_input?: string | URL | Request, _init?: RequestInit) => Response.json({ ok: true }),
    );
    await run(["platform", "trigger", "--list"], fetchImpl);
    expect(fetchImpl.mock.calls[0][0]).toBe("http://proxy/api/community/bots/me/webhooks");

    await run(["platform", "trigger", "--deliveries", "--id", "wh_1", "--limit", "10"], fetchImpl);
    expect(fetchImpl.mock.calls[1][0]).toBe("http://proxy/api/community/bots/me/webhooks/wh_1/deliveries?limit=10");

    await run(["platform", "trigger", "--test", "--id", "wh_1"], fetchImpl);
    expect(fetchImpl.mock.calls[2][0]).toBe("http://proxy/api/community/bots/me/webhooks/wh_1/test");
    expect((fetchImpl.mock.calls[2] as unknown as [string, RequestInit])[1].method).toBe("POST");

    await run(["platform", "trigger", "--qr", "--id", "wh_1"], fetchImpl);
    expect(fetchImpl.mock.calls[3][0]).toBe("http://proxy/api/community/bots/me/webhooks/wh_1/im-qr");
  });

  it("submits create/update/delete/allow-sender proposals to /api/community/bots/trigger-requests and rejects secrets locally", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ kind: "bot_trigger_request", status: "pending" }));

    await expect(run([
      "platform", "trigger", "--create", "--json",
      JSON.stringify({ provider: "telegram", name: "TG", reason: "Connect", botToken: "123:AA" }),
    ], fetchImpl)).rejects.toMatchObject({ code: "SECRETS_ENTERED_BY_OWNER_ON_APPROVAL" });
    expect(fetchImpl).not.toHaveBeenCalled();

    await run([
      "platform", "trigger", "--create", "--stdin",
    ], fetchImpl, JSON.stringify({ provider: "github", name: "PR Alerts", eventFilter: ["pull_request.opened"], reason: "Watch PRs" }));
    const [createUrl, createInit] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(createUrl).toBe("http://proxy/api/community/bots/trigger-requests");
    expect(createInit.method).toBe("POST");
    expect(JSON.parse(createInit.body as string)).toMatchObject({
      requestId: expect.any(String),
      action: "create",
      provider: "github",
      name: "PR Alerts",
      eventFilter: ["pull_request.opened"],
      reason: "Watch PRs",
    });

    await run([
      "platform", "trigger", "--update", "--id", "wh_1", "--json",
      JSON.stringify({ enabled: false, reason: "Pause during maintenance" }),
    ], fetchImpl);
    expect(JSON.parse((fetchImpl.mock.calls[1] as unknown as [string, RequestInit])[1].body as string)).toMatchObject({
      action: "update",
      targetTriggerId: "wh_1",
      enabled: false,
      reason: "Pause during maintenance",
    });

    await run(["platform", "trigger", "--delete", "--id", "wh_1", "--reason", "No longer needed"], fetchImpl);
    expect(JSON.parse((fetchImpl.mock.calls[2] as unknown as [string, RequestInit])[1].body as string)).toMatchObject({
      action: "delete",
      targetTriggerId: "wh_1",
      reason: "No longer needed",
    });

    await run(["platform", "trigger", "--allow-sender", "tg:99", "--id", "wh_2", "--reason", "Owner approved Alice"], fetchImpl);
    expect(JSON.parse((fetchImpl.mock.calls[3] as unknown as [string, RequestInit])[1].body as string)).toMatchObject({
      action: "allow_sender",
      targetTriggerId: "wh_2",
      senderId: "tg:99",
      reason: "Owner approved Alice",
    });
  });

  it("supports payloadFilter and coalesce in --providers, --list, --create, and --update (including null clear)", async () => {
    const fetchImpl = vi.fn();

    const ghCatalog = await run(["platform", "trigger", "--providers", "github"], fetchImpl);
    expect(ghCatalog.output.mock.calls[0][0].success.providers[0].botCreateFields).toEqual(
      expect.arrayContaining(["eventFilter?", "payloadFilter?", "coalesce?"]),
    );

    const tgCatalog = await run(["platform", "trigger", "--providers", "telegram"], fetchImpl);
    expect(tgCatalog.output.mock.calls[0][0].success.providers[0].botCreateFields).not.toContain("payloadFilter?");
    expect(tgCatalog.output.mock.calls[0][0].success.providers[0].botCreateFields).not.toContain("coalesce?");

    const payloadFilter = {
      match: "all",
      rules: [
        { path: "workflow_run.conclusion", op: "eq", value: "failure" },
        { path: "workflow_run.name", op: "neq", value: "Cache Cleanup" },
      ],
    };
    const coalesce = { windowSec: 60, keyPath: "workflow_run.name" };

    fetchImpl.mockResolvedValueOnce(
      Response.json({
        webhooks: [{ id: "wh_1", name: "CI", provider: "github", payloadFilter, coalesce }],
      }),
    );
    const listed = await run(["platform", "trigger", "--list"], fetchImpl);
    expect(listed.output.mock.calls[0][0].success.webhooks[0]).toMatchObject({
      id: "wh_1",
      payloadFilter,
      coalesce,
    });

    fetchImpl.mockImplementation(async () => Response.json({ kind: "bot_trigger_request", status: "pending" }));
    await run(
      [
        "platform",
        "trigger",
        "--create",
        "--json",
        JSON.stringify({
          provider: "github",
          name: "CI Failures",
          eventFilter: ["workflow_run.completed"],
          payloadFilter,
          coalesce,
          reason: "Filter noisy runs and coalesce bursts",
        }),
      ],
      fetchImpl,
    );
    expect(JSON.parse((fetchImpl.mock.calls[1] as unknown as [string, RequestInit])[1].body as string)).toMatchObject({
      action: "create",
      provider: "github",
      payloadFilter,
      coalesce,
    });

    await run(
      [
        "platform",
        "trigger",
        "--update",
        "--id",
        "wh_1",
        "--json",
        JSON.stringify({ payloadFilter: null, coalesce: { windowSec: 120 }, reason: "Clear filter" }),
      ],
      fetchImpl,
    );
    expect(JSON.parse((fetchImpl.mock.calls[2] as unknown as [string, RequestInit])[1].body as string)).toMatchObject({
      action: "update",
      targetTriggerId: "wh_1",
      payloadFilter: null,
      coalesce: { windowSec: 120 },
    });

    // Rejects prototype-polluting path locally before network call
    await expect(
      run(
        [
          "platform",
          "trigger",
          "--create",
          "--json",
          JSON.stringify({
            provider: "github",
            name: "Bad",
            payloadFilter: { match: "all", rules: [{ path: "__proto__.polluted", op: "eq", value: "x" }] },
            reason: "Bad path",
          }),
        ],
        fetchImpl,
      ),
    ).rejects.toMatchObject({ code: "INVALID_PROPOSAL" });
    expect(fetchImpl).toHaveBeenCalledTimes(3);

    const dir = fs.mkdtempSync(path.join(tmpdir(), "alook-platform-trg-"));
    try {
      const trgFile = path.join(dir, "trigger.json");
      const payload = { provider: "github", name: "中文监控", reason: "监控构建" }; // cjk-fixture
      fs.writeFileSync(
        trgFile,
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(payload), "utf8")]),
      );
      fetchImpl.mockClear();
      fetchImpl.mockResolvedValueOnce(Response.json({ kind: "bot_trigger_request", status: "pending" }));
      await run(["platform", "trigger", "--create", "--file", trgFile], fetchImpl);
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(JSON.parse((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body as string))
        .toMatchObject({ action: "create", name: payload.name, reason: payload.reason });

      await expect(run(["platform", "trigger", "--providers", "--file", trgFile], fetchImpl))
        .rejects.toMatchObject({ code: "INVALID_ACTION" });
      await expect(run(["platform", "trigger", "--list", "--file", trgFile], fetchImpl))
        .rejects.toMatchObject({ code: "INVALID_ACTION" });
      await expect(run(["platform", "trigger", "--create", "--json", "{}", "--file", trgFile], fetchImpl))
        .rejects.toMatchObject({ code: "INVALID_ACTION" });
      await expect(run(["platform", "trigger", "--create"], fetchImpl))
        .rejects.toMatchObject({ code: "INVALID_ACTION" });
      await expect(run(["platform", "trigger", "--update", "--id", "wh_1"], fetchImpl))
        .rejects.toMatchObject({ code: "INVALID_ACTION" });

      const bigFeedback = path.join(dir, "big-feedback.txt");
      fs.writeFileSync(bigFeedback, "a".repeat(10 * 1024 + 16), "utf8");
      await expect(run(["platform", "feedback", "--file", bigFeedback], fetchImpl))
        .rejects.toMatchObject({ code: "FEEDBACK_TOO_LARGE" });
      await expect(run(["platform", "feedback", "--file", path.join(dir, "missing.txt")], fetchImpl))
        .rejects.toThrow(/cannot read file/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
