import {
  SCALE_PREFIX,
  assertScalePrefixId,
  resolveScalePreset,
} from './constants.mjs'
import {
  routeBenchAccountEmail,
  routeBenchAccountName,
  routeBenchDiscriminator,
  routeBenchSessionId,
  routeBenchUserId,
} from './auth.mjs'

function pad(n, width = 4) {
  return String(n).padStart(width, '0')
}

function isoOffsetMs(baseMs, offsetMs) {
  return new Date(baseMs + offsetMs).toISOString()
}

export function buildScaleTopology(scaleName = 'full', { baseTimestampIso = '2026-06-01T00:00:00.000Z' } = {}) {
  const preset = resolveScalePreset(scaleName)
  const baseMs = Date.parse(baseTimestampIso)
  if (!Number.isFinite(baseMs)) {
    throw new Error(`Invalid baseTimestampIso: ${baseTimestampIso}`)
  }

  const totalUsers = preset.dms + 1
  const users = Array.from({ length: totalUsers }, (_, idx) => ({
    index: idx,
    id: assertScalePrefixId(routeBenchUserId(idx), 'userId'),
    sessionId: assertScalePrefixId(routeBenchSessionId(idx), 'sessionId'),
    name: routeBenchAccountName(idx),
    email: routeBenchAccountEmail(idx),
    discriminator: routeBenchDiscriminator(idx),
  }))
  const viewer = users[0]

  const servers = []
  const categories = []
  const topChannels = []
  const forumPosts = []
  const textThreads = []
  const dms = []
  const friendships = []
  const messagePlans = []

  const hotServerTargetCount = Math.min(preset.hotTargetCount, preset.servers - 1)
  const hotTextTargetCount = Math.min(preset.hotTargetCount, preset.hotServerTextChannels - 1)
  const hotForumTargetCount = Math.min(
    Math.max(1 + preset.otherHotForumsCount, preset.hotTargetCount),
    preset.hotServerForumChannels,
  )

  let hotServerId = null
  let anchorTextChannelId = null
  const hotServerTargets = []
  const hotTextTargets = []
  const hotForumTargets = []
  const hotPostTargets = []
  const hotDmTargets = []
  const hotThreadTargets = []

  for (let s = 0; s < preset.servers; s++) {
    const serverId = assertScalePrefixId(`${SCALE_PREFIX}srv_${pad(s + 1)}`, 'serverId')
    const categoryId = assertScalePrefixId(`${SCALE_PREFIX}cat_${pad(s + 1)}`, 'categoryId')
    const isHotServer = s === 0
    if (isHotServer) hotServerId = serverId

    servers.push({
      id: serverId,
      name: `lt-scale-srv-${pad(s + 1)}`,
      discriminator: String(7000 + (s % 2900)).padStart(4, '0'),
      description: isHotServer
        ? `High-cardinality hot server (${preset.name})`
        : `High-cardinality scale server #${s + 1} (${preset.name})`,
      ownerId: viewer.id,
      createdAt: isoOffsetMs(baseMs, s * 1000),
    })

    categories.push({
      id: categoryId,
      serverId,
      name: 'Public',
      position: 0,
      isPrivate: 0,
      creatorId: viewer.id,
    })

    const textCount = isHotServer ? preset.hotServerTextChannels : preset.otherServerTextChannels
    const forumCount = isHotServer ? preset.hotServerForumChannels : preset.otherServerForumChannels

    for (let t = 0; t < textCount; t++) {
      const channelId = assertScalePrefixId(`${SCALE_PREFIX}ch_t_${pad(s + 1)}_${pad(t + 1)}`, 'channelId')
      const isAnchor = isHotServer && t === 0
      const isHotText = isHotServer && t >= 1 && t <= hotTextTargetCount
      const isHotServerLanding = !isHotServer && s <= hotServerTargetCount && t === 0
      const messageCount = (isAnchor || isHotText || isHotServerLanding)
        ? preset.hotMessagesPerTarget
        : preset.baselineMessagesPerChannel
      const createdAt = isoOffsetMs(baseMs, s * 1000 + t * 10)
      const lastMessageAt = isoOffsetMs(baseMs + 86_400_000, s * 1000 + t * 100 + messageCount)

      topChannels.push({
        id: channelId,
        serverId,
        categoryId,
        name: isAnchor ? 'hot-anchor' : isHotText ? `hot-text-${pad(t, 2)}` : `text-${pad(t + 1, 3)}`,
        type: 'text',
        topic: `Scale text channel ${s + 1}/${t + 1}`,
        position: t,
        creatorId: viewer.id,
        messageCount,
        lastMessageAt,
        createdAt,
      })

      messagePlans.push({
        channelId,
        kind: 'text',
        authorId: viewer.id,
        peerAuthorId: users[1].id,
        count: messageCount,
        startMs: baseMs + 86_400_000 + s * 1000 + t * 100,
        idPrefix: `${SCALE_PREFIX}msg_t_${pad(s + 1)}_${pad(t + 1)}_`,
      })

      if (isAnchor) anchorTextChannelId = channelId
      if (isHotText) {
        hotTextTargets.push({ serverId, channelId })
      }
      if (isHotServerLanding) {
        hotServerTargets.push({ serverId, landingChannelId: channelId })
      }
    }

    for (let f = 0; f < forumCount; f++) {
      const forumId = assertScalePrefixId(`${SCALE_PREFIX}ch_f_${pad(s + 1)}_${pad(f + 1)}`, 'forumId')
      const isPrimaryHotForum = isHotServer && f === 0
      const isSecondaryHotForum = isHotServer && f >= 1 && f <= preset.otherHotForumsCount
      const isFallbackMeasuredForum = isHotServer && f > preset.otherHotForumsCount && f < hotForumTargetCount
      const postCount = isPrimaryHotForum
        ? preset.hotForumPosts
        : isSecondaryHotForum
          ? preset.otherHotForumPostsEach
          : isFallbackMeasuredForum
            ? 5
            : 0
      const createdAt = isoOffsetMs(baseMs, s * 1000 + 500 + f * 10)
      const lastMessageAt = postCount > 0
        ? isoOffsetMs(baseMs + 172_800_000, f * 100_000 + postCount * 1000)
        : null

      topChannels.push({
        id: forumId,
        serverId,
        categoryId,
        name: isPrimaryHotForum ? 'hot-forum-main' : `forum-${pad(f + 1, 2)}`,
        type: 'forum',
        topic: `Scale forum channel ${s + 1}/${f + 1}`,
        position: textCount + f,
        creatorId: viewer.id,
        messageCount: postCount,
        lastMessageAt,
        createdAt,
      })

      if (isPrimaryHotForum || isSecondaryHotForum || isFallbackMeasuredForum) {
        hotForumTargets.push({ serverId, forumId, postCount })
      }

      if (postCount > 0) {
        const hotPostStartIndex = isPrimaryHotForum
          ? Math.max(0, postCount - preset.hotTargetCount)
          : postCount
        const postBaseMs = baseMs + 172_800_000 + f * 100_000

        for (let p = 0; p < postCount; p++) {
          const postOrdinal = p + 1
          const openerMessageId = assertScalePrefixId(
            `${SCALE_PREFIX}msg_fo_${pad(s + 1)}_${pad(f + 1)}_${pad(postOrdinal)}`,
            'openerMessageId',
          )
          const postThreadId = assertScalePrefixId(
            `${SCALE_PREFIX}fp_${pad(s + 1)}_${pad(f + 1)}_${pad(postOrdinal)}`,
            'postThreadId',
          )
          const isHotPost = isPrimaryHotForum && p >= hotPostStartIndex
          const replyCount = isHotPost ? preset.hotMessagesPerTarget : preset.baselineMessagesPerChannel
          const postCreatedMs = postBaseMs + postOrdinal * 1000
          const postCreatedAt = isoOffsetMs(postCreatedMs, 0)
          const postLastMessageAt = isoOffsetMs(postCreatedMs, replyCount * 10)

          forumPosts.push({
            id: postThreadId,
            serverId,
            parentChannelId: forumId,
            openerMessageId,
            openerSeq: postOrdinal,
            name: isHotPost
              ? `Hot Forum Post #${postOrdinal} (${preset.name})`
              : `Forum Post #${postOrdinal}`,
            openerContent: `Forum post opener #${postOrdinal} in forum ${f + 1}: high-cardinality route-switch benchmark discussion.`,
            creatorId: viewer.id,
            messageCount: replyCount,
            createdAt: postCreatedAt,
            lastMessageAt: postLastMessageAt,
          })

          messagePlans.push({
            channelId: postThreadId,
            kind: 'post',
            authorId: viewer.id,
            peerAuthorId: users[1].id,
            count: replyCount,
            startMs: postCreatedMs + 10,
            idPrefix: `${SCALE_PREFIX}msg_fp_${pad(s + 1)}_${pad(f + 1)}_${pad(postOrdinal)}_`,
          })

          if (isHotPost) {
            hotPostTargets.push({
              serverId,
              forumId,
              postId: postThreadId,
              openerMessageId,
              ordinal: postOrdinal,
            })
          }
        }
      }
    }
  }

  // Sort hotPostTargets descending by ordinal so newest posts (top of forum list) come first.
  hotPostTargets.sort((a, b) => b.ordinal - a.ordinal)

  // Side threads attached to the tail messages of anchorTextChannelId so their
  // thread-indicator buttons are visible without scrolling up 900+ rows.
  const anchorPlan = messagePlans.find(plan => plan.channelId === anchorTextChannelId)
  if (!anchorPlan) throw new Error('Anchor text channel message plan missing')
  const threadStartSeq = Math.max(1, anchorPlan.count - preset.threads + 1)
  for (let th = 0; th < preset.threads; th++) {
    const parentSeq = threadStartSeq + th
    const parentMessageId = assertScalePrefixId(
      `${anchorPlan.idPrefix}${pad(parentSeq, 4)}`,
      'parentMessageId',
    )
    const threadId = assertScalePrefixId(`${SCALE_PREFIX}th_${pad(th + 1)}`, 'threadId')
    const isHotThread = th >= Math.max(0, preset.threads - preset.hotTargetCount)
    const replyCount = isHotThread ? preset.hotMessagesPerTarget : preset.baselineMessagesPerChannel
    const threadCreatedMs = baseMs + 259_200_000 + th * 10_000
    const threadCreatedAt = isoOffsetMs(threadCreatedMs, 0)
    const threadLastMessageAt = isoOffsetMs(threadCreatedMs, replyCount * 10)

    textThreads.push({
      id: threadId,
      serverId: hotServerId,
      parentChannelId: anchorTextChannelId,
      parentMessageId,
      parentSeq,
      name: `Side Thread #${th + 1}`,
      creatorId: viewer.id,
      messageCount: replyCount,
      createdAt: threadCreatedAt,
      lastMessageAt: threadLastMessageAt,
    })

    messagePlans.push({
      channelId: threadId,
      kind: 'thread',
      authorId: viewer.id,
      peerAuthorId: users[1].id,
      count: replyCount,
      startMs: threadCreatedMs + 10,
      idPrefix: `${SCALE_PREFIX}msg_th_${pad(th + 1)}_`,
    })

    if (isHotThread) {
      hotThreadTargets.push({
        serverId: hotServerId,
        parentChannelId: anchorTextChannelId,
        parentMessageId,
        threadId,
        ordinal: th + 1,
      })
    }
  }
  // Newest tail messages first so they are right at the bottom of the anchor text channel.
  hotThreadTargets.sort((a, b) => b.ordinal - a.ordinal)

  // DMs + accepted friendships (required for interactive composer `canSend: true`).
  for (let d = 0; d < preset.dms; d++) {
    const peer = users[d + 1]
    const dmId = assertScalePrefixId(`${SCALE_PREFIX}dm_${pad(d + 1)}`, 'dmId')
    const friendshipId = assertScalePrefixId(`${SCALE_PREFIX}fr_${pad(d + 1)}`, 'friendshipId')
    const isHotDm = d < preset.hotTargetCount
    const messageCount = isHotDm ? preset.hotMessagesPerTarget : preset.baselineMessagesPerChannel
    // Give hot DMs the newest lastMessageAt so they sort to the top of the DM sidebar.
    const dmBaseMs = baseMs + 345_600_000 + (preset.dms - d) * 100_000
    const createdAt = isoOffsetMs(dmBaseMs, 0)
    const lastMessageAt = isoOffsetMs(dmBaseMs, messageCount * 10)

    dms.push({
      id: dmId,
      peerUserId: peer.id,
      messageCount,
      createdAt,
      lastMessageAt,
    })

    friendships.push({
      id: friendshipId,
      requesterId: viewer.id,
      addresseeId: peer.id,
      createdAt,
      updatedAt: createdAt,
      resolvedAt: createdAt,
    })

    messagePlans.push({
      channelId: dmId,
      kind: 'dm',
      authorId: viewer.id,
      peerAuthorId: peer.id,
      count: messageCount,
      startMs: dmBaseMs + 10,
      idPrefix: `${SCALE_PREFIX}msg_dm_${pad(d + 1)}_`,
    })

    if (isHotDm) {
      hotDmTargets.push({ dmId, peerUserId: peer.id })
    }
  }

  const totalMessages = messagePlans.reduce((sum, plan) => sum + plan.count, 0) + forumPosts.length

  return {
    scale: preset.name,
    preset,
    viewer,
    users,
    servers,
    categories,
    topChannels,
    forumPosts,
    textThreads,
    dms,
    friendships,
    messagePlans,
    hotTargets: {
      anchor: { serverId: hotServerId, channelId: anchorTextChannelId },
      server: hotServerTargets,
      text: hotTextTargets,
      forum: hotForumTargets,
      post: hotPostTargets,
      dm: hotDmTargets,
      thread: hotThreadTargets,
    },
    summaryCounts: {
      users: users.length,
      servers: servers.length,
      topChannels: topChannels.length,
      hotServerChannels: preset.hotServerTextChannels + preset.hotServerForumChannels,
      forumPosts: forumPosts.length,
      hotForumPosts: preset.hotForumPosts,
      textThreads: textThreads.length,
      dms: dms.length,
      channelsAndPostsTotal: topChannels.length + forumPosts.length,
      messagesTotal: totalMessages,
    },
  }
}
