'use strict';
/*
 * realtime T304F MINI (firmware M61BH) TCP protocol, port 5005.
 * Reverse engineered from a packet capture of the vendor SDK sample. See docs/PROTOCOL.md for what is
 * verified and what is not. Pure Node.js standard library, no dependencies.
 *
 * Frame types (all integers little-endian):
 *   request  PC -> device, 16 bytes : 55 AA | devId u16 | 79 19 | cmd u16 | p1 u16 | p2 u16 | p3 u16 | csum u16
 *   ack      either way,   8 bytes  : 5A A5 | devId u16 | seq u16 | csum u16
 *   pcack    PC -> device, 10 bytes : 5A A5 | devId u16 | seq u16 | 00 00 | csum u16
 *   response device -> PC, 14 bytes : AA 55 | devId u16 | status u16 | flag u16 | value u32 | csum u16
 *   chunk    device -> PC           : 5A A5 | devId u16 | data (<=1020 bytes) | csum u16
 *   log header device -> PC, 14 B   : A5 5A | devId u16 | count u32 | 00 00 00 00 | csum u16
 *   csum = sum of all preceding bytes of the frame, mod 65536 (for chunks: marker + data).
 */

const CMD = Object.freeze({
  CONNECT: 0x0052, // sent twice at connect: p3 = 0, then p3 = 1 (meaning unverified)
  READ_LOG: 0x0107, // p1=0 -> value = record count; p1=count,p3=1 -> streams the records
  DEVICE_LOCK: 0x010b, // wraps every SDK operation; presumed EnableDevice(0)  (unverified)
  DEVICE_UNLOCK: 0x010c, // presumed EnableDevice(1)  (unverified)
  READ_USER_LIST: 0x0112, // p1=0 -> value = user count; p1=users,p3=1 -> value = row count, then rows
});

const CONST_1979 = 0x1979; // appears in every request; meaning unknown (device comm password was 0)
const LOG_RECORD_SIZE = 12;
const USER_ROW_SIZE = 8;
const CHUNK_DATA_MAX = 1020;
const EPOCH_2000_MS = Date.UTC(2000, 0, 1);

const csum16 = (buf, from = 0, to = buf.length) => {
  let s = 0;
  for (let i = from; i < to; i++) s += buf[i];
  return s & 0xffff;
};

const buildRequest = (devId, cmd, p1 = 0, p2 = 0, p3 = 0) => {
  const b = Buffer.alloc(16);
  b[0] = 0x55; b[1] = 0xaa;
  b.writeUInt16LE(devId, 2);
  b.writeUInt16LE(CONST_1979, 4);
  b.writeUInt16LE(cmd, 6);
  b.writeUInt16LE(p1, 8);
  b.writeUInt16LE(p2, 10);
  b.writeUInt16LE(p3, 12);
  b.writeUInt16LE(csum16(b, 0, 14), 14);
  return b;
};

const buildPcAck = (devId, seq) => {
  const b = Buffer.alloc(10);
  b[0] = 0x5a; b[1] = 0xa5;
  b.writeUInt16LE(devId, 2);
  b.writeUInt16LE(seq, 4);
  b.writeUInt16LE(csum16(b, 0, 8), 8);
  return b;
};

const parseAck = (b) => {
  if (b.length !== 8 || b[0] !== 0x5a || b[1] !== 0xa5) throw new ProtocolError('bad ack frame', b);
  if (csum16(b, 0, 6) !== b.readUInt16LE(6)) throw new ProtocolError('ack checksum mismatch', b);
  return { devId: b.readUInt16LE(2), seq: b.readUInt16LE(4) };
};

const parseResponse = (b) => {
  if (b.length !== 14 || b[0] !== 0xaa || b[1] !== 0x55) throw new ProtocolError('bad response frame', b);
  if (csum16(b, 0, 12) !== b.readUInt16LE(12)) throw new ProtocolError('response checksum mismatch', b);
  return { devId: b.readUInt16LE(2), status: b.readUInt16LE(4), flag: b.readUInt16LE(6), value: b.readUInt32LE(8) };
};

const parseLogHeader = (b) => {
  if (b.length !== 14 || b[0] !== 0xa5 || b[1] !== 0x5a) throw new ProtocolError('bad log data header', b);
  if (csum16(b, 0, 12) !== b.readUInt16LE(12)) throw new ProtocolError('log header checksum mismatch', b);
  return { devId: b.readUInt16LE(2), count: b.readUInt32LE(4) };
};

// Validates a chunk (marker + data + csum) and returns the data bytes.
const checkChunk = (marker, data, csumBuf) => {
  if (marker[0] !== 0x5a || marker[1] !== 0xa5) throw new ProtocolError('bad chunk marker', marker);
  const calc = (csum16(marker) + csum16(data)) & 0xffff;
  if (calc !== csumBuf.readUInt16LE(0)) throw new ProtocolError('chunk checksum mismatch', csumBuf);
  return data;
};

// ---- records ----

// The device stores wall-clock time as seconds since 2000-01-01 with no timezone. Returned as 'YYYY-MM-DD HH:MM:SS'.
const decodeDeviceTime = (secs) => new Date(EPOCH_2000_MS + secs * 1000).toISOString().replace('T', ' ').slice(0, 19);

// flags: low nibble = attendance status, bits 4-6 = verify mode.
// VERIFIED against on-screen rows of the vendor sample: 0x8011 = Fp_DutyOff, 0x8051 = FACE_DutyOff.
// 0x8010, 0x8050, 0x8014 occur in the data but were not matched to an on-screen row (labels below are inferred).
const VERIFY_MODE = { 1: 'FP', 5: 'FACE' };
const ATTEND_STATUS = { 0: 'DutyOn', 1: 'DutyOff', 2: 'OvertimeOn', 3: 'OvertimeOff', 4: 'GoIn', 5: 'GoOut' }; // from vendor manual

const decodeFlags = (flags) => {
  const mode = (flags >> 4) & 0x7;
  const status = flags & 0xf;
  return {
    verifyCode: mode,
    verifyMethod: VERIFY_MODE[mode] || `MODE${mode}`,
    statusCode: status,
    status: ATTEND_STATUS[status] || `STATUS${status}`,
  };
};

const decodeLogRecords = (data) => {
  if (data.length % LOG_RECORD_SIZE) throw new ProtocolError('log data not a multiple of 12 bytes', data);
  const out = [];
  for (let i = 0; i < data.length; i += LOG_RECORD_SIZE) {
    const secs = data.readUInt32LE(i);
    const flags = data.readUInt32LE(i + 8);
    out.push({ userId: data.readUInt32LE(i + 4), deviceTime: decodeDeviceTime(secs), flags, ...decodeFlags(flags) });
  }
  return out;
};

// Rows: u32 enrollNo | u8 machineNo | u8 backupNo | u8 b6 | u8 b7  (b6/b7 meaning not yet verified)
const decodeUserRows = (data) => {
  if (data.length % USER_ROW_SIZE) throw new ProtocolError('user rows not a multiple of 8 bytes', data);
  const out = [];
  for (let i = 0; i < data.length; i += USER_ROW_SIZE) {
    out.push({ userId: data.readUInt32LE(i), machineNo: data[i + 4], backupNo: data[i + 5], b6: data[i + 6], b7: data[i + 7] });
  }
  return out;
};

class ProtocolError extends Error {
  constructor(message, buf) {
    super(buf ? `${message}: ${Buffer.from(buf).subarray(0, 32).toString('hex')}` : message);
    this.name = 'ProtocolError';
  }
}

module.exports = {
  CMD, CHUNK_DATA_MAX, LOG_RECORD_SIZE, USER_ROW_SIZE, ProtocolError,
  csum16, buildRequest, buildPcAck, parseAck, parseResponse, parseLogHeader, checkChunk,
  decodeDeviceTime, decodeFlags, decodeLogRecords, decodeUserRows,
};
