import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalClonesError, LocalClonesStore } from "./store.js";

const tmpDirs: string[] = [];

function makeStateDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-clones-store-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("LocalClonesStore (lazy persistent JSONL + offset index)", () => {
  it("stays lazy at startup (0 files created/read) and persists history across restarts while never reusing historical handles", () => {
    const stateDir = makeStateDir();
    const store1 = new LocalClonesStore(stateDir);
    expect(fs.readdirSync(stateDir)).toHaveLength(0);

    const c1 = store1.createClone("bot-1", "Elwira#8700", "Check logs");
    expect(c1.handle).toMatch(/^Elwira#8700#\d{4}$/);

    const root = store1.appendMessage("bot-1", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: null,
      text: "Task: inspect logs",
    });
    expect(root.message.seq).toBe("#1");

    const reply = store1.appendMessage("bot-1", {
      senderHandle: c1.handle,
      isMain: false,
      mainHandle: "Elwira#8700",
      threadSeq: 1,
      text: "Done @Elwira#8700",
    });
    expect(reply.message.seq).toBe("#2");
    expect(reply.message.channel).toBe("/.local/clones/#1");
    expect(reply.wakeTargets).toEqual(["Elwira#8700"]);

    // Even when a clone omits @Elwira#8700 in its thread reply, main bot is still woken.
    const unmentionedReply = store1.appendMessage("bot-1", {
      senderHandle: c1.handle,
      isMain: false,
      mainHandle: "Elwira#8700",
      threadSeq: 1,
      text: "Follow-up without explicit mention",
    });
    expect(unmentionedReply.wakeTargets).toEqual(["Elwira#8700"]);

    // Deleting clone or closing store keeps persistent JSONL history intact.
    store1.deleteClone("bot-1", c1.handle);
    store1.closeAll();

    // Restart with a brand-new store instance: history reloads lazily on read,
    // and main bot's read waterline is seeded to historical seq (no spurious 409 or ancient replay).
    const store2 = new LocalClonesStore(stateDir);
    const rootPage = store2.readHistory("bot-1", { threadSeq: null });
    expect(rootPage.items.map((m) => m.content.text)).toEqual(["Task: inspect logs"]);
    expect(store2.checkAlignment("bot-1", "Elwira#8700", null, true).blocked).toBe(false);
    expect(store2.checkAlignment("bot-1", "Elwira#8700", 1, true).blocked).toBe(false);
    expect(store2.issueUnreadBatch("bot-1", "Elwira#8700", { isMain: true }).messages).toHaveLength(0);
    const threadPage = store2.readHistory("bot-1", { threadSeq: 1 });
    expect(threadPage.items.map((m) => m.content.text)).toEqual([
      "Done @Elwira#8700",
      "Follow-up without explicit mention",
    ]);

    // Active clones are ephemeral across restart, but historical handle is still marked used.
    expect(store2.listClones("bot-1")).toHaveLength(0);
    for (let i = 0; i < 4; i += 1) {
      const next = store2.createClone("bot-1", "Elwira#8700", `Task ${i}`);
      expect(next.handle).not.toBe(c1.handle);
    }

    // Only wipeAgent (bot:removed) removes the persisted JSONL file.
    store2.wipeAgent("bot-1");
    expect(fs.existsSync(path.join(stateDir, "bot-1.jsonl"))).toBe(false);
  });

  it("enforces thread-scoped clone unread isolation (P0-1 regression)", () => {
    const store = new LocalClonesStore(makeStateDir());
    const cloneA = store.createClone("bot-1", "Elwira#8700", "Task A");
    const cloneB = store.createClone("bot-1", "Elwira#8700", "Task B");

    // Two root threads: #1 (for A) and #2 (for B)
    store.appendMessage("bot-1", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: null,
      text: "Thread A root",
    });
    store.appendMessage("bot-1", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: null,
      text: "Thread B root",
    });

    // Mention Clone A in #1, Clone B in #2
    store.appendMessage("bot-1", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: 1,
      text: `@${cloneA.handle} secret work A`,
    });
    store.appendMessage("bot-1", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: 2,
      text: `@${cloneB.handle} secret work B`,
    });

    const batchA = store.issueUnreadBatch("bot-1", cloneA.handle, { isMain: false });
    expect(batchA.messages.map((m) => m.content.text)).toEqual([`@${cloneA.handle} secret work A`]);
    expect(batchA.messages.every((m) => m.channel === "/.local/clones/#1")).toBe(true);

    const batchB = store.issueUnreadBatch("bot-1", cloneB.handle, { isMain: false });
    expect(batchB.messages.map((m) => m.content.text)).toEqual([`@${cloneB.handle} secret work B`]);
    expect(batchB.messages.every((m) => m.channel === "/.local/clones/#2")).toBe(true);
  });

  it("caps consecutive clone-to-clone turns even with @everyone and across @system pause notices (P1-11 & P2-1)", () => {
    const store = new LocalClonesStore(makeStateDir(), { maxConsecutiveCloneTurns: 3 });
    const c1 = store.createClone("bot-1", "Elwira#8700", "A");
    const c2 = store.createClone("bot-1", "Elwira#8700", "B");

    store.appendMessage("bot-1", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: null,
      text: "Root",
    });

    // Turn 1 & 2: clones bounce normally
    const t1 = store.appendMessage("bot-1", {
      senderHandle: c1.handle,
      isMain: false,
      mainHandle: "Elwira#8700",
      threadSeq: 1,
      text: `@${c2.handle} ping 1`,
    });
    expect(t1.wakeTargets).toEqual([c2.handle]);
    expect(t1.circuitBreakerNotice).toBeUndefined();

    const t2 = store.appendMessage("bot-1", {
      senderHandle: c2.handle,
      isMain: false,
      mainHandle: "Elwira#8700",
      threadSeq: 1,
      text: `@${c1.handle} pong 2`,
    });
    expect(t2.wakeTargets).toEqual([c1.handle]);

    // Turn 3 with @everyone MUST still trip the circuit breaker (not bypassed by waking main)
    const t3 = store.appendMessage("bot-1", {
      senderHandle: c1.handle,
      isMain: false,
      mainHandle: "Elwira#8700",
      threadSeq: 1,
      text: "@everyone ping 3",
    });
    expect(t3.circuitBreakerNotice).toBeDefined();
    expect(t3.wakeTargets).toEqual(["Elwira#8700"]);

    // Turn 4 after @system pause notice MUST stay tripped until main speaks (P2-1)
    const t4 = store.appendMessage("bot-1", {
      senderHandle: c2.handle,
      isMain: false,
      mainHandle: "Elwira#8700",
      threadSeq: 1,
      text: `@${c1.handle} trying to resume without main`,
    });
    expect(t4.circuitBreakerNotice).toBeDefined();
    expect(t4.wakeTargets).toEqual(["Elwira#8700"]);

    // Main speaks -> streak resets
    store.appendMessage("bot-1", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: 1,
      text: `@${c1.handle} continue`,
    });
    const t5 = store.appendMessage("bot-1", {
      senderHandle: c1.handle,
      isMain: false,
      mainHandle: "Elwira#8700",
      threadSeq: 1,
      text: `@${c2.handle} resumed`,
    });
    expect(t5.circuitBreakerNotice).toBeUndefined();
    expect(t5.wakeTargets).toEqual([c2.handle]);
  });

  it("supports cumulative local beacons, 409 alignment checks, and inbox pull waterline advancement", () => {
    const store = new LocalClonesStore(makeStateDir());
    const c1 = store.createClone("bot-1", "Elwira#8700", "Worker");

    store.appendMessage("bot-1", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: null,
      text: "Root",
    });
    store.appendMessage("bot-1", {
      senderHandle: c1.handle,
      isMain: false,
      mainHandle: "Elwira#8700",
      threadSeq: 1,
      text: "@Elwira#8700 first update",
    });

    // Main has unread in #1 -> alignment blocked
    expect(store.checkAlignment("bot-1", "Elwira#8700", 1, true).blocked).toBe(true);

    const b1 = store.issueUnreadBatch("bot-1", "Elwira#8700", { isMain: true });
    expect(b1.ackBeaconId).toMatch(/^l[0-9a-f]{3}$/);
    b1.commitDelivery();

    // Second message arrives -> new beacon cumulatively covers both
    store.appendMessage("bot-1", {
      senderHandle: c1.handle,
      isMain: false,
      mainHandle: "Elwira#8700",
      threadSeq: 1,
      text: "@Elwira#8700 second update",
    });
    const b2 = store.issueUnreadBatch("bot-1", "Elwira#8700", { isMain: true });
    expect(b2.messages).toHaveLength(1);
    expect(b2.messages[0]!.content.text).toBe("@Elwira#8700 second update");
    expect(b2.ackBeaconId).toBeTruthy();

    // Acking b2 clears both b1 and b2 and satisfies alignment
    expect(store.ackBeacon("bot-1", "Elwira#8700", b2.ackBeaconId!, true)).toBeTruthy();
    expect(store.hasLocalBeacon("bot-1", "Elwira#8700", b1.ackBeaconId!, true)).toBe(false);
    expect(store.checkAlignment("bot-1", "Elwira#8700", 1, true).blocked).toBe(false);

    // Clone sending to root /.local/clones (which it did not join) must NOT deadlock with 409
    expect(store.checkAlignment("bot-1", c1.handle, null, false).blocked).toBe(false);

    // CJK punctuation, CJK-adjacent, comma-separated, and 5-digit discriminator mentions all wake properly
    const cjkWake = store.appendMessage("bot-1", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: 1,
      // cjk-fixture
      text: `请@${c1.handle}看一下`,
    });
    expect(cjkWake.wakeTargets).toEqual([c1.handle]);

    const c2 = store.createClone("bot-1", "Elwira#8700", "Born later");
    // Newly created clone must NOT replay pre-birth messages or hit 409 on them
    store.appendMessage("bot-1", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: null,
      text: `@${c1.handle},@${c2.handle} new root task`,
    });
    const c2Batch = store.issueUnreadBatch("bot-1", c2.handle, { isMain: false });
    expect(c2Batch.messages).toHaveLength(1);
    expect(c2Batch.messages[0]!.content.text).toContain("new root task");
    expect(store.checkAlignment("bot-1", c2.handle, null, false).unreadCount).toBe(1);
    store.ackBeacon("bot-1", c2.handle, c2Batch.ackBeaconId!, false);
    expect(store.checkAlignment("bot-1", c2.handle, null, false).blocked).toBe(false);

    // Widened 5-digit discriminator handles parse; email addresses do not
    const c5 = store.createClone("bot-5", "Bot#12345", "Widened");
    const w5 = store.appendMessage("bot-5", {
      senderHandle: "Bot#12345",
      isMain: true,
      mainHandle: "Bot#12345",
      threadSeq: null,
      text: `foo@${c5.handle} vs @${c5.handle} ok`,
    });
    expect(w5.wakeTargets).toEqual([c5.handle]);
  });

  it("enforces maxClonesPerAgent, UTF-8/byte compaction, crash recovery, circuit-breaker cloneThreads guard, and inline byte cap", () => {
    const dir = makeStateDir();
    const store = new LocalClonesStore(dir, {
      maxClonesPerAgent: 2,
      maxMessagesPerAgent: 10,
      maxFileBytes: 1800,
      maxConsecutiveCloneTurns: 2,
    });
    const c1 = store.createClone("bot-1", "Elwira#8700", "One");
    const c2 = store.createClone("bot-1", "Elwira#8700", "Two");
    expect(() => store.createClone("bot-1", "Elwira#8700", "Three")).toThrow(LocalClonesError);

    // Multi-byte UTF-8 (CJK + emoji) messages triggering byte compaction
    for (let i = 1; i <= 15; i += 1) {
      store.appendMessage("bot-1", {
        senderHandle: "Elwira#8700",
        isMain: true,
        mainHandle: "Elwira#8700",
        threadSeq: null,
        // cjk-fixture
        text: `中文消息🔥-${i}-${"甲".repeat(40)}`,
      });
    }
    const page = store.readHistory("bot-1", { threadSeq: null, limit: 50 });
    expect(page.items.length).toBeLessThanOrEqual(10);
    // cjk-fixture
    expect(page.items.at(-1)!.content.text).toContain("中文消息🔥-15-");

    // Crash recovery: append a truncated trailing JSONL line and reload
    const jsonlPath = path.join(dir, "bot-1.jsonl");
    fs.appendFileSync(jsonlPath, '{"seq":999,"threadSeq":null,"sender":"@Elwira#8700","text":"trunc');
    const reloaded = new LocalClonesStore(dir, { maxConsecutiveCloneTurns: 2 });
    const afterRecovery = reloaded.readHistory("bot-1", { threadSeq: null, limit: 50 });
    // cjk-fixture
    expect(afterRecovery.items.at(-1)!.content.text).toContain("中文消息🔥-15-");
    // Appending after recovery keeps byte offsets intact
    const next = reloaded.appendMessage("bot-1", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: null,
      text: "post-recovery-ok",
    });
    expect(reloaded.readHistory("bot-1", { threadSeq: null, limit: 1 }).items[0]!.content.text).toBe("post-recovery-ok");
    expect(next.message.seq).toBe("#16");

    // P2-5: Tripped circuit breaker must NOT register unjoined sibling clone in cloneThreads
    const a = reloaded.createClone("bot-cb", "Elwira#8700", "A");
    const b = reloaded.createClone("bot-cb", "Elwira#8700", "B");
    const opener = reloaded.appendMessage("bot-cb", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: null,
      text: "Thread root",
    });
    const rootSeq = Number(opener.message.seq.slice(1));
    reloaded.appendMessage("bot-cb", {
      senderHandle: a.handle,
      isMain: false,
      mainHandle: "Elwira#8700",
      threadSeq: rootSeq,
      text: `@${a.handle} self step 1`,
    });
    const tripped = reloaded.appendMessage("bot-cb", {
      senderHandle: a.handle,
      isMain: false,
      mainHandle: "Elwira#8700",
      threadSeq: rootSeq,
      text: `@${b.handle} ping b on tripped turn`,
    });
    expect(tripped.circuitBreakerNotice).toBeDefined();
    expect(tripped.wakeTargets).toEqual(["Elwira#8700"]);
    // Clone B was never joined to rootSeq because breaker tripped
    expect(reloaded.pullInbox("bot-cb", b.handle, { isMain: false }).messages).toHaveLength(0);

    // P2-4: issueUnreadBatch enforces maxBytes budget without over-consuming unseen messages
    const bigStore = new LocalClonesStore(makeStateDir());
    const cBig = bigStore.createClone("bot-big", "Elwira#8700", "Big");
    for (let i = 1; i <= 5; i += 1) {
      bigStore.appendMessage("bot-big", {
        senderHandle: "Elwira#8700",
        isMain: true,
        mainHandle: "Elwira#8700",
        threadSeq: null,
        text: `@${cBig.handle} ${"x".repeat(400)}-${i}`,
      });
    }
    const capped = bigStore.issueUnreadBatch("bot-big", cBig.handle, { isMain: false, max: 20, maxBytes: 1000 });
    expect(capped.messages.length).toBeGreaterThanOrEqual(1);
    expect(capped.messages.length).toBeLessThan(5);
    expect(capped.hasMore).toBe(true);
    capped.commitDelivery();
    // Remaining unread messages are still deliverable on next batch
    const rest = bigStore.issueUnreadBatch("bot-big", cBig.handle, { isMain: false, max: 20, maxBytes: 32 * 1024 });
    expect(rest.messages.length).toBe(5 - capped.messages.length);
  });

  it("persists non-deleted clones + externalSessionId lazily across restart, rehydrates as idle without replaying old msgs, and cleans up on delete/wipe", () => {
    const dir = makeStateDir();
    const store1 = new LocalClonesStore(dir, { maxClonesPerAgent: 2 });
    const c1 = store1.createClone("bot-p", "Elwira#8700", "Persist me");
    store1.setCloneExternalSessionId("bot-p", c1.handle, "sess-persisted-1");
    store1.setCloneStatus("bot-p", c1.handle, "working");

    store1.appendMessage("bot-p", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: null,
      text: "Historical root",
    });
    store1.appendMessage("bot-p", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: 1,
      text: `@${c1.handle} pre-restart work`,
    });
    expect(fs.existsSync(path.join(dir, "bot-p.clones.json"))).toBe(true);
    store1.closeAll();

    // Restart: 0 reads at boot, lazily rehydrates persisted clone as idle with externalSessionId intact
    const store2 = new LocalClonesStore(dir, { maxClonesPerAgent: 2 });
    const loaded = store2.getClone("bot-p", c1.handle);
    expect(loaded).toMatchObject({
      handle: c1.handle,
      purpose: "Persist me",
      status: "idle",
      externalSessionId: "sess-persisted-1",
    });
    const members = store2.listMembers("bot-p", { handle: "Elwira#8700", name: "Elwira", online: true });
    expect(members.some((m) => m.handle === c1.handle && m.online === true && m.status?.text === "idle: Persist me")).toBe(true);
    // Persisted clone still counts toward maxClonesPerAgent
    const c2 = store2.createClone("bot-p", "Elwira#8700", "Second slot");
    expect(() => store2.createClone("bot-p", "Elwira#8700", "Overflow")).toThrow(LocalClonesError);

    // Pre-restart messages do NOT replay as unread; new @mention after restart wakes cleanly
    expect(store2.issueUnreadBatch("bot-p", c1.handle, { isMain: false }).messages).toHaveLength(0);
    const afterRestart = store2.appendMessage("bot-p", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: 1,
      text: `@${c1.handle} post-restart work`,
    });
    expect(afterRestart.wakeTargets).toEqual([c1.handle]);
    const postBatch = store2.issueUnreadBatch("bot-p", c1.handle, { isMain: false });
    expect(postBatch.messages.map((m) => m.content.text)).toEqual([`@${c1.handle} post-restart work`]);

    // Clearing externalSessionId persists null removal; deleting all clones removes .clones.json
    store2.setCloneExternalSessionId("bot-p", c1.handle, null);
    expect(store2.getClone("bot-p", c1.handle)?.externalSessionId).toBeUndefined();
    expect(store2.deleteClone("bot-p", c1.handle)?.handle).toBe(c1.handle);
    expect(store2.deleteClone("bot-p", c2.handle)?.handle).toBe(c2.handle);
    expect(fs.existsSync(path.join(dir, "bot-p.clones.json"))).toBe(false);

    // wipeAgent removes both .jsonl and .clones.json
    store2.createClone("bot-p", "Elwira#8700", "Before wipe");
    expect(fs.existsSync(path.join(dir, "bot-p.clones.json"))).toBe(true);
    store2.wipeAgent("bot-p");
    expect(fs.existsSync(path.join(dir, "bot-p.jsonl"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "bot-p.clones.json"))).toBe(false);
  });

  it("P2-3(a): recovers cleanly from corrupted, truncated, or malformed <agentId>.clones.json and persists backendId alongside externalSessionId", () => {
    const dir = makeStateDir();
    const clonesFile = path.join(dir, "bot-corrupt.clones.json");

    // 1. Truncated JSON from an unclean crash -> gracefully yields 0 clones and recovers on next write
    fs.writeFileSync(clonesFile, '[{"handle":"Elwira#8700#1234","purpose":', "utf8");
    const store1 = new LocalClonesStore(dir);
    expect(store1.listClones("bot-corrupt")).toEqual([]);
    expect(store1.getClone("bot-corrupt", "Elwira#8700#1234")).toBeNull();
    const recovered = store1.createClone("bot-corrupt", "Elwira#8700", "Recovered clone");
    store1.setCloneExternalSessionId("bot-corrupt", recovered.handle, "th_codex_9", "codex-cli");
    store1.closeAll();

    // Verify atomic overwrite restored valid JSON with backendId persisted
    const store2 = new LocalClonesStore(dir);
    expect(store2.getClone("bot-corrupt", recovered.handle)).toMatchObject({
      handle: recovered.handle,
      purpose: "Recovered clone",
      externalSessionId: "th_codex_9",
      backendId: "codex-cli",
    });
    // Clearing externalSessionId also clears backendId
    store2.setCloneExternalSessionId("bot-corrupt", recovered.handle, null);
    const cleared = store2.getClone("bot-corrupt", recovered.handle);
    expect(cleared?.externalSessionId).toBeUndefined();
    expect(cleared?.backendId).toBeUndefined();
    store2.closeAll();

    // 2. Non-array JSON -> gracefully yields 0 clones
    fs.writeFileSync(clonesFile, JSON.stringify({ unexpected: true }), "utf8");
    const store3 = new LocalClonesStore(dir);
    expect(store3.listClones("bot-corrupt")).toEqual([]);
    store3.closeAll();

    // 3. Partially valid array -> skips malformed entries while keeping valid records
    fs.writeFileSync(
      clonesFile,
      JSON.stringify([
        null,
        { handle: "", purpose: "missing handle", createdAt: "2026-12-13T00:00:00.000Z" },
        { handle: "Elwira#8700#4321", purpose: 42, createdAt: "2026-12-13T00:00:00.000Z" },
        {
          handle: "Elwira#8700#5678",
          purpose: "Valid entry",
          createdAt: "2026-12-13T00:00:00.000Z",
          externalSessionId: "claude-sid-5",
          backendId: "claude",
        },
      ]),
      "utf8",
    );
    const store4 = new LocalClonesStore(dir);
    expect(store4.listClones("bot-corrupt")).toEqual([
      {
        handle: "Elwira#8700#5678",
        purpose: "Valid entry",
        status: "idle",
        createdAt: "2026-12-13T00:00:00.000Z",
        lastActiveAt: Date.parse("2026-12-13T00:00:00.000Z"),
        externalSessionId: "claude-sid-5",
        backendId: "claude",
      },
    ]);
  });

  it("frees unreferenced deleted clone handles immediately, reclaims rolled-off handles on compaction, and persists lastActiveAt", () => {
    const dir = makeStateDir();
    const store = new LocalClonesStore(dir, {
      maxClonesPerAgent: 2,
      maxMessagesPerAgent: 4,
    });

    // 1. Delete clone with no retained messages -> immediately freed from clones AND usedHandles
    const unused = store.createClone("bot-h", "Elwira#8700", "Never spoke");
    store.touchCloneActivity("bot-h", unused.handle, 1_700_000_123_456);
    expect(store.getClone("bot-h", unused.handle)?.lastActiveAt).toBe(1_700_000_123_456);
    expect(store.deleteClone("bot-h", unused.handle)?.handle).toBe(unused.handle);
    expect(store.listClones("bot-h")).toHaveLength(0);
    const internals = (store as unknown as {
      agents: Map<string, { usedHandles: Set<string> }>;
    }).agents.get("bot-h")!;
    expect(internals.usedHandles.has(unused.handle.toLowerCase())).toBe(false);

    // 2. Delete clone WITH retained message -> kept in usedHandles until compaction rolls its message off
    const spoken = store.createClone("bot-h", "Elwira#8700", "Spoke once");
    store.appendMessage("bot-h", {
      senderHandle: spoken.handle,
      isMain: false,
      mainHandle: "Elwira#8700",
      threadSeq: null,
      text: "Hello @Elwira#8700",
    });
    store.deleteClone("bot-h", spoken.handle);
    expect(internals.usedHandles.has(spoken.handle.toLowerCase())).toBe(true);

    // Push enough main messages to compact and evict spoken's message
    for (let i = 0; i < 6; i += 1) {
      store.appendMessage("bot-h", {
        senderHandle: "Elwira#8700",
        isMain: true,
        mainHandle: "Elwira#8700",
        threadSeq: null,
        text: `Rolling filler ${i}`,
      });
    }
    expect(internals.usedHandles.has(spoken.handle.toLowerCase())).toBe(false);

    // 3. Saturated usedHandles fallback rebuilds from active clones + retained messages and succeeds
    for (let i = 0; i < 10_000; i += 1) {
      internals.usedHandles.add(`elwira#8700#${String(i).padStart(4, "0")}`);
    }
    const allocated = store.createClone("bot-h", "Elwira#8700", "After saturation");
    expect(allocated.handle).toMatch(/^Elwira#8700#\d{4}$/);

    // 4. lastActiveAt persists across store restart
    store.touchCloneActivity("bot-h", allocated.handle, 1_700_000_999_000);
    store.closeAll();
    const store2 = new LocalClonesStore(dir, { maxClonesPerAgent: 2 });
    expect(store2.getClone("bot-h", allocated.handle)?.lastActiveAt).toBe(1_700_000_999_000);
    store2.closeAll();
  });
});
