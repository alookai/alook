[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string]$DestinationRoot,

    [Parameter()]
    [string]$RepositoryRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\..\..")),

    [Parameter()]
    [string]$SigningRoot = "",

    [Parameter()]
    [string]$PackageSource = "https://api.nuget.org/v3-flatcontainer/microsoft.artifactsigning.client/1.0.151/microsoft.artifactsigning.client.1.0.151.nupkg",

    [Parameter()]
    [string]$ExpectedSha512Base64 = "BvPApD/Bxbzj2uf8qBYJ0wPoZYvAySHfrsIMZ2JkMQXy7NdTbQ81Gs71A0n/tOYOIWk3xpKY3YVZ1VtH0jcZhQ==",

    [Parameter()]
    [string]$Endpoint = "https://eus.codesigning.azure.net/",

    [Parameter()]
    [string]$AccountName = "alook-signing",

    [Parameter()]
    [string]$CertificateProfileName = "alook-public-trust",

    [Parameter()]
    [string]$SignToolPath = "",

    [Parameter()]
    [string]$GitHubEnvPath = $env:GITHUB_ENV
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $false

. (Join-Path $PSScriptRoot "windows-signing-helpers.ps1")

if ($PackageSource -notmatch '^https://api\.nuget\.org/v3-flatcontainer/microsoft\.artifactsigning\.client/[0-9]+\.[0-9]+\.[0-9]+/microsoft\.artifactsigning\.client\.[0-9]+\.[0-9]+\.[0-9]+\.nupkg$') {
    throw "Unapproved Artifact Signing NuGet package source: $PackageSource"
}

[Uri]$endpointUri = $null
if (-not [Uri]::TryCreate($Endpoint, [UriKind]::Absolute, [ref]$endpointUri) -or
    $endpointUri.Scheme -ne [Uri]::UriSchemeHttps -or
    $endpointUri.DnsSafeHost -notmatch '^[a-z0-9-]+\.codesigning\.azure\.net$' -or
    -not $endpointUri.IsDefaultPort -or
    $endpointUri.AbsolutePath -ne '/' -or
    $endpointUri.UserInfo -ne '' -or
    $endpointUri.Query -ne '' -or
    $endpointUri.Fragment -ne '') {
    throw "Artifact Signing endpoint must be an HTTPS regional codesigning.azure.net root URL: $Endpoint"
}

if ([string]::IsNullOrWhiteSpace($AccountName) -or [string]::IsNullOrWhiteSpace($CertificateProfileName)) {
    throw "Artifact Signing account name and certificate profile name are required."
}

$destination = [IO.Path]::GetFullPath($DestinationRoot)
if ($destination.Contains("'") -or $destination.Contains(" ")) {
    throw "Signing destination root must not contain spaces or single quotes: $destination"
}
if (Test-Path -LiteralPath $destination) {
    throw "Signing destination root must be fresh: $destination"
}

$resolvedRepoRoot = [IO.Path]::GetFullPath($RepositoryRoot)
$signScriptPath = Join-Path $resolvedRepoRoot "scripts\ci\release\sign-desktop-windows.ps1"
if (-not (Test-Path -LiteralPath $signScriptPath -PathType Leaf)) {
    throw "Windows signing wrapper script not found: $signScriptPath"
}
$signScriptPath = (Resolve-Path -LiteralPath $signScriptPath).Path
if ($signScriptPath.Contains("'")) {
    throw "Signing wrapper script path must not contain single quotes: $signScriptPath"
}

$resolvedSignTool = Resolve-WindowsSignTool -SignToolPath $SignToolPath

$resolvedSigningRoot = if ([string]::IsNullOrWhiteSpace($SigningRoot)) {
    [IO.Path]::GetFullPath((Join-Path $resolvedRepoRoot "src\desktop\src-tauri\target\x86_64-pc-windows-msvc\release"))
} else {
    [IO.Path]::GetFullPath($SigningRoot)
}

$packageDir = Join-Path $destination "packages"
$clientExtractDir = Join-Path $destination "Microsoft.ArtifactSigning.Client.1.0.151"
$signingTempDir = Join-Path $destination "tauri-sign-temp"
New-Item -Path $packageDir -ItemType Directory | Out-Null
New-Item -Path $clientExtractDir -ItemType Directory | Out-Null
New-Item -Path $signingTempDir -ItemType Directory | Out-Null

$archive = Join-Path $packageDir "Microsoft.ArtifactSigning.Client.1.0.151.nupkg"
$global:LASTEXITCODE = 0
& curl.exe --fail --location --silent --show-error `
    --proto '=https' --tlsv1.2 `
    --connect-timeout 15 --max-time 300 `
    --retry 3 --retry-delay 2 --retry-all-errors `
    --output $archive $PackageSource
if ($global:LASTEXITCODE -ne 0) {
    throw "Official NuGet download failed for Microsoft.ArtifactSigning.Client 1.0.151"
}

$actualHex = (Get-FileHash -LiteralPath $archive -Algorithm SHA512).Hash
$actualSha512Base64 = Convert-HexHashToBase64 -HexHash $actualHex
if ($actualSha512Base64 -cne $ExpectedSha512Base64) {
    throw "SHA-512 mismatch for Microsoft.ArtifactSigning.Client 1.0.151: expected $ExpectedSha512Base64, got $actualSha512Base64"
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::ExtractToDirectory($archive, $clientExtractDir)

$dlibPath = Join-Path $clientExtractDir "bin\x64\Azure.CodeSigning.Dlib.dll"
if (-not (Test-Path -LiteralPath $dlibPath -PathType Leaf)) {
    throw "Extracted Microsoft.ArtifactSigning.Client package is missing bin\x64\Azure.CodeSigning.Dlib.dll"
}
$dlibPath = (Resolve-Path -LiteralPath $dlibPath).Path

$utf8NoBom = [Text.UTF8Encoding]::new($false)

$metadataPath = Join-Path $destination "metadata.json"
$metadata = [ordered]@{
    Endpoint = $Endpoint
    CodeSigningAccountName = $AccountName
    CertificateProfileName = $CertificateProfileName
    ExcludeCredentials = @(
        "EnvironmentCredential",
        "WorkloadIdentityCredential",
        "ManagedIdentityCredential",
        "SharedTokenCacheCredential",
        "VisualStudioCredential",
        "VisualStudioCodeCredential",
        "AzurePowerShellCredential",
        "AzureDeveloperCliCredential",
        "InteractiveBrowserCredential"
    )
}
[IO.File]::WriteAllText($metadataPath, ($metadata | ConvertTo-Json -Depth 4) + "`n", $utf8NoBom)

$signScriptArgPath = $signScriptPath.Replace('\', '/')
$shimSourceArgPath = (Join-Path $resolvedSigningRoot "alook-cli-shim.exe").Replace('\', '/')
$tauriConfigPath = Join-Path $destination "tauri.windows.signing.conf.json"
$tauriConfig = [ordered]@{
    bundle = [ordered]@{
        resources = [ordered]@{
            $shimSourceArgPath = "alook-cli-shim.exe"
        }
        windows = [ordered]@{
            signCommand = [ordered]@{
                cmd = "pwsh.exe"
                args = @(
                    "-NoLogo",
                    "-NoProfile",
                    "-NonInteractive",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File",
                    $signScriptArgPath,
                    "%1"
                )
            }
        }
    }
}
[IO.File]::WriteAllText($tauriConfigPath, ($tauriConfig | ConvertTo-Json -Depth 6) + "`n", $utf8NoBom)

if ([string]::IsNullOrWhiteSpace($GitHubEnvPath)) {
    throw "GITHUB_ENV is required so Tauri signing child processes inherit the verified paths."
}

$tauriConfigArgPath = $tauriConfigPath.Replace('\', '/')
$envLines = @(
    "ALOOK_WINDOWS_SIGNING_WORK_DIR=$destination",
    "ALOOK_WINDOWS_SIGNING_ROOT=$resolvedSigningRoot",
    "ALOOK_WINDOWS_SIGNING_TEMP=$signingTempDir",
    "ALOOK_WINDOWS_SIGNTOOL_PATH=$resolvedSignTool",
    "ALOOK_ARTIFACT_SIGNING_DLIB_PATH=$dlibPath",
    "ALOOK_ARTIFACT_SIGNING_METADATA_PATH=$metadataPath",
    "ALOOK_WINDOWS_SIGNING_TAURI_CONFIG=$tauriConfigArgPath"
)
foreach ($line in $envLines) {
    $line | Out-File -LiteralPath $GitHubEnvPath -Append -Encoding utf8
}

Write-Host "Prepared SHA-512 verified Microsoft.ArtifactSigning.Client 1.0.151, x64 signtool.exe, metadata.json, and runtime Tauri signing config."
