'use strict';
// Finds the attendance device on the local network so nobody has to type an IP address.
//   1. take the /24 (or smaller) subnet of each of this PC's IPv4 networks (never larger: at most 254 addresses each)
//   2. try a plain TCP connect to port 5005 on every address (no data sent)
//   3. on hosts where the port is open, run the same read-only "count" request the bridge always uses (lock, count, unlock).
//      A host that does not answer like a T304F is ignored.
const net = require('node:net');
const os = require('node:os');
const { DeviceClient } = require('./device');

const ipToInt = (ip) => ip.split('.').reduce((a, o) => (a * 256) + Number(o), 0);
const intToIp = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
const prefixOf = (mask) => ipToInt(mask).toString(2).replace(/0/g, '').length;

// Candidate hosts for this PC's networks. `ifaces` is injectable for tests.
const candidateHosts = (ifaces = os.networkInterfaces()) => {
  const own = new Set(); const hosts = new Set();
  for (const list of Object.values(ifaces)) {
    for (const i of list || []) {
      if (i.family !== 'IPv4' || i.internal) continue;
      own.add(i.address);
      const prefix = Math.max(prefixOf(i.netmask), 24); // never scan more than a /24
      const size = 2 ** (32 - prefix);
      const base = (ipToInt(i.address) >>> 0) - ((ipToInt(i.address) >>> 0) % size);
      for (let n = 1; n < size - 1; n++) hosts.add(intToIp(base + n));
    }
  }
  for (const a of own) hosts.delete(a);
  return [...hosts];
};

const portOpen = (host, port, timeoutMs) => new Promise((resolve) => {
  const s = net.connect({ host, port });
  const done = (ok) => { s.destroy(); resolve(ok); };
  s.setTimeout(timeoutMs, () => done(false));
  s.once('connect', () => done(true));
  s.once('error', () => done(false));
});

// Confirms a host really is the device. Returns the stored record count, or null.
const probeDevice = async (host, { port = 5005, devId = 1, timeoutMs = 4000 } = {}) => {
  const c = new DeviceClient({ host, port, devId, timeoutMs });
  try { await c.connect(); return await c.getLogCount({ lock: true }); }
  catch { return null; }
  finally { c.close(); }
};

const discover = async ({ hosts = candidateHosts(), port = 5005, devId = 1, concurrency = 64, connectTimeoutMs = 700, probeTimeoutMs = 4000, log = () => {} } = {}) => {
  const open = []; let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, hosts.length) }, async () => {
    while (next < hosts.length) { const h = hosts[next++]; if (await portOpen(h, port, connectTimeoutMs)) open.push(h); }
  }));
  log(`scan: ${hosts.length} addresses checked, ${open.length} with port ${port} open`);
  const found = [];
  for (const host of open.sort()) {
    const count = await probeDevice(host, { port, devId, timeoutMs: probeTimeoutMs });
    if (count !== null) found.push({ host, port, records: count });
  }
  return found;
};

module.exports = { discover, candidateHosts, probeDevice, portOpen, prefixOf };
