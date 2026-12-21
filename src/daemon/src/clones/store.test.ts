import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLONE_HANDLE_RE, inferSenderRole, readEntriesFromFile, type MsgIndexEntry } from "./jsonl-log.js";
import { LocalClonesError, LocalClonesStore, extractMentionTargets } from "./store.js";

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

  it("enforces mention-only root routing and thread-scoped clone isolation on side threads (P0-1 regression)", () => {
    const store = new LocalClonesStore(makeStateDir());
    const cloneA = store.createClone("bot-1", "Elwira#8700", "Task A");
    const cloneB = store.createClone("bot-1", "Elwira#8700", "Task B");

    // Two unmentioned root openers: #1 (for A) and #2 (for B) — under mention-only root neither clone wakes
    const r1 = store.appendMessage("bot-1", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: null,
      text: "Thread A root",
    });
    expect(r1.wakeTargets).toEqual([]);
    store.appendMessage("bot-1", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: null,
      text: "Thread B root",
    });

    // Mention Clone A in #1, Clone B in #2 -> side threads stay strictly isolated
    const mA = store.appendMessage("bot-1", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: 1,
      text: `@${cloneA.handle} secret work A`,
    });
    expect(mA.wakeTargets).toEqual([cloneA.handle]);
    // Follow-up in #1 WITHOUT @mention still wakes participant Clone A, NOT Clone B
    const mA2 = store.appendMessage("bot-1", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: 1,
      text: "follow-up A without mention",
    });
    expect(mA2.wakeTargets).toEqual([cloneA.handle]);
    const mB = store.appendMessage("bot-1", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: 2,
      text: `@${cloneB.handle} secret work B`,
    });
    expect(mB.wakeTargets).toEqual([cloneB.handle]);

    const batchA = store.issueUnreadBatch("bot-1", cloneA.handle, { isMain: false });
    expect(batchA.messages.map((m) => m.content.text)).toEqual([
      `@${cloneA.handle} secret work A`,
      "follow-up A without mention",
    ]);
    expect(batchA.messages.some((m) => m.channel === "/.local/clones/#2")).toBe(false);

    const batchB = store.issueUnreadBatch("bot-1", cloneB.handle, { isMain: false });
    expect(batchB.messages.map((m) => m.content.text)).toEqual([
      `@${cloneB.handle} secret work B`,
    ]);
    expect(batchB.messages.some((m) => m.channel === "/.local/clones/#1")).toBe(false);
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

    // Turn 1 & 2: clones bounce normally (main is also notified under `all` parity)
    const t1 = store.appendMessage("bot-1", {
      senderHandle: c1.handle,
      isMain: false,
      mainHandle: "Elwira#8700",
      threadSeq: 1,
      text: `@${c2.handle} ping 1`,
    });
    expect(t1.wakeTargets).toEqual(["Elwira#8700", c2.handle]);
    expect(t1.circuitBreakerNotice).toBeUndefined();

    const t2 = store.appendMessage("bot-1", {
      senderHandle: c2.handle,
      isMain: false,
      mainHandle: "Elwira#8700",
      threadSeq: 1,
      text: `@${c1.handle} pong 2`,
    });
    expect(t2.wakeTargets).toEqual(["Elwira#8700", c1.handle]);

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
    expect(t5.wakeTargets).toEqual(["Elwira#8700", c2.handle]);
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

    // Under mention-only root semantics, unmentioned "Root" does NOT block c1 with 409;
    // once explicitly mentioned on root, c1 aligns on that root message, while an unjoined side thread never blocks.
    expect(store.checkAlignment("bot-1", c1.handle, null, false).blocked).toBe(false);
    expect(store.pullInbox("bot-1", c1.handle, { isMain: false }).messages).toHaveLength(0);
    store.appendMessage("bot-1", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: null,
      text: `@${c1.handle} root ping`,
    });
    expect(store.checkAlignment("bot-1", c1.handle, null, false).blocked).toBe(true);
    const pulledRoot = store.pullInbox("bot-1", c1.handle, { isMain: false });
    expect(pulledRoot.messages.map((m) => m.content.text)).toEqual([`@${c1.handle} root ping`]);
    expect(store.checkAlignment("bot-1", c1.handle, null, false).blocked).toBe(false);
    expect(store.checkAlignment("bot-1", c1.handle, 999, false).blocked).toBe(false);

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

    // Widened 5-digit discriminator handles parse in side threads; email addresses do not
    const c5 = store.createClone("bot-5", "Bot#12345", "Widened");
    store.appendMessage("bot-5", {
      senderHandle: "Bot#12345",
      isMain: true,
      mainHandle: "Bot#12345",
      threadSeq: null,
      text: "Thread for bot-5",
    });
    const emailOnly = store.appendMessage("bot-5", {
      senderHandle: "Bot#12345",
      isMain: true,
      mainHandle: "Bot#12345",
      threadSeq: 1,
      text: `foo@${c5.handle} is an email`,
    });
    expect(emailOnly.wakeTargets).toEqual([]);
    const w5 = store.appendMessage("bot-5", {
      senderHandle: "Bot#12345",
      isMain: true,
      mainHandle: "Bot#12345",
      threadSeq: 1,
      text: `foo@${c5.handle} vs @${c5.handle} ok`,
    });
    expect(w5.wakeTargets).toEqual([c5.handle]);
  });

  it("defaults maxClonesPerAgent to 32 and rejects the 33rd active clone", () => {
    const dir = makeStateDir();
    const store = new LocalClonesStore(dir);
    expect(store.maxClonesPerAgent).toBe(32);
    for (let i = 1; i <= 32; i += 1) {
      store.createClone("bot-default-limit", "Elwira#8700", `Worker ${i}`);
    }
    expect(store.listClones("bot-default-limit")).toHaveLength(32);
    expect(() => store.createClone("bot-default-limit", "Elwira#8700", "Worker 33")).toThrow(LocalClonesError);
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
    // Clone B was never joined to side thread rootSeq because breaker tripped (only root #1 is visible)
    const bMessages = reloaded.pullInbox("bot-cb", b.handle, { isMain: false }).messages;
    expect(bMessages.filter((m) => m.channel === `/.local/clones/#${rootSeq}`)).toHaveLength(0);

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
        lastSpokeAt: Date.parse("2026-12-13T00:00:00.000Z"),
        externalSessionId: "claude-sid-5",
        backendId: "claude",
      },
    ]);
  });

  it("frees unreferenced deleted clone handles immediately, reclaims rolled-off handles on compaction, and updates lastSpokeAt ONLY when the clone speaks", async () => {
    const dir = makeStateDir();
    const store = new LocalClonesStore(dir, {
      maxClonesPerAgent: 2,
      maxMessagesPerAgent: 4,
    });

    // 1. Delete clone with no retained messages -> immediately freed from clones AND usedHandles
    const unused = store.createClone("bot-h", "Elwira#8700", "Never spoke");
    expect(unused.lastSpokeAt).toBe(Date.parse(unused.createdAt));
    expect(store.deleteClone("bot-h", unused.handle)?.handle).toBe(unused.handle);
    expect(store.listClones("bot-h")).toHaveLength(0);
    const internals = (store as unknown as {
      agents: Map<string, { usedHandles: Set<string> }>;
    }).agents.get("bot-h")!;
    expect(internals.usedHandles.has(unused.handle.toLowerCase())).toBe(false);

    // 2. lastSpokeAt does NOT advance on main's @handle or @everyone messages — ONLY when clone itself speaks
    const spoken = store.createClone("bot-h", "Elwira#8700", "Spoke once");
    const initialSpokeAt = spoken.lastSpokeAt;
    await new Promise((r) => setTimeout(r, 15));
    store.appendMessage("bot-h", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: null,
      text: `@${spoken.handle} @everyone ping`,
    });
    expect(store.getClone("bot-h", spoken.handle)?.lastSpokeAt).toBe(initialSpokeAt);

    store.appendMessage("bot-h", {
      senderHandle: spoken.handle,
      isMain: false,
      mainHandle: "Elwira#8700",
      threadSeq: null,
      text: "Hello @Elwira#8700",
    });
    const afterSpeakAt = store.getClone("bot-h", spoken.handle)!.lastSpokeAt;
    expect(afterSpeakAt).toBeGreaterThan(initialSpokeAt);

    // Persisted across restart
    store.closeAll();
    const storeRestart = new LocalClonesStore(dir, { maxClonesPerAgent: 2, maxMessagesPerAgent: 4 });
    expect(storeRestart.getClone("bot-h", spoken.handle)?.lastSpokeAt).toBe(afterSpeakAt);

    // Delete clone WITH retained message -> kept in usedHandles until compaction rolls its message off
    storeRestart.deleteClone("bot-h", spoken.handle);
    const internals2 = (storeRestart as unknown as {
      agents: Map<string, { usedHandles: Set<string> }>;
    }).agents.get("bot-h")!;
    expect(internals2.usedHandles.has(spoken.handle.toLowerCase())).toBe(true);

    for (let i = 0; i < 6; i += 1) {
      storeRestart.appendMessage("bot-h", {
        senderHandle: "Elwira#8700",
        isMain: true,
        mainHandle: "Elwira#8700",
        threadSeq: null,
        text: `Rolling filler ${i}`,
      });
    }
    expect(internals2.usedHandles.has(spoken.handle.toLowerCase())).toBe(false);

    // 3. Saturated usedHandles fallback rebuilds from active clones + retained messages and succeeds
    for (let i = 0; i < 10_000; i += 1) {
      internals2.usedHandles.add(`elwira#8700#${String(i).padStart(4, "0")}`);
    }
    const allocated = storeRestart.createClone("bot-h", "Elwira#8700", "After saturation");
    expect(allocated.handle).toMatch(/^Elwira#8700#\d{4}$/);
    storeRestart.closeAll();
  });

  it("P1-3: persists side-thread participation across restart (including legacy .clones.json fallback) and preserves threads across session/spoke updates", () => {
    const dir = makeStateDir();
    const store1 = new LocalClonesStore(dir);
    const c1 = store1.createClone("bot-t", "Elwira#8700", "Thread participant");
    const c2 = store1.createClone("bot-t", "Elwira#8700", "Bystander");

    store1.appendMessage("bot-t", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: null,
      text: "Task root #1",
    });
    // Mention c1 in side thread /#1 (c1 has not even spoken yet)
    store1.appendMessage("bot-t", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: 1,
      text: `@${c1.handle} join side thread`,
    });
    // Updating externalSessionId must preserve persisted threads
    store1.setCloneExternalSessionId("bot-t", c1.handle, "sid-t-1", "codex-cli");
    store1.closeAll();

    // Restart: follow-up in /#1 WITHOUT @handle wakes c1 (not c2), delivers unread, and enforces alignment
    const store2 = new LocalClonesStore(dir);
    const followUp = store2.appendMessage("bot-t", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: 1,
      text: "Follow-up without mention",
    });
    expect(followUp.wakeTargets).toEqual([c1.handle]);
    expect(store2.checkAlignment("bot-t", c1.handle, 1, false).blocked).toBe(true);
    expect(store2.checkAlignment("bot-t", c2.handle, 1, false).blocked).toBe(false);
    const batch = store2.issueUnreadBatch("bot-t", c1.handle, { isMain: false });
    expect(batch.messages.map((m) => m.content.text)).toEqual(["Follow-up without mention"]);
    store2.ackBeacon("bot-t", c1.handle, batch.ackBeaconId!, false);
    expect(store2.checkAlignment("bot-t", c1.handle, 1, false).blocked).toBe(false);

    // Clone speaks in /#1 -> lastSpokeAt updates and threads:[1] remains persisted
    store2.appendMessage("bot-t", {
      senderHandle: c1.handle,
      isMain: false,
      mainHandle: "Elwira#8700",
      threadSeq: 1,
      text: "Acked and working",
    });
    store2.closeAll();

    // Legacy .clones.json (missing `threads` key) seeds side threads from JSONL where clone spoke
    const clonesFile = path.join(dir, "bot-t.clones.json");
    const rawPersisted = JSON.parse(fs.readFileSync(clonesFile, "utf8")) as Array<Record<string, unknown>>;
    for (const rec of rawPersisted) delete rec.threads;
    fs.writeFileSync(clonesFile, JSON.stringify(rawPersisted), "utf8");

    const store3 = new LocalClonesStore(dir);
    const legacyFollowUp = store3.appendMessage("bot-t", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: 1,
      text: "Legacy follow-up without mention",
    });
    expect(legacyFollowUp.wakeTargets).toEqual([c1.handle]);
    store3.closeAll();
  });

  it("P2-1: loadJsonlIndex preserves retained @handle mentions in usedHandles across restart", () => {
    const dir = makeStateDir();
    const store1 = new LocalClonesStore(dir, { maxClonesPerAgent: 2, maxMessagesPerAgent: 4 });
    const c1 = store1.createClone("bot-m", "Elwira#8700", "Mentioned only");
    store1.appendMessage("bot-m", {
      senderHandle: "Elwira#8700",
      isMain: true,
      mainHandle: "Elwira#8700",
      threadSeq: null,
      text: `@${c1.handle} please check`,
    });
    // c1 never spoke, only mentioned in retained history, then deleted
    expect(store1.deleteClone("bot-m", c1.handle)?.handle).toBe(c1.handle);
    store1.closeAll();

    // After restart, loadJsonlIndex must still reserve c1's handle so pre/post-restart behavior match
    const store2 = new LocalClonesStore(dir, { maxClonesPerAgent: 2, maxMessagesPerAgent: 4 });
    // Trigger lazy load
    store2.readHistory("bot-m", { threadSeq: null });
    const internals = (store2 as unknown as {
      agents: Map<string, { usedHandles: Set<string> }>;
    }).agents.get("bot-m")!;
    expect(internals.usedHandles.has(c1.handle.toLowerCase())).toBe(true);

    // Even if all other 9,999 handles are occupied, allocateCloneHandle refuses to reuse the mentioned handle
    for (let i = 0; i < 10_000; i += 1) {
      internals.usedHandles.add(`elwira#8700#${String(i).padStart(4, "0")}`);
    }
    const c2 = store2.createClone("bot-m", "Elwira#8700", "Fresh after rebuild");
    expect(c2.handle.toLowerCase()).not.toBe(c1.handle.toLowerCase());
    store2.closeAll();
  });

  it("supports bots with spaces in display name (Evan You#6524 -> Evan You#6524#XXXX) for mentions, side threads, inferSenderRole, and retained usedHandles across restart", () => {
    const dir = makeStateDir();
    const mainHandle = "Evan You#6524";
    const store1 = new LocalClonesStore(dir, { maxClonesPerAgent: 3 });

    const c1 = store1.createClone("bot-evan", mainHandle, "Handle spaces in display name");
    const c2 = store1.createClone("bot-evan", mainHandle, "Unmentioned sibling");
    expect(c1.handle).toMatch(/^Evan You#6524#\d{4}$/);
    expect(CLONE_HANDLE_RE.test(c1.handle)).toBe(true);
    expect(CLONE_HANDLE_RE.test(mainHandle)).toBe(false);
    expect(CLONE_HANDLE_RE.test("Evan\nYou#6524#5678")).toBe(false);
    expect(CLONE_HANDLE_RE.test("Evan #6524#5678")).toBe(false);

    // Boundary & space-aware extraction parity with cloud community-mentions
    expect([...extractMentionTargets(`Hey @${c1.handle}, cc @${mainHandle}`).handlesLower].sort()).toEqual(
      [c1.handle.toLowerCase(), mainHandle.toLowerCase()].sort(),
    );
    expect([...extractMentionTargets(`foo@${c1.handle} \\@${c1.handle} /@${c1.handle} @${c1.handle}extra`).handlesLower]).toEqual([]);

    // Open thread #1, then mention spaced clone c1 in side thread #1 -> wakes c1 (not c2) and enrolls c1 in thread #1
    store1.appendMessage("bot-evan", {
      senderHandle: mainHandle,
      isMain: true,
      mainHandle,
      threadSeq: null,
      text: "Spaced bot task root",
    });
    const handoff = store1.appendMessage("bot-evan", {
      senderHandle: mainHandle,
      isMain: true,
      mainHandle,
      threadSeq: 1,
      text: `@${c1.handle} please review`,
    });
    expect(handoff.wakeTargets).toEqual([c1.handle]);

    // Follow-up in thread #1 without @mention still wakes c1 via persisted cloneThreads
    const followUp = store1.appendMessage("bot-evan", {
      senderHandle: mainHandle,
      isMain: true,
      mainHandle,
      threadSeq: 1,
      text: "Any updates?",
    });
    expect(followUp.wakeTargets).toEqual([c1.handle]);

    // Spaced clone replies mentioning spaced main -> wakes main
    const reply = store1.appendMessage("bot-evan", {
      senderHandle: c1.handle,
      isMain: false,
      mainHandle,
      threadSeq: 1,
      text: `@${mainHandle} review complete`,
    });
    expect(reply.wakeTargets).toEqual([mainHandle]);

    // Legacy JSONL record without senderRole: inferSenderRole classifies spaced clone as "clone" and spaced main as "main"
    expect(inferSenderRole({ seq: 10, threadSeq: 1, sender: c1.handle, text: "hi", time: new Date().toISOString() }, c1.handle)).toBe("clone");
    expect(inferSenderRole({ seq: 11, threadSeq: 1, sender: mainHandle, text: "hi", time: new Date().toISOString() }, mainHandle)).toBe("main");

    // Mention c2 (never spoke!) then delete c2 -> retained mention must stay reserved in usedHandles across restart
    store1.appendMessage("bot-evan", {
      senderHandle: mainHandle,
      isMain: true,
      mainHandle,
      threadSeq: 1,
      text: `FYI @${c2.handle}`,
    });
    expect(store1.deleteClone("bot-evan", c2.handle)?.handle).toBe(c2.handle);
    store1.closeAll();

    // Strip senderRole from JSONL to exercise legacy reload classification + retained spaced mention extraction
    const jsonlPath = path.join(dir, "bot-evan.jsonl");
    const strippedLines = fs.readFileSync(jsonlPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => {
        const obj = JSON.parse(line) as Record<string, unknown>;
        delete obj.senderRole;
        return JSON.stringify(obj);
      })
      .join("\n") + "\n";
    fs.writeFileSync(jsonlPath, strippedLines, "utf8");

    const store2 = new LocalClonesStore(dir, { maxClonesPerAgent: 3 });
    store2.readHistory("bot-evan", { threadSeq: null });
    const internals = (store2 as unknown as {
      agents: Map<string, { index: Array<{ senderLower: string; senderRole: string }>; usedHandles: Set<string> }>;
    }).agents.get("bot-evan")!;
    expect(internals.index.some((e) => e.senderLower === c1.handle.toLowerCase() && e.senderRole === "clone")).toBe(true);
    expect(internals.index.some((e) => e.senderLower === mainHandle.toLowerCase() && e.senderRole === "main")).toBe(true);
    expect(internals.usedHandles.has(c1.handle.toLowerCase())).toBe(true);
    expect(internals.usedHandles.has(c2.handle.toLowerCase())).toBe(true);
    store2.closeAll();
  });

  it("isolates mainOnly clone error notices from sibling clone unread pulls, 409 alignment, and consecutive clone turn cap", () => {
    const dir = makeStateDir();
    const store1 = new LocalClonesStore(dir, { maxConsecutiveCloneTurns: 2 });
    const mainHandle = "Worker#1234";
    const c1 = store1.createClone("bot-iso", mainHandle, "Crashing worker");
    const c2 = store1.createClone("bot-iso", mainHandle, "Live sibling");

    // Append a mainOnly clone notice under c1's handle
    const notice = store1.appendCloneNotice(
      "bot-iso",
      c1.handle,
      mainHandle,
      null,
      `Local clone @${c1.handle} exited unexpectedly (oom).`,
    );
    expect(notice.sender).toBe(`@${c1.handle}`);
    expect(notice.channel).toBe("/.local/clones");

    // Main bot receives the notice normally
    const mainBatch = store1.issueUnreadBatch("bot-iso", mainHandle, { isMain: true });
    expect(mainBatch.messages.map((m) => m.seq)).toEqual([notice.seq]);

    // Sibling clone c2 does NOT see it in unread pull or hit 409 alignment on root
    expect(store1.checkAlignment("bot-iso", c2.handle, null, false).blocked).toBe(false);
    expect(store1.pullInbox("bot-iso", c2.handle, { isMain: false }).messages).toEqual([]);

    // Notice also does not count toward maxConsecutiveCloneTurns
    const c2Reply = store1.appendMessage("bot-iso", {
      senderHandle: c2.handle,
      isMain: false,
      mainHandle,
      threadSeq: null,
      text: "Still working fine",
    });
    expect(c2Reply.circuitBreakerNotice).toBeUndefined();
    store1.closeAll();

    // Persisted mainOnly survives JSONL reload
    const store2 = new LocalClonesStore(dir);
    store2.readHistory("bot-iso", { threadSeq: null });
    const internals = (store2 as unknown as {
      agents: Map<string, { index: Array<{ seq: number; mainOnly?: true }> }>;
    }).agents.get("bot-iso")!;
    expect(internals.index.find((e) => e.seq === 1)?.mainOnly).toBe(true);
    store2.closeAll();
  });

  it("coalesces contiguous reads, splits across large gaps, and skips corrupt lines without losing neighbors", () => {
    const dir = makeStateDir();
    const filePath = path.join(dir, "coalesce.jsonl");
    const lines = [
      JSON.stringify({ seq: 1, threadSeq: null, sender: "Maia#6751", text: "first", time: "2026-12-16T00:00:00Z" }),
      "{corrupt-json-line",
      JSON.stringify({ seq: 3, threadSeq: null, sender: "Maia#6751", text: "third", time: "2026-12-16T00:00:01Z" }),
      JSON.stringify({ seq: 4, threadSeq: null, sender: "Maia#6751", text: "p".repeat(6000), time: "2026-12-16T00:00:02Z" }),
      JSON.stringify({ seq: 5, threadSeq: null, sender: "Maia#6751", text: "fifth", time: "2026-12-16T00:00:03Z" }),
    ];
    const bufs = lines.map((l) => Buffer.from(`${l}\n`, "utf8"));
    fs.writeFileSync(filePath, Buffer.concat(bufs));

    const offsets: Array<{ offset: number; length: number }> = [];
    let off = 0;
    for (const b of bufs) {
      offsets.push({ offset: off, length: b.length - 1 });
      off += b.length;
    }
    const makeEntry = (seq: number, idx: number): MsgIndexEntry => ({
      seq,
      threadSeq: null,
      senderLower: "maia#6751",
      senderRole: "main",
      offset: offsets[idx]!.offset,
      length: offsets[idx]!.length,
    });

    // Contiguous lines 0, 1 (corrupt), 2 coalesce and skip the corrupt line without losing neighbors
    const contiguous = readEntriesFromFile(filePath, [makeEntry(1, 0), makeEntry(2, 1), makeEntry(3, 2)]);
    expect(contiguous.map((m) => m.seq)).toEqual([1, 3]);

    // Gap > 4096 bytes between entry 2 (seq 3) and entry 4 (seq 5) reads both spans accurately
    const split = readEntriesFromFile(filePath, [makeEntry(3, 2), makeEntry(5, 4)]);
    expect(split.map((m) => m.seq)).toEqual([3, 5]);

    // Out-of-order entries preserve caller ordering and past-EOF entries are safely ignored
    const outOfOrder = readEntriesFromFile(filePath, [
      makeEntry(5, 4),
      makeEntry(1, 0),
      { ...makeEntry(99, 0), offset: off + 100, length: 50 },
    ]);
    expect(outOfOrder.map((m) => m.seq)).toEqual([5, 1]);
  });

  it("serves exact binary-search history slices (around/after/before) and multi-thread unread alignment", () => {
    const dir = makeStateDir();
    const store = new LocalClonesStore(dir);
    const mainHandle = "Maia#6751";
    const c1 = store.createClone("bot-idx", mainHandle, "Index check");

    const root1 = store.appendMessage("bot-idx", {
      senderHandle: mainHandle,
      isMain: true,
      mainHandle,
      threadSeq: null,
      text: `root 1 @${c1.handle}`,
    });
    const thread1 = Number(root1.message.seq.slice(1));
    for (let i = 0; i < 6; i += 1) {
      store.appendMessage("bot-idx", {
        senderHandle: mainHandle,
        isMain: true,
        mainHandle,
        threadSeq: null,
        text: `root msg ${i} @${c1.handle}`,
      });
      store.appendMessage("bot-idx", {
        senderHandle: mainHandle,
        isMain: true,
        mainHandle,
        threadSeq: thread1,
        text: `thread msg ${i} @${c1.handle}`,
      });
    }

    const afterPage = store.readHistory("bot-idx", { threadSeq: null, after: 1, limit: 3 });
    expect(afterPage.items.map((m) => m.seq)).toEqual(["#2", "#4", "#6"]);
    expect(afterPage.hasMore).toBe(true);

    const beforePage = store.readHistory("bot-idx", { threadSeq: null, before: 8, limit: 2 });
    expect(beforePage.items.map((m) => m.seq)).toEqual(["#4", "#6"]);
    expect(beforePage.hasMore).toBe(true);

    const aroundPage = store.readHistory("bot-idx", { threadSeq: thread1, around: 7, limit: 3 });
    expect(aroundPage.items.map((m) => m.seq)).toEqual(["#5", "#7", "#9"]);
    expect(aroundPage.hasMore).toBe(true);

    // Alignment and multi-thread unread ordering match chronological seq order
    const rootAlign = store.checkAlignment("bot-idx", c1.handle, null, false);
    expect(rootAlign.blocked).toBe(true);
    expect(rootAlign.unreadCount).toBe(7);

    const pulled = store.pullInbox("bot-idx", c1.handle, { isMain: false, max: 50 });
    const seqNums = pulled.messages.map((m) => Number(m.seq.slice(1)));
    expect(seqNums).toEqual([...seqNums].sort((a, b) => a - b));
    expect(seqNums).toHaveLength(13);
    expect(store.checkAlignment("bot-idx", c1.handle, null, false).blocked).toBe(false);
    expect(store.checkAlignment("bot-idx", c1.handle, thread1, false).blocked).toBe(false);
    store.closeAll();
  });

  it("releases reserveHandle accurately across unreferenced, log-referenced, and compacted logs", () => {
    const dir = makeStateDir();
    const store = new LocalClonesStore(dir, { maxMessagesPerAgent: 10 });
    const mainHandle = "Maia#6751";
    const getUsedHandles = (): Set<string> =>
      (store as unknown as { agents: Map<string, { usedHandles: Set<string> }> }).agents.get("bot-res")!.usedHandles;

    // Seed agent state
    store.appendMessage("bot-res", {
      senderHandle: mainHandle,
      isMain: true,
      mainHandle,
      threadSeq: null,
      text: "hello @Maia#6751#1111",
    });

    // Unreferenced handle is removed from usedHandles upon release
    const releaseUnused = store.reserveHandle("bot-res", "Maia#6751#2222");
    expect(getUsedHandles().has("maia#6751#2222")).toBe(true);
    releaseUnused();
    expect(getUsedHandles().has("maia#6751#2222")).toBe(false);

    // Log-referenced handle remains in usedHandles after reservation release
    const releaseRef = store.reserveHandle("bot-res", "Maia#6751#1111");
    releaseRef();
    expect(getUsedHandles().has("maia#6751#1111")).toBe(true);

    // Once compaction drops the message referencing Maia#6751#1111, releasing a reservation removes it
    for (let i = 0; i < 12; i += 1) {
      store.appendMessage("bot-res", {
        senderHandle: mainHandle,
        isMain: true,
        mainHandle,
        threadSeq: null,
        text: `filler ${i}`,
      });
    }
    expect(getUsedHandles().has("maia#6751#1111")).toBe(false);
    const releasePostCompact = store.reserveHandle("bot-res", "Maia#6751#1111");
    expect(getUsedHandles().has("maia#6751#1111")).toBe(true);
    releasePostCompact();
    expect(getUsedHandles().has("maia#6751#1111")).toBe(false);
    store.closeAll();
  });

  function appendMsg(
    store: LocalClonesStore,
    agentId: string,
    mainHandle: string,
    text: string,
    opts: { sender?: string; threadSeq?: number | null } = {},
  ) {
    const senderHandle = opts.sender ?? mainHandle;
    return store.appendMessage(agentId, {
      senderHandle,
      isMain: senderHandle === mainHandle,
      mainHandle,
      threadSeq: opts.threadSeq ?? null,
      text,
    });
  }

  it("enforces mention-only root wake, unread, and 409 isolation while keeping history readable and side threads intact", () => {
    const store = new LocalClonesStore(makeStateDir());
    const main = "Elwira#8700";
    const cloneA = store.createClone("bot-root", main, "Task A");
    const cloneB = store.createClone("bot-root", main, "Task B");

    // 1–2. Targeted root mention wakes ONLY target; unmentioned & invalid @handle drop silently
    expect(appendMsg(store, "bot-root", main, `@${cloneA.handle} start task A`).wakeTargets).toEqual([cloneA.handle]);
    expect(appendMsg(store, "bot-root", main, "general root note without mention").wakeTargets).toEqual([]);
    expect(appendMsg(store, "bot-root", main, "@Elwira#8700#9999 deleted clone mention").wakeTargets).toEqual([]);

    // 3. Clone A sends 20KB report to @main -> wakes ONLY main; Clone B has 0 unread & 0 alignment block
    expect(appendMsg(store, "bot-root", main, `@${main} DONE:\n${"x".repeat(20_000)}`, { sender: cloneA.handle }).wakeTargets).toEqual([main]);
    expect(store.checkAlignment("bot-root", cloneB.handle, null, false)).toMatchObject({ blocked: false, unreadCount: 0 });
    expect(store.issueUnreadBatch("bot-root", cloneB.handle, { isMain: false }).messages).toHaveLength(0);
    expect(store.pullInbox("bot-root", cloneB.handle, { isMain: false }).messages).toHaveLength(0);

    // 4. Main mentions Clone B -> sees ONLY its own mention; autoAck advances cursor only on commitDelivery
    expect(appendMsg(store, "bot-root", main, `@${cloneB.handle} start task B`).wakeTargets).toEqual([cloneB.handle]);
    expect(store.checkAlignment("bot-root", cloneB.handle, null, false)).toMatchObject({ blocked: true, unreadCount: 1 });
    const batchB = store.issueUnreadBatch("bot-root", cloneB.handle, { isMain: false, autoAck: true });
    expect(batchB.ackBeaconId).toBeNull();
    expect(batchB.messages.map((m) => m.content.text)).toEqual([`@${cloneB.handle} start task B`]);
    expect(store.checkAlignment("bot-root", cloneB.handle, null, false).blocked).toBe(true);
    batchB.commitDelivery();
    expect(store.checkAlignment("bot-root", cloneB.handle, null, false).blocked).toBe(false);

    // 5–6. @everyone wakes all clones; root channel history remains readable to all
    expect(appendMsg(store, "bot-root", main, "@everyone pause and sync").wakeTargets).toEqual([cloneA.handle, cloneB.handle]);
    expect(store.checkAlignment("bot-root", cloneB.handle, null, false)).toMatchObject({ blocked: true, unreadCount: 1 });
    expect(store.readHistory("bot-root", { threadSeq: null, limit: 20 }).items).toHaveLength(6);
    store.closeAll();
  });

  it("preserves rootMentions (including spaced display names) and rootEveryone across JSONL compaction", () => {
    const store = new LocalClonesStore(makeStateDir(), { maxMessagesPerAgent: 8 });
    const main = "Evan You#6524";
    const cloneA = store.createClone("bot-cmp", main, "Spaced A");
    const cloneB = store.createClone("bot-cmp", main, "Spaced B");

    for (let i = 0; i < 6; i += 1) appendMsg(store, "bot-cmp", main, `unmentioned filler ${i}`);
    appendMsg(store, "bot-cmp", main, `ping @${cloneA.handle} after compaction`);
    appendMsg(store, "bot-cmp", main, "@everyone broadcast after compaction");
    appendMsg(store, "bot-cmp", main, "post-compact unmentioned"); // 9th msg triggers compactJsonlFile()

    expect(store.checkAlignment("bot-cmp", cloneA.handle, null, false)).toMatchObject({ blocked: true, unreadCount: 2 });
    expect(store.checkAlignment("bot-cmp", cloneB.handle, null, false)).toMatchObject({ blocked: true, unreadCount: 1 });
    expect(store.pullInbox("bot-cmp", cloneA.handle, { isMain: false }).messages.map((m) => m.content.text)).toEqual([
      `ping @${cloneA.handle} after compaction`,
      "@everyone broadcast after compaction",
    ]);
    expect(store.pullInbox("bot-cmp", cloneB.handle, { isMain: false }).messages.map((m) => m.content.text)).toEqual([
      "@everyone broadcast after compaction",
    ]);
    store.closeAll();
  });

  it("Claudette P2-1 + Cecilia P2-2: revertDelivery restores autoAck cursors & deliveredSeqs, and root mentions enforce exact punctuation/case/prefix boundaries", () => {
    const store = new LocalClonesStore(makeStateDir());
    const main = "Elwira#8700";
    const cloneA = store.createClone("bot-r2", main, "Worker A");
    const cloneB = store.createClone("bot-r2", main, "Worker B");

    // 1. Punctuation, case-insensitive, and partial-prefix boundaries across wake, checkAlignment, and pullInbox
    const hitTexts = [`@${cloneA.handle}: colon boundary`, `ping (@${cloneA.handle}) parens boundary`, `ping @${cloneA.handle.toLowerCase()} lowercase`];
    for (const t of hitTexts) expect(appendMsg(store, "bot-r2", main, t).wakeTargets).toEqual([cloneA.handle]);
    for (const t of [`not a hit @${cloneA.handle}extra`, `not a hit @${cloneA.handle}5`]) {
      expect(appendMsg(store, "bot-r2", main, t).wakeTargets).toEqual([]);
    }
    expect(store.checkAlignment("bot-r2", cloneA.handle, null, false)).toMatchObject({ blocked: true, unreadCount: 3 });
    expect(store.checkAlignment("bot-r2", cloneB.handle, null, false)).toMatchObject({ blocked: false, unreadCount: 0 });
    expect(store.pullInbox("bot-r2", cloneB.handle, { isMain: false }).messages).toEqual([]);

    // 2. Claudette P2-1: revertDelivery restores cursors + deliveredSeqs (uncommitted no-op, revert to 0, revert to >0, partial beacon pruning)
    const autoBatch = store.issueUnreadBatch("bot-r2", cloneA.handle, { isMain: false, autoAck: true });
    expect(autoBatch.ackBeaconId).toBeNull();
    expect(autoBatch.messages).toHaveLength(3);
    autoBatch.revertDelivery(); // uncommitted no-op
    autoBatch.commitDelivery();
    expect(store.checkAlignment("bot-r2", cloneA.handle, null, false).blocked).toBe(false);
    expect(store.issueUnreadBatch("bot-r2", cloneA.handle, { isMain: false, autoAck: true }).messages).toHaveLength(0);

    autoBatch.revertDelivery();
    expect(store.checkAlignment("bot-r2", cloneA.handle, null, false)).toMatchObject({ blocked: true, unreadCount: 3 });
    const reissued = store.issueUnreadBatch("bot-r2", cloneA.handle, { isMain: false, autoAck: false });
    expect(reissued.messages).toHaveLength(3);
    expect(reissued.ackBeaconId).toMatch(/^l[0-9a-f]{3}$/);
    reissued.commitDelivery();
    reissued.revertDelivery();
    expect(store.pullInbox("bot-r2", cloneA.handle, { isMain: false }).messages.map((m) => m.content.text)).toEqual(hitTexts);

    // Cursor is now > 0: test autoAck revert back to prevCur > 0 & partial multi-thread beacon pruning
    const rootAfter = appendMsg(store, "bot-r2", main, `@${cloneA.handle} root-after`);
    const autoFromPositive = store.issueUnreadBatch("bot-r2", cloneA.handle, { isMain: false, autoAck: true });
    autoFromPositive.commitDelivery();
    expect(store.checkAlignment("bot-r2", cloneA.handle, null, false).blocked).toBe(false);
    autoFromPositive.revertDelivery();
    expect(store.checkAlignment("bot-r2", cloneA.handle, null, false)).toMatchObject({ blocked: true, unreadCount: 1 });

    const rootAfterSeq = Number(rootAfter.message.seq.slice(1));
    appendMsg(store, "bot-r2", main, `@${cloneA.handle} side-thread-msg`, { threadSeq: rootAfterSeq });
    expect(store.issueUnreadBatch("bot-r2", cloneA.handle, { isMain: false, autoAck: false }).ackBeaconId).toMatch(/^l[0-9a-f]{3}$/);
    store.issueUnreadBatch("bot-r2", cloneA.handle, { isMain: false, max: 1, autoAck: true }).commitDelivery();
    expect(store.checkAlignment("bot-r2", cloneA.handle, null, false).blocked).toBe(false);
    expect(store.checkAlignment("bot-r2", cloneA.handle, rootAfterSeq, false)).toMatchObject({ blocked: true, unreadCount: 1 });
    store.closeAll();
  });

  it("soft-deletes with 72h handle reservation, recovers with preserved session/threads, and hard-deletes expired clones on load/lazy/disk GC", () => {
    const dir = makeStateDir();
    const TTL_MS = 10_000;
    let fakeNow = Date.parse("2026-12-18T00:00:00.000Z");
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      const store1 = new LocalClonesStore(dir, { maxClonesPerAgent: 1, softDeleteTtlMs: TTL_MS });
      const c1 = store1.createClone("bot-sd", "Elwira#8700", "Soft delete target");
      store1.setCloneExternalSessionId("bot-sd", c1.handle, "sess_keep_42", "claude");
      const threadSeq = Number(appendMsg(store1, "bot-sd", "Elwira#8700", "root").message.seq.slice(1));
      appendMsg(store1, "bot-sd", "Elwira#8700", `@${c1.handle} join thread`, { threadSeq });

      expect(store1.softDeleteClone("bot-sd", c1.handle, fakeNow)?.deletedAt).toBe(fakeNow);
      expect(store1.getClone("bot-sd", c1.handle)).toBeNull();
      expect(store1.listClones("bot-sd")).toEqual([]);
      expect(store1.listMembers("bot-sd", { handle: "Elwira#8700", name: "Elwira", online: true }).map((m) => m.handle)).toEqual(["Elwira#8700"]);
      expect(store1.listDeletedClones("bot-sd", fakeNow)).toEqual([
        { handle: c1.handle, purpose: "Soft delete target", backend: "claude", model: null, createdAt: c1.createdAt, deletedAt: new Date(fakeNow).toISOString(), expiresAt: new Date(fakeNow + TTL_MS).toISOString() },
      ]);
      expect(appendMsg(store1, "bot-sd", "Elwira#8700", `@${c1.handle} @everyone ignored`, { threadSeq }).wakeTargets).toEqual([]);

      const c2 = store1.createClone("bot-sd", "Elwira#8700", "Active replacement");
      expect(c2.handle).not.toBe(c1.handle);
      expect(() => store1.recoverClone("bot-sd", c1.handle, fakeNow)).toThrow(/maximum concurrent clones/);
      expect(() => store1.recoverClone("bot-sd", c2.handle, fakeNow)).toThrow(/already active/);

      store1.deleteClone("bot-sd", c2.handle);
      store1.closeAll();

      fakeNow += 5_000;
      const store2 = new LocalClonesStore(dir, { maxClonesPerAgent: 1, softDeleteTtlMs: TTL_MS });
      expect(store2.listDeletedClones("bot-sd", fakeNow).map((c) => c.handle)).toEqual([c1.handle]);
      expect(store2.recoverClone("bot-sd", c1.handle, fakeNow)).toMatchObject({
        handle: c1.handle, externalSessionId: "sess_keep_42", backendId: "claude", recoveredAt: fakeNow,
      });
      expect(store2.listDeletedClones("bot-sd", fakeNow)).toEqual([]);
      expect(store2.issueUnreadBatch("bot-sd", c1.handle, { isMain: false }).messages).toEqual([]);
      expect(appendMsg(store2, "bot-sd", "Elwira#8700", "new side-thread work", { threadSeq }).wakeTargets).toEqual([c1.handle]);

      const cUnref = store2.createClone("bot-gc", "Elwira#8700", "Never mentioned");
      store2.softDeleteClone("bot-gc", cUnref.handle, fakeNow);
      const gcInternals = (store2 as unknown as { agents: Map<string, { usedHandles: Set<string> }> }).agents.get("bot-gc")!;
      expect(gcInternals.usedHandles.has(cUnref.handle.toLowerCase())).toBe(true);
      store2.closeAll();

      fakeNow += TTL_MS;
      const store3 = new LocalClonesStore(dir, { maxClonesPerAgent: 1, softDeleteTtlMs: TTL_MS });
      expect(store3.purgeAllExpiredDeletedClones(fakeNow)).toEqual([{ agentId: "bot-gc", handles: [cUnref.handle], hasRemainingClones: false }]);
      expect(() => store3.recoverClone("bot-gc", cUnref.handle, fakeNow)).toThrow(/not found or expired/);
      store3.closeAll();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("persists immutable override across restart, stale-resume reset, and 72h soft-delete recovery", () => {
    const dir = makeStateDir();
    const now = Date.parse("2026-12-18T12:00:00.000Z");
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const store1 = new LocalClonesStore(dir);
      const c = store1.createClone("bot-ov", "Elwira#8700", "Cross-agent audit", {
        backendId: "codex-cli",
        model: "gpt-5.4",
      });
      expect(c.override).toEqual({ backendId: "codex-cli", model: "gpt-5.4" });
      store1.setCloneExternalSessionId("bot-ov", c.handle, "sess_codex_1", "codex-cli");
      // Stale-resume reset clears externalSessionId + backendId but MUST preserve override
      store1.setCloneExternalSessionId("bot-ov", c.handle, null);
      expect(store1.getClone("bot-ov", c.handle)).toMatchObject({
        handle: c.handle,
        override: { backendId: "codex-cli", model: "gpt-5.4" },
      });
      expect(store1.getClone("bot-ov", c.handle)?.externalSessionId).toBeUndefined();
      expect(store1.getClone("bot-ov", c.handle)?.backendId).toBeUndefined();

      store1.softDeleteClone("bot-ov", c.handle, now);
      expect(store1.listDeletedClones("bot-ov", now)).toEqual([
        expect.objectContaining({ handle: c.handle, backend: "codex-cli", model: "gpt-5.4" }),
      ]);
      store1.closeAll();

      const store2 = new LocalClonesStore(dir);
      expect(store2.getDeletedClone("bot-ov", c.handle, now)?.override).toEqual({
        backendId: "codex-cli",
        model: "gpt-5.4",
      });
      const restored = store2.recoverClone("bot-ov", c.handle, now + 1_000);
      expect(restored.override).toEqual({ backendId: "codex-cli", model: "gpt-5.4" });
      store2.closeAll();

      const store3 = new LocalClonesStore(dir);
      expect(store3.getClone("bot-ov", c.handle)?.override).toEqual({
        backendId: "codex-cli",
        model: "gpt-5.4",
      });
      // Also persist backend-only override (no model) and verify corrupt empty override on disk is ignored
      const cBackendOnly = store3.createClone("bot-ov", "Elwira#8700", "Default model override", { backendId: "agy" });
      store3.closeAll();
      const clonesPath = path.join(dir, "bot-ov.clones.json");
      const rawList = JSON.parse(fs.readFileSync(clonesPath, "utf8")) as Array<Record<string, unknown>>;
      rawList.push({ handle: "Elwira#8700#9999", purpose: "Corrupt override", createdAt: new Date(now).toISOString(), override: { backendId: "   " } });
      fs.writeFileSync(clonesPath, JSON.stringify(rawList));
      const store4 = new LocalClonesStore(dir);
      expect(store4.getClone("bot-ov", cBackendOnly.handle)?.override).toEqual({ backendId: "agy" });
      expect(store4.getClone("bot-ov", "Elwira#8700#9999")?.override).toBeUndefined();
      store4.closeAll();
    } finally {
      nowSpy.mockRestore();
    }
  });
});
