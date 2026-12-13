import { describe, it, expect } from "vitest";
import {
  BOT_ACTIVITY_PRESETS,
  RUNNING_PRESETS,
  LEGACY_RUNNING_PRESETS,
  BOT_ACTIVITY_STATUS_PAIRS,
  isBotActivityStatus,
  isBotActivityRunning,
  isBotActivityActive,
  pickBotActivityPreset,
} from "../../src/community/bot-activity-presets";

describe("isBotActivityStatus — the shared write-path / reconciler guard", () => {
  it("classifies EVERY emitted preset as a bot-activity status (no drift between the guard and what the pipeline writes)", () => {
    for (const state of ["idle", "starting", "stopping", "running"] as const) {
      const seeds = state === "running" ? RUNNING_PRESETS.map((_, i) => i / RUNNING_PRESETS.length) : [0];
      for (const seed of seeds) {
        const p = pickBotActivityPreset(state, seed);
        expect(isBotActivityStatus(p.emoji, p.text)).toBe(true);
      }
    }
    for (const p of BOT_ACTIVITY_STATUS_PAIRS) {
      expect(isBotActivityStatus(p.emoji, p.text)).toBe(true);
    }
  });

  it("emits only concise single-word -ing gerunds from pickBotActivityPreset('running', seed)", () => {
    const emitted = RUNNING_PRESETS.map((_, i) =>
      pickBotActivityPreset("running", i / RUNNING_PRESETS.length).text,
    );
    expect(emitted).toEqual(["Working", "Cooking", "Thinking", "Tinkering", "Building", "Crafting"]);
    for (const text of emitted) {
      expect(text).toMatch(/^[A-Z][a-z]+ing$/);
    }
    for (const legacy of LEGACY_RUNNING_PRESETS) {
      expect(emitted).not.toContain(legacy.text);
    }
  });

  it("keeps legacy D1 running presets recognized by isBotActivityStatus / isBotActivityRunning / isBotActivityActive", () => {
    for (const legacy of LEGACY_RUNNING_PRESETS) {
      expect(isBotActivityStatus(legacy.emoji, legacy.text)).toBe(true);
      expect(isBotActivityRunning(legacy.emoji, legacy.text)).toBe(true);
      expect(isBotActivityActive(legacy.emoji, legacy.text)).toBe(true);
    }
  });

  it("treats a null pair (no status set) as writable — not a custom status", () => {
    expect(isBotActivityStatus(null, null)).toBe(false);
  });

  it("treats an owner-set custom status as NOT a bot-activity status (so the pipeline leaves it alone)", () => {
    expect(isBotActivityStatus("🎨", "Painting")).toBe(false);
    expect(isBotActivityStatus(BOT_ACTIVITY_PRESETS.idle.emoji, "On vacation")).toBe(false);
    expect(isBotActivityStatus("🏖️", BOT_ACTIVITY_PRESETS.idle.text)).toBe(false);
  });

  it("the pair list covers exactly the active + legacy presets, so guard membership can't silently diverge", () => {
    const expected = [
      BOT_ACTIVITY_PRESETS.idle,
      BOT_ACTIVITY_PRESETS.starting,
      BOT_ACTIVITY_PRESETS.stopping,
      ...RUNNING_PRESETS,
      ...LEGACY_RUNNING_PRESETS,
    ];
    expect(BOT_ACTIVITY_STATUS_PAIRS).toEqual(expected);
  });
});
