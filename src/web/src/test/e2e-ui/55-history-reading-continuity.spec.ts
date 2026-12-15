import { registerReadingContinuityJourneyTests } from "./_fixtures/history-reading-continuity"

registerReadingContinuityJourneyTests([
  { kind: "channel", narrow: false, fast: false },
  { kind: "dm", narrow: true, fast: false },
])
