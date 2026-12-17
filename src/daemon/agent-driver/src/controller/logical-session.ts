import type {
  AgentDriverHost,
  AgentEvent,
  AgentInteractiveInputResponse,
  AgentInteractiveInputResponseResult,
  AgentMessage,
  AgentSession,
  AgentSessionResult,
  AgentSessionSnapshot,
  BackendCapabilities,
  BackendId,
  CapabilitiesOf,
  ConfigOf,
  DeliveryReceipt,
  ExtensionResult,
  InterruptResult,
  PreparedExecutionResource,
  RuntimeSettingsUpdate,
  RuntimeSettingsUpdateResult,
  StopInput,
  StopReceipt,
} from "../contract.js";
import type {
  AdapterEvent,
  BackendAdapter,
  LaneAdmission,
  RuntimeLane,
} from "../internal/adapter.js";
import { BufferedEventQueue } from "./event-queue.js";
import {
  buildTurnSilence,
  driverError,
  emptySemanticAssembler,
} from "./logical-session-types.js";
import type {
  ActiveTurn,
  CommandRecord,
  LogicalSessionContext,
  LogicalSessionLaunch,
  QueuedCommand,
  SteeringDelivery,
  TurnAdmission,
} from "./logical-session-types.js";
import { buildSessionSnapshot } from "./logical-session-events.js";
import { sendPhysicalLane } from "./logical-session-lane.js";
import { handleAdapterEvent, reopenClosedLane } from "./logical-session-adapter-events.js";
import { flushSafeBoundaryQueue } from "./logical-session-steering.js";
import {
  acceptSessionTurnAdmission,
  completeSessionTurn,
  failSessionBufferOverflow,
  finishSession,
  interruptSessionTurn,
  stopSessionWithRelease,
  updateSessionSettings,
} from "./logical-session-lifecycle.js";
import {
  admitCommand,
  enqueueSessionLaneAdmission,
  queueCommand,
  startNextQueuedTurn,
} from "./logical-session-admission.js";

export class LogicalAgentSession<Specs, Id extends BackendId<Specs>>
implements AgentSession<Specs, Id> {
  readonly capabilities: CapabilitiesOf<Specs, Id>;
  readonly sessionInstanceId: string;
  readonly events;
  readonly closed: Promise<AgentSessionResult>;

  private readonly queued: QueuedCommand[] = [];
  private readonly commands = new Map<string, CommandRecord>();
  private readonly latestCommands = new Map<string, CommandRecord>();
  private readonly commandAdmittedAt = new Map<string, number>();
  private readonly outstandingToolCallIds = new Set<string>();
  private readonly steeringDeliveries = new Set<SteeringDelivery>();
  private readonly pendingSteers: SteeringDelivery[] = [];
  private readonly eventQueue: BufferedEventQueue<AgentEvent<Specs, Id>>;
  private readonly ctx: LogicalSessionContext<Specs, Id>;

  constructor(
    readonly backend: Id,
    config: ConfigOf<Specs, Id>,
    launch: LogicalSessionLaunch,
    adapter: BackendAdapter<Id, ConfigOf<Specs, Id>>,
    capabilities: CapabilitiesOf<Specs, Id>,
    host: AgentDriverHost,
    prepared: PreparedExecutionResource,
    hostReleaseTimeoutMs: number,
    transientStartRetryDelaysMs?: readonly number[],
  ) {
    this.capabilities = capabilities;
    const behavior = this.capabilities as BackendCapabilities;
    const turnSilence = buildTurnSilence(adapter.execution.turnSilence);
    this.sessionInstanceId = host.createId();
    let resolveClosed!: (result: AgentSessionResult) => void;
    this.closed = new Promise((resolve) => { resolveClosed = resolve; });
    this.eventQueue = new BufferedEventQueue(
      () => { void this.stopForConsumer(); },
      () => { void failSessionBufferOverflow(this.ctx); },
    );
    this.events = this.eventQueue.stream;
    this.ctx = {
      backend,
      config,
      launch,
      adapter,
      capabilities,
      behavior,
      host,
      prepared,
      hostReleaseTimeoutMs,
      ...(transientStartRetryDelaysMs ? { transientStartRetryDelaysMs } : {}),
      sessionInstanceId: this.sessionInstanceId,
      turnSilence,
      eventQueue: this.eventQueue,
      resolveClosed,
      ops: {
        onAdapterEvent: (event, physicalOwner, generation) => this.onAdapterEvent(event, physicalOwner, generation),
        reopenClosedLaneForWork: (event, physicalOwner, generation) => this.reopenClosedLaneForWork(event, physicalOwner, generation),
        sendLane: (text, mode, messages) => this.sendLane(text, mode, messages),
        acceptTurnAdmission: (admission, laneAdmission) => this.acceptTurnAdmission(admission, laneAdmission),
        enqueueLaneAdmission: (operation) => this.enqueueLaneAdmission(operation),
        queueCommand: (message, reason, nextState) => queueCommand(this.ctx, message, reason, nextState),
        completeTurn: (sessionId, physicalOwner, generation, terminalOwner) => completeSessionTurn(
          this.ctx,
          sessionId,
          physicalOwner,
          generation,
          terminalOwner,
        ),
        startNextQueued: () => startNextQueuedTurn(this.ctx),
        flushSafeBoundaryQueue: () => flushSafeBoundaryQueue(this.ctx),
        finish: (buildResult, releaseReason) => finishSession(this.ctx, buildResult, releaseReason),
      },
      queued: this.queued,
      commands: this.commands,
      latestCommands: this.latestCommands,
      commandAdmittedAt: this.commandAdmittedAt,
      outstandingToolCallIds: this.outstandingToolCallIds,
      steeringDeliveries: this.steeringDeliveries,
      pendingSteers: this.pendingSteers,
      state: "new",
      sessionMessage: emptySemanticAssembler(),
      sessionReasoning: emptySemanticAssembler(),
      lane: null,
      commandOrdinal: 0,
      startedAdmitted: false,
      eventSequence: 0,
      finishing: false,
      processTurnEnded: false,
      preparingTurn: false,
      retiringLane: null,
      anonymousOutstandingToolUses: 0,
      toolLifecycleMismatchCount: 0,
      compacting: false,
      reviewing: false,
      laneAdmissionTail: Promise.resolve(),
      laneAdmissionPending: 0,
      toolBoundaryOpen: true,
      toolBoundaryFlushDisabled: false,
      settingsUpdateTail: Promise.resolve(),
      settingsUpdatePending: false,
      instructionsMaterialized: false,
      lifecycleGeneration: 0,
      physicalOpenCount: 0,
      turnCount: 0,
      commandAdmissionCount: 0,
      commandAdmissionLatencyTotalMs: 0,
      queueDwellCount: 0,
      queueDwellTotalMs: 0,
      sseReconnectCount: 0,
      resumeOutcome: launch.resumeSessionId ? "pending" : "not_requested",
    };
  }

  start(message: AgentMessage): Promise<DeliveryReceipt> {
    return admitCommand(this.ctx, "start", message);
  }

  send(message: AgentMessage): Promise<DeliveryReceipt> {
    return admitCommand(this.ctx, "send", message);
  }

  updateSettings(input: RuntimeSettingsUpdate): Promise<RuntimeSettingsUpdateResult> {
    return updateSessionSettings(this.ctx, input);
  }

  interrupt(input: { readonly requestId: string; readonly reason: string }): Promise<InterruptResult> {
    return interruptSessionTurn(this.ctx, input);
  }

  async respondToInput(input: AgentInteractiveInputResponse): Promise<AgentInteractiveInputResponseResult> {
    if (this.ctx.state === "closed" || this.ctx.state === "stopping" || this.ctx.finishing) {
      return { status: "closed" };
    }
    if (!this.ctx.lane?.respondToInput) return { status: "unsupported" };
    const handled = await this.ctx.lane.respondToInput(input);
    return handled ? { status: "accepted" } : { status: "not_found" };
  }

  stop(input: StopInput): Promise<StopReceipt> {
    return stopSessionWithRelease(this.ctx, input, "requested_stop");
  }

  snapshot(): AgentSessionSnapshot {
    return buildSessionSnapshot(this.ctx);
  }

  async invokeExtension(): Promise<ExtensionResult<never>> {
    return {
      ok: false,
      error: driverError("configuration", "unsupported_extension", "Backend has no public extensions"),
    };
  }

  private get activeTurn(): ActiveTurn | undefined {
    return this.ctx.activeTurn;
  }

  private set activeTurn(value: ActiveTurn | undefined) {
    this.ctx.activeTurn = value;
  }

  private onAdapterEvent(
    event: AdapterEvent,
    physicalOwner: RuntimeLane,
    generation: number,
  ): void {
    handleAdapterEvent(this.ctx, event, physicalOwner, generation);
  }

  private reopenClosedLaneForWork(
    event: AdapterEvent,
    physicalOwner: RuntimeLane,
    generation: number,
  ): string | undefined {
    return reopenClosedLane(this.ctx, event, physicalOwner, generation);
  }

  private acceptTurnAdmission(admission: TurnAdmission, laneAdmission: LaneAdmission): void {
    acceptSessionTurnAdmission(this.ctx, admission, laneAdmission);
  }

  private enqueueLaneAdmission<T>(operation: () => Promise<T>): Promise<T> {
    return enqueueSessionLaneAdmission(this.ctx, operation);
  }

  private sendLane(
    text: string,
    mode: "busy" | "idle",
    messages: readonly AgentMessage[] = [],
  ): Promise<LaneAdmission> {
    return sendPhysicalLane(this.ctx, text, mode, messages);
  }

  private async stopForConsumer(): Promise<void> {
    if (this.ctx.state === "closed" || this.ctx.state === "stopping") return;
    await stopSessionWithRelease(this.ctx, { reason: "shutdown", forceAfterMs: 5_000 }, "consumer_closed");
  }
}
