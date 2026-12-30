import { isUniqueConstraintError } from "../../../lib/db-errors";

export class BotIdConflictError extends Error {
  readonly code = "BOT_ID_CONFLICT";
  override readonly name = "BotIdConflictError";

  constructor(botId: string) {
    super(`Bot ID already exists: ${botId}`);
  }
}

export function isBotIdUniqueConflict(err: unknown): boolean {
  return (
    isUniqueConstraintError(err, ["user.id"]) ||
    isUniqueConstraintError(err, ["user.email"]) ||
    /PRIMARY KEY.*user\.id/i.test(err instanceof Error ? err.message : String(err))
  );
}
