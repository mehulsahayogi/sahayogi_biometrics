'use strict';
// Sahayogi bridge: runs on the office PC. Talks to the device on the LAN (read-only), pushes punches to the server
// over HTTP(S) (outbound only), and runs "sync now" requests that come from the web app's Sync Attendance button.
const fs = require('node:fs');
const path = require('node:path');
const { DeviceClient } = require('./device');
const { Outbox } = require('./outbox');

const VERSION = '0.1.0';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const loadConfig = (file) => {
  const c = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); // Windows editors often add a BOM
  const base = path.dirname(file);
  const cfg = {
    device: { host: c.device.host, port: c.device.port ?? 5005, id: c.device.id ?? 1, lockDuringCount: c.device.lockDuringCount ?? true, timeoutMs: c.device.timeoutMs ?? 8000, handshake: c.device.handshake ?? false },
    server: { url: String(c.server.url).replace(/\/+$/, ''), token: fs.readFileSync(path.resolve(base, c.server.tokenFile), 'utf8').trim() },
    pollSeconds: c.pollSeconds ?? 15,
    userSyncHours: c.userSyncHours ?? 6,
    dataDir: path.resolve(base, c.dataDir ?? 'data'),
  };
  if (!cfg.device.host) throw new Error('config.device.host is required');
  return cfg;
};

// hooks.onDeviceFailure(consecutiveFailures): called after each failed device session (the installer's agent uses it to
// re-scan the LAN when the device's address changed). It must not throw.
const createBridge = (cfg, log = console.log, hooks = {}) => {
  const outbox = new Outbox(path.join(cfg.dataDir, 'outbox.db'));
  const state = { deviceReachable: null, deviceLogCount: null, lastError: null, lastSyncAt: null, running: true, deviceFailures: 0 };
  let chain = Promise.resolve();
  const exclusive = (fn) => { const r = chain.then(fn, fn); chain = r.catch(() => {}); return r; }; // one device session at a time

  const api = async (method, p, body, timeoutMs = 15000) => {
    const res = await fetch(cfg.server.url + p, {
      method, headers: { Authorization: `Bearer ${cfg.server.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json; try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    if (!res.ok) throw new Error(`server ${res.status}: ${json.error || text.slice(0, 120)}`);
    return json;
  };

  const withDevice = async (fn) => {
    if (!cfg.device.host) throw new Error('device address not known yet (scanning the network for it)');
    const c = new DeviceClient({ host: cfg.device.host, port: cfg.device.port, devId: cfg.device.id, timeoutMs: cfg.device.timeoutMs });
    await c.connect();
    // The two 0x0052 frames are NOT sent by default: a second capture of the vendor sample reading logs on a fresh
    // connection showed none, and with them the real device answered the stream request with 0 records.
    try { if (cfg.device.handshake) await c.handshake(); return await fn(c); } finally { c.close(); }
  };

  // Pushes everything not yet confirmed by the server. Returns how many the server stored as new.
  const upload = async () => {
    let accepted = 0;
    for (;;) {
      const batch = outbox.pending(1000);
      if (!batch.length) return accepted;
      const r = await api('POST', '/api/bridge/punches', { punches: batch }, 60000);
      outbox.markUploaded(batch); // only after the server confirmed
      accepted += r.accepted;
    }
  };

  const syncUsers = async (c) => {
    const rows = await c.readUserList({ lock: true });
    const byUser = new Map();
    for (const r of rows) {
      const u = byUser.get(r.userId) || { userId: r.userId, privilege: r.b6, backupNos: [] };
      u.backupNos.push(r.backupNo); byUser.set(r.userId, u);
    }
    await api('POST', '/api/bridge/users', { users: [...byUser.values()] });
    outbox.set('lastUserSync', Date.now());
    log(`users synced: ${byUser.size} users`);
  };

  // One full cycle: read device (only if the log count changed, or force), then upload anything pending.
  const cycle = ({ force = false } = {}) => exclusive(async () => {
    let deviceError = null;
    try {
      await withDevice(async (c) => {
        const last = outbox.get('lastCount');
        // one lock: count, and only if it changed (or force) stream the records, like the vendor sample does
        const { count, records } = await c.readLogsIfChanged({ lastCount: last === null ? null : Number(last), force });
        state.deviceLogCount = count;
        if (records) {
          const added = outbox.addPunches(records);
          outbox.set('lastCount', records.length);
          log(`read ${records.length} records from device (${added} new to outbox)`);
        }
        const lastUsers = Number(outbox.get('lastUserSync') || 0);
        if (force || Date.now() - lastUsers > cfg.userSyncHours * 3600000) await syncUsers(c);
      });
      state.deviceReachable = true; state.deviceFailures = 0;
    } catch (e) {
      state.deviceReachable = false; deviceError = e; state.deviceFailures++; log(`device error: ${e.message}`);
      try { hooks.onDeviceFailure?.(state.deviceFailures); } catch { /* a hook must never break the cycle */ }
    }
    let accepted = 0;
    try { accepted = await upload(); if (accepted) log(`uploaded: ${accepted} new punches stored on server`); }
    catch (e) { state.lastError = `upload failed: ${e.message}`; log(state.lastError); throw e; }
    if (deviceError) { state.lastError = `device: ${deviceError.message}`; throw deviceError; }
    state.lastError = null; state.lastSyncAt = new Date().toISOString();
    return accepted;
  });

  const heartbeat = () => api('POST', '/api/bridge/heartbeat', {
    deviceReachable: state.deviceReachable, deviceLogCount: state.deviceLogCount, lastError: state.lastError,
    lastSyncAt: state.lastSyncAt, bridgeVersion: cfg.version || VERSION, pending: outbox.pendingCount(),
  }, 10000);

  const loops = () => {
    // 1. timed collection
    (async () => {
      while (state.running) {
        try { await cycle(); } catch { /* already logged, state.lastError set */ }
        try { await heartbeat(); } catch (e) { log(`heartbeat failed: ${e.message}`); }
        await sleep(cfg.pollSeconds * 1000);
      }
    })();
    // 2. commands from the web app (long poll)
    (async () => {
      while (state.running) {
        try {
          const { commands } = await api('GET', '/api/bridge/commands?wait=25', null, 40000);
          for (const cmd of commands) {
            if (cmd.type !== 'sync') continue;
            log(`command ${cmd.id}: sync now`);
            try { const n = await cycle({ force: true }); await api('POST', `/api/bridge/commands/${cmd.id}/result`, { state: 'done', newPunches: n }); await heartbeat().catch(() => {}); }
            catch (e) { await api('POST', `/api/bridge/commands/${cmd.id}/result`, { state: 'failed', error: e.message }).catch(() => {}); await heartbeat().catch(() => {}); }
          }
        } catch (e) { log(`command poll failed: ${e.message}`); await sleep(5000); }
      }
    })();
  };

  return { cycle, upload, heartbeat, loops, outbox, state, stop: () => { state.running = false; } };
};

if (require.main === module) {
  const file = path.resolve(process.argv[2] || path.join(__dirname, 'config.json'));
  const cfg = loadConfig(file);
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const logFile = path.join(cfg.dataDir, 'bridge.log');
  const log = (m) => {
    const line = `${new Date().toISOString()} ${m}`;
    console.log(line);
    try { if (fs.existsSync(logFile) && fs.statSync(logFile).size > 2_000_000) fs.renameSync(logFile, logFile + '.1'); fs.appendFileSync(logFile, line + '\n'); } catch { /* logging must never crash the bridge */ }
  };
  log(`bridge ${VERSION} starting: device ${cfg.device.host}:${cfg.device.port} id ${cfg.device.id}, server ${cfg.server.url}, poll ${cfg.pollSeconds}s`);
  createBridge(cfg, log).loops();
}

module.exports = { createBridge, loadConfig };
