[CmdletBinding()]
param(
    [Parameter(Mandatory, Position = 0)]
    [string]$FilePath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

. (Join-Path $PSScriptRoot "windows-signing-helpers.ps1")

$requiredEnvironment = @(
    "ALOOK_WINDOWS_SIGNTOOL_PATH",
    "ALOOK_ARTIFACT_SIGNING_DLIB_PATH",
    "ALOOK_ARTIFACT_SIGNING_METADATA_PATH",
    "ALOOK_WINDOWS_SIGNING_ROOT",
    "ALOOK_WINDOWS_SIGNING_TEMP"
)
foreach ($name in $requiredEnvironment) {
    $value = [Environment]::GetEnvironmentVariable($name)
    if ([string]::IsNullOrWhiteSpace($value)) {
        throw "Required Windows signing environment variable is missing: $name"
    }
}

function Test-RegularNonSymlinkFile {
    param(
        [Parameter(Mandatory)]
        [System.IO.FileSystemInfo]$Item
    )

    if ($Item.PSIsContainer) {
        return $false
    }
    if (($Item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        return $false
    }
    if (-not [string]::IsNullOrEmpty($Item.LinkType) -and $Item.LinkType -cne "HardLink") {
        return $false
    }
    return $true
}

$signTool = (Resolve-Path -LiteralPath $env:ALOOK_WINDOWS_SIGNTOOL_PATH).Path
$dlibPath = (Resolve-Path -LiteralPath $env:ALOOK_ARTIFACT_SIGNING_DLIB_PATH).Path
$metadataPath = (Resolve-Path -LiteralPath $env:ALOOK_ARTIFACT_SIGNING_METADATA_PATH).Path
foreach ($requiredFile in @($signTool, $dlibPath, $metadataPath)) {
    $entry = Get-Item -LiteralPath $requiredFile
    if (-not (Test-RegularNonSymlinkFile -Item $entry)) {
        throw "Signing dependency must be a regular non-symlink file: $requiredFile"
    }
}

$resolved = (Resolve-Path -LiteralPath $FilePath).Path
$item = Get-Item -LiteralPath $resolved
if (-not (Test-RegularNonSymlinkFile -Item $item)) {
    throw "Tauri signCommand accepts exactly one regular non-symlink file: $resolved"
}

if (-not (Test-AllowedWindowsSigningTarget -ReleaseRoot $env:ALOOK_WINDOWS_SIGNING_ROOT -TempRoot $env:ALOOK_WINDOWS_SIGNING_TEMP -TargetPath $resolved)) {
    throw "Refusing unexpected Tauri signing path: $resolved"
}

# NSIS !uninstfinalize writes a PE uninstaller stub named <TEMP>\nstXXXX.tmp.
# Stage .tmp targets to a sibling .exe so CryptSIPRetrieveSubjectGuidForFile (signtool)
# and Get-AuthenticodeSignature recognize the PE Subject Interface Package deterministically.
$isTempUninstaller = [IO.Path]::GetExtension($resolved).Equals(".tmp", [StringComparison]::OrdinalIgnoreCase)
$stagedExe = $null
$signTarget = $resolved

try {
    if ($isTempUninstaller) {
        $stagedExe = Join-Path ([IO.Path]::GetDirectoryName($resolved)) "alook-uninst-sign-$([Guid]::NewGuid().ToString('N')).exe"
        Copy-Item -LiteralPath $resolved -Destination $stagedExe -Force
        $signTarget = $stagedExe
    }

    $maxAttempts = 3
    $backoffSeconds = @(3, 6)
    $signed = $false
    $lastOutput = ""
    $signExitCode = 1

    for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
        $global:LASTEXITCODE = 0
        $rawOutput = & $signTool sign /v /debug /fd SHA256 `
            /tr "http://timestamp.acs.microsoft.com" /td SHA256 `
            /dlib $dlibPath /dmdf $metadataPath $signTarget 2>&1
        $signExitCode = $global:LASTEXITCODE
        $lastOutput = ($rawOutput | Out-String).Trim()
        if ($signExitCode -eq 0) {
            $signed = $true
            break
        }

        if ($attempt -lt $maxAttempts -and (Test-TransientSignToolFailure -Output $lastOutput)) {
            $delay = $backoffSeconds[$attempt - 1]
            Write-Warning "Transient Azure Artifact Signing failure on attempt $attempt/$maxAttempts for $resolved; retrying in ${delay}s."
            Start-Sleep -Seconds $delay
            continue
        }

        break
    }

    if (-not $signed) {
        throw "signtool.exe sign failed for $resolved (exit $signExitCode)`n$lastOutput"
    }

    $signature = Get-AuthenticodeSignature -LiteralPath $signTarget
    if ($null -eq $signature -or $signature.Status -ne [System.Management.Automation.SignatureStatus]::Valid) {
        $status = if ($null -ne $signature) { "$($signature.Status): $($signature.StatusMessage)" } else { "null" }
        throw "Artifact Signing returned without a valid Authenticode signature: $resolved ($status)"
    }
    if ($null -eq $signature.SignerCertificate) {
        throw "Artifact Signing returned without a signer certificate: $resolved"
    }
    if ($null -eq $signature.TimeStamperCertificate) {
        throw "Artifact Signing returned without an RFC 3161 timestamp certificate: $resolved"
    }

    $global:LASTEXITCODE = 0
    $verifyRaw = & $signTool verify /pa /all /v $signTarget 2>&1
    $verifyExitCode = $global:LASTEXITCODE
    $verifyOutput = ($verifyRaw | Out-String).Trim()
    if ($verifyExitCode -ne 0) {
        throw "Post-sign signtool verify /pa failed for $resolved (exit $verifyExitCode)`n$verifyOutput"
    }

    if ($isTempUninstaller) {
        $stagedHash = (Get-FileHash -LiteralPath $stagedExe -Algorithm SHA256).Hash
        Copy-Item -LiteralPath $stagedExe -Destination $resolved -Force
        $copiedHash = (Get-FileHash -LiteralPath $resolved -Algorithm SHA256).Hash
        if ($copiedHash -cne $stagedHash) {
            throw "Signed uninstaller copy-back integrity mismatch for $resolved"
        }
    }
} finally {
    if ($null -ne $stagedExe) {
        Remove-Item -LiteralPath $stagedExe -Force -ErrorAction SilentlyContinue
    }
}
