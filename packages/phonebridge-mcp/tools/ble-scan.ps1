# PhoneBridge BLE advert scanner (Windows PowerShell 5.1 + WinRT)
#
# Prints one JSON line per PhoneBridge advertisement seen within -TimeoutMs:
#   {"address":"...","rssi":-60,"port":8787,"ip":"192.168.43.1","idHash":"1a2b3c4d","p2p":true}
# "address" is the Bluetooth address (decimal, used by ble-gatt.ps1);
# "p2p" mirrors flags bit1: the phone's GATT rendezvous info is ready.
#
# Exit codes: 0 = scan ok (possibly zero lines), 2 = init/start failed,
#             3 = watcher aborted (no usable Bluetooth radio, or BLE scanning disabled).
#
# Notes: Windows PowerShell 5.1 cannot name generic WinRT delegate types, but it
# converts a scriptblock passed directly to add_Received(...) into the right
# TypedEventHandler, which is what this helper relies on.
param([int]$TimeoutMs = 4000)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$lines = New-Object 'System.Collections.Concurrent.ConcurrentQueue[string]'

try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $watcher = [Activator]::CreateInstance(
        [Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcher, Windows.Devices.Bluetooth.Advertisement, ContentType = WindowsRuntime])
    $watcher.ScanningMode = [Windows.Devices.Bluetooth.Advertisement.BluetoothLEScanningMode, Windows.Devices.Bluetooth.Advertisement, ContentType = WindowsRuntime]::Active

    $watcher.add_Received({
        param($sender, $e)
        try {
            $ad = $e.Advertisement
            if ($null -eq $ad) { return }
            $mds = $ad.ManufacturerData
            if ($null -eq $mds) { return }
            foreach ($md in $mds) {
                if ($md.CompanyId -ne 65535) { continue }
                $ib = $md.Data
                if ($null -eq $ib -or $ib.Length -lt 14) { continue }
                $bytes = New-Object byte[] $ib.Length
                [System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeBufferExtensions]::CopyTo($ib, $bytes)
                if ($bytes[0] -ne 0x50 -or $bytes[1] -ne 0x4C -or $bytes[2] -ne 1) { continue }
                $hasIp = (($bytes[3] -band 1) -ne 0)
                $p2pFlag = (($bytes[3] -band 2) -ne 0)
                $port = [int]$bytes[4] + ([int]$bytes[5] * 256)
                $ip = ''
                if ($hasIp) { $ip = '{0}.{1}.{2}.{3}' -f $bytes[6], $bytes[7], $bytes[8], $bytes[9] }
                $hash = ''
                foreach ($i in 10..13) { $hash += $bytes[$i].ToString('x2') }
                $line = '{{"address":"{0}","rssi":{1},"port":{2},"ip":"{3}","idHash":"{4}","p2p":{5}}}' -f $e.BluetoothAddress, $e.RawSignalStrengthInDBm, $port, $ip, $hash, $p2pFlag.ToString().ToLower()
                $lines.Enqueue($line)
            }
        } catch { }
    })
} catch {
    [Console]::Error.WriteLine('BLE_HELPER_INIT_FAILED: ' + $_.Exception.Message)
    exit 2
}

try {
    $watcher.Start()
} catch {
    [Console]::Error.WriteLine('BLE_START_FAILED: ' + $_.Exception.Message)
    exit 2
}

# No usable radio: fail fast instead of waiting out the scan window.
$immediate = ''
try { $immediate = $watcher.Status.ToString() } catch { }
if ($immediate -eq 'Aborted') {
    [Console]::Error.WriteLine('BLE_WATCHER_ABORTED: no usable Bluetooth radio, or BLE scanning is disabled')
    exit 3
}

Start-Sleep -Milliseconds $TimeoutMs

$status = 'Unknown'
try { $status = $watcher.Status.ToString() } catch { }
try { $watcher.Stop() } catch { }

if ($status -eq 'Aborted' -and $lines.Count -eq 0) {
    [Console]::Error.WriteLine('BLE_WATCHER_ABORTED: no usable Bluetooth radio, or BLE scanning is disabled')
    exit 3
}

$seen = New-Object 'System.Collections.Generic.HashSet[string]'
foreach ($l in $lines.ToArray()) {
    if ($seen.Add($l)) { [Console]::Out.WriteLine($l) }
}
exit 0
