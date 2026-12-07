'use strict';
// Sahayogi Biometrics server: REST API + live events + static web app. Node standard library only.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { openDb } = require('./db');
const A = require('./auth');

const ROOT = path.join(__dirname, '..');
const DATE_RE = /^\d{4}-\d\d-\d\d$/;
const DEVTIME_RE = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/;
const BRIDGE_ONLINE_MS = 60000;
const PENDING_TIMEOUT_MS = 120000;
const RUNNING_TIMEOUT_MS = 180000;

const nowIso = () => new Date().toISOString();

// ---- time zone: device clock is wall-clock time with no zone; convert to UTC using the device's configured zone ----
const tzOffsetMs = (utcMs, tz) => {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const p = Object.fromEntries(f.formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(utcMs / 1000) * 1000;
};
const localToUtcIso = (deviceTime, tz) => {
  const [d, t] = deviceTime.split(' ');
  const [y, mo, da] = d.split('-').map(Number); const [h, mi, s] = t.split(':').map(Number);
  const guess = Date.UTC(y, mo - 1, da, h, mi, s);
  const off = tzOffsetMs(guess - tzOffsetMs(guess, tz), tz);
  return new Date(guess - off).toISOString();
};

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

const extraHeaders = {}; // set in createApp (e.g. HSTS when served over HTTPS)

const send = (res, status, body, headers = {}) => {
  const json = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders, ...headers });
  res.end(json);
};

const readJson = (req, limit = 5_000_000) => new Promise((resolve, reject) => {
  let size = 0; const parts = [];
  req.on('data', (c) => { size += c.length; if (size > limit) { reject(new HttpError(413, 'body too large')); req.destroy(); } else parts.push(c); });
  req.on('end', () => { try { resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {}); } catch { reject(new HttpError(400, 'invalid JSON')); } });
  req.on('error', reject);
});

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const SEC_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
};

const createApp = async (cfg) => {
  const db = await openDb({ databaseUrl: cfg.databaseUrl, sqliteFile: path.join(cfg.dataDir, 'sahayogi.db') });
  if (cfg.cookieSecure) extraHeaders['Strict-Transport-Security'] = 'max-age=31536000'; else delete extraHeaders['Strict-Transport-Security'];
  const sse = new Set();
  const waiters = new Map(); // deviceId -> Set<fn>

  const broadcast = (type, data = {}) => { const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`; for (const r of sse) r.write(msg); };
  const wakeBridge = (deviceId) => { for (const fn of waiters.get(deviceId) || []) fn(); };

  // ---- first run: make sure one admin exists; password goes to a local file, never to logs/stdout ----
  const bootstrapAdmin = async () => {
    const n = (await db.get('SELECT COUNT(*) AS n FROM app_users')).n;
    if (Number(n) > 0) return;
    const pw = A.randomToken(12);
    await db.run('INSERT INTO app_users (username, password_hash, role, active, created_at) VALUES (?,?,?,?,?)', ['admin', A.hashPassword(pw), 'admin', 1, nowIso()]);
    fs.mkdirSync(cfg.dataDir, { recursive: true });
    const f = path.join(cfg.dataDir, 'INITIAL_ADMIN_PASSWORD.txt');
    fs.writeFileSync(f, `username: admin\npassword: ${pw}\n(delete this file after you have logged in and changed the password)\n`, { mode: 0o600 });
    console.log(`First run: admin account created. Its password is in ${f}`);
  };

  // ---- auth helpers ----
  const sessionUser = async (req) => {
    const tok = A.parseCookies(req.headers.cookie).sb_session;
    if (!tok) return null;
    const row = await db.get(
      'SELECT u.id, u.username, u.role, u.device_id, u.device_user_id, u.active, s.expires_at FROM sessions s JOIN app_users u ON u.id = s.app_user_id WHERE s.token_hash = ?', [A.sha256(tok)]);
    if (!row || !Number(row.active) || row.expires_at < nowIso()) return null;
    return { id: Number(row.id), username: row.username, role: row.role, deviceId: row.device_id == null ? null : Number(row.device_id), deviceUserId: row.device_user_id == null ? null : Number(row.device_user_id) };
  };
  const requireUser = async (req) => { const u = await sessionUser(req); if (!u) throw new HttpError(401, 'login required'); return u; };
  const bridgeDevice = async (req) => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    if (!m) throw new HttpError(401, 'bridge token required');
    const d = await db.get('SELECT * FROM devices WHERE token_hash = ?', [A.sha256(m[1])]);
    if (!d) throw new HttpError(401, 'unknown bridge token');
    return { ...d, id: Number(d.id) };
  };
  // CSRF guard for state-changing requests. Behind a proxy that rewrites Host, set PUBLIC_ORIGIN (e.g. https://att.example.com).
  const checkOrigin = (req) => {
    const o = req.headers.origin;
    if (!o) return;
    let ok = false;
    try { ok = cfg.publicOrigin ? o === cfg.publicOrigin : new URL(o).host === req.headers.host; } catch { ok = false; }
    if (!ok) throw new HttpError(403, 'cross-origin request refused');
  };
  // Client address for login throttling: the proxy's X-Forwarded-For only when TRUST_PROXY=1 (otherwise anyone could spoof it).
  const clientIp = (req) => (cfg.trustProxy ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '') || req.socket.remoteAddress;

  // viewer scope: only their own punches (server-side; client filters are ignored)
  const scope = (user) => (A.can.viewAll(user) ? { sql: '', params: [] } : { sql: ' AND p.device_id = ? AND p.user_id = ?', params: [user.deviceId ?? -1, user.deviceUserId ?? -1] });

  const expireStale = async () => {
    const t = Date.now();
    await db.run("UPDATE sync_requests SET status='failed', finished_at=?, error_text=? WHERE status='pending' AND requested_at < ?", [nowIso(), 'The bridge did not pick up the request (is it running?)', new Date(t - PENDING_TIMEOUT_MS).toISOString()]);
    await db.run("UPDATE sync_requests SET status='failed', finished_at=?, error_text=? WHERE status='running' AND started_at < ?", [nowIso(), 'The bridge started but never reported a result', new Date(t - RUNNING_TIMEOUT_MS).toISOString()]);
  };
  const reqView = (r) => ({ id: Number(r.id), status: r.status, requestedAt: r.requested_at, startedAt: r.started_at, finishedAt: r.finished_at, newPunches: r.new_punches == null ? null : Number(r.new_punches), error: r.error_text });

  // ---- routes ----
  const routes = [];
  const on = (method, pattern, fn) => routes.push({ method, re: new RegExp(`^${pattern}$`), fn });

  // session
  on('POST', '/api/login', async (req, res) => {
    checkOrigin(req);
    const { username = '', password = '' } = await readJson(req, 10000);
    const key = `${clientIp(req)}|${String(username).toLowerCase()}`;
    if (A.throttle.blocked(key)) throw new HttpError(429, 'too many attempts, try again in a few minutes');
    const u = await db.get('SELECT * FROM app_users WHERE username = ?', [String(username)]);
    if (!u || !Number(u.active) || !A.verifyPassword(String(password), u.password_hash)) { A.throttle.fail(key); throw new HttpError(401, 'wrong username or password'); }
    A.throttle.ok(key);
    const tok = A.randomToken();
    await db.run('INSERT INTO sessions (token_hash, app_user_id, expires_at) VALUES (?,?,?)', [A.sha256(tok), u.id, new Date(Date.now() + cfg.sessionHours * 3600000).toISOString()]);
    const cookie = `sb_session=${tok}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${cfg.sessionHours * 3600}${cfg.cookieSecure ? '; Secure' : ''}`;
    send(res, 200, { user: { username: u.username, role: u.role } }, { 'Set-Cookie': cookie });
  });
  on('POST', '/api/logout', async (req, res) => {
    checkOrigin(req);
    const tok = A.parseCookies(req.headers.cookie).sb_session;
    if (tok) await db.run('DELETE FROM sessions WHERE token_hash = ?', [A.sha256(tok)]);
    send(res, 200, { ok: true }, { 'Set-Cookie': 'sb_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
  });
  on('GET', '/api/me', async (req, res) => { const u = await requireUser(req); send(res, 200, { user: { username: u.username, role: u.role, deviceUserId: u.deviceUserId }, canSync: A.can.sync(u), canManageUsers: A.can.manageUsers(u) }); });

  // attendance data (web)
  on('GET', '/api/punches', async (req, res, q) => {
    const u = await requireUser(req); const sc = scope(u);
    const where = ['1=1']; const params = [];
    if (q.from && DATE_RE.test(q.from)) { where.push('p.device_time >= ?'); params.push(`${q.from} 00:00:00`); }
    if (q.to && DATE_RE.test(q.to)) { where.push('p.device_time <= ?'); params.push(`${q.to} 23:59:59`); }
    if (q.user && /^\d+$/.test(q.user) && A.can.viewAll(u)) { where.push('p.user_id = ?'); params.push(Number(q.user)); }
    const limit = Math.min(Math.max(parseInt(q.limit || '100', 10) || 100, 1), 500);
    const offset = Math.max(parseInt(q.offset || '0', 10) || 0, 0);
    const base = `FROM punches p LEFT JOIN device_users du ON du.device_id = p.device_id AND du.user_id = p.user_id WHERE ${where.join(' AND ')}${sc.sql}`;
    const total = Number((await db.get(`SELECT COUNT(*) AS n ${base}`, [...params, ...sc.params])).n);
    const rows = await db.all(`SELECT p.id, p.device_id, p.user_id, du.display_name, p.device_time, p.verify_method, p.status ${base} ORDER BY p.device_time DESC, p.id DESC LIMIT ${limit} OFFSET ${offset}`, [...params, ...sc.params]);
    send(res, 200, { total, rows: rows.map((r) => ({ id: Number(r.id), deviceId: Number(r.device_id), userId: Number(r.user_id), name: r.display_name || null, deviceTime: r.device_time, method: r.verify_method, status: r.status })) });
  });

  on('GET', '/api/attendance/daily', async (req, res, q) => {
    const u = await requireUser(req); const sc = scope(u);
    const date = DATE_RE.test(q.date || '') ? q.date : new Date().toISOString().slice(0, 10);
    const rows = await db.all(
      `SELECT p.user_id, du.display_name, MIN(p.device_time) AS first_in, MAX(p.device_time) AS last_out, COUNT(*) AS n
       FROM punches p LEFT JOIN device_users du ON du.device_id = p.device_id AND du.user_id = p.user_id
       WHERE p.device_time >= ? AND p.device_time <= ?${sc.sql} GROUP BY p.user_id, du.display_name ORDER BY p.user_id`, [`${date} 00:00:00`, `${date} 23:59:59`, ...sc.params]);
    send(res, 200, { date, rows: rows.map((r) => ({ userId: Number(r.user_id), name: r.display_name || null, firstPunch: r.first_in, lastPunch: r.last_out, punches: Number(r.n) })) });
  });

  on('GET', '/api/users', async (req, res) => {
    const u = await requireUser(req);
    const rows = await db.all(
      `SELECT x.user_id, du.display_name, du.privilege FROM (SELECT user_id FROM device_users UNION SELECT user_id FROM punches) x
       LEFT JOIN device_users du ON du.user_id = x.user_id ORDER BY x.user_id`);
    const own = (r) => A.can.viewAll(u) || Number(r.user_id) === u.deviceUserId;
    send(res, 200, { users: rows.filter(own).map((r) => ({ userId: Number(r.user_id), name: r.display_name || null, privilege: r.privilege == null ? null : Number(r.privilege) })) });
  });
  on('PUT', '/api/users/(\\d+)', async (req, res, q, m) => {
    checkOrigin(req); const u = await requireUser(req);
    if (!A.can.manageUsers(u)) throw new HttpError(403, 'admin only');
    const { displayName = '' } = await readJson(req, 10000);
    const dev = await db.get('SELECT id FROM devices ORDER BY id LIMIT 1');
    if (!dev) throw new HttpError(409, 'no device registered');
    await db.run(
      `INSERT INTO device_users (device_id, user_id, display_name, updated_at) VALUES (?,?,?,?)
       ON CONFLICT (device_id, user_id) DO UPDATE SET display_name = excluded.display_name`, [dev.id, Number(m[1]), String(displayName).trim().slice(0, 100) || null, nowIso()]);
    broadcast('users');
    send(res, 200, { ok: true });
  });

  on('GET', '/api/status', async (req, res) => {
    await requireUser(req); await expireStale();
    const devs = await db.all('SELECT * FROM devices ORDER BY id');
    const out = [];
    for (const d of devs) {
      const last = await db.get('SELECT MAX(device_time) AS t, COUNT(*) AS n FROM punches WHERE device_id = ?', [d.id]);
      const active = await db.get("SELECT * FROM sync_requests WHERE device_id = ? AND status IN ('pending','running') ORDER BY id DESC LIMIT 1", [d.id]);
      out.push({
        id: Number(d.id), name: d.name, serial: d.serial_no, timezone: d.timezone,
        bridgeOnline: !!d.last_seen_at && Date.now() - Date.parse(d.last_seen_at) < BRIDGE_ONLINE_MS,
        bridgeLastSeen: d.last_seen_at, deviceReachable: d.device_reachable == null ? null : !!Number(d.device_reachable),
        lastError: d.last_error, lastSyncAt: d.last_sync_at, deviceLogCount: d.device_log_count == null ? null : Number(d.device_log_count),
        lastPunchTime: last.t, storedPunches: Number(last.n), activeSync: active ? reqView(active) : null,
      });
    }
    send(res, 200, { devices: out });
  });

  // sync button
  on('POST', '/api/sync-requests', async (req, res) => {
    checkOrigin(req); const u = await requireUser(req);
    if (!A.can.sync(u)) throw new HttpError(403, 'your role cannot request a sync');
    const body = await readJson(req, 10000);
    await expireStale();
    const dev = body.deviceId ? await db.get('SELECT id FROM devices WHERE id = ?', [Number(body.deviceId)]) : await db.get('SELECT id FROM devices ORDER BY id LIMIT 1');
    if (!dev) throw new HttpError(409, 'no device registered yet');
    const existing = await db.get("SELECT * FROM sync_requests WHERE device_id = ? AND status IN ('pending','running') ORDER BY id DESC LIMIT 1", [dev.id]);
    if (existing) return send(res, 200, { ...reqView(existing), reused: true });
    const id = await db.insertId('INSERT INTO sync_requests (device_id, requested_by, requested_at, status) VALUES (?,?,?,?)', [dev.id, u.id, nowIso(), 'pending']);
    wakeBridge(Number(dev.id));
    send(res, 201, reqView(await db.get('SELECT * FROM sync_requests WHERE id = ?', [id])));
  });
  on('GET', '/api/sync-requests/(\\d+)', async (req, res, q, m) => {
    await requireUser(req); await expireStale();
    const r = await db.get('SELECT * FROM sync_requests WHERE id = ?', [Number(m[1])]);
    if (!r) throw new HttpError(404, 'no such sync request');
    send(res, 200, reqView(r));
  });

  // app users (admin)
  on('GET', '/api/app-users', async (req, res) => {
    const u = await requireUser(req); if (!A.can.manageUsers(u)) throw new HttpError(403, 'admin only');
    const rows = await db.all('SELECT id, username, role, device_user_id, active FROM app_users ORDER BY id');
    send(res, 200, { users: rows.map((r) => ({ id: Number(r.id), username: r.username, role: r.role, deviceUserId: r.device_user_id == null ? null : Number(r.device_user_id), active: !!Number(r.active) })) });
  });
  on('POST', '/api/app-users', async (req, res) => {
    checkOrigin(req); const u = await requireUser(req); if (!A.can.manageUsers(u)) throw new HttpError(403, 'admin only');
    const b = await readJson(req, 10000);
    if (!/^[A-Za-z0-9._-]{3,40}$/.test(b.username || '')) throw new HttpError(400, 'username must be 3-40 letters, digits, . _ -');
    if (!A.ROLES.includes(b.role)) throw new HttpError(400, `role must be one of ${A.ROLES.join(', ')}`);
    if (typeof b.password !== 'string' || b.password.length < 10) throw new HttpError(400, 'password must be at least 10 characters');
    if (b.role === 'viewer' && !/^\d+$/.test(String(b.deviceUserId ?? ''))) throw new HttpError(400, 'a viewer must be linked to a device user ID');
    const dev = await db.get('SELECT id FROM devices ORDER BY id LIMIT 1');
    try {
      await db.run('INSERT INTO app_users (username, password_hash, role, device_id, device_user_id, active, created_at) VALUES (?,?,?,?,?,?,?)',
        [b.username, A.hashPassword(b.password), b.role, dev ? dev.id : null, b.deviceUserId == null || b.deviceUserId === '' ? null : Number(b.deviceUserId), 1, nowIso()]);
    } catch (e) { if (/unique|duplicate/i.test(String(e.message))) throw new HttpError(409, 'username already exists'); throw e; }
    send(res, 201, { ok: true });
  });
  on('PATCH', '/api/app-users/(\\d+)', async (req, res, q, m) => {
    checkOrigin(req); const u = await requireUser(req); if (!A.can.manageUsers(u)) throw new HttpError(403, 'admin only');
    const b = await readJson(req, 10000); const id = Number(m[1]);
    const target = await db.get('SELECT * FROM app_users WHERE id = ?', [id]);
    if (!target) throw new HttpError(404, 'no such user');
    if (b.role !== undefined && !A.ROLES.includes(b.role)) throw new HttpError(400, 'bad role');
    if (id === u.id && (b.active === false || (b.role && b.role !== 'admin'))) throw new HttpError(400, 'you cannot demote or disable yourself');
    if (b.password !== undefined) { if (typeof b.password !== 'string' || b.password.length < 10) throw new HttpError(400, 'password must be at least 10 characters'); await db.run('UPDATE app_users SET password_hash = ? WHERE id = ?', [A.hashPassword(b.password), id]); await db.run('DELETE FROM sessions WHERE app_user_id = ?', [id]); }
    if (b.role !== undefined) await db.run('UPDATE app_users SET role = ? WHERE id = ?', [b.role, id]);
    if (b.deviceUserId !== undefined) await db.run('UPDATE app_users SET device_user_id = ? WHERE id = ?', [b.deviceUserId === null || b.deviceUserId === '' ? null : Number(b.deviceUserId), id]);
    if (b.active !== undefined) { await db.run('UPDATE app_users SET active = ? WHERE id = ?', [b.active ? 1 : 0, id]); if (!b.active) await db.run('DELETE FROM sessions WHERE app_user_id = ?', [id]); }
    send(res, 200, { ok: true });
  });

  // ---- offices (devices) and pairing (admin) ----
  const PAIRING_MINUTES = 30;
  const issueCode = async (deviceId) => {
    await db.run('DELETE FROM pairing_codes WHERE device_id = ? AND used_at IS NULL', [deviceId]); // only the newest unused code works
    const code = A.pairingCode();
    const expiresAt = new Date(Date.now() + PAIRING_MINUTES * 60000).toISOString();
    await db.run('INSERT INTO pairing_codes (code_hash, device_id, expires_at, created_at) VALUES (?,?,?,?)', [A.sha256(code), deviceId, expiresAt, nowIso()]);
    return { pairingCode: `${code.slice(0, 4)}-${code.slice(4)}`, expiresAt };
  };
  const deviceView = (d) => ({ id: Number(d.id), name: d.name, serial: d.serial_no, timezone: d.timezone, paired: d.token_hash !== '', bridgeLastSeen: d.last_seen_at, bridgeVersion: d.bridge_version });

  on('GET', '/api/devices', async (req, res) => {
    const u = await requireUser(req); if (!A.can.manageUsers(u)) throw new HttpError(403, 'admin only');
    send(res, 200, { devices: (await db.all('SELECT * FROM devices ORDER BY id')).map(deviceView) });
  });
  on('POST', '/api/devices', async (req, res) => {
    checkOrigin(req); const u = await requireUser(req); if (!A.can.manageUsers(u)) throw new HttpError(403, 'admin only');
    const b = await readJson(req, 10000);
    const name = String(b.name || '').trim();
    if (name.length < 2 || name.length > 80) throw new HttpError(400, 'name must be 2-80 characters');
    let serial = String(b.serial || '').trim();
    if (serial && !/^[A-Za-z0-9._-]{3,40}$/.test(serial)) throw new HttpError(400, 'serial must be 3-40 letters, digits, . _ -');
    if (!serial) serial = `site-${A.randomToken(5).replace(/[^A-Za-z0-9]/g, 'x')}`;
    const tz = String(b.timezone || '').trim() || cfg.defaultTimezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { throw new HttpError(400, `unknown time zone: ${tz}`); }
    let id;
    try { id = await db.insertId('INSERT INTO devices (serial_no, name, timezone, token_hash, created_at) VALUES (?,?,?,?,?)', [serial, name, tz, '', nowIso()]); }
    catch (e) { if (/unique|duplicate/i.test(String(e.message))) throw new HttpError(409, 'that serial number is already registered'); throw e; }
    send(res, 201, { device: deviceView(await db.get('SELECT * FROM devices WHERE id = ?', [id])), ...(await issueCode(Number(id))) });
  });
  on('POST', '/api/devices/(\\d+)/pairing-code', async (req, res, q, m) => {
    checkOrigin(req); const u = await requireUser(req); if (!A.can.manageUsers(u)) throw new HttpError(403, 'admin only');
    const d = await db.get('SELECT id FROM devices WHERE id = ?', [Number(m[1])]);
    if (!d) throw new HttpError(404, 'no such office');
    send(res, 200, await issueCode(Number(d.id)));
  });

  // Called by the installer on the office PC. No login: the one-time code is the credential (30 min, single use, throttled).
  on('POST', '/api/bridge/enroll', async (req, res) => {
    const key = `enroll|${clientIp(req)}`;
    if (A.throttle.blocked(key)) throw new HttpError(429, 'too many attempts, wait a few minutes');
    const b = await readJson(req, 5000);
    const code = A.normalizeCode(b.code);
    const row = code.length === 8 ? await db.get('SELECT * FROM pairing_codes WHERE code_hash = ?', [A.sha256(code)]) : null;
    if (!row || row.used_at || row.expires_at < nowIso()) { A.throttle.fail(key); throw new HttpError(400, 'invalid or expired pairing code'); }
    const claimed = await db.run('UPDATE pairing_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL', [nowIso(), row.code_hash]);
    if (!claimed.changes) throw new HttpError(400, 'invalid or expired pairing code');
    const token = A.randomToken(32);
    await db.run('UPDATE devices SET token_hash = ?, last_error = NULL, bridge_version = ? WHERE id = ?', [A.sha256(token), String(b.version || '').slice(0, 40), row.device_id]); // a new token replaces (revokes) the old one
    A.throttle.ok(key);
    const d = await db.get('SELECT * FROM devices WHERE id = ?', [row.device_id]);
    broadcast('status');
    send(res, 200, { token, deviceId: Number(d.id), name: d.name, timezone: d.timezone });
  });

  // live events
  on('GET', '/api/events', async (req, res) => {
    await requireUser(req);
    // X-Accel-Buffering: tells nginx not to buffer this stream (otherwise live updates arrive in bursts or never)
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', ...extraHeaders });
    res.write('event: hello\ndata: {}\n\n');
    sse.add(res);
    const ka = setInterval(() => res.write(': keepalive\n\n'), 25000);
    req.on('close', () => { clearInterval(ka); sse.delete(res); });
    return 'handled';
  });

  // ---- bridge API (token auth) ----
  on('POST', '/api/bridge/punches', async (req, res) => {
    const dev = await bridgeDevice(req);
    const { punches } = await readJson(req);
    if (!Array.isArray(punches) || punches.length > 5000) throw new HttpError(400, 'punches must be an array of at most 5000');
    for (const p of punches) if (!Number.isInteger(p.userId) || p.userId < 0 || !DEVTIME_RE.test(p.deviceTime || '')) throw new HttpError(400, `bad punch: ${JSON.stringify(p).slice(0, 120)}`);
    let accepted = 0;
    const received = nowIso();
    await db.tx(async (t) => {
      for (const p of punches) {
        const r = await t.run(
          `INSERT INTO punches (device_id, user_id, device_time, punched_at_utc, flags, verify_method, status, received_at) VALUES (?,?,?,?,?,?,?,?)
           ON CONFLICT (device_id, user_id, device_time) DO NOTHING`,
          [dev.id, p.userId, p.deviceTime, localToUtcIso(p.deviceTime, dev.timezone), p.flags ?? null, String(p.verifyMethod || '').slice(0, 20), String(p.status || '').slice(0, 20), received]);
        accepted += r.changes;
      }
    });
    if (accepted > 0) broadcast('punches', { added: accepted });
    send(res, 200, { accepted, duplicates: punches.length - accepted });
  });
  on('POST', '/api/bridge/users', async (req, res) => {
    const dev = await bridgeDevice(req);
    const { users } = await readJson(req);
    if (!Array.isArray(users) || users.length > 5000) throw new HttpError(400, 'users must be an array');
    await db.tx(async (t) => {
      for (const x of users) {
        if (!Number.isInteger(x.userId) || x.userId < 0) throw new HttpError(400, 'bad userId');
        await t.run(
          `INSERT INTO device_users (device_id, user_id, privilege, backup_nos, updated_at) VALUES (?,?,?,?,?)
           ON CONFLICT (device_id, user_id) DO UPDATE SET privilege = excluded.privilege, backup_nos = excluded.backup_nos, updated_at = excluded.updated_at`,
          [dev.id, x.userId, x.privilege ?? null, JSON.stringify(x.backupNos || []), nowIso()]);
      }
    });
    broadcast('users');
    send(res, 200, { ok: true, count: users.length });
  });
  on('POST', '/api/bridge/heartbeat', async (req, res) => {
    const dev = await bridgeDevice(req);
    const b = await readJson(req, 20000);
    await db.run('UPDATE devices SET last_seen_at=?, device_reachable=?, bridge_version=?, last_error=?, device_log_count=COALESCE(?, device_log_count), last_sync_at=COALESCE(?, last_sync_at) WHERE id=?',
      [nowIso(), b.deviceReachable == null ? null : (b.deviceReachable ? 1 : 0), String(b.bridgeVersion || '').slice(0, 40), b.lastError ? String(b.lastError).slice(0, 300) : null, Number.isInteger(b.deviceLogCount) ? b.deviceLogCount : null, b.lastSyncAt || null, dev.id]);
    broadcast('status');
    send(res, 200, { ok: true });
  });
  on('GET', '/api/bridge/commands', async (req, res, q) => {
    const dev = await bridgeDevice(req);
    await db.run('UPDATE devices SET last_seen_at = ? WHERE id = ?', [nowIso(), dev.id]);
    const take = async () => {
      await expireStale();
      const rows = await db.all("SELECT id FROM sync_requests WHERE device_id = ? AND status = 'pending' ORDER BY id", [dev.id]);
      for (const r of rows) await db.run("UPDATE sync_requests SET status='running', started_at=? WHERE id=? AND status='pending'", [nowIso(), r.id]);
      return rows.map((r) => ({ id: Number(r.id), type: 'sync' }));
    };
    let cmds = await take();
    if (!cmds.length) {
      const waitMs = Math.min(Math.max(parseInt(q.wait || '0', 10) || 0, 0), 30) * 1000;
      if (waitMs) {
        await new Promise((resolve) => {
          const set = waiters.get(dev.id) || new Set(); waiters.set(dev.id, set);
          const done = () => { clearTimeout(timer); set.delete(done); resolve(); };
          const timer = setTimeout(done, waitMs);
          set.add(done); req.on('close', done);
        });
        if (!res.destroyed) cmds = await take();
      }
    }
    if (!res.destroyed) send(res, 200, { commands: cmds });
    return 'handled';
  });
  on('POST', '/api/bridge/commands/(\\d+)/result', async (req, res, q, m) => {
    const dev = await bridgeDevice(req);
    const b = await readJson(req, 20000);
    if (!['done', 'failed'].includes(b.state)) throw new HttpError(400, 'state must be done or failed');
    const r = await db.run('UPDATE sync_requests SET status=?, finished_at=?, new_punches=?, error_text=? WHERE id=? AND device_id=?',
      [b.state, nowIso(), Number.isInteger(b.newPunches) ? b.newPunches : null, b.error ? String(b.error).slice(0, 500) : null, Number(m[1]), dev.id]);
    if (!r.changes) throw new HttpError(404, 'no such command for this device');
    broadcast('sync', { id: Number(m[1]), state: b.state });
    send(res, 200, { ok: true });
  });

  // ---- static ----
  const serveStatic = (req, res, pathname) => {
    const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
    const file = path.join(ROOT, 'web', path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(path.join(ROOT, 'web'))) throw new HttpError(403, 'forbidden');
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new HttpError(404, 'not found');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store', ...SEC_HEADERS, ...extraHeaders });
    fs.createReadStream(file).pipe(res);
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    try {
      if (url.pathname.startsWith('/api/')) {
        for (const r of routes) {
          const m = r.method === req.method && r.re.exec(url.pathname);
          if (m) { const q = Object.fromEntries(url.searchParams); const out = await r.fn(req, res, q, m); if (out === 'handled') return; return; }
        }
        throw new HttpError(404, 'no such endpoint');
      }
      if (req.method !== 'GET') throw new HttpError(405, 'method not allowed');
      serveStatic(req, res, url.pathname);
    } catch (e) {
      const status = e.status || 500;
      if (status === 500) console.error('error', req.method, url.pathname, e);
      if (!res.headersSent) send(res, status, { error: status === 500 ? 'internal error' : e.message });
    }
  });

  await bootstrapAdmin();
  return {
    db, server,
    listen: () => new Promise((resolve) => server.listen(cfg.port, cfg.host, () => resolve(server.address().port))),
    close: async () => { for (const r of sse) r.end(); server.closeAllConnections?.(); await new Promise((r) => server.close(r)); await db.close(); },
  };
};

const loadConfig = (env = process.env) => ({
  port: Number(env.PORT || 8090), // not 8080: that is commonly taken by other web servers
  host: env.HOST || '127.0.0.1',
  dataDir: path.resolve(env.DATA_DIR || path.join(ROOT, 'server', 'data')),
  databaseUrl: env.DATABASE_URL || '',
  cookieSecure: env.COOKIE_SECURE === '1',
  trustProxy: env.TRUST_PROXY === '1',
  publicOrigin: (env.PUBLIC_ORIGIN || '').replace(/\/+$/, ''),
  sessionHours: Number(env.SESSION_HOURS || 12),
  defaultTimezone: env.DEFAULT_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone,
});

if (require.main === module) {
  const cfg = loadConfig();
  createApp(cfg).then(async (app) => {
    const port = await app.listen();
    console.log(`Sahayogi Biometrics server on http://${cfg.host}:${port}  (${cfg.databaseUrl ? 'PostgreSQL' : 'SQLite ' + path.join(cfg.dataDir, 'sahayogi.db')})`);
    const n = Number((await app.db.get('SELECT COUNT(*) AS n FROM devices')).n);
    if (!n) console.log('No device registered yet. Run:  node server/cli.js add-device --serial <SERIAL> --name "<NAME>"');
  }).catch((e) => { console.error(e.message); process.exit(1); });
}

module.exports = { createApp, loadConfig, localToUtcIso };
