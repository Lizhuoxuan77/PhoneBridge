// Fake BLE GATT reader for smoke tests: emulates tools/ble-gatt.ps1.
// Usage: node fake-gatt-helper.mjs <port> [ready|notready] [p2pDeviceName]
// phonebridge-mcp appends "-Address <addr>" after these leading arguments.
const port = Number(process.argv[2] ?? 8787);
const ready = process.argv[3] !== "notready";
const p2pDeviceName = process.argv[4] ?? "PhoneBridge-Smoke";
const info = ready
  ? {
      v: 1,
      ready: true,
      goIp: "127.0.0.1",
      port,
      ssid: "DIRECT-PL-smoke",
      p2pDeviceName,
      deviceName: "Smoke Phone",
    }
  : { v: 1, ready: false, port, deviceName: "Smoke Phone" };
console.log(JSON.stringify({ event: "gatt", ok: true, address: "aa:bb:cc:dd:ee:ff", info }));
