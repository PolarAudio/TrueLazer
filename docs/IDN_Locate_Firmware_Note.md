# IDN Locate / Identify (Firmware Note)

Note for DAC firmware (e.g. **IDN-Nico Prime**) implementing the TrueLazer **Locate** button.
Goal: let TrueLazer identify the selected physical DAC in a rig **without turning laser output on**.

## TL -> DAC (primary, future-proof): Unit Parameter "TLLC"

TrueLazer sends an **IDN-Hello Unit Parameters Request** over UDP to the DAC IP, port **7255**.

### Packet layout

IDN-Hello header (4 bytes) + TLLC payload (10 bytes) = **14 bytes total**.

| Offset | Size | Value | Meaning |
|---:|---:|---:|---|
| 0 | 1 | `0x22` | `IDNCMD_UNIT_PARAMETERS_REQUEST` |
| 1 | 1 | `0x00` | flags; lower 4 bits = client group (TL uses 0) |
| 2 | 2 | seq (BE) | sequence counter (increments per packet) |
| 4 | 4 | `'T','L','L','C'` | Magic = TrueLazer Locate (`0x54 0x4C 0x4C 0x43`) |
| 8 | 1 | `0x01` | TLLC version |
| 9 | 1 | `0x01` | Command: `LOCATE_TRIGGER` (`0x00` = `LOCATE_OFF`) |
| 10 | 2 | duration ms (BE) | Identify duration, e.g. `2000` = 2 s (`0x07D0`) |
| 12 | 2 | `0x0000` | Reserved (must be 0 in v1, ignore on read) |

Example (trigger, 2000 ms, seq=0x0001):
```text
22 00 00 01  54 4C 4C 43  01 01 07 D0  00 00
```

## DAC -> TL (required response)

Reply to the sender IP/port with an **IDN-Hello Unit Parameters Response** containing the same TLLC payload shape:

| Offset | Size | Value | Meaning |
|---:|---:|---:|---|
| 0 | 1 | `0x23` | `IDNCMD_UNIT_PARAMETERS_RESPONSE` |
| 1 | 1 | `0x00` | flags/client group |
| 2 | 2 | seq (BE) | response sequence (echo request seq or own counter) |
| 4 | 4 | `'T','L','L','C'` | Magic |
| 8 | 1 | `0x01` | TLLC version |
| 9 | 1 | status | `0x00` = OK, `0x01` = unsupported, `0x02` = bad request |
| 10 | 2 | duration ms (BE) | applied/echoed duration |
| 12 | 2 | `0x0000` | Reserved |

Example OK response:
```text
23 00 00 01  54 4C 4C 43  01 00 07 D0  00 00
```

## Firmware behavior on IDN-Nico Prime

1. Listen for UDP IDN-Hello packets on port 7255.
2. If command is `0x22` and payload starts with `TLLC` version `0x01`:
   - `command == 0x01` (`LOCATE_TRIGGER`): start identify indication for `durationMs` (recommended default 2000 ms if value is 0).
   - `command == 0x00` (`LOCATE_OFF`): stop identify indication.
3. Drive the **Locate/Identify LED** (or front-panel status LED pattern) visibly for the requested duration.
4. Do **not** enable laser output, scanning, shutter, or beam.
5. Send `0x23` TLLC response with status `0x00` on success.
6. If TLLC is unsupported, respond with status `0x01` (or ignore unknown params safely).

Recommended LED behavior: clear visible blink/pulse for ~2 s; retrigger timer on repeated requests (a burst should look like one continuous identify indication, not flicker).

## Compatibility (also sent by TrueLazer)

After the TLLC parameter request, TrueLazer also sends 3x **IDN-Hello Ping Request** (`0x08`, 4-byte header only) spaced ~250 ms. Firmware should reply with **Ping Response** (`0x09`) as normal. This provides compatibility and a send+receive connectivity check.

Ping request:
```text
08 00 <seqHi> <seqLo>
```
Ping response:
```text
09 00 <seqHi> <seqLo>
```

## Notes

- This uses the IDN-Hello command IDs defined by the IDN-Hello spec (0x08/0x09 ping, 0x22/0x23 unit parameters). The TLLC payload is a TrueLazer vendor/device convention because IDN-Hello parameter payloads are not standardized in the public draft.
- Keep parsing defensive: ignore unknown versions/commands/reserved values safely.
- TrueLazer currently treats either a valid TLLC response or a ping response as locate reachability; implementing TLLC gives the deterministic LED-identify path.
