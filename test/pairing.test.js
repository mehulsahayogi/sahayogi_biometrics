'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const A = require('../server/auth');
const { createApp } = require('../server/index');

const client = (base) => {
  let cookie = '';
  return async (method, p, body, headers = {}) => {
    const res = await fetch(base + p, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const text = await res.text(); let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, json };
  };
};

test('pairing codes: alphabet, format, normalisation', () => {
  for (let i = 0; i < 200; i++) assert.match(A.pairingCode(), /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/);
  assert.equal(A.normalizeCode(' abcd-2345 '), 'ABCD2345');
  assert.notEqual(A.pairingCode(), A.pairingCode());
});

test('add office -> pair bridge -> token works; single use; re-pair revokes the old token', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sahayogi-pair-'));
  const app = await createApp({ port: 0, host: '127.0.0.1', dataDir, databaseUrl: '', cookieSecure: false, sessionHours: 1, defaultTimezone: 'Asia/Kolkata' });
  const base = `http://127.0.0.1:${await app.listen()}`;
  t.after(() => app.close());
  const pw = /password: (\S+)/.exec(fs.readFileSync(path.join(dataDir, 'INITIAL_ADMIN_PASSWORD.txt'), 'utf8'))[1];
  const admin = client(base);
  assert.equal((await admin('POST', '/api/login', { username: 'admin', password: pw })).status, 200);

  // roles
  assert.equal((await admin('POST', '/api/app-users', { username: 'mgr1', password: 'long-enough-pw-1', role: 'manager' })).status, 201);
  const mgr = client(base); await mgr('POST', '/api/login', { username: 'mgr1', password: 'long-enough-pw-1' });
  assert.equal((await mgr('POST', '/api/devices', { name: 'x office' })).status, 403, 'only admins create offices');
  assert.equal((await mgr('GET', '/api/devices')).status, 403);

  // validation
  assert.equal((await admin('POST', '/api/devices', { name: 'a' })).status, 400);
  assert.equal((await admin('POST', '/api/devices', { name: 'Bad TZ', timezone: 'Mars/Base' })).status, 400);

  // create office
  const created = await admin('POST', '/api/devices', { name: 'Head office', serial: 'RSS-TEST-1' });
  assert.equal(created.status, 201);
  assert.match(created.json.pairingCode, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(created.json.device.paired, false);
  assert.equal(created.json.device.timezone, 'Asia/Kolkata');
  assert.equal((await admin('POST', '/api/devices', { name: 'Dup', serial: 'RSS-TEST-1' })).status, 409);
  const deviceId = created.json.device.id;

  // before pairing the empty token must not authenticate
  const anon = client(base);
  assert.equal((await anon('POST', '/api/bridge/heartbeat', {}, { Authorization: 'Bearer ' })).status, 401);

  // wrong code
  assert.equal((await anon('POST', '/api/bridge/enroll', { code: 'ZZZZ-ZZZZ' })).status, 400);
  assert.equal((await anon('POST', '/api/bridge/enroll', { code: '' })).status, 400);

  // correct code (lower case, no dash is accepted)
  const code = created.json.pairingCode;
  const ok = await anon('POST', '/api/bridge/enroll', { code: code.toLowerCase().replace('-', ''), version: '0.2.0' });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.deviceId, deviceId);
  const token1 = ok.json.token;
  assert.ok(token1.length >= 40);
  assert.equal((await anon('POST', '/api/bridge/heartbeat', { deviceReachable: true, bridgeVersion: '0.2.0' }, { Authorization: `Bearer ${token1}` })).status, 200);

  // single use
  assert.equal((await anon('POST', '/api/bridge/enroll', { code })).status, 400, 'a code cannot be used twice');
  assert.equal((await admin('GET', '/api/devices')).json.devices[0].paired, true);

  // re-pair: new code; old token keeps working until the new code is redeemed, then it is revoked
  const again = await admin('POST', `/api/devices/${deviceId}/pairing-code`);
  assert.equal(again.status, 200);
  assert.notEqual(again.json.pairingCode, code);
  assert.equal((await anon('POST', '/api/bridge/heartbeat', {}, { Authorization: `Bearer ${token1}` })).status, 200);
  const ok2 = await anon('POST', '/api/bridge/enroll', { code: again.json.pairingCode });
  assert.equal(ok2.status, 200);
  assert.notEqual(ok2.json.token, token1);
  assert.equal((await anon('POST', '/api/bridge/heartbeat', {}, { Authorization: `Bearer ${token1}` })).status, 401, 'old token revoked');
  assert.equal((await anon('POST', '/api/bridge/heartbeat', {}, { Authorization: `Bearer ${ok2.json.token}` })).status, 200);

  // issuing a newer code invalidates the previous unused one
  const c1 = (await admin('POST', `/api/devices/${deviceId}/pairing-code`)).json.pairingCode;
  const c2 = (await admin('POST', `/api/devices/${deviceId}/pairing-code`)).json.pairingCode;
  assert.equal((await anon('POST', '/api/bridge/enroll', { code: c1 })).status, 400, 'older unused code is void');

  // expiry
  await app.db.run("UPDATE pairing_codes SET expires_at = '2000-01-01T00:00:00.000Z' WHERE used_at IS NULL");
  assert.equal((await anon('POST', '/api/bridge/enroll', { code: c2 })).status, 400, 'expired code refused');

  // the code is stored hashed
  const rows = await app.db.all('SELECT code_hash FROM pairing_codes');
  assert.ok(rows.every((r) => !/^[A-Z2-9]{8}$/.test(r.code_hash)));
});

test('enroll attempts are throttled', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sahayogi-pair2-'));
  const app = await createApp({ port: 0, host: '127.0.0.1', dataDir, databaseUrl: '', cookieSecure: false, sessionHours: 1, trustProxy: true });
  const base = `http://127.0.0.1:${await app.listen()}`;
  t.after(() => app.close());
  const anon = client(base);
  const tryCode = () => anon('POST', '/api/bridge/enroll', { code: 'AAAA-AAAA' }, { 'X-Forwarded-For': '203.0.113.77' });
  for (let i = 0; i < 8; i++) assert.equal((await tryCode()).status, 400);
  assert.equal((await tryCode()).status, 429);
});
