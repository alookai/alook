import * as http from "node:http";
import { describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { makeRuntimeConfig, type HostCommand, type ScheduleEvent } from "@alook/shared";
import { registerScheduleCommands } from "./schedule.js";
import { createProxyServerApi } from "./proxy-server-api.js";
import { CredentialBroker, startCredentialProxy } from "../credentials/credential-proxy.js";
import { resolveProxyAuditOperation, resolveProxyCapability } from "../credentials/route-policy.js";
import { WsControlChannel } from "../server/ws-control-channel.js";
import { AgentRouter } from "../manager/agent-router.js";

const sampleEvent: ScheduleEvent = {
  id: "sch_test_1",
  title: "Weekly retro",
  description: "Collect updates",
  createdBy: {
    id: "u_bot_internal_1",
    handle: "@Elwira#8700",
    name: "Elwira",
    avatarVersion: 2,
    isBot: true,
  },
  startAt: "2026-11-26T01:00:00.000Z",
  durationMinutes: 30,
  timeZone: "Asia/Shanghai",
  recurrence: { freq: "weekly", interval: 1, byWeekday: [1, 3, 5] },
  nextRunAt: "2026-11-27T01:00:00.000Z",
  sourceMessage: {
    id: "msg_internal_99",
    accessible: true,
    status: "accessible",
    ref: "/Alook#5620/gus-infra#1801",
    channelRef: "/Alook#5620/gus-infra",
    seq: 1801,
    preview: "Bind this thread",
  },
  lastExecution: {
    scheduledAt: "2026-11-26T01:00:00.000Z",
    status: "dispatched",
    lastError: null,
    ackedAt: null,
    updatedAt: "2026-11-26T01:00:01.000Z",
  },
  createdAt: "2026-11-25T04:00:00.000Z",
  updatedAt: "2026-11-25T04:00:00.000Z",
};

describe("schedule CLI & proxy route policy", () => {
  it("whitelists schedule routes with chat:read/schedule:write capabilities and audit ops", () => {
    expect(resolveProxyCapability("GET", "/api/community/schedule/events")).toBe("chat:read");
    expect(resolveProxyCapability("POST", "/api/community/schedule/events")).toBe("schedule:write");
    expect(resolveProxyCapability("PATCH", "/api/community/schedule/events/sch_1")).toBe("schedule:write");
    expect(resolveProxyCapability("DELETE", "/api/community/schedule/events/sch_1")).toBe("schedule:write");
    expect(resolveProxyAuditOperation("/api/community/schedule/events", "GET")).toBe("scheduleList");
    expect(resolveProxyAuditOperation("/api/community/schedule/events", "POST")).toBe("scheduleCreate");
    expect(resolveProxyAuditOperation("/api/community/schedule/events/sch_1", "GET")).toBe("scheduleGet");
    expect(resolveProxyAuditOperation("/api/community/schedule/events/sch_1", "PATCH")).toBe("scheduleUpdate");
    expect(resolveProxyAuditOperation("/api/community/schedule/events/sch_1", "DELETE")).toBe("scheduleDelete");
  });

  it("strips internal DB IDs in agent-facing CLI output for list/create/update/delete", async () => {
    const outputs: unknown[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "GET" && url.includes("/api/community/schedule/events")) {
        return Response.json({
          events: [sampleEvent],
          occurrences: [
            {
              eventId: "sch_test_1",
              occurrenceKey: "sch_test_1:2026-11-26T01:00:00.000Z",
              startAt: "2026-11-26T01:00:00.000Z",
              endAt: "2026-11-26T01:30:00.000Z",
              runStatus: "dispatched",
            },
          ],
          creators: [sampleEvent.createdBy],
        });
      }
      if (init?.method === "POST") {
        return Response.json({ event: sampleEvent }, { status: 201 });
      }
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body ?? "{}")) as { title?: string; ack?: true; ackResult?: string };
        return Response.json({
          event: {
            ...sampleEvent,
            ...(body.title !== undefined ? { title: body.title } : {}),
            ...(body.ack
              ? {
                  lastExecution: {
                    ...sampleEvent.lastExecution!,
                    status: "completed" as const,
                    ackedAt: "2026-11-26T01:05:00.000Z",
                    ackResult: body.ackResult ?? null,
                    updatedAt: "2026-11-26T01:05:00.000Z",
                  },
                }
              : {}),
          },
        });
      }
      if (init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    });

    const api = createProxyServerApi({ proxyUrl: "http://proxy.local", voucher: "vch_1", fetchImpl });

    const runCli = async (argv: string[]) => {
      outputs.length = 0;
      const program = new Command().exitOverride();
      registerScheduleCommands(program, () => api, (v) => outputs.push(v));
      await program.parseAsync(argv, { from: "user" });
      return outputs[0] as { success: Record<string, unknown> };
    };

    const listed = await runCli(["schedule", "list", "--creator", "@Elwira#8700"]);
    const rawListed = JSON.stringify(listed);
    expect(rawListed).not.toContain("u_bot_internal_1");
    expect(rawListed).not.toContain("msg_internal_99");
    expect(rawListed).not.toContain("durationMinutes");
    expect(rawListed).not.toContain("\"endAt\"");
    expect(listed.success.creators).toEqual(["@Elwira#8700"]);

    const created = await runCli([
      "schedule",
      "create",
      "--title", "Weekly retro",
      "--at", "2026-11-26T09:00:00+08:00",
      "--tz", "Asia/Shanghai",
      "--message", "/Alook#5620/gus-infra#1801",
      "--repeat", "weekly",
      "--weekdays", "mon,wed,fri",
    ]);
    expect(JSON.stringify(created)).not.toContain("msg_internal_99");
    expect(JSON.stringify(created)).not.toContain("durationMinutes");
    expect((created.success.event as { id: string; createdBy: string }).createdBy).toBe("@Elwira#8700");

    await expect(runCli([
      "schedule",
      "create",
      "--title", "With duration",
      "--at", "2026-11-26T09:00:00+08:00",
      "--message", "/Alook#5620/gus-infra#1801",
      "--duration", "45",
    ])).rejects.toThrow(/unknown option/i);

    const updated = await runCli(["schedule", "update", "sch_test_1", "--title", "Weekly retro v2"]);
    expect((updated.success.event as { title: string }).title).toBe("Weekly retro v2");

    await expect(runCli(["schedule", "update", "sch_test_1", "--duration", "45"])).rejects.toThrow(/unknown option/i);

    const acked = await runCli(["schedule", "update", "sch_test_1", "--ack", "Sent retro summary to #1801"]);
    const ackedExec = (acked.success.event as { lastExecution: { status: string; ackedAt?: string; ackResult?: string } }).lastExecution;
    expect(ackedExec.status).toBe("completed");
    expect(ackedExec.ackedAt).toBeTruthy();
    expect(ackedExec.ackResult).toBe("Sent retro summary to #1801");

    await expect(runCli(["schedule", "update", "sch_test_1", "--ack"])).rejects.toThrow();
    await expect(runCli(["schedule", "update", "sch_test_1", "--ack", "   "])).rejects.toThrow(/non-empty result summary/i);
    await expect(runCli(["schedule", "update", "sch_test_1", "--ack", "x".repeat(1025)])).rejects.toThrow(/1024 UTF-8 bytes/i);

    const deleted = await runCli(["schedule", "delete", "sch_test_1"]);
    expect(deleted.success).toEqual({ deleted: true, id: "sch_test_1" });

    const updatedByFlag = await runCli(["schedule", "update", "--id", "sch_test_1", "--title", "Flag title"]);
    expect((updatedByFlag.success.event as { title: string }).title).toBe("Flag title");
    const deletedByFlag = await runCli(["schedule", "delete", "--id", "sch_test_1"]);
    expect(deletedByFlag.success).toEqual({ deleted: true, id: "sch_test_1" });
    await expect(runCli(["schedule", "delete"])).rejects.toThrow(/--id is required/i);
    await expect(runCli(["schedule", "delete", "sch_a", "--id", "sch_b"])).rejects.toThrow(/conflicting/i);
  });

  it("executes schedule list/create/update/delete end-to-end through a real startCredentialProxy HTTP server", async () => {
    const seen: Array<{ method: string; url: string; auth?: string }> = [];
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        seen.push({
          method: req.method ?? "GET",
          url: req.url ?? "/",
          auth: req.headers.authorization,
        });
        if (req.method === "GET" && req.url?.startsWith("/api/community/schedule/events")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ events: [sampleEvent], occurrences: [], creators: [sampleEvent.createdBy] }));
          return;
        }
        if (req.method === "POST" && req.url === "/api/community/schedule/events") {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ event: sampleEvent }));
          return;
        }
        if (req.method === "PATCH" && req.url === "/api/community/schedule/events/sch_test_1") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            event: {
              ...sampleEvent,
              lastExecution: {
                ...sampleEvent.lastExecution!,
                status: "completed",
                ackedAt: "2026-11-26T01:05:00.000Z",
                updatedAt: "2026-11-26T01:05:00.000Z",
              },
            },
          }));
          return;
        }
        if (req.method === "DELETE" && req.url === "/api/community/schedule/events/sch_test_1") {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unexpected upstream route" }));
      });
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const port = (upstream.address() as { port: number }).port;
    const broker = new CredentialBroker({ upstreamBaseUrl: `http://127.0.0.1:${port}` });
    const proxy = await startCredentialProxy(broker);
    const reg = broker.mint("bot_1", "launch_1", ["chat:read", "schedule:write"], "cmk_real_secret");

    try {
      const api = createProxyServerApi({ proxyUrl: proxy.url, voucher: reg.voucher });
      const runCli = async (argv: string[]) => {
        const outputs: unknown[] = [];
        const program = new Command().exitOverride();
        registerScheduleCommands(program, () => api, (v) => outputs.push(v));
        await program.parseAsync(argv, { from: "user" });
        return outputs[0] as { success: Record<string, unknown> };
      };

      const listed = await runCli(["schedule", "list"]);
      expect((listed.success.events as Array<{ id: string }>)[0]?.id).toBe("sch_test_1");

      const created = await runCli([
        "schedule",
        "create",
        "--title", "Weekly retro",
        "--at", "2026-11-26T09:00:00+08:00",
        "--message", "/Alook#5620/gus-infra#1801",
      ]);
      expect((created.success.event as { id: string }).id).toBe("sch_test_1");

      const acked = await runCli(["schedule", "update", "sch_test_1", "--ack", "Completed weekly retro"]);
      expect((acked.success.event as { lastExecution: { status: string } }).lastExecution.status).toBe("completed");

      const deleted = await runCli(["schedule", "delete", "sch_test_1"]);
      expect(deleted.success).toEqual({ deleted: true, id: "sch_test_1" });

      expect(seen.map((req) => `${req.method} ${req.url}`)).toEqual([
        "GET /api/community/schedule/events",
        "POST /api/community/schedule/events",
        "PATCH /api/community/schedule/events/sch_test_1",
        "DELETE /api/community/schedule/events/sch_test_1",
      ]);
      expect(seen.every((req) => req.auth === "Bearer cmk_real_secret")).toBe(true);
    } finally {
      await proxy.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("delivers two recurring agent:event schedule triggers on the same bound message without WakeCoordinator suppression", async () => {
    const delivered: Array<{ agentId: string; id?: string; text: string }> = [];
    const manager = {
      register: vi.fn(),
      deliver: vi.fn((agentId: string, msg: { id?: string; text: string }) => {
        delivered.push({ agentId, ...msg });
        return true;
      }),
      liveSessionReports: () => [],
      liveAgentActivities: () => [],
    } as any;

    const socketListeners: Record<string, Array<(...args: unknown[]) => void>> = {};
    const fakeWs = {
      readyState: 1,
      send: vi.fn(),
      close: vi.fn(),
      on: (event: string, cb: (...args: unknown[]) => void) => {
        (socketListeners[event] ??= []).push(cb);
      },
      off: vi.fn(),
      removeAllListeners: vi.fn(),
    };

    const channel = new WsControlChannel({
      url: "ws://local.test",
      headers: { Authorization: "Bearer cmk_1" },
      webSocketFactory: () => fakeWs as any,
    });
    const router = new AgentRouter({
      manager,
      channel,
      runtimeReport: [{ id: "codex", version: "1.0.0", status: "healthy" }],
      onBeforeAgent: async () => {},
    });

    channel.connect();
    await router.start();
    for (const cb of socketListeners.open ?? []) cb();

    const makeTrigger = (runId: string): Extract<HostCommand, { type: "agent:event" }> => ({
      type: "agent:event",
      agentId: "bot_1",
      config: makeRuntimeConfig({ runtime: "codex" }),
      launchId: `schrun_${runId}`,
      prompt: `[Scheduled Task — Execute Now]\nBound message: /Alook#5620/gus-infra#1801\nRun: ${runId}`,
    });

    for (const cb of socketListeners.message ?? []) {
      cb(JSON.stringify(makeTrigger("srun_occ_1")));
      cb(JSON.stringify(makeTrigger("srun_occ_2")));
    }

    await new Promise((r) => setTimeout(r, 20));
    expect(delivered).toHaveLength(2);
    expect(delivered.map((d) => d.id)).toEqual([
      "bot_1:event:schrun_srun_occ_1",
      "bot_1:event:schrun_srun_occ_2",
    ]);
    channel.close();
  });
});
