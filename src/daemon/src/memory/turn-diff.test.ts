import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PiiProxy } from "../pii/proxy.js";
import {
  buildBotMemoryUpdatePayload,
  createMemoryTurnTracker,
  snapshotBotMemory,
} from "./turn-diff.js";

const tempDirs: string[] = [];

function makeWorkdir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-mem-turn-diff-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("bot memory turn-boundary snapshot & diff", () => {
  it("returns null when neither memory.md nor experiences/*.md changed", async () => {
    const dir = makeWorkdir();
    fs.writeFileSync(path.join(dir, "memory.md"), "## Red Lines\n\n- Keep it simple.\n", "utf8");
    const before = snapshotBotMemory(dir);
    const after = snapshotBotMemory(dir);
    expect(await buildBotMemoryUpdatePayload({ botId: "bot_1", before, after })).toBeNull();
  });

  it("diffs memory.md by section and reports experiences/*.md filenames + op only (never experience body)", async () => {
    const dir = makeWorkdir();
    fs.mkdirSync(path.join(dir, "experiences"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "memory.md"),
      "## Red Lines\n\n- Keep code minimal.\n\n## Rules\n\n- Old rule.\n",
      "utf8",
    );
    fs.writeFileSync(path.join(dir, "experiences", "ci.md"), "secret experience body v1\n", "utf8");
    fs.writeFileSync(path.join(dir, "experiences", "obsolete.md"), "remove me\n", "utf8");

    const before = snapshotBotMemory(dir);

    fs.writeFileSync(
      path.join(dir, "memory.md"),
      "## Red Lines\n\n- Keep code minimal.\n- Show real screenshots first.\n\n## Rules\n\n- New rule with token sk-ant-secret1234567890.\n",
      "utf8",
    );
    fs.writeFileSync(path.join(dir, "experiences", "ci.md"), "secret experience body v2 DO NOT LEAK\n", "utf8");
    fs.writeFileSync(path.join(dir, "experiences", "new-guide.md"), "brand new experience body\n", "utf8");
    fs.rmSync(path.join(dir, "experiences", "obsolete.md"));

    const after = snapshotBotMemory(dir);
    const payload = await buildBotMemoryUpdatePayload({ botId: "bot_1", before, after });

    expect(payload).not.toBeNull();
    expect(payload?.memoryChanged).toBe(true);
    expect(payload?.addedLines).toBe(2);
    expect(payload?.removedLines).toBe(1);
    expect(payload?.piiFiltered).toBeUndefined();
    expect(payload?.sections).toEqual([
      {
        section: "Red Lines",
        changes: [{ op: "added", text: "- Show real screenshots first." }],
      },
      {
        section: "Rules",
        changes: [
          { op: "removed", text: "- Old rule." },
          { op: "added", text: "- New rule with token [redacted-token]." },
        ],
      },
    ]);
    expect(payload?.experiences).toEqual([
      { path: "experiences/ci.md", op: "modified" },
      { path: "experiences/new-guide.md", op: "added" },
      { path: "experiences/obsolete.md", op: "deleted" },
    ]);
    expect(JSON.stringify(payload)).not.toContain("DO NOT LEAK");
    expect(JSON.stringify(payload)).not.toContain("sk-ant-secret");
  });

  it("hides all memory.md diff content fail-closed when local PII filter triggers while preserving line counts and clean experience filenames", async () => {
    const dir = makeWorkdir();
    fs.mkdirSync(path.join(dir, "experiences"), { recursive: true });
    fs.writeFileSync(path.join(dir, "memory.md"), "## Facts\n\n- Owner: Gus\n", "utf8");
    const before = snapshotBotMemory(dir);

    fs.writeFileSync(
      path.join(dir, "memory.md"),
      "## Facts\n\n- Owner: Gus\n- Backup phone: 13800138000\n- Office: Shenzhen\n",
      "utf8",
    );
    fs.writeFileSync(path.join(dir, "experiences", "prefs.md"), "notes\n", "utf8");
    const after = snapshotBotMemory(dir);

    const pii: PiiProxy = {
      hasEnabledFilters: () => true,
      filterWithResult: async (_botId, text) => ({
        text,
        triggeredFilters: text.includes("13800138000") ? [{ id: "phone", name: "Phone" }] : [],
      }),
      local: vi.fn(),
    };

    const payload = await buildBotMemoryUpdatePayload({ botId: "bot_1", before, after, pii });
    expect(payload).toEqual({
      memoryChanged: true,
      addedLines: 2,
      removedLines: 0,
      piiFiltered: true,
      experiences: [{ path: "experiences/prefs.md", op: "added" }],
    });
    expect(JSON.stringify(payload)).not.toContain("13800138000");
    expect(JSON.stringify(payload)).not.toContain("Shenzhen");
  });

  it("fails closed when the PII evaluator throws an error", async () => {
    const dir = makeWorkdir();
    const before = snapshotBotMemory(dir);
    fs.writeFileSync(path.join(dir, "memory.md"), "## Facts\n\n- Private note\n", "utf8");
    const after = snapshotBotMemory(dir);

    const brokenPii: PiiProxy = {
      hasEnabledFilters: () => true,
      filterWithResult: async () => {
        throw new Error("PII_PLUGIN_FAILED");
      },
      local: vi.fn(),
    };

    const payload = await buildBotMemoryUpdatePayload({ botId: "bot_1", before, after, pii: brokenPii });
    expect(payload).toEqual({
      memoryChanged: true,
      addedLines: 1,
      removedLines: 0,
      piiFiltered: true,
    });
    expect(JSON.stringify(payload)).not.toContain("Private note");
  });

  it("truncates oversized memory diffs to <= 32 KiB and sets truncated: true", async () => {
    const dir = makeWorkdir();
    const before = snapshotBotMemory(dir);
    const bigLines = Array.from({ length: 45 }, (_, idx) => `- Line ${idx}: ${"a".repeat(900)}`).join("\n");
    fs.writeFileSync(path.join(dir, "memory.md"), `## Rules\n\n${bigLines}\n`, "utf8");
    const after = snapshotBotMemory(dir);

    const payload = await buildBotMemoryUpdatePayload({ botId: "bot_1", before, after });
    expect(payload).not.toBeNull();
    expect(payload?.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(payload), "utf8")).toBeLessThanOrEqual(32 * 1024);
  });

  it("emits memory_updated audit event via tracker on turn completion only when disk changed", async () => {
    const dir = makeWorkdir();
    fs.writeFileSync(path.join(dir, "memory.md"), "## Rules\n\n- Initial\n", "utf8");
    const emitBotAuditEvent = vi.fn();
    const tracker = createMemoryTurnTracker({
      workdirFor: () => dir,
      emitBotAuditEvent,
    });

    tracker.beginTurn("bot_1");
    await tracker.finishTurn("bot_1", { sessionId: "s1", launchId: "l1" });
    expect(emitBotAuditEvent).not.toHaveBeenCalled();

    tracker.beginTurn("bot_1");
    fs.writeFileSync(path.join(dir, "memory.md"), "## Rules\n\n- Initial\n- Added rule\n", "utf8");
    await tracker.finishTurn("bot_1", { sessionId: "s1", launchId: "l1" });

    expect(emitBotAuditEvent).toHaveBeenCalledTimes(1);
    expect(emitBotAuditEvent).toHaveBeenCalledWith(
      "bot_1",
      expect.objectContaining({
        kind: "memory_updated",
        payload: expect.objectContaining({
          memoryChanged: true,
          addedLines: 1,
          removedLines: 0,
        }),
      }),
      expect.objectContaining({
        eventId: expect.any(String),
        sessionId: "s1",
        launchId: "l1",
      }),
    );

    // clearAgent drops an active baseline so no stale diff emits later.
    tracker.beginTurn("bot_1");
    tracker.clearAgent("bot_1");
    fs.writeFileSync(path.join(dir, "memory.md"), "## Rules\n\n- Changed while stopped\n", "utf8");
    await tracker.finishTurn("bot_1");
    expect(emitBotAuditEvent).toHaveBeenCalledTimes(1);
  });

  it("ignores symlinked memory.md and handles experience-only PII filename filtering fail-closed", async () => {
    const dir = makeWorkdir();
    const outsideFile = path.join(makeWorkdir(), "secret.md");
    fs.writeFileSync(outsideFile, "## Facts\n\n- Outside secret\n", "utf8");
    fs.symlinkSync(outsideFile, path.join(dir, "memory.md"));
    fs.mkdirSync(path.join(dir, "experiences"), { recursive: true });

    const before = snapshotBotMemory(dir);
    expect(before.memoryHash).toBeNull();

    fs.writeFileSync(path.join(dir, "experiences", "client-13800138000.md"), "private\n", "utf8");
    fs.writeFileSync(path.join(dir, "experiences", "public-guide.md"), "safe\n", "utf8");
    const after = snapshotBotMemory(dir);

    const pii: PiiProxy = {
      hasEnabledFilters: () => true,
      filterWithResult: async (_botId, text) => ({
        text,
        triggeredFilters: text.includes("13800138000") ? [{ id: "phone", name: "Phone" }] : [],
      }),
      local: vi.fn(),
    };

    const payload = await buildBotMemoryUpdatePayload({ botId: "bot_1", before, after, pii });
    expect(payload).toEqual({
      memoryChanged: false,
      addedLines: 0,
      removedLines: 0,
      piiFiltered: true,
      experiences: [{ path: "experiences/public-guide.md", op: "added" }],
    });
    expect(JSON.stringify(payload)).not.toContain("13800138000");
  });
});
