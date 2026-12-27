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

  it("emits shift-resilient diffs on prepended/appended/deleted rows and falls back on moves, parent changes, >60% diffs, or fullTree=true", () => {
    const baselines = new ComputerTreeBaselines();
    baselines.update("100:w1", SAMPLE_TREE);

    // Appending a single node produces a compact + diff instead of dumping full tree
    const withAddition = `${SAMPLE_TREE}\n\t\t7 Button "Added"`;
    expect(baselines.update("100:w1", withAddition)).toBe('+ \t\t7 Button "Added"');

    // Prepending 3 alerts to a 40-row list emits compact + lines and a single shift summary
    const listBefore = [
      '0 Window "Fixture"',
      '\t1 Button "Prepend 3 Alerts"',
      ...Array.from({ length: 40 }, (_, i) => `\t${i + 2} Button "Row ${String(i + 1).padStart(2, "0")}"`),
    ].join("\n");
    const listAfter = [
      '0 Window "Fixture"',
      '\t1 Button "Prepend 3 Alerts"',
      '\t2 StaticText "ALERT #1"',
      '\t3 StaticText "ALERT #2"',
      '\t4 StaticText "ALERT #3"',
      ...Array.from({ length: 40 }, (_, i) => `\t${i + 5} Button "Row ${String(i + 1).padStart(2, "0")}"`),
    ].join("\n");
    baselines.update("100:list", listBefore, { snapshotId: "s-list-1" });
    const shiftDiff = baselines.update("100:list", listAfter, { snapshotId: "s-list-2" });
    expect(shiftDiff).toBe([
      '+ \t2 StaticText "ALERT #1"',
      '+ \t3 StaticText "ALERT #2"',
      '+ \t4 StaticText "ALERT #3"',
      "= shift +3 (2..41 -> 5..44)",
    ].join("\n"));

    // Move (order swap) on small tree falls back to full tree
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

    // Parent / depth change falls back to full tree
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

    // Cross-parent move at identical depth (both different-role and same-role containers)
    const parentMoveBefore = [
      '0 Window "App"',
      '\t1 Group "Sidebar"',
      '\t\t2 Button "Item"',
      '\t3 Group "Main"',
      ...Array.from({ length: 12 }, (_, i) => `\t\t${i + 4} StaticText "Line ${i}"`),
    ].join("\n");
    const parentMoveAfter = [
      '0 Window "App"',
      '\t1 Group "Sidebar"',
      '\t2 Group "Main"',
      '\t\t3 Button "Item"',
      ...Array.from({ length: 12 }, (_, i) => `\t\t${i + 4} StaticText "Line ${i}"`),
    ].join("\n");
    baselines.update("100:pmove", parentMoveBefore, { snapshotId: "pm-1" });
    const pmoveDiff = baselines.update("100:pmove", parentMoveAfter, { snapshotId: "pm-2" });
    expect(pmoveDiff).toContain('+ \t\t3 Button "Item"');
    expect(pmoveDiff).toContain("- 2");

    // >64 repeated sibling rows (e.g. 70-row table with identical "Delete" buttons) shift cleanly without spurious diffs
    const makeTable = (prepend: boolean): string => {
      const rows: string[] = ['0 Window "Table"'];
      let idx = 1;
      if (prepend) {
        rows.push(`\t${idx++} StaticText "NEW_HEADER"`);
      }
      for (let r = 0; r < 70; r += 1) {
        rows.push(`\t${idx++} StaticText "Row ${r}"`);
        rows.push(`\t${idx++} Button "Delete"`);
      }
      return rows.join("\n");
    };
    baselines.update("100:bigtable", makeTable(false), { snapshotId: "bt-1" });
    const bigTableDiff = baselines.update("100:bigtable", makeTable(true), { snapshotId: "bt-2" });
    expect(bigTableDiff).toBe('+ \t1 StaticText "NEW_HEADER"\n= shift +1 (1..140 -> 2..141)');

    // >60% diff size falls back to full tree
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
