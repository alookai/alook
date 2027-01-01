import Foundation

private func expect(_ condition: @autoclosure () -> Bool, _ message: String) {
  if !condition() {
    fputs("FAIL: \(message)\n", stderr)
    exit(1)
  }
}

private func makeState(
  revision: Int64 = 1,
  liveCount: Int = 0,
  tasksCount: Int = 0,
  needsYouCount: Int = 0,
  phase: String = "active",
  items: [AlookLiveStatusRow] = []
) -> AlookLiveStatusContentState {
  AlookLiveStatusContentState(
    version: 1,
    revision: revision,
    updatedAtMs: 1_767_000_000_000,
    liveCount: liveCount,
    tasksCount: tasksCount,
    needsYouCount: needsYouCount,
    tasksGlyphState: needsYouCount > 0 ? "blocked_by_you" : (tasksCount > 0 ? "running" : "idle"),
    phase: phase,
    liveBots: [],
    items: items
  )
}

private func makeRow(kind: String, title: String) -> AlookLiveStatusRow {
  AlookLiveStatusRow(
    kind: kind,
    title: title,
    subtitle: "Check release",
    deepLink: "/c/channels/s1/c1?seq=9",
    accent: kind == "needs_you" ? "amber" : "green",
    updatedAtMs: 1_767_000_000_000
  )
}

expect(alookLiveActivityBrandFontName == "Caveat-Bold", "brand font must be Caveat-Bold")
expect(
  alookLiveActivityRunningWords == ["Cooking", "Thinking", "Tinkering", "Building", "Crafting"],
  "running words must match canonical non-Working presets"
)
expect(!alookLiveActivityRunningWords.contains("Working"), "running words must exclude Working")
expect(alookLiveActivityRunningWord(revision: 0) == "Cooking", "rev 0 -> Cooking")
expect(alookLiveActivityRunningWord(revision: 1) == "Thinking", "rev 1 -> Thinking")
expect(alookLiveActivityRunningWord(revision: 4) == "Crafting", "rev 4 -> Crafting")
expect(alookLiveActivityRunningWord(revision: 5) == "Cooking", "rev 5 wraps -> Cooking")
expect(
  alookLiveActivityRunningWords.contains(alookLiveActivityRunningWord(revision: -3)),
  "negative revision must not crash"
)
expect(
  alookLiveActivityRunningWords.contains(alookLiveActivityRunningWord(revision: Int64.min)),
  "Int64.min revision must not trap"
)

let bandCases: [(Int, AlookLiveActivityComboBand)] = [
  (-1, .calm), (0, .calm), (3, .calm),
  (4, .charged), (8, .charged),
  (9, .ignition), (11, .ignition),
  (12, .solar), (14, .solar),
  (15, .surge), (17, .surge),
  (18, .supercharge), (19, .supercharge),
  (20, .liftoff), (99, .liftoff),
]
for (count, expectedBand) in bandCases {
  expect(
    alookLiveActivityComboBand(for: count) == expectedBand,
    "band(\(count)) expected \(expectedBand)"
  )
}

let mixedState = makeState(
  liveCount: 6,
  tasksCount: 4,
  needsYouCount: 3,
  items: [
    makeRow(kind: "needs_you", title: "Alli"),
    makeRow(kind: "task", title: "Cecilia"),
    makeRow(kind: "needs_you", title: "Maia"),
    makeRow(kind: "needs_you", title: "Nova"),
    makeRow(kind: "live_bot", title: "Echo"),
  ]
)
let blocked = alookLiveActivityBlockedByYouItems(mixedState)
expect(blocked.count == alookLiveStatusMaxItems, "blocked items must cap at alookLiveStatusMaxItems")
expect(blocked.map(\.title) == ["Alli", "Maia"], "blocked items must keep only needs_you in order")
expect(!alookLiveActivityShouldEnd(viewerUserId: "u1", state: mixedState), "active mixed stays open")

let ordinaryTasksOnly = makeState(
  liveCount: 0,
  tasksCount: 2,
  needsYouCount: 0,
  items: [makeRow(kind: "task", title: "Cecilia")]
)
expect(alookLiveActivityBlockedByYouItems(ordinaryTasksOnly).isEmpty, "ordinary task is not blocked")
expect(
  alookLiveActivityShouldEnd(viewerUserId: "u1", state: ordinaryTasksOnly),
  "ordinary-tasks-only must end iOS Live Activity"
)

let workingOnly = makeState(liveCount: 14, tasksCount: 0, needsYouCount: 0)
expect(!alookLiveActivityShouldEnd(viewerUserId: "u1", state: workingOnly), "working-only stays open")
expect(alookLiveActivityShouldEnd(viewerUserId: "", state: workingOnly), "empty viewer must end")

let blockedZeroWorking = makeState(liveCount: 0, tasksCount: 1, needsYouCount: 1)
expect(
  !alookLiveActivityShouldEnd(viewerUserId: "u1", state: blockedZeroWorking),
  "blocked with 0 working stays open"
)

let negativeCounts = makeState(liveCount: -1, tasksCount: 1, needsYouCount: -1)
expect(
  alookLiveActivityShouldEnd(viewerUserId: "u1", state: negativeCounts),
  "negative counts with no blocked items must end"
)

print("OK: AlookLiveStatusAttributes behavioral checks passed")
