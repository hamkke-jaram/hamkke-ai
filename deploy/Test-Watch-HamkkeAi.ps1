#Requires -Version 7.0
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Watch-HamkkeAi.ps1')

function Assert-Equal($Actual, $Expected, [string]$Case) {
    if ($Actual -cne $Expected) { throw "$Case expected '$Expected', got '$Actual'." }
}

$knownGood = 'a' * 40
$candidate = 'b' * 40
$next = 'c' * 40
Assert-Equal (ConvertFrom-GitLabMain "$knownGood`trefs/heads/main`r`n") $knownGood 'exact GitLab main'
try {
    ConvertFrom-GitLabMain "$knownGood`trefs/heads/main`n$candidate`trefs/heads/other" | Out-Null
    throw 'Multiple refs were accepted.'
} catch { Assert-Equal $_.Exception.Message 'GitLab main returned an unexpected reference.' 'unexpected GitLab ref' }
Assert-Equal (Get-HamkkeRolloutPlan '' $knownGood $candidate $candidate @{knownGood=$knownGood;rejected=$candidate}).Action 'Pinned' 'known-bad commit'
Assert-Equal (Get-HamkkeRolloutPlan '' $knownGood $candidate $next @{knownGood=$knownGood;rejected=$candidate}).Action 'Recover' 'known-good recovery'

function Test-RepeatAclInitialization {
    $fixture = @{ Acl=(Microsoft.PowerShell.Security\Get-Acl -LiteralPath $PSScriptRoot); Writes=0 }
    $fixture.Acl.SetAccessRuleProtection($true,$false)
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $fixture.Acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'Read','Allow'))
    function Get-Acl([string]$LiteralPath) { $fixture.Acl }
    function Set-Acl([string]$LiteralPath,$AclObject) {
        $fixture.Writes++
        $fixture.Acl = $AclObject
    }
    $context = [pscustomobject]@{State=$PSScriptRoot}
    Initialize-HamkkeState $context
    Assert-Equal $fixture.Writes 1 'initial deployment protects the runtime directory'
    Assert-Equal $fixture.Acl.AreAccessRulesProtected $true 'runtime permissions remain protected'
    Initialize-HamkkeState $context
    Assert-Equal $fixture.Writes 1 'recurring task skips writing the already-correct ACL'
}
Test-RepeatAclInitialization

function Invoke-DeployFixture([string]$Scenario, [string]$Mode='Deploy') {
    $created = [DateTime]::UtcNow.AddMinutes(-1)
    $fixture = @{
        Events = [Collections.Generic.List[string]]::new()
        Current = $knownGood
        Main = $knownGood
        Branch = 'main'
        GitLab = if ($Scenario -eq 'unchanged') { $knownGood } else { $candidate }
        Listener = [pscustomobject]@{Id=11;Created=$created;ParentId=10;ParentCreated=$created.AddMinutes(-1)}
        Ready = $true
        Attempt = 0
        Release = $null
        Rollback = $null
        Pending = $null
    }

    # Exercise the actual checkout, switching, and rollback rules using fake Git,
    # model readiness, and process control. The fixture cannot invoke the live service.
    function New-HamkkeContext($Repository, $RuntimeDirectory) {
        [pscustomobject]@{Repo=$PSScriptRoot;State=$PSScriptRoot}
    }
    function Initialize-HamkkeState($Context) {}
    function Write-HamkkeLog($Context, $Message) {}
    function Read-HamkkeState($Context, $Name) { $fixture[$Name] }
    function Write-HamkkeState($Context, $Name, $Data) {
        $fixture[$Name] = if ($null -ne $Data) { $Data | ConvertTo-Json -Compress | ConvertFrom-Json }
        if ($null -ne $Data) { $fixture.Events.Add("save-$Name") }
    }
    function Get-HamkkeGitLabMain($Context) { $fixture.GitLab }
    function Invoke-HamkkeGit($Context, $Directory, $Arguments, $Ok, $Timeout) {
        $output = ''
        $code = 0
        switch ($Arguments[0]) {
            'rev-parse' {
                $output = switch ($Arguments[-1]) {
                    '--show-toplevel' { $Context.Repo }
                    'HEAD' { $fixture.Current }
                    'refs/heads/main' { $fixture.Main }
                    default { Join-Path $Context.State ('absent-operation-' + $Arguments[-1]) }
                }
            }
            'status' { if ($Scenario -eq 'dirty') { $output = ' M package.json' } }
            'branch' { $output = $fixture.Branch }
            'merge-base' { if ($Scenario -eq 'diverged') { $code = 1 } }
            'diff' {}
            'merge' {
                Assert-Equal $Arguments[1] '--ff-only' 'live activation'
                $fixture.Events.Add('switch')
                $fixture.Current = $Arguments[-1]
                $fixture.Main = $Arguments[-1]
            }
            'switch' {
                Assert-Equal $Arguments[2] '--detach' 'rollback switch'
                $fixture.Events.Add('restore')
                $fixture.Current = $Arguments[-1]
                $fixture.Branch = ''
            }
            default { throw "Unexpected Git operation $($Arguments[0])." }
        }
        [pscustomobject]@{Output=$output;Code=$code}
    }
    function New-HamkkeCandidate($Context, $Candidate, $Target) { $fixture.Events.Add('stage') }
    function Test-HamkkeCandidate($Context, $Candidate) {
        $fixture.Events.Add('test')
        if ($Scenario -eq 'test-failure') { throw 'Candidate test failed.' }
        if ($Scenario -eq 'stale') { $fixture.GitLab = $next }
    }
    function Remove-HamkkeCandidate($Context, $Candidate) { $fixture.Events.Add('cleanup') }
    function Get-HamkkeListener($Context) { $fixture.Listener }
    function Assert-HamkkeIdle($Context, $Listener) {
        if ($Scenario -eq 'busy') { throw 'Deployment deferred for active request.' }
    }
    function Test-HamkkeReady { $fixture.Ready }
    function Start-Sleep($Milliseconds) {}
    function Restart-HamkkeListener($Context, $Listener) {
        if ($Scenario -eq 'late-busy' -and $fixture.Attempt -eq 1) {
            $fixture.Events.Add('restart-deferred')
            throw 'Late deployment blocked by active request.'
        }
        $fixture.Events.Add('restart')
        $fixture.Listener = [pscustomobject]@{Id=$Listener.Id+1;Created=[DateTime]::UtcNow;ParentId=$Listener.ParentId;ParentCreated=$Listener.ParentCreated}
        $fixture.Ready = $Scenario -ne 'unready' -or $fixture.Current -eq $knownGood
    }
    function Wait-HamkkeReady($Context, $Previous) {
        $fixture.Events.Add('verify')
        if (!$fixture.Ready) { throw 'Readiness timeout.' }
        $fixture.Listener
    }

    $result = $null
    $failure = ''
    $firstPending = $null
    $attempts = if ($Scenario -eq 'late-busy') { 2 } else { 1 }
    for ($index = 1; $index -le $attempts; $index++) {
        $fixture.Attempt = $index
        $failure = ''
        try { $result = Invoke-HamkkeAiDeployment -Repository 'unused' -RuntimeDirectory 'unused' -Mode $Mode }
        catch { $failure = $_.Exception.Message }
        if ($index -eq 1) { $firstPending = $fixture.Pending }
    }
    return [pscustomobject]@{Events=($fixture.Events -join ',');Current=$fixture.Current;Main=$fixture.Main;
        Branch=$fixture.Branch;Release=$fixture.Release;Rollback=$fixture.Rollback;Pending=$fixture.Pending;FirstPending=$firstPending;
        Result=$result;Failure=$failure}
}

$cases = @(
    @{Scenario='unchanged'; Events=''; Phase=''}
    @{Scenario='dirty'; Events=''; Phase='validating checkout'}
    @{Scenario='diverged'; Events='stage,cleanup'; Phase='fetching exact GitLab revision'}
    @{Scenario='test-failure'; Events='stage,test,cleanup'; Phase='testing isolated candidate'}
    @{Scenario='stale'; Events='stage,test,cleanup'; Phase='rechecking stale revision and listener'}
    @{Scenario='busy'; Events='stage,test,cleanup'; Phase='rechecking stale revision and listener'}
)
foreach ($case in $cases) {
    $result = Invoke-DeployFixture $case.Scenario
    Assert-Equal $result.Current $knownGood "$($case.Scenario) keeps current revision"
    Assert-Equal $result.Events $case.Events "$($case.Scenario) events"
    $failure = if ($case.Phase) { "AI deploy stopped while $($case.Phase)." } else { '' }
    Assert-Equal $result.Failure $failure "$($case.Scenario) exit"
}

$check = Invoke-DeployFixture success Check
Assert-Equal $check.Result.GitLab $candidate 'check mode reports candidate'
Assert-Equal $check.Result.Action 'Deploy' 'check mode reports action'
Assert-Equal $check.Events '' 'check mode skips deploy actions'

$success = Invoke-DeployFixture success
Assert-Equal $success.Failure '' 'successful exit'
Assert-Equal $success.Events 'stage,test,save-pending,switch,save-pending,restart,verify,save-release,cleanup' 'validate and activate once'
Assert-Equal $success.Release.revision $candidate 'record verified revision'
Assert-Equal $success.Release.processId 12 'record new listener'
Assert-Equal $success.Pending $null 'successful release clears pending state'

$resumed = Invoke-DeployFixture late-busy
Assert-Equal $resumed.FirstPending.target $candidate 'late activity keeps tested revision pending'
Assert-Equal $resumed.Events 'stage,test,save-pending,switch,save-pending,restart-deferred,restart,verify,save-release,cleanup' 'resume after late activity'
Assert-Equal $resumed.Failure '' 'resumed exit'
Assert-Equal $resumed.Release.revision $candidate 'resumed revision verified'
Assert-Equal $resumed.Pending $null 'resumed release finishes journal'

$unready = Invoke-DeployFixture unready
Assert-Equal $unready.Failure 'AI deploy stopped while activating tested revision.' 'readiness failure exit'
Assert-Equal $unready.Events 'stage,test,save-pending,switch,save-pending,restart,verify,save-pending,restore,restart,verify,save-rollback,cleanup' 'failed readiness activates rollback'
Assert-Equal $unready.Current $knownGood 'rollback restores known-good revision'
Assert-Equal $unready.Main $candidate 'rollback preserves main branch history'
Assert-Equal $unready.Branch '' 'known-good checkout remains detached'
Assert-Equal $unready.Rollback.rejected $candidate 'rollback records failed revision'
Assert-Equal $unready.Release $null 'unready candidate does not publish release state'
Assert-Equal $unready.Pending $null 'verified rollback clears pending state'

Write-Host '10 AI rollout scenarios passed, plus exact-ref and rollback-plan checks.'
