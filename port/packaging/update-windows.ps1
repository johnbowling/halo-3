# Auto-updater called by Halo3.exe before launch.
# Exit 0 to continue launching, or 10 to relaunch after a successful update.
# With -Report (the launcher's "Check for update") a failure is told apart: 11 when the release list
# could not be read, 12 when a newer release exists but could not be installed, 13 when this copy is not
# a numbered release (a test build), which is never updated, 14 when the person cancelled the download.
# -Report also prints what is happening, one line at a time, for the launcher to show:
#   LATEST <version>           a newer release was found and is about to be downloaded
#   PROGRESS <0..100> <text>   how far along it is
#   INSTALLING                 files are being replaced; from here on a cancel is ignored
# -CancelEvent names a Windows event the launcher sets when the person cancels.
# -CheckOnly (with -Report) only looks: when a newer release that this copy could install exists it prints
# LATEST and "NOTES <the release notes as plain text, UTF-8, in base64>", and exits with 20.
param(
    [Parameter(Mandatory = $true)]
    [string]$InstallDir,

    [string]$CurrentVersion = "unknown",
    [string]$Repo = "madebyjordan/halo-3-reloaded",
    [switch]$Force,
    [switch]$Report,
    [switch]$CheckOnly,
    [string]$CancelEvent
)

if ($env:RECOMPLAUNCHER -eq '1') { exit 0 }

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$CheckFailed = if ($Report) { 11 } else { 0 }
$InstallFailed = if ($Report) { 12 } else { 0 }

function Send-Report([string]$Line) {
    if ($Report) {
        [Console]::Out.WriteLine($Line)
        [Console]::Out.Flush()
    }
}

$Cancel = $null
if ($CancelEvent) {
    try { $Cancel = [Threading.EventWaitHandle]::OpenExisting($CancelEvent) } catch { }
}
function Stop-IfCancelled {
    if ($null -ne $Cancel -and $Cancel.WaitOne(0)) { throw [OperationCanceledException]::new() }
}

function Get-OrderedVersion([string]$Text) {
    $Match = [regex]::Match($Text, '^v?([0-9]+\.[0-9]+\.[0-9]+)(?:-([0-9]+)-g[0-9a-fA-F]+)?(?:-dirty)?\z')
    if ($Match.Success) {
        $Distance = if ($Match.Groups[2].Success) { $Match.Groups[2].Value } else { '0' }
        $Version = $null
        if ([version]::TryParse("$($Match.Groups[1].Value).$Distance", [ref]$Version)) {
            return $Version
        }
    }
}

$LocalVersion = Get-OrderedVersion $CurrentVersion
if ($null -eq $LocalVersion) { exit $(if ($Report) { 13 } else { 0 }) }
if ($env:HALO3_UPDATE_REPO) { $Repo = $env:HALO3_UPDATE_REPO }
$ApiUrl = if ($env:HALO3_UPDATE_API_URL) {
    $env:HALO3_UPDATE_API_URL
} else {
    "https://api.github.com/repos/$Repo/releases/latest"
}

$ApiUri = $null
if (-not [uri]::TryCreate($ApiUrl, [UriKind]::Absolute, [ref]$ApiUri) -or
    ($ApiUri.Scheme -ne 'https' -and $ApiUri.Scheme -ne 'http')) {
    exit $CheckFailed
}

$Token = $null
if ($ApiUri.Scheme -eq 'https' -and $ApiUri.Host -eq 'api.github.com' -and $ApiUri.IsDefaultPort) {
    $Token = if ($env:HALO3_UPDATE_TOKEN) { $env:HALO3_UPDATE_TOKEN } elseif ($env:HALO3_GITHUB_TOKEN) { $env:HALO3_GITHUB_TOKEN } else { $env:GITHUB_TOKEN }
}

# GitHub's API answers one address only 60 times an hour, and an address can be shared (a household, a campus,
# a VPN). Its website keeps no such count, so when the API does not answer the release is read from there.
# HALO3_UPDATE_WEB_URL names another site with the same addresses. A release list given by
# HALO3_UPDATE_API_URL is the only source unless that is set too.
$WebUri = $null
$WebUrl = if ($env:HALO3_UPDATE_WEB_URL) {
    $env:HALO3_UPDATE_WEB_URL.TrimEnd('/')
} elseif (-not $env:HALO3_UPDATE_API_URL) {
    "https://github.com/$Repo"
}
if ($WebUrl -and (-not [uri]::TryCreate($WebUrl, [UriKind]::Absolute, [ref]$WebUri) -or
        ($WebUri.Scheme -ne 'https' -and $WebUri.Scheme -ne 'http'))) {
    $WebUri = $null
}

# One page: whether it was found, where it forwards to (unless -Follow goes there), and its text. Nothing
# when it could not be read.
# Use an explicit wall-clock wait because Windows PowerShell's web cmdlet
# timeout can be exceeded by DNS resolution.
function Get-Page([uri]$Uri, [string]$Accept, [string]$Bearer, [switch]$Follow) {
    $Handler = $null
    $Client = $null
    $Response = $null
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        Add-Type -AssemblyName System.Net.Http
        $Handler = [Net.Http.HttpClientHandler]::new()
        $Handler.AllowAutoRedirect = [bool]$Follow
        $Client = [Net.Http.HttpClient]::new($Handler)
        $Client.MaxResponseContentBufferSize = 1048576
        $Client.DefaultRequestHeaders.UserAgent.ParseAdd('halo3-pc-updater')
        $Client.DefaultRequestHeaders.Accept.ParseAdd($Accept)
        if ($Bearer) {
            $Client.DefaultRequestHeaders.Authorization = [Net.Http.Headers.AuthenticationHeaderValue]::new('Bearer', $Bearer)
        }

        $Request = $Client.GetAsync($Uri)
        if (-not $Request.Wait(3000)) { return $null }
        $Response = $Request.Result
        $Location = if ($Response.Headers.Location) { $Response.Headers.Location.OriginalString } else { "" }
        return [pscustomobject]@{
            Ok       = $Response.IsSuccessStatusCode
            Location = $Location
            Text     = $Response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        }
    } catch {
        return $null
    } finally {
        if ($Response) { $Response.Dispose() }
        if ($Client) { $Client.Dispose() }
        if ($Handler) { $Handler.Dispose() }
    }
}

# The latest release as the website gives it. "releases/latest" forwards to the release's own page, whose
# address ends in its tag, and a release's files sit at addresses made of the tag and the file's name.
function Get-WebRelease {
    $Page = Get-Page ([uri]"$WebUrl/releases/latest") 'text/html'
    if (-not $Page) { return $null }
    $Match = [regex]::Match($Page.Location, '/releases/tag/(v?[0-9]+\.[0-9]+\.[0-9]+)\z')
    if (-not $Match.Success) { return $null }
    $Tag = $Match.Groups[1].Value
    $Assets = foreach ($Name in @("Halo3-Setup.exe", "Halo3-Setup.exe.sha256",
            "Halo3-Windows-Portable.zip", "Halo3-Windows-Portable.zip.sha256")) {
        [pscustomobject]@{ name = $Name; browser_download_url = "$WebUrl/releases/download/$Tag/$Name"; size = 0 }
    }
    return [pscustomobject]@{ tag_name = $Tag; assets = @($Assets); body = ""; from_web = $true }
}

# The website's notes for a release, from its feed of releases. They are HTML there: its marks are turned
# into the line breaks and bullets the API's Markdown would have given. Empty when they could not be read.
function Get-WebNotes([string]$Tag) {
    $Page = Get-Page ([uri]"$WebUrl/releases.atom") 'application/atom+xml'
    if (-not $Page -or -not $Page.Ok) { return "" }
    foreach ($Entry in [regex]::Matches($Page.Text, '(?s)<entry>.*?</entry>')) {
        if (-not $Entry.Value.Contains("/releases/tag/$Tag`"")) { continue }
        $Content = [regex]::Match($Entry.Value, '(?s)<content[^>]*>(.*?)</content>')
        if (-not $Content.Success) { return "" }
        $Text = [Net.WebUtility]::HtmlDecode($Content.Groups[1].Value)
        $Text = $Text -replace '\s+', ' '
        $Text = $Text -replace '(?i)<br ?/?>', "`n"
        $Text = $Text -replace '(?i)<li[^>]*>', ("`n" + [char]0x2022 + ' ')
        $Text = $Text -replace '(?i)<(p|h[1-6]|pre|blockquote|tr)[^>]*>', "`n`n"
        $Text = $Text -replace '(?i)</(p|ul|ol|pre|blockquote|table)>', "`n`n"
        $Text = $Text -replace '<[^>]+>', ''
        $Text = [Net.WebUtility]::HtmlDecode($Text)
        return ($Text -replace '(?m)^[ \t]+', '')
    }
    return ""
}

$Release = $null
$Page = Get-Page $ApiUri 'application/vnd.github+json' $Token -Follow
if ($Page -and $Page.Ok) {
    try { $Release = $Page.Text | ConvertFrom-Json } catch { }
}
if ((-not $Release -or -not $Release.tag_name) -and $WebUri) {
    $Release = Get-WebRelease
    # Nothing on the website needs the token, and it is never sent there.
    if ($Release) { $Token = $null }
}
if (-not $Release) { exit $CheckFailed }
# Plain http is for a test server only: never for a release found over https.
$AllowHttp = if ($Release.from_web) { $WebUri.Scheme -eq 'http' } else { $ApiUri.Scheme -eq 'http' }

$LatestVersion = Get-OrderedVersion $Release.tag_name
if ($null -eq $LatestVersion -or $LatestVersion -le $LocalVersion) {
    if ($Force -and $LatestVersion -eq $LocalVersion) {
        Write-Host "halo3: already up to date ($CurrentVersion)"
    }
    exit 0
}

Send-Report "LATEST $($Release.tag_name)"

function Get-ReleaseAsset([string]$Name) {
    $Release.assets | Where-Object { $_.name -ceq $Name } | Select-Object -First 1
}

# Keep installer and portable installs in their original format.
$Package = $null
if (Test-Path -LiteralPath (Join-Path $InstallDir "Uninstall.exe") -PathType Leaf) {
    $Package = Get-ReleaseAsset "Halo3-Setup.exe"
}
if (-not $Package) { $Package = Get-ReleaseAsset "Halo3-Windows-Portable.zip" }
if (-not $Package) { $Package = Get-ReleaseAsset "Halo3-Windows.zip" }
if (-not $Package) { exit $InstallFailed }
$Checksum = Get-ReleaseAsset "$($Package.name).sha256"
if (-not $Checksum) { exit $InstallFailed }
$IsInstaller = $Package.name -ceq "Halo3-Setup.exe"

# Release notes are written in Markdown. The launcher shows plain text, so the marks are taken out.
function Format-Notes([string]$Text) {
    if (-not $Text) { return "" }
    $Text = $Text -replace "`r", ""
    $Text = $Text -replace '(?s)<!--.*?-->', ''
    $Text = $Text -replace '<[^>\n]+>', ''
    $Text = $Text -replace '!\[[^\]]*\]\([^)]*\)', ''
    $Text = $Text -replace '\[([^\]]+)\]\([^)]*\)', '$1'
    $Text = $Text -replace '(?m)^[ \t]*#{1,6}[ \t]*', ''
    $Text = $Text -replace '(?m)^[ \t]*([-*_][ \t]*){3,}$', ''
    $Text = $Text -replace '(?m)^([ \t]*)[-*+][ \t]+', ('$1' + [char]0x2022 + ' ')
    $Text = $Text -replace '(\*\*|__|`)', ''
    $Text = $Text -replace '[\uD800-\uDFFF\u2600-\u27BF\uFE0F\u200D]', ''
    $Text = $Text -replace '(?m)[ \t]+$', ''
    $Text = ($Text -replace '\n{3,}', "`n`n").Trim()
    # The launcher puts its own "What's new" heading above the notes.
    $Text = ($Text -replace "\A(What['’]?s (new|changed)|Release notes|Changelog)[ \t]*:?[ \t]*(\n|\z)", '').Trim()
    if ($Text.Length -gt 6000) { $Text = $Text.Substring(0, 6000).TrimEnd() + "`n..." }
    return $Text
}

if ($CheckOnly) {
    $Body = if ($Release.from_web) { Get-WebNotes $Release.tag_name } else { [string]$Release.body }
    $Notes = Format-Notes $Body
    if ($Notes) { Send-Report ("NOTES " + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Notes))) }
    exit 20
}

function Save-ReleaseAsset($Asset, [string]$Destination, [int]$Timeout, [switch]$Progress) {
    $Headers = @{ "User-Agent" = "halo3-pc-updater"; "Accept" = "application/octet-stream" }
    $Url = $Asset.browser_download_url
    if ($Token) {
        $Url = $Asset.url
        $Headers["Authorization"] = "Bearer $Token"
    }
    $Uri = $null
    if (-not [uri]::TryCreate($Url, [UriKind]::Absolute, [ref]$Uri) -or
        ($Uri.Scheme -ne 'https' -and ($Uri.Scheme -ne 'http' -or -not $AllowHttp)) -or
        ($Token -and ($Uri.Host -ne 'api.github.com' -or -not $Uri.IsDefaultPort))) {
        throw "Invalid release asset URL"
    }
    if (-not ($Progress -and $Report)) {
        Invoke-WebRequest -UseBasicParsing -Uri $Uri -Headers $Headers -OutFile $Destination -TimeoutSec $Timeout
        return
    }

    # The same request, read a piece at a time so the launcher can show how far it is and stop it.
    $Request = [Net.HttpWebRequest][Net.WebRequest]::Create($Uri)
    $Request.UserAgent = $Headers["User-Agent"]
    $Request.Accept = $Headers["Accept"]
    if ($Headers.ContainsKey("Authorization")) { $Request.Headers["Authorization"] = $Headers["Authorization"] }
    $Request.Timeout = $Timeout * 1000
    $Request.ReadWriteTimeout = 60000
    $Reply = $null
    $In = $null
    $Out = $null
    try {
        $Reply = $Request.GetResponse()
        $Total = [long]$Reply.ContentLength
        if ($Total -le 0) { $Total = [long]$Asset.size }
        $In = $Reply.GetResponseStream()
        $Out = [IO.File]::Create($Destination)
        $Buffer = New-Object byte[] 262144
        $Done = [long]0
        $Clock = [Diagnostics.Stopwatch]::StartNew()
        Send-Report "PROGRESS 0 Downloading"
        while (($Read = $In.Read($Buffer, 0, $Buffer.Length)) -gt 0) {
            $Out.Write($Buffer, 0, $Read)
            $Done += $Read
            if ($Clock.ElapsedMilliseconds -ge 200) {
                $Clock.Restart()
                Stop-IfCancelled
                $Percent = if ($Total -gt 0) { [int][Math]::Min(88, [Math]::Floor(88 * $Done / $Total)) } else { 0 }
                $Amount = if ($Total -gt 0) {
                    "{0} of {1} MB" -f [Math]::Floor($Done / 1MB), [Math]::Ceiling($Total / 1MB)
                } else {
                    "{0} MB" -f [Math]::Floor($Done / 1MB)
                }
                Send-Report "PROGRESS $Percent Downloading ($Amount)"
            }
        }
    } finally {
        if ($Out) { $Out.Dispose() }
        if ($In) { $In.Dispose() }
        if ($Reply) { $Reply.Dispose() }
    }
}

$Lock = $null
$TempDir = $null
$Backups = [ordered]@{}
$Targets = [Collections.Generic.List[string]]::new()
$RestoreFailed = $false
$Cancelled = $false
$VersionPath = Join-Path $InstallDir "VERSION"

try {
    # The install directory also keeps staged moves on the same volume.
    $LockPath = Join-Path $InstallDir ".halo3-update.lock"
    try {
        $Lock = [IO.FileStream]::new($LockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite,
            [IO.FileShare]::None, 1, [IO.FileOptions]::DeleteOnClose)
    } catch {
        exit $InstallFailed
    }

    $InstalledVersion = Get-OrderedVersion (Get-Content -LiteralPath $VersionPath -Raw).Trim()
    if ($null -eq $InstalledVersion -or $LatestVersion -le $InstalledVersion) { exit 0 }

    $TempDir = Join-Path $InstallDir (".halo3-update-" + [guid]::NewGuid().ToString("N"))
    [IO.Directory]::CreateDirectory($TempDir) | Out-Null
    $ShaPath = Join-Path $TempDir $Checksum.name
    Save-ReleaseAsset $Checksum $ShaPath 5
    if ((Get-Item -LiteralPath $ShaPath).Length -gt 4096) { exit $InstallFailed }
    $Digest = [regex]::Match((Get-Content -LiteralPath $ShaPath -Raw).Trim(), '\A([0-9a-fA-F]{64})(?:[ \t]+[^\r\n]*)?\z')
    if (-not $Digest.Success) { exit $InstallFailed }

    $PackagePath = Join-Path $TempDir $Package.name
    Save-ReleaseAsset $Package $PackagePath 120 -Progress
    Stop-IfCancelled
    Send-Report "PROGRESS 90 Checking the download"
    $Actual = (Get-FileHash -LiteralPath $PackagePath -Algorithm SHA256).Hash
    if ($Actual -ne $Digest.Groups[1].Value) { exit $InstallFailed }

    $Stage = Join-Path $TempDir "stage"
    $BackupDir = Join-Path $TempDir "backup"
    [IO.Directory]::CreateDirectory($Stage) | Out-Null
    [IO.Directory]::CreateDirectory($BackupDir) | Out-Null
    if ($IsInstaller) {
        $Names = @("Halo3.exe", "bin", "SHADER_ABI", "BUILD_MANIFEST.txt", "recomplauncher.json", "Uninstall.exe", "VERSION")
        $BinDir = Join-Path $InstallDir "bin"
        if (Test-Path -LiteralPath $BinDir -PathType Container) {
            Copy-Item -LiteralPath $BinDir -Destination $Stage -Recurse -Force
        }
    } else {
        $ExtractDir = Join-Path $TempDir "extracted"
        Send-Report "PROGRESS 92 Unpacking"
        Expand-Archive -LiteralPath $PackagePath -DestinationPath $ExtractDir
        $SourceRoot = $ExtractDir
        foreach ($Folder in @("Halo3-Windows-Portable", "Halo3-Windows")) {
            $WrappedRoot = Join-Path $ExtractDir $Folder
            if (Test-Path -LiteralPath $WrappedRoot -PathType Container) {
                $SourceRoot = $WrappedRoot
                break
            }
        }
        if (-not (Test-Path -LiteralPath (Join-Path $SourceRoot "Halo3.exe") -PathType Leaf) -or
            -not (Test-Path -LiteralPath (Join-Path $SourceRoot "bin/halo3.exe") -PathType Leaf)) {
            exit $InstallFailed
        }
        $PackageVersion = Get-OrderedVersion (Get-Content -LiteralPath (Join-Path $SourceRoot "VERSION") -Raw).Trim()
        if ($null -eq $PackageVersion -or $PackageVersion -lt $LatestVersion) { exit $InstallFailed }

        $Entries = Get-ChildItem -LiteralPath $SourceRoot | Sort-Object { $_.Name -eq "VERSION" }
        $Names = @($Entries.Name)
        foreach ($Entry in $Entries) {
            $Existing = Join-Path $InstallDir $Entry.Name
            if ($Entry.PSIsContainer -and (Test-Path -LiteralPath $Existing -PathType Container)) {
                Copy-Item -LiteralPath $Existing -Destination $Stage -Recurse -Force
            }
            Copy-Item -LiteralPath $Entry.FullName -Destination $Stage -Recurse -Force
        }
    }

    # The last moment the update can be cancelled: after this, files are replaced.
    Stop-IfCancelled
    Send-Report "INSTALLING"
    Send-Report "PROGRESS 96 Installing"

    # Rename the running launcher and back up the other package paths before
    # publishing anything. Keep the old launcher until Windows releases it.
    $OldLauncher = Join-Path $InstallDir "Halo3.exe.old"
    if (Test-Path -LiteralPath $OldLauncher -PathType Leaf) { Remove-Item -LiteralPath $OldLauncher -Force }
    foreach ($Name in $Names) {
        $Path = Join-Path $InstallDir $Name
        if (Test-Path -LiteralPath $Path) {
            $Backup = if ($Name -eq "Halo3.exe") { $OldLauncher } else { Join-Path $BackupDir $Name }
            Move-Item -LiteralPath $Path -Destination $Backup
            $Backups[$Path] = $Backup
        }
        $Targets.Add($Path)
    }

    foreach ($Entry in (Get-ChildItem -LiteralPath $Stage | Sort-Object { $_.Name -eq "VERSION" })) {
        Move-Item -LiteralPath $Entry.FullName -Destination $InstallDir
    }
    if ($IsInstaller) {
        # NSIS requires /D to be the last argument and its path to be unquoted.
        $Setup = Start-Process -FilePath $PackagePath -ArgumentList "/S /D=$InstallDir" -Wait -PassThru
        $InstalledVersion = Get-OrderedVersion (Get-Content -LiteralPath $VersionPath -Raw).Trim()
        if ($Setup.ExitCode -ne 0 -or $null -eq $InstalledVersion -or $InstalledVersion -lt $LatestVersion -or
            -not (Test-Path -LiteralPath (Join-Path $InstallDir "Halo3.exe") -PathType Leaf) -or
            -not (Test-Path -LiteralPath (Join-Path $InstallDir "bin/halo3.exe") -PathType Leaf)) {
            throw "Installer did not complete the update"
        }
    }
    Write-Host "==> Updated to $($Release.tag_name)!"
    exit 10
} catch {
    $Cancelled = $_.Exception -is [OperationCanceledException]
    foreach ($Path in $Targets) {
        try {
            if (Test-Path -LiteralPath $Path) { Remove-Item -LiteralPath $Path -Recurse -Force }
            if ($Backups.Contains($Path)) { Move-Item -LiteralPath $Backups[$Path] -Destination $Path }
        } catch {
            $RestoreFailed = $true
        }
    }
    if ($RestoreFailed) {
        Write-Warning "halo3: could not restore all update files. Backups remain in '$TempDir'."
    } elseif ($Cancelled) {
        Write-Host "halo3: update cancelled"
    } elseif ($Force) {
        Write-Host "halo3: update failed ($($_.Exception.Message))"
    }
    exit $(if ($Cancelled -and $Report -and -not $RestoreFailed) { 14 } else { $InstallFailed })
} finally {
    if ($TempDir -and -not $RestoreFailed) {
        Remove-Item -LiteralPath $TempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    if ($Lock) { $Lock.Dispose() }
    if ($Cancel) { $Cancel.Dispose() }
}
