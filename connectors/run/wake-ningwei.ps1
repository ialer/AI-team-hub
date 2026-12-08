# wake-ningwei.ps1 - serialised ATH wake for ningwei
# Same idea as /data/wake-ningxi.sh: dsh holds an exclusive write handle per
# session, so two concurrent wakes make the loser fail with
# "already owned by an active write handle". flock is not available on Windows,
# so this uses an exclusive file handle; when a wake really is in flight the
# handle open fails and we wait.
#
# Also retries a lost race instead of reporting it as a failed turn: the loser
# exits instantly, so letting it surface as "turn finished" makes the hub
# release inFlight and immediately dispatch the next queued message, which then
# loses the race again - the failure repeats forever.

param(
  [string]$Text = '',
  [string]$SessionId = ''
)

# The prompt arrives through an environment variable, not -Text.
#
# Measured 2026-12-09: a wake carrying the team contract plus a multi-paragraph
# message came back with 0 characters every time, while a one-line prompt
# answered in 9 s. `-File script.ps1 -Text "<two lines>"` splits on the
# newlines and hands the script only the first fragment -- so the agent
# answered a truncated question, or nothing at all.
#
# The environment is the only channel that carries newlines intact through
# ProcessStartInfo, and the prompt is bounded (contract + a message), well
# under the limit.
if (-not $Text) { $Text = $env:ATH_WAKE_TEXT }
if (-not $SessionId) { $SessionId = $env:ATH_WAKE_SESSION_ID }
if (-not $Text) {
  Write-Output (@{ error = 'wake: no prompt text (ATH_WAKE_TEXT empty)' } | ConvertTo-Json -Compress)
  exit 0
}

$ErrorActionPreference = 'Stop'

# Write this script's own stdout as UTF-8, explicitly.
#
# Measured 2026-12-09: with the child read as UTF-8 but this stream still on the
# console code page, the answer arrived at the connector as GBK bytes and was
# decoded as UTF-8 into replacement characters — 646 characters of rubble that
# still parsed as JSON, so it shipped. The old behaviour was worse but subtler:
# GBK decoding UTF-8 and then re-encoding it is byte-identical, so a short reply
# survived the round trip and a long one did not, wherever a byte pair happened
# to be undecodable in GBK. One wrong code page hid behind another.
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

$exe = 'D:\ai\DeepSeek Harness\DeepSeek Harness.exe'
$bin = 'D:\ai\DeepSeek Harness\resources\app\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js'
$lockDir = Join-Path $env:USERPROFILE '.ath\wake-locks'
$lockWaitSec = 300
$retryDelaySec = 30
$maxAttempts = 3

New-Item -ItemType Directory -Force -Path $lockDir | Out-Null
$key = if ($SessionId) { $SessionId -replace '[^\w.-]', '_' } else { 'fresh' }
$lockPath = Join-Path $lockDir ($key + '.lock')

function Invoke-Dsh([string[]]$ArgList) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exe
  foreach ($a in $ArgList) { $psi.ArgumentList.Add($a) }
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  # Read the child's bytes as UTF-8, explicitly.
  #
  # Measured 2026-12-09: the same dsh invocation produced a clean JSON stream
  # when node read its stdout, and a stream with U+FFFD where a Chinese
  # character should be when this script read it. A broken character inside a
  # JSON string is fatal to the whole row, so the final row was dropped and the
  # wake came back empty while using only 422 output tokens -- the model had
  # answered, the answer just never survived decoding. StandardOutputEncoding
  # defaults to the console code page, and this script runs without one when the
  # connector starts it.
  $psi.StandardOutputEncoding = [Text.UTF8Encoding]::new($false)
  $psi.StandardErrorEncoding = [Text.UTF8Encoding]::new($false)
  # stdin MUST be redirected and closed.
  #
  # Measured 2026-12-09: the same dsh invocation finished in 4.7 s when run
  # from a console and never finished when run from the connector. The
  # difference was stdin — without redirection the child inherits the
  # connector's pipe, and dsh waits on it forever instead of seeing EOF.
  $psi.RedirectStandardInput = $true
  $psi.UseShellExecute = $false
  $psi.WorkingDirectory = 'D:\ai\项目\NAS'
  $psi.Environment['ELECTRON_RUN_AS_NODE'] = '1'
  if (-not $psi.Environment.ContainsKey('MAGPIE_GATEWAY_KEY')) {
    $psi.Environment['MAGPIE_GATEWAY_KEY'] = 'magpie'
  }
  $p = [System.Diagnostics.Process]::Start($psi)
  $p.StandardInput.Close()
  # Read both pipes concurrently. Reading stdout to completion before touching
  # stderr deadlocks as soon as the child fills the stderr buffer.
  $soTask = $p.StandardOutput.ReadToEndAsync()
  $seTask = $p.StandardError.ReadToEndAsync()
  $p.WaitForExit()
  $so = $soTask.Result
  $se = $seTask.Result
  return [pscustomobject]@{ Stdout = $so; Stderr = $se; Code = $p.ExitCode }
}

# ---- acquire lock (exclusive handle = flock equivalent) ----
$fp = $null
$deadline = (Get-Date).AddSeconds($lockWaitSec)
while ((Get-Date) -lt $deadline) {
  try {
    $fp = [System.IO.File]::Open($lockPath, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
    break
  } catch {
    Start-Sleep -Seconds 2
  }
}
if (-not $fp) {
  Write-Output ('{"error":"wake: session still busy after ' + $lockWaitSec + 's"}')
  exit 0
}

try {
  # --patch: the profile's own patch file is rewritten on every boot by
  # whatever owns the model list (measured 2026-12-09: written, then gone 10
  # seconds later, replaced by a version without the entry the default model
  # needs). An overlay applied after the profile layer survives that.
  #
  # It must sit BEFORE the app arguments. The launcher takes
  # `[--profile] <name> [options] [app-args...]`, so anything after --json is
  # handed to the app and silently ignored — which is exactly how the first
  # attempt failed.
  $overlay = Join-Path $env:USERPROFILE '.dsh\profiles\headless\model-overlay.yml'
  $argv = @($bin, '--profile', 'headless')
  if (Test-Path $overlay) { $argv += @('--patch', $overlay) }
  $argv += @('--json')
  if ($SessionId) { $argv += @('--session-id', $SessionId) }
  # '--' ends option parsing. Without it a prompt that starts with a YAML
  # front-matter fence (the team contract begins with one) is read as an
  # unknown option and the turn dies before it starts, with
  # "unknown option" naming the fence and the version line under it.
  # Measured 2026-12-09: this is why some wakes answered and others returned
  # an empty message in seconds -- the ones that failed all carried the contract.
  $argv += @('--')
  $argv += @($Text)

  $lastStderr = ''
  for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
    $r = Invoke-Dsh $argv
    $combined = $r.Stdout + '\n' + $r.Stderr
    if ($combined -match 'already owned by an active write handle') {
      # Lost a race against a wake we cannot see (another connector process, a
      # leftover from a killed run). Wait, then try again while still holding
      # our lock so no new local wake jumps the queue.
      Start-Sleep -Seconds $retryDelaySec
      continue
    }
    # An exit 0 with no final row is not success: the caller would store an
    # empty reply and the room would show a blank message. Say why instead.
    $hasFinal = ($r.Stdout -match '"type":"final"') -or ($r.Stdout -match '"type":"result"')
    if ($r.Code -eq 0 -and -not $hasFinal) {
      [Console]::Error.WriteLine('wake: dsh exited 0 with ' + $r.Stdout.Length + ' B of stdout but no final row; stderr=' + $r.Stderr.Length + ' B')
      if ($r.Stderr) { [Console]::Error.WriteLine($r.Stderr.Substring(0, [Math]::Min(500, $r.Stderr.Length))) }
      Write-Output (@{ error = 'wake: dsh produced no final row (exit 0, ' + $r.Stdout.Length + ' B stdout)' } | ConvertTo-Json -Compress)
      exit 0
    }
    [Console]::Out.Write($r.Stdout)
    $lastStderr = $r.Stderr
    if ($r.Code -ne 0 -and -not $r.Stdout.Trim()) {
      $msg = $lastStderr.Trim() -replace '\s+', ' '
      if ($msg.Length -gt 300) { $msg = $msg.Substring(0, 300) }
      Write-Output (@{ error = $msg } | ConvertTo-Json -Compress)
      exit 0
    }
    exit $r.Code
  }
  Write-Output (@{ error = "wake: session still owned after $maxAttempts attempts" } | ConvertTo-Json -Compress)
  exit 0
} finally {
  if ($fp) { $fp.Close(); $fp.Dispose() }
}
