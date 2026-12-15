// Fake Wi-Fi Direct helper for smoke tests: emulates tools/wifidirect.ps1 -Action join.
// Usage: node fake-p2p-helper.mjs <port> [host]
// phonebridge-mcp appends its own flags after these arguments, so only parse the leading ones.
// Prints one "joined" JSON line and stays alive holding the "connection" until killed.
const port = Number(process.argv[2] ?? 8787);
const maybeHost = process.argv[3] ?? "";
const host = /^\d{1,3}(\.\d{1,3}){3}$/.test(maybeHost) ? maybeHost : "127.0.0.1";
console.log(
  JSON.stringify({
    event: "joined",
    goIp: host,
    pcIp: host,
    port,
    deviceName: "PhoneBridge-Smoke",
    networkName: "DIRECT-PL-smoke",
  }),
);
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
setInterval(() => {}, 1000);
