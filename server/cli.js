'use strict';
// Admin CLI.
//   node server/cli.js add-device --serial RSS... --name "Office" [--timezone Asia/Kolkata]
//   node server/cli.js reset-admin                (writes a new admin password to server/data/INITIAL_ADMIN_PASSWORD.txt)
// Secrets are written to files under server/data, never printed.
const fs = require('node:fs');
const path = require('node:path');
const { openDb } = require('./db');
const A = require('./auth');
const { loadConfig } = require('./index');

const args = process.argv.slice(2);
const cmd = args[0];
const opt = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };

(async () => {
  const cfg = loadConfig();
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const db = await openDb({ databaseUrl: cfg.databaseUrl, sqliteFile: path.join(cfg.dataDir, 'sahayogi.db') });
  try {
    if (cmd === 'add-device') {
      const serial = opt('serial'), name = opt('name');
      const tz = opt('timezone') || cfg.defaultTimezone;
      if (!serial || !name) throw new Error('usage: add-device --serial <SERIAL> --name "<NAME>" [--timezone <IANA zone>]');
      try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { throw new Error(`unknown time zone: ${tz}`); }
      const token = A.randomToken(32);
      await db.run('INSERT INTO devices (serial_no, name, timezone, token_hash, created_at) VALUES (?,?,?,?,?)', [serial, name, tz, A.sha256(token), new Date().toISOString()]);
      const f = path.join(cfg.dataDir, `device-${serial}.token`);
      fs.writeFileSync(f, token + '\n', { mode: 0o600 });
      console.log(`Device "${name}" (${serial}) registered, time zone ${tz}.`);
      console.log(`Bridge token written to: ${f}`);
    } else if (cmd === 'reset-admin') {
      const pw = A.randomToken(12);
      const r = await db.run("UPDATE app_users SET password_hash = ?, active = 1 WHERE username = 'admin'", [A.hashPassword(pw)]);
      if (!r.changes) throw new Error('no user named admin exists');
      await db.run("DELETE FROM sessions WHERE app_user_id IN (SELECT id FROM app_users WHERE username = 'admin')");
      const f = path.join(cfg.dataDir, 'INITIAL_ADMIN_PASSWORD.txt');
      fs.writeFileSync(f, `username: admin\npassword: ${pw}\n`, { mode: 0o600 });
      console.log(`New admin password written to: ${f}`);
    } else {
      console.log('commands: add-device, reset-admin');
      process.exitCode = 1;
    }
  } catch (e) {
    console.error(/unique|duplicate/i.test(e.message) ? 'That serial number is already registered.' : e.message);
    process.exitCode = 1;
  } finally { await db.close(); }
})();
