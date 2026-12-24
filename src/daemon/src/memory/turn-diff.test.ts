import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PiiProxy } from "../pii/proxy.js";
import {
  buildBotMemoryUpdatePayload,
  createMemoryTurnTracker,
  isCacheableExperienceStat,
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

  it("skips standalone experiences/*.md and whitespace-only memory.md edits while preserving combined memory + experience turns", async () => {
    const dir = makeWorkdir();
    fs.mkdirSync(path.join(dir, "experiences"), { recursive: true });
    fs.writeFileSync(path.join(dir, "memory.md"), "## Rules\n\n- Keep it simple.\n", "utf8");
    fs.writeFileSync(path.join(dir, "experiences", "existing.md"), "v1\n", "utf8");
    fs.writeFileSync(path.join(dir, "experiences", "remove.md"), "bye\n", "utf8");

    const filterWithResult = vi.fn();
    const pii: PiiProxy = { hasEnabledFilters: () => true, filterWithResult, local: vi.fn() };
    const before = snapshotBotMemory(dir);

    // Standalone add, modify, and delete in experiences/*.md must return null without calling PII.
    fs.writeFileSync(path.join(dir, "experiences", "added.md"), "new\n", "utf8");
    fs.writeFileSync(path.join(dir, "experiences", "existing.md"), "v2\n", "utf8");
    fs.rmSync(path.join(dir, "experiences", "remove.md"));
    const afterExpOnly = snapshotBotMemory(dir);
    expect(await buildBotMemoryUpdatePayload({ botId: "bot_1", before, after: afterExpOnly, pii })).toBeNull();
    expect(filterWithResult).not.toHaveBeenCalled();

    // Whitespace-only memory.md edit + experience edits must also return null without calling PII.
    fs.writeFileSync(path.join(dir, "memory.md"), "## Rules\n\n\n  - Keep it simple.  \n\n", "utf8");
    const afterWhitespace = snapshotBotMemory(dir);
    expect(await buildBotMemoryUpdatePayload({ botId: "bot_1", before, after: afterWhitespace, pii })).toBeNull();
    expect(filterWithResult).not.toHaveBeenCalled();

    // Tracker: standalone experience-only edits emit 0 across checkpointTurn/finishTurn and clear baseline on finishTurn.
    const emitBotAuditEvent = vi.fn();
    const tracker = createMemoryTurnTracker({ workdirFor: () => dir, emitBotAuditEvent });
    tracker.beginTurn("bot_1");
    fs.writeFileSync(path.join(dir, "experiences", "solo.md"), "only exp\n", "utf8");
    await tracker.checkpointTurn("bot_1");
    await tracker.finishTurn("bot_1");
    expect(emitBotAuditEvent).not.toHaveBeenCalled();

    // Baseline was cleared by finishTurn so an out-of-turn memory.md edit without beginTurn emits nothing.
    fs.writeFileSync(path.join(dir, "memory.md"), "## Rules\n\n- Keep it simple.\n- Out of turn\n", "utf8");
    await tracker.finishTurn("bot_1");
    expect(emitBotAuditEvent).not.toHaveBeenCalled();

    // Mid-turn experience edit before checkpointTurn + later memory.md edit before finishTurn emits both together.
    tracker.beginTurn("bot_1");
    fs.writeFileSync(path.join(dir, "experiences", "combo.md"), "with memory\n", "utf8");
    await tracker.checkpointTurn("bot_1");
    expect(emitBotAuditEvent).not.toHaveBeenCalled();
    fs.writeFileSync(path.join(dir, "memory.md"), "## Rules\n\n- Keep it simple.\n- Out of turn\n- Combined\n", "utf8");
    await tracker.finishTurn("bot_1");
    expect(emitBotAuditEvent).toHaveBeenCalledTimes(1);
    expect(emitBotAuditEvent.mock.calls[0]?.[1]).toMatchObject({
      kind: "memory_updated",
      payload: {
        memoryChanged: true,
        addedLines: 1,
        removedLines: 0,
        sections: [{ section: "Rules", changes: [{ op: "added", text: "- Combined" }] }],
        experiences: [{ path: "experiences/combo.md", op: "added" }],
      },
    });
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

  it("truncates > 300-char memory.md lines to <= 300 chars ending with ellipsis while keeping <= 300-char lines intact", async () => {
    const dir = makeWorkdir();
    const before = snapshotBotMemory(dir);
    const exactLine = `- ${"x".repeat(298)}`;
    const longLine = `- ${"y".repeat(450)}`;
    expect(exactLine.length).toBe(300);
    fs.writeFileSync(path.join(dir, "memory.md"), `## Rules\n\n${exactLine}\n${longLine}\n`, "utf8");
    const after = snapshotBotMemory(dir);

    const payload = await buildBotMemoryUpdatePayload({ botId: "bot_1", before, after });
    const changes = payload?.sections?.[0]?.changes ?? [];
    expect(changes).toHaveLength(2);
    expect(changes[0]?.text).toBe(exactLine);
    expect(changes[1]?.text.length).toBe(300);
    expect(changes[1]?.text.endsWith("…")).toBe(true);
    expect(changes[1]?.text).toBe(`${longLine.slice(0, 299)}…`);
  });

  it("truncates oversized memory diffs to <= 32 KiB and sets truncated: true", async () => {
    const dir = makeWorkdir();
    const before = snapshotBotMemory(dir);
    const bigLines = Array.from({ length: 130 }, (_, idx) => `- Line ${idx}: ${"a".repeat(350)}`).join("\n");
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

    // Mid-turn checkpoint emits immediately and advances baseline so finishTurn does not duplicate.
    tracker.beginTurn("bot_1");
    fs.writeFileSync(path.join(dir, "memory.md"), "## Rules\n\n- Changed while stopped\n- Saved mid-turn\n", "utf8");
    await tracker.checkpointTurn("bot_1", { sessionId: "s2", launchId: "l2" });
    expect(emitBotAuditEvent).toHaveBeenCalledTimes(2);
    expect(emitBotAuditEvent).toHaveBeenLastCalledWith(
      "bot_1",
      expect.objectContaining({
        kind: "memory_updated",
        payload: expect.objectContaining({ addedLines: 1, removedLines: 0 }),
      }),
      expect.objectContaining({ sessionId: "s2", launchId: "l2" }),
    );
    await tracker.finishTurn("bot_1", { sessionId: "s2", launchId: "l2" });
    expect(emitBotAuditEvent).toHaveBeenCalledTimes(2);
  });

  it("ignores symlinked memory.md and suppresses standalone experience-only changes without calling PII", async () => {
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
    expect(after.memoryHash).toBeNull();

    const filterWithResult = vi.fn();
    const pii: PiiProxy = { hasEnabledFilters: () => true, filterWithResult, local: vi.fn() };

    const payload = await buildBotMemoryUpdatePayload({ botId: "bot_1", before, after, pii });
    expect(payload).toBeNull();
    expect(filterWithResult).not.toHaveBeenCalled();
  });

  it("scrubs secrets from experiences/*.md filenames and closes all 3 PII fail-open gaps", async () => {
    const dir = makeWorkdir();
    fs.mkdirSync(path.join(dir, "experiences"), { recursive: true });
    fs.writeFileSync(path.join(dir, "memory.md"), "## Facts\n\n- Base\n", "utf8");
    const before = snapshotBotMemory(dir);

    fs.writeFileSync(path.join(dir, "memory.md"), "## Facts\n\n- Base\n- Safe line\n", "utf8");
    fs.writeFileSync(path.join(dir, "experiences", "key-sk-ant-secret1234567890.md"), "body\n", "utf8");
    fs.writeFileSync(path.join(dir, "experiences", "alpha.md"), "body\n", "utf8");
    fs.writeFileSync(path.join(dir, "experiences", "beta.md"), "body\n", "utf8");
    const after = snapshotBotMemory(dir);

    // P0-1: secret token in experience filename is scrubbed even without PII filters.
    const scrubbed = await buildBotMemoryUpdatePayload({ botId: "bot_1", before, after });
    expect(JSON.stringify(scrubbed)).not.toContain("sk-ant-secret");
    expect(scrubbed?.experiences?.some((e) => e.path.includes("[redacted-token]"))).toBe(true);

    // P0-2a: hasEnabledFilters throwing fails closed with piiFiltered: true and drops all content.
    const brokenConfigPii: PiiProxy = {
      hasEnabledFilters: () => { throw new Error("PII_CONFIG_UNAVAILABLE"); },
      filterWithResult: vi.fn(),
      local: vi.fn(),
    };
    const closed = await buildBotMemoryUpdatePayload({ botId: "bot_1", before, after, pii: brokenConfigPii });
    expect(closed).toEqual({ memoryChanged: true, addedLines: 1, removedLines: 0, piiFiltered: true });

    // P0-2b: clean memory.md + PII-triggered experience filename sets piiFiltered: true and omits sections fail-closed.
    const expOnlyPii: PiiProxy = {
      hasEnabledFilters: () => true,
      filterWithResult: async (_botId, text) => ({
        text,
        triggeredFilters: text.includes("alpha.md") ? [{ id: "exp", name: "Exp" }] : [],
      }),
      local: vi.fn(),
    };
    const mixed = await buildBotMemoryUpdatePayload({ botId: "bot_1", before, after, pii: expOnlyPii });
    expect(mixed?.piiFiltered).toBe(true);
    expect(mixed?.sections).toBeUndefined();
    expect(mixed?.experiences?.map((e) => e.path)).not.toContain("experiences/alpha.md");

    // P0-2c: cross-entry multi-line rule triggering only on joinedNames fails closed and hides all filenames.
    const crossEntryPii: PiiProxy = {
      hasEnabledFilters: () => true,
      filterWithResult: async (_botId, text) => ({
        text,
        triggeredFilters: text.includes("alpha.md") && text.includes("beta.md")
          ? [{ id: "cross", name: "CrossEntry" }]
          : [],
      }),
      local: vi.fn(),
    };
    const crossResult = await buildBotMemoryUpdatePayload({ botId: "bot_1", before, after, pii: crossEntryPii });
    expect(crossResult?.piiFiltered).toBe(true);
    expect(crossResult?.experiences).toBeUndefined();
  });

  it("avoids false deletions in >=65 experience dirs, ignores binary NUL memory.md, supports linear diff fallback, and respects isStopping", async () => {
    const dir = makeWorkdir();
    const expDir = path.join(dir, "experiences");
    fs.mkdirSync(expDir, { recursive: true });
    for (let i = 1; i <= 65; i += 1) {
      fs.writeFileSync(path.join(expDir, `item-${String(i).padStart(3, "0")}.md`), `v1-${i}\n`, "utf8");
    }
    const before = snapshotBotMemory(dir);
    fs.writeFileSync(path.join(expDir, "item-000-new.md"), "brand new\n", "utf8");
    // Binary NUL memory.md must be ignored cleanly rather than emitting corrupt diff.
    fs.writeFileSync(path.join(dir, "memory.md"), Buffer.from([0x23, 0x23, 0x20, 0x00, 0xff]));
    const afterBinary = snapshotBotMemory(dir);
    expect(afterBinary.memoryHash).toBeNull();
    expect(await buildBotMemoryUpdatePayload({ botId: "bot_1", before, after: afterBinary })).toBeNull();

    // Real memory.md edit with >=65 experiences reports only the newly added experience (no false deletions).
    fs.writeFileSync(path.join(dir, "memory.md"), "## Rules\n\n- Added rule\n", "utf8");
    const after = snapshotBotMemory(dir);
    const payload = await buildBotMemoryUpdatePayload({ botId: "bot_1", before, after });
    expect(payload).toEqual({
      memoryChanged: true,
      addedLines: 1,
      removedLines: 0,
      sections: [{ section: "Rules", changes: [{ op: "added", text: "- Added rule" }] }],
      experiences: [{ path: "experiences/item-000-new.md", op: "added" }],
    });

    // Linear fallback diff when LCS cell budget is exceeded.
    const b2 = { memoryHash: "h1", memoryText: "## Rules\n- a\n- b\n- c\n", experiences: new Map() };
    const a2 = { memoryHash: "h2", memoryText: "## Rules\n- a\n- d\n- c\n", experiences: new Map() };
    const fallback = await buildBotMemoryUpdatePayload({ botId: "bot_1", before: b2, after: a2, maxLcsCells: 0 });
    expect(fallback?.sections).toEqual([
      { section: "Rules", changes: [{ op: "removed", text: "- b" }, { op: "added", text: "- d" }] },
    ]);

    // Post-await isStopping guard suppresses emit during shutdown.
    let stopping = false;
    const emitBotAuditEvent = vi.fn();
    const dir2 = makeWorkdir();
    fs.writeFileSync(path.join(dir2, "memory.md"), "## Rules\n- v1\n", "utf8");
    const tracker = createMemoryTurnTracker({
      workdirFor: () => dir2,
      emitBotAuditEvent,
      isStopping: () => stopping,
      pii: {
        hasEnabledFilters: () => true,
        filterWithResult: async (_botId, text) => {
          stopping = true;
          return { text, triggeredFilters: [] };
        },
        local: vi.fn(),
      },
    });
    tracker.beginTurn("bot_1");
    fs.writeFileSync(path.join(dir2, "memory.md"), "## Rules\n- v2\n", "utf8");
    await tracker.finishTurn("bot_1");
    expect(emitBotAuditEvent).not.toHaveBeenCalled();
  });

  it("drains an in-flight delayed-PII checkpoint before finishTurn resolves so clearAgent cannot drop S0->S1", async () => {
    const dir = makeWorkdir();
    fs.writeFileSync(path.join(dir, "memory.md"), "## Rules\n- S0\n", "utf8");
    const emitBotAuditEvent = vi.fn();
    let releasePii!: () => void;
    const piiGate = new Promise<void>((resolve) => { releasePii = resolve; });
    const tracker = createMemoryTurnTracker({
      workdirFor: () => dir,
      emitBotAuditEvent,
      pii: {
        hasEnabledFilters: () => true,
        filterWithResult: async (_botId, text) => {
          await piiGate;
          return { text, triggeredFilters: [] };
        },
        local: vi.fn(),
      },
    });

    tracker.beginTurn("bot_1");
    fs.writeFileSync(path.join(dir, "memory.md"), "## Rules\n- S0\n- S1\n", "utf8");
    const checkpointPromise = tracker.checkpointTurn("bot_1");
    let finishResolved = false;
    const finishPromise = tracker.finishTurn("bot_1").then(() => {
      finishResolved = true;
      tracker.clearAgent("bot_1");
    });

    await Promise.resolve();
    expect(finishResolved).toBe(false);
    expect(emitBotAuditEvent).not.toHaveBeenCalled();

    releasePii();
    await Promise.all([checkpointPromise, finishPromise]);

    expect(finishResolved).toBe(true);
    expect(emitBotAuditEvent).toHaveBeenCalledTimes(1);
    expect(emitBotAuditEvent.mock.calls[0]?.[1]).toMatchObject({
      kind: "memory_updated",
      payload: {
        addedLines: 1,
        sections: [{ section: "Rules", changes: [{ op: "added", text: "- S1" }] }],
      },
    });
  });

  it("serializes concurrent S0->S1 and S1->S2 flushes in strict incremental order", async () => {
    const dir = makeWorkdir();
    fs.writeFileSync(path.join(dir, "memory.md"), "## Rules\n- S0\n", "utf8");
    const emitBotAuditEvent = vi.fn();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let calls = 0;
    const tracker = createMemoryTurnTracker({
      workdirFor: () => dir,
      emitBotAuditEvent,
      pii: {
        hasEnabledFilters: () => true,
        filterWithResult: async (_botId, text) => {
          calls += 1;
          if (calls === 1) await firstGate;
          return { text, triggeredFilters: [] };
        },
        local: vi.fn(),
      },
    });

    tracker.beginTurn("bot_1");
    fs.writeFileSync(path.join(dir, "memory.md"), "## Rules\n- S0\n- S1\n", "utf8");
    const p1 = tracker.checkpointTurn("bot_1");
    fs.writeFileSync(path.join(dir, "memory.md"), "## Rules\n- S0\n- S1\n- S2\n", "utf8");
    const p2 = tracker.finishTurn("bot_1");

    await Promise.resolve();
    expect(emitBotAuditEvent).not.toHaveBeenCalled();

    releaseFirst();
    await Promise.all([p1, p2]);

    expect(emitBotAuditEvent).toHaveBeenCalledTimes(2);
    expect(emitBotAuditEvent.mock.calls[0]?.[1]).toMatchObject({
      kind: "memory_updated",
      payload: { sections: [{ section: "Rules", changes: [{ op: "added", text: "- S1" }] }] },
    });
    expect(emitBotAuditEvent.mock.calls[1]?.[1]).toMatchObject({
      kind: "memory_updated",
      payload: { sections: [{ section: "Rules", changes: [{ op: "added", text: "- S2" }] }] },
    });
  });

  it("reuses stat-cached hashes for aged experiences/*.md, skips experiences/ when memory.md is unchanged, and catches edits and symlink swaps", async () => {
    const dir = makeWorkdir();
    const expDir = path.join(dir, "experiences");
    fs.mkdirSync(expDir, { recursive: true });
    fs.writeFileSync(path.join(dir, "memory.md"), "## Rules\n\n- Base\n", "utf8");
    const agedPath = path.join(expDir, "aged.md");
    fs.writeFileSync(agedPath, "aged v1\n", "utf8");

    const emitBotAuditEvent = vi.fn();
    const tracker = createMemoryTurnTracker({ workdirFor: () => dir, emitBotAuditEvent });

    // Advance wall clock +10s so BOTH mtimeNs and ctimeNs on aged.md are genuinely aged (>= 10s old)
    const realNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(realNow + 10_000);
    const openSpy = vi.spyOn(fs, "openSync");
    try {
      // Turn 1 populates stat cache for aged.md (1 open on beginTurn, 0 opens on unchanged finishTurn)
      tracker.beginTurn("bot_1");
      await tracker.finishTurn("bot_1");
      expect(emitBotAuditEvent).not.toHaveBeenCalled();
      expect(openSpy.mock.calls.filter(([p]) => String(p) === agedPath)).toHaveLength(1);

      // Turn 2 with unchanged memory.md must hit the stat cache on beginTurn and skip experiences/ on checkpointTurn+finishTurn (0 opens)
      openSpy.mockClear();
      tracker.beginTurn("bot_1");
      await tracker.checkpointTurn("bot_1");
      await tracker.finishTurn("bot_1");
      expect(openSpy.mock.calls.filter(([p]) => String(p) === agedPath)).toHaveLength(0);
    } finally {
      openSpy.mockRestore();
      nowSpy.mockRestore();
    }

    // Turn 2b: fresh same-tick edits are still detected (never cached while fresh)
    const freshPath = path.join(expDir, "fresh.md");
    fs.writeFileSync(freshPath, "aaaa\n", "utf8");
    tracker.beginTurn("bot_1");
    fs.writeFileSync(freshPath, "bbbb\n", "utf8");
    await tracker.checkpointTurn("bot_1");
    expect(emitBotAuditEvent).not.toHaveBeenCalled();
    fs.writeFileSync(path.join(dir, "memory.md"), "## Rules\n\n- Base\n- FreshSameTick\n", "utf8");
    await tracker.finishTurn("bot_1");
    expect(emitBotAuditEvent).toHaveBeenCalledTimes(1);
    expect(emitBotAuditEvent.mock.calls[0]?.[1]).toMatchObject({
      kind: "memory_updated",
      payload: {
        experiences: [{ path: "experiences/fresh.md", op: "modified" }],
      },
    });

    // Turn 3: editing cached aged.md + memory.md invalidates cache and detects the modification
    tracker.beginTurn("bot_1");
    fs.writeFileSync(agedPath, "aged v2\n", "utf8");
    fs.writeFileSync(path.join(dir, "memory.md"), "## Rules\n\n- Base\n- FreshSameTick\n- Updated\n", "utf8");
    await tracker.finishTurn("bot_1");
    expect(emitBotAuditEvent).toHaveBeenCalledTimes(2);
    expect(emitBotAuditEvent.mock.calls[1]?.[1]).toMatchObject({
      kind: "memory_updated",
      payload: {
        experiences: [{ path: "experiences/aged.md", op: "modified" }],
      },
    });

    // Turn 4: replacing a cached file with a symlink invalidates cache and reports deletion
    const laterSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_000);
    try {
      tracker.beginTurn("bot_1");
    } finally {
      laterSpy.mockRestore();
    }
    const targetPath = path.join(dir, "outside.txt");
    fs.writeFileSync(targetPath, "outside\n", "utf8");
    fs.rmSync(agedPath);
    fs.symlinkSync(targetPath, agedPath);
    fs.writeFileSync(path.join(dir, "memory.md"), "## Rules\n\n- Base\n- FreshSameTick\n- Updated\n- Symlink\n", "utf8");
    await tracker.finishTurn("bot_1");
    expect(emitBotAuditEvent).toHaveBeenCalledTimes(3);
    expect(emitBotAuditEvent.mock.calls[2]?.[1]).toMatchObject({
      kind: "memory_updated",
      payload: {
        experiences: [{ path: "experiences/aged.md", op: "deleted" }],
      },
    });
  });

  it("refuses to cache experience stats with an old mtime but fresh ctime (cp -p / tar guard)", async () => {
    const nowNs = 1_800_000_000_123_456_789n;
    const oldSubsec = nowNs - 3_600_000_000_000n;
    const freshSubsec = nowNs - 5_000_000n;

    // Old mtime + fresh ctime must NOT be cached
    expect(isCacheableExperienceStat({ mtimeNs: oldSubsec, ctimeNs: freshSubsec }, nowNs)).toBe(false);
    // Fresh mtime + old ctime must NOT be cached
    expect(isCacheableExperienceStat({ mtimeNs: freshSubsec, ctimeNs: oldSubsec }, nowNs)).toBe(false);
    // Both old sub-second timestamps (>= 50ms) are cacheable
    expect(isCacheableExperienceStat({ mtimeNs: oldSubsec, ctimeNs: oldSubsec }, nowNs)).toBe(true);
    // Coarse 1s-aligned timestamps require >= 2s age on both mtime and ctime
    const coarseNow = 1_800_000_000_500_000_000n;
    const coarseHalfSec = 1_800_000_000_000_000_000n;
    const coarseThreeSec = 1_799_999_997_000_000_000n;
    expect(isCacheableExperienceStat({ mtimeNs: coarseThreeSec, ctimeNs: coarseHalfSec }, coarseNow)).toBe(false);
    expect(isCacheableExperienceStat({ mtimeNs: coarseThreeSec, ctimeNs: coarseThreeSec }, coarseNow)).toBe(true);

    // End-to-end: same-size overwrite preserving an old mtime (cp -p) with fresh ctime is detected
    const dir = makeWorkdir();
    const expDir = path.join(dir, "experiences");
    fs.mkdirSync(expDir, { recursive: true });
    fs.writeFileSync(path.join(dir, "memory.md"), "## Rules\n\n- Base\n", "utf8");
    const preservedPath = path.join(expDir, "preserved.md");
    const oldTime = new Date(Date.now() - 3_600_000);
    fs.writeFileSync(preservedPath, "aaaa\n", "utf8");
    fs.utimesSync(preservedPath, oldTime, oldTime);

    const emitBotAuditEvent = vi.fn();
    const tracker = createMemoryTurnTracker({ workdirFor: () => dir, emitBotAuditEvent });
    tracker.beginTurn("bot_1");
    fs.writeFileSync(preservedPath, "bbbb\n", "utf8");
    fs.utimesSync(preservedPath, oldTime, oldTime);
    fs.writeFileSync(path.join(dir, "memory.md"), "## Rules\n\n- Base\n- PreservedEdit\n", "utf8");
    await tracker.finishTurn("bot_1");
    expect(emitBotAuditEvent).toHaveBeenCalledTimes(1);
    expect(emitBotAuditEvent.mock.calls[0]?.[1]).toMatchObject({
      kind: "memory_updated",
      payload: {
        experiences: [{ path: "experiences/preserved.md", op: "modified" }],
      },
    });
  });

  it("reuses finishTurn stat size with zero extra IO, preserves mid-turn checkpoint changes, detects >64 KiB tail growth, and stays fail-open", async () => {
    const dir = makeWorkdir();
    const memPath = path.join(dir, "memory.md");
    const observations: Array<{ agentId: string; changed: boolean; sizeBytes: number | null; sessionClosing?: boolean }> = [];
    let throwOnObserve = false;
    const emitBotAuditEvent = vi.fn();
    const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const tracker = createMemoryTurnTracker({
      workdirFor: () => dir,
      emitBotAuditEvent,
      log: log as never,
      onMemoryObserved: (agentId, obs) => {
        observations.push({ agentId, ...obs });
        if (throwOnObserve) throw new Error("observer boom");
      },
    });

    // 1. Created > 32 KiB during turn fires changed: true with exact stat byte size.
    tracker.beginTurn("bot_1");
    const content35k = `## Rules\n\n- ${"a".repeat(35 * 1024)}\n`;
    const expected35k = Buffer.byteLength(content35k, "utf8");
    fs.writeFileSync(memPath, content35k, "utf8");
    await tracker.finishTurn("bot_1");
    expect(observations[0]).toEqual({
      agentId: "bot_1",
      changed: true,
      sizeBytes: expected35k,
      sessionClosing: false,
    });

    // 2. Unchanged > 32 KiB opens memory.md only once per finishTurn (zero extra stat/open IO) and reports changed: false.
    const openSpy = vi.spyOn(fs, "openSync");
    const lstatSpy = vi.spyOn(fs, "lstatSync");
    try {
      tracker.beginTurn("bot_1");
      openSpy.mockClear();
      lstatSpy.mockClear();
      await tracker.finishTurn("bot_1");
      expect(openSpy.mock.calls.filter(([p]) => String(p) === memPath)).toHaveLength(1);
      expect(lstatSpy.mock.calls.filter(([p]) => String(p) === memPath)).toHaveLength(1);
    } finally {
      openSpy.mockRestore();
      lstatSpy.mockRestore();
    }
    expect(observations[1]).toEqual({
      agentId: "bot_1",
      changed: false,
      sizeBytes: expected35k,
      sessionClosing: false,
    });

    // 3. Mid-turn checkpointTurn edit followed by unchanged finishTurn still reports changed: true.
    tracker.beginTurn("bot_1");
    const content36k = `${content35k}- mid-turn\n`;
    fs.writeFileSync(memPath, content36k, "utf8");
    await tracker.checkpointTurn("bot_1");
    expect(observations).toHaveLength(2);
    await tracker.finishTurn("bot_1");
    expect(observations[2]).toEqual({
      agentId: "bot_1",
      changed: true,
      sizeBytes: Buffer.byteLength(content36k, "utf8"),
      sessionClosing: false,
    });

    // 4. Tail append beyond MAX_MEMORY_READ_BYTES (64 KiB) still detects changed: true with exact stat.size.
    const base70k = `## Rules\n\n- ${"b".repeat(70 * 1024)}\n`;
    fs.writeFileSync(memPath, base70k, "utf8");
    tracker.beginTurn("bot_1");
    const grown75k = `${base70k}- ${"c".repeat(5 * 1024)}\n`;
    fs.writeFileSync(memPath, grown75k, "utf8");
    await tracker.checkpointTurn("bot_1");
    await tracker.finishTurn("bot_1", { sessionClosing: true });
    expect(observations[3]).toEqual({
      agentId: "bot_1",
      changed: true,
      sizeBytes: Buffer.byteLength(grown75k, "utf8"),
      sessionClosing: true,
    });

    // 5. Deleting memory.md reports sizeBytes: null; throwing observer stays fail-open.
    throwOnObserve = true;
    tracker.beginTurn("bot_1");
    fs.rmSync(memPath);
    await tracker.finishTurn("bot_1");
    expect(observations[4]).toEqual({
      agentId: "bot_1",
      changed: true,
      sizeBytes: null,
      sessionClosing: false,
    });
    expect(log.debug).toHaveBeenCalledWith(
      "memory size observation failed",
      expect.objectContaining({ agentId: "bot_1" }),
    );

    // 6. clearAgent clears turnMemoryChanged so a prior mid-turn edit cannot leak across turns.
    throwOnObserve = false;
    fs.writeFileSync(memPath, content35k, "utf8");
    tracker.beginTurn("bot_1");
    fs.writeFileSync(memPath, content36k, "utf8");
    await tracker.checkpointTurn("bot_1");
    tracker.clearAgent("bot_1");
    tracker.beginTurn("bot_1");
    await tracker.finishTurn("bot_1");
    expect(observations[5]).toEqual({
      agentId: "bot_1",
      changed: false,
      sizeBytes: Buffer.byteLength(content36k, "utf8"),
      sessionClosing: false,
    });

    // 7. workdirFor throwing on finishTurn clears turn state fail-open and logs debug.
    let failWorkdir = false;
    const flakyTracker = createMemoryTurnTracker({
      workdirFor: () => {
        if (failWorkdir) throw new Error("workdir unavailable");
        return dir;
      },
      emitBotAuditEvent,
      log: log as never,
      onMemoryObserved: vi.fn(),
    });
    flakyTracker.beginTurn("bot_2");
    failWorkdir = true;
    await flakyTracker.finishTurn("bot_2");
    expect(log.debug).toHaveBeenCalledWith(
      "memory turn diff snapshot failed",
      expect.objectContaining({ agentId: "bot_2" }),
    );

    // 8. fenceReminder mid-PII-await marks observation sessionClosing: true without dropping memory_updated audit.
    let releasePii!: () => void;
    const piiGate = new Promise<void>((resolve) => { releasePii = resolve; });
    const fencedObs: Array<{ changed: boolean; sizeBytes: number | null; sessionClosing?: boolean }> = [];
    const fencedAudit = vi.fn();
    const fencedTracker = createMemoryTurnTracker({
      workdirFor: () => dir,
      emitBotAuditEvent: fencedAudit,
      onMemoryObserved: (_agentId, obs) => { fencedObs.push(obs); },
      pii: {
        hasEnabledFilters: () => true,
        filterWithResult: async (_botId, text) => {
          await piiGate;
          return { text, triggeredFilters: [] };
        },
        local: vi.fn(),
      },
    });
    fs.writeFileSync(memPath, content35k, "utf8");
    fencedTracker.beginTurn("bot_fence");
    fs.writeFileSync(memPath, content36k, "utf8");
    const pendingFinish = fencedTracker.finishTurn("bot_fence");
    fencedTracker.fenceReminder("bot_fence");
    releasePii();
    await pendingFinish;
    expect(fencedAudit).toHaveBeenCalledTimes(1);
    expect(fencedObs).toEqual([{
      changed: true,
      sizeBytes: Buffer.byteLength(content36k, "utf8"),
      sessionClosing: true,
    }]);
  });
});
