import { z } from "zod"
import {
  AgentActivityMessageSchema,
  AgentInterruptRequestSchema,
  AgentSessionMessageSchema,
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BOT_RUNTIME_RESYNC_EVENT,
  COMMUNITY_FOCUS_SET_EVENT,
  COMMUNITY_REASONING_DESCRIPTION_MAX,
  COMMUNITY_REASONING_MODELS_MAX,
  DiagnosticCommandAckMessageSchema,
  EmailApproveSendResultFrameSchema,
  EmailConnectResultFrameSchema,
  HostBotAuditEventFrameSchema,
  HostReadyMessageSchema,
  HostRuntimeModelsFrameSchema,
  ImStatusFrameSchema,
  MachineAccountsResultFrameSchema,
  MachineHeartbeatAckMessageSchema,
  MachineTelemetryMessageSchema,
  MachineTunnelResFrameSchema,
  MachineUpdateStatusFrameSchema,
  PiiResultFrameSchema,
  LocalTriggerResultFrameSchema,
  ReasoningEffortSchema,
  RuntimeReasoningCatalogSchema,
  SessionErrorFrameSchema,
  WS_EVENTS,
} from "@alook/shared"
import {
  USER_WS_CLIENT_ACTIVITY_EVENT,
  USER_WS_CONNECTION_VALIDATION_NONCE_MAX_LENGTH,
  USER_WS_DESKTOP_ROLE_EVENT,
} from "@alook/shared/user-ws-validation"

export interface WsFrameBuilderOptions {
  allowInvalid?: boolean
}

const StrictReasoningCatalogSchema = z.strictObject({
  catalogOrigin: z.enum(["native_report", "adapter_suggestions"]).optional(),
  updateMode: z.enum(["live_next_turn", "context_preserving_restart", "unsupported"]),
  defaultModelId: z.string().min(1).max(100).optional(),
  models: z.array(z.strictObject({
    id: z.string().min(1).max(100),
    displayName: z.string().min(1).max(COMMUNITY_REASONING_DESCRIPTION_MAX).optional(),
    supportedReasoningEfforts: z.array(z.strictObject({
      value: ReasoningEffortSchema,
      description: z.string().max(COMMUNITY_REASONING_DESCRIPTION_MAX).optional(),
    })).max(16),
    defaultReasoningEffort: ReasoningEffortSchema.optional(),
  })).max(COMMUNITY_REASONING_MODELS_MAX),
})

function strictify(schema: z.ZodType): z.ZodType {
  if (schema === RuntimeReasoningCatalogSchema) return StrictReasoningCatalogSchema
  const def = schema.def as unknown as Record<string, unknown>
  switch (def.type) {
    case "object": {
      const shape = def.shape as Record<string, z.ZodType>
      const strictShape: Record<string, z.ZodType> = {}
      for (const [key, field] of Object.entries(shape)) strictShape[key] = strictify(field)
      return z.strictObject(strictShape)
    }
    case "union": {
      const options = (def.options as z.ZodType[]).map(strictify)
      return typeof def.discriminator === "string"
        ? z.discriminatedUnion(def.discriminator, options as [z.ZodObject, ...z.ZodObject[]])
        : z.union(options)
    }
    case "array":
      return z.array(strictify(def.element as z.ZodType))
    case "optional":
    case "default":
      return strictify(def.innerType as z.ZodType).optional()
    case "nullable":
      return strictify(def.innerType as z.ZodType).nullable()
    case "catch":
      return strictify(def.innerType as z.ZodType)
    case "pipe":
      return strictify(def.in as z.ZodType)
    default:
      return schema
  }
}

const withStrict = (prod: z.ZodType): readonly z.ZodType[] => [prod, strictify(prod)]

const UserWsNonceSchema = z
  .string()
  .min(1)
  .max(USER_WS_CONNECTION_VALIDATION_NONCE_MAX_LENGTH)
  .regex(/^[A-Za-z0-9_-]+$/)

const CommandAckErrorSchema = z.strictObject({
  code: z.string().min(1),
  message: z.string(),
})

const typingSchema = (type: typeof WS_EVENTS.TYPING_START | typeof WS_EVENTS.TYPING_STOP) => [
  z.strictObject({
    type: z.literal(type),
    schemaVersion: z.literal(BUSINESS_SCHEMA_VERSION),
    channelId: z.string().min(1),
  }),
] as const

const FRAME_SCHEMAS: Readonly<Record<string, readonly z.ZodType[]>> = {
  ready: withStrict(HostReadyMessageSchema),
  agent_activity: withStrict(AgentActivityMessageSchema),
  machine_heartbeat_ack: withStrict(MachineHeartbeatAckMessageSchema),
  diagnostics_ack: withStrict(DiagnosticCommandAckMessageSchema),
  machine_update_status: withStrict(MachineUpdateStatusFrameSchema),
  "session.error": withStrict(SessionErrorFrameSchema),
  machine_telemetry: withStrict(MachineTelemetryMessageSchema),
  agent_session: withStrict(AgentSessionMessageSchema),
  bot_audit_event: withStrict(HostBotAuditEventFrameSchema),
  pii_result: withStrict(PiiResultFrameSchema),
  local_triggers_result: withStrict(LocalTriggerResultFrameSchema),
  accounts_result: withStrict(MachineAccountsResultFrameSchema),
  im_status: withStrict(ImStatusFrameSchema),
  "email:connect_result": withStrict(EmailConnectResultFrameSchema),
  "email:approve_send_result": withStrict(EmailApproveSendResultFrameSchema),
  runtime_models: withStrict(HostRuntimeModelsFrameSchema),
  "machine:tunnel_res": withStrict(MachineTunnelResFrameSchema),
  "agent:interrupt": withStrict(AgentInterruptRequestSchema),
  agent_wake_ack: [z.strictObject({
    type: z.literal("agent_wake_ack"),
    agentId: z.string().min(1),
    launchId: z.string().min(1),
    status: z.enum(["ok", "error"]),
    error: CommandAckErrorSchema.optional(),
  })],
  agent_stopped_ack: [z.strictObject({
    type: z.literal("agent_stopped_ack"),
    agentId: z.string().min(1),
    launchId: z.string().min(1).optional(),
    status: z.enum(["ok", "error"]),
    error: CommandAckErrorSchema.optional(),
  })],
  "connection.ping": [z.strictObject({ type: z.literal("connection.ping"), nonce: UserWsNonceSchema })],
  "connection.pong": [z.strictObject({ type: z.literal("connection.pong"), nonce: UserWsNonceSchema })],
  [USER_WS_CLIENT_ACTIVITY_EVENT]: [z.strictObject({
    type: z.literal(USER_WS_CLIENT_ACTIVITY_EVENT),
    active: z.boolean(),
  })],
  [USER_WS_DESKTOP_ROLE_EVENT]: [z.strictObject({
    type: z.literal(USER_WS_DESKTOP_ROLE_EVENT),
    role: z.enum(["main_computer", "secondary_desktop"]),
  })],
  auth: [z.strictObject({
    type: z.literal("auth"),
    token: z.string().min(1),
    communityContract: z.literal(BUSINESS_SCHEMA_VERSION),
    clientKind: z.enum(["desktop", "web", "mobile"]).optional(),
  })],
  [COMMUNITY_BOT_RUNTIME_RESYNC_EVENT]: [z.strictObject({
    type: z.literal(COMMUNITY_BOT_RUNTIME_RESYNC_EVENT),
    schemaVersion: z.literal(BUSINESS_SCHEMA_VERSION),
  })],
  [COMMUNITY_FOCUS_SET_EVENT]: [z.strictObject({
    type: z.literal(COMMUNITY_FOCUS_SET_EVENT),
    schemaVersion: z.literal(BUSINESS_SCHEMA_VERSION),
    serverId: z.string().min(1).nullable().optional(),
    channelIds: z.array(z.string().min(1)).optional(),
  })],
  [WS_EVENTS.TYPING_START]: typingSchema(WS_EVENTS.TYPING_START),
  [WS_EVENTS.TYPING_STOP]: typingSchema(WS_EVENTS.TYPING_STOP),
}

function failFrame(contextLabel: string, detail: string): never {
  throw new Error(
    `${contextLabel} rejected malformed WS frame: ${detail} `
      + `(pass { allowInvalid: true } for negative tests)`,
  )
}

function assertSchemasValid(
  schemas: readonly z.ZodType[],
  value: unknown,
  contextLabel: string,
  detailPrefix: string,
): void {
  for (const schema of schemas) {
    const parsed = schema.safeParse(value)
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((issue) => `${issue.path.length ? issue.path.map(String).join(".") : "<root>"}: ${issue.message}`)
        .join("; ")
      failFrame(contextLabel, `${detailPrefix}: ${issues}`)
    }
  }
}

export function assertValidReadyTestFrame(
  frame: unknown,
  contextLabel = "makeReadyFrame",
): void {
  assertSchemasValid(FRAME_SCHEMAS.ready!, frame, contextLabel, "ready")
}

export function assertValidWsTestFrame(
  frame: unknown,
  contextLabel = "sendWsJson",
): void {
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) {
    failFrame(contextLabel, "frame must be a plain JSON object")
  }
  const frameType = (frame as Record<string, unknown>).type
  if (typeof frameType !== "string" || frameType.length === 0) {
    failFrame(contextLabel, "frame.type must be a non-empty string")
  }
  const schemas = Object.hasOwn(FRAME_SCHEMAS, frameType) ? FRAME_SCHEMAS[frameType] : undefined
  if (!schemas) {
    failFrame(contextLabel, `unknown WS frame type "${frameType}"`)
  }
  assertSchemasValid(schemas, frame, contextLabel, frameType)
}

export function sendRuntimeWsJson(
  ws: Pick<WebSocket, "send">,
  frame: unknown,
  options?: WsFrameBuilderOptions,
): void {
  if (!options?.allowInvalid) {
    assertValidWsTestFrame(frame, "sendRuntimeWsJson")
  }
  ws.send(JSON.stringify(frame))
}
