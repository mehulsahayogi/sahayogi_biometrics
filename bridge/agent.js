'use strict';
// SahayogiBridge.exe: ONE program that installs itself, pairs with the website, finds the attendance device on the LAN,
// and then runs as a background task. Pure Node.js standard library.
//
//   SahayogiBridge.exe                     first time: install wizard.  Afterwards: shows status
//   SahayogiBridge.exe install [--code XXXX-XXXX] [--server https://host] [--no-task] [--no-start]
//   SahayogiBridge.exe run                 what the scheduled task runs
//   SahayogiBridge.exe status | discover | repair --code XXXX-XXXX | uninstall [--purge] | version
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { spawnSync, spawn } = require('node:child_process');
const { createBridge } = require('./index');
const { discover, probeDevice } = require('./discover');

// node:sqlite still prints an "experimental" notice; hide only that one so the install window stays clean.
const emitWarning = process.emitWarning;
process.emitWarning = (w, ...rest) => (/sqlite/i.test(String(w)) ? undefined : emitWarning.call(process, w, ...rest));

const VERSION = '0.2.0';
const BAKED_SERVER_URL = '%%SERVER_URL%%'; // replaced by deploy/build-exe.js when the installer is built for a deployment
const TASK_NAME = 'Sahayogi Bridge';
const isWin = process.platform === 'win32';
const HOME = process.env.SAHAYOGI_HOME || path.join(process.env.ProgramData || 'C:\\ProgramData', 'Sahayogi Bridge');
const INSTALL_DIR = process.env.SAHAYOGI_INSTALL_DIR || path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Sahayogi Bridge');
const CONFIG_FILE = path.join(HOME, 'config.json');
const LOG_FILE = path.join(HOME, 'bridge.log');
const EXE_NAME = 'SahayogiBridge.exe';

let isSea = false;
try { isSea = require('node:sea').isSea(); } catch { /* older Node: not a single-executable app */ }

// process.argv differs between `node agent.js x` and the packaged exe; normalise to just the user's arguments.
const args = (() => {
  const a = process.argv.slice(1);
  if (a[0] && (path.resolve(a[0]) === path.resolve(process.execPath) || /(agent|bundle)\.js$/i.test(a[0]))) a.shift();
  return a;
})();
const command = args[0] && !args[0].startsWith('--') ? args[0] : null;
const opt = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : undefined; };
const flag = (n) => args.includes(`--${n}`);
const say = (m = '') => console.log(m);

// ---- small helpers ----
const ask = (q) => new Promise((resolve, reject) => {
  if (!process.stdin.isTTY) return reject(new Error(`input needed (${q.trim()}) but this is not an interactive window; pass it as an option`));
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.question(q, (a) => { rl.close(); resolve(a.trim()); });
});

const isAdmin = () => !isWin || spawnSync('net', ['session'], { stdio: 'ignore' }).status === 0;

const quote = (s) => `'${String(s).replace(/'/g, "''")}'`; // PowerShell single-quote
const powershell = (script) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8' });

const relaunchElevated = () => {
  const argList = [...(isSea ? [] : [path.resolve(process.argv[1])]), ...args, '--no-elevate'];
  const ps = `Start-Process -FilePath ${quote(process.execPath)} -ArgumentList ${quote(argList.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' '))} -Verb RunAs -Wait`;
  const r = powershell(ps);
  if (r.status !== 0) throw new Error('Administrator permission was not granted, so nothing was installed.');
};

const normalizeServer = (input) => {
  let s = String(input || '').trim();
  if (!s) throw new Error('the server address is empty');
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  const u = new URL(s);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol === 'http:' && !local && !flag('allow-insecure')) throw new Error('refusing plain http to a non-local server (the secret token would travel unencrypted). Use https, or pass --allow-insecure on a trusted network.');
  return u.origin;
};

const readConfig = () => (fs.existsSync(CONFIG_FILE) ? JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, '')) : null);
const writeConfig = (c) => {
  fs.mkdirSync(HOME, { recursive: true });
  const tmp = `${CONFIG_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(c, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_FILE);
};

// Only the default data folder is locked down; a custom SAHAYOGI_HOME (tests) is left alone.
const lockDownHome = () => {
  if (!isWin || process.env.SAHAYOGI_HOME) return;
  spawnSync('icacls', [HOME, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'], { stdio: 'ignore' }); // SYSTEM + Administrators only
};

const logLine = (m) => {
  const line = `${new Date().toISOString()} ${m}`;
  console.log(line);
  try {
    fs.mkdirSync(HOME, { recursive: true });
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 2_000_000) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
    fs.appendFileSync(LOG_FILE, `${line}\n`);
  } catch { /* logging must never crash the bridge */ }
};

const scanHosts = () => (process.env.SAHAYOGI_SCAN_HOSTS ? process.env.SAHAYOGI_SCAN_HOSTS.split(',').map((s) => s.trim()).filter(Boolean) : undefined); // testing aid
const scanPort = () => Number(process.env.SAHAYOGI_DEVICE_PORT || 5005);

const enroll = async (server, code) => {
  const res = await fetch(`${server}/api/bridge/enroll`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, hostname: os.hostname(), version: VERSION }), signal: AbortSignal.timeout(20000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || `the server answered ${res.status}`);
  return j;
};

// ---- install ----
const stopRunning = () => {
  if (!isWin) return;
  powershell(`Stop-ScheduledTask -TaskName ${quote(TASK_NAME)} -ErrorAction SilentlyContinue`);
  spawnSync('taskkill', ['/IM', EXE_NAME, '/F', '/FI', `PID ne ${process.pid}`], { stdio: 'ignore' });
};

const registerTask = (exePath) => {
  const ps = `
$a = New-ScheduledTaskAction -Execute ${quote(exePath)} -Argument 'run'
$t = New-ScheduledTaskTrigger -AtStartup
$p = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName ${quote(TASK_NAME)} -Action $a -Trigger $t -Principal $p -Settings $s -Force | Out-Null
`;
  const r = powershell(ps);
  if (r.status !== 0) throw new Error(`could not register the start-at-boot task: ${(r.stderr || r.stdout || '').trim().slice(0, 300)}`);
};

const install = async () => {
  say(`Sahayogi Bridge ${VERSION} setup`);
  say('-------------------------------');
  if (isWin && !flag('no-elevate') && !flag('no-task') && !isAdmin()) { say('Asking Windows for administrator permission...'); relaunchElevated(); return; }

  // 1. server
  const baked = BAKED_SERVER_URL.startsWith('%%') ? '' : BAKED_SERVER_URL;
  const server = normalizeServer(opt('server') || baked || (await ask('Website address (for example https://attendance.example.com): ')));
  say(`Website: ${server}`);

  // 2. pairing code -> secret token
  const code = (opt('code') || (await ask('Pairing code shown on the website (Add office): '))).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length !== 8) throw new Error('a pairing code has 8 letters/digits, like ABCD-2345');
  say('Pairing with the website...');
  const paired = await enroll(server, code);
  say(`Paired with office "${paired.name}".`);

  // 3. find the device
  let host = opt('host') || null;
  if (!host) {
    say('Looking for the attendance device on this network (about 10 seconds)...');
    const found = await discover({ hosts: scanHosts(), port: scanPort() });
    if (found.length === 1) { host = found[0].host; say(`Found the device at ${host} (${found[0].records} records stored).`); }
    else if (found.length > 1) {
      say('More than one device answered:'); found.forEach((f, i) => say(`  ${i + 1}) ${f.host}  (${f.records} records)`));
      const pick = Number(await ask('Which one belongs to this office? Number: '));
      if (!found[pick - 1]) throw new Error('no valid choice made');
      host = found[pick - 1].host;
    } else {
      say('No device found automatically.');
      if (process.stdin.isTTY) host = (await ask('Device IP address (or press Enter to keep searching in the background): ')) || null;
    }
  }
  if (host && (await probeDevice(host, { port: scanPort(), timeoutMs: 4000 })) === null) say(`Warning: ${host} did not answer like the attendance device. It is saved anyway; fix it in ${CONFIG_FILE} if wrong.`);

  // 4. save settings (token stays in the protected data folder)
  writeConfig({
    version: VERSION, serverUrl: server, token: paired.token, officeName: paired.name, deviceId: paired.deviceId, timezone: paired.timezone,
    device: { host, port: scanPort(), id: 1, autoDiscover: true }, pollSeconds: 15, userSyncHours: 6,
  });
  lockDownHome();
  say(`Settings saved in ${HOME}`);

  // 5. install the program and make it start with Windows
  if (isSea && !flag('no-copy')) {
    stopRunning();
    fs.mkdirSync(INSTALL_DIR, { recursive: true });
    fs.copyFileSync(process.execPath, path.join(INSTALL_DIR, EXE_NAME));
    say(`Program installed in ${INSTALL_DIR}`);
  } else say('(running from source or --no-copy: program files not copied)');
  if (isWin && !flag('no-task')) {
    const exe = isSea ? path.join(INSTALL_DIR, EXE_NAME) : process.execPath;
    registerTask(exe);
    say('Registered to start automatically with Windows (restarts itself if it stops).');
    if (!flag('no-start')) { powershell(`Start-ScheduledTask -TaskName ${quote(TASK_NAME)}`); say('Started. Open the website: the office should show "Bridge online" within a minute.'); }
  } else say('(start-at-boot task skipped)');
  say('');
  say('Done. You can close this window.');
  if (process.stdin.isTTY && !flag('no-elevate-wait')) await ask('Press Enter to close ');
};

// ---- run (the background program) ----
const run = async () => {
  const c = readConfig();
  if (!c) { logLine(`not configured: ${CONFIG_FILE} is missing. Run ${EXE_NAME} install`); process.exitCode = 1; return; }
  fs.mkdirSync(HOME, { recursive: true });
  const lock = path.join(HOME, 'run.lock');
  try {
    const pid = Number(fs.readFileSync(lock, 'utf8'));
    if (pid && pid !== process.pid) { try { process.kill(pid, 0); logLine(`already running (PID ${pid}); exiting`); return; } catch { /* stale lock */ } }
  } catch { /* no lock yet */ }
  fs.writeFileSync(lock, String(process.pid));
  const cleanup = () => { try { if (Number(fs.readFileSync(lock, 'utf8')) === process.pid) fs.unlinkSync(lock); } catch { /* ignore */ } };
  process.on('exit', cleanup); process.on('SIGINT', () => process.exit(0)); process.on('SIGTERM', () => process.exit(0));

  const cfg = {
    device: { host: c.device?.host || null, port: c.device?.port || 5005, id: c.device?.id || 1, lockDuringCount: true, timeoutMs: 8000, handshake: false },
    server: { url: c.serverUrl, token: c.token }, pollSeconds: c.pollSeconds || 15, userSyncHours: c.userSyncHours || 6, dataDir: HOME, version: VERSION,
  };
  let scanning = false;
  const rescan = (failures) => {
    const due = !cfg.device.host || (c.device?.autoDiscover !== false && failures >= 6 && failures % 6 === 0);
    if (!due || scanning) return;
    scanning = true;
    logLine('scanning the local network for the device...');
    discover({ hosts: scanHosts(), port: cfg.device.port, devId: cfg.device.id, log: logLine }).then((found) => {
      if (found.length === 1) {
        if (found[0].host !== cfg.device.host) { logLine(`device found at ${found[0].host}`); cfg.device.host = found[0].host; c.device = { ...(c.device || {}), host: found[0].host }; writeConfig(c); }
      } else if (found.length > 1) logLine(`${found.length} devices answered (${found.map((f) => f.host).join(', ')}); not changing the address: set device.host in ${CONFIG_FILE} to choose`);
      else logLine('no device found on this network');
    }).catch((e) => logLine(`scan failed: ${e.message}`)).finally(() => { scanning = false; });
  };
  logLine(`bridge ${VERSION} starting: office "${c.officeName}", server ${cfg.server.url}, device ${cfg.device.host || '(searching)'}:${cfg.device.port}`);
  createBridge(cfg, logLine, { onDeviceFailure: rescan }).loops();
};

// ---- other commands ----
const status = async () => {
  const c = readConfig();
  say(`Sahayogi Bridge ${VERSION}`);
  if (!c) { say(`Not installed/configured yet (no ${CONFIG_FILE}).`); return; }
  say(`Office:  ${c.officeName}`); say(`Website: ${c.serverUrl}`); say(`Device:  ${c.device?.host || '(not found yet, searching)'}:${c.device?.port || 5005}`);
  try { const r = await fetch(`${c.serverUrl}/api/bridge/commands`, { signal: AbortSignal.timeout(8000) }); say(`Website reachable: yes (HTTP ${r.status})`); } catch (e) { say(`Website reachable: NO (${e.cause?.code || e.message})`); }
  if (isWin) {
    const q = spawnSync('schtasks', ['/Query', '/TN', TASK_NAME, '/FO', 'LIST'], { encoding: 'utf8' });
    const m = /Status:\s+(.*)/.exec(q.stdout || ''); say(`Start-at-boot task: ${q.status === 0 ? (m ? m[1].trim() : 'present') : 'not installed'}`);
  }
  if (fs.existsSync(LOG_FILE)) { say('Recent log:'); fs.readFileSync(LOG_FILE, 'utf8').trim().split('\n').slice(-8).forEach((l) => say(`  ${l}`)); }
};

const discoverCmd = async () => {
  say('Scanning this PC\'s network for the attendance device...');
  const found = await discover({ hosts: scanHosts(), port: scanPort(), log: say });
  if (!found.length) say('No device found.'); else found.forEach((f) => say(`Found: ${f.host}:${f.port} (${f.records} records)`));
};

const repair = async () => {
  const c = readConfig(); if (!c) throw new Error('not installed yet: run install');
  const code = (opt('code') || (await ask('New pairing code from the website (Re-pair): '))).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const p = await enroll(normalizeServer(opt('server') || c.serverUrl), code);
  writeConfig({ ...c, token: p.token, officeName: p.name, deviceId: p.deviceId, timezone: p.timezone });
  say(`Re-paired with "${p.name}". Restarting the background program...`);
  if (isWin && !flag('no-task')) { powershell(`Stop-ScheduledTask -TaskName ${quote(TASK_NAME)} -ErrorAction SilentlyContinue; Start-ScheduledTask -TaskName ${quote(TASK_NAME)}`); }
};

const uninstall = async () => {
  if (isWin && !flag('no-elevate') && !isAdmin()) { relaunchElevated(); return; }
  if (isWin && !flag('no-task')) { stopRunning(); powershell(`Unregister-ScheduledTask -TaskName ${quote(TASK_NAME)} -Confirm:$false -ErrorAction SilentlyContinue`); say('Start-at-boot task removed.'); }
  if (fs.existsSync(INSTALL_DIR) && isSea) {
    spawn('cmd.exe', ['/c', `ping -n 3 127.0.0.1 >nul & rmdir /s /q "${INSTALL_DIR}"`], { detached: true, stdio: 'ignore' }).unref(); // we may be running from there
    say('Program files will be removed in a moment.');
  }
  if (flag('purge')) { fs.rmSync(HOME, { recursive: true, force: true }); say('Settings, secret token and local queue deleted.'); }
  else say(`Settings and the local queue were kept in ${HOME} (add --purge to delete them).`);
  say('Remember: the office still exists on the website. Remove or re-pair it there if this PC is retired.');
};

// Points an installed bridge at a new website address (for example when the domain changes) WITHOUT a new pairing code.
// Only valid when the new address is the same website (same database): it must accept this bridge's existing token.
const setServer = async () => {
  const c = readConfig(); if (!c) throw new Error(`nothing to change: ${CONFIG_FILE} is missing. Run install first`);
  const given = (args[1] && !args[1].startsWith('--') ? args[1] : opt('server')) || (await ask('New website address: '));
  const url = normalizeServer(given);
  let res;
  try {
    res = await fetch(`${url}/api/bridge/heartbeat`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.token}` }, body: '{}', signal: AbortSignal.timeout(15000) });
  } catch (e) { throw new Error(`cannot reach ${url} (${e.cause?.code || e.message}). Nothing was changed.`); }
  if (res.status === 401) throw new Error(`${url} does not know this bridge (token rejected), so it is a different installation. Nothing was changed. Use: repair --server ${url} --code <new pairing code>`);
  if (!res.ok) throw new Error(`${url} answered ${res.status}. Nothing was changed.`);
  writeConfig({ ...c, serverUrl: url });
  say(`Website address changed: ${c.serverUrl}  ->  ${url}`);
  if (isWin && !flag('no-task') && isAdmin()) { powershell(`Stop-ScheduledTask -TaskName ${quote(TASK_NAME)} -ErrorAction SilentlyContinue; Start-ScheduledTask -TaskName ${quote(TASK_NAME)}`); say('Background program restarted.'); }
  else say('Restart the background program (or reboot) to use it.');
};

// New EXE over an existing install: replaces the program, keeps settings and token, restarts the task. No pairing code needed.
const update = async () => {
  if (isWin && !flag('no-elevate') && !flag('no-task') && !isAdmin()) { say('Asking Windows for administrator permission...'); relaunchElevated(); return; }
  if (!readConfig()) throw new Error(`nothing to update: ${CONFIG_FILE} is missing. Run install first`);
  if (!isSea) throw new Error('update only works from the packaged SahayogiBridge.exe');
  if (!flag('no-task')) stopRunning();
  fs.mkdirSync(INSTALL_DIR, { recursive: true });
  fs.copyFileSync(process.execPath, path.join(INSTALL_DIR, EXE_NAME));
  say(`Program updated to ${VERSION} in ${INSTALL_DIR}; settings kept.`);
  if (isWin && !flag('no-task')) { registerTask(path.join(INSTALL_DIR, EXE_NAME)); powershell(`Start-ScheduledTask -TaskName ${quote(TASK_NAME)}`); say('Restarted.'); }
};

const main = async () => {
  switch (command) {
    case 'update': return update();
    case 'set-server': return setServer();
    case 'run': return run();
    case 'install': return install();
    case 'status': return status();
    case 'discover': return discoverCmd();
    case 'repair': return repair();
    case 'uninstall': return uninstall();
    case 'version': say(VERSION); return undefined;
    case null:
      if (!readConfig()) return install();
      await status();
      if (process.stdin.isTTY && !flag('no-elevate-wait')) await ask('\nPress Enter to close ');
      return undefined;
    default: say(`Unknown command "${command}". Commands: install, update, set-server, run, status, discover, repair, uninstall, version`); process.exitCode = 1; return undefined;
  }
};

main().catch(async (e) => {
  console.error(`\nERROR: ${e.message}`);
  process.exitCode = 1;
  if (process.stdin.isTTY && ['install', 'repair', null].includes(command) && !flag('no-elevate-wait')) { try { await ask('\nPress Enter to close '); } catch { /* ignore */ } }
});
