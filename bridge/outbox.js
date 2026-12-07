'use strict';
// Local SQLite store so punches survive a server outage or a bridge restart. node:sqlite, no dependencies.
const fs = require('node:fs');
const path = require('node:path');

class Outbox {
  constructor(file) {
    const { DatabaseSync } = require('node:sqlite'); // loaded only when a bridge actually runs (keeps `install` etc. quiet)
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS punches (
        user_id INTEGER NOT NULL, device_time TEXT NOT NULL, flags INTEGER, verify_method TEXT, status TEXT,
        uploaded INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, device_time));
      CREATE INDEX IF NOT EXISTS idx_pending ON punches (uploaded, device_time);
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);`);
  }

  // Returns how many records were new to the outbox.
  addPunches(records) {
    const ins = this.db.prepare('INSERT OR IGNORE INTO punches (user_id, device_time, flags, verify_method, status) VALUES (?,?,?,?,?)');
    let added = 0;
    this.db.exec('BEGIN');
    try {
      for (const r of records) added += Number(ins.run(r.userId, r.deviceTime, r.flags, r.verifyMethod, r.status).changes);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return added;
  }

  pending(limit = 1000) {
    return this.db.prepare('SELECT user_id AS userId, device_time AS deviceTime, flags, verify_method AS verifyMethod, status FROM punches WHERE uploaded = 0 ORDER BY device_time, user_id LIMIT ?').all(limit);
  }

  pendingCount() { return Number(this.db.prepare('SELECT COUNT(*) AS n FROM punches WHERE uploaded = 0').get().n); }

  markUploaded(rows) {
    const up = this.db.prepare('UPDATE punches SET uploaded = 1 WHERE user_id = ? AND device_time = ?');
    this.db.exec('BEGIN');
    try { for (const r of rows) up.run(r.userId, r.deviceTime); this.db.exec('COMMIT'); } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  get(k) { const r = this.db.prepare('SELECT v FROM meta WHERE k = ?').get(k); return r ? r.v : null; }
  set(k, v) { this.db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v').run(k, String(v)); }
  close() { this.db.close(); }
}

module.exports = { Outbox };
