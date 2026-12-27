# sloppyCAN review journal

Branch `review/astra` starts at `dev` commit `0b797eb`. Use synthetic fixtures
and Demo mode only. Keep hardware disconnected and leave live tunnels closed.

## Baseline

- Setup reported passing JavaScript syntax, static checks, Python relay tests
  and browser demos at this commit.
- Rechecked with Node 24.22.3 and Python 3.12.14 available.
  `node --check js/sloppycan.js` and `node .github/scripts/static-checks.mjs`
  passed. Subsystem review is pending.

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

For each confirmed issue, record the commit, file and function, minimal
fixture or Demo steps, expected and observed results, impact and regression
check. Keep unverified observations separate.
