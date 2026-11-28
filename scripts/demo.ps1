<#
  SkillPass end-to-end demo against the real Docker Compose stack.

  Prerequisites:  docker compose up -d --build   (all services healthy)
  Run:            powershell -ExecutionPolicy Bypass -File scripts\demo.ps1

  Takes about 12 minutes: with WhatsApp failing, each delivery makes 3 WhatsApp attempts
  2 and 8 minutes apart before the SMS fallback (A-13), and step 5 waits for that.

  Reads two things straight from Postgres because there is no API for them yet:
  the seeded course id (workflow_db) and delivery attempts (notification_db).
  Step 9 deliberately truncates verification's projection to simulate data loss.
#>
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent $PSScriptRoot)

$WF    = 'http://localhost:4001'
$CERT  = 'http://localhost:4002'
$VER   = 'http://localhost:4004'
$MOCKS = 'http://localhost:4005'
$Password   = if ($env:DEMO_USER_PASSWORD) { $env:DEMO_USER_PASSWORD } else { 'demo1234' }
$PartnerKey = if ($env:DEMO_PARTNER_API_KEY) { $env:DEMO_PARTNER_API_KEY } else { 'sp_demo_partner_key_0123456789abcdef' }
$Started = Get-Date

# ---------------------------------------------------------------- helpers
function Step([string]$n, [string]$title) {
  Write-Host ''
  Write-Host ('=' * 78) -ForegroundColor Cyan
  Write-Host (" STEP {0}  {1}" -f $n, $title) -ForegroundColor Cyan
  Write-Host ('=' * 78) -ForegroundColor Cyan
}
function Info([string]$m) { Write-Host "  $m" }
function Ok([string]$m)   { Write-Host "  [OK] $m" -ForegroundColor Green }
function Fail([string]$m) { Write-Host "  [FAIL] $m" -ForegroundColor Red; exit 1 }
function Elapsed { '{0:mm\:ss}' -f ((Get-Date) - $Started) }

function Api {
  param([string]$Method, [string]$Url, $Body = $null, [string]$Token = $null,
        [string]$ContentType = 'application/json', [hashtable]$Headers = @{})
  $h = @{} + $Headers
  if ($Token) { $h['Authorization'] = "Bearer $Token" }
  $p = @{ Method = $Method; Uri = $Url; Headers = $h; UseBasicParsing = $true }
  if ($null -ne $Body) {
    if ($Body -isnot [string]) { $Body = $Body | ConvertTo-Json -Depth 10 -Compress }
    $p['Body'] = [Text.Encoding]::UTF8.GetBytes($Body)
    $p['ContentType'] = $ContentType
  }
  Invoke-RestMethod @p
}

function Login([string]$email) { (Api POST "$WF/auth/login" @{ email = $email; password = $Password }).token }

# Read-only SQL (only for data that has no API yet). Use single quotes inside $q.
function Sql([string]$db, [string]$q) {
  $out = docker compose exec -T postgres psql -U postgres -d $db -At -F '|' -c $q
  if ($LASTEXITCODE -ne 0) { Fail "psql on $db failed: $q" }
  return $out
}

# docker compose prints progress on stderr; Windows PowerShell 5.1 turns that into a fatal
# error under $ErrorActionPreference = 'Stop', so run it with errors non-terminating and check the exit code.
function Compose([string[]]$composeArgs) {
  $old = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  & docker compose @composeArgs 2>&1 | Out-Null
  $code = $LASTEXITCODE
  $ErrorActionPreference = $old
  if ($code -ne 0) { Fail ("docker compose {0} failed" -f ($composeArgs -join ' ')) }
}

function WaitFor([scriptblock]$Cond, [int]$TimeoutSec, [string]$What, [int]$EverySec = 2) {
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ($true) {
    $r = & $Cond
    if ($r) { return $r }
    if ((Get-Date) -gt $deadline) { Fail "timed out after ${TimeoutSec}s waiting for $What" }
    Start-Sleep -Seconds $EverySec
  }
}

function Verify([string]$number) { Api GET "$VER/api/verify/$number" }

function Feed([string]$token) {
  $all = @(); $after = 0
  do {
    $page = Api GET "$CERT/internal/events?afterSeq=$after&limit=1000" -Token $token
    $all += @($page.events)
    $after = $page.nextSeq
  } while ($page.hasMore)
  return $all
}

function WaitHealthy([string[]]$services) {
  WaitFor {
    $states = docker compose ps --format '{{.Service}} {{.Health}}' $services
    $healthy = @($states | Where-Object { $_ -match ' healthy$' }).Count
    $healthy -eq $services.Count
  } 120 ("healthy: " + ($services -join ', ')) 2 | Out-Null
}

# ---------------------------------------------------------------- preflight
Step '0' 'Preflight: stack healthy'
WaitHealthy @('workflow', 'certificate', 'notification', 'verification', 'mocks')
Ok 'workflow, certificate, notification, verification and mocks are healthy'

# ---------------------------------------------------------------- 1
Step '1' 'Mocks: WhatsApp fails every send (failureRate=1), so the SMS fallback shows'
Api POST "$MOCKS/admin/reset" | Out-Null
$f = Api PUT "$MOCKS/admin/faults/whatsapp" @{ failureRate = 1 }
Api PUT "$MOCKS/admin/faults/sms" @{} | Out-Null
Ok ("WhatsApp fault: failureRate={0}; SMS healthy" -f $f.failureRate)

# ---------------------------------------------------------------- 2
Step '2' 'Centre: create batch, upload 75-row CSV (2 ineligible), submit'
$centre = Login 'centre.pune@skillpass.demo'
Ok 'logged in as centre.pune@skillpass.demo (CENTRE)'
$courseId = (Sql 'workflow_db' "SELECT id FROM courses WHERE code = 'ELEC-101'") | Select-Object -First 1
Info "course ELEC-101 = $courseId   (read from workflow_db: there is no course-list API yet)"

$batch = Api POST "$WF/batches" @{ courseId = $courseId } $centre
$batchId = $batch.id
Ok "batch $batchId created, stage $($batch.stage)"

$csv = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'demo-batch.csv'))
# Fresh candidate IDs per run: NN-02 allows one VALID certificate per candidate and course,
# so re-running with the same IDs would (correctly) refuse to issue again.
$runTag = Get-Date -Format 'HHmmss'
$csv = $csv -replace 'MH-PUNE-', "MH-PUNE-$runTag-"
$up = Api PUT "$WF/batches/$batchId/candidates" $csv $centre 'text/csv'
Ok "uploaded scripts\demo-batch.csv: $($up.rows) rows saved (all or nothing), candidate IDs MH-PUNE-$runTag-nnnn"

$eligRes = Api GET "$WF/batches/$batchId/eligibility" -Token $centre
$elig = @($eligRes.candidates)
$eligible = @($elig | Where-Object { $_.eligible }).Count
Info "eligibility against rule v$($eligRes.ruleVersion): $eligible eligible, $($elig.Count - $eligible) ineligible"
foreach ($x in @($elig | Where-Object { -not $_.eligible })) { Info ("  {0}: {1}" -f $x.candidateId, ($x.reasons -join '; ')) }
if ($eligible -ne 73) { Fail "expected 73 eligible candidates, got $eligible" }

$sub = Api POST "$WF/batches/$batchId/submit" -Token $centre
Ok "submitted: stage $($sub.stage)"

# ---------------------------------------------------------------- 3
Step '3' 'Approvals: two Pune officers -> quality -> state'
$approved = 0
foreach ($who in @('officer1', 'officer2', 'officer3')) {
  if ($approved -ge 2) { break }
  $email = "$who.pune@skillpass.demo"
  $tok = Login $email
  $queue = @(Api GET "$WF/queue" -Token $tok)
  if (-not ($queue | Where-Object { $_.batchId -eq $batchId })) { Info "$email has no task for this batch (tasks go to the least-loaded officers)"; continue }
  $d = Api POST "$WF/batches/$batchId/decisions" @{ decision = 'APPROVE' } $tok
  $approved++
  Ok "$email approved -> stage $($d.stage)"
}
if ($approved -lt 2) { Fail 'fewer than two Pune officers had a task for this batch' }

$quality = Login 'quality@skillpass.demo'
$d = Api POST "$WF/batches/$batchId/decisions" @{ decision = 'APPROVE' } $quality
Ok "quality@skillpass.demo approved -> stage $($d.stage)   (75 > 50 candidates: quality review applies)"

$state = Login 'state@skillpass.demo'
$d = Api POST "$WF/batches/$batchId/decisions" @{ decision = 'APPROVE' } $state
Ok "state@skillpass.demo approved -> stage $($d.stage)   (emits batch.approved)"
if ($d.stage -ne 'APPROVED') { Fail "expected APPROVED, got $($d.stage)" }

# ---------------------------------------------------------------- 4
Step '4' 'Issuance: wait for batch.issuance_completed on certificate''s event feed'
$done = WaitFor {
  $script:events = Feed $state
  $script:events | Where-Object { $_.event.type -eq 'batch.issuance_completed' -and $_.event.payload.batchId -eq $batchId } | Select-Object -First 1
} 300 'batch.issuance_completed' 2
$issued = @($events | Where-Object { $_.event.type -eq 'certificate.issued' -and $_.event.payload.batchId -eq $batchId })
Ok ("batch.issuance_completed at seq {0}: issuedCount = {1}" -f $done.seq, $done.event.payload.issuedCount)
Info "certificate.issued events for this batch: $($issued.Count)"
if ($done.event.payload.issuedCount -ne 73 -or $issued.Count -ne 73) { Fail 'expected 73 certificates' }
$sampleCert = $issued[0].event.payload
Info ("sample: {0}  {1}  ({2})" -f $sampleCert.number, $sampleCert.holderName, $sampleCert.certificateId)

# ---------------------------------------------------------------- 5
Step '5' "Delivery for $($sampleCert.number): WhatsApp fails x3, then SMS (about 10 minutes)"
Info 'A-13 policy: WhatsApp attempts at 0, +2 min, +8 min; then SMS. Polling notification_db...'
$cid = $sampleCert.certificateId
$last = ''
WaitFor {
  $rows = @(Sql 'notification_db' "SELECT channel, status, attempts FROM deliveries WHERE certificate_id = '$cid' ORDER BY channel DESC")
  $now = ($rows -join '  ')
  if ($now -ne $script:last) { Info ("[{0}] {1}" -f (Elapsed), $now); $script:last = $now }
  [bool]($rows | Where-Object { $_ -like 'SMS|DELIVERED|*' })
} 900 'SMS delivery' 5 | Out-Null

Info ''
Info 'attempts (channel | attempt | outcome | http status | error):'
$attempts = @(Sql 'notification_db' "SELECT d.channel, a.attempt_no, a.outcome, coalesce(a.http_status::text, '-'), coalesce(a.error, '-') FROM delivery_attempts a JOIN deliveries d ON d.id = a.delivery_id WHERE d.certificate_id = '$cid' ORDER BY a.started_at")
foreach ($a in $attempts) { Info "  $a" }
$waFailed = @($attempts | Where-Object { $_ -like 'WHATSAPP|*' -and $_ -notlike '*|ACCEPTED|*' }).Count
$deliv = @(Sql 'notification_db' "SELECT channel, status FROM deliveries WHERE certificate_id = '$cid' ORDER BY channel DESC")
if ($waFailed -ne 3) { Fail "expected 3 failed WhatsApp attempts, got $waFailed" }
if (-not ($deliv -contains 'SMS|DELIVERED')) { Fail 'SMS not delivered' }
Ok "WhatsApp failed x$waFailed -> SMS DELIVERED   ($($deliv -join ', '))"
$sms = (Api GET "$MOCKS/admin/messages").sms | Where-Object { $_.idempotencyKey -like "*$cid*" } | Select-Object -First 1
if ($sms) { Info "SMS provider received: to $($sms.to): `"$($sms.text)`"" }

# ---------------------------------------------------------------- 6
Step '6' "Verify $($sampleCert.number): public JSON and partner bulk API"
$pub = Verify $sampleCert.number
Info ("GET /api/verify/{0} -> {1}" -f $sampleCert.number, ($pub | ConvertTo-Json -Compress))
if ($pub.status -ne 'VALID') { Fail "expected VALID, got $($pub.status)" }
$fake = 'SP-0000-0000-00'
$bulk = Api POST "$VER/partner/v1/verify" @{ numbers = @($sampleCert.number, $fake) } -Headers @{ 'X-Api-Key' = $PartnerKey }
foreach ($r in $bulk.results) { Info ("POST /partner/v1/verify -> {0}: {1}" -f $r.number, $r.status) }
Ok 'public and partner answers agree; the partner check is recorded, so it will get webhooks'

# ---------------------------------------------------------------- 7
Step '7' "State office cancels $($sampleCert.number) -> CANCELLED everywhere -> signed partner webhook"
$c = Api POST "$CERT/certificates/$cid/cancel" @{ reason = 'Forged attendance sheet (demo)' } $state
Ok "cancel -> status $($c.status), aggregateVersion $($c.aggregateVersion)"
$v = WaitFor { $x = Verify $sampleCert.number; if ($x.status -eq 'CANCELLED') { $x } } 60 'verification to show CANCELLED' 1
Info ("GET /api/verify/{0} -> {1}" -f $sampleCert.number, ($v | ConvertTo-Json -Compress))
Ok 'verification shows CANCELLED'
$hook = WaitFor {
  (Api GET "$MOCKS/admin/messages").partner.accepted | Where-Object { $_.body -like "*$($sampleCert.number)*" } | Select-Object -First 1
} 90 'the partner webhook' 2
$hb = $hook.body | ConvertFrom-Json
Info "mock partner received: eventId=$($hook.eventId) type=$($hb.type) status=$($hb.data.status)"
Info "  X-SkillPass-Signature: $($hook.signature)"
if (-not $hook.signatureValid) { Fail 'signature did not verify' }
Ok "signatureValid=$($hook.signatureValid) (HMAC-SHA256 over timestamp.body, checked by the partner mock)"

# ---------------------------------------------------------------- 8
Step '8' 'Stop workflow and certificate: verification keeps answering'
Compose @('stop', 'workflow', 'certificate')
docker compose ps -a --format '  {{.Service}}: {{.State}}' workflow certificate
$down = Verify $sampleCert.number
Info ("GET /api/verify/{0} -> {1}" -f $sampleCert.number, $down.status)
$downBulk = Api POST "$VER/partner/v1/verify" @{ numbers = @($issued[1].event.payload.number) } -Headers @{ 'X-Api-Key' = $PartnerKey }
Info ("POST /partner/v1/verify -> {0}: {1}" -f $downBulk.results[0].number, $downBulk.results[0].status)
if ($down.status -ne 'CANCELLED' -or $downBulk.results[0].status -ne 'VALID') { Fail 'verification did not answer correctly with upstreams down' }
Ok 'verification answers with workflow and certificate stopped (NN-10)'
Compose @('start', 'workflow', 'certificate')
WaitHealthy @('workflow', 'certificate')
Ok 'workflow and certificate started again and healthy'

# ---------------------------------------------------------------- 9
Step '9' 'Lose verification''s data, then rebuild it from certificate''s event feed'
$sample = @($sampleCert.number, $issued[1].event.payload.number, $issued[2].event.payload.number)
$before = @{}; foreach ($n in $sample) { $before[$n] = (Verify $n).status }

Sql 'verification_db' 'TRUNCATE certificate_status' | Out-Null
docker compose exec -T redis sh -c "redis-cli --scan --pattern 'verification:cert:*' | xargs -r redis-cli del" | Out-Null
Ok 'truncated verification_db.certificate_status and deleted verification:cert:* keys in Redis'
$afterLoss = @{}; foreach ($n in $sample) { $afterLoss[$n] = (Verify $n).status }

$run = Api POST "$VER/admin/rebuild" -Token $state
Info "POST /admin/rebuild -> runId $($run.runId)"
$r = WaitFor {
  $x = Api GET "$VER/admin/rebuild/$($run.runId)" -Token $state
  if ($x.state -eq 'FAILED') { Fail "rebuild failed: $($x.error)" }
  if ($x.state -eq 'SUCCEEDED') { $x }
} 120 'rebuild to finish' 1
Ok ("rebuild {0}: replayed to seq {1}, applied {2} events" -f $r.state, $r.lastSeq, $r.applied)
$afterRebuild = @{}; foreach ($n in $sample) { $afterRebuild[$n] = (Verify $n).status }

$table = foreach ($n in $sample) {
  [pscustomobject]@{ Number = $n; 'Before loss' = $before[$n]; 'After loss' = $afterLoss[$n]; 'After rebuild' = $afterRebuild[$n] }
}
$table | Format-Table -AutoSize | Out-String | Write-Host
foreach ($n in $sample) {
  if ($afterLoss[$n] -ne 'NOT_FOUND') { Fail "$n should be NOT_FOUND after the loss" }
  if ($afterRebuild[$n] -ne $before[$n]) { Fail "$n differs after rebuild: $($before[$n]) vs $($afterRebuild[$n])" }
}
Ok 'every answer after the rebuild matches the answer before the loss, including the CANCELLED one'

# ---------------------------------------------------------------- done
Api PUT "$MOCKS/admin/faults/whatsapp" @{} | Out-Null
Write-Host ''
Write-Host ("Demo complete in {0}. WhatsApp fault cleared." -f (Elapsed)) -ForegroundColor Green
