import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"
import {
  canonicalCallee,
  collectImportAliases,
  enclosingFn,
  isProductionSourcePath,
  lineOf,
  propName,
  strLit,
  unwrap,
  walkRepoFiles,
} from "./ast-scan-helpers"

export type BotWakeViolationKind =
  | "unaudited-wake-site"
  | "extra-wake-site-in-scope"
  | "stale-allowlist-entry"
  | "missing-wake-guard"
  | "missing-gate-function"

export interface BotWakeViolation {
  kind: BotWakeViolationKind
  file: string
  line: number
  key: string
  detail: string
}

export interface BotWakeAllowlistEntry {
  count: number
  requiredGuards: readonly string[]
}

export interface BotWakeGateGuardRule {
  file: string
  fnName: string
  requiredGuards: readonly string[]
}

export interface BotWakeObservedSite {
  key: string
  file: string
  scope: string
  sink: string
  line: number
  scopeNode: ts.Node
  sinkNode: ts.Node
}

export interface BotWakeAuditOptions {
  sourceOverrides?: Readonly<Record<string, string>>
  singleFileOverride?: { file: string; source: string }
  allowlist?: Readonly<Record<string, BotWakeAllowlistEntry>>
  gateRules?: readonly BotWakeGateGuardRule[]
}

export interface BotWakeAuditResult {
  observedSites: BotWakeObservedSite[]
  violations: BotWakeViolation[]
}

const SCAN_ROOTS = [
  "src/api/src",
  "src/ws-do/src",
  "src/shared/src/community",
  "src/shared/src/db/queries/community",
  "src/queue-worker/src",
] as const

const HONO_ROUTE_METHODS = new Set(["get", "post", "put", "patch", "delete", "all", "on"])

const TRACKED_CALL_SINKS = new Set([
  "pushBotEventToMachine", "pushBotEventsBatchToMachine", "sendDirectMachineWakes",
  "sendWakeToMachine", "sendWakeBatchToMachine", "dispatchOneUnreadWake",
  "enqueuePrivateInboxEvent", "createBotWebhookDelivery", "dispatchBotWebhookDelivery",
  "dispatchBotPrivateInboxEvent", "dispatchBotPrivateInboxEventsBatch",
  "resyncBotPrivateInboxForBots", "resyncSystemPrivateInboxForBots",
  "broadcastWakeTyping", "deliverWakeTyping", "forwardMachineWakeRequest",
  "pushMachineInternal", "pushAgentEventToMachine",
  "createScheduleEvent", "updateScheduleEvent",
])

const TRACKED_TRANSPORT_HELPERS = new Set([
  "postMachinePath", "pushMachineManageCommand", "wsDoFetch", "enqueueQueueTasks",
  "forwardMachineCommand", "dispatchMachineCommandRoute", "fanOutStrictGatedMachineCommand",
  "fetch", "send", "sendBatch",
])

const ROOM_TYPING_URL = "http://internal/room/typing"
const FORWARD_WAKE_PATHS = ["/forward-agent-wake", "/forward-agent-wake-batch"] as const
const PUSH_PATH_SEGMENTS = ["/push", "/push-batch"] as const

const s = (requiredGuards: readonly string[], count = 1): BotWakeAllowlistEntry => ({ count, requiredGuards })
const sites = (
  file: string,
  entries: Readonly<Record<string, BotWakeAllowlistEntry>>,
): Record<string, BotWakeAllowlistEntry> =>
  Object.fromEntries(Object.entries(entries).map(([k, v]) => [`${file}#${k}`, v]))
const gate = (file: string, fnName: string, requiredGuards: readonly string[]): BotWakeGateGuardRule => ({
  file, fnName, requiredGuards,
})

/**
 * Exhaustive allowlist of every Bot wake, machine push, private-inbox enqueue/dispatch,
 * and `TYPING_START` emission site across API, WS-DO, Shared, and Queue Worker.
 */
export const BOT_WAKE_SITE_ALLOWLIST: Readonly<Record<string, BotWakeAllowlistEntry>> = {
  ...sites("src/api/src/routes/bots/core.ts", {
    "PATCH /:id#pushBotEventToMachine": s(["call:requireHumanAuth", "call:resolveOwnedBotPrimary"]),
    "DELETE /:id#pushBotEventToMachine": s([
      "call:requireHumanAuth", "call:resolveOwnedBotPrimary", "call:softDeleteBot",
    ]),
  }),
  ...sites("src/api/src/routes/bots/webhooks.ts", {
    "POST /:id/webhooks/:webhookId/test#createBotWebhookDelivery": s([
      "call:requireHumanAuth", "call:resolveOwnedBotPrimary", "call:getBotWebhookById",
    ]),
    "POST /:id/webhooks/:webhookId/test#dispatchBotWebhookDelivery": s([
      "call:requireHumanAuth", "call:resolveOwnedBotPrimary", "call:getBotWebhookById",
    ]),
  }),
  ...sites("src/api/src/routes/channels/item.ts", {
    "PATCH /:id#pushBotEventToMachine": s([
      "call:requireCommunityActor", "call:requireChannelAccess",
      "cond:archived", "cond:canWrite", "call:getBotOwnedBy", "cond:isActive",
    ]),
    "DELETE /:id#pushBotEventToMachine": s([
      "call:requireCommunityActor", "call:resolveChannelAccessPrimary",
      "call:getBotOwnedBy", "call:isBlocked", "call:deleteChannelWithMedia",
    ]),
  }),
  ...sites("src/api/src/routes/daemon/diagnostics-and-im.ts", {
    "POST /im-deliveries#createBotWebhookDelivery": s([
      "call:requireDaemonAuth", "call:getBotOwnedBy", "call:getBotWebhookById", "cmp:transport=daemon_poll",
    ]),
    "POST /resync-wakes#resyncSystemPrivateInboxForBots": s(["call:requireDaemonAuth", "call:listBotsForMachine"]),
    "POST /resync-wakes#dispatchOneUnreadWake": s([
      "call:requireDaemonAuth", "call:listBotsForMachine",
      "call:loadNotificationSettingLookupsForUsers", "call:listAccessVisibleAnchorScopesForUsers",
    ], 2),
  }),
  "src/api/src/routes/messages/external-send.ts#POST /external-send#createBotWebhookDelivery": s([
    "call:requireCommunityActor", "call:requireBotActor", "call:getBotImReplyRef",
    "call:getBotWebhookById", "cond:enabled", "call:isImSenderAllowed",
  ]),
  ...sites("src/api/src/routes/pages-interactive.ts", {
    "POST /:id/send#enqueuePrivateInboxEvent": s([
      "call:requireHumanAuth", "call:checkRateLimit", "call:resolveInteractivePage", "call:resolvePageCreatorBot",
    ]),
    "POST /:id/send#dispatchBotWebhookDelivery": s([
      "call:requireHumanAuth", "call:checkRateLimit", "call:resolveInteractivePage", "call:resolvePageCreatorBot",
    ]),
  }),
  ...sites("src/api/src/routes/schedule.ts", {
    "POST /events#createScheduleEvent": s([
      "call:requireCommunityActor", "call:requireBotActor", "call:resolveScheduleSourceMessageRef",
    ]),
    "PATCH /events/:id#updateScheduleEvent": s([
      "call:requireCommunityActor", "call:requireBotActor",
      "call:requireScheduleEventCreator", "call:resolveScheduleSourceMessageRef",
    ]),
  }),
  "src/api/src/routes/servers/preferences-and-setup.ts#POST /:id/onboard#pushBotEventToMachine": s([
    "call:requireHumanAuth", "call:resolveServerAdminPrimary",
    "call:getBotOwnedBy", "call:getBotWakeContext", "cmp:state=ready",
  ]),
  "src/api/src/routes/users/profile-and-peers.ts#PATCH /me/profile#pushBotEventToMachine": s([
    "call:requireCommunityActor", "call:getBotBindingWithOwner", "cond:isActive", "call:getUserPublic",
  ]),
  "src/api/src/services/account-deletion.ts#scheduleAfterCommit#pushBotEventToMachine": s(["read:botBindings"]),
  ...sites("src/api/src/services/bot-fanout.ts", {
    "fanOutBotActivation#pushBotEventToMachine": s(["call:getUserPublic"]),
    "fanOutBotDeactivation#pushBotEventToMachine": s(["cond:isActive"]),
  }),
  "src/api/src/services/bot-lifecycle.ts#completeBotCreation#pushBotEventToMachine": s([
    "call:getBotWakeContext", "cmp:state=ready",
  ]),
  ...sites("src/api/src/services/bot-push.ts", {
    "pushBotEventsBatchToMachine#pushBotEventToMachine": s([]),
    "pushBotEventsBatchToMachine#postMachinePath:push": s([]),
    "fanOutRemoteLocalClonesTeardown#pushBotEventToMachine": s(["call:listMachinesForUser"]),
  }),
  ...sites("src/api/src/services/bot-webhook-crypto.ts", {
    "dispatchBotWebhookDelivery#dispatchBotPrivateInboxEvent": s([]),
    "dispatchBotWebhookDelivery#pushBotEventToMachine": s([]),
  }),
  ...sites("src/api/src/services/daemon-im-audit.ts", {
    "resyncSystemPrivateInboxForBots#resyncBotPrivateInboxForBots": s([]),
    "resyncSystemPrivateInboxForBots#pushBotEventToMachine": s([]),
    "resyncSystemPrivateInboxForBots#pushBotEventsBatchToMachine": s([]),
  }),
  ...sites("src/api/src/services/message-dispatcher.ts", {
    "dispatchDirectBotWakes#enqueueQueueTasks:bot-wake": s(["call:buildWakeCommandsForCandidates"]),
    "dispatchDirectBotWakes#sendDirectMachineWakes": s(["call:buildWakeCommandsForCandidates"]),
  }),
  "src/api/src/services/owner-approval.ts#wakeBotWithPrompt#pushBotEventToMachine": s([
    "call:getBotWakeContext", "cmp:state=ready",
  ]),
  "src/api/src/services/wake-delivery-transport.ts#sendDirectMachineWakes#sendWakeBatchToMachine": s([]),
  ...sites("src/api/src/services/webhooks/bot-webhook-ingest.ts", {
    "recordWebhookDelivery#createBotWebhookDelivery": s(["read:ownerUserId"]),
    "respondWithWebhookDispatch#dispatchBotWebhookDelivery": s([], 2),
  }),
  "src/queue-worker/src/task-handler.ts#executeQueueTask#dispatchOneUnreadWake": s(["cmp:kind=bot-wake"], 2),
  ...sites("src/shared/src/community/bot-private-inbox-dispatch.ts", {
    "resyncBotPrivateInboxForBots#dispatchBotPrivateInboxEventsBatch": s([
      "call:listPendingPrivateInboxEventsForBots",
    ]),
  }),
  ...sites("src/shared/src/community/wake-dispatch.ts", {
    "sendWakeToMachine#direct-forward-agent-wake": s([]),
    "sendWakeBatchToMachine#sendWakeToMachine": s([]),
    "sendWakeBatchToMachine#direct-forward-agent-wake": s([]),
    "createUnreadWakeBatchContext#sendWakeBatchToMachine": s(["call:resolveWakeSkipReason"]),
    "createUnreadWakeBatchContext#dispatchOneUnreadWake": s([], 2),
    "dispatchOneUnreadWake#sendWakeToMachine": s(["call:prepareUnreadWakeCommand", "cmp:state=skip"]),
  }),
  "src/shared/src/db/queries/community/bot-webhook.ts#createBotWebhookDelivery#enqueuePrivateInboxEvent": s([]),
  "src/shared/src/db/queries/community/schedule.ts#claimDueEventOccurrences#enqueuePrivateInboxEvent": s([
    "cmp:status=pending",
  ]),
  ...sites("src/ws-do/src/owner-schedule-do.ts", {
    "pushAgentEventToMachine#pushMachineInternal": s([]),
    "buildDispatchCallbacks#pushMachineInternal": s([]),
    "enqueueScheduleInboxEvent#enqueuePrivateInboxEvent": s(["read:botUserId"]),
    "alarm#dispatchBotPrivateInboxEventsBatch": s(["call:listDueEventsForOwner", "call:claimDueEventOccurrences"]),
    "alarm#pushAgentEventToMachine": s(["call:listDueEventsForOwner", "call:claimDueEventOccurrences"]),
    "handleResyncBots#resyncBotPrivateInboxForBots": s(["call:hasOwnerMismatch"]),
    "handleResyncBots#pushAgentEventToMachine": s(["call:hasOwnerMismatch"]),
  }),
  ...sites("src/ws-do/src/routes/community-machine-delivery.ts", {
    "handleMachinePush#direct-machine-push": s(["call:getActiveDoNamesForMachine", "call:parseAgentEventBatchBody"]),
    "handleMachineWake#forwardMachineWakeRequest": s([]),
    "handleMachineWakeBatch#forwardMachineWakeRequest": s([
      "call:readBoundedJsonRequest", "call:parseAgentWakeBatchBody",
    ]),
  }),
  ...sites("src/ws-do/src/routes/community-machine-lifecycle.ts", {
    "handleMachineLifecycleCommand#direct-machine-push": s(["cmp:method=POST"]),
    "handleMachineReset#direct-machine-push": s(["call:parseAgentLaunchPayload"]),
    "handleMachineBatchReset#direct-machine-push": s(["call:parseStrictObject", "call:parseAgentLaunchPayload"]),
    "handleMachineNap#direct-machine-push": s(["call:parseAgentLaunchPayload"]),
  }),
  "src/ws-do/src/ws-durable/agent-interrupt.ts#handleUserAgentInterrupt#direct-machine-push": s([
    "cond:sdkReadOnly", "call:allowAgentInterrupt", "call:getBotBindingWithOwner", "cond:isActive", "cond:ownerUserId",
  ]),
  ...sites("src/ws-do/src/ws-durable/machine-control.ts", {
    "handleMachineControlFetch[/forward-agent-wake]#broadcastWakeTyping": s(["pos:attempted"]),
    "handleMachineControlFetch[/forward-agent-wake-batch]#broadcastWakeTyping": s([
      "pos:attempted", "call:readBoundedJsonRequest", "call:parseAgentWakeBatchBody",
    ]),
  }),
  ...sites("src/ws-do/src/ws-durable/machine-wake-typing.ts", {
    "broadcastWakeTyping#deliverWakeTyping": s(["call:resolveWakeTypingTargets"]),
    "emitStop#deliverWakeTyping": s(["arg:deliverWakeTyping:stop"]),
    "deliverWakeTyping#typing-start-emit": s([]),
    "deliverWakeTyping#room-typing-fetch": s([]),
  }),
  ...sites("src/ws-do/src/ws-durable/typing-fanout.ts", {
    "fanOutClientTyping#room-typing-fetch": s(["call:normalizeBrowserPayload", "call:authorizeTypingSender"]),
    "handleClientTypingStart#typing-start-emit": s(["call:serializeTypingFanOut", "call:fanOutClientTyping"]),
  }),
}

/**
 * Required AST guards inside critical authorization, mute/archive, Interactive Page,
 * Schedule, hidden-bot egress, and webhook signature verification gate functions.
 */
export const BOT_WAKE_GATE_GUARD_RULES: readonly BotWakeGateGuardRule[] = [
  gate("src/shared/src/community/doc-storage.ts", "resolvePageDelegation", [
    "call:requireMessageSurfaceCommunicationAccessBatch", "call:isArchivedSurface",
  ]),
  gate("src/shared/src/community/doc-storage.ts", "resolvePageCreatorBot", [
    "call:requireMessageSurfaceCommunicationAccessBatch", "call:isArchivedSurface",
    "call:loadUserNotificationSettingLookup", "call:resolveEffectiveNotificationLevel",
    "call:notificationLevelAllowsMentions", "call:isBlocked",
    "call:resolveHiddenBotServerIds", "call:findBannedServerIds", "call:resolveHiddenBotIds",
  ]),
  gate("src/shared/src/community/bot-private-inbox-dispatch.ts", "evaluateSurfaceAuthRow", [
    "opt:evaluateResolvedAuthRow:includeCommunicationChecks=true", "cond:canWrite", "cond:archived",
    "call:resolveEffectiveNotificationLevel", "call:notificationLevelAllowsMentions",
  ]),
  gate("src/shared/src/community/bot-private-inbox-dispatch.ts", "fetchSurfacesBatch", [
    "call:loadNotificationSettingLookupsForUsers", "call:evaluateSurfaceAuthRow",
  ]),
  gate("src/shared/src/community/bot-private-inbox-dispatch.ts", "canDispatchPagePrivateInboxEvent", [
    "call:resolvePageInteractiveAccess", "call:resolvePageCreatorBot",
  ]),
  gate("src/shared/src/community/bot-private-inbox-dispatch.ts", "dispatchPrivateInboxCore", [
    "call:loadBotWakeContexts", "call:fetchSurfacesBatch", "call:canDispatchPagePrivateInboxEvent",
    "cmp:state=ready", "cond:canRead",
  ]),
  gate("src/api/src/routes/schedule.ts", "resolveScheduleSourceMessageRef", [
    "arg:resolveMessageTarget:communicate", "cond:archived",
  ]),
  gate("src/api/src/routes/schedule.ts", "requireScheduleEventCreator", [
    "opt:evaluateKernelMessageSurfaceAccess:checkCommunication=true",
    "opt:evaluateKernelMessageSurfaceAccess:enforcePostingPolicy=*",
    "cmp:writeBlockedReason=server_read_only", "cond:archived",
  ]),
  gate("src/shared/src/community/wake-dispatch.ts", "prepareUnreadWakeCommand", [
    "call:isSystemMessageType", "call:getBotWakeContext", "call:canBotReadWakeScope", "call:resolveWakeSkipReason",
  ]),
  gate("src/shared/src/community/wake-dispatch.ts", "resolveWakeSkipReason", [
    "call:policyAllows", "cond:isReadable", "cond:isUnread",
  ]),
  gate("src/api/src/services/message-dispatcher-core.ts", "resolveAudienceAndWake", [
    "call:isSystemMessageType", "call:policyAllows", "cond:isReadable", "cond:isUnread",
    "call:findUnattendedPrivateChannelBotIds",
  ]),
  gate("src/api/src/services/message-dispatcher.ts", "createCommittedMessageDispatchHandle", [
    "call:resolveAudienceAndWake",
  ]),
  gate("src/api/src/services/message-dispatcher.ts", "buildLocalMachineWakeCommands", [
    "call:isSystemMessageType", "call:policyAllows", "cond:isReadable", "cond:isUnread",
  ]),
  gate("src/ws-do/src/ws-durable/typing-fanout.ts", "authorizeTypingSender", [
    "opt:resolveAndAuthorize:includeCommunicationChecks=true",
    "cond:canWrite", "call:isThreadParticipant", "cond:dmAreFriends",
  ]),
  gate("src/ws-do/src/ws-durable/ws-actor-egress.ts", "resolveWakeTypingTargets", [
    "call:resolveHiddenBotChannelKeys",
  ]),
  gate("src/ws-do/src/ws-durable/machine-wake-typing.ts", "broadcastWakeTyping", [
    "call:resolveWakeTypingTargets",
  ]),
  gate("src/ws-do/src/ws-durable/machine-wake-typing.ts", "emitStop", [
    "call:isTracked", "arg:deliverWakeTyping:stop",
  ]),
  gate("src/api/src/services/webhooks/bot-webhook-ingest.ts", "ingestBotWebhookInner", [
    "call:hashBotWebhookToken", "call:getBotWebhookByTokenHash", "cond:enabled",
    "call:verifyTelegramSecretToken", "call:verifyFeishuSignature",
    "call:verifySlackWebhookSignature", "call:verifyGitHubWebhookSignature",
  ]),
  gate("src/shared/src/db/queries/community/bot-task.ts", "getTaskAutoUnblockContext", [
    "call:applyFlatChannelReadableFilter",
  ]),
  gate("src/api/src/services/task-reply-auto-unblock.ts", "autoUnblockTaskMarksOnHumanReply", [
    "call:getTaskAutoUnblockContext", "call:getBotWakeContexts", "cmp:state=ready",
  ]),
]

type VarInitMap = ReadonlyMap<string, readonly ts.Expression[]>

const COND_BIN_OPS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
])

function staticText(expr: ts.Expression | undefined, varInits: VarInitMap, seen = new Set<string>()): string[] {
  if (!expr) return []
  const u = unwrap(expr)
  const lit = strLit(u)
  if (lit !== null) return [lit]
  if (ts.isConditionalExpression(u)) {
    return [...staticText(u.whenTrue, varInits, new Set(seen)), ...staticText(u.whenFalse, varInits, new Set(seen))]
  }
  if (ts.isTemplateExpression(u)) {
    let acc = [u.head.text]
    for (const span of u.templateSpans) {
      const subs = staticText(span.expression, varInits, new Set(seen))
      acc = acc.flatMap((pre) => (subs.length ? subs : [""]).map((mid) => `${pre}${mid}${span.literal.text}`))
    }
    return acc
  }
  if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const lefts = staticText(u.left, varInits, new Set(seen))
    const rights = staticText(u.right, varInits, new Set(seen))
    return (lefts.length ? lefts : [""]).flatMap((l) => (rights.length ? rights : [""]).map((r) => l + r))
  }
  if (ts.isIdentifier(u) && !seen.has(u.text)) {
    seen.add(u.text)
    return (varInits.get(u.text) ?? []).flatMap((init) => staticText(init, varInits, new Set(seen)))
  }
  return []
}

function resolveScope(node: ts.Node, sf: ts.SourceFile): { scope: string; scopeNode: ts.Node } {
  let outerFn: { name: string; fnNode: ts.Node } | null = null
  let pathBranch: { path: string; thenNode: ts.Statement } | null = null
  let prev: ts.Node = node
  for (let cur: ts.Node | undefined = node.parent; cur; prev = cur, cur = cur.parent) {
    if (
      ts.isCallExpression(cur)
      && ts.isPropertyAccessExpression(cur.expression)
      && cur.arguments.some((arg) => arg === prev)
    ) {
      const m = cur.expression.name.text
      const a0 = HONO_ROUTE_METHODS.has(m) ? strLit(cur.arguments[0]) : null
      if (m === "on" && a0 && strLit(cur.arguments[1])) {
        return { scope: `${a0.toUpperCase()} ${strLit(cur.arguments[1])}`, scopeNode: cur }
      }
      if (a0?.startsWith("/")) return { scope: `${m.toUpperCase()} ${a0}`, scopeNode: cur }
    }
    if (!pathBranch && ts.isIfStatement(cur) && prev === cur.thenStatement) {
      let branchPath: string | null = null
      const walk = (n: ts.Node) => {
        if (branchPath) return
        if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) {
          for (const [l, r] of [[n.left, n.right], [n.right, n.left]] as const) {
            const ul = unwrap(l)
            const rv = strLit(r)
            if (ts.isPropertyAccessExpression(ul) && ul.name.text === "pathname" && rv?.startsWith("/")) {
              branchPath = rv
            }
          }
        }
        ts.forEachChild(n, walk)
      }
      walk(cur.expression)
      if (branchPath) pathBranch = { path: branchPath, thenNode: cur.thenStatement }
    }
    if (ts.isFunctionDeclaration(cur) && cur.name) outerFn = { name: cur.name.text, fnNode: cur }
    else if (ts.isMethodDeclaration(cur) && cur.name) outerFn = { name: propName(cur.name) ?? "<method>", fnNode: cur }
    else if (
      (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur))
      && cur.parent && ts.isVariableDeclaration(cur.parent) && ts.isIdentifier(cur.parent.name)
    ) {
      outerFn = { name: cur.parent.name.text, fnNode: cur }
    }
  }
  if (outerFn && pathBranch) return { scope: `${outerFn.name}[${pathBranch.path}]`, scopeNode: pathBranch.thenNode }
  if (outerFn) return { scope: outerFn.name, scopeNode: outerFn.fnNode }
  return { scope: enclosingFn(node), scopeNode: sf }
}

function collectFileEnv(sf: ts.SourceFile, aliases: ReadonlyMap<string, string>) {
  const wsEventsNames = new Set<string>(["WS_EVENTS"])
  for (const [local, orig] of aliases) {
    if (orig === "WS_EVENTS") wsEventsNames.add(local)
  }
  const localSinkAliases = new Map<string, string>()
  const typingStartIdents = new Set<string>()
  const varInits = new Map<string, ts.Expression[]>()
  const bindVar = (name: string, init: ts.Expression) => {
    const list = varInits.get(name)
    if (list) list.push(init)
    else varInits.set(name, [init])
  }

  const isTrackedIdent = (name: string) => TRACKED_CALL_SINKS.has(name) || TRACKED_TRANSPORT_HELPERS.has(name)

  const resolveExprSinkName = (expr: ts.Expression): string | null => {
    const u = unwrap(expr)
    if (ts.isIdentifier(u)) {
      const canon = aliases.get(u.text) ?? u.text
      return isTrackedIdent(canon) ? canon : (localSinkAliases.get(u.text) ?? null)
    }
    if (ts.isPropertyAccessExpression(u)) {
      return isTrackedIdent(u.name.text) ? u.name.text : (localSinkAliases.get(u.name.text) ?? null)
    }
    if (ts.isElementAccessExpression(u) && u.argumentExpression) {
      const key = strLit(u.argumentExpression)
      return key && isTrackedIdent(key) ? key : (key ? (localSinkAliases.get(key) ?? null) : null)
    }
    return null
  }

  const isTypingStartExpr = (expr: ts.Expression): boolean => {
    const u = unwrap(expr)
    if (
      staticText(u, varInits).includes("community:typing.start")
      || (ts.isIdentifier(u) && typingStartIdents.has(u.text))
    ) {
      return true
    }
    if (
      (ts.isPropertyAccessExpression(u) && u.name.text === "TYPING_START")
      || (ts.isElementAccessExpression(u) && strLit(u.argumentExpression) === "TYPING_START")
    ) {
      const base = unwrap(u.expression)
      return ts.isIdentifier(base) && wsEventsNames.has(base.text)
    }
    return false
  }

  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name)) {
        bindVar(node.name.text, node.initializer)
        const sink = resolveExprSinkName(node.initializer)
        if (sink) localSinkAliases.set(node.name.text, sink)
        if (isTypingStartExpr(node.initializer)) typingStartIdents.add(node.name.text)
      } else if (ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          if (!ts.isIdentifier(el.name)) continue
          const orig = el.propertyName ? propName(el.propertyName) : el.name.text
          if (orig && isTrackedIdent(orig)) localSinkAliases.set(el.name.text, orig)
          if (orig === "TYPING_START") typingStartIdents.add(el.name.text)
        }
      }
    } else if (ts.isPropertyAssignment(node)) {
      const key = propName(node.name)
      const sink = resolveExprSinkName(node.initializer)
      if (key && sink) localSinkAliases.set(key, sink)
    } else if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "push"
      && ts.isIdentifier(node.expression.expression)
    ) {
      for (const arg of node.arguments) bindVar(node.expression.expression.text, arg)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return { aliases, varInits, resolveExprSinkName, isTypingStartExpr }
}

function subtreeHasBotWakeKind(node: ts.Node, varInits: VarInitMap, seen = new Set<string>()): boolean {
  let matched = false
  const visit = (cur: ts.Node) => {
    if (matched) return
    const kindExpr = ts.isPropertyAssignment(cur) && propName(cur.name) === "kind"
      ? cur.initializer
      : ts.isShorthandPropertyAssignment(cur) && cur.name.text === "kind" ? cur.name : null
    if (kindExpr && staticText(kindExpr, varInits).includes("bot-wake")) {
      matched = true
      return
    }
    if (ts.isIdentifier(cur) && !seen.has(cur.text) && varInits.has(cur.text)) {
      seen.add(cur.text)
      for (const init of varInits.get(cur.text)!) visit(init)
    }
    ts.forEachChild(cur, visit)
  }
  visit(node)
  return matched
}

function classifyUrlSink(urls: readonly string[]): string | null {
  for (const url of urls) {
    const clean = url.replace(/[?#].*$/, "")
    if (clean === ROOM_TYPING_URL || clean.endsWith("/room/typing")) return "room-typing-fetch"
    if (FORWARD_WAKE_PATHS.some((p) => clean.includes(p))) return "direct-forward-agent-wake"
    if (
      clean === "http://internal/push" || clean === "http://internal/push-batch"
      || PUSH_PATH_SEGMENTS.some((p) => clean.includes("/by-id/") && clean.endsWith(p))
    ) {
      return "direct-machine-push"
    }
  }
  return null
}

function extractObjectPropTexts(
  expr: ts.Expression | undefined, key: string, varInits: VarInitMap, seen = new Set<string>(),
): string[] {
  if (!expr) return []
  const u = unwrap(expr)
  if (ts.isObjectLiteralExpression(u)) {
    const out: string[] = []
    for (const prop of u.properties) {
      if (ts.isPropertyAssignment(prop) && propName(prop.name) === key) {
        out.push(...staticText(prop.initializer, varInits))
      } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === key) {
        out.push(...staticText(prop.name, varInits))
      } else if (ts.isSpreadAssignment(prop)) {
        out.push(...extractObjectPropTexts(prop.expression, key, varInits, new Set(seen)))
      }
    }
    return out
  }
  if (ts.isIdentifier(u) && !seen.has(u.text) && varInits.has(u.text)) {
    seen.add(u.text)
    return varInits.get(u.text)!.flatMap((init) => extractObjectPropTexts(init, key, varInits, new Set(seen)))
  }
  return []
}

function resolveUrlPair(input: string, base: string): string {
  try {
    return new URL(input, base).href
  } catch {
    return input
  }
}

function extractFetchTargetUrls(expr: ts.Expression, varInits: VarInitMap, seen = new Set<string>()): string[] {
  const u = unwrap(expr)
  if (ts.isNewExpression(u) && ts.isIdentifier(u.expression) && u.arguments?.[0]) {
    if (u.expression.text === "Request") return extractFetchTargetUrls(u.arguments[0], varInits, seen)
    if (u.expression.text === "URL") {
      const inputs = extractFetchTargetUrls(u.arguments[0], varInits, seen)
      const bases = u.arguments[1] ? staticText(u.arguments[1], varInits) : []
      return bases.length ? inputs.flatMap((inp) => bases.map((b) => resolveUrlPair(inp, b))) : inputs
    }
  }
  if (ts.isIdentifier(u) && !seen.has(u.text) && varInits.has(u.text)) {
    seen.add(u.text)
    return varInits.get(u.text)!.flatMap((init) => extractFetchTargetUrls(init, varInits, new Set(seen)))
  }
  return staticText(u, varInits)
}

function detectSinksInSourceFile(
  relFile: string, sf: ts.SourceFile, aliases: ReadonlyMap<string, string>,
): BotWakeObservedSite[] {
  const env = collectFileEnv(sf, aliases)
  const observed: BotWakeObservedSite[] = []
  const record = (sink: string, sinkNode: ts.Node) => {
    const { scope, scopeNode } = resolveScope(sinkNode, sf)
    observed.push({
      key: `${relFile}#${scope}#${sink}`, file: relFile, scope, sink, line: lineOf(sf, sinkNode), scopeNode, sinkNode,
    })
  }

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const resolved = env.resolveExprSinkName(node.expression)
      const callee = resolved ?? canonicalCallee(node.expression, env.aliases)
      if (resolved && TRACKED_CALL_SINKS.has(resolved)) {
        record(resolved, node)
      } else if (
        (callee === "enqueueQueueTasks" && node.arguments[1] && subtreeHasBotWakeKind(node.arguments[1], env.varInits))
        || ((callee === "send" || callee === "sendBatch")
          && node.arguments[0]
          && subtreeHasBotWakeKind(node.arguments[0], env.varInits))
      ) {
        record("enqueueQueueTasks:bot-wake", node)
      } else if (callee === "postMachinePath" || callee === "pushMachineManageCommand") {
        const suffixes = staticText(node.arguments[2], env.varInits).map((v) => v.replace(/[?#].*$/, ""))
        if (suffixes.some((v) => v === "push" || v === "push-batch")) record("postMachinePath:push", node)
        else if (suffixes.some((v) => FORWARD_WAKE_PATHS.some((p) => `/${v}` === p || v.includes(p)))) {
          record("direct-forward-agent-wake", node)
        }
      } else if (
        callee === "forwardMachineCommand"
        || callee === "dispatchMachineCommandRoute"
        || callee === "fanOutStrictGatedMachineCommand"
      ) {
        const dests = callee === "dispatchMachineCommandRoute"
          ? extractObjectPropTexts(node.arguments[1], "destination", env.varInits)
          : staticText(node.arguments[2], env.varInits)
        const kind = classifyUrlSink(
          dests.map((d) => (/^https?:\/\//.test(d) ? d : `http://internal${d.startsWith("/") ? d : `/${d}`}`)),
        )
        if (kind) record(kind, node)
      } else if (callee === "wsDoFetch" && node.arguments[1]) {
        const kind = classifyUrlSink(staticText(node.arguments[1], env.varInits))
        if (kind) record(kind, node)
      } else if (callee === "fetch" && node.arguments[0]) {
        const kind = classifyUrlSink(extractFetchTargetUrls(node.arguments[0], env.varInits))
        if (kind) record(kind, node)
      }
    } else if (
      (ts.isPropertyAssignment(node) && propName(node.name) === "type" && env.isTypingStartExpr(node.initializer))
      || (ts.isShorthandPropertyAssignment(node) && node.name.text === "type" && env.isTypingStartExpr(node.name))
    ) {
      record("typing-start-emit", node)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return observed
}

function isInConditionalContext(
  node: ts.Node, stopAt: ts.Node, allowReturn = true, allowVarHop = true,
): boolean {
  for (let cur: ts.Node | undefined = node; cur && cur !== stopAt; cur = cur.parent) {
    const p: ts.Node | undefined = cur.parent
    if (!p) break
    if (ts.isObjectLiteralExpression(p) || ts.isArrayLiteralExpression(p) || ts.isPropertyAssignment(p)) return false
    if (ts.isCallExpression(p)) {
      if (ts.isIdentifier(p.expression) && p.expression.text === "Boolean") continue
      return false
    }
    if (ts.isConditionalExpression(p)) {
      if (cur === p.condition) return true
      continue
    }
    if (allowVarHop && ts.isVariableDeclaration(p) && cur === p.initializer && ts.isIdentifier(p.name)) {
      const { name: declName } = p
      let usedInCond = false
      const walk = (n: ts.Node) => {
        if (usedInCond) return
        if (
          ts.isIdentifier(n) && n !== declName && n.text === declName.text
          && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)
          && isInConditionalContext(n, stopAt, false, false)
        ) {
          usedInCond = true
          return
        }
        ts.forEachChild(n, walk)
      }
      walk(stopAt)
      return usedInCond
    }
    if ((ts.isIfStatement(p) && cur === p.expression) || (allowReturn && ts.isReturnStatement(p))) return true
    if (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) return true
    if (ts.isBinaryExpression(p) && COND_BIN_OPS.has(p.operatorToken.kind)) return true
  }
  return false
}

function callHasOption(call: ts.CallExpression, key: string, expectedVal: string): boolean {
  for (const arg of call.arguments) {
    const u = unwrap(arg)
    if (!ts.isObjectLiteralExpression(u)) continue
    for (const prop of u.properties) {
      if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === key && expectedVal === "*") return true
      if (!ts.isPropertyAssignment(prop) || propName(prop.name) !== key) continue
      const val = unwrap(prop.initializer)
      if (expectedVal === "*") {
        if (
          val.kind === ts.SyntaxKind.FalseKeyword
          || val.kind === ts.SyntaxKind.NullKeyword
          || (ts.isIdentifier(val) && val.text === "undefined")
        ) {
          continue
        }
        return true
      }
      if (
        (expectedVal === "true" && val.kind === ts.SyntaxKind.TrueKeyword)
        || (expectedVal === "false" && val.kind === ts.SyntaxKind.FalseKeyword)
        || strLit(val) === expectedVal
      ) {
        return true
      }
    }
  }
  return false
}

function astSatisfiesGuard(
  scopeNode: ts.Node,
  sinkNode: ts.Node | null,
  spec: string,
  aliases: ReadonlyMap<string, string>,
): boolean {
  const sep = spec.indexOf(":")
  const kind = spec.slice(0, sep)
  const rest = spec.slice(sep + 1)

  if (kind === "pos" && sinkNode) {
    for (let cur: ts.Node | undefined = sinkNode; cur && cur !== scopeNode; cur = cur.parent) {
      const p: ts.Node | undefined = cur.parent
      if (p && ts.isIfStatement(p) && cur === p.thenStatement) {
        const cond = unwrap(p.expression)
        if (
          ts.isBinaryExpression(cond) && cond.operatorToken.kind === ts.SyntaxKind.GreaterThanToken
          && ts.isIdentifier(unwrap(cond.left)) && (unwrap(cond.left) as ts.Identifier).text === rest
          && ts.isNumericLiteral(unwrap(cond.right)) && (unwrap(cond.right) as ts.NumericLiteral).text === "0"
        ) {
          return true
        }
      }
    }
    return false
  }

  let matched = false
  const visit = (node: ts.Node) => {
    if (matched) return
    if (kind === "call" && ts.isCallExpression(node) && canonicalCallee(node.expression, aliases) === rest) {
      matched = true
      return
    }
    if (kind === "read" || kind === "cond") {
      const boundName = ts.isBindingElement(node)
        ? (node.propertyName ? propName(node.propertyName) : ts.isIdentifier(node.name) ? node.name.text : undefined)
        : undefined
      const isRead = (ts.isPropertyAccessExpression(node) && node.name.text === rest) || boundName === rest
      if (isRead && (kind === "read" || isInConditionalContext(node, scopeNode))) {
        matched = true
        return
      }
    } else if (kind === "cmp" && ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind
      if (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken) {
        const [member, lit] = rest.split("=")
        const check = (l: ts.Expression, r: ts.Expression) => {
          const ul = unwrap(l)
          return ts.isPropertyAccessExpression(ul) && ul.name.text === member && strLit(r) === lit
        }
        if (check(node.left, node.right) || check(node.right, node.left)) {
          matched = true
          return
        }
      }
    } else if (kind === "opt" && ts.isCallExpression(node)) {
      const [fnName, kv] = rest.split(":")
      const [optKey, optVal] = (kv ?? "").split("=")
      if (
        fnName && optKey && optVal
        && canonicalCallee(node.expression, aliases) === fnName
        && callHasOption(node, optKey, optVal)
      ) {
        matched = true
        return
      }
    } else if (kind === "arg" && ts.isCallExpression(node)) {
      const [fnName, expectedArg] = rest.split(":")
      if (
        fnName && expectedArg
        && canonicalCallee(node.expression, aliases) === fnName
        && node.arguments.some((a) => strLit(a) === expectedArg)
      ) {
        matched = true
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  if (ts.isCallExpression(scopeNode)) {
    for (const arg of scopeNode.arguments) visit(arg)
  } else {
    visit(scopeNode)
  }
  return matched
}

function findNamedFunctionNode(sf: ts.SourceFile, fnName: string): ts.Node | null {
  let found: ts.Node | null = null
  const visit = (node: ts.Node) => {
    if (found) return
    if (
      (ts.isFunctionDeclaration(node) && node.name?.text === fnName)
      || (ts.isMethodDeclaration(node) && propName(node.name) === fnName)
    ) {
      found = node
      return
    }
    if (
      ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === fnName && node.initializer
      && (ts.isArrowFunction(unwrap(node.initializer)) || ts.isFunctionExpression(unwrap(node.initializer)))
    ) {
      found = unwrap(node.initializer)
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

export function scanBotWakeContracts(root: string, options?: BotWakeAuditOptions): BotWakeAuditResult {
  const allowlist = options?.allowlist ?? BOT_WAKE_SITE_ALLOWLIST
  const gateRules = options?.gateRules ?? BOT_WAKE_GATE_GUARD_RULES
  const entries = options?.singleFileOverride
    ? [options.singleFileOverride]
    : (() => {
        const files = walkRepoFiles(
          root,
          SCAN_ROOTS,
          (rel) => rel.endsWith(".ts") && isProductionSourcePath(rel) && !rel.endsWith("/test-harness.ts"),
        )
        const byPath = new Map(files.map((e) => [e.file, e.source]))
        for (const [f, src] of Object.entries(options?.sourceOverrides ?? {})) byPath.set(f, src)
        return [...byPath.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([file, source]) => ({ file, source }))
      })()

  const parsedByFile = new Map<string, { sf: ts.SourceFile; aliases: Map<string, string> }>()
  const observedSites: BotWakeObservedSite[] = []
  const violations: BotWakeViolation[] = []
  const push = (kind: BotWakeViolationKind, file: string, line: number, key: string, detail: string) =>
    violations.push({ kind, file, line, key, detail })

  for (const { file, source } of entries) {
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const aliases = collectImportAliases(sf)
    parsedByFile.set(file, { sf, aliases })
    observedSites.push(...detectSinksInSourceFile(file, sf, aliases))
  }

  const sitesByKey = new Map<string, BotWakeObservedSite[]>()
  for (const item of observedSites) {
    const list = sitesByKey.get(item.key)
    if (list) list.push(item)
    else sitesByKey.set(item.key, [item])
  }

  for (const [key, list] of sitesByKey) {
    const rule = Object.hasOwn(allowlist, key) ? allowlist[key] : undefined
    if (!rule) {
      for (const item of list) {
        push(
          "unaudited-wake-site", item.file, item.line, key,
          `Unaudited Bot wake / typing / private-inbox sink "${item.sink}" in ${item.scope}.`,
        )
      }
      continue
    }
    if (list.length > rule.count) {
      const extra = list[rule.count]!
      push(
        "extra-wake-site-in-scope", extra.file, extra.line, key,
        `Expected ${rule.count} call(s) for "${key}" but observed ${list.length}.`,
      )
    }
    const parsed = parsedByFile.get(list[0]!.file)
    if (parsed) {
      for (const item of list) {
        for (const guard of rule.requiredGuards) {
          if (!astSatisfiesGuard(item.scopeNode, item.sinkNode, guard, parsed.aliases)) {
            push(
              "missing-wake-guard", item.file, item.line, key,
              `Wake site "${key}" is missing required guard "${guard}".`,
            )
          }
        }
      }
    }
  }

  for (const [key, rule] of Object.entries(allowlist)) {
    const targetFile = key.slice(0, key.indexOf("#"))
    if (options?.singleFileOverride && targetFile !== options.singleFileOverride.file) continue
    const observedCount = sitesByKey.get(key)?.length ?? 0
    if (observedCount < rule.count) {
      push(
        "stale-allowlist-entry", targetFile, 1, key,
        `Stale BOT_WAKE_SITE_ALLOWLIST entry "${key}": expected ${rule.count}, observed ${observedCount}.`,
      )
    }
  }

  for (const rule of gateRules) {
    if (options?.singleFileOverride && rule.file !== options.singleFileOverride.file) continue
    let parsed = parsedByFile.get(rule.file)
    if (!parsed && existsSync(resolve(root, rule.file))) {
      const src = readFileSync(resolve(root, rule.file), "utf8")
      const sf = ts.createSourceFile(rule.file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
      parsed = { sf, aliases: collectImportAliases(sf) }
      parsedByFile.set(rule.file, parsed)
    }
    const fnNode = parsed ? findNamedFunctionNode(parsed.sf, rule.fnName) : null
    if (!parsed || !fnNode) {
      push(
        "missing-gate-function", rule.file, 1, `${rule.file}#${rule.fnName}`,
        `Required Bot wake/typing guard function "${rule.fnName}" not found in ${rule.file}.`,
      )
      continue
    }
    for (const guard of rule.requiredGuards) {
      if (!astSatisfiesGuard(fnNode, null, guard, parsed.aliases)) {
        push(
          "missing-wake-guard", rule.file, lineOf(parsed.sf, fnNode), `${rule.file}#${rule.fnName}`,
          `Gate function "${rule.fnName}" in ${rule.file} is missing required guard "${guard}".`,
        )
      }
    }
  }

  return { observedSites, violations }
}
