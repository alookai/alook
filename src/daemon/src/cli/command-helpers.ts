import type { Command, CommandOptions } from "commander";

const SILENT_OUTPUT = { writeOut: () => {}, writeErr: () => {} };

export function silentCommand(
  parent: Command,
  nameAndArgs: string,
  description?: string,
  opts?: CommandOptions,
): Command {
  const cmd = parent.command(nameAndArgs, opts).exitOverride().configureOutput(SILENT_OUTPUT);
  if (description) cmd.description(description);
  return cmd;
}
