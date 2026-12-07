# T304F MINI wire protocol (port 5005): what is known

Source: one packet capture (`sbxpc_5005.pcapng`, 268 packets, one TCP connection) of the vendor SDK sample talking to
the device (firmware M61BH v3.15.697, Device ID 1, no communication password). Nothing here comes from vendor
documentation. Implementation: `shared/protocol.js`. Tests: `test/protocol.test.js`.

All integers little-endian. Checksum = sum of all preceding bytes of the frame, mod 65536.

| Frame | Direction | Layout |
|---|---|---|
| request | PC -> device (16 B) | `55 AA` devId(u16) `79 19` cmd(u16) p1 p2 p3 (u16 each) csum(u16) |
| ack | device -> PC (8 B) | `5A A5` devId(u16) seq(u16) csum(u16) |
| PC ack | PC -> device (10 B) | `5A A5` devId(u16) seq(u16) `00 00` csum(u16) |
| response | device -> PC (14 B) | `AA 55` devId(u16) status(u16) flag(u16) value(u32) csum(u16) |
| log header | device -> PC (14 B) | `A5 5A` devId(u16) count(u32) `00 00 00 00` csum(u16) |
| chunk | device -> PC | `5A A5` devId(u16) data(max 1020 B) csum(u16, covers marker+data) |

Every request is answered by an ack (8 B) then a response (14 B). Exception: for the log stream request the PC must send ack(seq 1) between the device ack and the response (see 0x0107).

## Commands seen

| cmd | Meaning | Evidence |
|---|---|---|
| `0x0052` | sent twice (p3 = 0 then 1) at the first connect of the sample | first two frames of capture 1. NOT sent on a fresh connection in capture 2, so not a required handshake. With them, the real device answered the stream request with 0 records (2 failed attempts); bridge sends them only if `device.handshake` is true. Reply value `0x00023600` not understood |
| `0x010b` / `0x010c` | wrap every operation | presumed EnableDevice(0) / (1) because the SDK source brackets every call that way. NOT proven by the capture |
| `0x0107` | read punch log | p1=0 -> response value = record count (3963, then 3964 after a new punch). p1=count, p3=1 (stream request) -> the device sends its 8-byte ack and then WAITS: the PC must immediately send ack(seq 1); only then does the device send the 14-byte response (value = count, flag 1) followed by the header + chunks. Then the PC sends ack(seq=count) and the device replies value 0. VERIFIED on the real device: if ack(seq 1) is not sent, the device waits ~5 s and answers a failure response (`aa55 0100 0000 0000 00000000 0001`: flag 0, value 0). |
| `0x0112` | read user list | p1=0 -> value = user count (19). p1=users, p3=1 -> value = row count (57), then one chunk with rows. No PC acks |

## Records

- **Punch record, 12 bytes:** `time(u32)` `userId(u32)` `flags(u32)`.
  - `time` = seconds since 2000-01-01 00:00:00 as a wall-clock time with no time zone (VERIFIED: first 8 records equal the first 8 rows on screen in the vendor sample).
  - `flags`: low nibble = attendance status, bits 4-6 = verify mode.
    VERIFIED from screen: `0x...8011` = Fp + DutyOff, `0x...8051` = FACE + DutyOff.
    NOT matched to a screen row: `0x...8010` (Fp, status 0), `0x...8050` (FACE, status 0), `0x...8014` (Fp, status 4). Labels `DutyOn` / `GoIn` come from the vendor manual's status list.
    Card/password modes did not occur in the data, so their codes are unknown (shown as `MODE<n>`).
- **User row, 8 bytes:** `enrollNo(u32)` `machineNo(u8)` `backupNo(u8)` `b6(u8)` `b7(u8)`.
  `backupNo`: 0-9 fingerprint, 11 card, 15 password, 17 face (legend printed by the sample); 50 unknown. `b6` = privilege (matches screen for users 1, 2, 3). `b7` unknown.

## NOT known / not verified

- Meaning of the constant `79 19` in every request (the device password was 0; it may depend on a password or session).
- Whether the device accepts a second TCP connection while the vendor sample is connected.
- The command that reads a user's name (never captured). Names are therefore typed in by an admin in the web app for now.
- Whether `0x010b` really disables the punch input, and for how long a crash mid-read would leave it locked.
- Whether a read can be limited to new records only (the bridge reads everything when the count changes).
- Behaviour with more than 65535 records (p1 is 16 bit): the bridge refuses instead of guessing.
- Error status values: never seen a non-zero status from the device.

## Sensitive data warning

The capture also contains one reply (about 1.4 KB, starts with ASCII `SmackBio`) that looks like a fingerprint template for
user 1. The test fixtures in `test/fixtures/` were cut so they contain only punch records and the user list, not that reply.
Keep `sbxpc_5005.pcapng` private.
