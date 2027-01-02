import { randomUUID } from "node:crypto";
import type { InputReference } from "../../contract.js";

interface DeliveredInput {
  acknowledged: boolean;
  followOn: boolean;
  inputs?: readonly InputReference[];
}

/**
 * Tracks the provider segments that together implement one logical Claude turn.
 *
 * Claude may emit a result before every stdin steering frame has been replayed
 * to stdout. Those not-yet-acknowledged frames become a follow-on provider
 * segment in the same persistent process. Only the result for the latest
 * acknowledged follow-on UUID is the logical terminal. Native interruption may
 * instead emit an ownerless interrupted boundary before queued frames replay,
 * so that exact path advances or claims the root receipt separately.
 */
export class ClaudeTurnProtocol {
  private rootUuid: string | null = null;
  private segmentOwnerUuid: string | null = null;
  private readonly delivered = new Map<string, DeliveredInput>();
  private awaitingFollowOn = false;
  private interruptRequested = false;
  private finalized = false;

  beginTurn(): string {
    const uuid = randomUUID();
    this.rootUuid = uuid;
    this.segmentOwnerUuid = uuid;
    this.delivered.clear();
    this.delivered.set(uuid, { acknowledged: false, followOn: false });
    this.awaitingFollowOn = false;
    this.interruptRequested = false;
    this.finalized = false;
    return this.receipt(uuid);
  }

  rootInputUuid(inputs?: readonly InputReference[]): string {
    if (!this.rootUuid) this.beginTurn();
    if (inputs) this.delivered.get(this.rootUuid!)!.inputs = inputs;
    return this.rootUuid!;
  }

  steeringInputUuid(inputs?: readonly InputReference[]): string {
    const uuid = randomUUID();
    this.delivered.set(uuid, { acknowledged: false, followOn: this.awaitingFollowOn, inputs });
    return uuid;
  }

  acknowledge(uuid: string): void {
    const input = this.delivered.get(uuid);
    if (!input || this.finalized) return;
    input.acknowledged = true;
    if (input.followOn) {
      this.segmentOwnerUuid = uuid;
      this.awaitingFollowOn = false;
    }
  }

  inputReferences(uuid: string): readonly InputReference[] {
    return this.delivered.get(uuid)?.inputs ?? [];
  }

  acceptsTurnWork(): boolean {
    if (!this.rootUuid || this.finalized) return false;
    return this.delivered.get(this.rootUuid)?.acknowledged === true;
  }

  hasActiveTurn(): boolean {
    return this.rootUuid !== null && !this.finalized;
  }

  noteInterruptRequested(): void {
    if (this.hasActiveTurn()) this.interruptRequested = true;
  }

  /** Returns the logical root receipt only when this is the final provider segment. */
  claimResult(userMessageUuid: string): string | null {
    if (this.finalized || !this.rootUuid || userMessageUuid !== this.segmentOwnerUuid) return null;
    const owner = this.delivered.get(userMessageUuid);
    if (owner) owner.acknowledged = true;
    const unacknowledged = [...this.delivered.entries()]
      .filter(([, input]) => !input.acknowledged);
    if (unacknowledged.length > 0) {
      this.awaitingFollowOn = true;
      for (const [, input] of unacknowledged) input.followOn = true;
      return null;
    }
    this.finalized = true;
    return this.receipt(this.rootUuid);
  }

  /** Claims an ownerless interrupt/error terminal and returns unacked steers for retry. */
  claimOwnerlessTerminal(
    kind: "interrupted" | "error",
  ): { receipt: string; unacknowledgedInputs: InputReference[] } | null {
    if (this.finalized || !this.rootUuid) return null;
    if (kind === "interrupted" && !this.interruptRequested) return null;
    const unacknowledgedInputs = [...this.delivered.entries()]
      .filter(([uuid, input]) => uuid !== this.rootUuid && !input.acknowledged)
      .flatMap(([, input]) => input.inputs ?? []);
    this.finalized = true;
    return { receipt: this.receipt(this.rootUuid), unacknowledgedInputs };
  }

  /** Claims Claude's ownerless result emitted after a native interrupt. */
  claimInterruptedResult(): string | null {
    return this.claimOwnerlessTerminal("interrupted")?.receipt ?? null;
  }

  private receipt(uuid: string): string {
    return `claude:${uuid}`;
  }
}
