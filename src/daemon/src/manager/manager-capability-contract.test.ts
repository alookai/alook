import { describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { BUILTIN_BACKEND_IDS } from "@alook/agent-driver";
import { AgentProcessManager, type DaemonAgentSession } from "./manager-runtime.js";
import { fakeSession as createFakeSession } from "../test-utils/daemon-test-harness.js";

function fakeSession(): DaemonAgentSession {
  return createFakeSession({ sessionInstanceId: "capability-test", immediateStart: true });
}

describe("daemon/package capability boundary", () => {
  it("fails clearly when the daemon omits the required public session factory", () => {
    const manager = new AgentProcessManager({
      driverFor: () => ({ id: "pi", capabilities: {} as never, probe: async () => ({} as never) }),
      baseContextFor: (agentId) => ({ agentId, workingDirectory: "/tmp" }),
    });
    manager.register("agent");
    expect(() => manager.deliver("agent", { text: "hello" }))
      .toThrow("a public AgentSession factory is required");
  });

  it.each(BUILTIN_BACKEND_IDS)("%s registers and delivers without a lifecycle descriptor", (id) => {
    const manager = new AgentProcessManager({
      driverFor: () => ({
        id,
        capabilities: {} as never,
        probe: async () => ({ status: "unhealthy" as const, error: {} as never, capabilities: {} as never }),
      }),
      baseContextFor: (agentId) => ({ agentId, workingDirectory: "/tmp" }),
      sessionFactory: () => fakeSession(),
    });
    manager.register("agent");
    expect(manager.deliver("agent", { text: "hello" })).toBe(true);
  });

  it.each(BUILTIN_BACKEND_IDS)("%s sends a working wake through the shared session boundary", async (id) => {
    const session = fakeSession();
    const send = vi.spyOn(session, "send");
    const manager = new AgentProcessManager({
      driverFor: () => ({
        id,
        capabilities: {} as never,
        probe: async () => ({ status: "unhealthy" as const, error: {} as never, capabilities: {} as never }),
      }),
      baseContextFor: (agentId) => ({ agentId, workingDirectory: "/tmp" }),
      sessionFactory: () => session,
    });

    manager.register("agent");
    expect(manager.deliver("agent", { id: "initial", text: "initial" })).toBe(true);
    await vi.waitFor(() => expect(manager.snapshot().agents.agent?.status).toBe("running"));

    expect(manager.deliver("agent", { id: "working", text: "working" })).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ id: "working", text: expect.stringContaining("working") }));
  });

  it("manager and createDaemon contain no backend lifecycle or transport branch", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const managerSource = fs.readFileSync(path.join(here, "manager-runtime.ts"), "utf8");
    const daemonSource = fs.readFileSync(path.join(here, "..", "daemon", "create-daemon.ts"), "utf8");
    for (const source of [managerSource, daemonSource]) {
      expect(source).not.toMatch(/driver\.lifecycle|busyDeliveryMode|supportsStdinNotification|createSession\s*\(/);
    }
  });
});
