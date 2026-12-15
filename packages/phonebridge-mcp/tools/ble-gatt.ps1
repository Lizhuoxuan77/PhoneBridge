# PhoneBridge BLE GATT reader (Windows PowerShell 5.1 + WinRT)
#
# Connects to the PhoneBridge phone by Bluetooth address and reads the GATT
# rendezvous characteristic (docs/protocol.md §7.1):
#   Service UUID        6e2f8a10-7b3c-4d5e-9f01-50484f4e454c
#   Characteristic UUID 6e2f8a11-7b3c-4d5e-9f01-50484f4e454c  (READ)
# Value is UTF-8 JSON written by the phone:
#   {"v":1,"ready":true,"goIp":"192.168.49.1","port":8787,
#    "ssid":"DIRECT-...","p2pDeviceName":"PhoneBridge","deviceName":"LMR-AL00"}
#
# stdout on success (one line):
#   {"event":"gatt","ok":true,"address":"...","info":{...}}
# stderr + non-zero exit on failure:
#   2 = init/type failure, 3 = device not found, 4 = GATT service/char missing,
#   5 = read failed, 6 = malformed value.
param(
    [Parameter(Mandatory = $true)]
    [string]$Address,
    [string]$ServiceUuid = '6e2f8a10-7b3c-4d5e-9f01-50484f4e454c',
    [string]$CharacteristicUuid = '6e2f8a11-7b3c-4d5e-9f01-50484f4e454c'
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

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
    $bleType = [Windows.Devices.Bluetooth.BluetoothLEDevice, Windows.Devices.Bluetooth, ContentType = WindowsRuntime]
    $cacheType = [Windows.Devices.Bluetooth.BluetoothCacheMode, Windows.Devices.Bluetooth, ContentType = WindowsRuntime]
    $svcResultType = [Windows.Devices.Bluetooth.GenericAttributeProfile.GattDeviceServicesResult, Windows.Devices.Bluetooth.GenericAttributeProfile, ContentType = WindowsRuntime]
    $chrResultType = [Windows.Devices.Bluetooth.GenericAttributeProfile.GattCharacteristicsResult, Windows.Devices.Bluetooth.GenericAttributeProfile, ContentType = WindowsRuntime]
    $readResultType = [Windows.Devices.Bluetooth.GenericAttributeProfile.GattReadResult, Windows.Devices.Bluetooth.GenericAttributeProfile, ContentType = WindowsRuntime]
} catch {
    Fail 2 ('GATT_INIT_FAILED: ' + $_.Exception.Message)
}

function Await-Operation($operation, [Type]$resultType) {
    $task = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($operation))
    $task.Wait(-1) | Out-Null
    return $task.Result
}

function Get-FirstItem($collection) {
    if ($null -eq $collection) { return $null }
    try { if ($collection.Count -gt 0) { return $collection.GetAt(0) } } catch { }
    try { foreach ($x in $collection) { return $x } } catch { }
    return $null
}

# --- parse address (decimal from ble-scan.ps1, or AA:BB:CC:DD:EE:FF) ---------
$addrUlong = [uint64]0
try {
    $a = $Address.Trim()
    if ($a -match '^(0x)?[0-9a-fA-F]{2}([:-][0-9a-fA-F]{2}){5}$') {
        $addrUlong = [Convert]::ToUInt64(($a -replace '^0x', '' -replace '[:-]', ''), 16)
    } elseif ($a -match '^\d+$') {
        $addrUlong = [Convert]::ToUInt64($a, 10)
    } else {
        throw "cannot parse address '$Address'"
    }
} catch {
    Fail 2 ('GATT_BAD_ADDRESS: ' + $_.Exception.Message)
}

# --- connect and read ---------------------------------------------------------
$device = $null
try {
    $op = $bleType::FromBluetoothAddressAsync([uint64]$addrUlong)
    $device = Await-Operation $op $bleType
} catch {
    Fail 3 ('GATT_CONNECT_FAILED: ' + $_.Exception.Message)
}
if ($null -eq $device) {
    Fail 3 'GATT_DEVICE_NOT_FOUND: BluetoothLEDevice.FromBluetoothAddressAsync returned null'
}

try {
    $opS = $device.GetGattServicesForUuidAsync([Guid]$ServiceUuid, $cacheType::Uncached)
    $svcRes = Await-Operation $opS $svcResultType
    if ($null -eq $svcRes -or [string]$svcRes.Status -ne 'Success') {
        $st = if ($svcRes) { [string]$svcRes.Status } else { 'null' }
        Fail 4 ("GATT_SERVICE_FAILED: status=$st (is the phone's BLE GATT service running?)")
    }
    $svc = Get-FirstItem $svcRes.Services
    if ($null -eq $svc) { Fail 4 'GATT_SERVICE_NOT_FOUND: rendezvous service UUID not found on the phone' }

    $opC = $svc.GetCharacteristicsForUuidAsync([Guid]$CharacteristicUuid, $cacheType::Uncached)
    $chrRes = Await-Operation $opC $chrResultType
    if ($null -eq $chrRes -or [string]$chrRes.Status -ne 'Success') {
        $st = if ($chrRes) { [string]$chrRes.Status } else { 'null' }
        Fail 4 ("GATT_CHARACTERISTIC_FAILED: status=$st")
    }
    $chr = Get-FirstItem $chrRes.Characteristics
    if ($null -eq $chr) { Fail 4 'GATT_CHARACTERISTIC_NOT_FOUND: info characteristic UUID not found' }

    $opR = $chr.ReadValueAsync($cacheType::Uncached)
    $readRes = Await-Operation $opR $readResultType
    if ($null -eq $readRes -or [string]$readRes.Status -ne 'Success') {
        $st = if ($readRes) { [string]$readRes.Status } else { 'null' }
        Fail 5 ("GATT_READ_FAILED: status=$st")
    }

    $buf = $readRes.Value
    $bytes = New-Object byte[] $buf.Length
    [System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeBufferExtensions]::CopyTo($buf, $bytes)
    $text = [System.Text.Encoding]::UTF8.GetString($bytes).Trim()
    try {
        $info = $text | ConvertFrom-Json
    } catch {
        Fail 6 ('GATT_BAD_VALUE: characteristic is not JSON (' + $text.Length + ' bytes)')
    }
    $out = [ordered]@{ event = 'gatt'; ok = $true; address = $Address; info = $info }
    [Console]::Out.WriteLine(($out | ConvertTo-Json -Compress -Depth 6))
    [Console]::Out.Flush()
    exit 0
} catch {
    Fail 5 ('GATT_READ_EXCEPTION: ' + $_.Exception.Message)
} finally {
    try { ([System.IDisposable]$device).Dispose() } catch { }
}
