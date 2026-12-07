'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const P = require('../shared/protocol');
const { discover, candidateHosts, probeDevice, prefixOf } = require('../bridge/discover');
const { MockDevice } = require('./mock-device');

const records = () => {
  const buf = fs.readFileSync(path.join(__dirname, 'fixtures', 'log-read-3963.bin')); let pos = 14; const parts = [];
  for (let rem = 3963 * 12; rem > 0;) { const n = Math.min(1020, rem); parts.push(P.checkChunk(buf.subarray(pos, pos + 4), buf.subarray(pos + 4, pos + 4 + n), buf.subarray(pos + 4 + n, pos + 6 + n))); pos += n + 6; rem -= n; }
  return P.decodeLogRecords(Buffer.concat(parts));
};

test('candidate hosts: own /24 only, own address excluded, never larger than /24', () => {
  const hosts = candidateHosts({
    Ethernet: [{ family: 'IPv4', internal: false, address: '192.168.1.79', netmask: '255.255.255.0' }, { family: 'IPv6', internal: false, address: 'fe80::1', netmask: 'ffff::' }],
    Loopback: [{ family: 'IPv4', internal: true, address: '127.0.0.1', netmask: '255.0.0.0' }],
  });
  assert.equal(hosts.length, 253);
  assert.ok(hosts.includes('192.168.1.130') && hosts.includes('192.168.1.1') && !hosts.includes('192.168.1.79'));
  assert.ok(!hosts.includes('192.168.1.0') && !hosts.includes('192.168.1.255'));
  const big = candidateHosts({ E: [{ family: 'IPv4', internal: false, address: '10.20.30.40', netmask: '255.0.0.0' }] });
  assert.equal(big.length, 253, 'a /8 is still only scanned as a /24');
  assert.ok(big.every((h) => h.startsWith('10.20.30.')));
  const small = candidateHosts({ E: [{ family: 'IPv4', internal: false, address: '192.168.5.10', netmask: '255.255.255.192' }] });
  assert.equal(small.length, 61, 'a /26 is scanned as a /26 (62 usable minus our own address)');
  assert.equal(prefixOf('255.255.255.0'), 24);
});

test('discover finds the device, ignores closed hosts and lookalike services', async () => {
  const dev = new MockDevice({ records: records(), userRows: [] });
  const port = await dev.start(0);
  // a different service on an open port that does not speak the protocol
  const fake = net.createServer((s) => { s.on('data', () => s.write('HTTP/1.1 400 Bad Request\r\n\r\n')); s.on('error', () => {}); });
  await new Promise((r) => fake.listen(0, '127.0.0.2', r));
  const fakePort = fake.address().port;
  try {
    const found = await discover({ hosts: ['127.0.0.1', '127.0.0.3'], port, probeTimeoutMs: 1500, connectTimeoutMs: 300 });
    assert.deepEqual(found, [{ host: '127.0.0.1', port, records: 3963 }]);
    assert.equal(await probeDevice('127.0.0.2', { port: fakePort, timeoutMs: 800 }), null, 'a non-device service is not accepted');
    assert.equal(dev.locked, false, 'the probe leaves the device unlocked');
    // probe only sends lock, count, unlock
    assert.deepEqual(dev.log.map((l) => l.cmd.toString(16)), ['10b', '107', '10c']);
  } finally { fake.close(); dev.stop(); }
});

test('discover with nothing there returns an empty list quickly', async () => {
  const t0 = Date.now();
  const found = await discover({ hosts: ['127.0.0.1'], port: 1, connectTimeoutMs: 200 });
  assert.deepEqual(found, []);
  assert.ok(Date.now() - t0 < 2000);
});
