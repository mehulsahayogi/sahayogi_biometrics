'use strict';
// Tiny database adapter. Default: SQLite (built into Node, no install). PostgreSQL: set DATABASE_URL and `npm install pg`.
// All SQL in this project uses `?` placeholders and portable syntax; timestamps are stored as ISO text.
const path = require('node:path');
const fs = require('node:fs');

const SCHEMA = (pg) => {
  const pk = pg ? 'BIGSERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
  return [
    `CREATE TABLE IF NOT EXISTS devices (
      id ${pk}, serial_no TEXT NOT NULL UNIQUE, name TEXT NOT NULL, timezone TEXT NOT NULL,
      token_hash TEXT NOT NULL, last_seen_at TEXT, device_reachable INTEGER, bridge_version TEXT,
      last_error TEXT, device_log_count INTEGER, last_sync_at TEXT, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS device_users (
      device_id BIGINT NOT NULL, user_id BIGINT NOT NULL, display_name TEXT, privilege INTEGER,
      backup_nos TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (device_id, user_id))`,
    `CREATE TABLE IF NOT EXISTS punches (
      id ${pk}, device_id BIGINT NOT NULL, user_id BIGINT NOT NULL, device_time TEXT NOT NULL,
      punched_at_utc TEXT NOT NULL, flags BIGINT, verify_method TEXT, status TEXT, received_at TEXT NOT NULL,
      UNIQUE (device_id, user_id, device_time))`,
    `CREATE INDEX IF NOT EXISTS idx_punches_time ON punches (device_id, device_time)`,
    `CREATE TABLE IF NOT EXISTS sync_requests (
      id ${pk}, device_id BIGINT NOT NULL, requested_by BIGINT, requested_at TEXT NOT NULL,
      status TEXT NOT NULL, started_at TEXT, finished_at TEXT, new_punches INTEGER, error_text TEXT)`,
    `CREATE TABLE IF NOT EXISTS app_users (
      id ${pk}, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, role TEXT NOT NULL,
      device_id BIGINT, device_user_id BIGINT, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS pairing_codes (
      code_hash TEXT PRIMARY KEY, device_id BIGINT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, app_user_id BIGINT NOT NULL, expires_at TEXT NOT NULL)`,
  ];
};

const toPg = (sql) => { let i = 0; return sql.replace(/\?/g, () => `$${++i}`); };

const openSqlite = (file) => {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const api = {
    dialect: 'sqlite',
    exec: async (sql) => { db.exec(sql); },
    run: async (sql, p = []) => { const r = db.prepare(sql).run(...p); return { changes: Number(r.changes), lastId: Number(r.lastInsertRowid) }; },
    all: async (sql, p = []) => db.prepare(sql).all(...p),
    get: async (sql, p = []) => db.prepare(sql).get(...p),
    insertId: async (sql, p = []) => Number(db.prepare(sql).run(...p).lastInsertRowid),
    // Passes the handle to fn so code is identical for SQLite and PostgreSQL. SQLite has one connection, so
    // the server must not interleave other requests' writes inside a transaction: all callbacks here are short.
    tx: (fn) => {
      const run = async () => { db.exec('BEGIN'); try { const r = await fn(api); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
      const result = chain.then(run, run);
      chain = result.catch(() => {}); // transactions run one at a time
      return result;
    },
    close: async () => db.close(),
  };
  let chain = Promise.resolve();
  return api;
};

const openPostgres = async (url) => {
  let pg;
  try { pg = require('pg'); } catch { throw new Error('DATABASE_URL is set but the "pg" package is not installed. Run: npm install pg'); }
  const pool = new pg.Pool({ connectionString: url });
  const q = (c, sql, p) => c.query(toPg(sql), p);
  const mk = (c) => ({
    dialect: 'postgres',
    exec: async (sql) => { await c.query(sql); },
    run: async (sql, p = []) => ({ changes: (await q(c, sql, p)).rowCount }),
    all: async (sql, p = []) => (await q(c, sql, p)).rows,
    get: async (sql, p = []) => (await q(c, sql, p)).rows[0],
    insertId: async (sql, p = []) => (await q(c, `${sql} RETURNING id`, p)).rows[0].id,
  });
  const base = mk(pool);
  return {
    ...base,
    tx: async (fn) => {
      const c = await pool.connect();
      try { await c.query('BEGIN'); const r = await fn(mk(c)); await c.query('COMMIT'); return r; }
      catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    },
    close: () => pool.end(),
  };
};

const openDb = async ({ databaseUrl, sqliteFile }) => {
  const db = databaseUrl ? await openPostgres(databaseUrl) : openSqlite(sqliteFile);
  for (const stmt of SCHEMA(db.dialect === 'postgres')) await db.exec(stmt);
  return db;
};

module.exports = { openDb };
