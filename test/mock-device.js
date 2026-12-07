'use strict';
// A fake T304F that speaks the protocol observed in the capture. For tests and demos only.
// Run standalone:  node test/mock-device.js [port]   (default 15005, loads the real captured log as seed data)
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const P = require('../shared/protocol');

const EPOCH = Date.UTC(2000, 0, 1);
const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };

const frame = (parts) => { const b = Buffer.concat(parts); return Buffer.concat([b, u16(P.csum16(b))]); };
const devAck = (devId, seq = 1) => frame([Buffer.from([0x5a, 0xa5]), u16(devId), u16(seq)]);
const devResp = (devId, value, status = 0, flag = 1) => {
  const v = Buffer.alloc(4); v.writeUInt32LE(value);
  return frame([Buffer.from([0xaa, 0x55]), u16(devId), u16(status), u16(flag), v]);
};
const chunks = (devId, data) => {
  const out = [];
  for (let i = 0; i < data.length; i += P.CHUNK_DATA_MAX) {
    const d = data.subarray(i, i + P.CHUNK_DATA_MAX);
    out.push(frame([Buffer.from([0x5a, 0xa5]), u16(devId), d]));
  }
  return Buffer.concat(out);
};

const encodeRecord = ({ userId, deviceTime, flags }) => {
  const b = Buffer.alloc(12);
  b.writeUInt32LE(Math.round((Date.parse(deviceTime.replace(' ', 'T') + 'Z') - EPOCH) / 1000), 0);
  b.writeUInt32LE(userId, 4);
  b.writeUInt32LE(flags >>> 0, 8);
  return b;
};

class MockDevice {
  // Behaves like the real device (seen in captures): for the log stream request it sends only the 8-byte ack, then WAITS
  // for the PC's ack(seq 1); only then does it send the 14-byte response and the data. If the ack does not arrive within
  // ackTimeoutMs (real device: ~5 s) it answers with a failure response: flag 0, value 0.
  constructor({ devId = 1, records = [], userRows = [], ackTimeoutMs = 600 } = {}) {
    this.ackTimeoutMs = ackTimeoutMs;
    this.devId = devId; this.records = records.slice(); this.userRows = userRows.slice();
    this.log = []; // every request command seen, for assertions
    this.locked = false;
  }

  addPunch(userId, deviceTime, flags = 0xffff8011) { this.records.push({ userId, deviceTime, flags }); }

  start(port = 0) {
    this.server = net.createServer((s) => this._onConn(s));
    return new Promise((res) => this.server.listen(port, '127.0.0.1', () => res(this.server.address().port)));
  }

  stop() { this.server.close(); for (const s of this.server._conns || []) s.destroy(); }

  _onConn(s) {
    this.server._conns = this.server._conns || new Set();
    this.server._conns.add(s); s.on('close', () => this.server._conns.delete(s));
    let buf = Buffer.alloc(0);
    s.on('error', () => {});
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length >= 16 && buf[0] === 0x55 && buf[1] === 0xaa) { this._onRequest(s, buf.subarray(0, 16)); buf = buf.subarray(16); }
        else if (buf.length >= 10 && buf[0] === 0x5a && buf[1] === 0xa5) { this._onPcAck(s, buf.subarray(0, 10)); buf = buf.subarray(10); }
        else break;
      }
    });
  }

  _onRequest(s, b) {
    const cmd = b.readUInt16LE(6), p1 = b.readUInt16LE(8), p3 = b.readUInt16LE(12);
    this.log.push({ cmd, p1, p3 });
    s.write(devAck(this.devId));
    switch (cmd) {
      case P.CMD.CONNECT: s.write(devResp(this.devId, 0x23600)); break;
      case P.CMD.DEVICE_LOCK: this.locked = true; s.write(devResp(this.devId, 0)); break;
      case P.CMD.DEVICE_UNLOCK: this.locked = false; s.write(devResp(this.devId, 0)); break;
      case P.CMD.READ_LOG:
        if (p3 !== 1) { s.write(devResp(this.devId, this.records.length)); break; }
        // stream request: ack already sent above; now wait for the PC's ack(1)
        s._pending = { kind: 'log', count: this.records.length };
        s._pendingTimer = setTimeout(() => { if (s._pending) { s._pending = null; if (!s.destroyed) s.write(devResp(this.devId, 0, 0, 0)); } }, this.ackTimeoutMs);
        break;
      case P.CMD.READ_USER_LIST:
        if (p3 === 0) s.write(devResp(this.devId, new Set(this.userRows.map((r) => r.userId)).size));
        else {
          s.write(devResp(this.devId, this.userRows.length));
          const data = Buffer.concat(this.userRows.map((r) => { const x = Buffer.alloc(8); x.writeUInt32LE(r.userId); x[4] = r.machineNo ?? 1; x[5] = r.backupNo ?? 0; x[6] = r.b6 ?? 0; x[7] = r.b7 ?? 0; return x; }));
          s.write(chunks(this.devId, data));
        }
        break;
      default: s.write(devResp(this.devId, 0, 0xffff)); // unknown command -> error status
    }
  }

  _onPcAck(s, b) {
    const seq = b.readUInt16LE(4);
    if (seq === 1 && s._pending?.kind === 'log') {
      clearTimeout(s._pendingTimer);
      const count = s._pending.count;
      const data = Buffer.concat(this.records.slice(0, count).map(encodeRecord));
      const hdr = frame([Buffer.from([0xa5, 0x5a]), u16(this.devId), (() => { const c = Buffer.alloc(8); c.writeUInt32LE(count); return c; })()]);
      s.write(Buffer.concat([devResp(this.devId, count), hdr, chunks(this.devId, data)]));
      s._pending = null;
    } else {
      s.write(devResp(this.devId, 0)); // reply to the final ack
    }
  }
}

if (require.main === module) {
  const port = Number(process.argv[2] || 15005);
  const buf = fs.readFileSync(path.join(__dirname, 'fixtures', 'log-read-3963.bin'));
  let pos = 14, parts = [];
  for (let remaining = P.parseLogHeader(buf.subarray(0, 14)).count * 12; remaining > 0;) {
    const n = Math.min(1020, remaining);
    parts.push(P.checkChunk(buf.subarray(pos, pos + 4), buf.subarray(pos + 4, pos + 4 + n), buf.subarray(pos + 4 + n, pos + 6 + n)));
    pos += n + 6; remaining -= n;
  }
  const records = P.decodeLogRecords(Buffer.concat(parts));
  const ub = fs.readFileSync(path.join(__dirname, 'fixtures', 'user-list-57.bin'));
  const userRows = P.decodeUserRows(ub.subarray(4, ub.length - 2));
  const dev = new MockDevice({ records, userRows });
  dev.start(port).then((p) => {
    console.log(`mock device on 127.0.0.1:${p} with ${records.length} records, ${userRows.length} user rows`);
    // every 20 s a new punch appears, so live sync can be watched
    setInterval(() => { const u = 1 + Math.floor(Math.random() * 19); const t = new Date().toISOString().replace('T', ' ').slice(0, 19); dev.addPunch(u, t); console.log('new punch', u, t); }, 20000);
  });
}

module.exports = { MockDevice };
