import { describe, expect, it } from "vitest";
import {
  ComputerTreeBaselines,
  filterTreeText,
  NO_TREE_CHANGE_MESSAGE,
  parseTreeLines,
} from "./tree.js";

const SAMPLE_TREE = [
  '0 Window "Notes"',
  '\t1 Group "Toolbar"',
  '\t\t2 Button "New Note"',
  '\t\t3 TextField "Search" value=""',
  '\t4 Group "Editor"',
  '\t\t5 Button "Publish" [disabled]',
  '\t\t6 StaticText "Draft ready"',
].join("\n");

describe("accessibility tree parsing, filtering, and diffing", () => {
  it("parses depth, parent links, element indexes, and disabled state", () => {
    const lines = parseTreeLines(SAMPLE_TREE);
    expect(lines).toHaveLength(7);
    expect(lines[0]).toMatchObject({ depth: 0, index: 0, role: "Window", parentLineIndex: null, disabled: false });
    expect(lines[2]).toMatchObject({ depth: 2, index: 2, role: "Button", parentLineIndex: 1, disabled: false });
    expect(lines[5]).toMatchObject({ depth: 2, index: 5, role: "Button", parentLineIndex: 4, disabled: true });
  });

  it("filters by query while preserving ancestors and element indexes", () => {
    const filtered = filterTreeText(SAMPLE_TREE, { query: "publish" });
    expect(filtered.truncated).toBe(false);
    expect(filtered.elementCount).toBe(3);
    expect(filtered.treeText).toBe(
      [
        '0 Window "Notes"',
        '\t4 Group "Editor"',
        '\t\t5 Button "Publish" [disabled]',
      ].join("\n"),
    );
  });

  it("caps output with maxElements and marks truncated", () => {
    const filtered = filterTreeText(SAMPLE_TREE, { maxElements: 3 });
    expect(filtered.truncated).toBe(true);
    expect(filtered.elementCount).toBe(3);
    expect(filtered.treeText.split("\n")).toHaveLength(3);
  });

  it("emits no-change message and compact ~ / - diffs across snapshots", () => {
    const baselines = new ComputerTreeBaselines();
    expect(baselines.update("100:w1", SAMPLE_TREE, { snapshotId: "s1" })).toBeUndefined();
    expect(baselines.update("100:w1", SAMPLE_TREE, { snapshotId: "s2" })).toBe(NO_TREE_CHANGE_MESSAGE);

    const updated = [
      '0 Window "Notes"',
      '\t1 Group "Toolbar"',
      '\t\t2 Button "New Note"',
      '\t\t3 TextField "Search" value="hello"',
      '\t4 Group "Editor"',
    ].join("\n");
    const diff = baselines.update("100:w1", updated, { snapshotId: "s3" });
    expect(diff).toBe(['~ \t\t3 TextField "Search" value="hello"', "- 5-6"].join("\n"));
    expect(baselines.getLatestSnapshotId("100:w1")).toBe("s3");
  });

  it("ignores volatile trailing coordinate annotations when comparing lines and allows diffs up to 60%", () => {
    const baselines = new ComputerTreeBaselines();
    baselines.update("100:coords", '0 Window "Notes" @(0,0 800x600)\n\t1 Button "Save" [10,20,80,30]');
    expect(
      baselines.update("100:coords", '0 Window "Notes" @(12,18 800x600)\n\t1 Button "Save" [14,22,80,30]'),
    ).toBe(NO_TREE_CHANGE_MESSAGE);

    // ~55% diff (below 60% MAX_DIFF_TO_FULL_RATIO) stays as diff
    const base = '0 Window "App"\n\t1 StaticText "alpha-beta-gamma"\n\t2 StaticText "unchanged-padding-line"';
    const next = '0 Window "App"\n\t1 StaticText "ALPHA-BETA-GAMMA-CHANGED"\n\t2 StaticText "unchanged-padding-line"';
    baselines.update("100:ratio", base);
    const ratioDiff = baselines.update("100:ratio", next);
    expect(ratioDiff).toBe('~ \t1 StaticText "ALPHA-BETA-GAMMA-CHANGED"');
  });

  it("falls back to full tree on additions, moves, parent changes, >50% diffs, or fullTree=true", () => {
    const baselines = new ComputerTreeBaselines();
    baselines.update("100:w1", SAMPLE_TREE);

    // Addition
    const withAddition = `${SAMPLE_TREE}\n\t\t7 Button "Added"`;
    expect(baselines.update("100:w1", withAddition)).toBeUndefined();

    // Move (order swap)
    baselines.update("100:w2", [
      '0 Window "A"',
      '\t1 Button "One"',
      '\t2 Button "Two"',
    ].join("\n"));
    expect(
      baselines.update("100:w2", [
        '0 Window "A"',
        '\t2 Button "Two"',
        '\t1 Button "One"',
      ].join("\n")),
    ).toBeUndefined();

    // Parent / depth change
    baselines.update("100:w3", [
      '0 Window "A"',
      '\t1 Group "G"',
      '\t\t2 Button "B"',
    ].join("\n"));
    expect(
      baselines.update("100:w3", [
        '0 Window "A"',
        '\t1 Group "G"',
        '\t2 Button "B"',
      ].join("\n")),
    ).toBeUndefined();

    // >50% diff size
    baselines.update("100:w4", '0 Window "A"\n\t1 Button "X"');
    expect(baselines.update("100:w4", '0 Window "Changed"\n\t1 Button "ChangedToo"')).toBeUndefined();

    // fullTree override
    baselines.update("100:w5", SAMPLE_TREE);
    expect(baselines.update("100:w5", SAMPLE_TREE, { fullTree: true })).toBeUndefined();
  });

  it("evicts baselines beyond 32 windows and expires entries after TTL", () => {
    let clock = 1_000;
    const baselines = new ComputerTreeBaselines({ maxWindows: 32, ttlMs: 120_000, now: () => clock });
    for (let i = 0; i < 35; i += 1) {
      baselines.update(`pid:win-${i}`, `0 Window "W${i}"`, { snapshotId: `snap-${i}` });
    }
    expect(baselines.size).toBe(32);
    expect(baselines.getLatestSnapshotId("pid:win-0")).toBeUndefined();
    expect(baselines.getLatestSnapshotId("pid:win-34")).toBe("snap-34");

    clock += 120_001;
    expect(baselines.size).toBe(0);
    expect(baselines.getLatestSnapshotId("pid:win-34")).toBeUndefined();
  });
});
