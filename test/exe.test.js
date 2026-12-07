'use strict';
// Runs the REAL dist/SahayogiBridge.exe against a throwaway server and a mock device, inside temp folders.
// Touches nothing on the system: no scheduled task, no Program Files, no ProgramData, no real device.
// Build it first:  node deploy/build-exe.js     (the test is skipped if the exe is missing)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const P = require('../shared/protocol');
const { createApp } = require('../server/index');
const { MockDevice } = require('./mock-device');

const EXE = path.join(__dirname, '..', 'dist', 'SahayogiBridge.exe');
const exists = fs.existsSync(EXE);

const records = () => {
  const buf = fs.readFileSync(path.join(__dirname, 'fixtures', 'log-read-3963.bin')); let pos = 14; const parts = [];
  for (let rem = 3963 * 12; rem > 0;) { const n = Math.min(1020, rem); parts.push(P.checkChunk(buf.subarray(pos, pos + 4), buf.subarray(pos + 4, pos + 4 + n), buf.subarray(pos + 4 + n, pos + 6 + n))); pos += n + 6; rem -= n; }
  return P.decodeLogRecords(Buffer.concat(parts));
};
const userRows = () => { const b = fs.readFileSync(path.join(__dirname, 'fixtures', 'user-list-57.bin')); return P.decodeUserRows(b.subarray(4, b.length - 2)); };

test('SahayogiBridge.exe: install (pair + auto-discover) -> run -> data reaches the website; repair; wrong code', { skip: !exists && 'dist/SahayogiBridge.exe not built' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sahayogi-exe-'));
  const dataDir = path.join(tmp, 'server');
  const app = await createApp({ port: 0, host: '127.0.0.1', dataDir, databaseUrl: '', cookieSecure: false, sessionHours: 1, defaultTimezone: 'Asia/Kolkata' });
  const base = `http://127.0.0.1:${await app.listen()}`;
  const mock = new MockDevice({ records: records(), userRows: userRows() });
  const devPort = await mock.start(0);
  let runProc = null;
  t.after(async () => { if (runProc) runProc.kill(); mock.stop(); await app.close(); });

  // admin adds an office through the real API and gets a pairing code
  const pw = /password: (\S+)/.exec(fs.readFileSync(path.join(dataDir, 'INITIAL_ADMIN_PASSWORD.txt'), 'utf8'))[1];
  let cookie = '';
  const api = async (method, p, body) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };
  await api('POST', '/api/login', { username: 'admin', password: pw });
  const office = (await api('POST', '/api/devices', { name: 'Sandbox office', serial: 'SANDBOX-1' })).json;

  const home = path.join(tmp, 'home');
  const env = { ...process.env, SAHAYOGI_HOME: home, SAHAYOGI_INSTALL_DIR: path.join(tmp, 'program'), SAHAYOGI_SCAN_HOSTS: '127.0.0.1', SAHAYOGI_DEVICE_PORT: String(devPort) };
  // async on purpose: the throwaway server lives in THIS process, so blocking here would starve it
  const runExe = (a, ms = 60000) => new Promise((resolve) => {
    const p = spawn(EXE, a, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = ''; p.stdout.on('data', (d) => { stdout += d; }); p.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => p.kill(), ms);
    p.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
  const exe = (...a) => runExe([...a, '--no-elevate', '--no-elevate-wait']);

  await t.test('a wrong pairing code is refused and nothing is saved', async () => {
    const r = await exe('install', '--server', base, '--code', 'ZZZZ-ZZZZ', '--no-task', '--no-copy');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /invalid or expired pairing code/);
    assert.ok(!fs.existsSync(path.join(home, 'config.json')));
  });

  await t.test('install: pairs, finds the device by itself, saves settings', async () => {
    const r = await exe('install', '--server', base, '--code', office.pairingCode, '--no-task', '--no-copy');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Paired with office "Sandbox office"/);
    assert.match(r.stdout, /Found the device at 127\.0\.0\.1 \(3963 records stored\)/);
    const cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    assert.equal(cfg.device.host, '127.0.0.1'); assert.equal(cfg.device.port, devPort);
    assert.equal(cfg.serverUrl, base); assert.ok(cfg.token.length >= 40);
    assert.ok(!r.stdout.includes(cfg.token), 'the secret token is never printed');
    // reusing the code fails
    assert.equal((await exe('install', '--server', base, '--code', office.pairingCode, '--no-task', '--no-copy')).status, 1);
  });

  await t.test('run: reads the device and the punches appear on the website', async () => {
    runProc = spawn(EXE, ['run'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; runProc.stdout.on('data', (d) => { out += d; });
    const deadline = Date.now() + 30000;
    let n = 0;
    while (Date.now() < deadline) { n = Number((await app.db.get('SELECT COUNT(*) AS n FROM punches')).n); if (n >= 3963) break; await new Promise((r) => setTimeout(r, 300)); }
    assert.equal(n, 3963, `punches on server: ${n}\n${out}`);
    assert.equal(Number((await app.db.get('SELECT COUNT(*) AS n FROM device_users')).n), 19);
    // a new punch on the device shows up by itself
    mock.addPunch(5, '2026-12-06 08:30:00', 0xffff8051);
    const d2 = Date.now() + 40000; let m = 0;
    while (Date.now() < d2) { m = Number((await app.db.get('SELECT COUNT(*) AS n FROM punches')).n); if (m === 3964) break; await new Promise((r) => setTimeout(r, 500)); }
    assert.equal(m, 3964, 'new punch reached the server within one poll');
    const dev = await app.db.get('SELECT device_reachable, bridge_version FROM devices WHERE serial_no = ?', ['SANDBOX-1']);
    assert.equal(Number(dev.device_reachable), 1);
    assert.equal(dev.bridge_version, '0.2.0');
    // a second `run` refuses to start (single instance)
    const second = await runExe(['run'], 20000);
    assert.match(second.stdout, /already running/);
  });

  await t.test('status works and never prints the token', async () => {
    const r = await exe('status');
    assert.equal(r.status, 0);
    assert.match(r.stdout, /Office:\s+Sandbox office/);
    assert.match(r.stdout, /Website reachable: yes/);
    const cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    assert.ok(!r.stdout.includes(cfg.token));
  });

  await t.test('update: copies the program, keeps settings and token, needs no pairing code', async () => {
    const before = fs.readFileSync(path.join(home, 'config.json'), 'utf8');
    const r = await exe('update', '--no-task');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Program updated to 0\.2\.0/);
    assert.ok(fs.statSync(path.join(tmp, 'program', 'SahayogiBridge.exe')).size > 50 * 1024 * 1024, 'program copied');
    assert.equal(fs.readFileSync(path.join(home, 'config.json'), 'utf8'), before, 'settings untouched');
  });

  await t.test('set-server: switches address only if the new server accepts the existing token', async () => {
    const cfgPath = path.join(home, 'config.json');
    const before = fs.readFileSync(cfgPath, 'utf8');
    const port = new URL(base).port;
    // unreachable server: refused, nothing changed
    let r = await exe('set-server', 'http://127.0.0.1:1', '--no-task');
    assert.equal(r.status, 1); assert.match(r.stderr, /cannot reach/); assert.equal(fs.readFileSync(cfgPath, 'utf8'), before);
    // plain http to a non-local host: refused
    r = await exe('set-server', 'http://example.com', '--no-task');
    assert.equal(r.status, 1); assert.match(r.stderr, /refusing plain http/); assert.equal(fs.readFileSync(cfgPath, 'utf8'), before);
    // a different installation (does not know our token): refused
    const other = await createApp({ port: 0, host: '127.0.0.1', dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sahayogi-other-')), databaseUrl: '', cookieSecure: false, sessionHours: 1 });
    const otherPort = await other.listen();
    try {
      r = await exe('set-server', `http://127.0.0.1:${otherPort}`, '--no-task');
      assert.equal(r.status, 1); assert.match(r.stderr, /does not know this bridge/); assert.equal(fs.readFileSync(cfgPath, 'utf8'), before);
    } finally { await other.close(); }
    // the same website under another name: accepted
    r = await exe('set-server', `http://localhost:${port}`, '--no-task');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(cfg.serverUrl, `http://localhost:${port}`);
    assert.equal(cfg.token, JSON.parse(before).token, 'token unchanged');
    fs.writeFileSync(cfgPath, before); // put it back for the following tests
  });

  await t.test('uninstall --purge --no-task: removes settings, leaves the system alone', async () => {
    // (kept last-but-one: repair below still needs the settings, so test uninstall on a copy of the home folder)
    const home2 = path.join(tmp, 'home2'); fs.cpSync(home, home2, { recursive: true });
    const r = await new Promise((resolve) => {
      const p = spawn(EXE, ['uninstall', '--purge', '--no-elevate', '--no-task'], { env: { ...env, SAHAYOGI_HOME: home2, SAHAYOGI_INSTALL_DIR: path.join(tmp, 'nothing-here') }, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = ''; p.stdout.on('data', (d) => { stdout += d; }); p.on('close', (status) => resolve({ status, stdout }));
    });
    assert.equal(r.status, 0);
    assert.ok(!fs.existsSync(home2), 'purged');
    assert.ok(fs.existsSync(path.join(home, 'config.json')), 'the other (sandbox) home is untouched');
  });

  await t.test('repair: a new code replaces the token; the old token stops working', async () => {
    const old = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).token;
    const code = (await api('POST', `/api/devices/${office.device.id}/pairing-code`)).json.pairingCode;
    const r = await exe('repair', '--code', code, '--no-task');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    assert.notEqual(cfg.token, old);
    const hb = (tok) => fetch(`${base}/api/bridge/heartbeat`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }, body: '{}' }).then((x) => x.status);
    assert.equal(await hb(old), 401);
    assert.equal(await hb(cfg.token), 200);
  });
});
