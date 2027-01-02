import type {
  AgentSession,
  AgentEvent,
  BackendCapabilities,
  BackendId,
  DeliveryReceipt,
  StopReceipt,
} from "../contract.js";
import type { BackendAdapter, AdapterEvent } from "../internal/adapter.js";
import type { AgentBackendRegistration } from "../registry.js";

type NormalizingBackendAdapter<Id extends string, Config> = BackendAdapter<Id, Config> & {
  normalizeLine(line: string): AdapterEvent[];
};

export interface AgentDriverConformanceFixture<Specs, Id extends BackendId<Specs>> {
  readonly session: AgentSession<Specs, Id>;
  completeFirstTurn(): Promise<void>;
}

export interface AgentDriverConformanceResult {
  readonly sendBeforeStart: DeliveryReceipt;
  readonly firstStart: DeliveryReceipt;
  readonly duplicateStart: DeliveryReceipt;
  readonly conflictingDuplicate: DeliveryReceipt;
  readonly secondStart: DeliveryReceipt;
  readonly stop: StopReceipt;
  readonly events: readonly { readonly type: string; readonly sequence: number }[];
}

type AgentBackendAdapterConformanceFixture<Id extends string, Config> = {
  readonly expectedEventKinds: readonly AdapterEvent["kind"][];
} & ({
  readonly terminalSource?: "normalized_event";
  exercise(adapter: NormalizingBackendAdapter<Id, Config>): readonly AdapterEvent[];
} | {
  readonly terminalSource: "transport_invocation";
  exercise(adapter: BackendAdapter<Id, Config>): readonly AdapterEvent[];
});

/** Internal real-adapter contract runner; intentionally omitted from /testing. */
export function runAgentBackendAdapterConformance<Specs, Id extends BackendId<Specs>>(
  registration: AgentBackendRegistration<Specs, Id>,
  fixture: AgentBackendAdapterConformanceFixture<Id, import("../contract.js").ConfigOf<Specs, Id>>,
): readonly AdapterEvent[] {
  const first = registration.createAdapter() as NormalizingBackendAdapter<
    Id,
    import("../contract.js").ConfigOf<Specs, Id>
  >;
  const second = registration.createAdapter();
  assert(first !== second, "registry factory must return a fresh adapter instance");
  assert(first.id === registration.id, "registration and adapter ids must match");
  assert(
    first.instructionDelivery.kind === "native" || first.instructionDelivery.kind === "workspace_file",
    "adapter must declare an instruction-delivery strategy",
  );
  assert(
    first.execution.lifetime === "session" || first.execution.lifetime === "turn",
    "adapter must declare an execution strategy",
  );
  const events = fixture.terminalSource === "transport_invocation"
    ? fixture.exercise(first)
    : (() => {
      assert(typeof first.normalizeLine === "function", "normalized-event adapter must expose its event normalizer");
      return fixture.exercise(first);
    })();
  assert(
    JSON.stringify(events.map((event) => event.kind)) === JSON.stringify(fixture.expectedEventKinds),
    `normalized event order for ${registration.id} did not match the contract fixture`,
  );
  const terminalCount = events.filter((event) => event.kind === "turn_end").length;
  if (fixture.terminalSource === "transport_invocation") {
    assert(
      first.execution.terminalOwnership === "prompt_invocation",
      "transport-owned terminal requires prompt-invocation ownership",
    );
    assert(terminalCount === 0, "transport-owned terminal must not also come from an unowned vendor event payload");
  } else {
    assert(terminalCount === 1, "fixture must produce exactly one turn_end");
  }
  return events;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Agent-driver conformance failed: ${message}`);
}

/**
 * Reusable black-box receipt/idempotency suite for repository adapter
 * implementations.
 * The fixture supplies only a public session and a deterministic way to finish
 * its first turn; the suite does not reach into adapter internals.
 */
export async function runAgentDriverConformance<Specs, Id extends BackendId<Specs>>(
  create: () => Promise<AgentDriverConformanceFixture<Specs, Id>> | AgentDriverConformanceFixture<Specs, Id>,
): Promise<AgentDriverConformanceResult> {
  const fixture = await create();
  const { session } = fixture;
  const observed: AgentEvent<Specs, Id>[] = [];
  const collecting = (async () => {
    for await (const event of session.events) observed.push(event);
  })();
  const sendBeforeStart = await session.send({ id: "conformance-early", kind: "user", text: "early" });
  assert(sendBeforeStart.status === "rejected" && sendBeforeStart.reason === "not_started", "send before start must reject");

  const firstPromise = session.start({ id: "conformance-first", kind: "user", text: "hello" });
  const duplicatePromise = session.start({ id: "conformance-first", kind: "user", text: "hello" });
  const [firstStart, duplicateStart] = await Promise.all([firstPromise, duplicatePromise]);
  assert(JSON.stringify(firstStart) === JSON.stringify(duplicateStart), "byte-identical duplicate must replay its receipt");
  assert(firstStart.status === "accepted" || firstStart.status === "queued", "first start must be admitted");

  const conflictingDuplicate = await session.start({ id: "conformance-first", kind: "user", text: "different" });
  assert(conflictingDuplicate.status === "rejected" && conflictingDuplicate.reason === "duplicate_conflict", "conflicting duplicate must reject");
  const secondStart = await session.start({ id: "conformance-second", kind: "user", text: "second" });
  assert(secondStart.status === "rejected" && secondStart.reason === "already_started", "second start must reject");

  await fixture.completeFirstTurn();
  const stop = await session.stop({ reason: "shutdown", forceAfterMs: 100 });
  assert(stop.status === "accepted" || stop.status === "closed", "stop must settle truthfully");
  await session.closed;
  await collecting;

  const coreObserved = observed as unknown as Array<{
    readonly type: string;
    readonly sequence: number;
    readonly commandId?: string;
  }>;
  const firstCommandId = "conformance-first";
  const commandOutcomes = coreObserved.filter((event) =>
    ["command_accepted", "command_failed"].includes(event.type)
    && event.commandId === firstCommandId);
  assert(commandOutcomes.length === 1, "first command must have exactly one final admission outcome");
  const acceptedIndex = coreObserved.findIndex((event) => event.type === "command_accepted" && event.commandId === firstCommandId);
  const startedIndex = coreObserved.findIndex((event) => event.type === "turn_started");
  const completedIndex = coreObserved.findIndex((event) => event.type === "turn_completed");
  const closedIndex = coreObserved.findIndex((event) => event.type === "session_closed");
  assert(acceptedIndex >= 0 && startedIndex > acceptedIndex, "command acceptance must precede turn_started");
  assert(completedIndex > startedIndex, "turn_completed must follow turn_started");
  assert(closedIndex > completedIndex && closedIndex === coreObserved.length - 1, "session_closed must be the final event");
  for (let index = 0; index < coreObserved.length; index += 1) {
    assert(coreObserved[index]!.sequence === index + 1, "event sequence must be contiguous and monotonic");
  }

  return {
    sendBeforeStart,
    firstStart,
    duplicateStart,
    conflictingDuplicate,
    secondStart,
    stop,
    events: coreObserved,
  };
}

export interface AdapterLivenessFixture<Specs, Id extends BackendId<Specs>> {
  readonly session: AgentSession<Specs, Id>;
  readonly capabilities: BackendCapabilities;
  readonly expectBusySteerQueued?: boolean;
  readonly busySteerInterruptsRoot?: boolean;
  completeActiveTurn(expectedInputs?: number): Promise<void>;
  exerciseBusySteerRejection(steerCommandId: string): Promise<DeliveryReceipt>;
  exerciseIdleRuntimeBusy?(commandId: string): Promise<DeliveryReceipt>;
  exerciseTerminalRace(): Promise<void>;
  emitPostTurnIdleNoise(): Promise<void>;
  cleanup(): Promise<void>;
}

async function waitForCondition(predicate: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Agent-driver liveness conformance timed out: ${label}`);
}

/**
 * Internal universal negative-invariant conformance runner (Invariant 2).
 * Exercises busy-steer rejection recovery, terminal liveness under races,
 * post-turn idle noise safety, and capability honesty against real adapters.
 */
export async function runAdapterLivenessConformance<Specs, Id extends BackendId<Specs>>(
  backendId: Id,
  create: () => Promise<AdapterLivenessFixture<Specs, Id>>,
): Promise<void> {
  const fixture = await create();
  const { session, capabilities } = fixture;
  const observed: Array<Record<string, unknown>> = [];
  const collecting = (async () => {
    for await (const event of session.events) {
      observed.push(event as unknown as Record<string, unknown>);
    }
  })();
  const completedCount = () => observed.filter((event) => event.type === "turn_completed").length;

  try {
    // 1. Busy-steer rejection recovery: never retryable:false, never silent drop, never poison root.
    const rootReceipt = await session.start({ id: "liveness-root-1", kind: "user", text: "root 1" });
    assert(rootReceipt.status === "accepted", `${String(backendId)}: root start must be accepted`);

    const steerReceipt = await fixture.exerciseBusySteerRejection("liveness-steer-reject");
    if (capabilities.midTurnDelivery === "next_turn_queue" || fixture.expectBusySteerQueued) {
      assert(
        steerReceipt.status === "queued",
        `${String(backendId)}: rejected/next_turn busy send must queue (got ${steerReceipt.status})`,
      );
    } else {
      assert(
        steerReceipt.status === "queued" || steerReceipt.status === "accepted",
        `${String(backendId)}: busy steer rejection must queue or return retryable (got ${steerReceipt.status})`,
      );
    }
    if (steerReceipt.status === "accepted") {
      await waitForCondition(
        () => observed.some(
          (event) => event.type === "command_returned"
            && (event.input as { commandId?: string } | undefined)?.commandId === "liveness-steer-reject",
        ),
        `${String(backendId)} retryable command_returned`,
      );
      const returned = observed.find(
        (event) => event.type === "command_returned"
          && (event.input as { commandId?: string } | undefined)?.commandId === "liveness-steer-reject",
      );
      assert(returned?.retryable === true, `${String(backendId)}: rejected busy steer must be retryable:true`);
    }
    const beforeRootDone = completedCount();
    if (!fixture.busySteerInterruptsRoot) {
      await fixture.completeActiveTurn();
    }
    await waitForCondition(
      () => completedCount() > beforeRootDone || (fixture.busySteerInterruptsRoot === true && completedCount() >= 1),
      `${String(backendId)} root completion after busy steer rejection`,
    );
    const rootCompleted = observed.filter((event) => event.type === "turn_completed").at(-1);
    const expectedRootOutcome = fixture.busySteerInterruptsRoot ? "interrupted" : "success";
    assert(
      (rootCompleted?.result as { outcome?: string } | undefined)?.outcome === expectedRootOutcome,
      `${String(backendId)}: busy steer rejection must not poison root turn`,
    );
    if (steerReceipt.status === "queued") {
      await waitForCondition(
        () => session.snapshot().state === "working" && session.snapshot().activeTurn !== undefined,
        `${String(backendId)} queued follow-up turn start`,
      );
      const beforeFollowUpDone = completedCount();
      await fixture.completeActiveTurn(1);
      await waitForCondition(
        () => completedCount() > beforeFollowUpDone && session.snapshot().state === "idle",
        `${String(backendId)} queued follow-up turn completion`,
      );
    } else {
      await waitForCondition(() => session.snapshot().state === "idle", `${String(backendId)} idle after root`);
    }
    assert(
      !observed.some((event) => event.type === "session_failed"),
      `${String(backendId)}: busy steer rejection must not fail session`,
    );

    if (fixture.exerciseIdleRuntimeBusy) {
      const idleBusy = await fixture.exerciseIdleRuntimeBusy("liveness-idle-busy");
      assert(
        idleBusy.status === "queued"
          || (idleBusy.status === "rejected"
            && idleBusy.reason === "runtime_unavailable"
            && idleBusy.error?.code === "runtime_busy"
            && idleBusy.error?.retryable === true),
        `${String(backendId)}: idle runtime_busy must queue or reject retryable without killing session`,
      );
      assert(
        !observed.some((event) => event.type === "session_failed"),
        `${String(backendId)}: idle runtime_busy must not fail session`,
      );
      if (idleBusy.status === "queued") {
        await waitForCondition(
          () => session.snapshot().state === "working" && session.snapshot().activeTurn !== undefined,
          `${String(backendId)} queued idle-busy turn start`,
        );
        const beforeIdleBusyDone = completedCount();
        await fixture.completeActiveTurn(1);
        await waitForCondition(
          () => completedCount() > beforeIdleBusyDone && session.snapshot().state === "idle",
          `${String(backendId)} queued idle-busy turn completion`,
        );
      }
    }

    // 2. Terminal liveness under steer/error/cancel races: exactly one turn_completed and return to idle.
    const beforeRace = completedCount();
    await fixture.exerciseTerminalRace();
    await waitForCondition(
      () => completedCount() === beforeRace + 1 && session.snapshot().state === "idle",
      `${String(backendId)} terminal race settlement`,
    );
    assert(
      session.snapshot().activeTurn === undefined,
      `${String(backendId)}: terminal race must clear activeTurn`,
    );

    // 3. Post-turn idle noise safety: never resurrect closed turn or block next send.
    const beforeNoise = completedCount();
    await fixture.emitPostTurnIdleNoise();
    assert(session.snapshot().state === "idle", `${String(backendId)}: idle noise must not mark working`);
    assert(session.snapshot().activeTurn === undefined, `${String(backendId)}: idle noise must not reopen activeTurn`);
    assert(completedCount() === beforeNoise, `${String(backendId)}: idle noise must not emit turn_completed`);

    const afterNoise = await session.send({ id: "liveness-after-noise", kind: "user", text: "after noise" });
    assert(afterNoise.status === "accepted", `${String(backendId)}: send after idle noise must be accepted`);
    const beforePostNoiseMsg = observed.filter((event) => event.type === "assistant_message_completed").length;
    await fixture.completeActiveTurn();
    await waitForCondition(
      () => completedCount() === beforeNoise + 1 && session.snapshot().state === "idle",
      `${String(backendId)} turn after idle noise`,
    );
    const postNoiseCompleted = observed.filter((event) => event.type === "turn_completed").at(-1);
    assert(
      (postNoiseCompleted?.result as { outcome?: string } | undefined)?.outcome === "success",
      `${String(backendId)}: turn after idle noise must succeed`,
    );
    assert(
      observed.filter((event) => event.type === "assistant_message_completed").length > beforePostNoiseMsg,
      `${String(backendId)}: subsequent prompt after fault/noise must deliver assistant output`,
    );

    // 4. Capability honesty & steer_only terminal settlement.
    const idleSteerOnly = await session.send({
      id: "liveness-idle-steer-only",
      kind: "user",
      text: "idle steer only",
      delivery: "steer_only",
    });
    assert(
      idleSteerOnly.status === "rejected" && idleSteerOnly.reason === "not_running",
      `${String(backendId)}: steer_only while idle must reject not_running`,
    );

    const capRoot = await session.send({ id: "liveness-cap-root", kind: "user", text: "cap root" });
    assert(capRoot.status === "accepted", `${String(backendId)}: cap root must be accepted`);
    const busySteerOnly = await session.send({
      id: "liveness-busy-steer-only",
      kind: "user",
      text: "busy steer only",
      delivery: "steer_only",
    });
    if (capabilities.midTurnDelivery === "next_turn_queue") {
      assert(
        busySteerOnly.status === "rejected" && busySteerOnly.reason === "unsupported",
        `${String(backendId)}: next_turn_queue must reject steer_only as unsupported`,
      );
    } else if (capabilities.midTurnDelivery === "safe_boundary_queue") {
      assert(
        busySteerOnly.status === "queued",
        `${String(backendId)}: safe_boundary_queue must queue busy steer_only`,
      );
    } else {
      assert(
        busySteerOnly.status === "accepted",
        `${String(backendId)}: declared ${capabilities.midTurnDelivery} backend must admit busy steer_only`,
      );
    }
    const beforeCapDone = completedCount();
    await fixture.completeActiveTurn(busySteerOnly.status === "accepted" ? 2 : 1);
    await waitForCondition(
      () => completedCount() === beforeCapDone + 1 && session.snapshot().state === "idle",
      `${String(backendId)} capability turn completion`,
    );
    if (capabilities.midTurnDelivery === "safe_boundary_queue") {
      const steerTerminal = observed.some(
        (event) => (event.type === "command_accepted" || event.type === "command_failed")
          && event.commandId === "liveness-busy-steer-only",
      );
      assert(steerTerminal, `${String(backendId)}: safe_boundary_queue steer_only must reach terminal event`);
    }

    const stop = await session.stop({ reason: "shutdown", forceAfterMs: 100 });
    assert(stop.status === "accepted" || stop.status === "closed", `${String(backendId)}: stop must settle`);
    await session.closed;
    await collecting;
    assert(observed.at(-1)?.type === "session_closed", `${String(backendId)}: session_closed must be final event`);
    for (let index = 0; index < observed.length; index += 1) {
      assert(observed[index]!.sequence === index + 1, `${String(backendId)}: event sequence must be monotonic`);
    }
  } finally {
    await session.stop({ reason: "shutdown", forceAfterMs: 100 }).catch(() => {});
    await collecting.catch(() => {});
    await fixture.cleanup();
  }
}
