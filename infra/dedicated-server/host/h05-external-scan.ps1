# h05-external-scan.ps1 - closed-port scan of the public IPv4 and IPv6 addresses from OUTSIDE (N01-N08, DS04/DS05).
#
# Run from any machine that is NOT connected through WireGuard and has both IPv4 and IPv6 Internet:
#   pwsh -File h05-external-scan.ps1
# Expected: 80/443 open on the shared IPv4 and on the professional edge IPv6 /128 (since 2026-12-10,
# host/h11-ipv6-edge-ingress.sh); everything else closed/filtered on both families; the host and
# games IPv6 addresses expose nothing. Nothing here sends payload data: it only attempts a TCP
# handshake (connect scan) and an ICMP echo. -Ipv6Edge also fetches /healthz over IPv6 with full
# certificate validation (the gate before publishing or keeping AAAA records, N05).
param(
  [string]$PublicV4 = "65.108.38.218",
  [string]$EdgeV6 = "2a01:4f9:3080:344e::100",
  [string[]]$PublicV6 = @("2a01:4f9:3080:344e::2", "2a01:4f9:3080:344e::100", "2a01:4f9:3080:344e::200"),
  [string]$SiteHost = "godseye.lucasschimmel.fr",
  [switch]$Ipv6Edge,
  [int]$TimeoutMs = 2500
)

$ports = 22, 25, 53, 80, 111, 443, 2019, 3128, 4300, 4301, 5000, 5355, 5432, 5443, 6379, 8006, 8080, 8200, 8201, 8443, 30000
# Ports that MUST be open on the edge addresses (shared IPv4, professional IPv6) and nowhere else.
$expectedOpen = @{ "$PublicV4" = @(80, 443); "$EdgeV6" = @(80, 443) }

function Test-TcpPort([string]$Address, [int]$Port, [int]$Timeout) {
  $family = if ($Address.Contains(":")) { [System.Net.Sockets.AddressFamily]::InterNetworkV6 } else { [System.Net.Sockets.AddressFamily]::InterNetwork }
  $client = [System.Net.Sockets.TcpClient]::new($family)
  try {
    $task = $client.ConnectAsync($Address, $Port)
    if ($task.Wait($Timeout) -and $client.Connected) { return "open" }
    return "closed_or_filtered"
  } catch { return "closed_or_filtered" } finally { $client.Dispose() }
}

$failures = 0
foreach ($target in @($PublicV4) + $PublicV6) {
  $ping = Test-Connection -TargetName $target -Count 2 -TimeoutSeconds 2 -Quiet -ErrorAction SilentlyContinue
  Write-Output "TARGET $target icmp_echo=$ping"
  foreach ($port in $ports) {
    $state = Test-TcpPort $target $port $TimeoutMs
    $want = if ($expectedOpen.ContainsKey($target) -and $expectedOpen[$target] -contains $port) { "open" } else { "closed_or_filtered" }
    $verdict = if ($state -eq $want) { "PASS" } else { "FAIL"; $failures++ }
    Write-Output ("  tcp/{0,-5} {1,-18} expected={2,-18} {3}" -f $port, $state, $want, $verdict)
  }
}
if ($Ipv6Edge) {
  # Certificate, routing and listener over IPv6 without relying on DNS (the AAAA may not exist yet).
  $body = & curl.exe -6 -fsS -m 15 --resolve "${SiteHost}:443:[$EdgeV6]" "https://$SiteHost/healthz" 2>&1
  $verdict = if ("$body" -eq "godseye-edge-ok") { "PASS" } else { "FAIL"; $failures++ }
  Write-Output "IPV6_EDGE https://$SiteHost/healthz via [$EdgeV6] -> '$body' $verdict"
  $code = & curl.exe -6 -sS -m 15 -o NUL -w "%{http_code}" --resolve "${SiteHost}:80:[$EdgeV6]" "http://$SiteHost/"
  $verdict = if ($code -eq "308") { "PASS" } else { "FAIL"; $failures++ }
  Write-Output "IPV6_EDGE http redirect -> $code $verdict"
}
Write-Output "SCAN_FAILURES=$failures"
exit $failures
