import type { ChannelRef, HostCommand, UnreadNotice } from "./cli-contract";
import { makeRuntimeConfig, type ReasoningEffort } from "../runtime-config";
import { resolveModelConfig } from "./bot-model";
import { isSystemMessageType } from "./message-types";
import { formatHandle } from "../lib/discriminator";
import { mapWithConcurrency } from "../lib/concurrency";
import * as message from "../db/queries/community/message";
import * as bot from "../db/queries/community/bot";
import * as member from "../db/queries/community/member";
import * as agentInbox from "../db/queries/community/agent-inbox";
import * as mention from "../db/queries/community/mention";
import * as botAuditLog from "../db/queries/community/bot-audit-log";
import * as notificationEligibility from "../db/queries/community/notification-eligibility";
import { policyAllows } from "../db/queries/community/notification-setting";
import { getUsersByIds } from "../db/queries/user";
import type { Database } from "../db";
import { parseAttemptedCountReceipt } from "../transport-receipt";

/**
 * Deliberately NOT `@cloudflare/workers-types`' `Fetcher` — this module is
 * imported (transitively, via the `@alook/shared` barrel) by non-Workers
 * consumers too (`@alook/cli`, `@alook/daemon`), whose tsconfigs don't
 * include `@cloudflare/workers-types` in `types`. A real `Fetcher` service
 * binding satisfies this structurally at the two real call sites
 * (`src/web`, `src/queue-worker`, both of which DO have workers-types).
 */
interface FetcherLike {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

interface WakeDispatchEnv {
  WS_DO_WORKER: FetcherLike;
}

/**
 * Stable, opaque identity for one semantic unread wake. Queue retries and
 * daemon reconnect resync rebuild the command independently from D1, so a
 * random id here would turn one unread message into multiple commands. The
 * domain-separated digest avoids adding a command ledger without exposing the
 * internal message id through daemon logs or the agent launch environment.
 */
async function unreadWakeLaunchId(input: {
  botUserId: string;
  messageId: string;
}): Promise<string> {
  const identity = JSON.stringify([
    "alook:unread-wake:v1",
    input.botUserId,
    input.messageId,
  ]);
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(identity),
    ),
  );
  return `wake_${Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * One bot-wake queue task — deliberately minimal (plan
 * minimal-wake-queue-unread-notice §1): just enough to rebuild the wake
 * command from CURRENT D1 state at consume time. No `machineId`, `runtime`,
 * `launchId`, message text, sender, or preview — all of that is re-derived
 * by `buildUnreadWakeCommand` in `src/queue-worker` so a stale queue item
 * never wakes an old machine or carries stale content. `launchId` is derived
 * deterministically from the bot/message tuple so retry and reconnect replay
 * retain one semantic command identity.
 */
export interface WakePayload {
  messageId: string;
  botUserId: string;
}

/**
 * Thin wake-dispatch seam. Lives in `src/shared` (not `src/web`) because
 * BOTH the `src/web` queue producer AND the `src/queue-worker` queue consumer
 * need it, and the consumer has no `@opennextjs/cloudflare` / Next.js
 * context — this module does a plain `Fetcher.fetch`, nothing
 * CF-Workers-Next.js-specific.
 *
 * `env.WS_DO_WORKER` is a service binding to the `alook-ws-do` worker's HTTP
 * surface (never a raw DO namespace — `src/web`/`src/queue-worker` cannot
 * fetch a DO stub directly). This function POSTs an already-fully-built
 * `HostCommand` to that worker's `/community-machine/by-id/<machineId>/forward-agent-wake`
 * route and normalizes the attempted socket-write count to a boolean — it never inspects,
 * validates, or constructs any part of `command`, and it never exposes the
 * DO-naming mechanics (no public `getMachineDoName` here or anywhere else).
 *
 * Error contract (load-bearing for the queue consumer's retry semantics):
 * - `{ attempted: true }` — at least one live doName's DO attempted the command
 *   on an authenticated daemon WebSocket. This is not a daemon receipt.
 * - `{ attempted: false }` — the ws-do route responded 200 with `{ attempted: 0 }`:
 *   no active credential for this machine, or a live credential but no open
 *   WS (daemon offline). This is a known-permanent state for this attempt —
 *   the consumer must `ack()`, not `retry()`. Daemon reconnect warmup
 *   recovers on its own.
 * - throws — the ws-do route (or the service-binding fetch itself) returned
 *   non-2xx, or the fetch itself threw (network error/timeout). This is
 *   transient — the consumer must `retry()`. Never swallowed into
 *   `{ attempted: false }`, or a real outage would look identical to "daemon is
 *   just offline" and stop retrying.
 */
export const AGENT_WAKE_BATCH_MAX_COMMANDS = 200;
export const AGENT_WAKE_BATCH_BODY_MAX_BYTES = 256 * 1024;

export async function sendWakeToMachine(
  env: { WS_DO_WORKER: FetcherLike },
  machineId: string,
  command: HostCommand
): Promise<{ attempted: boolean }> {
  const path = `/community-machine/by-id/${encodeURIComponent(machineId)}/forward-agent-wake`;
  const res = await env.WS_DO_WORKER.fetch(`http://internal${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(command),
  });

  if (!res.ok) {
    throw new Error(`sendWakeToMachine: ws-do route returned ${res.status} for machine ${machineId}`);
  }

  return { attempted: parseAttemptedCountReceipt(await res.json()) > 0 };
}

export async function sendWakeBatchToMachine(
  env: { WS_DO_WORKER: FetcherLike },
  machineId: string,
  commands: readonly HostCommand[],
): Promise<{ attempted: boolean }> {
  if (commands.length === 0) return { attempted: false };
  if (commands.length === 1) {
    return sendWakeToMachine(env, machineId, commands[0]!);
  }
  const path = `/community-machine/by-id/${encodeURIComponent(machineId)}/forward-agent-wake-batch`;
  const res = await env.WS_DO_WORKER.fetch(`http://internal${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ commands }),
  });

  if (!res.ok) {
    throw new Error(`sendWakeBatchToMachine: ws-do route returned ${res.status} for machine ${machineId}`);
  }

  return { attempted: parseAttemptedCountReceipt(await res.json()) > 0 };
}

/** Why `buildUnreadWakeCommand` decided NOT to wake — every reason is a permanent, current-state miss the consumer must `ack()`, never `retry()`. */
export type SkipReason =
  | "message_missing"
  | "invalid_message_scope"
  | "self_authored"
  | "bot_missing"
  | "bot_deleted"
  | "bot_unbound"
  | "bot_inactive"
  | "forbidden"
  | "notice_channel_unresolvable"
  | "already_read"
  | "muted"
  | "mention_only";

export type BuildUnreadWakeResult =
  | {
      state: "ready";
      machineId: string;
      command: HostCommand;
    }
  | { state: "skip"; reason: SkipReason };

/**
 * Rebuild an `agent:wake` `HostCommand` from CURRENT D1 state — the queue
 * consumer's core orchestration (plan minimal-wake-queue-unread-notice §3/§4).
 * Re-checks the message, the bot's binding, the bot's current access to the
 * message scope, and the bot's read-state before waking, so a stale queue
 * item (membership revoked, bot rebound to a new machine, already caught up
 * via an earlier `inboxPull`) never produces a bogus or wasted wake.
 *
 * Every `skip` reason here is a PERMANENT current-state miss — the caller
 * `ack()`s the queue message. D1 exceptions propagate (thrown, not
 * returned) so the caller can `retry()` instead.
 *
 * When `env` is provided, also writes a `wake_trigger` audit row and asks
 * ws-do to fan the resulting `community:bot.audit_event` frame to the
 * owner's WS — both best-effort (wrapped in try/catch, MUST NOT block or
 * fail the wake). Callers that don't run in a Workers env (unit tests
 * exercising just the command-building) may omit `env`.
 */
export type WakeAuditInput = {
  botUserId: string;
  ownerUserId: string | null;
  launchId: string;
  messageId: string;
  channel: string;
  seq: number;
  authorId: string;
  senderHandle?: string;
  isMention?: boolean;
};

export type WakeAuditOptions = {
  /** Shared in-flight lookup map so multi-bot audits for the same message query the sender user once. */
  senderHandleByAuthorId?: Map<string, Promise<string | null>>;
};

type PreparedUnreadWake =
  | {
      state: "ready";
      machineId: string;
      command: HostCommand;
      audit: WakeAuditInput;
    }
  | { state: "skip"; reason: SkipReason };

export async function buildUnreadWakeCommandFromResolved(input: {
  botUserId: string;
  name: string | null;
  discriminator: string;
  ownerUserId: string | null;
  machineId: string;
  runtime: string;
  modelName?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  runtimeConfigRevision?: number;
  messageId: string;
  channelId: string;
  channel: ChannelRef;
  channelName?: string | null;
  seq: number;
  authorId: string;
  isMention?: boolean;
  launchId?: string;
}): Promise<{ machineId: string; command: HostCommand; audit: WakeAuditInput }> {
  const launchId = input.launchId ?? await unreadWakeLaunchId({
    botUserId: input.botUserId,
    messageId: input.messageId,
  });
  const cleanChannelName = input.channelName?.trim().slice(0, 200);
  const unreadNotice: UnreadNotice = {
    kind: "unread_notice",
    channel: input.channel,
    latestSeq: input.seq,
    channelId: input.channelId,
    ...(cleanChannelName ? { channelName: cleanChannelName } : {}),
  };
  const agentName = input.name ?? "";
  const config = makeRuntimeConfig({
    runtime: input.runtime,
    model: resolveModelConfig(input.modelName ?? null),
    reasoningEffort: input.reasoningEffort ?? undefined,
    runtimeConfigRevision: input.runtimeConfigRevision ?? 0,
    agentName,
    agentHandle: `@${formatHandle(agentName, input.discriminator)}`,
  });
  const command: HostCommand = {
    type: "agent:wake",
    agentId: input.botUserId,
    config,
    launchId,
    unreadNotice,
  };
  return {
    machineId: input.machineId,
    command,
    audit: {
      botUserId: input.botUserId,
      ownerUserId: input.ownerUserId,
      launchId,
      messageId: input.messageId,
      channel: input.channel,
      seq: input.seq,
      authorId: input.authorId,
      ...(input.isMention !== undefined ? { isMention: input.isMention } : {}),
    },
  };
}

function isPolicyEligible(policy: notificationEligibility.NotificationEligibilityState | undefined): boolean {
  return Boolean(
    policy && policy.isReadable && policy.isUnread && policyAllows(policy.currentLevel, policy.hasAttention),
  );
}

function resolveWakeSkipReason(
  canRead: boolean,
  policy: notificationEligibility.NotificationEligibilityState | undefined,
  channel: ChannelRef | null,
): SkipReason | null {
  if (!canRead) return "forbidden";
  if (!policy) return "message_missing";
  if (!policy.isReadable) return "forbidden";
  if (!policy.isUnread) return "already_read";
  if (!policyAllows(policy.currentLevel, policy.hasAttention)) {
    return policy.currentLevel === "nothing" ? "muted" : "mention_only";
  }
  return channel ? null : "notice_channel_unresolvable";
}

async function prepareUnreadWakeCommand(
  db: Database,
  input: { messageId: string; botUserId: string },
): Promise<PreparedUnreadWake> {
  const [msg, botCtx, policyByUser] = await Promise.all([
    message.getWakeMessageScopeById(db, input.messageId),
    bot.getBotWakeContext(db, input.botUserId),
    notificationEligibility.resolveNotificationEligibilityForUsers(
      db,
      [input.botUserId],
      input.messageId,
    ),
  ]);
  if (!msg) return { state: "skip", reason: "message_missing" };
  if (isSystemMessageType(msg.type)) return { state: "skip", reason: "invalid_message_scope" };
  if (msg.authorId === input.botUserId) return { state: "skip", reason: "self_authored" };
  if (botCtx.state !== "ready") return { state: "skip", reason: botCtx.state };

  const scope = { channelId: msg.channelId };
  const policy = policyByUser.get(input.botUserId);
  const policyEligible = isPolicyEligible(policy);

  const channelNames = new Map<string, string>();
  const [canRead, channel, launchId] = await Promise.all([
    member.canBotReadWakeScope(db, input.botUserId, scope),
    policyEligible
      ? agentInbox.resolveUnreadNoticeChannel(db, scope, input.botUserId, channelNames)
      : Promise.resolve(null),
    policyEligible ? unreadWakeLaunchId({ botUserId: botCtx.botUserId, messageId: msg.id }) : Promise.resolve(""),
  ]);

  const skipReason = resolveWakeSkipReason(canRead, policy, channel);
  if (skipReason) return { state: "skip", reason: skipReason };

  const built = await buildUnreadWakeCommandFromResolved({
    ...botCtx,
    messageId: msg.id,
    channelId: scope.channelId,
    channel: channel!,
    channelName: channelNames.get(scope.channelId),
    seq: msg.seq,
    authorId: msg.authorId,
    launchId,
  });

  return { state: "ready", ...built };
}

const MAX_AUDIT_BROADCAST_EVENTS_PER_POST = 100;

async function postSingleAuditEvent(
  env: WakeDispatchEnv,
  event: {
    botId: string;
    ownerUserId: string;
    id: string;
    kind: "wake_trigger";
    payload: botAuditLog.WakeTriggerPayload;
    createdAt: string;
    launchId: string;
  },
): Promise<void> {
  try {
    const res = await env.WS_DO_WORKER.fetch("http://internal/internal/broadcast-bot-audit-event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });
    void res?.body?.cancel?.()?.catch?.(() => {});
  } catch (err) {
    console.warn("wake_trigger_broadcast_failed", {
      botUserId: event.botId,
      messageId: "messageId" in event.payload ? event.payload.messageId : undefined,
      err: String(err),
    });
  }
}

export async function runWakeTriggerAuditsBatchSafe(
  db: Database,
  env: WakeDispatchEnv | undefined,
  inputs: readonly WakeAuditInput[],
  options?: WakeAuditOptions,
): Promise<void> {
  if (inputs.length === 0) return;

  try {
    const eligible = inputs.filter((input) => Boolean(input.ownerUserId));
    if (eligible.length === 0) return;

    const senderCache = options?.senderHandleByAuthorId ?? new Map<string, Promise<string | null>>();
    const cacheOptions: WakeAuditOptions = { senderHandleByAuthorId: senderCache };

    const missingAuthorIds = [...new Set(
      eligible
        .filter((input) => input.senderHandle === undefined && !senderCache.has(input.authorId))
        .map((input) => input.authorId),
    )];
    if (missingAuthorIds.length > 1) {
      const bulkAuthors = getUsersByIds(db, missingAuthorIds).then(
        (rows) => new Map(rows.map((s) => [s.id, `@${formatHandle(s.name, s.discriminator)}`])),
      );
      for (const authorId of missingAuthorIds) {
        senderCache.set(authorId, bulkAuthors.then((byId) => byId.get(authorId) ?? null));
      }
    }

    const mentionPairs = eligible
      .filter((input) => input.isMention === undefined)
      .map((input) => ({ messageId: input.messageId, userId: input.botUserId }));
    const batchedMentionPairsPromise = mentionPairs.length > 0
      ? mention.listMentionedPairsForMessages(db, mentionPairs)
      : null;

    const resolvedMeta = await Promise.all(
      eligible.map(async (input) => {
        const [senderHandleRes, mentionRes] = await Promise.allSettled([
          input.senderHandle !== undefined
            ? Promise.resolve(input.senderHandle)
            : resolveWakeAuditSenderHandle(db, input.authorId, cacheOptions),
          input.isMention !== undefined
            ? Promise.resolve(input.isMention)
            : batchedMentionPairsPromise!.then((set) =>
                set.has(mention.mentionPairKey(input.messageId, input.botUserId)),
              ),
        ]);
        if (senderHandleRes.status !== "fulfilled" || !senderHandleRes.value) return null;
        return {
          input,
          payload: {
            messageId: input.messageId,
            channel: input.channel,
            seq: input.seq,
            senderId: input.authorId,
            senderHandle: senderHandleRes.value,
            reason: (mentionRes.status === "fulfilled" && mentionRes.value ? "mention" : "unread") as
              | "unread"
              | "mention",
          },
        };
      }),
    );

    const prepared = resolvedMeta.filter(
      (item): item is NonNullable<typeof item> => item !== null,
    );
    if (prepared.length === 0) return;

    const insertedRows = await botAuditLog.insertBotAuditWakeTriggersBatch(
      db,
      prepared.map(({ input, payload }) => ({
        botId: input.botUserId,
        launchId: input.launchId,
        payload,
      })),
    );
    if (!env) return;

    const broadcastEvents = prepared.flatMap(({ input, payload }, index) => {
      const inserted = insertedRows[index];
      if (!inserted || !input.ownerUserId) return [];
      return [
        {
          botId: input.botUserId,
          ownerUserId: input.ownerUserId,
          id: inserted.id,
          kind: "wake_trigger" as const,
          payload,
          createdAt: inserted.createdAt,
          launchId: input.launchId,
        },
      ];
    });
    if (broadcastEvents.length === 0) return;
    if (broadcastEvents.length === 1) {
      await postSingleAuditEvent(env, broadcastEvents[0]!);
      return;
    }

    for (let start = 0; start < broadcastEvents.length; start += MAX_AUDIT_BROADCAST_EVENTS_PER_POST) {
      const chunk = broadcastEvents.slice(start, start + MAX_AUDIT_BROADCAST_EVENTS_PER_POST);
      try {
        const res = await env.WS_DO_WORKER.fetch("http://internal/internal/broadcast-bot-audit-events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ events: chunk }),
        });
        void res?.body?.cancel?.()?.catch?.(() => {});
        // Rolling-deploy fallback: older alook-ws-do without the batch route
        // falls through to upgrade/400/404/426; replay per-event with bounded
        // concurrency (matching AUDIT_BROADCAST_CONCURRENCY = 6).
        if (res && (res.status === 400 || res.status === 404 || res.status === 426)) {
          await mapWithConcurrency(chunk, WAKE_BATCH_MESSAGE_CONCURRENCY, (event) => postSingleAuditEvent(env, event));
        }
      } catch (err) {
        console.warn("wake_trigger_broadcast_batch_failed", {
          count: chunk.length,
          err: String(err),
        });
      }
    }
  } catch (err) {
    console.warn("wake_trigger_audit_batch_failed", {
      count: inputs.length,
      err: String(err),
    });
  }
}

export async function runWakeTriggerAuditSafe(
  db: Database,
  env: WakeDispatchEnv | undefined,
  audit: WakeAuditInput,
  options?: WakeAuditOptions,
): Promise<void> {
  await runWakeTriggerAuditsBatchSafe(db, env, [audit], options);
}

export async function buildUnreadWakeCommand(
  db: Database,
  input: { messageId: string; botUserId: string },
  env?: WakeDispatchEnv
): Promise<BuildUnreadWakeResult> {
  const prepared = await prepareUnreadWakeCommand(db, input);
  if (prepared.state === "skip") return prepared;
  await runWakeTriggerAuditSafe(db, env, prepared.audit);
  return { state: "ready", machineId: prepared.machineId, command: prepared.command };
}

function resolveWakeAuditSenderHandle(
  db: Database,
  authorId: string,
  options?: WakeAuditOptions,
): Promise<string | null> {
  const cache = options?.senderHandleByAuthorId;
  const cached = cache?.get(authorId);
  if (cached) return cached;
  const lookup = getUsersByIds(db, [authorId]).then((rows) => {
    const sender = rows[0];
    return sender ? `@${formatHandle(sender.name, sender.discriminator)}` : null;
  });
  cache?.set(authorId, lookup);
  return lookup;
}

/** Outcome of resolving ONE wake candidate — what every caller (the real queue consumer, and the dev-only inline stand-in) needs to decide what to log. */
export type DispatchOneWakeResult =
  | { outcome: "skip"; reason: SkipReason }
  | { outcome: "attempted" }
  | { outcome: "attempted_nowhere"; machineId: string };

/**
 * The ONE place that decides what happens for a single `{ messageId,
 * botUserId }` wake candidate: rebuild from current D1 state, and forward if
 * `ready`. Every caller — `src/queue-worker`'s real queue consumer AND
 * `src/web`'s dev-only inline stand-in (local Cloudflare Queues can't bridge
 * separate `wrangler dev`/`next dev` processes, so `next dev` calls this
 * directly instead of going through the production queue) — calls this SAME function,
 * so "what a wake candidate resolves to" has exactly one implementation.
 * Callers own their own retry/ack-vs-log semantics on top; this never
 * swallows a `buildUnreadWakeCommand`/`sendWakeToMachine` throw (a transient
 * D1/network failure) — it propagates so the caller can retry.
 */
export interface UnreadWakeBatchContext {
  dispatch(input: { messageId: string; botUserId: string }): Promise<DispatchOneWakeResult>;
}

export interface DispatchOneWakeOptions {
  waitUntil?: (promise: Promise<unknown>) => void;
  batchContext?: UnreadWakeBatchContext;
}

const WAKE_BATCH_TEXT_ENCODER = new TextEncoder();
const WAKE_BATCH_MESSAGE_CONCURRENCY = 6;

function wakeBatchKey(input: { messageId: string; botUserId: string }): string {
  return `${input.messageId}\0${input.botUserId}`;
}

function chunkMachineWakeEntries<T extends { command: HostCommand }>(entries: readonly T[]): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  let currentBytes = 16;
  for (const entry of entries) {
    const cmdBytes = WAKE_BATCH_TEXT_ENCODER.encode(JSON.stringify(entry.command)).byteLength + 1;
    if (
      current.length > 0
      && (current.length >= AGENT_WAKE_BATCH_MAX_COMMANDS
        || currentBytes + cmdBytes > AGENT_WAKE_BATCH_BODY_MAX_BYTES)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 16;
    }
    current.push(entry);
    currentBytes += cmdBytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

export function createUnreadWakeBatchContext(
  db: Database,
  env: { WS_DO_WORKER: FetcherLike },
  inputs: readonly { messageId: string; botUserId: string }[],
  options?: { waitUntil?: (promise: Promise<unknown>) => void; coalesceByMachine?: boolean },
): UnreadWakeBatchContext {
  const byMessage = new Map<string, string[]>();
  const allBotIds = new Set<string>();
  const seenKeys = new Set<string>();
  for (const input of inputs) {
    const key = wakeBatchKey(input);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    allBotIds.add(input.botUserId);
    const bots = byMessage.get(input.messageId);
    if (bots) bots.push(input.botUserId);
    else byMessage.set(input.messageId, [input.botUserId]);
  }

  let runPromise: Promise<Map<string, Promise<DispatchOneWakeResult>>> | null = null;

  const startBatch = (): Promise<Map<string, Promise<DispatchOneWakeResult>>> => {
    if (runPromise) return runPromise;
    runPromise = (async () => {
      const outcomeByKey = new Map<string, Promise<DispatchOneWakeResult>>();
      const setSkip = (key: string, reason: SkipReason) =>
        outcomeByKey.set(key, Promise.resolve({ outcome: "skip", reason }));

      const setRejected = (keys: readonly string[], error: unknown) => {
        const rejected = Promise.reject<DispatchOneWakeResult>(error);
        rejected.catch(() => {});
        for (const key of keys) outcomeByKey.set(key, rejected);
      };

      const messageEntries = [...byMessage.entries()];
      const botCtxPromise = bot.getBotWakeContexts(db, [...allBotIds]);
      botCtxPromise.catch(() => {});
      let prefetchedMessages: Map<
        string,
        NonNullable<Awaited<ReturnType<typeof message.getWakeMessageScopeById>>>
      > | null = null;
      if (byMessage.size > 1 && typeof message.getWakeMessageScopesByIds === "function") {
        try {
          const batchMap = await message.getWakeMessageScopesByIds(db, [...byMessage.keys()]);
          if (batchMap instanceof Map) prefetchedMessages = batchMap;
        } catch {
          prefetchedMessages = null;
        }
      }

      type ReadyBot = Extract<bot.BotWakeContext, { state: "ready" }>;
      type ActiveMessageWork = {
        messageId: string;
        msg: NonNullable<Awaited<ReturnType<typeof message.getWakeMessageScopeById>>>;
        active: Array<{ botUserId: string; botCtx: ReadyBot }>;
      };
      const activeWork: ActiveMessageWork[] = [];
      let botCtxById: Map<string, bot.BotWakeContext>;
      try {
        botCtxById = await botCtxPromise;
      } catch (error) {
        setRejected([...seenKeys], error);
        return outcomeByKey;
      }

      const resolvedMessages = prefetchedMessages ?? new Map<
        string,
        NonNullable<Awaited<ReturnType<typeof message.getWakeMessageScopeById>>> | null
      >();
      if (!prefetchedMessages) {
        await mapWithConcurrency(
          messageEntries,
          WAKE_BATCH_MESSAGE_CONCURRENCY,
          async ([messageId, botIds]) => {
            try {
              resolvedMessages.set(messageId, await message.getWakeMessageScopeById(db, messageId));
            } catch (error) {
              setRejected(botIds.map((botUserId) => wakeBatchKey({ messageId, botUserId })), error);
            }
          },
        );
      }

      for (const [messageId, botIds] of messageEntries) {
        if (!prefetchedMessages && !resolvedMessages.has(messageId)) continue;
        const msg = resolvedMessages.get(messageId) ?? null;
        if (!msg || isSystemMessageType(msg.type)) {
          const reason: SkipReason = msg ? "invalid_message_scope" : "message_missing";
          for (const botUserId of botIds) setSkip(wakeBatchKey({ messageId, botUserId }), reason);
          continue;
        }
        const active: Array<{ botUserId: string; botCtx: ReadyBot }> = [];
        for (const botUserId of botIds) {
          const key = wakeBatchKey({ messageId, botUserId });
          if (msg.authorId === botUserId) { setSkip(key, "self_authored"); continue; }
          const botCtx = botCtxById.get(botUserId) ?? { state: "bot_missing" as const };
          if (botCtx.state !== "ready") { setSkip(key, botCtx.state); continue; }
          active.push({ botUserId, botCtx });
        }
        if (active.length > 0) activeWork.push({ messageId, msg, active });
      }
      if (activeWork.length === 0) return outcomeByKey;

      const botsByChannel = new Map<string, Set<string>>();
      for (const item of activeWork) {
        let set = botsByChannel.get(item.msg.channelId);
        if (!set) {
          set = new Set();
          botsByChannel.set(item.msg.channelId, set);
        }
        for (const { botUserId } of item.active) set.add(botUserId);
      }

      const canReadByChannel = new Map<string, Map<string, boolean>>();
      const channelErrorById = new Map<string, unknown>();
      let eligibilityError: unknown;
      const [eligibilityByMessage] = await Promise.all([
        notificationEligibility
          .resolveNotificationEligibilityBatch(
            db,
            activeWork.map((item) => ({
              messageId: item.messageId,
              userIds: item.active.map((c) => c.botUserId),
            })),
          )
          .catch((error) => {
            eligibilityError = error;
            return null;
          }),
        mapWithConcurrency(
          [...botsByChannel.entries()],
          WAKE_BATCH_MESSAGE_CONCURRENCY,
          async ([channelId, botIdSet]) => {
            try {
              canReadByChannel.set(
                channelId,
                await member.canBotsReadWakeScope(db, [...botIdSet], { channelId }),
              );
            } catch (error) {
              channelErrorById.set(channelId, error);
            }
          },
        ),
      ]);

      if (!eligibilityByMessage) {
        const failedKeys = activeWork.flatMap((w) =>
          w.active.map((c) => wakeBatchKey({ messageId: w.messageId, botUserId: c.botUserId })),
        );
        setRejected(failedKeys, eligibilityError);
        return outcomeByKey;
      }

      const noticeRequests: Array<{ channelId: string; botUserId: string }> = [];
      const noticeNeededKeys = new Set<string>();
      for (const item of activeWork) {
        const chErr = channelErrorById.get(item.msg.channelId);
        if (chErr !== undefined) {
          setRejected(
            item.active.map((c) => wakeBatchKey({ messageId: item.messageId, botUserId: c.botUserId })),
            chErr,
          );
          continue;
        }
        const canReadByBot = canReadByChannel.get(item.msg.channelId);
        const policyByUser = eligibilityByMessage.get(item.messageId);
        for (const { botUserId } of item.active) {
          if (canReadByBot?.get(botUserId) && isPolicyEligible(policyByUser?.get(botUserId))) {
            noticeRequests.push({ channelId: item.msg.channelId, botUserId });
            noticeNeededKeys.add(wakeBatchKey({ messageId: item.messageId, botUserId }));
          }
        }
      }

      const channelNames = new Map<string, string>();
      let noticeByKey = new Map<string, ChannelRef | null>();
      if (noticeRequests.length > 0) {
        try {
          noticeByKey = await agentInbox.resolveUnreadNoticeChannelsBatch(db, noticeRequests, channelNames);
        } catch (error) {
          setRejected([...noticeNeededKeys], error);
        }
      }

      type ReadyEntry = { key: string; machineId: string; command: HostCommand; audit: WakeAuditInput };
      const readyEntries: ReadyEntry[] = [];
      for (const item of activeWork) {
        if (channelErrorById.has(item.msg.channelId)) continue;
        const canReadByBot = canReadByChannel.get(item.msg.channelId);
        const policyByUser = eligibilityByMessage.get(item.messageId);
        const built = await Promise.all(
          item.active.map(async ({ botUserId, botCtx }): Promise<ReadyEntry | null> => {
            const key = wakeBatchKey({ messageId: item.messageId, botUserId });
            if (outcomeByKey.has(key)) return null;
            const channel = noticeByKey.get(
              agentInbox.unreadNoticeChannelKey(item.msg.channelId, botUserId),
            ) ?? null;
            const skipReason = resolveWakeSkipReason(
              Boolean(canReadByBot?.get(botUserId)),
              policyByUser?.get(botUserId),
              channel,
            );
            if (skipReason) { setSkip(key, skipReason); return null; }
            return {
              key,
              ...(await buildUnreadWakeCommandFromResolved({
                ...botCtx,
                messageId: item.msg.id,
                channelId: item.msg.channelId,
                channel: channel!,
                channelName: channelNames.get(item.msg.channelId),
                seq: item.msg.seq,
                authorId: item.msg.authorId,
              })),
            };
          }),
        );
        for (const entry of built) if (entry) readyEntries.push(entry);
      }

      if (readyEntries.length === 0) return outcomeByKey;

      const auditPromise = runWakeTriggerAuditsBatchSafe(db, env, readyEntries.map((e) => e.audit));
      options?.waitUntil?.(auditPromise);

      const groupedByMachine = new Map<string, { machineId: string; entries: ReadyEntry[] }>();
      for (const entry of readyEntries) {
        const groupKey = options?.coalesceByMachine
          ? entry.machineId
          : `${entry.machineId}\0${entry.audit.messageId}`;
        const group = groupedByMachine.get(groupKey);
        if (group) group.entries.push(entry);
        else groupedByMachine.set(groupKey, { machineId: entry.machineId, entries: [entry] });
      }

      const machineChunks: Array<{
        machineId: string;
        chunk: ReadyEntry[];
        resolve: (value: DispatchOneWakeResult) => void;
        reject: (error: unknown) => void;
      }> = [];
      for (const { machineId, entries } of groupedByMachine.values()) {
        for (const chunk of chunkMachineWakeEntries(entries)) {
          let resolve!: (value: DispatchOneWakeResult) => void;
          let reject!: (error: unknown) => void;
          const deferred = new Promise<DispatchOneWakeResult>((res, rej) => {
            resolve = res;
            reject = rej;
          });
          const outcome = options?.waitUntil
            ? deferred
            : deferred.then(async (result) => { await auditPromise; return result; });
          outcome.catch(() => {});
          for (const entry of chunk) outcomeByKey.set(entry.key, outcome);
          machineChunks.push({ machineId, chunk, resolve, reject });
        }
      }

      void mapWithConcurrency(
        machineChunks,
        WAKE_BATCH_MESSAGE_CONCURRENCY,
        async ({ machineId, chunk, resolve, reject }) => {
          try {
            const { attempted } = await sendWakeBatchToMachine(env, machineId, chunk.map((e) => e.command));
            resolve(attempted ? { outcome: "attempted" } : { outcome: "attempted_nowhere", machineId });
          } catch (error) {
            reject(error);
          }
        },
      );

      return outcomeByKey;
    })();
    return runPromise;
  };

  return {
    async dispatch(input) {
      const key = wakeBatchKey(input);
      if (!seenKeys.has(key)) return dispatchOneUnreadWake(db, env, input, options);
      return (await startBatch()).get(key) ?? dispatchOneUnreadWake(db, env, input, options);
    },
  };
}

export async function dispatchOneUnreadWake(
  db: Database,
  env: { WS_DO_WORKER: FetcherLike },
  input: { messageId: string; botUserId: string },
  options?: DispatchOneWakeOptions,
): Promise<DispatchOneWakeResult> {
  if (options?.batchContext) {
    return options.batchContext.dispatch(input);
  }
  const prepared = await prepareUnreadWakeCommand(db, input);
  if (prepared.state === "skip") return { outcome: "skip", reason: prepared.reason };

  const wakePromise = sendWakeToMachine(env, prepared.machineId, prepared.command);
  const auditPromise = runWakeTriggerAuditSafe(db, env, prepared.audit);
  if (options?.waitUntil) {
    options.waitUntil(auditPromise);
    const { attempted } = await wakePromise;
    return attempted ? { outcome: "attempted" } : { outcome: "attempted_nowhere", machineId: prepared.machineId };
  }
  const [{ attempted }] = await Promise.all([wakePromise, auditPromise]);
  return attempted ? { outcome: "attempted" } : { outcome: "attempted_nowhere", machineId: prepared.machineId };
}
