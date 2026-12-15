// Fake BLE scanner helper for smoke tests: prints one PhoneBridge advert line.
// Usage: node fake-ble-scanner.mjs <port> [ip] [rssi] [--p2p]
const port = Number(process.argv[2] ?? 8787);
const ip = process.argv[3] ?? "127.0.0.1";
const rssi = Number(process.argv[4] ?? -55);
const p2p = process.argv.includes("--p2p");
console.log(
  JSON.stringify({
    address: "aa:bb:cc:dd:ee:ff",
    rssi,
    port,
    ip,
    idHash: "deadbeef",
    p2p,
  }),
);
