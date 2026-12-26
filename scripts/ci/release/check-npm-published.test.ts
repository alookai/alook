import { spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  checkNpmPublished,
  defaultExec,
  isNpmNotFoundOutput,
  main,
  parseCliArgs,
  queryNpmField,
  runCli,
} from "./check-npm-published.mjs"

type ExecResult = { status: number | null; stdout?: string; stderr?: string; error?: Error; signal?: string | null }

function makeBufferStream() {
  let text = ""
  const stream = {
    write: (chunk: string) => {
      text += chunk
      return true
    },
  } as NodeJS.WriteStream
  return { stream, read: () => text }
}

describe("check-npm-published", () => {
  it("recognizes npm E404 and 404 Not Found outputs and rejects non-404 errors", () => {
    expect(isNpmNotFoundOutput("npm error code E404\nnpm error 404 No match found")).toBe(true)
    expect(isNpmNotFoundOutput("npm ERR! 404 Not Found - GET https://registry.npmjs.org/@alook%2fsdk")).toBe(true)
    expect(isNpmNotFoundOutput("npm error code E500\nnpm error 500 Internal Server Error")).toBe(false)
    expect(isNpmNotFoundOutput("npm error code E429\nToo Many Requests (req 40412)")).toBe(false)
    expect(isNpmNotFoundOutput("")).toBe(false)
  })

  it("returns skip=true when exact package version is already published and rejects mismatched version output", () => {
    const calls: Array<[string, string[]]> = []
    const res = checkNpmPublished({
      pkg: "@alook/daemon",
      version: "0.1.125-alpha.1",
      execFn: (cmd, args) => {
        calls.push([cmd, args])
        return { status: 0, stdout: "0.1.125-alpha.1\n", stderr: "" }
      },
    })
    expect(calls).toEqual([["npm", ["view", "@alook/daemon@0.1.125-alpha.1", "version"]]])
    expect(res).toEqual({
      skip: true,
      reason: "already-published",
      message: "@alook/daemon@0.1.125-alpha.1 already on npm — skipping",
    })

    expect(() =>
      checkNpmPublished({
        pkg: "@alook/daemon",
        version: "0.1.125",
        execFn: () => ({ status: 0, stdout: "0.1.124\n", stderr: "" }),
      }),
    ).toThrow(/Unexpected version from npm view @alook\/daemon@0\.1\.125: expected 0\.1\.125, got 0\.1\.124/)
  })

  it("returns skip=false on verified E404 when package version is unpublished", () => {
    const res = checkNpmPublished({
      pkg: "@alook/app",
      version: "0.1.126",
      execFn: () => ({
        status: 1,
        stdout: "",
        stderr: "npm error code E404\nnpm error 404 No match found for version 0.1.126",
      }),
    })
    expect(res.skip).toBe(false)
    expect(res.reason).toBe("unpublished")
  })

  it("queries package name for allowUnregistered cold-start (including prerelease-only first publish)", () => {
    const unregisteredCalls: Array<[string, string]> = []
    const unregistered = checkNpmPublished({
      pkg: "@alook/sdk",
      version: "0.1.125",
      allowUnregistered: true,
      execFn: (_cmd, args) => {
        unregisteredCalls.push([args[1], args[2]])
        return { status: 1, stderr: "npm error code E404\nnpm error 404 Not Found" }
      },
    })
    expect(unregisteredCalls).toEqual([
      ["@alook/sdk@0.1.125", "version"],
      ["@alook/sdk", "name"],
    ])
    expect(unregistered.skip).toBe(true)
    expect(unregistered.reason).toBe("unregistered")

    const registered = checkNpmPublished({
      pkg: "@alook/sdk",
      version: "0.1.126-rc.1",
      allowUnregistered: true,
      execFn: (_cmd, args) =>
        args[2] === "version"
          ? { status: 1, stderr: "npm error code E404\nnpm error 404 No match found" }
          : { status: 0, stdout: "@alook/sdk\n", stderr: "" },
    })
    expect(registered.skip).toBe(false)
    expect(registered.reason).toBe("unpublished")
  })

  it("fails closed on transient 5xx, 429, network, spawn, signal, empty stdout, and 2nd-call failures", () => {
    const cases: Array<[string, ExecResult]> = [
      ["500", { status: 1, stderr: "npm error code E500\n500 Internal Server Error" }],
      ["429", { status: 1, stderr: "npm error code E429\nToo Many Requests" }],
      ["network", { status: 1, stderr: "npm error code ENOTFOUND\ngetaddrinfo ENOTFOUND registry.npmjs.org" }],
      ["empty-error", { status: 1, stdout: "", stderr: "" }],
      ["empty-stdout", { status: 0, stdout: "   \n", stderr: "" }],
      ["spawn-error", { status: null, error: new Error("spawn npm ENOENT") }],
      ["signal", { status: null, signal: "SIGTERM" }],
    ]
    for (const [label, result] of cases) {
      expect(() => queryNpmField("@alook/daemon@0.1.125", "version", () => result), label).toThrow()
    }

    expect(() =>
      checkNpmPublished({
        pkg: "@alook/sdk",
        version: "0.1.125",
        allowUnregistered: true,
        execFn: (_cmd, args) =>
          args[2] === "version"
            ? { status: 1, stderr: "npm error code E404" }
            : { status: 1, stderr: "npm error code E503\nService Unavailable" },
      }),
    ).toThrow(/Failed to query npm registry for @alook\/sdk/)
  })

  it("validates package name, strict semver version, and CLI arguments fail-closed", () => {
    expect(() => checkNpmPublished({ pkg: "../bad", version: "1.0.0" })).toThrow(/Invalid npm package name/)
    expect(() => checkNpmPublished({ pkg: "--registry=https://evil.example", version: "1.0.0" })).toThrow(
      /Invalid npm package name/,
    )
    expect(() => checkNpmPublished({ pkg: "@alook/sdk", version: "-1.0.0" })).toThrow(/Invalid npm package version/)
    expect(() => checkNpmPublished({ pkg: "@alook/sdk", version: "latest" })).toThrow(/Invalid npm package version/)
    expect(() => checkNpmPublished({ pkg: "@alook/sdk", version: "01.0.0" })).toThrow(/Invalid npm package version/)
    expect(() => checkNpmPublished({ pkg: "@alook/sdk", version: "1.0.0; rm -rf /" })).toThrow(
      /Invalid npm package version/,
    )
    expect(() => parseCliArgs(["--version", "1.0.0"])).toThrow(/--package is required/)
    expect(() => parseCliArgs(["--package", "@alook/sdk"])).toThrow(/--version is required/)
    expect(() => parseCliArgs(["--package", "@alook/sdk", "--version", "1.0.0", "--output-key", "bad-key"])).toThrow(
      /Invalid --output-key/,
    )
    expect(() => parseCliArgs(["--package", "@alook/sdk", "--version"])).toThrow(/Missing value/)
    expect(() => parseCliArgs(["--package", "@alook/sdk", "--version", "1.0.0", "--bogus", "x"])).toThrow(
      /Unknown flag/,
    )
  })

  it("writes GITHUB_OUTPUT and gates --allow-unregistered-on-push strictly to push events", () => {
    const dir = mkdtempSync(join(tmpdir(), "check-npm-published-"))
    const ghOutput = join(dir, "github-output.txt")
    const e404 = () => ({ status: 1, stderr: "npm error code E404\nnpm error 404 Not Found" })
    try {
      const pushOut = makeBufferStream()
      const pushRes = runCli(
        ["--package", "@alook/sdk", "--version", "0.1.125", "--allow-unregistered-on-push"],
        { GITHUB_EVENT_NAME: "push", GITHUB_OUTPUT: ghOutput },
        { execFn: e404, stdout: pushOut.stream },
      )
      expect(pushRes.skip).toBe(true)
      expect(pushOut.read()).toContain("::notice::@alook/sdk is not registered on npm yet (E404)")

      const dispatchOut = makeBufferStream()
      const dispatchRes = runCli(
        [
          "--package",
          "@alook/sdk",
          "--version",
          "0.1.125",
          "--allow-unregistered-on-push",
          "--output-key",
          "skip_npm",
          "--github-output",
          ghOutput,
        ],
        { GITHUB_EVENT_NAME: "workflow_dispatch" },
        { execFn: e404, stdout: dispatchOut.stream },
      )
      expect(dispatchRes.skip).toBe(false)
      expect(dispatchOut.read()).toBe("")
      expect(readFileSync(ghOutput, "utf8")).toBe("skip=true\nskip_npm=false\n")

      const localOut = makeBufferStream()
      runCli(
        ["--package", "@alook/app", "--version", "0.1.125"],
        {},
        {
          execFn: () => ({ status: 0, stdout: "0.1.125\n" }),
          stdout: localOut.stream,
        },
      )
      expect(localOut.read()).toContain("skip=true\n::notice::@alook/app@0.1.125 already on npm — skipping\n")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("exercises defaultExec and main() in-process for both success and error exit codes", () => {
    const execRes = defaultExec(process.execPath, ["-e", "process.stdout.write('0.1.125\\n')"])
    expect(execRes.status).toBe(0)
    expect(execRes.stdout).toBe("0.1.125\n")

    const stdout = makeBufferStream()
    const stderr = makeBufferStream()
    expect(
      main(["--package", "@alook/app", "--version", "0.1.125"], {}, {
        execFn: () => ({ status: 0, stdout: "0.1.125\n" }),
        stdout: stdout.stream,
        stderr: stderr.stream,
      }),
    ).toBe(0)
    expect(stdout.read()).toContain("skip=true\n")
    expect(stderr.read()).toBe("")

    const errOut = makeBufferStream()
    expect(
      main(["--package", "@alook/app"], {}, { stdout: makeBufferStream().stream, stderr: errOut.stream }),
    ).toBe(1)
    expect(errOut.read()).toContain("::error::--version is required")

    const nonErrorOut = makeBufferStream()
    expect(
      main(["--package", "@alook/app", "--version", "0.1.125"], {}, {
        execFn: () => {
          throw "raw-failure"
        },
        stdout: makeBufferStream().stream,
        stderr: nonErrorOut.stream,
      }),
    ).toBe(1)
    expect(nonErrorOut.read()).toContain("::error::raw-failure")
  })

  it("executes CLI entrypoint end-to-end with exit 0 on skip/publish and exit 1 on errors", () => {
    const scriptPath = resolve(import.meta.dirname, "./check-npm-published.mjs")
    const invalid = spawnSync(process.execPath, [scriptPath, "--package", "@alook/sdk"], { encoding: "utf8" })
    expect(invalid.status).toBe(1)
    expect(invalid.stderr).toContain("::error::--version is required")

    if (process.platform !== "win32") {
      const dir = mkdtempSync(join(tmpdir(), "check-npm-cli-"))
      try {
        const fakeNpm = join(dir, "npm")
        const ghOutput = join(dir, "gh-out.txt")
        writeFileSync(
          fakeNpm,
          [
            "#!/bin/sh",
            'if [ "$2" = "@alook/daemon@0.1.125" ]; then echo 0.1.125; exit 0; fi',
            "echo 'npm error code E500' >&2; exit 1",
          ].join("\n") + "\n",
        )
        chmodSync(fakeNpm, 0o755)
        const env = { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`, GITHUB_OUTPUT: ghOutput }
        const ok = spawnSync(
          process.execPath,
          [scriptPath, "--package", "@alook/daemon", "--version", "0.1.125", "--output-key", "skip_npm"],
          { encoding: "utf8", env },
        )
        expect(ok.status).toBe(0)
        expect(readFileSync(ghOutput, "utf8")).toBe("skip_npm=true\n")

        const fail = spawnSync(
          process.execPath,
          [scriptPath, "--package", "@alook/daemon", "--version", "0.1.126"],
          { encoding: "utf8", env },
        )
        expect(fail.status).toBe(1)
        expect(fail.stderr).toContain("::error::Failed to query npm registry for @alook/daemon@0.1.126")
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })
})
