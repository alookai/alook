import type { Command } from "commander";
import type { AckFailure } from "../server/contract.js";
import { DM_SERVER, formatRef, isLocalRef, parseRef } from "../server/contract.js";
import { parseInviteToken } from "@alook/shared/lib/invite-link";
import { nowLocalISO } from "../util/local-time.js";
import { formatAgentMessages } from "../util/agent-message.js";
import { buildAckCursorsForMessages } from "../manager/unread-delivery.js";
import { silentCommand } from "./command-helpers.js";
import {
  CliError,
  agentId,
  createJsonAction,
  getApi,
  parseAckBeaconOption,
} from "./cli-runtime.js";

// The agent tool stops waiting after 10 seconds. Do not start an acknowledgement
// once the pull has consumed the first nine, leaving the normal ack/output path
// one second of headroom at that outer boundary.
const INBOX_PULL_OUTPUT_DEADLINE_MS = 9_000;

async function cmdInboxPull(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const max = opts.max ? Number(opts.max) : undefined;
  const ack = parseAckBeaconOption(opts.ack, "inbox pull");
  const pullStartedAt = performance.now();
  const { messages, hasMore, markedCount, ackCursors, ackApplied, ackFailed } = await api.inboxPull({
    agentId: agent,
    max,
    ...(ack ? { ack } : {}),
    ackPulled: true,
  });
  const pullElapsedMs = performance.now() - pullStartedAt;
  const pulledAt = nowLocalISO();

  let acked = 0;
  let ackError: string | undefined;
  let failed: AckFailure[] | undefined;
  let ackDeferred: { reason: "slow_pull"; thresholdMs: number; elapsedMs: number } | undefined;
  if (Array.isArray(ackApplied)) {
    acked = ackApplied.length;
    failed = ackFailed ?? [];
  } else if (messages.length > 0) {
    const fallbackCursors = buildAckCursorsForMessages(messages, ackCursors);
    const localCursorCount = fallbackCursors.filter((c) => isLocalRef(c.channel)).length;
    const cloudCursors = fallbackCursors.filter((c) => !isLocalRef(c.channel));
    if (cloudCursors.length === 0) {
      acked = localCursorCount;
    } else if (pullElapsedMs >= INBOX_PULL_OUTPUT_DEADLINE_MS) {
      acked = localCursorCount;
      ackDeferred = {
        reason: "slow_pull",
        thresholdMs: INBOX_PULL_OUTPUT_DEADLINE_MS,
        elapsedMs: Math.round(pullElapsedMs),
      };
    } else {
      try {
        const result = await api.ack({ agentId: agent, cursors: cloudCursors });
        acked = localCursorCount + result.applied.length;
        failed = result.failed;
      } catch (err) {
        acked = localCursorCount;
        // Keep the successfully pulled messages visible even when the
        // automatic acknowledgement fails.
        ackError = err instanceof Error ? err.message : String(err);
      }
    }
  }

  return {
    messages: formatAgentMessages(messages),
    hasMore,
    acked,
    pulledAt,
    ...(failed ? { failed } : {}),
    ...(ackError ? { ackError } : {}),
    ...(ackDeferred ? { ackDeferred } : {}),
    ...(markedCount > 0
      ? {
          markedReminder: `You have ${markedCount} marked ${markedCount === 1 ? "message" : "messages"}. Resolve ${markedCount === 1 ? "it" : "them"} before going dark unless blocked.`,
        }
      : {}),
  };
}

async function cmdServerList(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const { servers } = await api.listServers({ agentId: agent });
  return { servers };
}

async function cmdServerMember(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const server = opts.server as string;
  if (!server) throw new CliError("server member: --server <name#discriminator> is required");
  let limit: number | undefined;
  if (opts.limit !== undefined) {
    limit = Number(opts.limit);
    if (!Number.isInteger(limit) || limit < 1) {
      throw new CliError("server member: --limit must be a positive integer");
    }
  }
  const cursor = opts.cursor as string | undefined;
  const { members, cursor: nextCursor, hasMore } = await api.listMembers({
    agentId: agent,
    server,
    limit,
    cursor,
  });
  return { members, cursor: nextCursor, hasMore };
}

async function cmdServerJoin(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const raw = opts.invite as string;
  if (!raw) throw new CliError("server join: --invite <link> is required");
  const token = parseInviteToken(raw);
  if (!token) throw new CliError(`server join: could not find an invite token in "${raw}"`);
  const { server } = await api.joinServer({ agentId: agent, invite: token });
  return { server };
}

async function cmdServerLeave(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const server = opts.server as string;
  if (!server) throw new CliError("server leave: --server <name#NNNN> is required");
  return await api.leaveServer({ agentId: agent, server });
}

async function cmdChannelList(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const server = opts.server as string;
  if (!server) throw new CliError("channel list: --server <name#discriminator> is required");
  return await api.listChannels({ agentId: agent, server });
}

async function cmdChannelMember(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const channel = opts.channel as string;
  if (!channel) throw new CliError("channel member: --channel <ref> is required");
  parseRef(channel);
  return await api.channelMember({ agentId: agent, channel });
}

async function cmdChannelLeave(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const channel = opts.channel as string;
  if (!channel) throw new CliError("channel leave: --channel <ref> is required");

  let parsed: ReturnType<typeof parseRef>;
  try {
    parsed = parseRef(channel);
  } catch {
    throw new CliError("channel leave: malformed channel ref");
  }
  if (parsed.server === DM_SERVER) {
    throw new CliError("channel leave: DMs cannot be left");
  }
  if (parsed.seq !== undefined) {
    throw new CliError("channel leave: message refs cannot be left; use a channel or thread-root ref");
  }
  return await api.leaveChannel({ agentId: agent, channel });
}

async function cmdChannelHistory(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const channel = opts.channel as string;
  if (!channel) throw new CliError("channel history: --channel <ref> is required");
  const parsedChannel = parseRef(channel);
  if (parsedChannel.seq !== undefined) {
    const targetChannel = formatRef({
      server: parsedChannel.server,
      channel: parsedChannel.channel,
      ...(parsedChannel.threadRootSeq !== undefined ? { threadRootSeq: parsedChannel.threadRootSeq } : {}),
    });
    throw new CliError(
      `channel history: --channel must be a channel, thread, or DM ref without trailing #${parsedChannel.seq}`,
      `strip the trailing #${parsedChannel.seq} from msg_ref: use --channel "${targetChannel}" (with --around ${parsedChannel.seq} to inspect around that message)`,
    );
  }
  const toSeq = (v: unknown): number | undefined => (v === undefined ? undefined : Number(v));
  const { items, hasMore, latestSeq } = await api.read({
    agentId: agent,
    channel,
    before: toSeq(opts.before),
    after: toSeq(opts.after),
    around: toSeq(opts.around),
    limit: toSeq(opts.limit),
  });
  return { items: formatAgentMessages(items), hasMore, ...(latestSeq !== undefined ? { latestSeq } : {}) };
}

async function cmdFriendRequest(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const username = opts.username as string;
  if (!username) throw new CliError("friend request: --username <name#0042> is required");
  // Pass the envelope through verbatim — the discriminated union
  // (`{ status: 'pending', hint }` | `{ status: 'accepted', hint: null }`) is
  // the agent-facing contract; do not collapse `hint: null`.
  return await api.friendRequest({ agentId: agent, username });
}

async function cmdFriendList(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  return await api.listFriends({ agentId: agent });
}

async function cmdFriendRemove(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const username = opts.username as string;
  if (!username) throw new CliError("friend remove: --username <name#0042> is required");
  return await api.friendRemove({ agentId: agent, username });
}

export function registerCommunityCommands(program: Command): void {
  const jsonAction = createJsonAction(program);

  const inbox = silentCommand(program, "inbox", "inbox operations");
  silentCommand(inbox, "pull", "fetch unread messages from all channels and advance their read waterlines")
    .option("--max <n>", "max messages to return")
    .option("--ack <id>", "acknowledge an inline delivery beacon (e.g. a7f2) and return only newer unread messages")
    .action(jsonAction(cmdInboxPull));

  const server = silentCommand(program, "server", "server operations");
  silentCommand(server, "list", "list servers this agent is a member of").action(jsonAction(cmdServerList));

  silentCommand(server, "member", "list members of a server (paginated; each member carries online + status)")
    .option("--server <handle>", "server name#discriminator handle (from `server list`)")
    .option("--limit <n>", "max members per page")
    .option("--cursor <cursor>", "opaque cursor from a prior page's response (omit for the first page)")
    .action(jsonAction(cmdServerMember));

  silentCommand(server, "join", "join a server via an invite link or token")
    .option("--invite <link>", "invite URL or bare token")
    .action(jsonAction(cmdServerJoin));

  silentCommand(server, "leave", "leave a server you belong to (server owners cannot leave)")
    .option("--server <handle>", "server name#NNNN handle (from `server list`)")
    .action(jsonAction(cmdServerLeave));

  const channel = silentCommand(program, "channel", "channel operations");

  silentCommand(channel, "list", "list top-level channels visible to this agent in one server (or pass --server .group for temporary group chats)")
    .option("--server <handle>", "server name#discriminator handle (from `server list`) or `.group` for temporary group chats")
    .action(jsonAction(cmdChannelList));

  silentCommand(channel, "history", "fetch a page of messages from a channel, thread, DM, or group chat")
    .option("--channel <ref>", "channel/thread/DM/group ref (path-style)")
    .option("--before <seq>", "messages before this seq")
    .option("--after <seq>", "messages after this seq")
    .option("--around <seq>", "messages around this seq")
    .option("--limit <n>", "max messages to return")
    .action(jsonAction(cmdChannelHistory));

  silentCommand(channel, "member", "fetch the followed members of a channel, temporary group chat (/.group/<id>), or thread; public channels return a hint pointing at `alook server member`")
    .option("--channel <ref>", "channel/thread/group ref (path-style)")
    .action(jsonAction(cmdChannelMember));

  silentCommand(channel, "leave", "leave a thread, temporary group chat, or private channel/forum (public channels require leaving the server; 1:1 DMs cannot be left)")
    .option("--channel <ref>", "channel/thread/group ref (path-style)")
    .action(jsonAction(cmdChannelLeave));

  const friend = silentCommand(program, "friend", "friend operations");

  silentCommand(friend, "request", "send a friend request by handle (owner approves in DM -> pending; same-owner sibling bots auto-accept)")
    .option("--username <name#0042>", "the target's global handle, e.g. Alice#0042")
    .action(jsonAction(cmdFriendRequest));

  silentCommand(friend, "list", "list your friends and pending requests (accepted, pendingOutgoing, pendingIncoming)")
    .action(jsonAction(cmdFriendList));

  silentCommand(friend, "remove", "remove an accepted external friend or cancel your outgoing friend request by handle")
    .option("--username <name#0042>", "the target's global handle, e.g. Alice#0042")
    .action(jsonAction(cmdFriendRemove));
}
