#requires -Version 7.0
[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)][string]$Repository,
    [Parameter(Mandatory)][string]$RuntimeDirectory,
    [string]$PowerShellExecutable,
    [ValidateRange(1, 120)][int]$RepeatMinutes = 5,
    [ValidateRange(30, 600)][int]$InitialDelaySeconds = 45,
    [switch]$RunNow
)

$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'This installer requires Windows Task Scheduler.' }

function ExistingPath([string]$Path, [string]$PathType) {
    if (!(Test-Path -LiteralPath $Path -PathType $PathType)) { throw "Missing $PathType at $Path." }
    return (Resolve-Path -LiteralPath $Path).ProviderPath
}

$repo = ExistingPath $Repository Container
$runtime = ExistingPath $RuntimeDirectory Container
if ((Get-Item -LiteralPath $runtime).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw 'Specify the runtime directory by its physical path.'
}
$source = ExistingPath (Join-Path $PSScriptRoot 'Watch-HamkkeAi.ps1') Leaf
if (!$PowerShellExecutable) {
    $standalone = Join-Path $env:ProgramFiles 'PowerShell/7/pwsh.exe'
    $PowerShellExecutable = if (Test-Path -LiteralPath $standalone -PathType Leaf) { $standalone }
                           else { Join-Path $PSHOME 'pwsh.exe' }
}
$hostExe = ExistingPath $PowerShellExecutable Leaf
if ((Split-Path -Leaf $hostExe) -ne 'pwsh.exe') { throw 'Specify the PowerShell 7 pwsh.exe executable.' }

$installDirectory = Join-Path $runtime 'ai-gitlab-deploy'
$repoPrefix = $repo.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
if ([IO.Path]::GetFullPath($installDirectory).StartsWith($repoPrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'The installed worker must be outside the deployment checkout.'
}
if (Test-Path -LiteralPath $installDirectory) {
    $directory = Get-Item -LiteralPath $installDirectory
    if (!$directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'The deployment runtime must contain an ordinary ai-gitlab-deploy directory.'
    }
}
$hash = (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash.ToLowerInvariant()
$worker = Join-Path $installDirectory "Watch-HamkkeAi-$hash.ps1"
$name = 'HamkkeJaram-AI-AutoDeploy'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
if (!$PSCmdlet.ShouldProcess($name, "Install the pinned worker and register a $RepeatMinutes-minute task for $user")) { return }

[void][IO.Directory]::CreateDirectory($installDirectory)
if (!(Test-Path -LiteralPath $worker)) {
    $staged = Join-Path $installDirectory ('worker-' + [guid]::NewGuid().ToString('N') + '.tmp')
    try {
        [IO.File]::Copy($source, $staged)
        if ((Get-FileHash -LiteralPath $staged -Algorithm SHA256).Hash -ne $hash) {
            throw 'The worker source changed during installation.'
        }
        try { [IO.File]::Move($staged, $worker) }
        catch [IO.IOException] { if (!(Test-Path -LiteralPath $worker)) { throw } }
    } finally {
        if (Test-Path -LiteralPath $staged) { Remove-Item -LiteralPath $staged }
    }
}
$installed = Get-Item -LiteralPath $worker
if ($installed.PSIsContainer -or ($installed.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
    (Get-FileHash -LiteralPath $worker -Algorithm SHA256).Hash -ne $hash) {
    throw 'The installed worker does not match the selected source.'
}

$arguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -WindowStyle Hidden -File "{0}" -Repository "{1}" -RuntimeDirectory "{2}" -Mode Deploy' -f $worker, $repo, $runtime
$action = New-ScheduledTaskAction -Execute $hostExe -Argument $arguments -WorkingDirectory $runtime
$timer = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddSeconds($InitialDelaySeconds)) -RepetitionInterval ([TimeSpan]::FromMinutes($RepeatMinutes))
$logon = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName $name -Action $action -Trigger @($timer, $logon) -Principal $principal -Settings $settings -Force |
    Select-Object TaskName, State
if ($RunNow) { Start-ScheduledTask -TaskName $name }
