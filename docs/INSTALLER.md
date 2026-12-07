# SahayogiBridge.exe: the office installer

One file. Run it on the PC next to the attendance machine. It pairs with the website, finds the machine by itself, and keeps
running in the background (starts with Windows, restarts if it stops). No IP addresses, no config files, no Node.js.

## For the admin (once per office)

1. Website -> **People & logins -> Offices -> Add an office**. Give it a name (serial and time zone are optional).
2. The website shows a one-time **pairing code** like `5GAP-YAD7`. It works once and expires after 30 minutes.
   "New code" / "Re-pair" next to an office makes a fresh one (and, once used, cancels the old bridge's access).

## For whoever sits at the office PC

1. Copy `SahayogiBridge.exe` to the PC (any folder). Double-click it. Accept the Windows administrator prompt.
2. Type the pairing code. If the installer was built without your website address, type that once as well.
3. It finds the machine on the network (about 10 s). If it finds more than one, it asks which. If none, you may type the IP or
   press Enter to keep searching in the background.
4. Done. The office shows "Bridge online" on the website within a minute.

Silent install (no questions): `SahayogiBridge.exe install --code 5GAP-YAD7 --server https://attendance.example.com`

## Commands

| Command | What it does |
|---|---|
| `SahayogiBridge.exe` | first run: install wizard; afterwards: shows status |
| `install [--code C] [--server URL] [--host IP] [--no-task] [--no-start] [--no-copy]` | pairs, finds the device, saves settings, copies itself to `C:\Program Files\Sahayogi Bridge`, registers the start-at-boot task and starts it |
| `update` | new EXE over an existing install: replaces the program, keeps settings, restarts the task |
| `set-server <https://new-address>` | points an installed bridge at a new website address (domain change) without a new pairing code. Refused unless the new address is the same website (it must accept this bridge's token) |
| `status` | settings (never the token), website reachable?, task state, last log lines |
| `discover` | scans this PC's network and lists attendance machines found |
| `repair --code C` | enter a new pairing code (after "Re-pair" on the website) |
| `uninstall [--purge]` | removes the task and program files; `--purge` also deletes settings and the local queue |
| `run` | what the scheduled task executes; do not run by hand unless testing |

## Building the EXE

```powershell
node deploy\build-exe.js --server-url https://attendance.example.com
```
Output: `dist\SahayogiBridge.exe` (about 100 MB: it contains Node.js). With `--server-url` the website address is baked in, so
the office only types the code. Without it the installer asks. Needs Node.js 22.5+ on the **build** machine only.
`http://` addresses are refused unless they are localhost or you pass `--allow-insecure`.

## While the website address is not final

Build **without** `--server-url`: the installer then asks for the address once. Offices installed under a temporary address can be moved
later with `SahayogiBridge.exe set-server https://final-address` (same website, new name: no new code, token unchanged). If the address
points to a different installation, use `repair --server https://final-address --code <new code>` instead.
When the domain is confirmed, rebuild with `--server-url` so new offices only type the code. On the website host also set
`PUBLIC_ORIGIN=https://final-address` and get the HTTPS certificate for that exact name.

## Where things live on the office PC

| What | Where |
|---|---|
| Program | `C:\Program Files\Sahayogi Bridge\SahayogiBridge.exe` |
| Settings + secret token, local queue, log | `C:\ProgramData\Sahayogi Bridge\` (config.json, outbox.db, bridge.log), locked to SYSTEM and Administrators |
| Start-at-boot | Task Scheduler task "Sahayogi Bridge" (runs as SYSTEM, restarts after a crash) |

## How it finds the machine

Scans only this PC's own network (never more than a /24, 254 addresses): a plain TCP connect to port 5005, then the same
read-only count request the bridge always uses on hosts where the port is open. Anything that does not answer like the machine is
ignored. If the machine later changes IP (router reboot), the bridge re-scans by itself after repeated failures. If two machines
answer it does not guess: it keeps the current address and logs it.

## Tested vs not tested

Tested automatically (`npm test`, 38 tests): the real EXE in a sandbox (temp folders, mock machine, throwaway server): pairing,
wrong/used/expired codes, device discovery, live upload of punches, update, set-server, uninstall --purge, repair, single-instance lock, status without leaking the token.

**NOT tested yet** (needs a real Windows run, system changes): the administrator prompt, copying to Program Files, the folder
permissions on ProgramData, registering and starting the scheduled task, uninstall, and scanning the real office network. Do a first
install on one PC and check Task Scheduler and the website before rolling it out.

## Limits

- Unsigned EXE: Windows SmartScreen shows "Unknown publisher" and antivirus may flag it. A code-signing certificate removes that.
- Runs as a scheduled task, not a true Windows service.
- The machine's serial number and Device ID are not read from the machine (command not decoded): the serial comes from the website
  (optional) and the Device ID is assumed to be 1.
- Updating: copy the newer EXE to the office PC and run `SahayogiBridge.exe update`. It replaces the program, keeps the settings and token, and restarts the task (no pairing code needed). There is no auto-update.
