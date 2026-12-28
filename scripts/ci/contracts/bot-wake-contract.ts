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

export type BotWakeGuardRequirement =
  | { kind: "call"; name: string }
  | { kind: "member-read"; name: string }
  | { kind: "guard-compare"; leftMember: string; literal: string }
  | { kind: "if-positive-guard"; ident: string }

export interface BotWakeAllowlistEntry {
  count: number
  requiredGuards: readonly BotWakeGuardRequirement[]
  rationale: string
}

export interface BotWakeGateGuardRule {
  file: string
  fnName: string
  requiredGuards: readonly BotWakeGuardRequirement[]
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

const SCAN_ROOTS = ["src/api/src", "src/ws-do/src"] as const

const HONO_ROUTE_METHODS = new Set(["get", "post", "put", "patch", "delete", "all", "on"])

const TRACKED_CALL_SINKS = new Set([
  "pushBotEventToMachine",
  "pushBotEventsBatchToMachine",
  "sendDirectMachineWakes",
  "sendWakeBatchToMachine",
  "dispatchOneUnreadWake",
  "enqueuePrivateInboxEvent",
  "createBotWebhookDelivery",
  "dispatchBotWebhookDelivery",
  "dispatchBotPrivateInboxEvent",
  "dispatchBotPrivateInboxEventsBatch",
  "resyncBotPrivateInboxForBots",
  "resyncSystemPrivateInboxForBots",
  "broadcastWakeTyping",
  "forwardMachineWakeRequest",
])

const ROOM_TYPING_URL = "http://internal/room/typing"
const FORWARD_WAKE_PATHS = new Set(["/forward-agent-wake", "/forward-agent-wake-batch"])

/**
 * Exhaustive allowlist of every Bot wake, machine push, private-inbox enqueue/dispatch,
 * and `TYPING_START` emission site across `src/api/src/**` and `src/ws-do/src/**`.
 * Key format: `${repoRelativeFile}#${scope}#${sink}`.
 */
export const BOT_WAKE_SITE_ALLOWLIST: Readonly<Record<string, BotWakeAllowlistEntry>> = {
  "src/api/src/routes/bots/core.ts#PATCH /:id#pushBotEventToMachine": {
    count: 1,
    requiredGuards: [
      { kind: "call", name: "requireHumanAuth" },
      { kind: "call", name: "resolveOwnedBotPrimary" },
    ],
    rationale: "Owner-authenticated bot metadata update pushes bot:updated to bound machine.",
  },
  "src/api/src/routes/bots/core.ts#DELETE /:id#pushBotEventToMachine": {
    count: 1,
    requiredGuards: [
      { kind: "call", name: "requireHumanAuth" },
      { kind: "call", name: "resolveOwnedBotPrimary" },
      { kind: "call", name: "softDeleteBot" },
    ],
    rationale: "Owner-authenticated bot deletion pushes bot:removed after softDeleteBot.",
  },
  "src/api/src/routes/bots/webhooks.ts#POST /:id/webhooks/:webhookId/test#createBotWebhookDelivery": {
    count: 1,
    requiredGuards: [
      { kind: "call", name: "requireHumanAuth" },
      { kind: "call", name: "resolveOwnedBotPrimary" },
      { kind: "call", name: "getBotWebhookById" },
    ],
    rationale: "Owner-authenticated webhook test creates delivery row for owned bot webhook.",
  },
  "src/api/src/routes/bots/webhooks.ts#POST /:id/webhooks/:webhookId/test#dispatchBotWebhookDelivery": {
    count: 1,
    requiredGuards: [
      { kind: "call", name: "requireHumanAuth" },
      { kind: "call", name: "resolveOwnedBotPrimary" },
      { kind: "call", name: "getBotWebhookById" },
    ],
    rationale: "Owner-authenticated webhook test dispatches test delivery to owned bot.",
  },
  "src/api/src/routes/channels/item.ts#PATCH /:id#pushBotEventToMachine": {
    count: 1,
    requiredGuards: [
      { kind: "call", name: "requireCommunityActor" },
      { kind: "call", name: "requireChannelAccess" },
      { kind: "member-read", name: "archived" },
      { kind: "member-read", name: "canWrite" },
      { kind: "call", name: "getBotOwnedBy" },
      { kind: "member-read", name: "isActive" },
    ],
    rationale: "Owner renaming DM sidechat pushes sidechat:renamed after access/archive/ownership checks.",
  },
  "src/api/src/routes/channels/item.ts#DELETE /:id#pushBotEventToMachine": {
    count: 1,
    requiredGuards: [
      { kind: "call", name: "requireCommunityActor" },
      { kind: "call", name: "resolveChannelAccessPrimary" },
      { kind: "call", name: "getBotOwnedBy" },
      { kind: "call", name: "isBlocked" },
      { kind: "call", name: "deleteChannelWithMedia" },
    ],
    rationale: "Owner deleting DM sidechat pushes sidechat:deleted after ownership & block checks.",
  },
  "src/api/src/routes/daemon/diagnostics-and-im.ts#POST /im-deliveries#createBotWebhookDelivery": {
    count: 1,
    requiredGuards: [
      { kind: "call", name: "requireDaemonAuth" },
      { kind: "call", name: "getBotOwnedBy" },
      { kind: "call", name: "getBotWebhookById" },
      { kind: "guard-compare", leftMember: "transport", literal: "daemon_poll" },
    ],
    rationale: "Machine-authenticated daemon reports daemon_poll IM delivery for its bound bot.",
  },
  "src/api/src/routes/daemon/diagnostics-and-im.ts#POST /resync-wakes#resyncSystemPrivateInboxForBots": {
    count: 1,
    requiredGuards: [
      { kind: "call", name: "requireDaemonAuth" },
      { kind: "call", name: "listBotsForMachine" },
    ],
    rationale: "Machine-authenticated resync flushes pending private inbox for bots on this machine.",
  },
  "src/api/src/routes/daemon/diagnostics-and-im.ts#POST /resync-wakes#dispatchOneUnreadWake": {
    count: 2,
    requiredGuards: [
      { kind: "call", name: "requireDaemonAuth" },
      { kind: "call", name: "listBotsForMachine" },
      { kind: "call", name: "loadNotificationSettingLookupsForUsers" },
      { kind: "call", name: "listAccessVisibleAnchorScopesForUsers" },
    ],
    rationale: "Machine-authenticated resync wakes bound bots for visible, policy-allowed unread messages.",
  },
  "src/api/src/routes/messages/external-send.ts#POST /external-send#createBotWebhookDelivery": {
    count: 1,
    requiredGuards: [
      { kind: "call", name: "requireCommunityActor" },
      { kind: "call", name: "requireBotActor" },
      { kind: "call", name: "getBotImReplyRef" },
      { kind: "call", name: "getBotWebhookById" },
      { kind: "member-read", name: "enabled" },
      { kind: "call", name: "isImSenderAllowed" },
    ],
    rationale: "Bot external IM reply records outbound delivery after reply-ref, trigger, and policy checks.",
  },
  "src/api/src/routes/pages-interactive.ts#POST /:id/send#enqueuePrivateInboxEvent": {
    count: 1,
    requiredGuards: [
      { kind: "call", name: "requireHumanAuth" },
      { kind: "call", name: "checkRateLimit" },
      { kind: "call", name: "resolveInteractivePage" },
      { kind: "call", name: "resolvePageCreatorBot" },
    ],
    rationale: "Interactive Page notify enqueues private inbox event after Page access & creator bot checks.",
  },
  "src/api/src/routes/pages-interactive.ts#POST /:id/send#dispatchBotWebhookDelivery": {
    count: 1,
    requiredGuards: [
      { kind: "call", name: "requireHumanAuth" },
      { kind: "call", name: "checkRateLimit" },
      { kind: "call", name: "resolveInteractivePage" },
      { kind: "call", name: "resolvePageCreatorBot" },
    ],
    rationale: "Interactive Page notify dispatches enqueued private inbox event to creator bot.",
  },
  "src/api/src/routes/servers/preferences-and-setup.ts#POST /:id/onboard#pushBotEventToMachine": {
    count: 1,
    requiredGuards: [
      { kind: "call", name: "requireHumanAuth" },
      { kind: "call", name: "resolveServerAdminPrimary" },
      { kind: "call", name: "getBotOwnedBy" },
      { kind: "call", name: "getBotWakeContext" },
      { kind: "guard-compare", leftMember: "state", literal: "ready" },
    ],
    rationale: "Server admin onboarding wakes owned ready bot on its bound machine.",
  },
  "src/api/src/routes/users/profile-and-peers.ts#PATCH /me/profile#pushBotEventToMachine": {
    count: 1,
    requiredGuards: [
      { kind: "call", name: "requireCommunityActor" },
      { kind: "call", name: "getBotBindingWithOwner" },
      { kind: "member-read", name: "isActive" },
      { kind: "call", name: "getUserPublic" },
    ],
    rationale: "Active bot updating its own bio pushes bot:updated after verifying resolved owner.",
  },
  "src/api/src/services/account-deletion.ts#scheduleAfterCommit#pushBotEventToMachine": {
    count: 1,
    requiredGuards: [{ kind: "member-read", name: "botBindings" }],
    rationale: "Account deletion fanout notifies bound machines with bot:removed for deleted owner's bots.",
  },
  "src/api/src/services/bot-fanout.ts#fanOutBotActivation#pushBotEventToMachine": {
    count: 1,
    requiredGuards: [{ kind: "call", name: "getUserPublic" }],
    rationale: "Bot activation fanout pushes bot:added to bound host machine.",
  },
  "src/api/src/services/bot-fanout.ts#fanOutBotDeactivation#pushBotEventToMachine": {
    count: 1,
    requiredGuards: [{ kind: "member-read", name: "isActive" }],
    rationale: "Bot deactivation fanout verifies bot is inactive before pushing bot:removed.",
  },
  "src/api/src/services/bot-lifecycle.ts#completeBotCreation#pushBotEventToMachine": {
    count: 1,
    requiredGuards: [
      { kind: "call", name: "getBotWakeContext" },
      { kind: "guard-compare", leftMember: "state", literal: "ready" },
    ],
    rationale: "Bot creation greeting wake checks getBotWakeContext state === ready.",
  },
  "src/api/src/services/bot-lifecycle.ts#notifyBotTriggerDecision#pushBotEventToMachine": {
    count: 1,
    requiredGuards: [
      { kind: "call", name: "getBotWakeContext" },
      { kind: "guard-compare", leftMember: "state", literal: "ready" },
    ],
    rationale: "Owner trigger approval/decline wake checks getBotWakeContext state === ready.",
  },
  "src/api/src/services/bot-push.ts#pushBotEventsBatchToMachine#pushBotEventToMachine": {
    count: 1,
    requiredGuards: [{ kind: "call", name: "postMachinePath" }],
    rationale: "Batch push helper delegates single-command batches to pushBotEventToMachine.",
  },
  "src/api/src/services/bot-push.ts#fanOutRemoteLocalClonesTeardown#pushBotEventToMachine": {
    count: 1,
    requiredGuards: [{ kind: "call", name: "listMachinesForUser" }],
    rationale: "Remote local-clones teardown scopes target machines via owner listMachinesForUser.",
  },
  "src/api/src/services/bot-webhook-crypto.ts#dispatchBotWebhookDelivery#dispatchBotPrivateInboxEvent": {
    count: 1,
    requiredGuards: [{ kind: "call", name: "pushBotEventToMachine" }],
    rationale: "Webhook delivery dispatcher delegates to shared private-inbox dispatcher.",
  },
  "src/api/src/services/bot-webhook-crypto.ts#dispatchBotWebhookDelivery#pushBotEventToMachine": {
    count: 1,
    requiredGuards: [{ kind: "call", name: "dispatchBotPrivateInboxEvent" }],
    rationale: "Private-inbox dispatch callback pushes agent:event to verified bot machine.",
  },
  "src/api/src/services/daemon-im-audit.ts#resyncSystemPrivateInboxForBots#resyncBotPrivateInboxForBots": {
    count: 1,
    requiredGuards: [{ kind: "call", name: "pushBotEventToMachine" }],
    rationale: "Private-inbox resync adapter delegates to shared resyncBotPrivateInboxForBots.",
  },
  "src/api/src/services/daemon-im-audit.ts#resyncSystemPrivateInboxForBots#pushBotEventToMachine": {
    count: 1,
    requiredGuards: [{ kind: "call", name: "resyncBotPrivateInboxForBots" }],
    rationale: "Single-event resync callback inside resyncBotPrivateInboxForBots.",
  },
  "src/api/src/services/daemon-im-audit.ts#resyncSystemPrivateInboxForBots#pushBotEventsBatchToMachine": {
    count: 1,
    requiredGuards: [{ kind: "call", name: "resyncBotPrivateInboxForBots" }],
    rationale: "Batch-event resync callback inside resyncBotPrivateInboxForBots.",
  },
  "src/api/src/services/message-dispatcher.ts#dispatchDirectBotWakes#enqueueQueueTasks:bot-wake": {
    count: 1,
    requiredGuards: [{ kind: "call", name: "buildWakeCommandsForCandidates" }],
    rationale: "Fallback queue enqueue for eligible wake candidates when direct wake fails.",
  },
  "src/api/src/services/message-dispatcher.ts#dispatchDirectBotWakes#sendDirectMachineWakes": {
    count: 1,
    requiredGuards: [{ kind: "call", name: "buildWakeCommandsForCandidates" }],
    rationale: "Direct wake transport for policy-eligible wake candidates from resolveAudienceAndWakePlan.",
  },
  "src/api/src/services/server-domain.ts#completeServerSetupApproval#pushBotEventToMachine": {
    count: 1,
    requiredGuards: [
      { kind: "call", name: "getBotWakeContext" },
      { kind: "guard-compare", leftMember: "state", literal: "ready" },
    ],
    rationale: "Owner server-setup approval wakes requesting bot only when wakeContext.state === ready.",
  },
  "src/api/src/services/wake-delivery-transport.ts#sendDirectMachineWakes#sendWakeBatchToMachine": {
    count: 1,
    requiredGuards: [{ kind: "call", name: "chunkCommands" }],
    rationale: "Direct wake transport chunks wake frames before posting via shared sendWakeBatchToMachine.",
  },
  "src/api/src/services/webhooks/bot-webhook-ingest.ts#recordWebhookDelivery#createBotWebhookDelivery": {
    count: 1,
    requiredGuards: [{ kind: "member-read", name: "ownerUserId" }],
    rationale: "Internal webhook ingest helper scoped to authenticated StoredBotWebhook row.",
  },
  "src/api/src/services/webhooks/bot-webhook-ingest.ts#respondWithWebhookDispatch#dispatchBotWebhookDelivery": {
    count: 2,
    requiredGuards: [{ kind: "call", name: "jsonResponse" }],
    rationale: "Internal webhook ingest async/sync dispatcher called after signature verification.",
  },
  "src/ws-do/src/owner-schedule-do.ts#enqueueScheduleInboxEvent#enqueuePrivateInboxEvent": {
    count: 1,
    requiredGuards: [{ kind: "member-read", name: "botUserId" }],
    rationale: "Owner schedule DO enqueues private inbox event for claimed schedule run.",
  },
  "src/ws-do/src/owner-schedule-do.ts#alarm#dispatchBotPrivateInboxEventsBatch": {
    count: 1,
    requiredGuards: [
      { kind: "call", name: "listDueEventsForOwner" },
      { kind: "call", name: "claimDueEventOccurrences" },
    ],
    rationale: "Owner schedule DO alarm dispatches only owner-scoped claimed due occurrences.",
  },
  "src/ws-do/src/owner-schedule-do.ts#handleResyncBots#resyncBotPrivateInboxForBots": {
    count: 1,
    requiredGuards: [{ kind: "call", name: "hasOwnerMismatch" }],
    rationale: "Owner schedule DO resync verifies owner match before flushing pending bot inbox.",
  },
  "src/ws-do/src/routes/community-machine-delivery.ts#handleMachineWake#forwardMachineWakeRequest": {
    count: 1,
    requiredGuards: [{ kind: "call", name: "decodePathSegment" }],
    rationale: "Internal WS-DO machine wake router forwards /forward-agent-wake to active machine DO.",
  },
  "src/ws-do/src/routes/community-machine-delivery.ts#handleMachineWakeBatch#forwardMachineWakeRequest": {
    count: 1,
    requiredGuards: [
      { kind: "call", name: "decodePathSegment" },
      { kind: "call", name: "readBoundedJsonRequest" },
      { kind: "call", name: "parseAgentWakeBatchBody" },
    ],
    rationale: "Internal WS-DO machine wake batch router validates bounded batch before forwarding.",
  },
  "src/ws-do/src/ws-durable/machine-control.ts#broadcastWakeTyping#typing-start-emit": {
    count: 1,
    requiredGuards: [{ kind: "call", name: "resolveWakeTypingTargets" }],
    rationale: "Wake typing emitter routes through resolveWakeTypingTargets (Hide My Bots gate).",
  },
  "src/ws-do/src/ws-durable/machine-control.ts#broadcastWakeTyping#room-typing-fetch": {
    count: 1,
    requiredGuards: [{ kind: "call", name: "resolveWakeTypingTargets" }],
    rationale: "Wake typing room broadcast is gated by resolveWakeTypingTargets channel_room vs owner_unicast.",
  },
  "src/ws-do/src/ws-durable/machine-control.ts#handleMachineControlFetch#broadcastWakeTyping": {
    count: 2,
    requiredGuards: [
      { kind: "if-positive-guard", ident: "attempted" },
      { kind: "call", name: "parseAgentWakeBatchBody" },
    ],
    rationale: "Machine DO emits wake typing only when attempted > 0 on /forward-agent-wake(-batch).",
  },
  "src/ws-do/src/ws-durable/typing-fanout.ts#fanOutClientTyping#room-typing-fetch": {
    count: 1,
    requiredGuards: [
      { kind: "call", name: "normalizeBrowserPayload" },
      { kind: "call", name: "authorizeTypingSender" },
    ],
    rationale: "Client typing room fanout enforces schema normalization and authorizeTypingSender.",
  },
  "src/ws-do/src/ws-durable/typing-fanout.ts#handleClientTypingStart#typing-start-emit": {
    count: 1,
    requiredGuards: [
      { kind: "call", name: "serializeTypingFanOut" },
      { kind: "call", name: "fanOutClientTyping" },
    ],
    rationale: "Client TYPING_START routes through serializeTypingFanOut -> fanOutClientTyping.",
  },
}

/**
 * Required AST guards inside critical wake/typing authorization, mute/archive,
 * hidden-bot egress, and webhook signature verification gate functions.
 */
export const BOT_WAKE_GATE_GUARD_RULES: readonly BotWakeGateGuardRule[] = [
  {
    file: "src/api/src/services/message-dispatcher-core.ts",
    fnName: "resolveAudienceAndWake",
    requiredGuards: [
      { kind: "call", name: "isSystemMessageType" },
      { kind: "call", name: "policyAllows" },
      { kind: "member-read", name: "isReadable" },
      { kind: "member-read", name: "isUnread" },
      { kind: "call", name: "findUnattendedPrivateChannelBotIds" },
    ],
  },
  {
    file: "src/api/src/services/message-dispatcher.ts",
    fnName: "buildLocalMachineWakeCommands",
    requiredGuards: [
      { kind: "call", name: "isSystemMessageType" },
      { kind: "call", name: "policyAllows" },
      { kind: "member-read", name: "isReadable" },
      { kind: "member-read", name: "isUnread" },
    ],
  },
  {
    file: "src/ws-do/src/ws-durable/typing-fanout.ts",
    fnName: "authorizeTypingSender",
    requiredGuards: [
      { kind: "call", name: "resolveAndAuthorize" },
      { kind: "member-read", name: "canWrite" },
      { kind: "call", name: "isThreadParticipant" },
      { kind: "member-read", name: "dmAreFriends" },
    ],
  },
  {
    file: "src/ws-do/src/ws-durable/ws-actor-egress.ts",
    fnName: "resolveWakeTypingTargets",
    requiredGuards: [{ kind: "call", name: "resolveHiddenBotChannelKeys" }],
  },
  {
    file: "src/api/src/services/webhooks/bot-webhook-ingest.ts",
    fnName: "ingestBotWebhookInner",
    requiredGuards: [
      { kind: "call", name: "hashBotWebhookToken" },
      { kind: "call", name: "getBotWebhookByTokenHash" },
      { kind: "member-read", name: "enabled" },
      { kind: "call", name: "verifyTelegramSecretToken" },
      { kind: "call", name: "verifyFeishuSignature" },
      { kind: "call", name: "verifySlackWebhookSignature" },
      { kind: "call", name: "verifyGitHubWebhookSignature" },
    ],
  },
]

function stringLiteralText(expr: ts.Expression | undefined): string | null {
  if (!expr) return null
  const inner = unwrap(expr)
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) return inner.text
  return null
}

function resolveEnclosingHonoRoute(node: ts.Node): { routeKey: string; routeCall: ts.CallExpression } | null {
  for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
    if (!ts.isCallExpression(cur) || !ts.isPropertyAccessExpression(cur.expression)) continue
    const method = cur.expression.name.text
    if (!HONO_ROUTE_METHODS.has(method)) continue
    const arg0 = stringLiteralText(cur.arguments[0])
    if (!arg0) continue
    if (method === "on") {
      const arg1 = stringLiteralText(cur.arguments[1])
      if (arg1) return { routeKey: `${arg0.toUpperCase()} ${arg1}`, routeCall: cur }
      continue
    }
    if (arg0.startsWith("/")) {
      return { routeKey: `${method.toUpperCase()} ${arg0}`, routeCall: cur }
    }
  }
  return null
}

function resolveEnclosingFunctionNode(node: ts.Node): { name: string; fnNode: ts.Node } | null {
  let outermost: { name: string; fnNode: ts.Node } | null = null
  for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
    if (ts.isFunctionDeclaration(cur) && cur.name) {
      outermost = { name: cur.name.text, fnNode: cur }
    } else if (ts.isMethodDeclaration(cur) && cur.name) {
      outermost = { name: propName(cur.name) ?? "<method>", fnNode: cur }
    } else if ((ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) && cur.parent) {
      if (ts.isVariableDeclaration(cur.parent) && ts.isIdentifier(cur.parent.name)) {
        outermost = { name: cur.parent.name.text, fnNode: cur }
      }
    }
  }
  return outermost
}

function resolveScope(node: ts.Node, sf: ts.SourceFile): { scope: string; scopeNode: ts.Node } {
  const hono = resolveEnclosingHonoRoute(node)
  if (hono) return { scope: hono.routeKey, scopeNode: hono.routeCall }
  const outer = resolveEnclosingFunctionNode(node)
  if (outer) return { scope: outer.name, scopeNode: outer.fnNode }
  return { scope: enclosingFn(node), scopeNode: sf }
}

function isTypingStartValue(expr: ts.Expression): boolean {
  const inner = unwrap(expr)
  if (stringLiteralText(inner) === "community:typing.start") return true
  return (
    ts.isPropertyAccessExpression(inner)
    && inner.name.text === "TYPING_START"
    && ts.isIdentifier(unwrap(inner.expression))
    && (unwrap(inner.expression) as ts.Identifier).text === "WS_EVENTS"
  )
}

function hasObjectPropString(node: ts.Node, key: string, value: string): boolean {
  let matched = false
  const visit = (cur: ts.Node) => {
    if (matched) return
    if (
      ts.isPropertyAssignment(cur)
      && propName(cur.name) === key
      && stringLiteralText(cur.initializer) === value
    ) {
      matched = true
      return
    }
    ts.forEachChild(cur, visit)
  }
  visit(node)
  return matched
}

function isForwardWakePathExpr(expr: ts.Expression | undefined): boolean {
  if (!expr) return false
  const inner = unwrap(expr)
  const lit = stringLiteralText(inner)
  if (lit && (FORWARD_WAKE_PATHS.has(lit) || [...FORWARD_WAKE_PATHS].some((p) => lit.includes(p)))) {
    return true
  }
  if (ts.isTemplateExpression(inner)) {
    const text = inner.head.text + inner.templateSpans.map((s) => s.literal.text).join("")
    return [...FORWARD_WAKE_PATHS].some((p) => text.includes(p))
  }
  return false
}

function detectSinksInSourceFile(relFile: string, sf: ts.SourceFile): BotWakeObservedSite[] {
  const aliases = collectImportAliases(sf)
  const sites: BotWakeObservedSite[] = []
  const record = (sink: string, sinkNode: ts.Node) => {
    const { scope, scopeNode } = resolveScope(sinkNode, sf)
    sites.push({
      key: `${relFile}#${scope}#${sink}`,
      file: relFile,
      scope,
      sink,
      line: lineOf(sf, sinkNode),
      scopeNode,
      sinkNode,
    })
  }

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = canonicalCallee(node.expression, aliases)
      if (callee && TRACKED_CALL_SINKS.has(callee)) {
        record(callee, node)
      } else if (
        callee === "enqueueQueueTasks"
        && node.arguments[1]
        && hasObjectPropString(node.arguments[1], "kind", "bot-wake")
      ) {
        record("enqueueQueueTasks:bot-wake", node)
      } else if (
        (callee === "postMachinePath" || callee === "wsDoFetch")
        && node.arguments.some((arg) => isForwardWakePathExpr(arg))
      ) {
        record("direct-forward-agent-wake", node)
      }
    } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Request") {
      const urlLit = stringLiteralText(node.arguments?.[0])
      if (urlLit === ROOM_TYPING_URL) {
        record("room-typing-fetch", node)
      } else if (
        relFile !== "src/ws-do/src/routes/community-machine-delivery.ts"
        && isForwardWakePathExpr(node.arguments?.[0])
      ) {
        record("direct-forward-agent-wake", node)
      }
    } else if (
      ts.isPropertyAssignment(node)
      && propName(node.name) === "type"
      && isTypingStartValue(node.initializer)
    ) {
      record("typing-start-emit", node)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return sites
}

function astSatisfiesGuard(
  scopeNode: ts.Node,
  sinkNode: ts.Node | null,
  guard: BotWakeGuardRequirement,
  aliases: ReadonlyMap<string, string>,
): boolean {
  if (guard.kind === "if-positive-guard" && sinkNode) {
    for (let cur: ts.Node | undefined = sinkNode; cur && cur !== scopeNode; cur = cur.parent) {
      const p: ts.Node | undefined = cur.parent
      if (p && ts.isIfStatement(p) && cur === p.thenStatement) {
        const cond = unwrap(p.expression)
        if (
          ts.isBinaryExpression(cond)
          && cond.operatorToken.kind === ts.SyntaxKind.GreaterThanToken
          && ts.isIdentifier(unwrap(cond.left))
          && (unwrap(cond.left) as ts.Identifier).text === guard.ident
          && ts.isNumericLiteral(unwrap(cond.right))
          && (unwrap(cond.right) as ts.NumericLiteral).text === "0"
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
    if (guard.kind === "call" && ts.isCallExpression(node)) {
      if (canonicalCallee(node.expression, aliases) === guard.name) {
        matched = true
        return
      }
    } else if (guard.kind === "member-read") {
      if (ts.isPropertyAccessExpression(node) && node.name.text === guard.name) {
        matched = true
        return
      }
      if (ts.isBindingElement(node)) {
        const bound = node.propertyName
          ? propName(node.propertyName)
          : ts.isIdentifier(node.name) ? node.name.text : undefined
        if (bound === guard.name) {
          matched = true
          return
        }
      }
    } else if (guard.kind === "guard-compare" && ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind
      if (
        op === ts.SyntaxKind.EqualsEqualsEqualsToken
        || op === ts.SyntaxKind.ExclamationEqualsEqualsToken
      ) {
        const checkSide = (lhs: ts.Expression, rhs: ts.Expression) => {
          const uLhs = unwrap(lhs)
          return (
            ts.isPropertyAccessExpression(uLhs)
            && uLhs.name.text === guard.leftMember
            && stringLiteralText(rhs) === guard.literal
          )
        }
        if (checkSide(node.left, node.right) || checkSide(node.right, node.left)) {
          matched = true
          return
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(scopeNode)
  return matched
}

function formatGuardRequirement(guard: BotWakeGuardRequirement): string {
  if (guard.kind === "call") return `call ${guard.name}()`
  if (guard.kind === "member-read") return `read .${guard.name}`
  if (guard.kind === "guard-compare") return `compare .${guard.leftMember} with "${guard.literal}"`
  return `guard if (${guard.ident} > 0)`
}

function findNamedFunctionNode(sf: ts.SourceFile, fnName: string): ts.Node | null {
  let found: ts.Node | null = null
  const visit = (node: ts.Node) => {
    if (found) return
    if (ts.isFunctionDeclaration(node) && node.name?.text === fnName) {
      found = node
      return
    }
    if (ts.isMethodDeclaration(node) && propName(node.name) === fnName) {
      found = node
      return
    }
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.name.text === fnName
      && node.initializer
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

function isScannableProdTs(relPath: string): boolean {
  return (
    relPath.endsWith(".ts")
    && isProductionSourcePath(relPath)
    && !relPath.endsWith("/test-harness.ts")
  )
}

export function scanBotWakeContracts(
  root: string,
  options?: BotWakeAuditOptions,
): BotWakeAuditResult {
  const allowlist = options?.allowlist ?? BOT_WAKE_SITE_ALLOWLIST
  const gateRules = options?.gateRules ?? BOT_WAKE_GATE_GUARD_RULES

  const entries: Array<{ file: string; source: string }> = options?.singleFileOverride
    ? [options.singleFileOverride]
    : (() => {
        const files = walkRepoFiles(root, SCAN_ROOTS, (relPath) => isScannableProdTs(relPath))
        const byPath = new Map(files.map((entry) => [entry.file, entry.source]))
        if (options?.sourceOverrides) {
          for (const [file, source] of Object.entries(options.sourceOverrides)) {
            byPath.set(file, source)
          }
        }
        return [...byPath.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([file, source]) => ({ file, source }))
      })()

  const parsedByFile = new Map<string, { sf: ts.SourceFile; aliases: Map<string, string> }>()
  const observedSites: BotWakeObservedSite[] = []
  const violations: BotWakeViolation[] = []

  for (const { file, source } of entries) {
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const aliases = collectImportAliases(sf)
    parsedByFile.set(file, { sf, aliases })
    observedSites.push(...detectSinksInSourceFile(file, sf))
  }

  const sitesByKey = new Map<string, BotWakeObservedSite[]>()
  for (const site of observedSites) {
    const list = sitesByKey.get(site.key)
    if (list) list.push(site)
    else sitesByKey.set(site.key, [site])
  }

  for (const [key, sites] of sitesByKey) {
    const rule = Object.hasOwn(allowlist, key) ? allowlist[key] : undefined
    if (!rule) {
      for (const site of sites) {
        violations.push({
          kind: "unaudited-wake-site",
          file: site.file,
          line: site.line,
          key,
          detail:
            `Unaudited Bot wake / typing / private-inbox sink "${site.sink}" in ${site.scope}. `
            + "Audit its auth/write/mute/hidden-bot guards and register it in BOT_WAKE_SITE_ALLOWLIST.",
        })
      }
      continue
    }

    if (sites.length > rule.count) {
      const extra = sites[rule.count]!
      violations.push({
        kind: "extra-wake-site-in-scope",
        file: extra.file,
        line: extra.line,
        key,
        detail: `Expected ${rule.count} call(s) for "${key}" but observed ${sites.length}.`,
      })
    }

    const parsed = parsedByFile.get(sites[0]!.file)
    if (parsed) {
      for (const site of sites) {
        for (const guard of rule.requiredGuards) {
          if (!astSatisfiesGuard(site.scopeNode, site.sinkNode, guard, parsed.aliases)) {
            violations.push({
              kind: "missing-wake-guard",
              file: site.file,
              line: site.line,
              key,
              detail: `Wake site "${key}" is missing required guard: ${formatGuardRequirement(guard)}.`,
            })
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
      violations.push({
        kind: "stale-allowlist-entry",
        file: targetFile,
        line: 1,
        key,
        detail:
          `Stale BOT_WAKE_SITE_ALLOWLIST entry "${key}": expected ${rule.count} site(s), `
          + `observed ${observedCount}.`,
      })
    }
  }

  for (const rule of gateRules) {
    if (options?.singleFileOverride && rule.file !== options.singleFileOverride.file) continue
    let parsed = parsedByFile.get(rule.file)
    if (!parsed) {
      const fullPath = resolve(root, rule.file)
      if (existsSync(fullPath)) {
        const sf = ts.createSourceFile(
          rule.file,
          readFileSync(fullPath, "utf8"),
          ts.ScriptTarget.Latest,
          true,
          ts.ScriptKind.TS,
        )
        parsed = { sf, aliases: collectImportAliases(sf) }
        parsedByFile.set(rule.file, parsed)
      }
    }
    const fnNode = parsed ? findNamedFunctionNode(parsed.sf, rule.fnName) : null
    if (!parsed || !fnNode) {
      violations.push({
        kind: "missing-gate-function",
        file: rule.file,
        line: 1,
        key: `${rule.file}#${rule.fnName}`,
        detail: `Required Bot wake/typing guard function "${rule.fnName}" not found in ${rule.file}.`,
      })
      continue
    }
    for (const guard of rule.requiredGuards) {
      if (!astSatisfiesGuard(fnNode, null, guard, parsed.aliases)) {
        violations.push({
          kind: "missing-wake-guard",
          file: rule.file,
          line: lineOf(parsed.sf, fnNode),
          key: `${rule.file}#${rule.fnName}`,
          detail:
            `Gate function "${rule.fnName}" in ${rule.file} is missing required guard: `
            + `${formatGuardRequirement(guard)}.`,
        })
      }
    }
  }

  return { observedSites, violations }
}
