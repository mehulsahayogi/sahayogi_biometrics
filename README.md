# Sahayogi Biometrics

Attendance web app + local bridge for the realtime T304F MINI (firmware M61BH). No vendor software, no npm packages
(PostgreSQL support needs `pg`, see below). Node.js 22.5 or newer.

```
Device 192.168.1.130:5005 <--TCP (LAN)--> bridge (this PC) --HTTP outbound--> server (this PC, localhost:8090) <--> browser
```

## Status: read this first

- Protocol decoded from one capture and checked byte-for-byte against it. 18 automated tests pass, including a full
  device -> bridge -> server -> API run against a **mock** device.
- **Not yet run against the real device.** The first real run is the real test. See "First run on the real device".
- PostgreSQL adapter written but **not tested** (no database credentials available). SQLite (built in) is tested.
- User names are not read from the device yet (command never captured). Admins type names in the web app.
- Details of what is verified / unknown: `docs/PROTOCOL.md`.

## The office installer (layout B)

On each office PC you run one file, `SahayogiBridge.exe`: it pairs with the website using a one-time code, finds the machine on the
LAN by itself, installs itself and starts with Windows. See [docs/INSTALLER.md](docs/INSTALLER.md). Build it with
`node deploy/build-exe.js --server-url https://your-website`. Tested only in a sandbox, not yet on a real Windows install.

## Parts

| Folder | What |
|---|---|
| `shared/protocol.js` | wire protocol (frames, checksums, record decoding) |
| `bridge/` | talks to the device (read-only), local outbox, uploads, runs Sync requests; `agent.js` is the one-file installer/runner (SahayogiBridge.exe) |
| `server/` | REST API, logins and roles, live events (SSE), serves `web/` |
| `web/` | the website (plain HTML/CSS/JS) |
| `test/` | tests, mock device, fixtures cut from the capture |

## First run on the real device

1. **Close the vendor sample app** (click its Close/Exit). It is not known whether the device accepts two connections.
2. Start the server:
   ```powershell
   node server/index.js
   ```
   First start creates the `admin` login. Its password is written to `server/data/INITIAL_ADMIN_PASSWORD.txt` (never printed).
3. Register the device (in a second terminal). This writes the bridge token to `server/data/device-<serial>.token`:
   ```powershell
   node server/cli.js add-device --serial RSS202503114794 --name "Office"
   ```
   The device time zone defaults to this PC's zone. Override with `--timezone Asia/Kolkata` if the device clock differs.
4. Create the bridge config and edit the token file name if your serial differs:
   ```powershell
   Copy-Item bridge/config.example.json bridge/config.json
   ```
5. Start the bridge (third terminal):
   ```powershell
   node bridge/index.js bridge/config.json
   ```
6. Open http://127.0.0.1:8090, sign in as `admin`, change nothing else yet. Press **Sync Attendance**.
   Expected: about 3,960+ punches appear, Bridge "Online", Device "Reachable".

If the bridge prints a device error, stop and read it: do not retry with other settings. Logs: `bridge/data/bridge.log`.

## Roles

| Role | Sees | Sync button | Manage people/logins |
|---|---|---|---|
| admin | everything | yes | yes |
| manager | everything | yes | no |
| viewer | only their own punches (linked device user ID, enforced on the server) | no | no |

## What the bridge does and never does

- Polls every `pollSeconds` (default 15): asks the device for its record count; only if it changed (or on Sync) it reads all
  records and uploads the new ones. Duplicates are impossible (unique on device + user + time).
- Sends only these device commands: handshake, lock, read count, read log, read user list, unlock. There is no code path
  for delete, clear, set time, enroll, power-off or any setting. Search `bridge/device.js` to verify.
- Lock/unlock: every device operation is wrapped in the same lock/unlock pair the vendor SDK uses (presumed to pause
  punch input for a fraction of a second). With `lockDuringCount: true` that happens every poll. Set it to `false` only
  after confirming on the real device that the count query works without it.
- If the server is down, punches queue in `bridge/data/outbox.db` and upload later. If the device is unreachable, the
  web app shows it and a Sync request fails with the real error.

## Tests and demo without the device

```powershell
npm test                      # 38 tests (the EXE test is skipped unless dist/SahayogiBridge.exe has been built)
node test/mock-device.js      # fake device on 127.0.0.1:15005, adds a punch every 20 s
```
To watch the demo, use a separate data folder: `$env:DATA_DIR="$PWD\demo-data"; node server/index.js`, register a device
with the same `DATA_DIR`, and point `bridge/config.json` at `127.0.0.1` port `15005`.

## PostgreSQL

```powershell
npm install pg
$env:DATABASE_URL="postgres://USER:PASSWORD@localhost:5432/sahayogi"
node server/index.js
```
Create the database first. Tables are created automatically. Untested: run `npm test`-style checks yourself before relying on it.

## Running at startup (not set up for you)

Run both programs hidden at logon with Task Scheduler, restart on failure. Example (adjust paths, run once):
```powershell
schtasks /Create /TN "Sahayogi Server" /SC ONLOGON /TR "node D:\path\sahayogi\server\index.js" /RL LIMITED
schtasks /Create /TN "Sahayogi Bridge" /SC ONLOGON /TR "node D:\path\sahayogi\bridge\index.js D:\path\sahayogi\bridge\config.json" /RL LIMITED
```
A real Windows service would need an extra tool (NSSM or similar), which this project avoids.

## Security notes

- Server listens on `127.0.0.1` only. To let other office PCs open it, set `HOST=0.0.0.0` (or the LAN IP) **and** put it
  behind HTTPS; then set `COOKIE_SECURE=1`. Over plain HTTP, passwords travel unencrypted.
- `server/data/` and `bridge/data/` hold secrets and attendance data (token files, admin password file, databases). Keep them
  private and out of backups you share. Delete `INITIAL_ADMIN_PASSWORD.txt` after first login.
- Passwords are hashed with scrypt; sessions are random tokens stored hashed; logins are throttled.
- The device itself has no password. Keep it off the internet.
