'use strict';
// Behaviour needed when the server sits behind an HTTPS reverse proxy (layout B).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createApp } = require('../server/index');

const req = (port, method, p, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const data = body ? JSON.stringify(body) : null;
  const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
    const parts = []; res.on('data', (c) => parts.push(c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(parts).toString() }));
    res.on('close', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(parts).toString() }));
  });
  r.on('error', reject);
  if (data) r.write(data);
  r.end();
});

const mkApp = async (extra) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sahayogi-proxy-'));
  const app = await createApp({ port: 0, host: '127.0.0.1', dataDir, databaseUrl: '', cookieSecure: false, sessionHours: 1, trustProxy: false, publicOrigin: '', ...extra });
  const port = await app.listen();
  const pw = /password: (\S+)/.exec(fs.readFileSync(path.join(dataDir, 'INITIAL_ADMIN_PASSWORD.txt'), 'utf8'))[1];
  return { app, port, pw };
};

test('behind an HTTPS proxy: public origin accepted, Secure cookie, HSTS, SSE not buffered', async (t) => {
  const { app, port, pw } = await mkApp({ cookieSecure: true, trustProxy: true, publicOrigin: 'https://att.example.com' });
  t.after(() => app.close());
  const proxyHeaders = { Host: 'att.example.com', Origin: 'https://att.example.com' };

  const bad = await req(port, 'POST', '/api/login', { headers: { Host: 'att.example.com', Origin: 'https://evil.example.com' }, body: { username: 'admin', password: pw } });
  assert.equal(bad.status, 403, 'a different origin is refused');

  const ok = await req(port, 'POST', '/api/login', { headers: proxyHeaders, body: { username: 'admin', password: pw } });
  assert.equal(ok.status, 200);
  const cookie = ok.headers['set-cookie'][0];
  assert.match(cookie, /; Secure/); assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Strict/);
  assert.match(ok.headers['strict-transport-security'], /max-age=\d+/);

  const page = await req(port, 'GET', '/', { headers: { Host: 'att.example.com' } });
  assert.match(page.headers['strict-transport-security'], /max-age/);

  const sse = await new Promise((resolve) => {
    const r = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { Cookie: cookie.split(';')[0], Host: 'att.example.com' } }, (res) => { resolve(res); });
    r.on('error', () => {});
  });
  assert.equal(sse.statusCode, 200);
  assert.equal(sse.headers['x-accel-buffering'], 'no');
  sse.destroy();
});

test('login throttle: with TRUST_PROXY the forwarded client address is used', async (t) => {
  const { app, port } = await mkApp({ trustProxy: true });
  t.after(() => app.close());
  const attempt = (xff) => req(port, 'POST', '/api/login', { headers: { 'X-Forwarded-For': xff }, body: { username: 'throttle-a', password: 'wrong-wrong' } });
  for (let i = 0; i < 8; i++) assert.equal((await attempt('10.0.0.1')).status, 401);
  assert.equal((await attempt('10.0.0.1')).status, 429, 'blocked after 8 failures from that client');
  assert.equal((await attempt('10.0.0.2')).status, 401, 'another client behind the same proxy is not blocked');
});

test('login throttle: WITHOUT TRUST_PROXY a spoofed X-Forwarded-For cannot dodge the limit', async (t) => {
  const { app, port } = await mkApp({ trustProxy: false });
  t.after(() => app.close());
  for (let i = 0; i < 8; i++) assert.equal((await req(port, 'POST', '/api/login', { headers: { 'X-Forwarded-For': `9.9.9.${i}` }, body: { username: 'throttle-b', password: 'wrong-wrong' } })).status, 401);
  assert.equal((await req(port, 'POST', '/api/login', { headers: { 'X-Forwarded-For': '9.9.9.200' }, body: { username: 'throttle-b', password: 'wrong-wrong' } })).status, 429);
});
