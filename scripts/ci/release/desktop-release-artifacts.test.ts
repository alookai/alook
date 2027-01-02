import { parseArgs as parseDesktopReleaseArgs } from "./cli-args.mjs"
import { spawnSync } from "node:child_process"
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto"
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, describe, expect, it } from "vitest"

import {
  REQUIRED_PLATFORM_KEYS,
  REQUIRED_TARGETS,
  aggregateStages,
  assertCompletePlatformKeys,
  assertPublishableRelease,
  collectTarget,
  main as runDesktopReleaseCli,
  resolveSourcePath,
  runIfMain as runDesktopReleaseIfMain,
  targetSpec,
  validateStage,
  verifyPublishedAssets,
} from "./desktop-release-artifacts.mjs"

const version = "1.2.3"
const temporaryDirectories: string[] = []

function createSigningFixture() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const publicDer = publicKey.export({ format: "der", type: "spki" })
  const keyId = randomBytes(8)
  const publicPacket = Buffer.concat([Buffer.from("ED"), keyId, publicDer.subarray(-32)])
  const publicFile = `untrusted comment: fixture key\n${publicPacket.toString("base64")}\n`
  return {
    encodedPublicKey: Buffer.from(publicFile).toString("base64"),
    sign(data: Buffer, name: string) {
      const digest = createHash("blake2b512").update(data).digest()
      const fileSignature = sign(null, digest, privateKey)
      const trustedComment = `timestamp:1\tfile:${name}\tversion:${version}`
      const globalSignature = sign(null, Buffer.concat([fileSignature, Buffer.from(trustedComment)]), privateKey)
      const packet = Buffer.concat([Buffer.from("ED"), keyId, fileSignature])
      const signatureBox = `untrusted comment: fixture signature\n${packet.toString("base64")}\ntrusted comment: ${trustedComment}\n${globalSignature.toString("base64")}\n`
      return Buffer.from(signatureBox).toString("base64")
    },
  }
}

async function createAllStages() {
  const directory = mkdtempSync(join(tmpdir(), "alook-release-artifacts-"))
  temporaryDirectories.push(directory)
  const stages = join(directory, "stages")
  mkdirSync(stages)
  const signer = createSigningFixture()
  const configPath = join(directory, "tauri.conf.json")
  writeFileSync(configPath, JSON.stringify({ plugins: { updater: { pubkey: signer.encodedPublicKey } } }))

  for (const target of REQUIRED_TARGETS) {
    const source = join(directory, `source-${target}`)
    mkdirSync(source)
    const contents = new Map<string, Buffer>()
    for (const expected of targetSpec(target, version)) {
      const path = join(source, expected.source)
      mkdirSync(dirname(path), { recursive: true })
      if (expected.signedFile) {
        const signedContents = contents.get(expected.signedFile)
        if (!signedContents) throw new Error(`Fixture signature appears before signed file: ${expected.signedFile}`)
        writeFileSync(path, signer.sign(signedContents, expected.trustedFile))
      } else {
        const data = Buffer.from(`${target}:${expected.name}`)
        contents.set(expected.name, data)
        writeFileSync(path, data)
      }
    }
    await collectTarget({ target, version, sourceRoot: source, stageDirectory: join(stages, `desktop-release-${target}`) })
  }
  return { directory, stages, configPath }
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { force: true, recursive: true })
})

const hasPowerShell = spawnSync("pwsh", ["-NoLogo", "-NoProfile", "-Command", "exit 0"], {
  timeout: 10_000,
}).status === 0

function verifyWindowsStage(fixture: Awaited<ReturnType<typeof createAllStages>>) {
  return spawnSync("pwsh", [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-File",
    resolve(import.meta.dirname, "verify-desktop-windows.ps1"),
    "-StageDirectory", join(fixture.stages, "desktop-release-windows-x86_64"),
    "-ExpectedVersion", version,
    "-TauriConfigPath", fixture.configPath,
  ], { encoding: "utf8", timeout: 30_000 })
}

describe.skipIf(!hasPowerShell)("actual Windows staged installer verifier (requires pwsh)", { timeout: 35_000 }, () => {
  it("rejects unsigned installers fail-closed even when updater signatures match", async () => {
    const result = verifyWindowsStage(await createAllStages())
    expect(result.error).toBeUndefined()
    expect(result.status, result.stdout + result.stderr).not.toBe(0)
    expect(result.stdout + result.stderr).toMatch(/Authenticode|signtool/i)
  })

  it("rejects tampered x64-setup.exe even if its manifest digest was updated", async () => {
    const fixture = await createAllStages()
    const stage = join(fixture.stages, "desktop-release-windows-x86_64")
    const name = `Alook_${version}_x64-setup.exe`
    const data = Buffer.from("tampered installer bytes")
    writeFileSync(join(stage, "files", name), data)
    const path = join(stage, "manifest.json")
    const manifest = JSON.parse(readFileSync(path, "utf8"))
    const file = manifest.files.find((entry: { name: string }) => entry.name === name)
    file.size = data.length
    file.sha256 = createHash("sha256").update(data).digest("hex")
    writeFileSync(path, JSON.stringify(manifest))
    const result = verifyWindowsStage(fixture)
    expect(result.error).toBeUndefined()
    expect(result.status).not.toBe(0)
    expect(result.stdout + result.stderr).toContain("Invalid Minisign file signature")
  })

  it("rejects a different updater public key", async () => {
    const fixture = await createAllStages()
    const signer = createSigningFixture()
    writeFileSync(fixture.configPath, JSON.stringify({ plugins: { updater: { pubkey: signer.encodedPublicKey } } }))
    const result = verifyWindowsStage(fixture)
    expect(result.error).toBeUndefined()
    expect(result.status).not.toBe(0)
    expect(result.stdout + result.stderr).toContain("key id does not match")
  })

  it("rejects an absent installer signature before publication", async () => {
    const fixture = await createAllStages()
    rmSync(join(fixture.stages, "desktop-release-windows-x86_64", "files", `Alook_${version}_x64-setup.exe.sig`))
    const result = verifyWindowsStage(fixture)
    expect(result.error).toBeUndefined()
    expect(result.status).not.toBe(0)
    expect(result.stdout + result.stderr).toContain("files directory contains an unexpected entry")
  })
})

describe.skipIf(!hasPowerShell)("Windows Azure Artifact Signing PowerShell helpers (requires pwsh)", { timeout: 35_000 }, () => {
  const helpersPath = resolve(import.meta.dirname, "windows-signing-helpers.ps1")
  const preparePath = resolve(import.meta.dirname, "prepare-desktop-windows-signing.ps1")
  const signPath = resolve(import.meta.dirname, "sign-desktop-windows.ps1")

  const ansiPattern = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, "g")

  function runPwsh(command: string, extraEnv: Record<string, string> = {}) {
    const wrapped = [
      "$ErrorView = 'NormalView'",
      "$PSStyle.OutputRendering = 'PlainText'",
      "try {",
      command,
      "} catch {",
      "  [Console]::Error.WriteLine($_.Exception.Message)",
      "  exit 1",
      "}",
    ].join("\n")
    const args = [
      "-NoLogo", "-NoProfile", "-NonInteractive",
      ...(process.platform === "win32" ? ["-ExecutionPolicy", "Bypass"] : []),
      "-Command", wrapped,
    ]
    const result = spawnSync("pwsh", args, {
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1", ...extraEnv },
      timeout: 20_000,
    })
    if (result.error) throw result.error
    const output = (result.stdout + result.stderr).replace(ansiPattern, "")
    return { status: result.status, output }
  }

  it("enforces exact CN and O RDNs and rejects spoofed, missing, or duplicate RDNs", () => {
    const pass = runPwsh(`
      . '${helpersPath}'
      Assert-ExpectedSignerSubject -FormattedSubject "CN=MEMODB PTE. LTD.\`nOU=Engineering\`nOU=Desktop\`nO=MEMODB PTE. LTD.\`nL=Singapore\`nC=SG" -Label "test" -CommonName "MEMODB PTE. LTD." -Organization "MEMODB PTE. LTD."
      Assert-ExpectedSignerSubject -FormattedSubject ('O="MEMODB PTE. LTD."' + "\`n" + 'CN="MEMODB PTE. LTD."') -Label "quoted" -CommonName "MEMODB PTE. LTD." -Organization "MEMODB PTE. LTD."
    `)
    expect(pass.status, pass.output).toBe(0)

    for (const [label, subject, expectedErr] of [
      ["spoofed-ou", "CN=Evil Corp`nOU=CN=MEMODB PTE. LTD.`nO=MEMODB PTE. LTD.", "signer CN mismatch"],
      ["spoofed-org-suffix", "CN=MEMODB PTE. LTD.`nO=MEMODB PTE. LTD. LLC", "signer O mismatch"],
      ["missing-org", "CN=MEMODB PTE. LTD.`nL=Singapore`nC=SG", "signer O mismatch"],
      ["duplicate-cn", "CN=MEMODB PTE. LTD.`nCN=Evil Corp`nO=MEMODB PTE. LTD.", "signer CN mismatch"],
      ["malformed", "not-an-rdn-entry", "malformed RDN entry"],
    ]) {
      const result = runPwsh(`
        . '${helpersPath}'
        Assert-ExpectedSignerSubject -FormattedSubject "${subject}" -Label "${label}" -CommonName "MEMODB PTE. LTD." -Organization "MEMODB PTE. LTD."
      `)
      expect(result.status, `${label}: ${result.output}`).not.toBe(0)
      expect(result.output).toContain(expectedErr)
    }
  })

  it("validates Authenticode status, timestamp certificate, and signtool verify /pa output fail-closed", () => {
    const validOutput = [
      "Signing Certificate Chain:",
      "    Issued to: MEMODB PTE. LTD.",
      "Hash of file (sha256): 0123456789abcdef",
      "The signature is timestamped: Tue Dec 22 09:00:00 2026",
      "Timestamp Verified by:",
      "    Issued to: Microsoft Public RSA Timestamping CA 2020",
    ].join("`n")

    const validScript = `
      . '${helpersPath}'
      $subject = [PSCustomObject]@{}
      $subject | Add-Member -MemberType ScriptMethod -Name Format -Value { param($m) "CN=MEMODB PTE. LTD.\`nO=MEMODB PTE. LTD.\`nL=Singapore\`nC=SG" }
      $sig = [PSCustomObject]@{
        Status = "Valid"
        StatusMessage = "Signature verified."
        SignatureType = "Authenticode"
        SignerCertificate = [PSCustomObject]@{ SubjectName = $subject }
        TimeStamperCertificate = [PSCustomObject]@{ Subject = "CN=Microsoft Timestamp" }
      }
      $verifyArgs = @{
        Signature = $sig
        SignToolOutput = "${validOutput}"
        SignToolExitCode = 0
        Label = "nsis"
        ExpectedCommonName = "MEMODB PTE. LTD."
        ExpectedOrganization = "MEMODB PTE. LTD."
      }
      Assert-AuthenticodeVerificationResult @verifyArgs
    `
    const valid = runPwsh(validScript)
    expect(valid.status, valid.output).toBe(0)

    const validCrlfOutput = [
      "Signing Certificate Chain:",
      "    Issued to: MEMODB PTE. LTD.",
      "Hash of file (sha256): 0123456789ABCDEF  ",
      "The signature is timestamped: Tue Dec 22 09:00:00 2026",
      "Timestamp Verified by:",
      "    Issued to: Microsoft Public RSA Timestamping CA 2020",
    ].join("`r`n")
    const validCrlf = runPwsh(validScript.replace(validOutput, validCrlfOutput))
    expect(validCrlf.status, validCrlf.output).toBe(0)

    const sha1Crlf = runPwsh(validScript.replace(
      validOutput,
      validCrlfOutput.replace("Hash of file (sha256): 0123456789ABCDEF  ", "Hash of file (sha1): 0123456789ABCDEF"),
    ))
    expect(sha1Crlf.status).not.toBe(0)
    expect(sha1Crlf.output).toContain("does not use a SHA-256 Authenticode file digest")
    expect(sha1Crlf.output).toContain("Hash of file (sha1): 0123456789ABCDEF")

    const missingTimestamp = runPwsh(validScript.replace(
      'TimeStamperCertificate = [PSCustomObject]@{ Subject = "CN=Microsoft Timestamp" }',
      "TimeStamperCertificate = $null",
    ))
    expect(missingTimestamp.status).not.toBe(0)
    expect(missingTimestamp.output).toContain("no RFC 3161 timestamp certificate")

    const notSigned = runPwsh(validScript.replace('Status = "Valid"', 'Status = "NotSigned"'))
    expect(notSigned.status).not.toBe(0)
    expect(notSigned.output).toContain("Authenticode status is NotSigned")

    const signtoolFailed = runPwsh(validScript.replace("SignToolExitCode = 0", "SignToolExitCode = 1"))
    expect(signtoolFailed.status).not.toBe(0)
    expect(signtoolFailed.output).toContain("signtool verify /pa rejected")

    const duplicateChain = runPwsh(validScript.replace(
      "Signing Certificate Chain:",
      "Signing Certificate Chain:`nSigning Certificate Chain:",
    ))
    expect(duplicateChain.status).not.toBe(0)
    expect(duplicateChain.output).toContain("exactly one Authenticode signing certificate chain")
  })

  it("enforces signing target path containment, SHA-512 base64 conversion, and transient retry classification", () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-win-sign-helper-"))
    temporaryDirectories.push(dir)
    const releaseRoot = join(dir, "release")
    const tempRoot = join(dir, "temp")
    const result = runPwsh(`
      . '${helpersPath}'
      $parent = '${dir}'
      $release = '${releaseRoot}'
      $temp = '${tempRoot}'
      if (-not (Test-AllowedWindowsSigningTarget -ReleaseRoot $release -TempRoot $temp -TargetPath (Join-Path $release 'alook-desktop.exe'))) { throw 'main exe rejected' }
      $retiredMsi = Join-Path $release 'bundle\\msi\\Alook_0.1.110_x64_en-US.msi'
      if (Test-AllowedWindowsSigningTarget -ReleaseRoot $release -TempRoot $temp -TargetPath $retiredMsi) {
        throw 'retired msi accepted'
      }
      if (-not (Test-AllowedWindowsSigningTarget -ReleaseRoot $release -TempRoot $temp -TargetPath (Join-Path $release 'bundle\\nsis\\Alook_0.1.110_x64-setup.exe'))) { throw 'nsis rejected' }
      $retiredWix = Join-Path $release 'wix\\x64\\wix\\WixUIExtension.dll'
      if (Test-AllowedWindowsSigningTarget -ReleaseRoot $release -TempRoot $temp -TargetPath $retiredWix) {
        throw 'retired wix dll accepted'
      }
      if (-not (Test-AllowedWindowsSigningTarget -ReleaseRoot $release -TempRoot $temp -TargetPath (Join-Path $temp 'nstA1B2.tmp'))) { throw 'nsis temp nstA1B2.tmp rejected' }
      if (-not (Test-AllowedWindowsSigningTarget -ReleaseRoot $release -TempRoot $temp -TargetPath (Join-Path $temp 'nstf.tmp'))) { throw 'nsis temp nstf.tmp rejected' }
      if (-not (Test-AllowedWindowsSigningTarget -ReleaseRoot $release -TempRoot $temp -TargetPath (Join-Path $temp 'nst09af.tmp'))) { throw 'nsis temp nst09af.tmp rejected' }
      if (Test-AllowedWindowsSigningTarget -ReleaseRoot $release -TempRoot $temp -TargetPath (Join-Path $temp 'evil.tmp')) { throw 'arbitrary evil.tmp accepted' }
      if (Test-AllowedWindowsSigningTarget -ReleaseRoot $release -TempRoot $temp -TargetPath (Join-Path $temp 'nst12345.tmp')) { throw 'overlong nst12345.tmp accepted' }
      if (Test-AllowedWindowsSigningTarget -ReleaseRoot $release -TempRoot $temp -TargetPath (Join-Path $temp 'sub\\nstA1B2.tmp')) { throw 'nested nstA1B2.tmp accepted' }
      if (Test-AllowedWindowsSigningTarget -ReleaseRoot $release -TempRoot $temp -TargetPath (Join-Path $temp '..\\nstA1B2.tmp')) { throw 'traversal nstA1B2.tmp accepted' }
      if (Test-AllowedWindowsSigningTarget -ReleaseRoot $release -TempRoot $temp -TargetPath (Join-Path $temp '~nsu.tmp\\Un_A.exe')) { throw 'legacy ~nsu.tmp path accepted' }
      if (Test-AllowedWindowsSigningTarget -ReleaseRoot $release -TempRoot $temp -TargetPath (Join-Path $parent 'outside.exe')) { throw 'outside path accepted' }
      if (Test-AllowedWindowsSigningTarget -ReleaseRoot $release -TempRoot $temp -TargetPath (Join-Path $release 'unexpected.exe')) { throw 'unexpected exe accepted' }
      if ((Convert-HexHashToBase64 -HexHash '00ff') -cne 'AP8=') { throw 'hex base64 mismatch' }
      if (-not (Test-TransientSignToolFailure -Output 'HTTP 503 Service Unavailable from timestamp server')) { throw 'transient 503 missed' }
      if (Test-TransientSignToolFailure -Output 'HTTP 403 Forbidden AADSTS700016') { throw 'auth 403 marked transient' }
    `)
    expect(result.status, result.output).toBe(0)
  })

  it("stages NSIS nstXXXX.tmp targets to a sibling .exe, cleans up, and rejects evil.tmp before invoking signtool", () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-win-sign-e2e-"))
    temporaryDirectories.push(dir)
    const releaseRoot = join(dir, "release")
    const tempRoot = join(dir, "temp")
    mkdirSync(releaseRoot, { recursive: true })
    mkdirSync(tempRoot, { recursive: true })

    const fakeDlib = join(dir, "Azure.CodeSigning.Dlib.dll")
    const fakeMeta = join(dir, "metadata.json")
    const callLog = join(dir, "signtool-calls.log")
    writeFileSync(fakeDlib, "dlib")
    writeFileSync(fakeMeta, "{}")

    const psQuote = (value: string) => `'${value.replaceAll("'", "''")}'`
    const fakeSignTool = join(dir, "signtool.ps1")
    writeFileSync(
      fakeSignTool,
      `Add-Content -LiteralPath ${psQuote(callLog)} -Value ($args -join ' ')\nexit 0\n`,
    )

    const nstFile = join(tempRoot, "nst12AB.tmp")
    const evilFile = join(tempRoot, "evil.tmp")
    writeFileSync(nstFile, "MZ-stub")
    writeFileSync(evilFile, "MZ-stub")

    const env = {
      ALOOK_WINDOWS_SIGNTOOL_PATH: fakeSignTool,
      ALOOK_ARTIFACT_SIGNING_DLIB_PATH: fakeDlib,
      ALOOK_ARTIFACT_SIGNING_METADATA_PATH: fakeMeta,
      ALOOK_WINDOWS_SIGNING_ROOT: releaseRoot,
      ALOOK_WINDOWS_SIGNING_TEMP: tempRoot,
    }

    const evilResult = runPwsh(`& '${signPath}' '${evilFile}'`, env)
    expect(evilResult.status).not.toBe(0)
    expect(evilResult.output).toContain("Refusing unexpected Tauri signing path")
    expect(existsSync(callLog)).toBe(false)

    const nstResult = runPwsh(`& '${signPath}' '${nstFile}'`, env)
    expect(nstResult.status).not.toBe(0)
    expect(nstResult.output).toMatch(/valid Authenticode signature|Get-AuthenticodeSignature/i)
    expect(existsSync(callLog)).toBe(true)
    const loggedCall = readFileSync(callLog, "utf8")
    expect(loggedCall).toContain("sign /v /debug /fd SHA256 /tr http://timestamp.acs.microsoft.com /td SHA256")
    expect(loggedCall).toMatch(/alook-uninst-sign-[0-9a-f]{32}\.exe/)
    expect(readdirSync(tempRoot).sort()).toEqual(["evil.tmp", "nst12AB.tmp"])

    const authFailLog = join(dir, "signtool-403.log")
    const authFailSignTool = join(dir, "signtool-403.ps1")
    writeFileSync(
      authFailSignTool,
      `Add-Content -LiteralPath ${psQuote(authFailLog)} -Value 'attempt'\nWrite-Output 'HTTP 403 Forbidden AADSTS700016'\nexit 1\n`,
    )
    const authFailResult = runPwsh(`& '${signPath}' '${nstFile}'`, {
      ...env,
      ALOOK_WINDOWS_SIGNTOOL_PATH: authFailSignTool,
    })
    expect(authFailResult.status).not.toBe(0)
    expect(authFailResult.output).toContain("signtool.exe sign failed")
    expect(authFailResult.output).toContain("HTTP 403 Forbidden")
    expect(readFileSync(authFailLog, "utf8").trim().split(/\r?\n/)).toHaveLength(1)
    expect(readdirSync(tempRoot).sort()).toEqual(["evil.tmp", "nst12AB.tmp"])
  })

  it("fails closed on unapproved package source, non-Azure endpoint, or missing signing env vars", () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-win-sign-neg-"))
    temporaryDirectories.push(dir)
    const badSource = runPwsh(`& '${preparePath}' -DestinationRoot '${join(dir, "fresh1")}' -PackageSource 'https://evil.example.com/pkg.nupkg'`)
    expect(badSource.status).not.toBe(0)
    expect(badSource.output).toContain("Unapproved Artifact Signing NuGet package source")

    const badEndpoint = runPwsh(`& '${preparePath}' -DestinationRoot '${join(dir, "fresh2")}' -Endpoint 'http://eus.codesigning.azure.net/'`)
    expect(badEndpoint.status).not.toBe(0)
    expect(badEndpoint.output).toContain("HTTPS regional codesigning.azure.net root URL")

    const dummyFile = join(dir, "dummy.exe")
    writeFileSync(dummyFile, "dummy")
    const missingEnv = runPwsh(`& '${signPath}' '${dummyFile}'`, {
      ALOOK_WINDOWS_SIGNTOOL_PATH: "",
      ALOOK_ARTIFACT_SIGNING_DLIB_PATH: "",
      ALOOK_ARTIFACT_SIGNING_METADATA_PATH: "",
      ALOOK_WINDOWS_SIGNING_ROOT: "",
      ALOOK_WINDOWS_SIGNING_TEMP: "",
    })
    expect(missingEnv.status).not.toBe(0)
    expect(missingEnv.output).toContain("Required Windows signing environment variable is missing")
  })

  it("allows NTFS hard-linked release binaries and signing dependencies while still rejecting symlinks and directories", () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-win-sign-links-"))
    temporaryDirectories.push(dir)
    const releaseRoot = join(dir, "release")
    const depsDir = join(releaseRoot, "deps")
    const tempRoot = join(dir, "temp")
    mkdirSync(depsDir, { recursive: true })
    mkdirSync(tempRoot, { recursive: true })

    const depsExe = join(depsDir, "alook_desktop-abc123.exe")
    const hardlinkedExe = join(releaseRoot, "alook-desktop.exe")
    writeFileSync(depsExe, "MZ-release-binary")
    linkSync(depsExe, hardlinkedExe)

    const fakeDlib = join(dir, "Azure.CodeSigning.Dlib.dll")
    const origMeta = join(dir, "metadata-orig.json")
    const hardlinkedMeta = join(dir, "metadata.json")
    const symlinkedMeta = join(dir, "metadata-link.json")
    writeFileSync(fakeDlib, "dlib")
    writeFileSync(origMeta, "{}")
    linkSync(origMeta, hardlinkedMeta)
    symlinkSync(origMeta, symlinkedMeta)

    const helperCheck = runPwsh(`
      . '${helpersPath}'
      if (-not (Test-RegularNonReparseFile -Path '${depsExe}')) { throw 'regular file rejected' }
      if (-not (Test-RegularNonReparseFile -Path '${hardlinkedExe}')) { throw 'hardlink exe rejected' }
      if (-not (Test-RegularNonReparseFile -Path '${hardlinkedMeta}')) { throw 'hardlink dependency rejected' }
      if (Test-RegularNonReparseFile -Path '${symlinkedMeta}') { throw 'symlink dependency accepted' }
      if (Test-RegularNonReparseFile -Path '${releaseRoot}') { throw 'directory accepted' }
    `)
    expect(helperCheck.status, helperCheck.output).toBe(0)

    const psQuote = (value: string) => `'${value.replaceAll("'", "''")}'`
    const callLog = join(dir, "signtool-hardlink.log")
    const fakeSignTool = join(dir, "signtool.ps1")
    writeFileSync(
      fakeSignTool,
      `Add-Content -LiteralPath ${psQuote(callLog)} -Value ($args -join ' ')\nexit 0\n`,
    )

    const env = {
      ALOOK_WINDOWS_SIGNTOOL_PATH: fakeSignTool,
      ALOOK_ARTIFACT_SIGNING_DLIB_PATH: fakeDlib,
      ALOOK_ARTIFACT_SIGNING_METADATA_PATH: hardlinkedMeta,
      ALOOK_WINDOWS_SIGNING_ROOT: releaseRoot,
      ALOOK_WINDOWS_SIGNING_TEMP: tempRoot,
    }

    const hardlinkSign = runPwsh(`& '${signPath}' '${hardlinkedExe}'`, env)
    expect(hardlinkSign.status).not.toBe(0)
    expect(hardlinkSign.output).toMatch(/valid Authenticode signature|Get-AuthenticodeSignature/i)
    expect(existsSync(callLog)).toBe(true)
    expect(readFileSync(callLog, "utf8")).toContain("alook-desktop.exe")

    rmSync(callLog, { force: true })
    const symlinkDepSign = runPwsh(`& '${signPath}' '${hardlinkedExe}'`, {
      ...env,
      ALOOK_ARTIFACT_SIGNING_METADATA_PATH: symlinkedMeta,
    })
    expect(symlinkDepSign.status).not.toBe(0)
    expect(symlinkDepSign.output).toContain("Signing dependency must be a regular non-symlink file")
    expect(existsSync(callLog)).toBe(false)

    rmSync(hardlinkedExe, { force: true })
    symlinkSync(depsExe, hardlinkedExe)
    const symlinkTargetSign = runPwsh(`& '${signPath}' '${hardlinkedExe}'`, env)
    expect(symlinkTargetSign.status).not.toBe(0)
    expect(symlinkTargetSign.output).toContain("Tauri signCommand accepts exactly one regular non-symlink file")
    expect(existsSync(callLog)).toBe(false)

    const dirTargetSign = runPwsh(`& '${signPath}' '${releaseRoot}'`, env)
    expect(dirTargetSign.status).not.toBe(0)
    expect(dirTargetSign.output).toContain("Tauri signCommand accepts exactly one regular non-symlink file")
    expect(existsSync(callLog)).toBe(false)
  })
})

describe("desktop release artifact staging", () => {
  it("rejects unsupported target metadata and source path escapes", () => {
    expect(() => targetSpec("linux-x86_64", "v1.2.3")).toThrow("numeric semver")
    expect(() => targetSpec("freebsd-x86_64", version)).toThrow("Unsupported desktop release target")

    const root = join(tmpdir(), "alook-release-source")
    expect(resolveSourcePath(root, "bundle/app")).toBe(join(root, "bundle/app"))
    expect(() => resolveSourcePath(root, "../escape")).toThrow("escapes the bundle root")

    expect(() => assertCompletePlatformKeys(REQUIRED_PLATFORM_KEYS)).not.toThrow()
    expect(() => assertCompletePlatformKeys(REQUIRED_PLATFORM_KEYS.slice(1))).toThrow("platform set is incomplete")
  })

  it("collects exact allowlisted bytes and records stable digests", async () => {
    const fixture = await createAllStages()
    for (const target of REQUIRED_TARGETS) {
      const manifest = await validateStage(join(fixture.stages, `desktop-release-${target}`), target, version)
      expect(manifest.files.map((file: { name: string }) => file.name)).toEqual(
        [...manifest.files.map((file: { name: string }) => file.name)].sort((left, right) => left.localeCompare(right)),
      )
    }
  })

  it("aggregates all thirteen updater keys deterministically", async () => {
    const fixture = await createAllStages()
    const firstOutput = join(fixture.directory, "output-a")
    const first = await aggregateStages({
      stageRoot: fixture.stages,
      outputDirectory: firstOutput,
      version,
      repository: "alookai/alook",
      pubDate: "2026-09-29T00:00:00.000Z",
      configPath: fixture.configPath,
    })

    for (const target of REQUIRED_TARGETS) {
      const manifestPath = join(fixture.stages, `desktop-release-${target}`, "manifest.json")
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
      manifest.files.reverse()
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    }
    const secondOutput = join(fixture.directory, "output-b")
    const second = await aggregateStages({
      stageRoot: fixture.stages,
      outputDirectory: secondOutput,
      version,
      repository: "alookai/alook",
      pubDate: "2026-09-29T00:00:00.000Z",
      configPath: fixture.configPath,
    })

    expect(Object.keys(first.latest.platforms)).toEqual(REQUIRED_PLATFORM_KEYS)
    expect(readFileSync(join(firstOutput, "latest.json"))).toEqual(readFileSync(join(secondOutput, "latest.json")))
    expect(second.releaseManifest).toEqual(first.releaseManifest)
  })

  it.each([
    ["version drift", (manifest: any) => (manifest.version = "9.9.9"), "identity or version drift"],
    ["traversal", (manifest: any) => (manifest.files[0].path = "../escape"), "unsafe or unexpected asset path"],
    ["duplicate asset", (manifest: any) => (manifest.files[1].name = manifest.files[0].name), "unsafe or unexpected asset path"],
    ["platform key drift", (manifest: any) => (manifest.files.find((file: any) => file.updaterPlatformKeys.length).updaterPlatformKeys = ["bad-key"]), "updater keys"],
    ["incomplete file set", (manifest: any) => manifest.files.pop(), "incomplete or extra file set"],
    ["role drift", (manifest: any) => (manifest.files[0].roles = ["wrong"]), "roles"],
    ["signature association drift", (manifest: any) => (manifest.files.find((file: any) => file.signedFile).signedFile = "wrong"), "signature association drift"],
    ["trusted filename drift", (manifest: any) => (manifest.files.find((file: any) => file.trustedFile).trustedFile = "wrong"), "trusted filename drift"],
    ["invalid digest metadata", (manifest: any) => (manifest.files[0].size = -1), "invalid digest metadata"],
  ])("rejects %s in a stage manifest", async (_label, mutate, message) => {
    const fixture = await createAllStages()
    const stage = join(fixture.stages, "desktop-release-windows-x86_64")
    const manifestPath = join(stage, "manifest.json")
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    mutate(manifest)
    writeFileSync(manifestPath, JSON.stringify(manifest))
    await expect(validateStage(stage, "windows-x86_64", version)).rejects.toThrow(message)
  })

  it("rejects digest drift, extra files, symlinks, and missing targets", async () => {
    const fixture = await createAllStages()
    const stage = join(fixture.stages, "desktop-release-linux-x86_64")
    const manifest = JSON.parse(readFileSync(join(stage, "manifest.json"), "utf8"))
    writeFileSync(join(stage, manifest.files[0].path), "mutated")
    await expect(validateStage(stage, "linux-x86_64", version)).rejects.toThrow("staged bytes")

    const fresh = await createAllStages()
    const freshStage = join(fresh.stages, "desktop-release-macos-aarch64")
    writeFileSync(join(freshStage, "files", "extra"), "extra")
    await expect(validateStage(freshStage, "macos-aarch64", version)).rejects.toThrow("unexpected entry")

    const invalidShape = await createAllStages()
    const invalidShapeStage = join(invalidShape.stages, "desktop-release-macos-aarch64")
    writeFileSync(join(invalidShapeStage, "unexpected"), "unexpected")
    await expect(validateStage(invalidShapeStage, "macos-aarch64", version)).rejects.toThrow("only files/")

    const symlinkFixture = await createAllStages()
    const symlinkStage = join(symlinkFixture.stages, "desktop-release-macos-x86_64")
    symlinkSync(join(symlinkStage, "manifest.json"), join(symlinkStage, "files", "link"))
    await expect(validateStage(symlinkStage, "macos-x86_64", version)).rejects.toThrow("unexpected entry")

    const missing = await createAllStages()
    rmSync(join(missing.stages, "desktop-release-windows-x86_64"), { recursive: true })
    await expect(
      aggregateStages({
        stageRoot: missing.stages,
        outputDirectory: join(missing.directory, "output"),
        version,
        repository: "alookai/alook",
        pubDate: "2026-09-29T00:00:00.000Z",
        configPath: missing.configPath,
      }),
    ).rejects.toThrow("5 required targets")
  })

  it("rejects a wrong minisign signature before producing publish bytes", async () => {
    const fixture = await createAllStages()
    const signature = join(fixture.stages, "desktop-release-windows-x86_64", "files", `Alook_${version}_x64-setup.exe.sig`)
    const signatureBox = Buffer.from(readFileSync(signature, "utf8"), "base64")
      .toString("utf8")
      .replace("timestamp:1", "timestamp:2")
    const contents = Buffer.from(signatureBox).toString("base64")
    writeFileSync(signature, contents)
    const manifestPath = join(fixture.stages, "desktop-release-windows-x86_64", "manifest.json")
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    const entry = manifest.files.find((file: { name: string }) => file.name.endsWith("setup.exe.sig"))
    entry.size = Buffer.byteLength(contents)
    entry.sha256 = createHash("sha256").update(contents).digest("hex")
    writeFileSync(manifestPath, JSON.stringify(manifest))
    await expect(
      aggregateStages({
        stageRoot: fixture.stages,
        outputDirectory: join(fixture.directory, "output"),
        version,
        repository: "alookai/alook",
        pubDate: "2026-09-29T00:00:00.000Z",
        configPath: fixture.configPath,
      }),
    ).rejects.toThrow("trusted-comment")
  })

  it("accepts an empty desktop namespace alongside Android and rejects wrong tags or reruns", () => {
    const directory = mkdtempSync(join(tmpdir(), "alook-release-state-"))
    temporaryDirectories.push(directory)
    const releaseJsonPath = join(directory, "release.json")
    const writeRelease = (tag: string, names: string[]) => writeFileSync(
      releaseJsonPath,
      JSON.stringify({ tag_name: tag, draft: false, prerelease: false, assets: names.map((name) => ({ name, digest: "sha256:fixture" })) }),
    )

    writeRelease("v1.2.3", ["Alook_1.2.3_universal.apk"])
    expect(() => assertPublishableRelease({ releaseJsonPath, expectedTag: "v1.2.3" })).not.toThrow()
    expect(() => assertPublishableRelease({ releaseJsonPath, expectedTag: "v1.2.4" })).toThrow("Release tag mismatch")

    writeRelease("v1.2.3", [`Alook_${version}_x64-setup.exe`, `Alook_${version}_x64-setup.exe.sig`])
    expect(() => assertPublishableRelease({ releaseJsonPath, expectedTag: "v1.2.3" })).toThrow("must start empty")

    writeRelease("v1.2.3", [`Alook_${version}_x64_en-US.msi`])
    expect(() => assertPublishableRelease({ releaseJsonPath, expectedTag: "v1.2.3" })).toThrow("must start empty")

    writeRelease("v1.2.3", [`Alook_${version}_arm64.deb`])
    expect(() => assertPublishableRelease({ releaseJsonPath, expectedTag: "v1.2.3" })).toThrow("must start empty")
  })

  it("rejects malformed release API and release-manifest state", () => {
    const directory = mkdtempSync(join(tmpdir(), "alook-release-invalid-state-"))
    temporaryDirectories.push(directory)
    const releaseJsonPath = join(directory, "release.json")
    const manifestPath = join(directory, "release-manifest.json")

    writeFileSync(releaseJsonPath, JSON.stringify({ tag_name: "v1.2.3", draft: false, prerelease: false, assets: [] }))
    expect(() => assertPublishableRelease({ releaseJsonPath, expectedTag: "1.2.3" })).toThrow("numeric semver")

    writeFileSync(releaseJsonPath, JSON.stringify({ tag_name: "v1.2.3", draft: true, prerelease: false, assets: [] }))
    expect(() => assertPublishableRelease({ releaseJsonPath, expectedTag: "v1.2.3" })).toThrow("published non-prerelease")

    writeFileSync(releaseJsonPath, JSON.stringify({ tag_name: "v1.2.3", draft: false, prerelease: false }))
    expect(() => assertPublishableRelease({ releaseJsonPath, expectedTag: "v1.2.3" })).toThrow("no assets array")

    writeFileSync(releaseJsonPath, JSON.stringify({ tag_name: "v1.2.3", draft: false, prerelease: false, assets: [{}] }))
    expect(() => assertPublishableRelease({ releaseJsonPath, expectedTag: "v1.2.3" })).toThrow("invalid asset metadata")

    writeFileSync(releaseJsonPath, JSON.stringify({
      tag_name: "v1.2.3",
      draft: false,
      prerelease: false,
      assets: [{ name: "duplicate" }, { name: "duplicate" }],
    }))
    expect(() => assertPublishableRelease({ releaseJsonPath, expectedTag: "v1.2.3" })).toThrow("duplicate asset name")

    writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 2, version, assets: [] }))
    writeFileSync(releaseJsonPath, JSON.stringify({ tag_name: "v1.2.3", draft: false, prerelease: false, assets: [] }))
    expect(() => verifyPublishedAssets({
      releaseManifestPath: manifestPath,
      releaseJsonPath,
      expectedTag: "v1.2.3",
    })).toThrow("manifest identity or version drift")
  })

  it("compares exact published desktop digests while allowing an Android APK", async () => {
    const fixture = await createAllStages()
    const output = join(fixture.directory, "output")
    const { releaseManifest } = await aggregateStages({
      stageRoot: fixture.stages,
      outputDirectory: output,
      version,
      repository: "alookai/alook",
      pubDate: "2026-09-29T00:00:00.000Z",
      configPath: fixture.configPath,
    })
    const releaseJsonPath = join(fixture.directory, "release.json")
    writeFileSync(
      releaseJsonPath,
      JSON.stringify({
        tag_name: "v1.2.3",
        draft: false,
        prerelease: false,
        assets: [
          ...releaseManifest.assets.map((asset) => ({ name: asset.name, digest: `sha256:${asset.sha256}` })),
          { name: "Alook_1.2.3_universal.apk", digest: "sha256:android" },
        ],
      }),
    )
    expect(() =>
      verifyPublishedAssets({
        releaseManifestPath: join(output, "release-manifest.json"),
        releaseJsonPath,
        expectedTag: "v1.2.3",
      }),
    ).not.toThrow()
    const withLatest = JSON.parse(readFileSync(releaseJsonPath, "utf8"))
    const latestBytes = readFileSync(join(output, "latest.json"))
    withLatest.assets.push({
      name: "latest.json",
      digest: `sha256:${createHash("sha256").update(latestBytes).digest("hex")}`,
    })
    writeFileSync(releaseJsonPath, JSON.stringify(withLatest))
    expect(() => verifyPublishedAssets({
      releaseManifestPath: join(output, "release-manifest.json"),
      releaseJsonPath,
      includeLatestPath: join(output, "latest.json"),
      expectedTag: "v1.2.3",
    })).not.toThrow()
    const remote = JSON.parse(readFileSync(releaseJsonPath, "utf8"))
    remote.assets[0].digest = "sha256:deadbeef"
    writeFileSync(releaseJsonPath, JSON.stringify(remote))
    expect(() =>
      verifyPublishedAssets({
        releaseManifestPath: join(output, "release-manifest.json"),
        releaseJsonPath,
        includeLatestPath: join(output, "latest.json"),
        expectedTag: "v1.2.3",
      }),
    ).toThrow("Remote digest mismatch")
  })

  it("rejects stale desktop candidates after publication", async () => {
    const fixture = await createAllStages()
    const output = join(fixture.directory, "output")
    const { releaseManifest } = await aggregateStages({
      stageRoot: fixture.stages,
      outputDirectory: output,
      version,
      repository: "alookai/alook",
      pubDate: "2026-09-29T00:00:00.000Z",
      configPath: fixture.configPath,
    })
    const releaseJsonPath = join(fixture.directory, "release.json")
    writeFileSync(releaseJsonPath, JSON.stringify({
      tag_name: "v1.2.3",
      draft: false,
      prerelease: false,
      assets: [
        ...releaseManifest.assets.map((asset) => ({ name: asset.name, digest: `sha256:${asset.sha256}` })),
        { name: "other_9.9.9_x64-setup.exe.sig", digest: "sha256:stale" },
      ],
    }))
    expect(() => verifyPublishedAssets({
      releaseManifestPath: join(output, "release-manifest.json"),
      releaseJsonPath,
      expectedTag: "v1.2.3",
    })).toThrow("unexpected desktop asset candidates")
  })

  it("covers every CLI dispatch and fail-closed entrypoint handling", async () => {
    expect(parseDesktopReleaseArgs(["aggregate", "--root", "stages"])).toEqual({ command: "aggregate", root: "stages" })
    expect(() => parseDesktopReleaseArgs(["aggregate", "root"])).toThrow("Invalid argument")

    const directory = mkdtempSync(join(tmpdir(), "alook-release-cli-"))
    temporaryDirectories.push(directory)
    const source = join(directory, "source")
    mkdirSync(source)

    await expect(runDesktopReleaseCli([
      "collect", "--target", "macos-aarch64", "--version", "bad", "--source", source, "--stage", join(directory, "stage"),
    ])).rejects.toThrow("numeric semver")
    await expect(runDesktopReleaseCli([
      "validate", "--stage", join(directory, "missing"), "--target", "macos-aarch64", "--version", version,
    ])).rejects.toThrow()
    await expect(runDesktopReleaseCli([
      "aggregate", "--root", directory, "--output", join(directory, "output"), "--version", version,
      "--repository", "invalid", "--pub-date", "invalid", "--config", join(directory, "config.json"),
    ])).rejects.toThrow("Invalid GitHub repository")
    await expect(runDesktopReleaseCli([
      "verify-published", "--manifest", join(directory, "missing-manifest.json"), "--release", join(directory, "missing-release.json"),
      "--latest", join(directory, "latest.json"), "--tag", "v1.2.3",
    ])).rejects.toThrow()
    await expect(runDesktopReleaseCli([
      "assert-publishable", "--release", join(directory, "missing-release.json"), "--tag", "invalid",
    ])).rejects.toThrow("numeric semver")
    await expect(runDesktopReleaseCli(["unknown"])).rejects.toThrow("Expected collect")

    const entryPath = join(directory, "desktop-release-artifacts.mjs")
    const stderr: string[] = []
    const runtime = {
      stderr: { write: (value: string) => stderr.push(value) },
      exitCode: 0,
    }
    await expect(runDesktopReleaseIfMain(pathToFileURL(entryPath).href, join(directory, "other.mjs"), [], runtime)).resolves.toBe(false)
    await expect(runDesktopReleaseIfMain(pathToFileURL(entryPath).href, entryPath, ["unknown"], runtime)).resolves.toBe(true)
    expect(stderr.join("")).toContain("Expected collect")
    expect(runtime.exitCode).toBe(1)
  })
})
