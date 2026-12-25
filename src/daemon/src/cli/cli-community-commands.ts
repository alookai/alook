import type { Command } from "commander";
import type { AckFailure } from "../server/contract.js";
import {
  DM_SERVER,
  formatRef,
  isLocalRef,
  parseLocalClonesTarget,
  parseRef,
} from "../server/contract.js";
import { MAX_CHANNEL_NAME_LENGTH } from "@alook/shared/constants/community";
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
  const rawAckOpt = opts.ack !== undefined ? String(opts.ack).trim() : undefined;
  if (rawAckOpt && rawAckOpt.startsWith("/") && !isLocalRef(rawAckOpt)) {
    let parsed: ReturnType<typeof parseRef>;
    try {
      parsed = parseRef(rawAckOpt);
    } catch (err) {
      throw new CliError(`inbox pull: ${(err as Error).message}`);
    }
    const targetChannel = formatRef({
      server: parsed.server,
      channel: parsed.channel,
      ...(parsed.threadRootSeq !== undefined ? { threadRootSeq: parsed.threadRootSeq } : {}),
    });
    let seq = parsed.seq;
    if (seq === undefined) {
      const { latestSeq } = await api.read({ agentId: agent, channel: targetChannel, limit: 1 });
      if (!latestSeq || latestSeq < 1) {
        return { acked: 0, ackApplied: [], pulledAt: nowLocalISO() };
      }
      seq = latestSeq;
    }
    const result = await api.ack({ agentId: agent, cursors: [{ channel: targetChannel, seq }] });
    return {
      acked: result.applied.length,
      ackApplied: result.applied,
      ...(result.failed.length > 0 ? { failed: result.failed } : {}),
      pulledAt: nowLocalISO(),
    };
  }

  const max = opts.max ? Number(opts.max) : undefined;
  const localAckTarget = rawAckOpt ? parseLocalClonesTarget(rawAckOpt) : null;
  const ack = localAckTarget && localAckTarget.seq === null
    ? rawAckOpt
    : parseAckBeaconOption(opts.ack, "inbox pull");
  const pullStartedAt = performance.now();
  const { messages, hasMore, markedCount, ackCursors, ackBeacon, ackApplied, ackFailed } = await api.inboxPull({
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
    ...(ackBeacon ? { ackBeacon } : {}),
    pulledAt,
    ...(failed ? { failed } : {}),
    ...(ackError ? { ackError } : {}),
    ...(ackDeferred ? { ackDeferred } : {}),
    ...(markedCount > 0
      ? {
          markedReminder: `You have ${markedCount} marked ${markedCount === 1 ? "message" : "messages"}. Resolve ${markedCount === 1 ? "it" : "them"} before going dark unless on hold.`,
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
  const server = typeof opts.server === "string" ? opts.server.trim() : undefined;
  const channel = typeof opts.channel === "string" ? opts.channel.trim() : undefined;
  if (opts.server !== undefined && !server) {
    throw new CliError("channel list: --server cannot be empty");
  }
  if (opts.channel !== undefined && !channel) {
    throw new CliError("channel list: --channel cannot be empty");
  }
  if (server && channel) {
    throw new CliError("channel list: --server and --channel are mutually exclusive");
  }
  if (server && opts.limit !== undefined) {
    throw new CliError("channel list: --limit cannot be combined with --server");
  }
  let limit: number | undefined;
  if (opts.limit !== undefined) {
    const rawLimit = String(opts.limit).trim();
    if (!/^[1-9]\d*$/.test(rawLimit)) {
      throw new CliError("channel list: --limit must be an integer between 1 and 100");
    }
    limit = Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new CliError("channel list: --limit must be an integer between 1 and 100");
    }
  }
  if (channel) {
    try {
      parseRef(channel);
    } catch (err) {
      throw new CliError(`channel list: ${(err as Error).message}`);
    }
    return await api.listChannels({ agentId: agent, channel, ...(limit !== undefined ? { limit } : {}) });
  }
  if (server) {
    return await api.listChannels({ agentId: agent, server });
  }
  return await api.listChannels({ agentId: agent, ...(limit !== undefined ? { limit } : {}) });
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

async function cmdChannelRename(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const channel = opts.channel as string | undefined;
  if (!channel) throw new CliError("channel rename: --channel <ref> is required");

  const rawName = opts.name as string | undefined;
  if (rawName === undefined) throw new CliError("channel rename: --name <name> is required");
  const name = rawName.trim();
  if (!name || name.length > MAX_CHANNEL_NAME_LENGTH) {
    throw new CliError(`channel rename: --name must be 1-${MAX_CHANNEL_NAME_LENGTH} characters`);
  }

  if (isLocalRef(channel)) {
    throw new CliError("channel rename: local clone threads cannot be renamed");
  }
  let parsed: ReturnType<typeof parseRef>;
  try {
    parsed = parseRef(channel);
  } catch {
    throw new CliError("channel rename: malformed channel ref");
  }
  if (parsed.server === DM_SERVER && parsed.threadRootSeq === undefined) {
    throw new CliError("channel rename: DMs cannot be renamed; use a /#N side thread ref");
  }
  if (parsed.seq !== undefined) {
    const targetChannel = formatRef({
      server: parsed.server,
      channel: parsed.channel,
      ...(parsed.threadRootSeq !== undefined ? { threadRootSeq: parsed.threadRootSeq } : {}),
    });
    throw new CliError(
      `channel rename: message refs cannot be renamed; use the /#N side thread ref without trailing #${parsed.seq}`,
      parsed.threadRootSeq !== undefined
        ? `strip the trailing #${parsed.seq}: use --channel "${targetChannel}"`
        : undefined,
    );
  }
  if (parsed.threadRootSeq === undefined) {
    throw new CliError(
      "channel rename: only /#N side threads can be renamed (not top-level channels or group chats)",
    );
  }
  return await api.renameChannel({ agentId: agent, channel, name });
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

  const inbox = silentCommand(program, "inbox", "pull unread messages across channels and advance read waterlines (pull)");
  silentCommand(inbox, "pull", "fetch unread messages from all channels and advance read waterlines (read-only in Work Threads until --ack)")
    .option("--max <n>", "max messages to return")
    .option("--ack <id|ref>", "acknowledge a delivery/pull beacon id (e.g. a7f2) or mark a specific channel/message ref read (e.g. /demo#1234/general)")
    .addHelpText(
      "after",
      [
        "",
        "When to use:",
        "  - Pass --ack <id> when staying silent on an inline delivery beacon (newer beacons ack older ones).",
        "  - Run on `channel not aligned` (with --ack <id> if unacked) and read new messages before deciding what to send.",
        "  - Never chain `inbox pull` or `channel history` with `message send` in one command or parallel tool call.",
        "  - In Local Clone Mode, `inbox pull` advances only local `/.local/clones` waterlines and never affects cloud waterlines.",
        "",
        "Examples:",
        "  alook inbox pull --ack a7f2",
        "  alook inbox pull --max 50",
      ].join("\n"),
    )
    .action(jsonAction(cmdInboxPull));

  const server = silentCommand(
    program,
    "server",
    "list joined servers (list), paginate server rosters (member), join via invite link (join), or leave a server (leave)",
  );
  silentCommand(server, "list", "list servers this agent is a member of").action(jsonAction(cmdServerList));

  silentCommand(server, "member", "list members of a server (paginated; each member carries online + status)")
    .option("--server <handle>", "server name#discriminator handle (from `server list`)")
    .option("--limit <n>", "max members per page")
    .option("--cursor <cursor>", "opaque cursor from a prior page's response (omit for the first page)")
    .addHelpText(
      "after",
      [
        "",
        "Example:",
        '  alook server member --server "demo#1234" --limit 50',
      ].join("\n"),
    )
    .action(jsonAction(cmdServerMember));

  silentCommand(server, "join", "join a server via an owner-created /c/invite/... link or token (server enforces owner-only invites)")
    .option("--invite <link>", "invite URL (/c/invite/...) or bare token")
    .addHelpText(
      "after",
      [
        "",
        "Example:",
        '  alook server join --invite "https://alook.ai/c/invite/..."',
      ].join("\n"),
    )
    .action(jsonAction(cmdServerJoin));

  silentCommand(server, "leave", "leave a server you belong to — run only when your owner asks for that exact server (server owners cannot leave)")
    .option("--server <handle>", "server name#NNNN handle (from `server list`)")
    .action(jsonAction(cmdServerLeave));

  const channel = silentCommand(
    program,
    "channel",
    "list recent conversations, server/DM/group/work channels, or child posts/threads (list), page message history (history), inspect rosters/clones (member), rename side threads (rename), or leave conversations (leave)",
  );

  silentCommand(
    channel,
    "list",
    "list recent active conversations (no flags), channels in one scope (`--server <handle|.dm|.group>`), or active forum posts / side threads (`--channel <ref>`); each item includes `unread`, `last`, and `unrepliedMention`",
  )
    .option("--server <handle>", "server name#discriminator handle (from `server list`), `.dm` for 1:1 DMs, or `.group` for temporary group chats")
    .option("--channel <ref>", "forum, text channel, or group chat ref to list non-archived posts or side threads (/#N); mutually exclusive with --server")
    .option("--limit <n>", "max items for global list or --channel list (default 30, max 100)")
    .addHelpText(
      "after",
      [
        "",
        "Examples:",
        "  alook channel list",
        "  alook channel list --limit 20",
        '  alook channel list --server "demo#1234"',
        "  alook channel list --server .dm",
        "  alook channel list --server .group",
        '  alook channel list --channel "/demo#1234/issues"',
      ].join("\n"),
    )
    .action(jsonAction(cmdChannelList));

  silentCommand(
    channel,
    "history",
    "page messages from a channel, thread, DM, group chat, or /.local/clones (monotonic seqs; reading does not notify others)",
  )
    .option("--channel <ref>", "conversation ref without trailing #N (e.g. /demo#1234/general, /demo#1234/general/#10, /.dm/alice#0001, /.group/<id>, or /.local/clones/#1)")
    .option("--before <seq>", "messages before this seq (fetch older unseen history)")
    .option("--after <seq>", "messages after this seq (fetch newer unseen history)")
    .option("--around <seq>", "messages around this seq (jump to a referenced message on initial lookup)")
    .option("--limit <n>", "max messages to return")
    .addHelpText(
      "after",
      [
        "",
        "Notes:",
        "  - Seq numbers climb monotonically; use --around <seq> for initial jump-to-message lookup and --after / --before for incremental unseen ranges.",
        "  - Never chain `channel history` with `message send` in one command or parallel tool call.",
        "",
        "Examples:",
        '  alook channel history --channel "/demo#1234/general" --around 88 --limit 30',
        '  alook channel history --channel "/demo#1234/general" --after 40 --limit 30',
        '  alook channel history --channel "/demo#1234/general/#10" --limit 50',
      ].join("\n"),
    )
    .action(jsonAction(cmdChannelHistory));

  silentCommand(
    channel,
    "member",
    "inspect members of a private channel, temporary group chat (/.group/<id>), thread, or active local clones (/.local/clones); public channels return a hint pointing at `alook server member`",
  )
    .option("--channel <ref>", "channel/thread/group ref (path-style, or /.local/clones for active clones)")
    .addHelpText(
      "after",
      [
        "",
        "Notes:",
        "  - Verify membership before mentioning someone in a private channel; verify parent-channel access before mentioning someone into a thread.",
        "",
        "Examples:",
        '  alook channel member --channel "/.group/ab12cd34"',
        "  alook channel member --channel /.local/clones",
      ].join("\n"),
    )
    .action(jsonAction(cmdChannelMember));

  silentCommand(
    channel,
    "leave",
    "leave a thread, temporary group chat, or private channel/forum — run only when your owner asks for that exact target (public channels require `server leave`; 1:1 DMs cannot be left)",
  )
    .option("--channel <ref>", "channel/thread/group ref (path-style)")
    .action(jsonAction(cmdChannelLeave));

  silentCommand(
    channel,
    "rename",
    "rename an existing side thread in a text channel (/<server>/<channel>/#N), temporary group chat "
    + "(/.group/<id>/#N), or owner DM (/.dm/<peer>/#N); forum posts keep their opening post title and cannot be renamed",
  )
    .option("--channel <ref>", "side thread ref (e.g. /demo#1234/general/#10, /.group/<id>/#5, or /.dm/<peer>/#5)")
    .option("--name <name>", `short topic name (1-${MAX_CHANNEL_NAME_LENGTH} characters)`)
    .addHelpText(
      "after",
      [
        "",
        "Notes:",
        "  - Only `/#N` side threads in text channels, temporary group chats, or owner DMs can be renamed.",
        "  - Forum posts already carry their title from the opening post and are rejected.",
        "",
        "Examples:",
        '  alook channel rename --channel "/demo#1234/general/#10" --name "Auth timeout investigation"',
        '  alook channel rename --channel "/.dm/alice#0042/#5" --name "Release checklist"',
      ].join("\n"),
    )
    .action(jsonAction(cmdChannelRename));

  const friend = silentCommand(
    program,
    "friend",
    "send friend requests (request), list accepted and pending friends (list), or remove external friends (remove)",
  );

  silentCommand(friend, "request", "send a friend request by handle (owner approves in DM -> pending; same-owner sibling bots auto-accept)")
    .option("--username <name#0042>", "the target's global handle, e.g. Alice#0042")
    .action(jsonAction(cmdFriendRequest));

  silentCommand(friend, "list", "list your friends and pending requests (accepted, pendingOutgoing, pendingIncoming)")
    .action(jsonAction(cmdFriendList));

  silentCommand(
    friend,
    "remove",
    "remove an accepted external friend or cancel your outgoing friend request by handle — run only when your owner asks for that exact target",
  )
    .option("--username <name#0042>", "the target's global handle, e.g. Alice#0042")
    .action(jsonAction(cmdFriendRemove));
}
