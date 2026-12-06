# Runs only on a disposable hosted runner. No real Term2 credentials or state
# are present; the two standard accounts and fixture directory die with the VM.
$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or -not $IsWindows) {
    throw 'The pipe account probe requires a disposable GitHub-hosted Windows runner.'
}

function New-ProbeAccount {
    $suffix = [guid]::NewGuid().ToString('N').Substring(0, 10)
    $password = ConvertTo-SecureString ("T2!$([guid]::NewGuid().ToString('N'))a9") -AsPlainText -Force
    $user = New-LocalUser -Name "t2pipe$suffix" -Password $password
    $users = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
    if (-not (Get-LocalGroupMember -SID $users | Where-Object { $_.SID -eq $user.SID })) {
        Add-LocalGroupMember -SID $users -Member $user
    }
    return @{ Name = $user.Name; Sid = $user.SID.Value; Password = $password }
}

function Start-ProbeProcess($account, [string]$role, [string]$id) {
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = Join-Path $root 'node.exe'
    $info.WorkingDirectory = $root
    $info.ArgumentList.Add((Join-Path $root 'probe.mts'))
    $info.ArgumentList.Add($role)
    $info.ArgumentList.Add($id)
    $info.UserName = $account.Name
    $info.Domain = $env:COMPUTERNAME
    $info.Password = $account.Password
    $info.LoadUserProfile = $true
    $info.UseShellExecute = $false
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    return [Diagnostics.Process]::Start($info)
}

function Wait-ProbeExit($process, [string]$label) {
    $stdout = $process.StandardOutput.ReadToEndAsync()
    $stderr = $process.StandardError.ReadToEndAsync()
    if (-not $process.WaitForExit(15000)) {
        $process.Kill($true)
        $null = $process.WaitForExit(5000)
        $out = if ($stdout.IsCompletedSuccessfully) { $stdout.Result } else { '<stdout still open>' }
        $err = if ($stderr.IsCompletedSuccessfully) { $stderr.Result } else { '<stderr still open>' }
        throw "$label timed out: $err $out"
    }
    if (-not [Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]]@($stdout, $stderr), 5000)) {
        throw "$label exited without closing its output streams"
    }
    $out = $stdout.GetAwaiter().GetResult().Trim()
    if ($process.ExitCode -ne 0) {
        throw "$label exited $($process.ExitCode): $($stderr.GetAwaiter().GetResult()) $out"
    }
    return $out
}

$owner = New-ProbeAccount
$other = New-ProbeAccount
if ($owner.Sid -eq $other.Sid) { throw 'Expected two distinct Windows account SIDs' }

$id = [guid]::NewGuid().ToString('D')
$root = New-Item -ItemType Directory -Path (Join-Path $env:ProgramData "term2-ci-pipe-$id")
$root = $root.FullName
# Both test users may execute the fixture, but neither may rewrite it.
$acl = @('*S-1-5-18:(OI)(CI)(F)', '*S-1-5-32-544:(OI)(CI)(F)', "*$($owner.Sid):(OI)(CI)(RX)", "*$($other.Sid):(OI)(CI)(RX)")
& icacls.exe $root /inheritance:r /grant:r $acl
if ($LASTEXITCODE -ne 0) { throw 'Could not protect the pipe fixture directory' }

Copy-Item -LiteralPath (Get-Command node.exe).Source -Destination (Join-Path $root 'node.exe')
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'windows-pipe-stream-probe.ts') -Destination (Join-Path $root 'probe.mts')
$dependency = Split-Path -Parent (& node -p "require.resolve('koffi')")
if ($LASTEXITCODE -ne 0) { throw 'Could not locate the Koffi fixture dependency' }
$binding = Join-Path $root 'node_modules/koffi/build/koffi/win32_x64'
New-Item -ItemType Directory -Path $binding | Out-Null
Copy-Item -LiteralPath (Join-Path $dependency 'build/koffi/win32_x64/koffi.node') -Destination $binding
Copy-Item -LiteralPath (Join-Path $dependency 'index.js') -Destination (Join-Path $root 'node_modules/koffi/index.js')
Copy-Item -LiteralPath (Join-Path $dependency 'package.json') -Destination (Join-Path $root 'node_modules/koffi/package.json')

Start-Service -Name seclogon
$server = $denied = $client = $null
try {
    $server = Start-ProbeProcess $owner '--server' $id
    $ready = $server.StandardOutput.ReadLineAsync()
    if (-not $ready.Wait(15000)) { throw 'The standard-user server did not become ready' }
    if ($ready.Result -ne "READY $($owner.Sid)") {
        if ($server.HasExited) { Wait-ProbeExit $server 'pipe owner' | Out-Null }
        throw "Expected pipe owner readiness; got $($ready.Result)"
    }
    $denied = Start-ProbeProcess $other '--denied' $id
    if ((Wait-ProbeExit $denied 'different-account connection') -ne "DENIED $($other.Sid)") {
        throw 'Expected access denied from the other account'
    }
    $client = Start-ProbeProcess $owner '--client' $id
    if ((Wait-ProbeExit $client 'same-account connection') -ne "EXCHANGED $($owner.Sid)") {
        throw 'Expected exchange from the same account'
    }
    Wait-ProbeExit $server 'pipe owner'
    Write-Output '[windows-pipe-account-probe] same-account exchange succeeded; a different standard account was denied'
} catch {
    if ($null -ne $server -and $server.HasExited) {
        try { Wait-ProbeExit $server 'pipe owner after failure' | Write-Host }
        catch { Write-Warning $_.Exception.Message }
    }
    throw
} finally {
    foreach ($child in @($server, $denied, $client)) {
        if ($null -eq $child) { continue }
        if (-not $child.HasExited) { $child.Kill($true) }
        $child.Dispose()
    }
}
