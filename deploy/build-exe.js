'use strict';
// Builds dist/SahayogiBridge.exe: the bridge agent bundled into ONE file and injected into a copy of node.exe
// (Node "single executable application", built in: no packages, no installer tool needed).
//
//   node deploy/build-exe.js --server-url https://attendance.example.com      (address baked in: the installer will not ask)
//   node deploy/build-exe.js                                                  (no address baked in: the installer asks for it)
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const dist = path.join(root, 'dist');
const argv = process.argv.slice(2);
const serverUrl = (() => { const i = argv.indexOf('--server-url'); return i >= 0 ? argv[i + 1] : ''; })();
if (serverUrl && !/^https?:\/\/[^\s'"\\]+$/.test(serverUrl)) throw new Error(`--server-url looks wrong: ${serverUrl}`);

// A tiny CommonJS bundler: SEA can only start from ONE script, so the project's own modules are packed into it.
const modules = ['shared/protocol.js', 'bridge/device.js', 'bridge/outbox.js', 'bridge/discover.js', 'bridge/index.js', 'bridge/agent.js'];
const ENTRY = 'bridge/agent.js';
const body = modules.map((m) => `${JSON.stringify(m)}: function (module, exports, require, __dirname, __filename) {\n${fs.readFileSync(path.join(root, m), 'utf8')}\n}`).join(',\n');

let bundle = `'use strict';
const __modules = {\n${body}\n};
const __cache = {};
const __nodeRequire = require;
const __join = (from, rel) => { const parts = from.split('/').slice(0, -1).concat(rel.split('/')); const out = []; for (const p of parts) { if (p === '..') out.pop(); else if (p !== '.') out.push(p); } return out.join('/'); };
const __load = (id) => {
  if (__cache[id]) return __cache[id].exports;
  const module = { exports: {} }; __cache[id] = module;
  const req = (name) => (name.startsWith('.') ? __load(__join(id, name.endsWith('.js') ? name : name + '.js')) : __nodeRequire(name));
  req.main = __cache[${JSON.stringify(ENTRY)}];
  __modules[id].call(module.exports, module, module.exports, req, id.split('/').slice(0, -1).join('/'), id);
  return module.exports;
};
__load(${JSON.stringify(ENTRY)});
`;
if (serverUrl) {
  if (!bundle.includes("'%%SERVER_URL%%'")) throw new Error('placeholder for the server URL not found in the bundle');
  bundle = bundle.replace("'%%SERVER_URL%%'", JSON.stringify(serverUrl));
}

fs.mkdirSync(dist, { recursive: true });
fs.writeFileSync(path.join(dist, 'bundle.js'), bundle);
fs.writeFileSync(path.join(dist, 'sea-config.json'), JSON.stringify({ main: 'bundle.js', output: 'SahayogiBridge.exe', disableExperimentalSEAWarning: true, useCodeCache: false }, null, 2));

const r = spawnSync(process.execPath, ['--build-sea', 'sea-config.json'], { cwd: dist, encoding: 'utf8' });
if (r.status !== 0) { console.error(r.stdout, r.stderr); throw new Error('building the executable failed'); }
const exe = path.join(dist, 'SahayogiBridge.exe');
console.log(`built ${exe} (${(fs.statSync(exe).size / 1048576).toFixed(1)} MB), Node ${process.version}, server address ${serverUrl ? `baked in: ${serverUrl}` : 'NOT baked in (installer will ask)'}`);
