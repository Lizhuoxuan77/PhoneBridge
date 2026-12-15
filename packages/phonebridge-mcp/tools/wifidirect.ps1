# PhoneBridge Wi-Fi Direct helper (Windows PowerShell 5.1 + WinRT WiFiDirectDevice)
#
# Lets this PC join the Wi-Fi Direct (P2P) group that the PhoneBridge Android app
# creates, so the phone and PC do NOT need to share a Wi-Fi network.
#
# Actions:
#   check  -> {"event":"check","supported":true,"adapters":[...]}            (no scan)
#   list   -> one {"event":"device","id":"...","name":"..."} line per nearby P2P device
#   join   -> {"event":"joined","goIp":"192.168.49.1","pcIp":"192.168.49.x",
#              "port":8787,"deviceName":"...","networkName":"..."}
#             then stays alive holding the connection; prints {"event":"disconnected"}
#             and exits 1 when the link drops, and exits when -ParentPid is gone.
#
# Device selection for join: a P2P device whose name contains -DeviceName
# (default "PhoneBridge"); otherwise the only device found, if there is exactly one.
#
# Exit codes: 0 ok, 2 init/discovery failed, 3 no Wi-Fi Direct adapter,
#             4 join failed, 5 no matching P2P device, 6 join timed out.
#
# Notes: Windows PowerShell 5.1 cannot name generic WinRT interfaces directly;
# the Await-Operation helper below calls System.WindowsRuntimeSystemExtensions.AsTask<T>
# through reflection, the standard PowerShell 5.1 WinRT pattern.
param(
    [ValidateSet('check', 'list', 'join')]
    [string]$Action = 'check',
    [string]$DeviceName = 'PhoneBridge',
    [int]$TimeoutMs = 12000,
    [int]$ParentPid = 0
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

function Write-Event([hashtable]$payload) {
    [Console]::Out.WriteLine(($payload | ConvertTo-Json -Compress -Depth 4))
    try { [Console]::Out.Flush() } catch { }
}

function Fail([int]$code, [string]$message) {
    [Console]::Error.WriteLine($message)
    exit $code
}

# --- WinRT bootstrap ---------------------------------------------------------
$asTaskGeneric = $null
try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
            $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
        })[0]
    if ($null -eq $asTaskGeneric) { throw 'AsTask(IAsyncOperation<T>) not found' }
    $wfdType = [Windows.Devices.WiFiDirect.WiFiDirectDevice, Windows.Devices.WiFiDirect, ContentType = WindowsRuntime]
    $diType = [Windows.Devices.Enumeration.DeviceInformation, Windows.Devices.Enumeration, ContentType = WindowsRuntime]
    $collectionType = [Windows.Devices.Enumeration.DeviceInformationCollection, Windows.Devices.Enumeration, ContentType = WindowsRuntime]
    $selector = $wfdType::GetDeviceSelector()
} catch {
    Fail 2 ('P2P_INIT_FAILED: ' + $_.Exception.Message)
}

function Await-Operation($operation, [Type]$resultType) {
    $task = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($operation))
    $task.Wait(-1) | Out-Null
    return $task.Result
}

function Get-P2pAdapters {
    try {
        return @(Get-NetAdapter -IncludeHidden -ErrorAction Stop | Where-Object { $_.InterfaceDescription -like '*Wi-Fi Direct*' })
    } catch {
        return @()
    }
}

function Get-P2pLocalIPv4 {
    $out = New-Object 'System.Collections.Generic.List[string]'
    try {
        foreach ($nif in [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
            if ([string]$nif.OperationalStatus -ne 'Up') { continue }
            if (([string]$nif.Description) -notmatch 'Wi-Fi Direct') { continue }
            foreach ($ua in $nif.GetIPProperties().UnicastAddresses) {
                if ($ua.Address.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork) {
                    $ip = $ua.Address.IPAddressToString
                    if ($ip -notlike '169.254.*' -and -not $out.Contains($ip)) { $out.Add($ip) }
                }
            }
        }
    } catch { }
    return @($out.ToArray())
}

function Get-P2pGatewayIPv4 {
    try {
        foreach ($nif in [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
            if ([string]$nif.OperationalStatus -ne 'Up') { continue }
            if (([string]$nif.Description) -notmatch 'Wi-Fi Direct') { continue }
            foreach ($gw in $nif.GetIPProperties().GatewayAddresses) {
                $a = $gw.Address
                if ($a -and $a.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork) { return $a.IPAddressToString }
            }
        }
    } catch { }
    return $null
}

function Get-Devices {
    try {
        $op = $diType::FindAllAsync($selector)
        $items = Await-Operation $op $collectionType
        return @($items | Where-Object { $null -ne $_ })
    } catch {
        Fail 2 ('P2P_DISCOVERY_FAILED: ' + $_.Exception.Message)
    }
}

# --- check -------------------------------------------------------------------
if ($Action -eq 'check') {
    $adapters = Get-P2pAdapters
    $names = @($adapters | ForEach-Object { [string]$_.InterfaceDescription + ' [' + [string]$_.Status + ']' })
    if ($adapters.Count -eq 0) {
        Write-Event @{ event = 'check'; supported = $false; adapters = $names; note = 'no Microsoft Wi-Fi Direct Virtual Adapter: driver does not expose Wi-Fi Direct' }
        exit 3
    }
    Write-Event @{ event = 'check'; supported = $true; adapters = $names }
    exit 0
}

# --- list --------------------------------------------------------------------
if ($Action -eq 'list') {
    $devices = Get-Devices
    foreach ($d in $devices) {
        Write-Event @{ event = 'device'; id = [string]$d.Id; name = [string]$d.Name }
    }
    exit 0
}

# --- join --------------------------------------------------------------------
$adapters = Get-P2pAdapters
if ($adapters.Count -eq 0) {
    Fail 3 'P2P_UNSUPPORTED: no Wi-Fi Direct virtual adapter found (adapter driver does not support Wi-Fi Direct)'
}

$devices = Get-Devices
if ($devices.Count -eq 0) {
    Fail 5 'P2P_NO_DEVICE: no Wi-Fi Direct device found nearby (is Wi-Fi P2P enabled in the PhoneBridge app on the phone?)'
}

$target = $null
if ($DeviceName -and $DeviceName -ne '*') {
    $matched = @($devices | Where-Object { ([string]$_.Name) -like "*$DeviceName*" })
    if ($matched.Count -gt 0) { $target = $matched[0] }
}
if ($null -eq $target) {
    if ($devices.Count -eq 1) {
        $target = $devices[0]
    } else {
        $names = ($devices | ForEach-Object { [string]$_.Name }) -join ', '
        Fail 5 ("P2P_NO_MATCH: no device name matches '$DeviceName' among: " + $names)
    }
}

$device = $null
try {
    $op = $wfdType::FromIdAsync([string]$target.Id)
    $device = Await-Operation $op $wfdType
} catch {
    Fail 4 ('P2P_JOIN_FAILED: ' + $_.Exception.Message)
}
if ($null -eq $device) {
    Fail 4 'P2P_JOIN_FAILED: FromIdAsync returned null (the phone refused the P2P join, or the adapter failed to associate)'
}

# Wait for the P2P interface to come up (DHCP lease from the Android group owner).
$deadline = (Get-Date).AddMilliseconds([Math]::Max(1000, $TimeoutMs))
$localIps = @()
$goIp = $null
$status = ''
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 300
    try { $status = [string]$device.ConnectionStatus } catch { $status = 'Disconnected' }
    $candidate = $null
    try {
        $pairs = $device.GetConnectionEndpointPairs()
        if ($null -ne $pairs) {
            foreach ($p in $pairs) {
                try {
                    $rn = [string]$p.RemoteHostName.DisplayName
                    if ($rn -match '^\d{1,3}(\.\d{1,3}){3}$' -and $rn -notlike '0.*') { $candidate = $rn }
                } catch { }
            }
        }
    } catch { }
    if (-not $candidate) {
        $gw = Get-P2pGatewayIPv4
        if ($gw) { $candidate = $gw }
    }
    $localIps = @(Get-P2pLocalIPv4)
    if ($status -eq 'Connected' -and $localIps.Count -gt 0) {
        if ($candidate) { $goIp = $candidate }
        break
    }
}
if ($status -ne 'Connected' -or $localIps.Count -eq 0) {
    try { ([System.IDisposable]$device).Dispose() } catch { }
    Fail 6 ("P2P_JOIN_TIMEOUT: connection not established (status=$status, localIp=" + ($localIps -join ',') + ")")
}
if (-not $goIp) { $goIp = '192.168.49.1' }

$deviceNameFound = ''
try { $deviceNameFound = [string]$target.Name } catch { }
Write-Event @{
    event       = 'joined'
    goIp        = $goIp
    pcIp        = [string]$localIps[0]
    port        = 8787
    deviceName  = $deviceNameFound
    networkName = ''
}

# Hold the P2P connection for as long as the caller (phonebridge-mcp) is alive.
while ($true) {
    Start-Sleep -Milliseconds 500
    try { $status = [string]$device.ConnectionStatus } catch { $status = 'Disconnected' }
    if ($status -ne 'Connected') {
        Write-Event @{ event = 'disconnected'; reason = 'connection-status-' + $status }
        try { ([System.IDisposable]$device).Dispose() } catch { }
        exit 1
    }
    if ($ParentPid -gt 0) {
        $parent = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue
        if ($null -eq $parent) { break }
    }
}

try { ([System.IDisposable]$device).Dispose() } catch { }
exit 0
