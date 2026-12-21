import { describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { Readable } from "node:stream";
import { registerPageCommands } from "../cli/cli-page-commands.js";
import * as cliRuntime from "../cli/cli-runtime.js";

describe("alook page preview-host CLI", () => {
  it("opens, lists, and stops a live preview while rejecting blocked ports", async () => {
    const livePreviewOpen = vi.fn(async (req: { port: number; ttl?: string; title?: string }) => ({
      previewId: "lp_0123456789abcdef01234567",
      port: req.port,
      title: req.title ?? `Local Preview :${req.port}`,
      expiresAt: "2026-12-21T13:30:00.000Z",
      liveUrl: "https://lp-0123456789abcdef01234567.alook.page",
    }));
    const livePreviewList = vi.fn(async () => ({ previews: [] }));
    const livePreviewClose = vi.fn(async (req: { previewId: string }) => ({ closed: true, previewId: req.previewId }));
    const printed: unknown[] = [];

    const apiSpy = vi.spyOn(cliRuntime, "getApi").mockReturnValue({
      livePreviewOpen,
      livePreviewList,
      livePreviewClose,
    } as never);
    const printSpy = vi.spyOn(cliRuntime, "printEnvelope").mockImplementation((env) => {
      printed.push(env);
    });

    try {
      const run = async (args: string[]) => {
        const program = new Command();
        program.exitOverride();
        registerPageCommands(program, Readable.from([]));
        await program.parseAsync(["node", "alook", ...args]);
      };

      await run(["page", "preview-host", "--port", "3000", "--ttl", "30m", "--title", "My App"]);
      expect(livePreviewOpen).toHaveBeenCalledWith({ port: 3000, ttl: "30m", title: "My App" });
      expect(printed[0]).toMatchObject({ success: { previewId: "lp_0123456789abcdef01234567", port: 3000 } });

      await run(["page", "preview-host", "--list"]);
      expect(livePreviewList).toHaveBeenCalledTimes(1);

      await run(["page", "preview-host", "--stop", "lp_0123456789abcdef01234567"]);
      expect(livePreviewClose).toHaveBeenCalledWith({ previewId: "lp_0123456789abcdef01234567" });
      await expect(run(["page", "preview-host", "--stop", "bad_id"])).rejects.toThrow(/invalid previewId/i);

      await expect(run(["page", "preview-host", "--port", "6379"])).rejects.toThrow(/blocked/i);
      await expect(run(["page", "preview-host", "--port", "11434"])).rejects.toThrow(/blocked/i);
      await expect(run(["page", "preview-host", "--port", "22"])).rejects.toThrow(/blocked/i);
      await expect(run(["page", "preview-host", "--port", "3000", "--ttl", "10h"])).rejects.toThrow(/1m and 4h/i);
    } finally {
      apiSpy.mockRestore();
      printSpy.mockRestore();
    }
  });
});
