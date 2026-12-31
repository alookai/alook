import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLONE_HANDLE_RE, inferSenderRole, readEntriesFromFile, type MsgIndexEntry } from "./jsonl-log.js";
import { formatLocalUnreadPrompt, MAX_INLINE_UNREAD_BYTES } from "../manager/unread-delivery.js";
import { pickUnusedCloneHandle } from "../test-utils/unused-clone-handle.js";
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

  function agentInternals<T>(store: LocalClonesStore, agentId: string): T {
    return (store as unknown as { agents: Map<string, T> }).agents.get(agentId)!;
  }

  it("stays lazy at startup (0 files created/read) and persists history across restarts while never reusing historical handles", () => {
    const stateDir = makeStateDir();
    const store1 = new LocalClonesStore(stateDir);
    expect(fs.readdirSync(stateDir)).toHaveLength(0);

    const c1 = store1.createClone("bot-1", "Elwira#8700", "Check logs");
    expect(c1.handle).toMatch(/^Elwira#8700#\d{4}$/);

    const root = appendMsg(store1, "bot-1", "Elwira#8700", "Task: inspect logs");
    expect(root.message.seq).toBe("#1");

    const reply = appendMsg(store1, "bot-1", "Elwira#8700", "Done @Elwira#8700", { sender: c1.handle, threadSeq: 1 });
    expect(reply.message.seq).toBe("#2");
    expect(reply.message.channel).toBe("/.local/clones/#1");
    expect(reply.wakeTargets).toEqual(["Elwira#8700"]);

    // Even when a clone omits @Elwira#8700 in its thread reply, main bot is still woken.
    const unmentionedReply = appendMsg(
      store1,
      "bot-1",
      "Elwira#8700",
      "Follow-up without explicit mention",
      { sender: c1.handle, threadSeq: 1 },
    );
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
    expect(appendMsg(store, "bot-1", "Elwira#8700", "Thread A root").wakeTargets).toEqual([]);
    appendMsg(store, "bot-1", "Elwira#8700", "Thread B root");

    // Mention Clone A in #1, Clone B in #2 -> side threads stay strictly isolated
    const msgA = appendMsg(store, "bot-1", "Elwira#8700", `@${cloneA.handle} secret work A`, { threadSeq: 1 });
    expect(msgA.wakeTargets).toEqual([cloneA.handle]);
    // Follow-up in #1 WITHOUT @mention still wakes participant Clone A, NOT Clone B
    expect(appendMsg(store, "bot-1", "Elwira#8700", "follow-up A without mention", { threadSeq: 1 }).wakeTargets).toEqual([cloneA.handle]);
    const msgB = appendMsg(store, "bot-1", "Elwira#8700", `@${cloneB.handle} secret work B`, { threadSeq: 2 });
    expect(msgB.wakeTargets).toEqual([cloneB.handle]);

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

    appendMsg(store, "bot-1", "Elwira#8700", "Root");

    // Turn 1 & 2: clones bounce normally (main is also notified under `all` parity)
    const t1 = appendMsg(store, "bot-1", "Elwira#8700", `@${c2.handle} ping 1`, { sender: c1.handle, threadSeq: 1 });
    expect(t1.wakeTargets).toEqual(["Elwira#8700", c2.handle]);
    expect(t1.circuitBreakerNotice).toBeUndefined();

    const t2 = appendMsg(store, "bot-1", "Elwira#8700", `@${c1.handle} pong 2`, { sender: c2.handle, threadSeq: 1 });
    expect(t2.wakeTargets).toEqual(["Elwira#8700", c1.handle]);

    // Turn 3 with @everyone MUST still trip the circuit breaker (not bypassed by waking main)
    const t3 = appendMsg(store, "bot-1", "Elwira#8700", "@everyone ping 3", { sender: c1.handle, threadSeq: 1 });
    expect(t3.circuitBreakerNotice).toBeDefined();
    expect(t3.wakeTargets).toEqual(["Elwira#8700"]);

    // Turn 4 after @system pause notice MUST stay tripped until main speaks (P2-1)
    const t4 = appendMsg(store, "bot-1", "Elwira#8700", `@${c1.handle} trying to resume without main`, { sender: c2.handle, threadSeq: 1 });
    expect(t4.circuitBreakerNotice).toBeDefined();
    expect(t4.wakeTargets).toEqual(["Elwira#8700"]);

    // Main speaks -> streak resets
    appendMsg(store, "bot-1", "Elwira#8700", `@${c1.handle} continue`, { threadSeq: 1 });
    const t5 = appendMsg(store, "bot-1", "Elwira#8700", `@${c2.handle} resumed`, { sender: c1.handle, threadSeq: 1 });
    expect(t5.circuitBreakerNotice).toBeUndefined();
    expect(t5.wakeTargets).toEqual(["Elwira#8700", c2.handle]);
  });

  it("supports cumulative local beacons, 409 alignment checks, and inbox pull waterline advancement", () => {
    const store = new LocalClonesStore(makeStateDir());
    const c1 = store.createClone("bot-1", "Elwira#8700", "Worker");

    appendMsg(store, "bot-1", "Elwira#8700", "Root");
    appendMsg(store, "bot-1", "Elwira#8700", "@Elwira#8700 first update", { sender: c1.handle, threadSeq: 1 });

    // Main has unread in #1 -> alignment blocked
    expect(store.checkAlignment("bot-1", "Elwira#8700", 1, true).blocked).toBe(true);

    const b1 = store.issueUnreadBatch("bot-1", "Elwira#8700", { isMain: true });
    expect(b1.ackBeaconId).toMatch(/^l[0-9a-f]{3}$/);
    b1.commitDelivery();

    // Second message arrives -> new beacon cumulatively covers both
    appendMsg(store, "bot-1", "Elwira#8700", "@Elwira#8700 second update", { sender: c1.handle, threadSeq: 1 });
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
    appendMsg(store, "bot-1", "Elwira#8700", `@${c1.handle} root ping`);
    expect(store.checkAlignment("bot-1", c1.handle, null, false).blocked).toBe(true);
    const pulledRoot = store.pullInbox("bot-1", c1.handle, { isMain: false });
    expect(pulledRoot.messages.map((m) => m.content.text)).toEqual([`@${c1.handle} root ping`]);
    expect(store.checkAlignment("bot-1", c1.handle, null, false).blocked).toBe(false);
    expect(store.checkAlignment("bot-1", c1.handle, 999, false).blocked).toBe(false);

    // CJK punctuation, CJK-adjacent, comma-separated, and 5-digit discriminator mentions all wake properly
    // cjk-fixture
    expect(appendMsg(store, "bot-1", "Elwira#8700", `请@${c1.handle}看一下`, { threadSeq: 1 }).wakeTargets).toEqual([c1.handle]);

    const c2 = store.createClone("bot-1", "Elwira#8700", "Born later");
    // Newly created clone must NOT replay pre-birth messages or hit 409 on them
    appendMsg(store, "bot-1", "Elwira#8700", `@${c1.handle},@${c2.handle} new root task`);
    const c2Batch = store.issueUnreadBatch("bot-1", c2.handle, { isMain: false });
    expect(c2Batch.messages).toHaveLength(1);
    expect(c2Batch.messages[0]!.content.text).toContain("new root task");
    expect(store.checkAlignment("bot-1", c2.handle, null, false).unreadCount).toBe(1);
    store.ackBeacon("bot-1", c2.handle, c2Batch.ackBeaconId!, false);
    expect(store.checkAlignment("bot-1", c2.handle, null, false).blocked).toBe(false);

    // Widened 5-digit discriminator handles parse in side threads; email addresses do not
    const c5 = store.createClone("bot-5", "Bot#12345", "Widened");
    appendMsg(store, "bot-5", "Bot#12345", "Thread for bot-5");
    expect(appendMsg(store, "bot-5", "Bot#12345", `foo@${c5.handle} is an email`, { threadSeq: 1 }).wakeTargets).toEqual([]);
    const mentionOk = appendMsg(store, "bot-5", "Bot#12345", `foo@${c5.handle} vs @${c5.handle} ok`, { threadSeq: 1 });
    expect(mentionOk.wakeTargets).toEqual([c5.handle]);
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
    store.createClone("bot-1", "Elwira#8700", "One");
    store.createClone("bot-1", "Elwira#8700", "Two");
    expect(() => store.createClone("bot-1", "Elwira#8700", "Three")).toThrow(LocalClonesError);

    // Multi-byte UTF-8 (CJK + emoji) messages triggering byte compaction
    for (let i = 1; i <= 15; i += 1) {
      // cjk-fixture
      appendMsg(store, "bot-1", "Elwira#8700", `中文消息🔥-${i}-${"甲".repeat(40)}`);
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
    const next = appendMsg(reloaded, "bot-1", "Elwira#8700", "post-recovery-ok");
    expect(reloaded.readHistory("bot-1", { threadSeq: null, limit: 1 }).items[0]!.content.text).toBe("post-recovery-ok");
    expect(next.message.seq).toBe("#16");

    // P2-5: Tripped circuit breaker must NOT register unjoined sibling clone in cloneThreads
    const a = reloaded.createClone("bot-cb", "Elwira#8700", "A");
    const b = reloaded.createClone("bot-cb", "Elwira#8700", "B");
    const opener = appendMsg(reloaded, "bot-cb", "Elwira#8700", "Thread root");
    const rootSeq = Number(opener.message.seq.slice(1));
    appendMsg(reloaded, "bot-cb", "Elwira#8700", `@${a.handle} self step 1`, { sender: a.handle, threadSeq: rootSeq });
    const tripped = appendMsg(
      reloaded,
      "bot-cb",
      "Elwira#8700",
      `@${b.handle} ping b on tripped turn`,
      { sender: a.handle, threadSeq: rootSeq },
    );
    expect(tripped.circuitBreakerNotice).toBeDefined();
    expect(tripped.wakeTargets).toEqual(["Elwira#8700"]);
    // Clone B was never joined to side thread rootSeq because breaker tripped (only root #1 is visible)
    const bMessages = reloaded.pullInbox("bot-cb", b.handle, { isMain: false }).messages;
    expect(bMessages.filter((m) => m.channel === `/.local/clones/#${rootSeq}`)).toHaveLength(0);

    // P2-4: issueUnreadBatch enforces maxBytes budget without over-consuming unseen messages
    const bigStore = new LocalClonesStore(makeStateDir());
    const cBig = bigStore.createClone("bot-big", "Elwira#8700", "Big");
    for (let i = 1; i <= 5; i += 1) {
      appendMsg(bigStore, "bot-big", "Elwira#8700", `@${cBig.handle} ${"x".repeat(400)}-${i}`);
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

    appendMsg(store1, "bot-p", "Elwira#8700", "Historical root");
    appendMsg(store1, "bot-p", "Elwira#8700", `@${c1.handle} pre-restart work`, { threadSeq: 1 });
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
    expect(appendMsg(store2, "bot-p", "Elwira#8700", `@${c1.handle} post-restart work`, { threadSeq: 1 }).wakeTargets).toEqual([c1.handle]);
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
    const internals = agentInternals<{ usedHandles: Set<string> }>(store, "bot-h");
    expect(internals.usedHandles.has(unused.handle.toLowerCase())).toBe(false);

    // 2. lastSpokeAt does NOT advance on main's @handle or @everyone messages — ONLY when clone itself speaks
    const spoken = store.createClone("bot-h", "Elwira#8700", "Spoke once");
    const initialSpokeAt = spoken.lastSpokeAt;
    await new Promise((r) => setTimeout(r, 15));
    appendMsg(store, "bot-h", "Elwira#8700", `@${spoken.handle} @everyone ping`);
    expect(store.getClone("bot-h", spoken.handle)?.lastSpokeAt).toBe(initialSpokeAt);

    appendMsg(store, "bot-h", "Elwira#8700", "Hello @Elwira#8700", { sender: spoken.handle });
    const afterSpeakAt = store.getClone("bot-h", spoken.handle)!.lastSpokeAt;
    expect(afterSpeakAt).toBeGreaterThan(initialSpokeAt);

    // Persisted across restart
    store.closeAll();
    const storeRestart = new LocalClonesStore(dir, { maxClonesPerAgent: 2, maxMessagesPerAgent: 4 });
    expect(storeRestart.getClone("bot-h", spoken.handle)?.lastSpokeAt).toBe(afterSpeakAt);

    // Delete clone WITH retained message -> kept in usedHandles until compaction rolls its message off
    storeRestart.deleteClone("bot-h", spoken.handle);
    const internals2 = agentInternals<{ usedHandles: Set<string> }>(storeRestart, "bot-h");
    expect(internals2.usedHandles.has(spoken.handle.toLowerCase())).toBe(true);

    for (let i = 0; i < 6; i += 1) {
      appendMsg(storeRestart, "bot-h", "Elwira#8700", `Rolling filler ${i}`);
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

    appendMsg(store1, "bot-t", "Elwira#8700", "Task root #1");
    // Mention c1 in side thread /#1 (c1 has not even spoken yet)
    appendMsg(store1, "bot-t", "Elwira#8700", `@${c1.handle} join side thread`, { threadSeq: 1 });
    // Updating externalSessionId must preserve persisted threads
    store1.setCloneExternalSessionId("bot-t", c1.handle, "sid-t-1", "codex-cli");
    store1.closeAll();

    // Restart: follow-up in /#1 WITHOUT @handle wakes c1 (not c2), delivers unread, and enforces alignment
    const store2 = new LocalClonesStore(dir);
    expect(appendMsg(store2, "bot-t", "Elwira#8700", "Follow-up without mention", { threadSeq: 1 }).wakeTargets).toEqual([c1.handle]);
    expect(store2.checkAlignment("bot-t", c1.handle, 1, false).blocked).toBe(true);
    expect(store2.checkAlignment("bot-t", c2.handle, 1, false).blocked).toBe(false);
    const batch = store2.issueUnreadBatch("bot-t", c1.handle, { isMain: false });
    expect(batch.messages.map((m) => m.content.text)).toEqual(["Follow-up without mention"]);
    store2.ackBeacon("bot-t", c1.handle, batch.ackBeaconId!, false);
    expect(store2.checkAlignment("bot-t", c1.handle, 1, false).blocked).toBe(false);

    // Clone speaks in /#1 -> lastSpokeAt updates and threads:[1] remains persisted
    appendMsg(store2, "bot-t", "Elwira#8700", "Acked and working", { sender: c1.handle, threadSeq: 1 });
    store2.closeAll();

    // Legacy .clones.json (missing `threads` key) seeds side threads from JSONL where clone spoke
    const clonesFile = path.join(dir, "bot-t.clones.json");
    const rawPersisted = JSON.parse(fs.readFileSync(clonesFile, "utf8")) as Array<Record<string, unknown>>;
    for (const rec of rawPersisted) delete rec.threads;
    fs.writeFileSync(clonesFile, JSON.stringify(rawPersisted), "utf8");

    const store3 = new LocalClonesStore(dir);
    const legacyFollowUp = appendMsg(store3, "bot-t", "Elwira#8700", "Legacy follow-up without mention", { threadSeq: 1 });
    expect(legacyFollowUp.wakeTargets).toEqual([c1.handle]);
    store3.closeAll();
  });

  it("P2-1: loadJsonlIndex preserves retained @handle mentions in usedHandles across restart", () => {
    const dir = makeStateDir();
    const store1 = new LocalClonesStore(dir, { maxClonesPerAgent: 2, maxMessagesPerAgent: 4 });
    const c1 = store1.createClone("bot-m", "Elwira#8700", "Mentioned only");
    appendMsg(store1, "bot-m", "Elwira#8700", `@${c1.handle} please check`);
    // c1 never spoke, only mentioned in retained history, then deleted
    expect(store1.deleteClone("bot-m", c1.handle)?.handle).toBe(c1.handle);
    store1.closeAll();

    // After restart, loadJsonlIndex must still reserve c1's handle so pre/post-restart behavior match
    const store2 = new LocalClonesStore(dir, { maxClonesPerAgent: 2, maxMessagesPerAgent: 4 });
    // Trigger lazy load
    store2.readHistory("bot-m", { threadSeq: null });
    const internals = agentInternals<{ usedHandles: Set<string> }>(store2, "bot-m");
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
    appendMsg(store1, "bot-evan", mainHandle, "Spaced bot task root");
    expect(appendMsg(store1, "bot-evan", mainHandle, `@${c1.handle} please review`, { threadSeq: 1 }).wakeTargets).toEqual([c1.handle]);

    // Follow-up in thread #1 without @mention still wakes c1 via persisted cloneThreads
    expect(appendMsg(store1, "bot-evan", mainHandle, "Any updates?", { threadSeq: 1 }).wakeTargets).toEqual([c1.handle]);

    // Spaced clone replies mentioning spaced main -> wakes main
    const spacedReply = appendMsg(
      store1,
      "bot-evan",
      mainHandle,
      `@${mainHandle} review complete`,
      { sender: c1.handle, threadSeq: 1 },
    );
    expect(spacedReply.wakeTargets).toEqual([mainHandle]);

    // Legacy JSONL record without senderRole: inferSenderRole classifies spaced clone as "clone" and spaced main as "main"
    expect(inferSenderRole({ seq: 10, threadSeq: 1, sender: c1.handle, text: "hi", time: new Date().toISOString() }, c1.handle)).toBe("clone");
    expect(inferSenderRole({ seq: 11, threadSeq: 1, sender: mainHandle, text: "hi", time: new Date().toISOString() }, mainHandle)).toBe("main");

    // Mention c2 (never spoke!) then delete c2 -> retained mention must stay reserved in usedHandles across restart
    appendMsg(store1, "bot-evan", mainHandle, `FYI @${c2.handle}`, { threadSeq: 1 });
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
    const internals = agentInternals<{
      index: Array<{ senderLower: string; senderRole: string }>;
      usedHandles: Set<string>;
    }>(store2, "bot-evan");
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
    const c2Reply = appendMsg(store1, "bot-iso", mainHandle, "Still working fine", { sender: c2.handle });
    expect(c2Reply.circuitBreakerNotice).toBeUndefined();
    store1.closeAll();

    // Persisted mainOnly survives JSONL reload
    const store2 = new LocalClonesStore(dir);
    store2.readHistory("bot-iso", { threadSeq: null });
    const internals = agentInternals<{ index: Array<{ seq: number; mainOnly?: true }> }>(store2, "bot-iso");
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

    const root1 = appendMsg(store, "bot-idx", mainHandle, `root 1 @${c1.handle}`);
    const thread1 = Number(root1.message.seq.slice(1));
    for (let i = 0; i < 6; i += 1) {
      appendMsg(store, "bot-idx", mainHandle, `root msg ${i} @${c1.handle}`);
      appendMsg(store, "bot-idx", mainHandle, `thread msg ${i} @${c1.handle}`, { threadSeq: thread1 });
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
      agentInternals<{ usedHandles: Set<string> }>(store, "bot-res").usedHandles;

    // Seed agent state
    appendMsg(store, "bot-res", mainHandle, "hello @Maia#6751#1111");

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
      appendMsg(store, "bot-res", mainHandle, `filler ${i}`);
    }
    expect(getUsedHandles().has("maia#6751#1111")).toBe(false);
    const releasePostCompact = store.reserveHandle("bot-res", "Maia#6751#1111");
    expect(getUsedHandles().has("maia#6751#1111")).toBe(true);
    releasePostCompact();
    expect(getUsedHandles().has("maia#6751#1111")).toBe(false);
    store.closeAll();
  });

  it("enforces mention-only root wake, unread, and 409 isolation while keeping history readable and side threads intact", () => {
    const store = new LocalClonesStore(makeStateDir());
    const main = "Elwira#8700";
    const cloneA = store.createClone("bot-root", main, "Task A");
    const cloneB = store.createClone("bot-root", main, "Task B");

    // 1–2. Targeted root mention wakes ONLY target; unmentioned & invalid @handle drop silently
    expect(appendMsg(store, "bot-root", main, `@${cloneA.handle} start task A`).wakeTargets).toEqual([cloneA.handle]);
    expect(appendMsg(store, "bot-root", main, "general root note without mention").wakeTargets).toEqual([]);
    const deletedHandle = pickUnusedCloneHandle(main, [cloneA.handle, cloneB.handle]);
    expect(appendMsg(store, "bot-root", main, `@${deletedHandle} deleted clone mention`).wakeTargets).toEqual([]);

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
      expect(store2.getDeletedClone("bot-ov", c.handle)?.override).toEqual({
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
      const corruptHandle = pickUnusedCloneHandle("Elwira#8700", [c.handle, cBackendOnly.handle]);
      rawList.push({
        handle: corruptHandle,
        purpose: "Corrupt override",
        createdAt: new Date(now).toISOString(),
        override: { backendId: "   " },
      });
      fs.writeFileSync(clonesPath, JSON.stringify(rawList));
      const store4 = new LocalClonesStore(dir);
      expect(store4.getClone("bot-ov", cBackendOnly.handle)?.override).toEqual({ backendId: "agy" });
      expect(store4.getClone("bot-ov", corruptHandle)?.override).toBeUndefined();
      store4.closeAll();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("persists deduplicated pending owner DM deletes, ignores corrupt/non-array files, and removes file when drained or wiped", () => {
    const dir = makeStateDir();
    const store = new LocalClonesStore(dir);
    expect(store.listPendingOwnerDmDeleteAgents()).toEqual([]);
    store.addPendingOwnerDmDelete("bot-del", "  ");
    store.addPendingOwnerDmDelete("bot-del", "ch_1");
    store.addPendingOwnerDmDelete("bot-del", "ch_1");
    store.addPendingOwnerDmDelete("bot-del", "ch_2");
    expect(store.listPendingOwnerDmDeletes("bot-del")).toEqual(["ch_1", "ch_2"]);
    expect(store.listPendingOwnerDmDeleteAgents()).toEqual(["bot-del"]);
    store.removePendingOwnerDmDelete("bot-del", "ch_1");
    expect(store.listPendingOwnerDmDeletes("bot-del")).toEqual(["ch_2"]);
    store.removePendingOwnerDmDelete("bot-del", "ch_2");
    expect(store.listPendingOwnerDmDeletes("bot-del")).toEqual([]);
    expect(store.listPendingOwnerDmDeleteAgents()).toEqual([]);

    const pendingFile = path.join(dir, "bot-del.pending-dm-deletes.json");
    fs.writeFileSync(pendingFile, "{corrupt");
    expect(store.listPendingOwnerDmDeletes("bot-del")).toEqual([]);
    fs.writeFileSync(pendingFile, JSON.stringify({ not: "array" }));
    expect(store.listPendingOwnerDmDeletes("bot-del")).toEqual([]);
    fs.writeFileSync(pendingFile, JSON.stringify([123, "  ", " ch_3 ", "ch_3"]));
    expect(store.listPendingOwnerDmDeletes("bot-del")).toEqual(["ch_3"]);
    for (let i = 0; i < 70; i += 1) store.addPendingOwnerDmDelete("bot-del", `ch_cap_${i}`);
    const capped = store.listPendingOwnerDmDeletes("bot-del");
    expect(capped).toHaveLength(64);
    expect(capped[0]).toBe("ch_cap_6");
    expect(capped.at(-1)).toBe("ch_cap_69");
    store.wipeAgent("bot-del");
    expect(store.listPendingOwnerDmDeletes("bot-del")).toEqual([]);
  });

  it("discovers only active persisted *.clones.json agent IDs on cold start while skipping soft-deleted and dot-only files", () => {
    const dir = makeStateDir();
    const store1 = new LocalClonesStore(dir);
    const c1 = store1.createClone("bot-cold-1", "Alpha#0001", "Surviving clone");
    const c2 = store1.createClone("bot-cold-2", "Beta#0002", "Soft-deleted clone");
    const c3 = store1.createClone("bot/sanitized", "Gamma#0003", "Sanitized key clone");
    store1.softDeleteClone("bot-cold-2", c2.handle, Date.now());
    store1.closeAll();
    // Noise & traversal-like files must be ignored
    fs.writeFileSync(path.join(dir, "bot-cold-1.jsonl"), "");
    fs.writeFileSync(path.join(dir, ".clones.json"), "[]");
    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      path.join(dir, "..clones.json"),
      JSON.stringify([
        {
          handle: "X#0001#1111",
          purpose: "bad",
          createdAt: nowIso,
        },
      ]),
    );
    fs.writeFileSync(
      path.join(dir, "...clones.json"),
      JSON.stringify([
        {
          handle: "X#0001#2222",
          purpose: "bad",
          createdAt: nowIso,
        },
      ]),
    );

    const coldStore = new LocalClonesStore(dir);
    // Soft-deleted-only bot-cold-2 is skipped without eagerly loading its JSONL log
    expect(coldStore.loadedAgentIdsWithClones().sort()).toEqual(["bot-cold-1", "bot_sanitized"]);
    // Loading raw "bot/sanitized" deduplicates against sanitized filename "bot_sanitized.clones.json"
    expect(coldStore.listClones("bot/sanitized")).toEqual([expect.objectContaining({ handle: c3.handle })]);
    expect(coldStore.loadedAgentIdsWithClones().sort()).toEqual(["bot-cold-1", "bot/sanitized"]);
    // Loading bot-cold-1 preserves it; deleting its only clone removes it from active list
    expect(coldStore.listClones("bot-cold-1")).toEqual([expect.objectContaining({ handle: c1.handle })]);
    coldStore.softDeleteClone("bot-cold-1", c1.handle, Date.now());
    expect(coldStore.loadedAgentIdsWithClones()).toEqual(["bot/sanitized"]);
    coldStore.closeAll();

    // Missing state directory returns empty cleanly
    const missingStore = new LocalClonesStore(path.join(dir, "does-not-exist"));
    expect(missingStore.loadedAgentIdsWithClones()).toEqual([]);
  });

  it("issueUnreadBatch does not autoAck an oversized (>32 KiB) single message so inbox pull still returns it", () => {
    const dir = makeStateDir();
    const store = new LocalClonesStore(dir);
    const clone = store.createClone("bot-cap", "Main#0001", "Cap test");
    const bigText = `@${clone.handle} ${"z".repeat(40_000)}`;
    store.appendMessage("bot-cap", {
      senderHandle: "Main#0001",
      isMain: true,
      mainHandle: "Main#0001",
      threadSeq: null,
      text: bigText,
    });

    const batch = store.issueUnreadBatch("bot-cap", clone.handle, { isMain: false, max: 20, autoAck: true });
    expect(batch.messages).toHaveLength(1);
    expect(batch.ackBeaconId).toBeNull();
    batch.commitDelivery();

    // Because the single message exceeded 32 KiB, autoAck stayed false and pullInbox still returns it!
    const pulled = store.pullInbox("bot-cap", clone.handle, { isMain: false });
    expect(pulled.messages).toHaveLength(1);
    expect(pulled.messages[0]!.content.text).toBe(bigText);
    store.closeAll();
  });

  it("P0-1: exact formatted wire-byte cap prevents unread loss at 32 KiB boundary (single, 2-msg, local+cloud)", () => {
    const dir = makeStateDir();
    const store = new LocalClonesStore(dir);
    try {
      // (a) Single ~32.6 KiB message: raw JSONL fits <= 32 KiB, formatted wire JSON exceeds 32 KiB.
      const cSingle = store.createClone("bot-b1", "Main#0001", "Single boundary");
      const nearLimit = `@${cSingle.handle} ${"a".repeat(MAX_INLINE_UNREAD_BYTES - 120)}`;
      store.appendMessage("bot-b1", {
        senderHandle: "Main#0001",
        isMain: true,
        mainHandle: "Main#0001",
        threadSeq: null,
        text: nearLimit,
      });
      const bSingle = store.issueUnreadBatch("bot-b1", cSingle.handle, { isMain: false, max: 20, autoAck: true });
      const pSingle = formatLocalUnreadPrompt(bSingle.messages, bSingle.hasMore, bSingle.ackBeaconId);
      expect(pSingle).toContain("inbox pull");
      expect(bSingle.ackBeaconId).toBeNull();
      bSingle.commitDelivery();
      const pullSingle = store.pullInbox("bot-b1", cSingle.handle, { isMain: false });
      expect(pullSingle.messages).toHaveLength(1);
      expect(pullSingle.messages[0]!.content.text).toBe(nearLimit);

      // (b) Two ~16.3 KiB messages crossing 32 KiB after wire formatting: tested for BOTH autoAck=true & false.
      for (const autoAck of [true, false]) {
        const agentId = autoAck ? "bot-b2-auto" : "bot-b2-beacon";
        const cPair = store.createClone(agentId, "Main#0001", "Pair boundary");
        const m1 = `@${cPair.handle} m1-${"b".repeat(16_300)}`;
        const m2 = `@${cPair.handle} m2-${"c".repeat(16_300)}`;
        store.appendMessage(agentId, {
          senderHandle: "Main#0001",
          isMain: true,
          mainHandle: "Main#0001",
          threadSeq: null,
          text: m1,
        });
        store.appendMessage(agentId, {
          senderHandle: "Main#0001",
          isMain: true,
          mainHandle: "Main#0001",
          threadSeq: null,
          text: m2,
        });
        const bPair = store.issueUnreadBatch(agentId, cPair.handle, { isMain: false, max: 20, autoAck });
        expect(bPair.messages).toHaveLength(1);
        expect(bPair.hasMore).toBe(true);
        const prompt = formatLocalUnreadPrompt(bPair.messages, bPair.hasMore, bPair.ackBeaconId);
        expect(prompt).toContain("m1-");
        expect(prompt).not.toContain("m2-");
        bPair.commitDelivery();
        const pulled = store.pullInbox(agentId, cPair.handle, {
          isMain: false,
          ...(bPair.ackBeaconId ? { ack: bPair.ackBeaconId } : {}),
        });
        expect(pulled.messages).toHaveLength(1);
        expect(pulled.messages[0]!.content.text).toBe(m2);
      }

      // (c) Local message (~32.5 KiB) + cloudUnread notice crossing 32 KiB: cloud notice is NOT lost!
      const cCloud = store.createClone("bot-b3", "Main#0001", "Cloud boundary");
      const bigLocal = `@${cCloud.handle} ${"d".repeat(MAX_INLINE_UNREAD_BYTES - 250)}`;
      store.appendMessage("bot-b3", {
        senderHandle: "Main#0001",
        isMain: true,
        mainHandle: "Main#0001",
        threadSeq: null,
        text: bigLocal,
      });
      store.recordCloudUnread("bot-b3", cCloud.handle, {
        channelId: "dm_1",
        channel: "/.dm/owner#0001/#1",
        latestSeq: 9,
      });
      const b1 = store.issueUnreadBatch("bot-b3", cCloud.handle, { isMain: false, max: 20, autoAck: true });
      expect(b1.messages).toHaveLength(1);
      expect(b1.hasMore).toBe(true);
      b1.commitDelivery();
      // Next batch delivers the deferred cloud notice (admittedSeq was NOT advanced past it!).
      const b2 = store.issueUnreadBatch("bot-b3", cCloud.handle, { isMain: false, max: 20, autoAck: true });
      expect(b2.messages).toHaveLength(1);
      expect(b2.messages[0]!.sender).toBe("@system");
      expect(b2.messages[0]!.content.text).toContain("#9");

      // (d) P2-3: CJK + 4-byte emoji UTF-8 boundary (UTF-16 .length << 32 KiB, UTF-8 bytes > 32 KiB).
      const cUtf8 = store.createClone("bot-b4", "Main#0001", "UTF-8 boundary");
      // cjk-fixture
      const utf8Half = `@${cUtf8.handle} ${"中😀".repeat(2_350)}`;
      expect(utf8Half.length).toBeLessThan(8_000);
      expect(Buffer.byteLength(utf8Half, "utf8")).toBeGreaterThan(16_400);
      store.appendMessage("bot-b4", {
        senderHandle: "Main#0001",
        isMain: true,
        mainHandle: "Main#0001",
        threadSeq: null,
        text: `${utf8Half}-1`,
      });
      store.appendMessage("bot-b4", {
        senderHandle: "Main#0001",
        isMain: true,
        mainHandle: "Main#0001",
        threadSeq: null,
        text: `${utf8Half}-2`,
      });
      const bUtf8 = store.issueUnreadBatch("bot-b4", cUtf8.handle, { isMain: false, max: 20, autoAck: true });
      expect(bUtf8.messages).toHaveLength(1);
      expect(bUtf8.hasMore).toBe(true);
      bUtf8.commitDelivery();
      const pullUtf8 = store.pullInbox("bot-b4", cUtf8.handle, { isMain: false });
      expect(pullUtf8.messages).toHaveLength(1);
      expect(pullUtf8.messages[0]!.content.text).toBe(`${utf8Half}-2`);
    } finally {
      store.closeAll();
    }
  });
});
