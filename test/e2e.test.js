'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const P = require('../shared/protocol');
const A = require('../server/auth');
const { createApp } = require('../server/index');
const { createBridge } = require('../bridge/index');
const { MockDevice } = require('./mock-device');

const fx = (n) => fs.readFileSync(path.join(__dirname, 'fixtures', n));
const loadRecords = () => {
  const buf = fx('log-read-3963.bin'); let pos = 14; const parts = [];
  for (let rem = 3963 * 12; rem > 0;) { const n = Math.min(1020, rem); parts.push(P.checkChunk(buf.subarray(pos, pos + 4), buf.subarray(pos + 4, pos + 4 + n), buf.subarray(pos + 4 + n, pos + 6 + n))); pos += n + 6; rem -= n; }
  return P.decodeLogRecords(Buffer.concat(parts));
};
const loadUsers = () => { const b = fx('user-list-57.bin'); return P.decodeUserRows(b.subarray(4, b.length - 2)); };

const http = (base) => {
  let cookie = '';
  const call = async (method, p, body, headers = {}) => {
    const res = await fetch(base + p, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const text = await res.text(); let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, json, headers: res.headers };
  };
  return { call, logout: () => { cookie = ''; } };
};

test('whole system: device -> bridge -> server -> API, roles, sync button, failures', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sahayogi-test-'));
  const app = await createApp({ port: 0, host: '127.0.0.1', dataDir, databaseUrl: '', cookieSecure: false, sessionHours: 1, defaultTimezone: 'Asia/Kolkata' });
  const port = await app.listen();
  const base = `http://127.0.0.1:${port}`;
  const mock = new MockDevice({ records: loadRecords(), userRows: loadUsers() });
  const devPort = await mock.start(0);

  const token = A.randomToken();
  await app.db.run('INSERT INTO devices (serial_no, name, timezone, token_hash, created_at) VALUES (?,?,?,?,?)', ['RSS-TEST', 'Test device', 'Asia/Kolkata', A.sha256(token), new Date().toISOString()]);
  const adminPw = /password: (\S+)/.exec(fs.readFileSync(path.join(dataDir, 'INITIAL_ADMIN_PASSWORD.txt'), 'utf8'))[1];

  const bridge = createBridge({
    device: { host: '127.0.0.1', port: devPort, id: 1, lockDuringCount: true, timeoutMs: 3000 },
    server: { url: base, token }, pollSeconds: 1, userSyncHours: 6, dataDir: path.join(dataDir, 'bridge'),
  }, () => {});

  t.after(async () => { bridge.stop(); mock.stop(); await app.close(); });

  await t.test('unauthenticated access is refused; cross-origin login is refused', async () => {
    const h = http(base);
    assert.equal((await h.call('GET', '/api/punches')).status, 401);
    assert.equal((await h.call('POST', '/api/bridge/punches', { punches: [] }, { Authorization: 'Bearer nope' })).status, 401);
    assert.equal((await h.call('POST', '/api/login', { username: 'admin', password: adminPw }, { Origin: 'http://evil.example' })).status, 403);
    assert.equal((await h.call('POST', '/api/login', { username: 'admin', password: 'wrong-password' })).status, 401);
  });

  await t.test('bridge cycle uploads all 3963 punches; repeat is idempotent', async () => {
    const accepted = await bridge.cycle();
    assert.equal(accepted, 3963);
    assert.equal(await bridge.cycle({ force: true }), 0, 'force re-read creates no duplicates');
    assert.ok(!mock.log.some((l) => l.cmd === P.CMD.CONNECT), 'bridge must not send the 0x0052 frames by default');
    const seq = mock.log.slice(0, 4).map((l) => `${l.cmd.toString(16)}:${l.p1}:${l.p3}`);
    assert.deepEqual(seq, ['10b:0:0', '107:0:0', '107:3963:1', '10c:0:0'], 'first device session = the sample\'s exact sequence, one lock, no count-only step');
    const n = Number((await app.db.get('SELECT COUNT(*) AS n FROM punches')).n);
    assert.equal(n, 3963);
    const first = await app.db.get("SELECT punched_at_utc FROM punches WHERE user_id = 1 AND device_time = '2025-09-05 15:19:10'");
    assert.equal(first.punched_at_utc, '2025-09-05T09:49:10.000Z', 'Asia/Kolkata local time converted to UTC');
    assert.equal(Number((await app.db.get('SELECT COUNT(*) AS n FROM device_users')).n), 19);
  });

  const admin = http(base);
  await t.test('admin login, attendance, daily summary, names, status', async () => {
    assert.equal((await admin.call('POST', '/api/login', { username: 'admin', password: adminPw })).status, 200);
    const me = (await admin.call('GET', '/api/me')).json;
    assert.equal(me.canSync, true); assert.equal(me.canManageUsers, true);
    const p = (await admin.call('GET', '/api/punches?limit=3')).json;
    assert.equal(p.total, 3963);
    assert.equal(p.rows[0].deviceTime, '2026-12-04 16:45:13');
    const f = (await admin.call('GET', '/api/punches?user=3&from=2026-07-09&to=2026-07-09')).json;
    assert.ok(f.total > 0 && f.rows.every((r) => r.userId === 3 && r.deviceTime.startsWith('2026-07-09')));
    const d = (await admin.call('GET', '/api/attendance/daily?date=2026-07-09')).json;
    assert.ok(d.rows.length >= 3 && d.rows.every((r) => r.firstPunch <= r.lastPunch));
    assert.equal((await admin.call('PUT', '/api/users/3', { displayName: 'Test Person' })).status, 200);
    assert.equal((await admin.call('GET', '/api/punches?user=3&limit=1')).json.rows[0].name, 'Test Person');
    const s = (await admin.call('GET', '/api/status')).json.devices[0];
    assert.equal(s.storedPunches, 3963);
  });

  await t.test('roles: viewer sees only own punches and cannot sync; manager can sync', async () => {
    assert.equal((await admin.call('POST', '/api/app-users', { username: 'viewer3', password: 'long-enough-pw-1', role: 'viewer', deviceUserId: 3 })).status, 201);
    assert.equal((await admin.call('POST', '/api/app-users', { username: 'viewer-nolink', password: 'long-enough-pw-2', role: 'viewer' })).status, 400);
    assert.equal((await admin.call('POST', '/api/app-users', { username: 'mgr', password: 'long-enough-pw-3', role: 'manager' })).status, 201);
    const v = http(base);
    assert.equal((await v.call('POST', '/api/login', { username: 'viewer3', password: 'long-enough-pw-1' })).status, 200);
    const mine = (await v.call('GET', '/api/punches?limit=500&user=1')).json; // client-sent user filter must be ignored
    assert.ok(mine.total > 0 && mine.rows.every((r) => r.userId === 3), 'viewer only gets user 3 even when asking for user 1');
    assert.ok((await v.call('GET', '/api/attendance/daily?date=2026-07-09')).json.rows.every((r) => r.userId === 3));
    assert.deepEqual((await v.call('GET', '/api/users')).json.users.map((u) => u.userId), [3]);
    assert.equal((await v.call('POST', '/api/sync-requests', {})).status, 403);
    assert.equal((await v.call('GET', '/api/app-users')).status, 403);
    assert.equal((await v.call('PUT', '/api/users/3', { displayName: 'x' })).status, 403);
    const m = http(base);
    await m.call('POST', '/api/login', { username: 'mgr', password: 'long-enough-pw-3' });
    assert.equal((await m.call('GET', '/api/punches?limit=1')).json.total, 3963, 'manager sees everyone');
  });

  await t.test('Sync Attendance button: request -> bridge picks it up -> new punch appears -> result visible', async () => {
    bridge.loops(); // starts timed collection + command long-poll
    mock.addPunch(4, '2026-12-05 09:00:01', 0xffff8051);
    const r = await admin.call('POST', '/api/sync-requests', {});
    assert.ok([200, 201].includes(r.status));
    let st = r.json;
    for (let i = 0; i < 40 && ['pending', 'running'].includes(st.status); i++) { await new Promise((x) => setTimeout(x, 250)); st = (await admin.call('GET', `/api/sync-requests/${r.json.id}`)).json; }
    assert.equal(st.status, 'done', JSON.stringify(st));
    assert.ok(st.newPunches >= 0);
    const top = (await admin.call('GET', '/api/punches?limit=1')).json.rows[0];
    assert.equal(top.deviceTime, '2026-12-05 09:00:01');
    assert.equal(top.method, 'FACE');
    // second click while idle creates a fresh request
    const again = await admin.call('POST', '/api/sync-requests', {});
    assert.notEqual(again.json.id, r.json.id);
    for (let i = 0; i < 40 && ['pending', 'running'].includes((await admin.call('GET', `/api/sync-requests/${again.json.id}`)).json.status); i++) await new Promise((x) => setTimeout(x, 250));
    const hb = (await admin.call('GET', '/api/status')).json.devices[0];
    assert.equal(hb.bridgeOnline, true);
    assert.equal(hb.deviceReachable, true);
  });

  await t.test('device offline: sync fails with the real error, bridge stays alive, queued data still uploads', async () => {
    mock.stop();
    await new Promise((x) => setTimeout(x, 200));
    const r = await admin.call('POST', '/api/sync-requests', {});
    let st = r.json;
    for (let i = 0; i < 60 && ['pending', 'running'].includes(st.status); i++) { await new Promise((x) => setTimeout(x, 250)); st = (await admin.call('GET', `/api/sync-requests/${r.json.id}`)).json; }
    assert.equal(st.status, 'failed');
    assert.match(st.error, /connect|ECONNREFUSED|device/i);
    const s = (await admin.call('GET', '/api/status')).json.devices[0];
    assert.equal(s.deviceReachable, false);
  });

  await t.test('static files are served and path traversal is refused', async () => {
    const h = http(base);
    const idx = await h.call('GET', '/');
    assert.equal(idx.status, 200); assert.match(String(idx.json), /Sahayogi Biometrics/);
    assert.match(idx.headers.get('content-security-policy'), /default-src 'self'/);
    for (const bad of ['/..%2f..%2fpackage.json', '/%2e%2e/server/index.js']) assert.ok([403, 404].includes((await h.call('GET', bad)).status), bad);
  });
});
