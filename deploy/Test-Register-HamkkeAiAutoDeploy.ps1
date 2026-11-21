#requires -Version 7.0
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'Run the registration checks on Windows.' }

function Assert-Equal($Actual, $Expected, [string]$Name) {
    if ($Actual -cne $Expected) { throw "Failed: $Name. Expected '$Expected', got '$Actual'." }
}

# Override the scheduled-task cmdlets in this test scope. No real task can be created.
$taskFixture = @{ registration = $null; started = $null }
function New-ScheduledTaskAction($Execute, $Argument, $WorkingDirectory) {
    [pscustomobject]@{ Execute = $Execute; Argument = $Argument; Directory = $WorkingDirectory }
}
function New-ScheduledTaskTrigger([switch]$Once, [datetime]$At, [timespan]$RepetitionInterval, [switch]$AtLogOn, $User) {
    [pscustomobject]@{ Once = $Once.IsPresent; At = $At; Interval = $RepetitionInterval; Logon = $AtLogOn.IsPresent; User = $User }
}
function New-ScheduledTaskPrincipal($UserId, $LogonType, $RunLevel) {
    [pscustomobject]@{ User = $UserId; LogonType = $LogonType; RunLevel = $RunLevel }
}
function New-ScheduledTaskSettingsSet($MultipleInstances, [switch]$StartWhenAvailable, [switch]$AllowStartIfOnBatteries,
    [switch]$DontStopIfGoingOnBatteries, $ExecutionTimeLimit) {
    [pscustomobject]@{ MultipleInstances = $MultipleInstances; StartWhenAvailable = $StartWhenAvailable.IsPresent }
}
function Register-ScheduledTask($TaskName, $Action, $Trigger, $Principal, $Settings, [switch]$Force) {
    $taskFixture.registration = [pscustomobject]@{ TaskName = $TaskName; State = 'Ready'; Action = $Action; Trigger = $Trigger;
        Principal = $Principal; Settings = $Settings; Force = $Force.IsPresent }
    return $taskFixture.registration
}
function Start-ScheduledTask($TaskName) { $taskFixture.started = $TaskName }

$testsRoot = (Get-Item -LiteralPath ([IO.Path]::GetTempPath())).FullName.TrimEnd('\', '/')
$testsName = 'hamkke-ai-register-test-' + [guid]::NewGuid().ToString('N')
$tests = Join-Path $testsRoot $testsName
try {
    $repo = Join-Path $tests 'AI repository'
    $runtime = Join-Path $tests 'local runtime'
    $verified = Join-Path $tests 'verified source'
    foreach ($directory in $repo, $runtime, $verified) { [void][IO.Directory]::CreateDirectory($directory) }
    $installer = Join-Path $verified 'Register-HamkkeAiAutoDeploy.ps1'
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot (Split-Path -Leaf $installer)) -Destination $installer
    $source = Join-Path $verified 'Watch-HamkkeAi.ps1'
    Set-Content -LiteralPath $source -Value '# verified test worker'
    $state = Join-Path $runtime 'ai-gitlab-deploy'
    $argsForInstall = @{ Repository = $repo; RuntimeDirectory = $runtime; PowerShellExecutable = (Join-Path $PSHOME 'pwsh.exe') }

    & $installer @argsForInstall -WhatIf | Out-Null
    Assert-Equal (Test-Path -LiteralPath $state) $false 'WhatIf does not copy a worker'
    Assert-Equal $taskFixture.registration $null 'WhatIf does not create a task'

    $now = Get-Date
    & $installer @argsForInstall | Out-Null
    $hash = (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash.ToLowerInvariant()
    $worker = Join-Path $state "Watch-HamkkeAi-$hash.ps1"
    Assert-Equal (Test-Path -LiteralPath $worker) $true 'verified hash-addressed runtime worker is installed'
    Assert-Equal $taskFixture.registration.TaskName 'HamkkeJaram-AI-AutoDeploy' 'only the AI update task is registered'
    Assert-Equal $taskFixture.registration.Principal.LogonType 'Interactive' 'task uses interactive credential scope'
    Assert-Equal $taskFixture.registration.Principal.RunLevel 'Limited' 'task does not elevate'
    Assert-Equal $taskFixture.registration.Settings.MultipleInstances 'IgnoreNew' 'a running rollout is not interrupted'
    Assert-Equal $taskFixture.registration.Trigger[0].Interval ([timespan]::FromMinutes(5)) 'timer polls every five minutes'
    if ($taskFixture.registration.Trigger[0].At -lt $now.AddSeconds(44) -or $taskFixture.registration.Trigger[0].At -gt (Get-Date).AddSeconds(46)) {
        throw 'Initial timer did not schedule approximately 45 seconds after registration.'
    }
    Assert-Equal $taskFixture.registration.Trigger[1].Logon $true 'task also polls at login'
    Assert-Equal $taskFixture.registration.Action.Directory $runtime 'task runs from isolated runtime'
    if (!$taskFixture.registration.Action.Argument.Contains("-File `"$worker`" -Repository `"$repo`" -RuntimeDirectory `"$runtime`" -Mode Deploy")) {
        throw 'Task did not use the pinned script with quoted paths.'
    }
    Assert-Equal $taskFixture.started $null 'task only starts immediately when requested'
    & $installer @argsForInstall -RunNow | Out-Null
    Assert-Equal $taskFixture.started 'HamkkeJaram-AI-AutoDeploy' 'RunNow starts only this task'

    # Changing the installer source does not change the previous task's executable script.
    Set-Content -LiteralPath $source -Value '# later verified test worker'
    & $installer @argsForInstall | Out-Null
    Assert-Equal ((Get-FileHash -LiteralPath $worker -Algorithm SHA256).Hash.ToLowerInvariant()) $hash 'previous pinned copy is preserved'
    if ($taskFixture.registration.Action.Argument.Contains($worker)) { throw 'New task did not pin the replacement source.' }
    Write-Output 'AI auto-deploy task registration mock checks passed.'
} finally {
    if (Test-Path -LiteralPath $tests) {
        $folder = Get-Item -LiteralPath $tests
        if ($folder.Parent.FullName -ne $testsRoot -or $folder.Name -ne $testsName -or
            ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected test cleanup path.' }
        [IO.Directory]::Delete($folder.FullName, $true)
    }
}
