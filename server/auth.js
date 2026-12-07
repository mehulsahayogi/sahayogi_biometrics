'use strict';
const crypto = require('node:crypto');

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

// scrypt$N$r$p$salt$hash  (all node:crypto, no dependencies)
const hashPassword = (password) => {
  const salt = crypto.randomBytes(16);
  const N = 16384, r = 8, p = 1;
  const hash = crypto.scryptSync(password, salt, 64, { N, r, p });
  return ['scrypt', N, r, p, salt.toString('base64'), hash.toString('base64')].join('$');
};

const verifyPassword = (password, stored) => {
  const [kind, N, r, p, saltB64, hashB64] = String(stored).split('$');
  if (kind !== 'scrypt') return false;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = crypto.scryptSync(password, Buffer.from(saltB64, 'base64'), expected.length, { N: +N, r: +r, p: +p });
  return crypto.timingSafeEqual(actual, expected);
};

// Pairing codes: 8 characters, no look-alikes (no 0/O, 1/I/L), unbiased (rejection sampling). Shown as XXXX-XXXX.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // 31 symbols
const pairingCode = () => {
  let s = '';
  while (s.length < 8) for (const b of crypto.randomBytes(16)) { if (b < 248 && s.length < 8) s += CODE_ALPHABET[b % 31]; } // 248 = 31 * 8
  return s;
};
const normalizeCode = (input) => String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

const ROLES = ['admin', 'manager', 'viewer'];
const can = {
  sync: (u) => u.role === 'admin' || u.role === 'manager',
  viewAll: (u) => u.role === 'admin' || u.role === 'manager',
  manageUsers: (u) => u.role === 'admin',
};

const parseCookies = (header = '') => Object.fromEntries(header.split(';').map((c) => c.trim().split('=')).filter((x) => x[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));

// Very small in-memory login throttle: 8 failures per 5 minutes per IP+username.
const attempts = new Map();
const throttle = {
  blocked: (key) => { const a = attempts.get(key); return !!a && a.count >= 8 && Date.now() - a.first < 300000; },
  fail: (key) => { const a = attempts.get(key); if (!a || Date.now() - a.first > 300000) attempts.set(key, { count: 1, first: Date.now() }); else a.count++; },
  ok: (key) => attempts.delete(key),
};

module.exports = { sha256, randomToken, hashPassword, verifyPassword, ROLES, can, parseCookies, throttle, pairingCode, normalizeCode };
