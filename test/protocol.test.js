'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const P = require('../shared/protocol');

const fx = (n) => fs.readFileSync(path.join(__dirname, 'fixtures', n));
const hex = (b) => b.toString('hex');

test('requests are byte-identical to the ones the vendor SDK sent (from capture)', () => {
  assert.equal(hex(P.buildRequest(1, P.CMD.CONNECT, 0, 0, 0)), '55aa010079195200000000000000e401');
  assert.equal(hex(P.buildRequest(1, P.CMD.CONNECT, 0, 0, 1)), '55aa010079195200000000000100e501');
  assert.equal(hex(P.buildRequest(1, P.CMD.DEVICE_LOCK)), '55aa010079190b010000000000009e01');
  assert.equal(hex(P.buildRequest(1, P.CMD.DEVICE_UNLOCK)), '55aa010079190c010000000000009f01');
  assert.equal(hex(P.buildRequest(1, P.CMD.READ_LOG)), '55aa0100791907010000000000009a01');
  assert.equal(hex(P.buildRequest(1, P.CMD.READ_LOG, 3963, 0, 1)), '55aa0100791907017b0f000001002502');
  assert.equal(hex(P.buildRequest(1, P.CMD.READ_LOG, 3964, 0, 1)), '55aa0100791907017c0f000001002602');
  assert.equal(hex(P.buildRequest(1, P.CMD.READ_USER_LIST)), '55aa010079191201000000000000a501');
  assert.equal(hex(P.buildRequest(1, P.CMD.READ_USER_LIST, 19, 0, 1)), '55aa010079191201130000000100b901');
});

test('PC acks are byte-identical to capture', () => {
  assert.equal(hex(P.buildPcAck(1, 1)), '5aa5010001000000' + '0101');
  assert.equal(hex(P.buildPcAck(1, 3963)), '5aa501007b0f0000' + '8a01');
  assert.equal(hex(P.buildPcAck(1, 3964)), '5aa501007c0f0000' + '8b01');
});

test('device ack and response frames from capture parse', () => {
  assert.deepEqual(P.parseAck(Buffer.from('5aa5010001000101', 'hex')), { devId: 1, seq: 1 });
  const r = P.parseResponse(Buffer.from('aa550100000001007b0f00008b01', 'hex'));
  assert.equal(r.value, 3963);
  assert.equal(r.status, 0);
  assert.throws(() => P.parseResponse(Buffer.from('aa550100000001007b0f00008b02', 'hex')), /checksum/);
});

test('log fixture: header, chunk checksums and 3963 records decode', () => {
  const buf = fx('log-read-3963.bin');
  const hdr = P.parseLogHeader(buf.subarray(0, 14));
  assert.equal(hdr.count, 3963);
  let pos = 14, remaining = hdr.count * P.LOG_RECORD_SIZE;
  const parts = [];
  while (remaining > 0) {
    const n = Math.min(P.CHUNK_DATA_MAX, remaining);
    parts.push(P.checkChunk(buf.subarray(pos, pos + 4), buf.subarray(pos + 4, pos + 4 + n), buf.subarray(pos + 4 + n, pos + 6 + n)));
    pos += n + 6; remaining -= n;
  }
  assert.equal(pos, buf.length, 'consumed the whole frame');
  const recs = P.decodeLogRecords(Buffer.concat(parts));
  assert.equal(recs.length, 3963);
  // First rows exactly as shown on screen by the vendor sample (user ID, time, method_status)
  const shown = [
    [1, '2025-09-05 15:19:10', 'FACE', 'DutyOff'],
    [1, '2025-09-05 15:24:27', 'FACE', 'DutyOff'],
    [1, '2025-09-05 15:28:40', 'FACE', 'DutyOff'],
    [1, '2026-07-09 15:03:54', 'FACE', 'DutyOff'],
    [3, '2026-07-09 15:15:38', 'FP', 'DutyOff'],
    [2, '2026-07-09 15:18:30', 'FP', 'DutyOff'],
    [3, '2026-07-09 15:20:46', 'FP', 'DutyOff'],
    [1, '2026-07-09 14:53:49', 'FACE', 'DutyOff'],
  ];
  shown.forEach(([uid, t, m, s], i) => {
    assert.equal(recs[i].userId, uid);
    assert.equal(recs[i].deviceTime, t);
    assert.equal(recs[i].verifyMethod, m);
    assert.equal(recs[i].status, s);
  });
  assert.equal(recs.at(-1).deviceTime, '2026-12-04 16:45:13');
});

test('user list fixture: 57 rows, 19 users, privilege byte matches the screen', () => {
  const buf = fx('user-list-57.bin');
  const data = P.checkChunk(buf.subarray(0, 4), buf.subarray(4, buf.length - 2), buf.subarray(buf.length - 2));
  const rows = P.decodeUserRows(data);
  assert.equal(rows.length, 57);
  assert.equal(new Set(rows.map((r) => r.userId)).size, 19);
  assert.deepEqual(rows.slice(0, 7).map((r) => r.backupNo), [0, 1, 2, 3, 11, 17, 50]); // user 1, as on screen
  assert.equal(rows[0].b6, 1); // user 1 privilege 1 on screen
  assert.equal(rows.find((r) => r.userId === 3).b6, 2); // user 3 privilege 2 on screen
  assert.equal(rows.find((r) => r.userId === 2).b6, 0); // user 2 privilege 0 on screen
});
