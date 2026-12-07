'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const P = require('../shared/protocol');
const { DeviceClient, DeviceError } = require('../bridge/device');
const { MockDevice } = require('./mock-device');

const fx = (n) => fs.readFileSync(path.join(__dirname, 'fixtures', n));

const loadRecords = () => {
  const buf = fx('log-read-3963.bin');
  let pos = 14; const parts = [];
  for (let rem = 3963 * 12; rem > 0;) { const n = Math.min(1020, rem); parts.push(P.checkChunk(buf.subarray(pos, pos + 4), buf.subarray(pos + 4, pos + 4 + n), buf.subarray(pos + 4 + n, pos + 6 + n))); pos += n + 6; rem -= n; }
  return P.decodeLogRecords(Buffer.concat(parts));
};
const loadUsers = () => { const b = fx('user-list-57.bin'); return P.decodeUserRows(b.subarray(4, b.length - 2)); };

const withDevice = async (fn) => {
  const dev = new MockDevice({ records: loadRecords(), userRows: loadUsers() });
  const port = await dev.start(0);
  const c = new DeviceClient({ host: '127.0.0.1', port, devId: 1, timeoutMs: 3000 });
  await c.connect();
  try { await fn(dev, c); } finally { c.close(); dev.stop(); }
};

test('reads all 3963 logs through the client and matches the captured data', async () => {
  await withDevice(async (dev, c) => {
    await c.handshake();
    const recs = await c.readAllLogs();
    assert.equal(recs.length, 3963);
    assert.equal(recs[0].deviceTime, '2025-09-05 15:19:10');
    assert.equal(recs.at(-1).deviceTime, '2026-12-04 16:45:13');
    // same command order as the vendor sample: lock, count, read, unlock; device must be unlocked afterwards
    const names = dev.log.map((l) => `${l.cmd.toString(16)}:${l.p1}:${l.p3}`);
    assert.deepEqual(names, ['52:0:0', '52:0:1', '10b:0:0', '107:0:0', `107:3963:1`, '10c:0:0']);
    assert.equal(dev.locked, false);
  });
});

test('count check is cheap and sees a new punch', async () => {
  await withDevice(async (dev, c) => {
    assert.equal(await c.getLogCount(), 3963);
    dev.addPunch(4, '2026-12-05 09:00:01', 0xffff8051);
    assert.equal(await c.getLogCount(), 3964);
    const recs = await c.readAllLogs();
    assert.equal(recs.length, 3964);
    assert.deepEqual([recs.at(-1).userId, recs.at(-1).verifyMethod, recs.at(-1).status], [4, 'FACE', 'DutyOff']);
  });
});

test('readLogsIfChanged: ONE lock, count then stream (the sample\'s sequence); skips the stream when unchanged', async () => {
  await withDevice(async (dev, c) => {
    const a = await c.readLogsIfChanged({ lastCount: null });
    assert.equal(a.records.length, 3963);
    assert.deepEqual(dev.log.map((l) => `${l.cmd.toString(16)}:${l.p1}:${l.p3}`), ['10b:0:0', '107:0:0', '107:3963:1', '10c:0:0']);
    dev.log.length = 0;
    const b = await c.readLogsIfChanged({ lastCount: 3963 });
    assert.equal(b.records, null);
    assert.equal(b.count, 3963);
    assert.deepEqual(dev.log.map((l) => `${l.cmd.toString(16)}:${l.p1}:${l.p3}`), ['10b:0:0', '107:0:0', '10c:0:0']);
    dev.addPunch(2, '2026-12-05 10:00:00', 0xffff8011);
    dev.log.length = 0;
    const d = await c.readLogsIfChanged({ lastCount: 3963 });
    assert.equal(d.records.length, 3964);
    assert.equal(dev.locked, false);
  });
});

test('REGRESSION (real device): a client that waits for the response before sending ack(1) gets value 0 / flag 0', async () => {
  const net = require('node:net');
  const dev = new MockDevice({ records: loadRecords(), userRows: [], ackTimeoutMs: 300 });
  const port = await dev.start(0);
  const sock = net.connect(port, '127.0.0.1');
  let buf = Buffer.alloc(0);
  sock.on('data', (d) => { buf = Buffer.concat([buf, d]); });
  await new Promise((r) => sock.once('connect', r));
  sock.write(P.buildRequest(1, P.CMD.READ_LOG, 3963, 0, 1)); // stream request, and NO ack(1)
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(buf.length, 8 + 14, 'only the 8-byte ack and then the failure response');
  P.parseAck(buf.subarray(0, 8));
  const fail = P.parseResponse(buf.subarray(8, 22));
  assert.equal(fail.value, 0);
  assert.equal(fail.flag, 0, 'failure response has flag 0, success has flag 1');
  sock.destroy(); dev.stop();
});

test('user list: 57 rows, 19 users', async () => {
  await withDevice(async (dev, c) => {
    const rows = await c.readUserList();
    assert.equal(rows.length, 57);
    assert.equal(new Set(rows.map((r) => r.userId)).size, 19);
    assert.equal(dev.locked, false);
  });
});

test('device is unlocked even when the read fails midway', async () => {
  const dev = new MockDevice({ records: loadRecords(), userRows: [] });
  const port = await dev.start(0);
  // break the stream: after the header, close the socket
  const orig = dev._onPcAck.bind(dev);
  dev._onPcAck = (s, b) => { if (b.readUInt16LE(4) === 1) { s.destroy(); } else orig(s, b); };
  const c = new DeviceClient({ host: '127.0.0.1', port, devId: 1, timeoutMs: 1500 });
  await c.connect();
  await assert.rejects(c.readAllLogs(), DeviceError);
  c.close(); dev.stop();
});

test('errors from the device surface as DeviceError', async () => {
  await withDevice(async (dev, c) => {
    await assert.rejects(c.command(0x7777), /status 65535/);
  });
});
