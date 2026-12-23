Set-StrictMode -Version Latest

function Resolve-WindowsSignTool {
    [CmdletBinding()]
    param(
        [Parameter()]
        [string]$SignToolPath = "",

        [Parameter()]
        [version]$MinimumVersion = [version]"10.0.22621.0"
    )

    if (-not [string]::IsNullOrWhiteSpace($SignToolPath)) {
        if (-not (Test-Path -LiteralPath $SignToolPath -PathType Leaf)) {
            throw "Configured signtool.exe does not exist: $SignToolPath"
        }
        $resolved = (Resolve-Path -LiteralPath $SignToolPath).Path
        $fileVersion = (Get-Item -LiteralPath $resolved).VersionInfo.FileVersionRaw
        if ($null -eq $fileVersion -or $fileVersion -lt $MinimumVersion) {
            throw "Configured signtool.exe version ($fileVersion) is below required minimum $MinimumVersion`: $resolved"
        }
        return $resolved
    }

    $kitsRoots = New-Object System.Collections.Generic.List[string]
    try {
        $regProps = Get-ItemProperty -LiteralPath "HKLM:\SOFTWARE\Microsoft\Windows Kits\Installed Roots" -Name "KitsRoot10" -ErrorAction Stop
        if (-not [string]::IsNullOrWhiteSpace($regProps.KitsRoot10)) {
            $kitsRoots.Add($regProps.KitsRoot10)
        }
    } catch {
    }

    $programFilesX86 = [Environment]::GetEnvironmentVariable("ProgramFiles(x86)")
    if (-not [string]::IsNullOrWhiteSpace($programFilesX86)) {
        $fallbackRoot = Join-Path $programFilesX86 "Windows Kits\10"
        if (-not $kitsRoots.Contains($fallbackRoot)) {
            $kitsRoots.Add($fallbackRoot)
        }
    }

    $candidates = @()
    foreach ($root in $kitsRoots) {
        $binRoot = Join-Path $root "bin"
        if (-not (Test-Path -LiteralPath $binRoot -PathType Container)) { continue }
        foreach ($dir in Get-ChildItem -LiteralPath $binRoot -Directory) {
            [version]$sdkVersion = $null
            if (-not [version]::TryParse($dir.Name, [ref]$sdkVersion)) { continue }
            $exe = Join-Path $dir.FullName "x64\signtool.exe"
            if (Test-Path -LiteralPath $exe -PathType Leaf) {
                $candidates += [PSCustomObject]@{
                    SdkVersion = $sdkVersion
                    Path = (Resolve-Path -LiteralPath $exe).Path
                }
            }
        }
    }

    $ordered = @($candidates | Sort-Object -Property SdkVersion -Descending)
    foreach ($candidate in $ordered) {
        $fileVersion = (Get-Item -LiteralPath $candidate.Path).VersionInfo.FileVersionRaw
        if ($candidate.SdkVersion -ge $MinimumVersion -and $null -ne $fileVersion -and $fileVersion -ge $MinimumVersion) {
            return $candidate.Path
        }
    }

    throw "No x64 Windows Kits signtool.exe >= $MinimumVersion was found."
}

function Convert-HexHashToBase64 {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [string]$HexHash
    )

    if ($HexHash -notmatch '^[0-9a-fA-F]+$' -or ($HexHash.Length % 2) -ne 0) {
        throw "Invalid hexadecimal hash string."
    }
    $bytes = [Convert]::FromHexString($HexHash)
    return [Convert]::ToBase64String($bytes)
}

function Assert-ExpectedSignerSubject {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [string]$FormattedSubject,

        [Parameter(Mandatory)]
        [string]$Label,

        [Parameter(Mandatory)]
        [string]$CommonName,

        [Parameter(Mandatory)]
        [string]$Organization
    )

    $rdns = @{}
    foreach ($rawLine in ($FormattedSubject -split "`r?`n")) {
        $line = $rawLine.Trim()
        if ([string]::IsNullOrEmpty($line)) { continue }
        $separator = $line.IndexOf('=')
        if ($separator -lt 1) {
            throw "$Label signer subject contains a malformed RDN entry: $line"
        }
        $key = $line.Substring(0, $separator).Trim().ToUpperInvariant()
        $value = $line.Substring($separator + 1).Trim()
        if ($value.Length -ge 2 -and $value.StartsWith('"') -and $value.EndsWith('"')) {
            $value = $value.Substring(1, $value.Length - 2).Replace('""', '"')
        }
        if (-not $rdns.ContainsKey($key)) {
            $rdns[$key] = New-Object System.Collections.Generic.List[string]
        }
        $rdns[$key].Add($value)
    }

    if (-not $rdns.ContainsKey("CN") -or $rdns["CN"].Count -ne 1 -or $rdns["CN"][0] -cne $CommonName) {
        $actualCn = if ($rdns.ContainsKey("CN")) { ($rdns["CN"] -join "; ") } else { "<missing>" }
        throw "$Label signer CN mismatch: expected exact single '$CommonName', got '$actualCn'"
    }
    if (-not $rdns.ContainsKey("O") -or $rdns["O"].Count -ne 1 -or $rdns["O"][0] -cne $Organization) {
        $actualOrg = if ($rdns.ContainsKey("O")) { ($rdns["O"] -join "; ") } else { "<missing>" }
        throw "$Label signer O mismatch: expected exact single '$Organization', got '$actualOrg'"
    }
}

function Assert-AuthenticodeVerificationResult {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        $Signature,

        [Parameter(Mandatory)]
        [string]$SignToolOutput,

        [Parameter(Mandatory)]
        [int]$SignToolExitCode,

        [Parameter(Mandatory)]
        [string]$Label,

        [Parameter(Mandatory)]
        [string]$ExpectedCommonName,

        [Parameter(Mandatory)]
        [string]$ExpectedOrganization
    )

    if ($null -eq $Signature) {
        throw "$Label returned no Authenticode signature object"
    }
    if ($Signature.Status -ne [System.Management.Automation.SignatureStatus]::Valid -and $Signature.Status -ne "Valid") {
        throw "$Label Authenticode status is $($Signature.Status): $($Signature.StatusMessage)"
    }
    if ($null -ne $Signature.SignatureType -and
        $Signature.SignatureType -ne [System.Management.Automation.SignatureType]::Authenticode -and
        $Signature.SignatureType -ne "Authenticode") {
        throw "$Label signature type is $($Signature.SignatureType), expected Authenticode"
    }
    if ($null -eq $Signature.SignerCertificate) {
        throw "$Label has no signer certificate"
    }
    if ($null -eq $Signature.TimeStamperCertificate) {
        throw "$Label has no RFC 3161 timestamp certificate"
    }

    $formattedSubject = $Signature.SignerCertificate.SubjectName.Format($true)
    Assert-ExpectedSignerSubject -FormattedSubject $formattedSubject -Label $Label `
        -CommonName $ExpectedCommonName -Organization $ExpectedOrganization

    $normalizedOutput = $SignToolOutput -replace '\r\n?', "`n"
    if ($SignToolExitCode -ne 0) {
        throw "signtool verify /pa rejected $Label (exit $SignToolExitCode)`n$normalizedOutput"
    }
    if ($normalizedOutput -notmatch '(?im)^\s*Hash of file \(sha256\):\s*[0-9a-f]+\s*$') {
        throw "$Label does not use a SHA-256 Authenticode file digest`n$normalizedOutput"
    }
    if ($normalizedOutput -notmatch '(?im)^\s*The signature is timestamped:') {
        throw "$Label is missing a verified timestamp`n$normalizedOutput"
    }
    if ($normalizedOutput -notmatch '(?im)^\s*Timestamp Verified by:') {
        throw "$Label is missing a verified timestamp certificate chain`n$normalizedOutput"
    }
    if ([regex]::Matches($normalizedOutput, '(?im)^\s*Signing Certificate Chain:').Count -ne 1) {
        throw "$Label must contain exactly one Authenticode signing certificate chain`n$normalizedOutput"
    }
}

function Get-RelativePathIfWithin {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [string]$BaseRoot,

        [Parameter(Mandatory)]
        [string]$CandidatePath
    )

    $normalizedRoot = [IO.Path]::GetFullPath($BaseRoot).TrimEnd('\', '/')
    $normalizedCandidate = [IO.Path]::GetFullPath($CandidatePath)
    $relative = [IO.Path]::GetRelativePath($normalizedRoot, $normalizedCandidate)
    if ([IO.Path]::IsPathRooted($relative) -or $relative -eq ".." -or $relative.StartsWith("..$([IO.Path]::DirectorySeparatorChar)") -or $relative.StartsWith("../")) {
        return $null
    }
    return $relative.Replace('/', '\')
}

function Test-AllowedWindowsSigningTarget {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [string]$ReleaseRoot,

        [Parameter(Mandatory)]
        [string]$TempRoot,

        [Parameter(Mandatory)]
        [string]$TargetPath
    )

    $relFromRelease = Get-RelativePathIfWithin -BaseRoot $ReleaseRoot -CandidatePath $TargetPath
    if ($null -ne $relFromRelease) {
        $allowedReleasePatterns = @(
            '^alook-desktop\.exe$',
            '^alook-cli-shim\.exe$',
            '^bundle\\msi\\Alook_[0-9]+\.[0-9]+\.[0-9]+_x64_en-US\.msi$',
            '^bundle\\nsis\\Alook_[0-9]+\.[0-9]+\.[0-9]+_x64-setup\.exe$',
            '^wix\\x64\\wix\\Wix[A-Za-z0-9_]+\.dll$',
            '^nsis\\x64\\Plugins\\x86-unicode\\(?:additional\\)?[A-Za-z0-9_]+\.dll$'
        )
        foreach ($pattern in $allowedReleasePatterns) {
            if ($relFromRelease -match $pattern) {
                return $true
            }
        }
        return $false
    }

    $relFromTemp = Get-RelativePathIfWithin -BaseRoot $TempRoot -CandidatePath $TargetPath
    if ($null -ne $relFromTemp -and $relFromTemp -match '^nst[0-9A-Fa-f]{1,4}\.tmp$') {
        return $true
    }

    return $false
}

function Test-RegularNonReparseFile {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [string]$Path
    )

    $entry = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if ($entry.PSIsContainer) {
        return $false
    }
    # Cargo on Windows hard-links release binaries (LinkType = "HardLink");
    # check ReparsePoint so symlinks and junctions are rejected while regular
    # files and NTFS hard links are accepted.
    return (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0)
}

function Test-TransientSignToolFailure {
    [CmdletBinding()]
    param(
        [Parameter()]
        [string]$Output = ""
    )

    if ([string]::IsNullOrWhiteSpace($Output)) {
        return $false
    }
    if ($Output -match '(?i)\b(401|403|unauthorized|forbidden|invalid_client|AADSTS)\b') {
        return $false
    }
    return $Output -match '(?i)(429|500|502|503|504|timeout|timed out|timestamp|temporar|transient|network|connection|socket|throttl|service unavailable|bad gateway|gateway timeout)'
}
