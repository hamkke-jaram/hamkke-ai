#Requires -Version 7.0
[CmdletBinding()]
param(
    [string]$Repository = (Split-Path -Parent $PSScriptRoot),
    [string]$RuntimeDirectory,
    [ValidateSet('Check','Deploy')][string]$Mode = 'Check'
)

function ConvertFrom-GitLabMain([string]$Output) {
    if ($Output -cnotmatch '^([a-f0-9]{40})\trefs/heads/main\r?\n?\z') { throw 'GitLab main returned an unexpected reference.' }
    $Matches[1]
}

function Get-HamkkeRolloutPlan([string]$Branch,[string]$Current,[string]$Main,[string]$Remote,$Rollback) {
    foreach ($value in $Current,$Main,$Remote) {
        if ($value -cnotmatch '^[a-f0-9]{40}$') { throw 'Invalid checkout revision.' }
    }
    if ($Branch -ceq 'main' -and $Main -ceq $Current) {
        if ($Rollback -and $Rollback.rejected -ceq $Current -and $Rollback.knownGood -cne $Current) {
            throw 'An interrupted rollback needs operator review.'
        }
        return [pscustomobject]@{Action=if($Current -ceq $Remote){'Unchanged'}else{'Deploy'};KnownGood=$Current;ExpectedMain=$Main}
    }
    if ($Branch -ceq '' -and $Rollback -and $Rollback.knownGood -ceq $Current -and
        $Rollback.rejected -ceq $Main -and $Current -cne $Main) {
        return [pscustomobject]@{Action=if($Main -ceq $Remote){'Pinned'}else{'Recover'};KnownGood=$Current;ExpectedMain=$Main}
    }
    throw 'Expected a clean main checkout or a rollback checkout recorded by this worker.'
}

function Test-HamkkeSameProcess($First,$Second) {
    return $null -ne $First -and $null -ne $Second -and $First.Id -eq $Second.Id -and
        $First.Created -eq $Second.Created -and $First.ParentId -eq $Second.ParentId -and
        $First.ParentCreated -eq $Second.ParentCreated
}

function Resolve-HamkkeDirectory([string]$Path) {
    if (![IO.Path]::IsPathFullyQualified($Path)) { throw 'Supply absolute repository and runtime paths.' }
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Expected an ordinary directory.' }
    $item.FullName
}

function New-HamkkeContext([string]$Repository,[string]$RuntimeDirectory) {
    $repo = Resolve-HamkkeDirectory $Repository
    if (!$RuntimeDirectory) { $RuntimeDirectory = Join-Path (Split-Path -Parent $repo) 'runtime' }
    $runtime = Resolve-HamkkeDirectory $RuntimeDirectory
    if ((Join-Path (Split-Path -Parent $runtime) 'hamkke-ai') -ine $repo) { throw 'Runtime supervisor and AI checkout paths do not match.' }
    $node = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'nodejs/node.exe'
    $git = (Get-Command git.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $npm = Join-Path (Split-Path -Parent $node) 'node_modules/npm/bin/npm-cli.js'
    $supervisor = Join-Path $runtime 'Start-HamkkeAi.ps1'
    foreach ($path in $git,$node,$npm,$supervisor) {
        if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw 'A required local executable or supervisor is missing.' }
    }
    return [pscustomobject]@{Repo=$repo;Runtime=$runtime;State=(Join-Path $runtime 'ai-gitlab-deploy');Git=$git;Node=$node;Npm=$npm;
        Supervisor=$supervisor;Entry=(Join-Path $repo 'server/src/index.ts');Url='https://gitlab.com/hamkke-jaram/hamkke-ai.git'}
}

function Initialize-HamkkeState($Context) {
    $null = [IO.Directory]::CreateDirectory($Context.State)
    $null = Resolve-HamkkeDirectory $Context.State
    $acl = Get-Acl -LiteralPath $Context.State
    $current = $acl.Sddl
    $acl.SetAccessRuleProtection($true,$false)
    foreach ($rule in @($acl.Access)) { $acl.RemoveAccessRuleAll($rule) }
    foreach ($sid in [Security.Principal.WindowsIdentity]::GetCurrent().User, [Security.Principal.SecurityIdentifier]::new('S-1-5-18')) {
        $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
        $acl.AddAccessRule($rule)
    }
    # An unattended Limited task cannot reapply an already-correct descriptor.
    if ($acl.Sddl -cne $current) { Set-Acl -LiteralPath $Context.State -AclObject $acl }
}

function Write-HamkkeLog($Context,[string]$Message) {
    $log = Join-Path $Context.State 'deploy.log'
    $line = '{0:o} {1}' -f [DateTime]::UtcNow,$Message
    if ((Test-Path -LiteralPath $log -PathType Leaf) -and (Get-Item -LiteralPath $log).Length -ge 1MB) {
        [IO.File]::Move($log,"$log.previous",$true)
    }
    [IO.File]::AppendAllText($log,$line+[Environment]::NewLine)
    Write-Host $line
}

function Read-HamkkeState($Context,[ValidateSet('rollback','release','pending')][string]$Name) {
    $path = Join-Path $Context.State "$Name.json"
    if (Test-Path -LiteralPath $path -PathType Leaf) { [IO.File]::ReadAllText($path) | ConvertFrom-Json -ErrorAction Stop }
}

function Write-HamkkeState($Context,[ValidateSet('rollback','release','pending')][string]$Name,$Data) {
    $path = Join-Path $Context.State "$Name.json"
    if ($null -eq $Data) { [IO.File]::Delete($path); return }
    $tmp = Join-Path $Context.State ('state-'+[guid]::NewGuid().ToString('N')+'.tmp')
    try {
        [IO.File]::WriteAllText($tmp,($Data | ConvertTo-Json -Compress))
        [IO.File]::Move($tmp,$path,$true)
    } finally { [IO.File]::Delete($tmp) }
}

function Invoke-HamkkeNative([string]$File,[string]$Directory,[string[]]$Arguments,[int]$Timeout=60,[int[]]$Ok=@(0)) {
    $start = [Diagnostics.ProcessStartInfo]::new($File)
    $start.WorkingDirectory = $Directory
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    foreach ($argument in $Arguments) { $start.ArgumentList.Add($argument) }
    foreach ($name in 'AI_SHARED_SECRET','METRICS_TOKEN','OLLAMA_AUTH_TOKEN','GIT_SSL_NO_VERIFY','GIT_TRACE','GIT_TRACE_CURL',
        'GIT_TRACE_PACKET','GIT_TRACE2','GIT_TRACE2_EVENT','GIT_TRACE2_PERF','GIT_CURL_VERBOSE','GIT_ASKPASS','SSH_ASKPASS') {
        $null = $start.Environment.Remove($name)
    }
    $start.Environment['GIT_TERMINAL_PROMPT'] = '0'
    $start.Environment['GIT_OPTIONAL_LOCKS'] = '0'
    $start.Environment['GCM_INTERACTIVE'] = 'Never'
    $start.Environment['CI'] = 'true'
    $process = [Diagnostics.Process]::Start($start)
    try {
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (!$process.WaitForExit($Timeout*1000)) {
            if (!$process.HasExited) { $process.Kill($true) }
            throw 'A build or Git command timed out.'
        }
        if ($process.ExitCode -notin $Ok) { throw "A build or Git command failed (exit $($process.ExitCode))." }
        # Raw command output can include user data or credential helper diagnostics.
        if (![Threading.Tasks.Task]::WaitAll(@($stdout,$stderr),5000)) { throw 'A child command did not close its streams.' }
        [pscustomobject]@{Code=$process.ExitCode;Output=$stdout.GetAwaiter().GetResult()}
    } finally { $process.Dispose() }
}

function Invoke-HamkkeGit($Context,[string]$Directory,[string[]]$Arguments,[int[]]$Ok=@(0),[int]$Timeout=60) {
    $prefix = @('-c','core.askPass=','-c','core.hooksPath=/dev/null','-c','http.sslVerify=true','-c','http.followRedirects=false',
        '-c','http.lowSpeedLimit=1024','-c','http.lowSpeedTime=20')
    Invoke-HamkkeNative $Context.Git $Directory ($prefix+$Arguments) $Timeout $Ok
}

function Read-HamkkeCheckout($Context) {
    $repo = $Context.Repo
    $top = (Invoke-HamkkeGit $Context $repo @('rev-parse','--show-toplevel')).Output.Trim()
    if ([IO.Path]::GetFullPath($top) -ine $repo) { throw 'Wrong Git working tree.' }
    $dirty = (Invoke-HamkkeGit $Context $repo @('status','--porcelain=v1','--untracked-files=all','--ignore-submodules=none')).Output
    if ($dirty) { throw 'AI checkout has local changes. Deployment skipped.' }
    foreach ($operation in 'MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-merge','rebase-apply','BISECT_LOG') {
        $operationPath = (Invoke-HamkkeGit $Context $repo @('rev-parse','--path-format=absolute','--git-path',$operation)).Output.Trim()
        if (Test-Path -LiteralPath $operationPath) { throw 'A Git operation is in progress.' }
    }
    return [pscustomobject]@{Branch=(Invoke-HamkkeGit $Context $repo @('branch','--show-current')).Output.Trim();
        Current=(Invoke-HamkkeGit $Context $repo @('rev-parse','--verify','HEAD')).Output.Trim();
        Main=(Invoke-HamkkeGit $Context $repo @('rev-parse','--verify','refs/heads/main')).Output.Trim()}
}

function Get-HamkkeGitLabMain($Context) {
    $repo = $Context.Repo
    $configured = (Invoke-HamkkeGit $Context $repo @('config','--get-all','remote.gitlab.url')).Output.Trim()
    $resolved = (Invoke-HamkkeGit $Context $repo @('remote','get-url','--all','gitlab')).Output.Trim()
    if ($configured -cne $Context.Url -or $resolved -cne $Context.Url) { throw 'The configured GitLab URL does not match the approved AI repository.' }
    ConvertFrom-GitLabMain (Invoke-HamkkeGit $Context $repo @('ls-remote','--exit-code',$Context.Url,'refs/heads/main')).Output
}

function Test-HamkkeAncestor($Context,[string]$Older,[string]$Newer) {
    return (Invoke-HamkkeGit $Context $Context.Repo @('merge-base','--is-ancestor',$Older,$Newer) @(0,1)).Code -eq 0
}

function New-HamkkeCandidate($Context,$Candidate,[string]$Target) {
    $refspec = 'refs/heads/main:'+$Candidate.Ref
    $null = Invoke-HamkkeGit $Context $Context.Repo @('fetch','--no-tags','--no-recurse-submodules','--no-write-fetch-head','--no-auto-maintenance',
        $Context.Url,$refspec) @(0) 120
    $fetched = (Invoke-HamkkeGit $Context $Context.Repo @('rev-parse','--verify',$Candidate.Ref)).Output.Trim()
    if ($fetched -cne $Target) { throw 'GitLab main changed during fetch.' }
    $null = Invoke-HamkkeGit $Context $Context.Repo @('worktree','add','--quiet','--detach',$Candidate.Path,$Target)
}

function Test-HamkkeCandidate($Context,$Candidate) {
    $stage = $Candidate.Path
    $nodeVersion = (Invoke-HamkkeNative $Context.Node $stage @('--version')).Output.Trim()
    if ($nodeVersion -notmatch '^v(2[4-9]|[3-9][0-9])\.') { throw 'AI runtime requires Node.js 24 or newer.' }
    $null = Invoke-HamkkeNative $Context.Node $stage @($Context.Npm,'ci','--ignore-scripts','--no-audit','--no-fund') 360
    $null = Invoke-HamkkeNative $Context.Node $stage @($Context.Npm,'run','typecheck') 240
    $null = Invoke-HamkkeNative $Context.Node $stage @($Context.Npm,'test','--','--maxWorkers','2') 420
    $null = Invoke-HamkkeNative $Context.Node $stage @($Context.Npm,'run','check:expressions') 60
    if ((Invoke-HamkkeGit $Context $stage @('status','--porcelain=v1','--untracked-files=all')).Output) {
        throw 'Candidate validation changed its source files.'
    }
}

function Get-HamkkeListener($Context) {
    $listeners = @(Get-NetTCPConnection -LocalPort 18090 -State Listen -ErrorAction SilentlyContinue)
    if (!$listeners.Count) { return }
    if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -cne '127.0.0.1') { throw 'Unexpected listener on AI port 18090.' }
    $id = [int]$listeners[0].OwningProcess
    $worker = Get-CimInstance Win32_Process -Filter "ProcessId = $id" -ErrorAction Stop
    if (!$worker -or $worker.ExecutablePath -ine $Context.Node) { throw 'AI socket does not belong to the configured Node executable.' }
    $workerPattern = '^\s*(?:"{0}"|{0})\s+(?:"{1}"|{1})\s*$' -f [regex]::Escape($Context.Node),[regex]::Escape($Context.Entry)
    if ($worker.CommandLine -notmatch $workerPattern) { throw 'AI listener does not use the configured entry script.' }
    $parent = Get-CimInstance Win32_Process -Filter "ProcessId = $($worker.ParentProcessId)" -ErrorAction Stop
    $parentExe = Join-Path ([Environment]::GetFolderPath('System')) 'WindowsPowerShell/v1.0/powershell.exe'
    $scriptPattern = '(?:^|\s)-file\s+(?:"{0}"|{0})(?=\s|$)' -f [regex]::Escape($Context.Supervisor)
    if (!$parent -or $parent.ExecutablePath -ine $parentExe -or $parent.CommandLine -notmatch $scriptPattern -or
        $parent.CreationDate -ge $worker.CreationDate) { throw 'AI listener is not supervised by the expected runtime script.' }
    return [pscustomobject]@{Id=$id;Created=$worker.CreationDate.ToUniversalTime();ParentId=[int]$parent.ProcessId;
        ParentCreated=$parent.CreationDate.ToUniversalTime()}
}

function Assert-HamkkeIdle($Context,$Listener) {
    if (!(Test-HamkkeSameProcess $Listener (Get-HamkkeListener $Context))) { throw 'AI listener changed during deployment.' }
    # The tunnel’s long-lived SSH transport does not use port 18090. Local
    # upstream TCP connections to this Node listener may carry active HTTP.
    $connections = @(Get-NetTCPConnection -LocalPort 18090 -ErrorAction Stop | Where-Object {
        $_.OwningProcess -eq $Listener.Id -and $_.State -in 'Established','SynReceived','CloseWait'
    })
    if ($connections.Count) { throw 'The AI listener has an active connection. Deployment deferred.' }
}

function Test-HamkkeReady {
    $handler=[Net.Http.HttpClientHandler]::new()
    $handler.UseProxy=$false
    $handler.AllowAutoRedirect=$false
    $client=[Net.Http.HttpClient]::new($handler)
    $client.Timeout=[TimeSpan]::FromSeconds(5)
    $client.DefaultRequestHeaders.ConnectionClose=$true
    try {
        $health=$client.GetStringAsync('http://127.0.0.1:18090/ai/v1/health?strict=1').GetAwaiter().GetResult() | ConvertFrom-Json
        return $health.status -ceq 'ok' -and $health.modelReady -eq $true
    } catch { return $false }
    finally { $client.Dispose() }
}

function Restart-HamkkeListener($Context,$Listener) {
    Assert-HamkkeIdle $Context $Listener
    $process = [Diagnostics.Process]::GetProcessById($Listener.Id)
    try {
        $null = $process.Handle
        $ticks = $process.StartTime.ToUniversalTime().Ticks
        # CIM rounds to microseconds, while the retained process handle reports 100 ns ticks.
        if (($ticks - ($ticks % 10)) -ne $Listener.Created.Ticks) { throw 'AI listener changed before restart.' }
        $process.Kill()
    } finally { $process.Dispose() }
}

function Wait-HamkkeReady($Context,$Previous) {
    $deadline = [DateTime]::UtcNow.AddSeconds(65)
    do {
        $next = Get-HamkkeListener $Context
        if ($next -and ($next.ParentId -ne $Previous.ParentId -or $next.ParentCreated -ne $Previous.ParentCreated)) {
            throw 'AI supervisor changed while waiting for readiness.'
        }
        if ($next -and !(Test-HamkkeSameProcess $next $Previous) -and (Test-HamkkeReady)) { return $next }
        Start-Sleep -Milliseconds 1000
    } while ([DateTime]::UtcNow -lt $deadline)
    throw 'Restarted AI did not become ready.'
}

function Switch-HamkkeRevision($Context,$Plan,[string]$Target) {
    $repo=$Context.Repo
    if ($Plan.Action -eq 'Recover') {
        # HEAD is detached at the verified rollback revision. Advance main as
        # a compare-and-swap so reattaching never loads the rejected source.
        $null = Invoke-HamkkeGit $Context $repo @('update-ref','refs/heads/main',$Target,$Plan.ExpectedMain)
        $null = Invoke-HamkkeGit $Context $repo @('switch','--quiet','main')
    } else {
        $null = Invoke-HamkkeGit $Context $repo @('merge','--ff-only','--no-edit',$Target)
    }
}

function Restore-HamkkeRevision($Context,$Plan,$Candidate,[string]$Rejected,$Original) {
    $current = Read-HamkkeCheckout $Context
    if ($current.Main -cne $Rejected -or $current.Current -cnotin @($Plan.KnownGood,$Rejected)) { throw 'Checkout changed during rollback.' }
    $listener = Get-HamkkeListener $Context
    if ($listener) {
        if ($listener.ParentId -ne $Original.ParentId -or $listener.ParentCreated -ne $Original.ParentCreated) { throw 'AI supervisor changed during rollback.' }
        Assert-HamkkeIdle $Context $listener
    }
    if ($current.Current -cne $Plan.KnownGood) { $null = Invoke-HamkkeGit $Context $Context.Repo @('switch','--quiet','--detach',$Plan.KnownGood) }
    $modules = Join-Path $Context.Repo 'node_modules'
    if ($Candidate.ModulesInstalled) { [IO.Directory]::Move($modules,(Join-Path $Candidate.Path 'node_modules')) }
    if ($Candidate.Backup) { [IO.Directory]::Move($Candidate.Backup,$modules) }
    if ($listener -and !(Test-HamkkeSameProcess $listener $Original)) {
        Restart-HamkkeListener $Context $listener
        $null = Wait-HamkkeReady $Context $listener
    } elseif (!$listener -or !(Test-HamkkeReady)) { $null = Wait-HamkkeReady $Context $Original }
    Write-HamkkeState $Context 'rollback' @{knownGood=$Plan.KnownGood;rejected=$Rejected;time=[DateTime]::UtcNow.ToString('o')}
}

function Remove-HamkkeCandidate($Context,$Candidate) {
    if ($Candidate.Ref -cnotmatch '^refs/hamkke-ai-autodeploy/([a-f0-9]{32})$' -or
        $Candidate.Path -ine (Join-Path $Context.State ('stage-'+$Matches[1]))) { throw 'Unexpected candidate path.' }
    if (Test-Path -LiteralPath $Candidate.Path -PathType Container) {
        $null = Resolve-HamkkeDirectory $Candidate.Path
        $null = Invoke-HamkkeGit $Context $Context.Repo @('worktree','remove','--force',$Candidate.Path) @(0) 120
    }
    $null = Invoke-HamkkeGit $Context $Context.Repo @('update-ref','-d',$Candidate.Ref)
}

function New-HamkkePendingCandidate($Context,$Pending) {
    if ($Pending.id -cnotmatch '^[a-f0-9]{32}$' -or $Pending.target -cnotmatch '^[a-f0-9]{40}$' -or
        $Pending.plan.KnownGood -cnotmatch '^[a-f0-9]{40}$' -or $Pending.plan.ExpectedMain -cnotmatch '^[a-f0-9]{40}$' -or
        $Pending.plan.Action -cnotin 'Deploy','Recover') { throw 'Invalid pending activation journal.' }
    return [pscustomobject]@{Path=(Join-Path $Context.State "stage-$($Pending.id)");Ref="refs/hamkke-ai-autodeploy/$($Pending.id)";
        Backup=$null;ModulesInstalled=$false}
}

function Initialize-HamkkePendingModules($Context,$Candidate,$Pending,[switch]$Rollback) {
    if (!$Pending.dependenciesChanged) { return }
    $live=Join-Path $Context.Repo 'node_modules'
    $tested=Join-Path $Candidate.Path 'node_modules'
    $backup=Join-Path $Context.State "dependencies-$($Pending.id)"
    $liveExists=Test-Path -LiteralPath $live
    $testedExists=Test-Path -LiteralPath $tested
    $backupExists=Test-Path -LiteralPath $backup
    foreach ($path in $live,$tested,$backup) { if (Test-Path -LiteralPath $path) { $null=Resolve-HamkkeDirectory $path } }
    if ($backupExists -and !$Pending.hadModules) { throw 'Unexpected previous dependency directory.' }
    if ($backupExists) { $Candidate.Backup=$backup }
    if (!$testedExists -and $liveExists -and ($backupExists -or !$Pending.hadModules)) { $Candidate.ModulesInstalled=$true; return }
    if ($Rollback) {
        if (!$testedExists -or ($backupExists -and $liveExists)) { throw 'Unclear dependency state during rollback.' }
        return
    }
    if (!$testedExists -or ($backupExists -and $liveExists) -or
        ($Pending.hadModules -and !$liveExists -and !$backupExists) -or (!$Pending.hadModules -and $liveExists)) {
        throw 'Validated dependency directory cannot be activated safely.'
    }
    if ($liveExists) { [IO.Directory]::Move($live,$backup); $Candidate.Backup=$backup }
    [IO.Directory]::Move($tested,$live)
    $Candidate.ModulesInstalled=$true
}

function Invoke-HamkkePending($Context,$Pending) {
    $candidate=New-HamkkePendingCandidate $Context $Pending
    $plan=$Pending.plan
    $target=$Pending.target
    $original=[pscustomobject]@{Id=[int]$Pending.original.Id;ParentId=[int]$Pending.original.ParentId;
        Created=([DateTime]$Pending.original.Created).ToUniversalTime();ParentCreated=([DateTime]$Pending.original.ParentCreated).ToUniversalTime()}
    $listener=Get-HamkkeListener $Context
    if ($listener -and ($listener.ParentId -ne $original.ParentId -or $listener.ParentCreated -ne $original.ParentCreated)) {
        throw 'The original AI supervisor changed during a pending deployment.'
    }

    $checkout=Read-HamkkeCheckout $Context
    if ($Pending.rollback) {
        Initialize-HamkkePendingModules $Context $candidate $Pending -Rollback
        Restore-HamkkeRevision $Context $plan $candidate $target $original
        Write-HamkkeLog $Context "Rolled back $target to $($plan.KnownGood)."
        Write-HamkkeState $Context 'pending' $null
        Remove-HamkkeCandidate $Context $candidate
        throw 'AI activation failed.'
    }

    $published=Get-HamkkeGitLabMain $Context
    if ($published -cne $target) {
        if ($checkout.Main -ceq $target) {
            $Pending.rollback=$true
            Write-HamkkeState $Context 'pending' $Pending
            Invoke-HamkkePending $Context $Pending
        } else {
            Write-HamkkeState $Context 'pending' $null
            Remove-HamkkeCandidate $Context $candidate
        }
        return
    }

    if (!$listener -and !$Pending.readyAfter) {
        Write-HamkkeLog $Context 'Pending AI deployment waits for the existing supervisor. Nothing was started.'
        return
    }
    if (!$Pending.readyAfter) {
        Assert-HamkkeIdle $Context $listener
        $checkout=Read-HamkkeCheckout $Context
        if ($checkout.Current -ceq $plan.KnownGood -and $checkout.Main -ceq $plan.ExpectedMain) {
            Switch-HamkkeRevision $Context $plan $target
        } elseif ($plan.Action -ceq 'Recover' -and $checkout.Branch -ceq '' -and $checkout.Current -ceq $plan.KnownGood -and $checkout.Main -ceq $target) {
            $null=Invoke-HamkkeGit $Context $Context.Repo @('switch','--quiet','main')
        } elseif ($checkout.Main -cne $target -or $checkout.Current -cne $target -or $checkout.Branch -cne 'main') {
            throw 'The AI checkout no longer matches the pending deployment.'
        }
        Initialize-HamkkePendingModules $Context $candidate $Pending
        $Pending.readyAfter=[DateTime]::UtcNow.ToString('o')
        Write-HamkkeState $Context 'pending' $Pending
    }

    $armed=([DateTime]$Pending.readyAfter).ToUniversalTime()
    $restartFrom=$original
    if ($listener -and $listener.Created -lt $armed) {
        # Late activity fails here without rejecting a healthy candidate. The next
        # poll resumes this journal once the same supervisor is idle.
        Restart-HamkkeListener $Context $listener
        $restartFrom=$listener
    }
    try {
        $ready=if($listener -and $listener.Created -ge $armed -and (Test-HamkkeReady)){$listener}else{Wait-HamkkeReady $Context $restartFrom}
        if ($ready.Created -lt $armed) { throw 'New worker was started before the validated code and dependencies were ready.' }
        $active=Read-HamkkeCheckout $Context
        if ($active.Current -cne $target -or $active.Branch -cne 'main') { throw 'Active AI checkout changed after restart.' }
    } catch {
        $Pending.rollback=$true
        Write-HamkkeState $Context 'pending' $Pending
        Invoke-HamkkePending $Context $Pending
        throw 'AI activation failed.'
    }
    $backup=Join-Path $Context.State "dependencies-$($Pending.id)"
    Write-HamkkeState $Context 'release' @{revision=$target;previous=$plan.KnownGood;processId=$ready.Id;
        dependencyBackup=if(Test-Path -LiteralPath $backup){$backup}else{$null};verifiedAt=[DateTime]::UtcNow.ToString('o')}
    Write-HamkkeState $Context 'rollback' $null
    Write-HamkkeState $Context 'pending' $null
    Remove-HamkkeCandidate $Context $candidate
    Write-HamkkeLog $Context "Ready: $target on local AI port 18090 (PID $($ready.Id))."
}

function Invoke-HamkkeAiDeployment([string]$Repository,[string]$RuntimeDirectory,[ValidateSet('Check','Deploy')][string]$Mode='Check') {
    $ErrorActionPreference='Stop'
    $context = New-HamkkeContext $Repository $RuntimeDirectory
    $mutex = [Threading.Mutex]::new($false,'Global\HamkkeJaramAiGitLabDeploy18090')
    $locked=$false
    $candidate=$null
    $journalOwnsCandidate=$false
    $phase='validating checkout'
    try {
        try { $locked=$mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked=$true }
        if (!$locked) { Write-Host 'AI deploy check is already running.'; return }
        if ($Mode -eq 'Deploy') { Initialize-HamkkeState $context }
        $pending=Read-HamkkeState $context 'pending'
        $checkout=Read-HamkkeCheckout $context
        if ($pending) {
            $null=New-HamkkePendingCandidate $context $pending
            if ($Mode -eq 'Check') {
                return [pscustomobject]@{Action=if($pending.rollback){'RollbackPending'}else{'ActivationPending'};
                    RunningCheckout=$checkout.Current;GitLab=(Get-HamkkeGitLabMain $context);Pending=$pending.target}
            }
            $phase='resuming recorded activation'
            Invoke-HamkkePending $context $pending
            return
        }
        $target=Get-HamkkeGitLabMain $context
        $plan=Get-HamkkeRolloutPlan $checkout.Branch $checkout.Current $checkout.Main $target (Read-HamkkeState $context 'rollback')
        if ($Mode -eq 'Check') { return [pscustomobject]@{Action=$plan.Action;RunningCheckout=$checkout.Current;GitLab=$target} }
        if ($plan.Action -in 'Unchanged','Pinned') { Write-HamkkeLog $context "$($plan.Action): $($checkout.Current) (GitLab $target)."; return }
        $listener = Get-HamkkeListener $context
        if (!$listener) { Write-HamkkeLog $context 'Local AI is stopped. Nothing was started or changed.'; return }
        if (!(Test-HamkkeReady)) { throw 'Current local AI is not ready.' }

        $id=[guid]::NewGuid().ToString('N')
        $candidate=[pscustomobject]@{Path=(Join-Path $context.State "stage-$id");Ref="refs/hamkke-ai-autodeploy/$id";Backup=$null;ModulesInstalled=$false}
        $phase='fetching exact GitLab revision'
        New-HamkkeCandidate $context $candidate $target
        if (!(Test-HamkkeAncestor $context $plan.ExpectedMain $target)) { throw 'GitLab main is not a fast-forward.' }
        $phase='testing isolated candidate'
        Test-HamkkeCandidate $context $candidate

        $phase='rechecking stale revision and listener'
        if ((Get-HamkkeGitLabMain $context) -cne $target) { throw 'GitLab main changed since validation.' }
        $fresh=Read-HamkkeCheckout $context
        if ($fresh.Current -cne $checkout.Current -or $fresh.Branch -cne $checkout.Branch -or $fresh.Main -cne $checkout.Main) { throw 'AI checkout moved during validation.' }
        $changedDependencies=(Invoke-HamkkeGit $context $context.Repo @('diff','--quiet',$plan.KnownGood,$target,'--','package.json','package-lock.json') @(0,1)).Code -eq 1
        $modules=Join-Path $context.Repo 'node_modules'
        if ($changedDependencies -and (Test-Path -LiteralPath $modules)) { $null=Resolve-HamkkeDirectory $modules }
        Assert-HamkkeIdle $context $listener
        Start-Sleep -Milliseconds 600
        Assert-HamkkeIdle $context $listener
        $phase='activating tested revision'
        $pending=[pscustomobject]@{id=$id;target=$target;plan=$plan;original=$listener;dependenciesChanged=$changedDependencies;
            hadModules=(Test-Path -LiteralPath $modules);readyAfter=$null;rollback=$false}
        Write-HamkkeState $context 'pending' $pending
        $journalOwnsCandidate=$true
        Invoke-HamkkePending $context $pending
    } catch {
        if ($Mode -eq 'Deploy' -and (Test-Path -LiteralPath $context.State -PathType Container)) {
            Write-HamkkeLog $context "AI deploy stopped while $phase."
        }
        # PowerShell's normal exception formatting can include raw invocation data.
        throw "AI deploy stopped while $phase."
    } finally {
        if ($candidate -and !$journalOwnsCandidate) {
            try { Remove-HamkkeCandidate $context $candidate }
            catch { Write-HamkkeLog $context 'Could not clean the isolated candidate.' }
        }
        if ($locked) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    Invoke-HamkkeAiDeployment -Repository $Repository -RuntimeDirectory $RuntimeDirectory -Mode $Mode
}
