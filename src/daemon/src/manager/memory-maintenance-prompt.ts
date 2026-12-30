export const MEMORY_MAINTENANCE_PROMPT = [
  "You just woke up in a fresh session — the start of your new short-term memory.",
  "1. Recall where you left off: read `@alook-memory.md`, recent `.commits.jsonl`, `memory.md`, and list `experiences/`.",
  "2. Check `.context_timeline/` for what happened since your last commit; distill durable lessons/corrections into `memory.md` and `experiences/`, and clean stale or duplicate notes.",
  "3. Run `$ALOOK_CLI message mark list` for open work (update notes or follow up only if needed).",
  "4. Record this review with `$ALOOK_CLI commit --no-reset --stdin` and stay awake in this session. Work silently unless a task needs a message.",
].join("\n");
