[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string]$StageDirectory,

    [Parameter(Mandatory)]
    [string]$ExpectedVersion,

    [Parameter(Mandatory)]
    [string]$TauriConfigPath,

    [Parameter()]
    [string]$ExpectedCommonName = "MEMODB PTE. LTD.",

    [Parameter()]
    [string]$ExpectedOrganization = "MEMODB PTE. LTD.",

    [Parameter()]
    [string]$SignToolPath = $env:ALOOK_WINDOWS_SIGNTOOL_PATH
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

. (Join-Path $PSScriptRoot "windows-signing-helpers.ps1")

$repositoryRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\..\.."))
$stage = (Resolve-Path -LiteralPath $StageDirectory).Path

& node (Join-Path $repositoryRoot "scripts\ci\release\desktop-release-artifacts.mjs") validate `
    --target "windows-x86_64" --version $ExpectedVersion --stage $stage
if ($global:LASTEXITCODE -ne 0) { throw "Windows staged artifact manifest validation failed" }

$msi = Join-Path $stage "files\Alook_${ExpectedVersion}_x64_en-US.msi"
$nsis = Join-Path $stage "files\Alook_${ExpectedVersion}_x64-setup.exe"

foreach ($installer in @($msi, $nsis)) {
    $signaturePath = "$installer.sig"
    & node (Join-Path $repositoryRoot "scripts\ci\release\verify-minisign.mjs") `
        --file $installer --signature $signaturePath --config $TauriConfigPath `
        --version $ExpectedVersion --trusted-file ([IO.Path]::GetFileName($installer))
    if ($global:LASTEXITCODE -ne 0) { throw "Minisign verification failed for $installer" }
}

$resolvedSignTool = Resolve-WindowsSignTool -SignToolPath $SignToolPath

function Assert-Authenticode {
    param(
        [Parameter(Mandatory)]
        [string]$Path,

        [Parameter(Mandatory)]
        [string]$Label
    )

    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "$Label does not exist: $Path"
    }

    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    $global:LASTEXITCODE = 0
    $rawOutput = & $resolvedSignTool verify /pa /all /v $Path 2>&1
    $exitCode = $global:LASTEXITCODE
    $output = ($rawOutput | Out-String).Trim()

    Assert-AuthenticodeVerificationResult `
        -Signature $signature `
        -SignToolOutput $output `
        -SignToolExitCode $exitCode `
        -Label $Label `
        -ExpectedCommonName $ExpectedCommonName `
        -ExpectedOrganization $ExpectedOrganization
}

function Assert-EmbeddedMainExecutable {
    param(
        [Parameter(Mandatory)]
        [string]$Installer,

        [Parameter(Mandatory)]
        [ValidateSet("msi", "nsis")]
        [string]$Label
    )

    $tempBase = if (-not [string]::IsNullOrWhiteSpace($env:RUNNER_TEMP)) {
        $env:RUNNER_TEMP
    } else {
        [IO.Path]::GetTempPath()
    }
    $extractRoot = Join-Path $tempBase "alook-verify-$Label-$([Guid]::NewGuid().ToString('N'))"
    New-Item -Path $extractRoot -ItemType Directory | Out-Null
    try {
        $absInstaller = (Resolve-Path -LiteralPath $Installer).Path
        $absExtract = (Resolve-Path -LiteralPath $extractRoot).Path

        if ($Label -eq "msi") {
            # Tauri WiX MSI embeds app.cab with File Id="Path"; msiexec /a unpacks real filenames cleanly without system changes.
            $msiProcess = Start-Process -FilePath "msiexec.exe" `
                -ArgumentList "/a `"$absInstaller`" /qn TARGETDIR=`"$absExtract`"" `
                -Wait -PassThru -NoNewWindow
            if ($msiProcess.ExitCode -ne 0) {
                throw "msiexec administrative extraction failed for $Label (exit $($msiProcess.ExitCode))"
            }
        } else {
            $global:LASTEXITCODE = 0
            & 7z.exe x -y "-o$absExtract" $absInstaller | Out-Null
            if ($global:LASTEXITCODE -ne 0) {
                throw "7-Zip could not extract $Label (exit $global:LASTEXITCODE)"
            }
        }

        $executables = @(Get-ChildItem -LiteralPath $absExtract -Recurse -File -Filter "alook-desktop.exe")
        if ($executables.Count -ne 1) {
            throw "$Label must contain exactly one embedded alook-desktop.exe (found $($executables.Count))"
        }
        Assert-Authenticode -Path $executables[0].FullName -Label "$Label embedded alook-desktop.exe"

        $shims = @(Get-ChildItem -LiteralPath $absExtract -Recurse -File -Filter "alook-cli-shim.exe")
        if ($shims.Count -ne 1) {
            throw "$Label must contain exactly one embedded alook-cli-shim.exe (found $($shims.Count))"
        }
        Assert-Authenticode -Path $shims[0].FullName -Label "$Label embedded alook-cli-shim.exe"

        $global:LASTEXITCODE = 0
        & node (Join-Path $repositoryRoot "scripts\ci\release\verify-windows-pe-imports.mjs") `
            $executables[0].FullName $shims[0].FullName
        if ($global:LASTEXITCODE -ne 0) {
            throw "Windows PE import verification failed for $Label embedded binaries"
        }
    } finally {
        Remove-Item -LiteralPath $extractRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}

foreach ($installer in @($msi, $nsis)) {
    Assert-Authenticode -Path $installer -Label ([IO.Path]::GetFileName($installer))
}

Assert-EmbeddedMainExecutable -Installer $msi -Label "msi"
Assert-EmbeddedMainExecutable -Installer $nsis -Label "nsis"

Write-Host "Verified staged Windows installers, embedded alook-desktop.exe binaries, Authenticode/RFC 3161 signatures ($ExpectedCommonName), and exact-byte updater signatures."
