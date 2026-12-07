# Deploying Sahayogi Biometrics

Two layouts. Pick one. Everything marked **UNTESTED** has not been run by anyone yet.

| | A. Everything on one office PC (what runs today) | B. Server hosted elsewhere, bridge in the office |
|---|---|---|
| Server + website | office PC, `http://127.0.0.1:8090` | a host you control, behind HTTPS |
| Bridge | same PC | an always-on office PC on the device's LAN |
| Database | SQLite (tested) | PostgreSQL (**UNTESTED**) or SQLite |
| Who can open the website | only that PC (or the LAN if you change `HOST`) | anyone with the URL and a login |
| Extra things needed | none | a host, a domain, HTTPS (reverse proxy), backups |

The bridge always talks to the device on the LAN (`192.168.1.130:5005`) and only makes **outbound** connections to the server.
Never expose the device (it has no password) or the bridge's PC to the internet.

## 0. Requirements (both layouts)

- Windows PC that is on all day, wired if possible, with a **DHCP reservation or static IP** (the bridge must keep reaching the device).
- Node.js 22.5 or newer (installed: v26). No npm packages needed (PostgreSQL: `npm install pg`).
- The device on the same subnet, IP 192.168.1.130, port 5005.
- Close the vendor sample app. Keep it closed: it is not needed any more.

## A. Single office PC

1. **Copy the project** to a permanent folder, for example `D:\Sahayogi`. When moving an existing install also move `server\data\`
   (database, tokens) and `bridge\data\` (outbox), or start clean.
2. **Start the server** and sign in once to confirm it works:
   ```powershell
   node server\index.js
   ```
   First start creates `admin`; the password is in `server\data\INITIAL_ADMIN_PASSWORD.txt`. Open http://127.0.0.1:8090.
3. **Register the device** (once). It writes the bridge token file, never prints it:
   ```powershell
   node server\cli.js add-device --serial RSS202503114794 --name "Office" --timezone Asia/Kolkata
   ```
   Check the time zone matches the device clock. Wrong zone = wrong UTC times.
4. **Bridge config:** copy `bridge\config.example.json` to `bridge\config.json`; check `device.host`, `server.url`, and that
   `server.tokenFile` points at the file from step 3.
5. **Smoke test** against the real device (reads only, one cycle, then exits):
   ```powershell
   node bridge\run-once.js bridge\config.json
   ```
   Expect `DONE: N new punches stored on the server`. If it prints an error, stop and read it.
6. **Make it permanent** (starts at boot, restarts on crash, no login needed). Review `deploy\install-tasks.ps1`, then from an
   *administrator* PowerShell:
   ```powershell
   powershell -ExecutionPolicy Bypass -File deploy\install-tasks.ps1
   Start-ScheduledTask -TaskName 'Sahayogi Server'; Start-ScheduledTask -TaskName 'Sahayogi Bridge'
   ```
   Remove later with `-Uninstall`. If Node is not in `C:\Program Files\nodejs`, edit `NODE` in `deploy\start-*.cmd` first.
   Stop any hand-started copies first (`bridge\bridge.pid`, `server\data\server.pid`) so you do not run two bridges.
7. **Windows settings:** disable sleep/hibernate for the PC; allow Node.js through Windows Firewall only if other PCs must open the website.
8. **Create real logins** (People & logins tab): one `manager` per HR person, `viewer` per employee (each linked to their device user ID),
   then delete `INITIAL_ADMIN_PASSWORD.txt` and use a new admin password (10+ characters).
9. **Letting other office PCs open it:** set `HOST=0.0.0.0` in `deploy\start-server.cmd`, open TCP 8090 in the firewall for the LAN only, and
   tell people `http://<this PC's IP>:8090`. Over plain HTTP, passwords cross the LAN unencrypted: acceptable only on a trusted wired LAN,
   otherwise use layout B's HTTPS.

## B. Hosted server + office bridge  (UNTESTED end to end)

1. **Host:** a small Windows or Linux machine/VPS with Node 22.5+. Copy the project (not `server\data`, not `bridge\data`).
2. **Database:** create a PostgreSQL database and user, then `npm install pg`, and set on the host:
   `DATABASE_URL=postgres://USER:PASSWORD@localhost:5432/sahayogi`. Tables are created on first start.
   **Test PostgreSQL on a staging copy first**: the adapter has never been run against a real PostgreSQL server.
3. **HTTPS:** put a reverse proxy with a certificate (Caddy, nginx or your host's load balancer) in front. Run the server with
   `HOST=127.0.0.1`, `PORT=8090`, `COOKIE_SECURE=1`, and proxy `https://your-domain` to `http://127.0.0.1:8090`.
   The proxy must pass `Host` unchanged and must not buffer `/api/events` (live updates) or `/api/bridge/commands` (long poll, up to 30 s).
4. **Add the office on the website** (admin login -> People & logins -> Offices -> Add an office). You get a one-time pairing code.
   No token files to copy: the installer fetches its own secret token with that code (see docs/INSTALLER.md).
5. **Office bridge = one EXE.** Build it once with your address baked in: `node deploy\build-exe.js --server-url https://your-domain`.
   On the office PC run `SahayogiBridge.exe`, type the pairing code, done: it finds the machine on the LAN itself, installs itself and
   starts with Windows. Commands, limits and what is tested: docs/INSTALLER.md.
   Moving from layout A? Run `SahayogiBridge.exe` on that same PC. Its queue starts empty, so it re-reads every punch from the machine
   and uploads them all to the hosted server.
6. Verify from outside: login page loads over HTTPS, `curl -i http://your-domain` redirects or is refused, the bridge shows Online.

## Operating it

- **Health:** the website status bar (Bridge, Device, last punch, last sync). Logs: `bridge\data\bridge.log`, `server\data\server.log`.
- **Backups:** nightly copy of `server\data\sahayogi.db` (stop the server or use SQLite's backup tool for a consistent copy) or `pg_dump` for PostgreSQL.
  Keep backups private: they hold attendance data and password hashes. The device itself also keeps all punches.
- **Updating:** stop both tasks, replace the code (keep `data` folders), run `npm test`, start both. There is no migration tool yet: a future
  schema change will need a written migration. Tables are only created if missing.
- **Rollback:** keep the previous folder; stop, switch folders, start.
- **Device replaced or reset:** register the new serial with `add-device`; punches are keyed per device. If the device log was cleared, the bridge
  still works (it re-reads when the count changes; stored punches are never deleted by it).
- **Time:** keep the device clock correct. The bridge never sets it (it has no such command).

## Security checklist

- [ ] Server not reachable from the internet over plain HTTP; HTTPS + `COOKIE_SECURE=1` if hosted
- [ ] Device and bridge PC not exposed to the internet; no router port-forward to 5005
- [ ] `INITIAL_ADMIN_PASSWORD.txt` deleted; admin password changed; logins are named, not shared
- [ ] `server\data\` and `bridge\data\` readable only by admins (they hold tokens, hashes, attendance)
- [ ] Bridge token file copied securely and not emailed or committed anywhere
- [ ] Backups tested by actually restoring one
- [ ] `sbxpc_5005.pcapng` kept private (contains a biometric template reply)

## Known gaps before calling it production

1. PostgreSQL adapter and HTTPS/proxy setup untested.
2. Names are typed manually (device name command not decoded).
3. "DutyOn" / "GoIn" labels inferred from the vendor manual, not matched to screen rows.
4. Bridge has run against the real device for minutes, not days. Watch it for a week.
5. No automatic alert if the bridge stops; you only see it on the status bar.
