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

### Diagnostics and protocols at `a142ce8`

Synthetic browser fixtures in `.github/scripts/smoke.mjs` reproduced these
failures on the baseline and passed after the receive-side fixes.

- `js/sloppycan.js` · `isotpDecodePci` accepted a single frame declaring
  three bytes with only one present, a first frame missing its length byte,
  and a consecutive frame without data. Ignore these before they can finish
  a request or advance its sequence. Tests cover normal and extended
  addressing, sequence errors and a valid pending response.
- `js/j1939.js` · TP, ISOBUS ETP and NMEA 2000 Fast Packet counted short
  chunks as complete. A nine-byte TP message with only bytes 1, 8 and 9
  arrived with six invented zeros. Check each chunk before copying or
  counting it. A complete retransmission now restores all nine bytes.
  `j1939Clear` also drops partial ETP and Fast Packet messages so late
  fragments cannot finish a transfer from before Clear.
- `js/dronecan-core.js` · `dcFeedFrame` accepted a multi-frame start with
  the toggle bit set. Count the toggle error and discard the partial
  transfer for that key. A clean restart passes CRC validation.

The fixtures also check the existing ETP and DroneCAN transfer size caps.
No generated contracts or golden frames changed.

### Monitor and controls at `3b042b2`

- `js/graph.js` · With the same ID selected, a four-byte frame followed by
  one byte and then three left the byte picker at four choices. Refresh the
  byte and width limits when the payload length changes, keeping valid
  selections and deferring updates while a picker has focus. Applying a
  workspace also refreshes the selected ID's note.
- `js/sloppycan.js` · In listen-only Demo, periodic TX armed, manual and
  module sends entered the dump, and ISO-TP consumed the request. Guard
  those paths before sending. Restoring a workspace could also uncheck the
  locked listen-only control. Keep the session listen-only and retain the
  workspace preference for disconnect.

The browser fixture in `.github/scripts/smoke.mjs` also checks a restored
range and data filter, big-endian graph values, literal names and notes,
selection after another ID arrives, and the preference after disconnect.
Only synthetic frames and Demo were used. Adapter behavior remains untested.

### Carlito and panels at `3b19b3d`

Local synthetic telemetry reproduced two boat control failures in
`js/nmea2000.js`.

- A fresh 50% rudder order still overrode steering immediately after a
  boat-to-truck swap and returned on a quick link restart. Drop the order
  and partial pilot packets when leaving the boat or resetting the link.
  Completed pilot settings keep their existing latched behavior.
- A missing byte in the first PGN 127237 frame changed a 200° command to
  15°. The receiver used final-frame padding to complete the shifted
  payload. Require each chunk to carry its share of the declared length.

The panel smoke fixture checks swaps and link restarts. The NMEA 2000
self-test covers shortened first and middle frames, an interrupted command
across reset and a complete retry alongside the own-address echo checks.
No hardware, live CAN, generated contract or golden-frame changes.

### Scripting and bridge at `00eeb86`

Two mocked reconnects in `.github/scripts/smoke.mjs` held a write open
through disconnect and released it after the replacement session started.

- `js/script-link.js` · An unexpected WebSocket close left the retry waiting
  on the old drain. Its queued second frame then arrived ahead of the new
  session's frames. Discard queued work and invalidate the drain on socket
  loss just as on manual disconnect. The fixture checks dotted data, CRLF,
  RTR length, late socket messages, ordering and echo suppression.
- `js/carlito-bridge.js` · The remaining frame in a batch and another queued
  ID were sent after reconnect. Clear pending telemetry before closing the
  device and prevent an older drain from continuing or releasing the new
  session's drain.

Focused checks passed with a fake WebSocket and a mocked SLCAN send.
These checks cover application queues. They cannot cancel a write already
handed to a device. No live tunnel, vehicle or hardware was used.

### Reconnect follow-up at `da72bd5`

The initial review added focused checks in all five areas above. The bridge
reconnect fixture replaces `sendCommand`, and the script fixture replaces the
forwarding endpoint. Those tests exercise the application queues. The serial
failure fixture checks recovery on one port. None holds the shared transport
or module lock through a reconnect.

New browser fixtures in `.github/scripts/smoke.mjs` exercise those gaps.

- **Monitor and bridge** — Hold the baud write on a mock Web Serial port
  or USB CDC device, queue `t0010`, disconnect and send `t0020` on the
  replacement port. On both pages the new port waited for the old write,
  then received `t0010`, `t0020` and the old open command `O`. Resetting
  the shared write chain and checking the connection before dispatch and
  after each asynchronous write lets only `t0020` through.
- **Module sends** — Hold a mock gs_usb transfer for ID 1 and queue ID 2
  through `fuzzTxFrame`, the path shared with XCP and CANopen. After
  reconnect, the replacement device received IDs 2 and 3 and all three
  sends reported success. Resetting the module lock and ignoring late
  completions leaves only ID 3 on the replacement device and in the dump.

These tests establish queue isolation with mocked endpoints. They cannot
recall a transfer already submitted or establish device close timing.

### Banner-marked explainers at `65105a3` — first teaching pass

The visible “AI-generated text still pending human review/editing” notice
appears on 11 tracked HTML pages under `explainers/`. Both revised pages
retain it. The other nine have only been counted.

- **[OBD-II](../../explainers/obd2-explainer.html)** assumed universal support,
  jumped from payloads to formulae and skipped the CAN code count. A fictional
  engine-speed question now separates the ID, length, mode, PID and value.
  The wheel example explains place value and scaling. Two puzzles check
  whether the reader can use a changed value and a second support byte.
  The final reply leads directly to the decoder.
- **[DTC decoder](../../explainers/dtc.html)** promised a description for
  every code and left readers to guess what to paste. Comparing two misfires
  separates an observation from a possible cause. Splitting the first digit
  explains the letter. A four-byte example shows why the source matters.
- **Outstanding** — `canopen-explainer.html`, `dronecan-explainer.html`,
  `ev-charging-explainer.html`, `iso11783-explainer.html`,
  `j1939-explainer.html`, `kwp2000-explainer.html`,
  `nmea2000-explainer.html`, `uds-explainer.html`, `xcp-explainer.html`.

Checked against `js/diag-parse.js`, the [PID conversion table](https://www.csselectronics.com/pages/obd2-pid-table-on-board-diagnostics-j1979),
[CAN mode 03 examples](https://www.obd-2.de/programmierer-tips.html),
[Ford’s misfire monitor overview](https://www.fordservicecontent.com/ford_content/catalog/motorcraft/DOBDSM1501.pdf#page=20),
[UDS DTC fields](https://udsoncan.readthedocs.io/_/downloads/en/v1.17.1/pdf/#page=74)
and [J1939 diagnostic records](https://www.csselectronics.com/pages/j1939-73-dm1-diagnostic-message-dtc).

Static checks and a local Chromium pass at 360 and 1280 px in both themes
covered internal link targets, horizontal fit, puzzle reveals, the prefilled
`03 01` link, paired P0301/P0302 results and both readings of `03 01 00 08`
(confirmed bit and occurrence count 8). Synthetic data only. No hardware.

### Diagnostic conversations after `92265b9` — second teaching pass

The two lessons use the same invented model bus. Its fan labels and units
belong only to the puzzle. The UDS checkpoint is `93e426f`.

- **[UDS](../../explainers/uds-explainer.html)** mixed CAN delivery with
  diagnostic replies and suggested a session change granted access to
  everything. Follow a pending reply to a measured speed, compare zero
  with a refusal, then distinguish session availability, permission and
  acknowledgement. A repeated `22` shows why byte position matters.
- **[KWP2000](../../explainers/kwp2000-explainer.html)** presented one
  start-up sequence as typical and conflated K-line communication with
  interpreting a CAN payload. The reader now finds the local identifier,
  predicts a second speed and catches a mismatched label. Comparing
  one-byte and two-byte labels shows why extra space can identify more
  records without improving precision. Both protocols can answer with
  `62`, so that byte alone cannot identify the protocol.

Cross-checked [UDS response reasons](https://uds.readthedocs.io/_/downloads/en/v0.1.0/pdf/#page=57),
[NI’s diagnostic protocol overview](https://download.ni.com/support/manuals/372139d.pdf#page=17)
and the [KWP2000 service table in the ISO draft](https://www.internetsomething.com/kwp/KWP2000%20ISO%2014230-3.pdf#page=14).
Ran six UDS and seven KWP2000 synthetic payloads through `js/diag-parse.js`.
Checked the service names, identifiers and positive, pending and negative
results. The parser does not supply the model’s fictional units.

Static checks passed. Local Chromium at 360 and 1280 px checked both themes,
visible banners, expandable answers, horizontal fit and HTTP responses for
all page links. Compared headers, banners and scripts with `92265b9`.
No hardware or live traffic. Four of eleven marked pages now revised.
Seven remain from the first inventory — CANopen, DroneCAN, EV charging,
ISO 11783, J1939, NMEA 2000 and XCP.

### Lorry, tractor and boat at `962185d` — third teaching pass

- **[J1939](../../explainers/j1939-explainer.html)** put too much meaning
  in the ID and inferred idling from a single reading. Changing one byte
  moves the dial from 621 to 622 rpm with the same ID. The lesson explains
  byte order, scale, unavailable readings, the data page and the global
  PDU1 destination. The simulator starts with fictional text and counts
  its added terminator. Wide results scroll within their own panels.
- **[ISO 11783](../../explainers/iso11783-explainer.html)** listed groups
  without explaining why a drill needs two speeds and implied a shared
  connector guaranteed compatibility. A slipping wheel changes the seed
  count. A terminal description illustrates why ETP needs an offset when
  packet numbers start again.
- **[NMEA 2000](../../explainers/nmea2000-explainer.html)** ruled out
  standard transport, treated speed differences as a direct measure of
  current and generalised missing values across field types. The river
  puzzle separates heading, course and speed. A drift reading crosses
  a Fast Packet boundary. The rudder example contrasts an unavailable
  signed order with a real zero position.

Compared the layouts with the [J1939 worked examples](https://www.csselectronics.com/pages/j1939-explained-simple-intro-tutorial),
[Linux J1939 and ETP documentation](https://docs.kernel.org/networking/j1939.html),
[ISOBUS wheel group](https://beta.isobus.net/isobus/PGNAndSPN/15583?PGNAndSPN_sort=spn&type=PGN)
and [ground speed entry](https://www.isobus.net/isobus/pGNAndSPN/16437?PGNAndSPN_sort=pgn&type=SPN),
[AEF functionality guide](https://www.aef-online.org/fileadmin/MEDIA/downloads/2017/AEF-SteppedTabFlyer-EN.pdf)
and [NMEA transport overview](https://canlogger.csselectronics.com/tools-docs/decoders_mf4/transportprotocol/nmeatp.html).
Checked project-specific field choices in `js/j1939-tables.js`,
`js/isobus.js` and `js/nmea2000.js`.

Local Chromium checks at 360 and 1280 px covered both themes, ten link
occurrences, reveals, the four decoder buttons, edited rpm and the BAM
announcement. Verified unchanged banners and scripts against the base.
The app parsed the example IDs and decoded wheel and ground speed, wind,
current and rudder samples. Compared all bytes after reassembling the
1,792-byte ETP fixture and the three Direction Data frames. Static checks
passed. Synthetic data only, with no device or live connection.

Seven of eleven marked pages revised. CANopen, DroneCAN, EV charging and
XCP remain. The human review banners still apply.

### CANopen and DroneCAN at `7f28984` — fourth teaching pass

Both lessons ask what a recent status report can establish. All examples
use invented messages or the local simulator.

- **[CANopen](../../explainers/canopen-explainer.html)** treated the default
  identifier split as fixed and made an emergency look like the last step
  of a normal start. The conveyor puzzle separates a command, a reported
  communication state and a reading. It compares a mapped two-byte count
  with a product-code lookup and a segmented name. Demo node 5 emits six
  PDO bytes, so the puzzle’s map is explicitly separate.
- **[DroneCAN](../../explainers/dronecan-explainer.html)** relied on one
  bit to distinguish three layouts and overstated what a matching CRC
  guarantees. The new lesson checks the source as well as the service bit.
  It separates uptime from the age of a position fix, tests a missing
  middle frame and keeps reports from two motors apart. The allocation
  section retains its existing fragment link.

Compared CiA’s [network management](https://www.can-cia.org/can-knowledge/network-management/),
[PDO](https://www.can-cia.org/can-knowledge/pdo-protocol) and
[SDO](https://www.can-cia.org/can-knowledge/sdo-protocol/) descriptions
with `js/canopen.js`. Used DroneCAN’s [transport rules](https://dronecan.github.io/Specification/4.1_CAN_bus_transport_layer/),
[standard data types](https://dronecan.github.io/Specification/7._List_of_standard_data_types/)
and [allocation procedure](https://dronecan.github.io/Specification/6._Application_level_functions/)
alongside `js/dronecan-core.js` and `js/dronecan.js`.

Local Chromium checks covered both themes at 360 and 1280 px, horizontal
fit, all six link occurrences, the allocation target and answer reveals.
Compared banners and scripts with the base. Checked CANopen identifiers,
states, emergency code, product reply, four name segments and missing-entry
abort. Verified DroneCAN status bytes, service IDs, three motor report
tails and a complete transfer. Omitting the middle frame produced one
toggle error and no completed report. The built-in DroneCAN self-test
and static checks passed. No hardware or live traffic.

Nine of eleven marked pages revised. EV charging and XCP remain.
All human review notices still apply.

### EV charging and XCP at `58ba57f` — final teaching pass

- **[EV charging](../../explainers/ev-charging-explainer.html)** mixed
  signalling methods and charging systems. Its drawing labelled 50% gave
  the high pulse more than twice the width of the low pulse. Equal halves
  now illustrate the pilot limit. The lesson separates a basic AC pilot,
  wired CCS digital communication and the dedicated CHAdeMO CAN exchange.
  It uses reported voltage and current to calculate DC output power and
  distinguishes that from energy stored in the battery. Demo time is compressed.
- **[XCP](../../explainers/xcp-explainer.html)** incorrectly promised an
  extra write confirmation and described Read as a single SHORT_UPLOAD.
  The current Write handler calls the download path without a second
  prompt. Read uses UPLOAD at the current memory transfer address.
  The lesson stays read-only and separates the tab’s direction labels
  from XCP packet types. A brief speed change explains why sampling time
  matters. The simulator supplies the example layout and units.

Checked [TI’s J1772 pilot explanation](https://www.ti.com/lit/ug/tidubv2/tidubv2.pdf#page=13),
[CharIN’s wired charging example](https://www.charin.global/news/vertexcom-and-chargebyte-announce-availability-of-ev-charging-modules-accelerate-e-mobility-infrastructure-development/),
[Plug & Charge authorisation](https://www.charin.global/media/pages/technology/knowledge-base/a92b63b7cc-1721839255/charin_interoperability_guide-pki_use_cases_v2.pdf#page=64),
[CHAdeMO message flow](https://www.chademo.com/wp2016/wp-content/uploads/2020/12/OCA%20-%20CHAdeMO%20JWG%20Webinar.pdf#page=28)
and [ASAM’s XCP overview](https://www.asam.net/standards/detail/mcd-1-xcp/wiki).
Compared the controls and decoders in `index.html`, `js/chademo.js` and
`js/xcp.js` without changing them.

Local Chromium in Demo reproduced the 108 capability frame and the 102
and 109 frames at 50% charge. Available, requested and reported currents
were 125, 120 and 119 A. The reported 408 V gives 48,552 W at 119 A.
XCP Connect and ASCII Get ID reproduced the replies and 7 + 7 + 4 name
bytes. The first DAQ sample gave 1,475 rpm, or 49,925 with reversed byte
order. Checked FE 20 against the error decoder. No device, live link or
write operation was needed. Both pages passed the 360 and 1280 px checks
in both themes, including links, horizontal fit and answer reveals.

**Coverage complete.** Compared with `65105a3`, all eleven marked pages
have a teaching pass. Their review banners and scripts remain unchanged.
Only those pages and this journal changed. Static checks passed. Human
review remains pending on every page.

## Active XCP and CANopen review at `eec7e3b`

Used the controls in `index.html` with Demo traffic, mock sends and synthetic
replies. Replayed the new browser fixture in `.github/scripts/smoke.mjs`
against the original checkout and the fixes.

- **XCP** — Two Connect clicks while the first send was held queued two
  commands. Completing the send after Clear repopulated the log. A one-byte
  positive reply could also show a connected session. Reserve the transaction
  before awaiting TX, pair replies only after TX completes, require the full
  CONNECT payload and invalidate pending work and session data on Clear or
  disconnect. Demo Connect and the three-part Get ID still complete.
- **Stacked log** — DAQ PIDs 1, 2, 2 on one DTO ID collapsed into a single
  row. Include PID in XCP’s coalescing rule. The rendered log now shows PID 1
  followed by PID 2 ×2. The shared table and other tabs stay unchanged.
- **CANopen** — An unrelated object, premature segment or short reply could
  complete a read. Repeated toggles and truncated segmented transfers could
  report success. Check the object, phase, toggle and indicated length.
  Hold both COB-IDs for the transfer and route its configured response ID
  before default classification. Reading 0x1008/0 via 0x321 now returns the
  Demo device name. Scope delayed sends and simulated replies to their step,
  so Clear cannot be followed by a stale Demo reply. Disconnect also resets
  the active-transmit confirmation for the next connection.

Additional mock checks covered both no-response timeouts, a failed segment
send and unrelated then matching write confirmations. No hardware was
connected. Clear invalidates local transaction state and cannot recall a
frame already handed to the transport. Physical response timing and device
interoperability remain unverified.

Syntax, static checks and the full Chromium smoke suite passed. This
environment blocks file URLs, so the local runner used loopback HTTP
and ignored the automatic favicon 404. Those runner adjustments stayed
outside the repository.

## Workspace import and autosave after `5baaa68`

The previous monitor pass covered applying settings. This pass followed edits
through FileReader, workspace switching, localStorage and a browser reload.

- **Import** — Editing the ID filter and importing a profile within the 300 ms
  save delay lost the edit on switching back. Save the outgoing workspace
  after the file passes validation and before changing the active ID. A
  synthetic profile requesting an enabled TX row still restores it disabled.
- **File shape** — Both a workspace list and an array-valued `data` field
  created and activated a default profile. Require an object-valued `data`
  field before touching the current workspace. Partial settings remain valid.
- **Reload** — Reloading immediately after input lost the new filter. Flush
  pending edits on `pagehide`. Every immediate save clears the timer so it
  cannot later save a different workspace. This does not cover a browser
  crash or resolve concurrent edits in multiple tabs.

The four failures reproduced on the original code and passed after the fix.
The full Chromium smoke suite passed with unchanged goldens. The local
runner used loopback HTTP and ignored the automatic favicon request.
Syntax, static checks and six relay tests passed.

**Next** — Compare Traffic Dump CSV downloads with the visible filtered rows
after the ring wraps and the buffer is resized. Check relative timestamps,
RX/TX direction, short payloads and standard versus extended RTR IDs using
synthetic entries and captured Blobs.

## Traffic Dump and CSV after `63bd7a6`

Captured the CSV Blobs in Chromium and compared them with rendered rows.
A three-entry ring held RX, TX and forwarded frames. Filtered and All exports
already retained the correct order and short payloads through a full wrap,
shrink to two and growth to four. The CSV columns and ID formats are unchanged.

- **Stale display** — Replacing the whole ring between paints left IDs 1 and
  3 visible while filtered CSV contained 5 and 6. The ring head, size and
  viewport all repeated. Use the push counter to detect new entries. A
  simulated backward clock adjustment also left the table on an older time
  origin. Both paths now use the first retained timestamp even when that
  frame is filtered out. This preserves wall-clock deltas, including a
  possible negative delta across a clock adjustment.
- **Scheduler** — Changing EXT, DLC and RTR while a mock write was pending
  rewrote the recorded metadata. Record the snapshot passed to the encoder.
  Standard and extended RTR sends also exposed disabled data-field bytes in
  CSV and matched payload searches. Keep the requested DLC and no bytes.
- **Failed writes** — Mock gs_usb stalls created TX rows for manual, module
  and ISO-TP sends. A late manual completion also reached the capture after
  a connection reset. Share the send and record path, reject failed gs_usb
  results and check the connection generation before recording. A successful
  transfer does not establish that a remote node received the frame.

Nine checks failed against the original checkout and passed with the fixes.
Only synthetic entries and mocked USB transfers were used for these checks.
Syntax, static checks, six relay tests and the full Chromium smoke suite
passed with unchanged goldens. The loopback runner used the same local
adjustments as the previous pass.

**Next** — Exercise ISO-TP “See CAN Traffic” with a restrictive toolbar
filter, an expired exchange and a wrapped buffer. The jump currently searches
the entire ring and uses that index to scroll a potentially filtered table.

## ISO-TP “See CAN Traffic” after `297d453`

Chromium held a mock gs_usb write, inserted 90 unrelated frames in the
same millisecond, then completed the request and wrapped the ring. Clicking
the ISO-TP button missed the request. Shrinking and growing the ring with
an ID filter also placed the target outside the viewport.

- **Request identity** — Return the recorded frame's sequence number to
  the original log row for manual requests and logged OBD probes. The
  button stays disabled until the first write succeeds. Preserve sequence
  numbers on resize so neither resize nor Clear can reuse an old link.
  The conversation holds only the number for navigation.
- **Filtered navigation** — Resolve the retained entry before switching
  tabs. If it expired or the filters hide it, explain why and stay put.
  Otherwise pause auto-scroll, locate the entry in the refreshed filtered
  rows and briefly highlight it. Filters stay unchanged.
- **Shared links** — Simulated a stacked protocol row with a changing
  timestamp. The same filtered positioning applies, and a time before the
  oldest retained entry no longer selects the first row. These links still
  use wall time and cannot distinguish frames in the same millisecond.

Nine navigation failures reproduced on the original code, including a
failed send with an active link and a stale link after Clear. The focused
checks passed with the fixes, including viewport and highlight checks for
the logged OBD probe. No devices or live connections were used.
Syntax, static checks, six relay tests and the full Chromium smoke suite
passed with unchanged goldens using the same local loopback runner.

**Next** — Trace timestamps from ingestion to coalesced XCP, CANopen,
CHAdeMO and DroneCAN rows. Check identical timestamps, a clock correction
and synthetic timeout rows before extending exact frame links to those logs.

## Stacked protocol log correlation after `96c4ddd`

With a fixed clock, the links in all four real tables could select the first
unrelated frame with that timestamp. A one-minute clock rollback also froze
the display until wall time caught up. Ten checks failed on the original
code. Synthetic RX and mocked gs_usb writes reproduced the failures.

- **RX and merged rows** — Pass the capture sequence into each decoder
  before nested ingestion can change the newest frame. The log's own row
  key stays stable as DAQ and PDO rows adopt their latest sample's sequence.
  DroneCAN links a reassembled transfer to its completing frame. Use a
  monotonic clock for render throttling and start a new row when sample
  time goes backwards.
- **Active sends** — XCP and CANopen receive the recorded sequence per
  successful send. An XCP timeout has no frame and now has no jump link.
  A stalled CANopen NMT or SYNC write previously added a log row, and NMT
  changed the node map. Report the failure without inventing a command or
  state change. A successful NMT write still shows an unconfirmed estimate.
- **Coverage** — Click actual links for sequence zero, simultaneous traffic,
  a three-frame transfer, merged samples, clock rollback, active commands
  and filtered or evicted frames. The real XCP table replaces the previous
  timestamp-only test row. No live devices or tunnels were used.
  Syntax and static checks, six relay tests, the focused regressions and the
  full Chromium suite passed with unchanged goldens on the loopback runner.

**Next priority — OBD probe and Quick Watch lifecycle.** In a separate
Chromium check with `obdBusReady` and `obdRequest` stubbed, start a Supported
PIDs probe and pump once. After `disconnectSerial()`, blocks 20, 40 and 60
(hex) remained queued and the interval was active. Restoring mock readiness
and pumping again requested 01 20 without a new start. No frame was sent.
Check disconnect, protocol and workspace changes, Clear, manual preemption
and delayed replies together. This can carry active work across sessions,
so it takes priority over two other gaps — scheduler first-send overlap
when write latency exceeds the period, and Stop/restart during a held
fuzzer burst. Those two timing cases still need reproduction.

## OBD probe and Quick Watch after `52494d5`

The first local regression run failed 16 checks. With only the CAN write
mocked and readiness held true, another pump after disconnect sent block
20 to the mock. Switching protocol or applying another OBD workspace also
left the old request able to accept a delayed reply. Clear dropped the
ISO-TP entry but left the poll callback and queued work behind.

- **Session changes** — Cancel both pollers before awaiting adapter close,
  on leaving OBD, applying a workspace, clearing the ISO-TP log or losing
  transmit readiness. Invalid IDs stop polling with a warning. Disconnect,
  protocol and workspace changes also discard measured values and PID
  support shading. Restoring a selection does not start transmission.
- **Shared transport** — Track which PID and poller own the request.
  A valid manual send ends the probe sequence and marks its waiting row
  as superseded. An enabled watch waits for the manual transaction.
  The scheduler's Quick Watch Stop leaves probes and manual sends alone.
  Removing the last selected PID stops the watch. Earlier removals update
  the badge and retire any outstanding poll for the removed PID.
- **Late replies** — Ignore another PID's positive response while polling.
  Scope delayed Demo frames to the ISO-TP transaction that scheduled them.
  An actual late response to an identical PID from the same ECU can look
  identical to the new response. Mode 01 negative replies lack a PID.
  Local cancellation cannot recall a write already handed to the adapter.

The Chromium regression drives the pump, real ISO-TP receive path and
synthetic replies, including a same-PID Demo restart. No device or tunnel
was used. Syntax and static checks and six relay tests passed.
The full Chromium suite passed with unchanged goldens using the local
loopback runner and the same favicon exception as above.

**Next priority — TX scheduler first send.** Reproduced separately in
Chromium with a new row at 20 ms and a mock `txTransmitRaw` that held every
write. After 90 ms two writes had started before either resolved.
`txSetEnabled` sends immediately and arms a separate timeout. Check a
single awaited loop from the first send, including disable/re-enable,
Suspend/Resume and changing the period during a held write. Fuzzer
Stop/restart during a burst still needs reproduction.

## Periodic TX and queued writes after `c8d56c6`

The first held-write regression failed 15 checks, including overlapping
sends after Enable, disable/re-enable, Suspend/Resume and a period edit.
Holding the serial writer and shared module lock exposed two more failures.
A disabled row and a stopped burst both wrote when their queues reopened.

- **Scheduler** — Run the immediate send through the same awaited loop as
  subsequent sends. A re-enabled row waits for its own outstanding write.
  Resume waits one period after that write settles. Editing still disables
  the row. A stale failure cannot turn OFF into ERR. Separate rows remain
  independent, and Send once stays an explicit manual action.
- **Readiness and timing** — A disconnected row could start transmitting
  when readiness returned. Require readiness to arm, disarm when a tick
  finds the bus unavailable and stop before awaiting adapter close. Reject
  periods outside the control's 10–60000 ms range. Previously 2147483648
  passed validation and exceeded the browser's signed timer range.
- **Burst cancellation** — A Stop/restart during the first held frame of a
  two-frame burst let the old loop count and send into the replacement run.
  Check the run's cancellation signal at the shared lock, at the serial
  writer and on completion. A write already handed to an adapter can still
  complete. Its success remains part of the original connection's capture.
- **Diagnostics** — The prior OBD fix stopped future pump ticks, but a
  probe already waiting in the serial queue still wrote 01 00 after Clear
  or a protocol switch. A cleared manual request escaped too. Scope queued
  ISO-TP writes to their transaction. Also recheck ownership after each
  separation delay. During a 75 ms gap, replacing a 14-byte request with
  a 9-byte request let the old loop send the new consecutive frame before
  its own flow control. The regression now requires a second CTS.

Coverage uses synthetic frames, held promises, mock adapters and loopback
Chromium only. No live device or tunnel. Syntax and static checks, the
focused browser regression and six relay tests passed.
The full Chromium suite passed with unchanged goldens via the same local
HTTP runner and favicon exception as the previous pass.

**Next review — ISO-TP flow control within one transaction.** Check a
second CTS while the first consecutive frame is held or sleeping, WAIT and
overflow during that gap, and a failed flow-control write during receive.
The replacement test above covers different transactions. It does not
establish whether simultaneous flushes within one transaction are possible.

## ISO-TP flow control after `6996ff8`

Seven Chromium checks failed before the fix. With the first consecutive
frame held, another CTS started a parallel send. During a 50 ms separation
delay it bypassed the delay. WAIT armed a timeout but the original sender
kept transmitting. A failed outgoing CTS left both physical and functional
receivers waiting for data.

- **Transmit** — One sender owns the consecutive-frame queue. Ignore a
  duplicate CTS while sending. WAIT pauses after the current write and
  separation delay. Keep one resume grant if it arrives during that wait,
  then apply its block size and timing. Cancellation invalidates the sender.
  The mock checks ordered sequence numbers, a one-frame resumed block,
  separation, overflow and timer cleanup.
- **Receive** — Bind each outgoing CTS to its reassembly state. A failed
  physical write ends that transaction with an error. For a functional
  request only the affected ECU is dropped. The other simulated responder
  finished normally. A late failure after replacement leaves the new
  request and timer intact.

Tests used synthetic RX and local mock writes only. A write already handed
to the adapter cannot be recalled. Hardware timing remains unverified.
JavaScript syntax, static checks, the focused regression and six relay tests
passed. The full Chromium suite also passed with unchanged goldens on
the local loopback runner.

**Next checkpoint — truncated diagnostic payloads.** While preparing the
physical receive test, a one-byte UDS request `11` threw while rendering
the outgoing entry. The reset decoder calls `udsH` with a missing
subfunction. Reproduce with the decoder alone, then check truncated
positive responses and other subfunction services. Keep malformed data
visible without leaving pending transport state. The flow-control tests
use a two-byte request to isolate transport behavior.

## One-byte UDS rendering after `27c080a`

A local sweep of all 256 one-byte payloads reproduced 18 exceptions,
including `11` and `51`. Ten request and eight positive-response decoders
tried to format a missing parameter as hex. Flag these cases before
service-specific decoding. Keep the service, direction and raw byte in
the log without inventing a parameter or changing the transport.

The same sweep now completes. Focused loopback Chromium checks covered
all 18 diagnostics, intact reset messages, a valid one-byte `54`, and a
mocked `11` / `51` conversation with both warnings visible and no pending
entry or timer. The adjacent ISO-TP flow-control regression, JavaScript
syntax and static checks passed. No live testing or full suite rerun in
this bounded checkpoint.

**Next** — Longer truncated records still need a separate review for
misleading decoded values, especially short address and size fields in
`udsMemAddr`. This checkpoint covers the one-byte exceptions only.

## UDS memory fields and transfer lengths after `c887baf`

Compared the decoder directly with the previous commit. For `23 24 12`
it invented address `0x12000000` and size zero. For `74 20 04` it reported
a 1024-byte maximum block from one of two required bytes. Even complete
four-byte fields could become negative, including `75 40 FF FF FF FF`
showing a maximum of −1 bytes.

- **Requests** — Check address and size widths and available bytes for
  ReadMemoryByAddress, WriteMemoryByAddress, RequestDownload and
  RequestUpload. Also check that a write contains the declared data.
- **Responses** — Check the declared maximum block length for download
  and upload. Preserve the original bytes and explain missing or invalid
  fields without displaying fabricated numbers. Accumulate complete
  unsigned fields with BigInt and format them as text before rendering.
- **Coverage** — Added browser checks for every nonempty proper prefix of
  six records, zero widths and full unsigned values. A separate local
  sweep across widths 1–15 passed 930 complete records and 16,470 short
  prefixes. Syntax, static checks and six relay tests passed. Only
  synthetic inputs and local mocks were used.
  The full Chromium suite, including the deferred one-byte UDS checks,
  passed on the loopback runner with unchanged goldens.

**Next** — Check incomplete repeated records in ReadDTCInformation
responses, especially whether trailing bytes disappear after a complete
DTC. This remains unverified. No change to transmission or framing.

## Diagnostic trouble-code records after `b783f3a`

The original conversation decoder failed 26 focused checks. The standalone
decoder also accepted five or eight bytes as one UDS code, silently dropping
everything after byte four.

- **UDS** — Require the availability mask for the supported status lists.
  Preserve complete four-byte records, including status and links, and flag
  a one-, two- or three-byte tail with the raw payload. Only a valid empty
  list says “no DTCs”. Check the count, extended-data header, masks and
  DTC selection fields. Keep severity and status masks separate. Demo
  count and list replies now filter the same two synthetic faults. Both
  use severity 0x20 for the Demo severity-count example.
- **OBD** — The [CAN example](../../explainers/obd2-explainer.html)
  `43 01 03 01` displayed P0103 instead of P0301. Both Demo responders had
  omitted the count, hiding this misalignment. Respect the count in stored,
  pending and permanent code lists. Reject empty counted slots and show
  mismatches as raw bytes without guessing between competing alignments.
  Old count-free Demo payloads are no longer interpreted as CAN lists.
- **Standalone** — An explicit UDS entry accepts three code bytes plus
  optional status. Enter multiple codes on separate lines or with commas.
  Checked the rendered links, status labels, error cards and valid inputs.
- **Verification** — A synthetic sweep kept the complete code and link in
  6,912 partial UDS lists across the nine supported list subfunctions,
  256 statuses and three tail lengths. Checked all 768 counted OBD lists
  across three modes and counts 0–255, plus length mismatches. JavaScript
  syntax, static checks, the contract copy check, Python compilation and
  six relay tests passed. No live device or tunnel was involved.
  Focused regressions and the full Chromium suite passed with unchanged
  goldens on the same loopback runner.

**Next priority — diagnostic request palette.** In local Chromium, changing
the ReadDTCInformation selector generated previews `19 06 FF` and
`19 07 FF`. The first lacks a complete DTC and record selector. The second
lacks a separate status mask. The shared Status mask field also appended
FF to `19 0A`. No send was required to reproduce this. Check subfunction
visibility, exact preview and mock send bytes together, then audit Demo's
generic fallback for unimplemented 0x19 replies. This pass left the active
request builder unchanged.

**Remaining review** — The original module groups and eleven marked
explainers have had a first pass. Prioritize concrete inconsistencies at
module boundaries, including matching the standalone decoder to J1939 DM
record lengths and links. That comparison remains unverified. Human review
of teaching pages and physical interoperability are outside this pass.

## Diagnostic request palette and J1939 links after `f0bad96`

- ReadDTCInformation now shares ordered field definitions with the request
  decoder. The default stays `19 02 FF`. For `06`, enter a three-byte DTC
  before either button can send. With DTC `01 33 04` and record `31`, both
  buttons produce `19 06 01 33 04 31`. Severity and status have separate
  inputs (`19 07 80 04`). Supported-DTC queries stop at `19 0A`.
- The shared palette rejects malformed hex before calling the send callback.
  Hidden inputs contribute neither bytes nor errors. Only the 0x19 fields
  gained width requirements. Demo reports unsupported subfunctions with
  `7F 19 12` and wrong lengths for implemented requests with `7F 19 13`.
- DM1/DM2 links reconstructed the last byte from the occurrence count,
  dropping bit 7. Use the original record. Chromium followed both links
  and displayed `12 34 A5 83` and `12 34 A5 03` intact.
- Focused Chromium checks exercised all 17 choices, both send buttons with a mock
  callback, previews, invalid edits, decoder lengths and Demo
  replies. JavaScript syntax, static checks and six relay tests passed.
  The full Chromium smoke suite passed on loopback with the same favicon
  exception as above and unchanged golden frames.

**Next priority — incomplete DM messages can look like fault clearance.**
In local Chromium, dispatching synthetic DM1 `00 00 12 34 A5 83 FF FF`
then `00 00 12 34 A5` from the same source changed one fault to a green
“No active faults”. The second payload ends inside the first record.
Trace `j1939DecodeDTCs` through `j1939DispatchPGN` and `j1939RenderDM`.
Distinguish missing data from an explicit empty record and normal frame
padding. Check truncated multi-record messages, DM2 wording and consumers
of cached state before deciding how to display the last complete report.
This pass changed only the fault links and raw record rendering in J1939.

## J1939 fault report validity after `396485e`

- Reproduced the five-byte DM1 overwrite. A malformed DM1 or DM2 now
  leaves the last complete list, timestamp and raw payload intact for
  that source and message type. The Faults tab marks current status
  unknown and separates the rejected bytes from historical data. The PGN
  monitor and log keep the latest packet. A complete report removes the
  warning. Remote requests carry no PGN payload and skip J1939 decoding.
- Accept two lamp bytes followed by complete four-byte records, including
  a six-byte report or a single record padded with `FF FF`. Only a lone
  zero record clears the list. Treat all-FF records, embedded zero records,
  partial tails and unexpected padding as unusable. This conservative
  choice keeps odd payloads available for inspection. DM2 now describes
  previously active faults. See the [empty DM1 example](https://elmelectronics.com/wp-content/uploads/2020/05/ELM327DSL.pdf#page=58).
- The table and standalone decoder now mark count 127 unavailable and
  identify CM=1 as legacy without guessing a version 4 SPN or name.
  The original bytes remain in links. See [conversion method and count](https://www.csselectronics.com/pages/j1939-73-dm1-diagnostic-message-dtc).
- Synthetic Chromium coverage includes malformed first reports, recovery,
  isolation across sources and types, two-packet BAM reassembly, explicit
  clears, RTR, fault links and resetting the view. A decoder sweep checked
  all 65,536 padding pairs on both an empty and a populated report, plus
  1,786 payload lengths from 0 through 1,785. JavaScript syntax, static
  checks and six relay tests passed. The full Chromium suite passed
  on the loopback runner with unchanged goldens and the same favicon
  exception as above.

**Next review — source address reuse.** In local Chromium, a synthetic
address claim at SA 1, a DM1, then a different NAME claiming SA 1 updated
the address table while the fault still appeared under SA 1. Review
how to distinguish an address conflict from a confirmed change of owner
before associating old faults with a different ECU. Do not clear fault
history on a repeated claim. This pass leaves address handling unchanged.

## J1939 source-address reuse after `0db3a77`

- Reproduced stale DM1/DM2 and PGN data after a different NAME claimed
  the same address. A packet arriving after the change could also finish
  a BAM started under the old identity. Address claims now follow one
  path, comparing all eight bytes. Identical claims refresh the timestamp
  without interrupting transfers or discarding faults.
- A different NAME ends the affected address's current fault and PGN
  entries. Earlier frames remain in the log. Drop pending TP, ETP and
  Fast Packet sessions involving that address, including directed
  recipients. Other sources continue normally. A later report starts
  fresh. The empty view says there are no current reports.
- Passive observation cannot establish who won a conflict. Keep the
  latest claim visible and mark the address as having multiple NAMEs
  until cleared. Refresh destination labels at claim and reset time,
  including the two default addresses. Leave the input value untouched.
  Only global, single-frame eight-byte claims from assignable addresses
  update the identity table. No arbitration or address migration added.
- Focused synthetic Chromium tests covered both DM types, claims differing
  only in a field omitted from the table, malformed claims, transport
  isolation, historical log retention, destination labels and clear.
  A separate sweep flipped each of the 64 NAME bits after an identical
  repeat. All 64 repeats preserved the fault and all changes invalidated
  the old live entry. Syntax, static checks and six relay tests passed.
  The full Chromium suite passed with unchanged goldens on the same
  loopback runner with the favicon exception described above.

**Next review — J1939 request input validation.** With `j1939TxFrame`
replaced by a local recording callback, destination `0x20` yielded 32,
but `0X20` yielded 0, `12oops` yielded 12, `4294967297` wrapped to 1,
and `globalOops` selected broadcast. Check full-token and range validation
before unsigned conversion for both address and PGN. Preserve documented
defaults and test rejection with a mock only. This pass changed labels
only in the request UI.

## J1939 request validation after `d42d460`

- Reproduced unintended destination selection with a recording callback.
  The request bar now validates complete decimal or `0x`/`0X` tokens
  against the existing destination and three-byte PGN ranges before
  conversion to bytes. `0X20` selects 32. Partial numbers, trailing labels,
  signs, overflow and words such as `globalOops` stop before transmission.
  An invalid PGN no longer appears as PGN zero in the status readout.
- Keep the blank PGN default of 65261 and the prefilled destination 255.
  An erased or missing destination now blocks the request. The datalist
  still selects broadcast with 255, and the exact global aliases remain
  available. The shared auto-parser and transport are unchanged.
- Chromium clicked Request with `j1939TxFrame` replaced by a recorder.
  Checked exact arguments for both numeric formats across all 256
  destinations, datalist groups, boundaries, aliases and defaults.
  Invalid fields produced errors with zero calls. A separate parser sweep
  rejected 3,840 malformed variants. JavaScript syntax, static checks and
  six relay tests passed. The full Chromium suite passed on loopback
  with unchanged goldens and the same favicon exception as above.

**Review assessment.** Further passes over the J1939 request bar and
fault display have diminishing returns without a new reproduction.
The next concrete issue is CANopen form validation. In a disposable page
with `coNmt` and `coSdoRead` replaced by recorders, target `0oops` passed
live validation and selected node 0 (broadcast). Index `0x10001` and
subindex `256` were both flagged invalid, yet the read handler passed
index 1 and subindex 0 to the mock. Check agreement between field feedback
and click handlers, including the shared index/subindex inputs, without
changing other protocols' parsing conventions. No CANopen code changed.

## CANopen target and object validation after `d38425e`

- Reproduced unintended NMT broadcast and SDO address wrapping in Chromium
  with the client functions replaced by recorders. Field feedback and
  clicks now use the same complete-token and range checks before any
  byte conversion. Reads ignore the write-only value. Invalid writes
  stop before confirmation. Invalid default-node edits leave the saved
  default intact instead of clamping a negative number to broadcast.
- Broadcast requires explicit zero or case-insensitive `all`. Removed
  the misleading blank-field placeholder. Decimal and prefixed hex
  remain available, plus bare hex containing A–F for SDO object fields.
  The shared parser, transport, contracts and goldens are unchanged.
- Added browser regression checks for feedback, rejected clicks, exact
  callback arguments, write widths and default-node restoration. A separate
  mock sweep covered all 128 NMT targets in decimal and prefixed hex and
  all 65,536 indices with cycling subindices. Syntax and static checks
  and all six Python relay tests passed.
  The full Chromium suite passed with unchanged goldens using the same
  loopback runner and favicon exception as above.

**Next review gap.** Restored SDO COB-ID overrides bypass the documented
11-bit input clamp. In a disposable page, applying request ID 2048 and
response ID 1.5 returned those raw numbers from the ID helpers while the
response field displayed `0x001`. No send was attempted. Compare restore
and edit paths with mocks, preserving blank/auto and the documented
manual clamp (`8FF` becomes `7FF`, `1g2` becomes `12`). This pass left
override handling unchanged.

## CANopen workspace restore after `a7d3e72`

- A recording send received request ID 2048 while the transaction
  expected response ID 1.5. The field displayed `0x001`. Editing another
  setting changed both IDs. Restored nonnegative safe integers now use
  the same 11-bit ceiling as manual input. Negative, fractional, unsafe
  or nonnumeric overrides use blank/auto. Explicit zero is preserved.
  Restored IDs fit the three-character hex fields. Manual filtering and
  clamping are unchanged.
- Restore also retained node −1 and timeout −10, and typing `12oops`
  saved a 12 ms timeout. Invalid stored nodes and timeouts now use the
  workspace defaults (1 and 1000 ms). Timeout edits require a complete
  positive integer within the signed 32-bit timer range. Invalid edits
  keep the last valid setting.
- Added browser checks for restore, edits, mock requests and synthetic
  replies, including response IDs outside the default range. A separate
  browser sweep paired each of the 2,048 legal request IDs with the
  complementary response ID and checked display, collection and effective
  IDs after an unrelated timeout edit. Syntax, static checks and all six
  relay tests passed.
  The full Chromium suite passed on the loopback runner with unchanged
  goldens and the same favicon exception as above.

**Review assessment.** Pause the broad sloppyCAN code review and switch
to the independent documentation factual audit. All five planned module
groups and eleven marked explainers have had a first pass. Follow-ups
covered transaction lifecycles, saved settings, malformed records and
request validation. With the reproduced restore discrepancy closed,
another general synthetic sweep has diminishing returns. Reopen on a
concrete reproduction or relevant change. Human review of the teaching
pages and physical interoperability remain unverified.


## Holiday closeout at `7ca78bf` (2027-01-01)

The previous pause recommendation stands. A final scoped usability and
clean-environment pass was performed after the above review:

- `a16296c`: Connect and Demo keyboard focus, Escape and focus restoration,
  TX input names and focus through redraws, welcome-note contrast and narrow
  viewport overflow. Two new keyboard browser scenarios exercise the real
  controls. Reported checks covered ten widths from 320 to 1280 px, both
  keyboard paths, unchanged frame goldens, static/syntax checks, six relay
  tests and the full local Chromium smoke suite.
- `7ca78bf`: use Node 24 for the smoke job because the Puppeteer version
  installed in the clean environment requires at least Node 22.12. The
  managed environment's browser download did not provide a usable Chrome
  executable despite reporting success. Local Chromium and loopback HTTP
  were used because the managed browser blocks file URLs, with the existing
  favicon exception. The review branch has no hosted push workflow run at
  this checkpoint. The transient Demo contrast finding (~4.3:1) awaits
  visual review, rather than changing the palette without it.

### Accounting and evidence

- Ten separate cloud chats; 31 distinct recorded turn IDs, 30 with
  substantive results and one interrupted diagnostic-truncation attempt
  subsequently resumed. The visible message/turn intervals total roughly
  113 minutes for the substantive turns; this is elapsed recorded time,
  not token consumption or measured compute cost.
- Comparing `0b797eb` with the pre-closeout tip `7ca78bf`, GitHub reports
  32 commits, 32 changed files, 4,851 insertions and 2,338 deletions.
  This is a branch comparison, not a count of bugs or independent changes.
  Fifteen JavaScript module files changed; eleven banner-marked explainers
  changed, with 411 net lines removed across those pages. The smoke script
  grew by 1,605 net lines, and the review journal by 892 lines.
- All five planned module groups had a first pass, and the eleven marked
  explainers were revised. That does not establish exhaustive line or
  protocol coverage. The human-review banners and frame goldens are
  unchanged. The generated contract and `dev` remain at their previous
  state. No physical hardware or live tunnel testing was performed.

### Critical assessment and return checklist

**High-value results.** Negative controls with held promises uncovered
stale or overlapping transmissions, and error-path fixtures uncovered false
success, fabricated decoded values, stale fault state and unintended
broadcast selection. These are material reliability issues, not purely
cosmetic changes. The successive reconnect and transaction passes exposed
shared-lock and ownership gaps that the first application-queue fixtures
had missed; these follow-ups justified their effort. The diagnostic and
workspace fixes also have concrete before/after reproductions. The
educational rewrite corrected inaccurate examples and descriptions, but
its readability still needs human judgement.

**Limits and debt.** A passed synthetic suite proves the exercised
behaviour, not reliable real-device timing, interoperability, exhaustive
coverage, or correctness of every protocol assumption. A write already
submitted to an adapter cannot be recalled by local cancellation. The
additional smoke coverage is valuable, but growing a single sequential
script increases future maintenance and test isolation costs; split or
reuse fixtures when that becomes a real impediment, not as an automatic
refactor. Repeated broad sweeps would now have diminishing returns without
a concrete reproduction. The CI installation is still unpinned and has no
lockfile, so the Node change fixes a demonstrated compatibility issue
rather than establishing fully reproducible dependency resolution.
Reported local regression counts and code changes were reconciled against
the journal and remote diff for this closeout; no tests were rerun solely
for the accounting.

**Before merging or publishing:** review the eleven revised explainers,
run the hosted CI on the review changes without publishing, and perform
a bounded real-adapter/manual UI validation in an appropriate isolated
test environment. Check keyboard and narrow layouts visually, and
validate lifecycle/error handling with the actual supported adapters;
do not assume synthetic success proves real transport timing. Decide
whether test-runner/dependency hygiene is necessary before a release.
No release, merge, or new protocol implementation is part of this
closeout. Reopen the code review only for a specific reproduction,
user-facing concern or a relevant new change.


### Independent readiness verdict

A fresh Astra review (read-only, after `567341e`) independently checked
the Git history, selected implementation diffs, regression fixtures and
workflow configuration. It reconciled the closeout's change counts and
agreed that the repository is **ready for new development**, with no
repository-wide blocker warranting another broad review. The main
remaining engineering concern is shared mutable state across modules:
keep new features self-contained and add focused regression coverage when
touching connection and transmission lifecycles.

Starting work is not a release decision. Pushing to `dev` automatically
publishes the development site; run non-publishing PR checks and complete
the bounded adapter, visual and human explainer review before doing so.
Dependency pinning and splitting the smoke script can wait until useful.
The independent reviewer reused the documented tests and did not rerun
them or independently verify hosted CI, physical behaviour or visuals.
It changed no files. This verdict is separate from the 30 substantive
holiday campaign turns.
