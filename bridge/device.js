'use strict';
// TCP client for the realtime T304F MINI. READ-ONLY: only the commands listed in shared/protocol.js are ever sent.
// There is deliberately no code path for deleting, clearing, enrolling or setting anything on the device.
const net = require('node:net');
const P = require('../shared/protocol');

class DeviceError extends Error {}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class DeviceClient {
  constructor({ host, port = 5005, devId = 1, timeoutMs = 8000, streamDelayMs = 250 }) {
    this.host = host; this.port = port; this.devId = devId; this.timeoutMs = timeoutMs; this.streamDelayMs = streamDelayMs;
    this.sock = null; this.buf = Buffer.alloc(0); this.waiter = null; this.closedErr = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const s = net.connect({ host: this.host, port: this.port });
      const timer = setTimeout(() => { s.destroy(); reject(new DeviceError(`connect timeout to ${this.host}:${this.port}`)); }, this.timeoutMs);
      s.setNoDelay(true);
      s.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); this._wake(); });
      s.on('error', (e) => { this.closedErr = e; this._wake(); });
      s.on('close', () => { this.closedErr = this.closedErr || new DeviceError('connection closed by device'); this._wake(); });
      s.once('connect', () => { clearTimeout(timer); this.sock = s; resolve(); });
      s.once('error', (e) => { clearTimeout(timer); reject(new DeviceError(`connect failed: ${e.message}`)); });
    });
  }

  close() { if (this.sock) { this.sock.destroy(); this.sock = null; } }

  _wake() { if (this.waiter) { const w = this.waiter; this.waiter = null; w(); } }

  async _read(n, timeoutMs = this.timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (this.buf.length < n) {
      if (this.closedErr) throw new DeviceError(`device connection lost: ${this.closedErr.message}`);
      const left = deadline - Date.now();
      if (left <= 0) throw new DeviceError(`timeout waiting for ${n} bytes (have ${this.buf.length})`);
      await new Promise((res) => { this.waiter = res; setTimeout(res, left); });
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }

  _send(b) { this.sock.write(b); }

  // One request -> ack (8) -> response (14).
  async command(cmd, p1 = 0, p2 = 0, p3 = 0) {
    this._send(P.buildRequest(this.devId, cmd, p1, p2, p3));
    P.parseAck(await this._read(8));
    const r = P.parseResponse(await this._read(14));
    if (r.status !== 0) throw new DeviceError(`device returned status ${r.status} for command 0x${cmd.toString(16)}`);
    return r;
  }

  // Same two frames the SDK sends when you press "Open". The value in the reply is not understood and is ignored.
  async handshake() {
    await this.command(P.CMD.CONNECT, 0, 0, 0);
    await this.command(P.CMD.CONNECT, 0, 0, 1);
  }

  // Wrap an operation like the SDK does (lock ... unlock). Unlock is always attempted, even after an error.
  async _locked(fn, lock) {
    if (!lock) return fn();
    await this.command(P.CMD.DEVICE_LOCK);
    try { return await fn(); }
    finally { try { await this.command(P.CMD.DEVICE_UNLOCK); } catch { /* connection already gone; reported by caller */ } }
  }

  // Total number of punch records stored on the device (cheap: one request, no data transfer).
  async getLogCount({ lock = true } = {}) {
    return this._locked(async () => (await this.command(P.CMD.READ_LOG, 0)).value, lock);
  }

  // Exactly the sample's sequence in ONE lock: lock, count, (gap), stream, acks, unlock. Both captures show the sample never
  // does a separate count-only operation, and on the real device every run that did one got "0 records" for the stream
  // request. If the count equals lastCount (and not force) the stream is skipped and records is null.
  async readLogsIfChanged({ lastCount = null, force = false, lock = true } = {}) {
    return this._locked(async () => {
      const count = (await this.command(P.CMD.READ_LOG, 0)).value;
      if (count === 0) return { count, records: [] };
      if (!force && lastCount !== null && count === lastCount) return { count, records: null };
      if (count > 0xffff) throw new DeviceError(`log count ${count} exceeds the 16-bit field this protocol version uses`);
      // The device sends its 8-byte ack, then WAITS for the PC's ack(seq 1) before it sends the 14-byte response and the data.
      // Without it the device times out after ~5 s and answers value 0 (seen on the real device; the sample sends it
      // immediately after the device's ack, see docs/PROTOCOL.md).
      this._send(P.buildRequest(this.devId, P.CMD.READ_LOG, count, 0, 1));
      P.parseAck(await this._read(8));
      this._send(P.buildPcAck(this.devId, 1));
      const r = P.parseResponse(await this._read(14));
      if (r.status !== 0) throw new DeviceError(`device returned status ${r.status} for the log stream request`);
      if (r.value !== count) throw new DeviceError(`device announced ${r.value} records after count ${count}`);
      const hdr = P.parseLogHeader(await this._read(14, this.timeoutMs * 2));
      if (hdr.count !== count) throw new DeviceError(`log header count ${hdr.count} != ${count}`);
      const data = await this._readChunked(count * P.LOG_RECORD_SIZE);
      this._send(P.buildPcAck(this.devId, count));
      P.parseResponse(await this._read(14)); // device confirms; value 0 in capture
      return { count, records: P.decodeLogRecords(data) };
    }, lock);
  }

  // Reads ALL punch records (the sample's "Read All GLogData").
  async readAllLogs({ lock = true } = {}) {
    return (await this.readLogsIfChanged({ force: true, lock })).records;
  }

  // Reads `total` payload bytes sent as chunks: marker(4) + up to 1020 data bytes + checksum(2). Verifies every checksum.
  async _readChunked(total) {
    const parts = [];
    let remaining = total;
    while (remaining > 0) {
      const n = Math.min(P.CHUNK_DATA_MAX, remaining);
      const marker = await this._read(4, this.timeoutMs * 2);
      const data = await this._read(n, this.timeoutMs * 2);
      const cs = await this._read(2, this.timeoutMs * 2);
      parts.push(Buffer.from(P.checkChunk(marker, data, cs)));
      remaining -= n;
    }
    return Buffer.concat(parts);
  }

  // Lists enrolled users: one row per (user, credential). Names are NOT read here (command not captured yet).
  async readUserList({ lock = true } = {}) {
    return this._locked(async () => {
      const users = (await this.command(P.CMD.READ_USER_LIST, 0)).value;
      if (users === 0) return [];
      const rowsCount = (await this.command(P.CMD.READ_USER_LIST, users, 0, 1)).value;
      return P.decodeUserRows(await this._readChunked(rowsCount * P.USER_ROW_SIZE));
    }, lock);
  }
}

module.exports = { DeviceClient, DeviceError };
