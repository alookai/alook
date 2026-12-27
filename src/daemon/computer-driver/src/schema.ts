import { isComputerCommandOp, type ComputerCommandOp } from "./contract.js";

export type ComputerOp = ComputerCommandOp;

const MUTATION_OPS = new Set<ComputerCommandOp>([
  "launchApp",
  "click",
  "setValue",
  "typeText",
  "pressKey",
  "hotkey",
  "scroll",
  "hover",
  "drag",
  "writeClipboard",
  "windowAction",
]);

export const REQUIRED_PARAMS_BY_OP: Readonly<Partial<Record<ComputerOp, readonly string[]>>> = {
  launchApp: ["app"],
  listWindows: ["app"],
  observe: ["app"],
  wait: ["app"],
  click: ["app"],
  setValue: ["app", "value"],
  typeText: ["app", "text"],
  pressKey: ["app", "key"],
  hotkey: ["app", "key"],
  scroll: ["app", "direction"],
  hover: ["app"],
  drag: ["app"],
  writeClipboard: ["text"],
  windowAction: ["app", "action"],
};

export function isKnownComputerOp(op: string): op is ComputerOp {
  return isComputerCommandOp(op);
}

export function isComputerMutationOp(op: string): boolean {
  return isKnownComputerOp(op) && MUTATION_OPS.has(op);
}
