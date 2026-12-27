# sloppyCAN review journal

Branch `review/astra` starts at `dev` commit `0b797eb`. Use synthetic fixtures
and Demo mode only. Keep hardware disconnected and leave live tunnels closed.

## Baseline

- Setup reported passing JavaScript syntax, static checks, Python relay tests
  and browser demos at this commit.
- Rechecked with Node 24.22.3 and Python 3.12.14 available.
  `node --check js/sloppycan.js` and `node .github/scripts/static-checks.mjs`
  passed.

## Review order

Follow the [core architecture](../../.claude/core-arch.md) and
[module guide](../../.claude/modules.md). Read each module header first.

1. **Transport and core** — Trace synthetic frames from `can-link.js` into
   `sloppycan.js`. Check ID, DLC and payload handling across split input,
   Demo restarts and queued sends.
2. **Diagnostics and protocol tabs** — Compare complete and interrupted
   transfers in ISO-TP, J1939 and DroneCAN. Check reset behavior, memory
   bounds and agreement with decoders and golden frames.
3. **Monitor and controls** — Exercise filters, graphs and saved settings
   during Demo traffic. Check selection stability, escaped text and
   listen-only behavior.
4. **Carlito and panels** — Inject synthetic telemetry locally. Check one
   carrier per signal, echo handling and stale values. Leave the generated
   contract untouched.
5. **Scripting and bridge** — Use relay unit tests and mocked endpoints to
   check framing, disconnect cleanup and duplicate delivery on reconnect.

## Findings

### Transport and core at `2953ee8`

- `js/can-link.js` · `parseSLCAN` counted `t8000`, `rFFF1`, `T200000000`
  and `RFFFFFFFF8` as received frames. These IDs exceed their 11-bit or
  29-bit range and entered the monitor under impossible keys. Reject each
  as a parse error while accepting the maximum legal IDs.
- `js/can-link.js` · `gsUsbPump` recorded four zero bytes for a padded
  remote request with ID `0x123` and DLC 4. Keep the requested length and
  an empty payload for both padded and header-only transfers.

The transport check in `.github/scripts/smoke.mjs` covers both fixes, a
split SLCAN line and recovery after a mocked serial write fails. A separate
Demo reload check found an empty frame table and input buffer before
traffic resumed on restart. Hardware behavior remains untested.
