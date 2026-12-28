import { spawnAgentProcess, supervisedProcessTimeoutMs } from "./kill-tree.js";
import { runBoundedDiscoveryProcess } from "./discovery-process.js";
import { scrubbedProbeEnv } from "./probe.js";

const LOCAL_DATA_TIMEOUT_MS = 3_000;

export async function readLocalCommand(
  command: string,
  args: string[],
  limit = 256 * 1024,
  timeoutMs = supervisedProcessTimeoutMs(LOCAL_DATA_TIMEOUT_MS),
): Promise<string> {
  const child = spawnAgentProcess(command, args, {
    cwd: process.cwd(),
    env: scrubbedProbeEnv(),
    shell: false,
    stdin: "ignore",
  });
  let output = "";
  return runBoundedDiscoveryProcess({
    process: child,
    label: "Local data",
    timeoutMs,
    outputMaxBytes: limit,
    stderr: "ignore", cleanupGraceMs: 100, exitEvent: "close",
    onStdout: (text) => { output += text; },
    onExit: (code, _signal, control) => {
      if (code !== 0) return control.fail("Local data read failed");
      control.flushStdout();
      control.finish(output);
    },
  });
}
