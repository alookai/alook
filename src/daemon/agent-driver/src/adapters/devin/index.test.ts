import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeAcpProcess } from "../../testing/acp-harness.js";
import { fakeLaunchContext } from "../../testing/adapter-fixture.js";
import { DevinAcpLane } from "./acp-lane.js";
import { parseDevinAcpModelCatalog } from "./catalog-probe.js";
import { DevinDriver } from "./index.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const devinSession = {
  sessionId: "devin-list-1",
  configOptions: [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "swe-2-1-medium",
      options: [
        { value: "swe-2-1-medium", name: "SWE-2.1" },
        { value: "claude-opus-5-5-medium", name: "Claude Opus 5.5" },
      ],
    },
    {
      id: "thought_level",
      name: "Thought level",
      category: "thought_level",
      type: "select",
      currentValue: "medium",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
  ],
};

describe("DevinDriver launch and probe boundary", () => {
  it("declares persistent safe-boundary ACP and spawns in-process mode", async () => {
    const fakeProc = createFakeAcpProcess({ onMessage: () => {}, pid: 4321, kill: vi.fn(() => true) });
    const spawn = vi.fn(() => fakeProc);
    const driver = new DevinDriver(async () => ({ status: "compatible" }), spawn);
    const workingDirectory = mkdtempSync(join(tmpdir(), "devin-driver-test-"));
    temporaryDirectories.push(workingDirectory);
    const context = fakeLaunchContext("devin", workingDirectory, {
      config: {
        runtimeConfig: {
          model: { kind: "default" },
          environment: { USER_VALUE: "kept" },
          command: process.execPath,
        },
      },
    });

    await driver.spawn(context);

    expect(driver.id).toBe("devin");
    expect(driver.modelCatalogOrigin).toBe("native_report");
    expect(driver.instructionDelivery).toEqual({
      kind: "workspace_file",
      canonical: "AGENTS.md",
      aliases: [],
    });
    expect(driver.execution).toEqual({
      lifetime: "session",
      transport: { kind: "stdio_rpc", protocol: "devin.acp.v1" },
      wakeStart: "immediate",
      terminalOwnership: "transport_request",
    });
    expect(spawn).toHaveBeenCalledWith(
      process.execPath,
      ["acp", "--process-model", "in-process"],
      expect.objectContaining({
        cwd: workingDirectory,
        shell: false,
        env: expect.objectContaining({ USER_VALUE: "kept" }),
      }),
    );

    const lane = await driver.openLane(context);
    expect(lane).toBeInstanceOf(DevinAcpLane);
  });

  it("asks for protocol-only probing when includeModels is false", async () => {
    const catalogProbe = vi.fn(async () => ({ status: "compatible" as const }));
    const result = await new DevinDriver(catalogProbe).probe(process.execPath, false);
    expect(result).toMatchObject({ status: "healthy", reasoning: undefined });
    expect(catalogProbe).toHaveBeenCalledExactlyOnceWith(process.execPath, { includeModels: false });
  });

  it("propagates model catalog, unhealthy ACP probe errors, and thrown probe errors", async () => {
    const catalog = parseDevinAcpModelCatalog(devinSession);
    const success = vi.fn(async () => ({ status: "compatible" as const, reasoning: catalog }));
    await expect(new DevinDriver(success).probe(process.execPath)).resolves.toMatchObject({
      status: "healthy",
      reasoning: catalog,
    });
    expect(success).toHaveBeenCalledWith(process.execPath, { includeModels: true });

    await expect(new DevinDriver(async () => ({
      status: "unhealthy",
      lastError: "devin_acp_authentication_failed",
      lastErrorDetail: "Devin is not signed in. Run `devin auth login` and retry.",
    })).probe(process.execPath)).resolves.toMatchObject({
      status: "unhealthy",
      lastError: "devin_acp_authentication_failed",
      lastErrorDetail: "Devin is not signed in. Run `devin auth login` and retry.",
    });

    await expect(new DevinDriver(async () => {
      throw new Error("provider secret");
    }).probe(process.execPath)).resolves.toMatchObject({
      status: "unhealthy",
      lastError: "devin_acp_probe_failed",
    });

    await expect(new DevinDriver(success).probe("/nonexistent/devin-binary-missing")).resolves.toMatchObject({
      status: "unhealthy",
    });
  });
});
