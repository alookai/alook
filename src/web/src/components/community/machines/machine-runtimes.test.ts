import { describe, it, expect } from "vitest"
import { Children, isValidElement } from "react"
import { HealthyRuntimePopoverChip, MachineRuntimes } from "./machine-runtimes"

function collectChips(tree: unknown): any[] {
  if (!tree || typeof tree !== "object") return []
  const node = tree as { props?: { children?: unknown } }
  const kids = node.props?.children
  if (!kids) return []
  return Children.toArray(kids as any)
}

/** Instantiate a functional component element so we can walk its render output. */
function renderChip(chipElement: any): any {
  const Fn = chipElement.type as (props: any) => any
  return Fn(chipElement.props)
}

describe("MachineRuntimes", () => {
  it("shows only the two explicit Codex sources in a mixed machine report", () => {
    const chips = collectChips(MachineRuntimes({ runtimes: [
      { id: "codex", status: "healthy" },
      { id: "codex-app", status: "healthy" },
      { id: "codex-cli", status: "healthy" },
    ] }));
    expect(chips.map((chip) => chip.key)).toEqual([".$codex-app", ".$codex-cli"]);
    const runtimeIds = chips.map((chip) => {
      const rendered = renderChip(chip);
      return rendered.props.runtime.id;
    });
    expect(runtimeIds).toEqual(["codex-app", "codex-cli"]);
  });

  it("returns null for an empty runtime list", () => {
    expect(MachineRuntimes({ runtimes: [] })).toBeNull()
  })

  it("returns null for a legacy summary with undefined availableRuntimes (nullish-guard)", () => {
    expect(MachineRuntimes({ runtimes: undefined })).toBeNull()
  })

  it("renders one chip per runtime", () => {
    const tree = MachineRuntimes({
      runtimes: [
        { id: "claude", status: "healthy", version: "1.0.0" },
        { id: "codex-cli", status: "healthy" },
      ],
    })
    const chips = collectChips(tree)
    expect(chips).toHaveLength(2)
    // React prefixes user-supplied keys with ".$" via Children.toArray.
    expect(chips[0].key).toBe(".$claude")
    expect(chips[1].key).toBe(".$codex-cli")
  })

  it("renders healthy chips through HealthyRuntimePopoverChip with runtime metadata", () => {
    const tree = MachineRuntimes({
      machineId: "m1",
      machineOnline: true,
      latestVersions: { claude: "2.0.1" },
      runtimes: [{ id: "claude", status: "healthy", version: "2.0.0-canary-20260101-abcdef" }],
    })
    const chips = collectChips(tree)
    const rendered = renderChip(chips[0])
    expect(isValidElement(rendered)).toBe(true)
    expect(rendered.type).toBe(HealthyRuntimePopoverChip)
    expect(rendered.props.machineId).toBe("m1")
    expect(rendered.props.machineOnline).toBe(true)
    expect(rendered.props.latestVersion).toBe("2.0.1")
    expect(rendered.props.runtime).toEqual({
      id: "claude",
      status: "healthy",
      version: "2.0.0-canary-20260101-abcdef",
    })
  })

  it("passes unknown healthy runtime ids through to HealthyRuntimePopoverChip", () => {
    const tree = MachineRuntimes({ runtimes: [{ id: "future-cli", status: "healthy" }] })
    const chips = collectChips(tree)
    const rendered = renderChip(chips[0])
    expect(rendered.type).toBe(HealthyRuntimePopoverChip)
    expect(rendered.props.runtime).toEqual({ id: "future-cli", status: "healthy" })
  })

  it("unhealthy runtimes render dimmed as an interactive Popover chip with fix guidance", () => {
    const tree = MachineRuntimes({
      runtimes: [
        { id: "codex-cli", status: "unhealthy" as const, lastError: "spawn_enoent" },
      ],
      machineName: "Gus's MacBook",
    })
    const chips = collectChips(tree)
    const rendered = renderChip(chips[0])
    expect(isValidElement(rendered)).toBe(true)
    expect(rendered.props.runtime).toEqual({
      id: "codex-cli",
      status: "unhealthy",
      lastError: "spawn_enoent",
    })
    expect(rendered.props.machineName).toBe("Gus's MacBook")
  })

  it("renders healthy runtimes first and groups unhealthy ones into a disclosure in relative order", () => {
    const tree = MachineRuntimes({
      runtimes: [
        { id: "codex-cli", status: "unhealthy" as const },
        { id: "claude", status: "healthy" as const },
        { id: "pi", status: "unhealthy" as const },
        { id: "cursor", status: "healthy" as const },
      ],
    })
    const children = collectChips(tree)
    expect(children).toHaveLength(3)
    expect(children.slice(0, 2).map((c) => c.key)).toEqual([".$claude", ".$cursor"])
    expect(children[2].props.runtimes.map((r: { id: string }) => r.id)).toEqual(["codex-cli", "pi"])
  })

  it("passes undefined lastError through to the unhealthy chip popover", () => {
    const tree = MachineRuntimes({
      runtimes: [{ id: "codex-cli", status: "unhealthy" as const }],
    })
    const chips = collectChips(tree)
    const rendered = renderChip(chips[0])
    expect(isValidElement(rendered)).toBe(true)
    expect(rendered.props.runtime).toEqual({
      id: "codex-cli",
      status: "unhealthy",
    })
  })
})
