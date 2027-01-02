
import { EventEmitter } from "events";
import type {
  AdapterEvent,
  LaneAdmission,
  LaneSendInput,
  LaneStartInput,
  RuntimeLane,
  RuntimeLaneEventMap,
  VendorSessionHandle,
} from "../internal/adapter.js";
import type { SessionAcquisition } from "../contract.js";

/** Poll briefly before degrading an idle prompt to a safe steer. */
const IDLE_PROMPT_RETRY_MS = 25;
const IDLE_PROMPT_MAX_WAIT_MS = 1000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class SdkLane implements RuntimeLane {
  private readonly events = new EventEmitter();
  private sentInit = false;
  private admissionSequence = 0;
  private dispatchTail: Promise<void> = Promise.resolve();
  private dispatchPending = 0;
  private lastIdleDispatchFailed = false;
  private stopped = false;

  constructor(
    private readonly handle: VendorSessionHandle,
    private readonly sessionId: string,
    private readonly options: { terminalOnPromptSettled?: boolean; acquisition?: SessionAcquisition } = {},
  ) {}

  on<K extends keyof RuntimeLaneEventMap>(
    event: K,
    listener: (value: RuntimeLaneEventMap[K]) => void,
  ): void {
    this.events.on(event, listener);
  }

  reportUnexpectedExit(info: { code?: number | null; signal?: string | null } = {}): void {
    this.events.emit("exit", {
      code: info.code ?? null,
      signal: info.signal ?? null,
      reason: "runtime_exit",
    });
  }

  emitEvents(events: AdapterEvent[]): void {
    if (!this.sentInit && events.length > 0) {
      this.sentInit = true;
      this.events.emit("runtime_event", { kind: "session_init", sessionId: this.sessionId, ...(this.options.acquisition ? { acquisition: this.options.acquisition } : {}) } as AdapterEvent);
    }
    for (const e of events) this.events.emit("runtime_event", e);
  }

  start(input: LaneStartInput): Promise<LaneAdmission> {
    return this.send({ ...input, mode: "idle" });
  }

  send(input: LaneSendInput): Promise<LaneAdmission> {
    if (this.stopped) return Promise.resolve({ ok: false, reason: "closed" });
    const receipt = input.terminalOwner ?? `${this.sessionId}:sdk:${++this.admissionSequence}`;
    if (input.mode === "busy") {
      return this.enqueueDispatch(async (): Promise<LaneAdmission> => {
        if (this.stopped) return { ok: false, reason: "closed" };
        if (this.lastIdleDispatchFailed) {
          return { ok: false, reason: "runtime_busy", error: "SDK idle prompt failed before steering" };
        }
        try {
          await this.handle.steer(input.text);
          return { ok: true, acceptedAs: "steer", receipt };
        } catch (err) {
          return { ok: false, reason: "runtime_busy", error: errorMessage(err) };
        }
      });
    }
    void this.enqueueDispatch(() => this.dispatchIdlePrompt(input.text, receipt));
    return Promise.resolve({ ok: true, acceptedAs: "prompt", receipt });
  }

  private enqueueDispatch<T>(operation: () => Promise<T>): Promise<T> {
    const startsImmediately = this.dispatchPending === 0;
    this.dispatchPending += 1;
    const run = startsImmediately ? operation() : this.dispatchTail.then(operation);
    const tail = run.then(() => {}, () => {});
    this.dispatchTail = tail;
    void tail.then(() => {
      this.dispatchPending = Math.max(0, this.dispatchPending - 1);
    });
    return run;
  }

  private async dispatchIdlePrompt(text: string, terminalOwner: string): Promise<void> {
    if (this.stopped) return;
    this.lastIdleDispatchFailed = false;
    const stillStreaming = this.handle.isStreaming && !(await this.waitForStreamingToClear());
    if (this.stopped) return;
    if (stillStreaming) {
      if (this.options.terminalOnPromptSettled) {
        this.lastIdleDispatchFailed = true;
        this.emitEvents([
          { kind: "error", message: "SDK remained busy before the next owned prompt" },
          { kind: "turn_end", sessionId: this.sessionId, turnOwner: terminalOwner, outcome: "failed" },
        ]);
        return;
      }
      try {
        await this.handle.steer(text);
      } catch (err) {
        this.lastIdleDispatchFailed = true;
        this.emitEvents([
          { kind: "error", message: errorMessage(err) },
          { kind: "turn_end", sessionId: this.sessionId, turnOwner: terminalOwner, outcome: "failed" },
        ]);
      }
      return;
    }
    let promptPromise: Promise<void>;
    try {
      promptPromise = Promise.resolve(this.handle.prompt(text));
    } catch (err) {
      this.lastIdleDispatchFailed = true;
      this.emitEvents([
        { kind: "error", message: errorMessage(err) },
        { kind: "turn_end", sessionId: this.sessionId, turnOwner: terminalOwner, outcome: "failed" },
      ]);
      return;
    }
    void promptPromise.then(
      () => {
        if (this.options.terminalOnPromptSettled) {
          this.emitEvents([{
            kind: "turn_end",
            sessionId: this.sessionId,
            turnOwner: terminalOwner,
            outcome: "success",
          }]);
        }
      },
      (err) => {
        this.emitEvents([
          { kind: "error", message: errorMessage(err) },
          { kind: "turn_end", sessionId: this.sessionId, turnOwner: terminalOwner, outcome: "failed" },
        ]);
      },
    );
  }

  private async waitForStreamingToClear(): Promise<boolean> {
    const deadline = Date.now() + IDLE_PROMPT_MAX_WAIT_MS;
    while (this.handle.isStreaming && !this.stopped) {
      if (Date.now() >= deadline) return false;
      await delay(IDLE_PROMPT_RETRY_MS);
    }
    return !this.stopped;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    try {
      if (this.handle.isStreaming && this.handle.abort) await this.handle.abort();
    } finally {
      await this.handle.dispose?.();
    }
  }

  async interrupt(): Promise<boolean> {
    if (this.stopped || !this.handle.isStreaming || !this.handle.abort) return false;
    await this.handle.abort();
    return true;
  }

  get currentSessionId(): string {
    return this.sessionId;
  }
}
