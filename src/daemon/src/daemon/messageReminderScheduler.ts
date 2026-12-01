import { localISOString } from "../util/localTime.js";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { writePrivateJsonAtomic } from "../cli/privateJsonFile.js";

const savedReminder = z.object({
  agentId: z.string().min(1), channel: z.string().min(1), sentSeq: z.number().int().nonnegative(),
  remindAfterMs: z.number().int().min(1).max(86_400_000),
  startedAt: z.number().nonnegative(), dueAt: z.number().nonnegative(),
}).refine(value => value.dueAt === value.startedAt + value.remindAfterMs);

export interface MessageReminderArmInput {
  agentId: string;
  channel: string;
  sentSeq: number;
  remindAfterMs: number;
}

export type MessageReminderArmResult =
  | { armed: true; dueAt: number }
  | { armed: false; reason: "disabled" | "newer_message_observed" };

interface ReminderRecord extends MessageReminderArmInput {
  sentRef: string;
  startedAt: number;
  dueAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

export interface MessageReminderSchedulerOptions {
  filePath?: string;
  deliver(agentId: string, message: { id: string; text: string }): unknown;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

function reminderKey(agentId: string, channel: string): string {
  return `${agentId}\0${channel}`;
}

function reminderPrompt(channel: string, sentRef: string, startedAt: number): string {
  return `Reminder: At ${localISOString(new Date(startedAt))}, after sending ${sentRef} in ${channel}, you asked to be reminded if no newer message arrived. No newer message has arrived in that conversation.`;
}

export class MessageReminderScheduler {
  private readonly reminders = new Map<string, ReminderRecord>();
  private readonly latestObservedSeq = new Map<string, number>();
  private readonly now: () => number;
  private readonly setTimer: NonNullable<MessageReminderSchedulerOptions["setTimer"]>;
  private readonly clearTimer: NonNullable<MessageReminderSchedulerOptions["clearTimer"]>;

  constructor(private readonly options: MessageReminderSchedulerOptions) {
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
    if (options.filePath) {
      let saved: unknown;
      try { saved = JSON.parse(readFileSync(options.filePath, "utf8")); } catch { return; }
      if (Array.isArray(saved)) for (const value of saved) {
        const parsed = savedReminder.safeParse(value);
        if (!parsed.success) continue;
        const record = parsed.data;
        this.reminders.set(reminderKey(record.agentId, record.channel), {
          ...record, sentRef: `${record.channel}#${record.sentSeq}`,
        });
      }
    }
  }

  arm(input: MessageReminderArmInput): MessageReminderArmResult {
    const key = reminderKey(input.agentId, input.channel);
    if (input.remindAfterMs === 0) {
      this.clearReminder(key);
      return { armed: false, reason: "disabled" };
    }
    const latest = this.latestObservedSeq.get(key);
    if (latest !== undefined && latest > input.sentSeq) {
      return { armed: false, reason: "newer_message_observed" };
    }

    const previous = this.reminders.get(key);
    const startedAt = this.now();
    const dueAt = startedAt + input.remindAfterMs;
    const sentRef = `${input.channel}#${input.sentSeq}`;
    const record = {
      ...input,
      sentRef,
      startedAt,
      dueAt,
    };
    this.reminders.set(key, record);
    try { this.persist(); }
    catch (error) {
      if (previous) this.reminders.set(key, previous);
      else this.reminders.delete(key);
      throw error;
    }
    if (previous?.timer !== undefined) this.clearTimer(previous.timer);
    this.schedule(key, record);
    return { armed: true, dueAt };
  }

  restore(): void {
    for (const [key, record] of this.reminders) {
      if (record.timer === undefined) this.schedule(key, record);
    }
  }

  private schedule(key: string, record: ReminderRecord): void {
    record.timer = this.setTimer(() => {
      // Delete first so delivery/re-entrancy can never observe or fire this
      // one-shot record a second time.
      if (this.reminders.get(key) !== record) return;
      this.reminders.delete(key);
      try {
        this.persist();
        const delivery = this.options.deliver(record.agentId, {
          id: `${record.agentId}:reminder:${record.channel}:${record.sentSeq}:${record.startedAt}`,
          text: reminderPrompt(record.channel, record.sentRef, record.startedAt),
        });
        // Delivery is best-effort. The manager is currently synchronous, but
        // accepting a Promise-like result here keeps a future async delivery
        // failure from becoming an unhandled rejection that takes down the
        // daemon. A failed reminder remains consumed and is never retried.
        void Promise.resolve(delivery).catch(() => {});
      } catch {
        // A synchronous delivery failure must not escape the timer callback.
      }
    }, Math.max(0, record.dueAt - this.now()));
    record.timer.unref?.();
  }

  observe(agentId: string, channel: string, latestSeq: number): void {
    const key = reminderKey(agentId, channel);
    const previous = this.latestObservedSeq.get(key);
    if (previous === undefined || latestSeq > previous) {
      this.latestObservedSeq.set(key, latestSeq);
    }
    const reminder = this.reminders.get(key);
    if (reminder && latestSeq > reminder.sentSeq) this.clearReminder(key);
  }

  clearAgent(agentId: string): void {
    const prefix = `${agentId}\0`;
    let changed = false;
    for (const key of [...this.reminders.keys()]) {
      if (key.startsWith(prefix)) { this.clearReminder(key, false); changed = true; }
    }
    for (const key of [...this.latestObservedSeq.keys()]) {
      if (key.startsWith(prefix)) this.latestObservedSeq.delete(key);
    }
    if (changed) this.persist();
  }

  hasAgentReminder(agentId: string): boolean {
    const prefix = `${agentId}\0`;
    for (const key of this.reminders.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  clearAll(): void {
    const hadReminders = this.reminders.size > 0;
    this.stop();
    if (hadReminders) this.persist();
  }

  stop(): void {
    for (const record of this.reminders.values()) if (record.timer !== undefined) this.clearTimer(record.timer);
    this.reminders.clear();
    this.latestObservedSeq.clear();
  }

  private persist(): void {
    if (this.options.filePath) writePrivateJsonAtomic(this.options.filePath,
      [...this.reminders.values()].map(({ agentId, channel, sentSeq, remindAfterMs, startedAt, dueAt }) =>
        ({ agentId, channel, sentSeq, remindAfterMs, startedAt, dueAt })));
  }

  private clearReminder(key: string, persist = true): void {
    const reminder = this.reminders.get(key);
    if (!reminder) return;
    this.reminders.delete(key);
    if (reminder.timer !== undefined) this.clearTimer(reminder.timer);
    if (persist) this.persist();
  }
}
