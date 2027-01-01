// ── sloppyCAN - core application logic ──────────────────────────────────────
// The app's core: connection UI, ID List, Traffic Dump, TX Scheduler, Frame Inspector, ISO-TP /
// OBD-II / UDS / KWP2000, demo mode, workspaces. Classic (non-module) script sharing ONE global
// lexical scope with can-link.js (transport: SLCAN over Web Serial / WebUSB CDC, gs_usb over
// WebUSB) and diag-parse.js (diagnostic decoders + tables), both loaded before it - never
// redeclare a name across the three. Bolt-on modules are deferred and talk to it via window.*.
//
// can-link.js parses frames into ingestFrame(); frames (Map<frameKey, frame>, one entry per ID,
// capped at FRAMES_MAX) and dumpLog (RingBuffer, DUMP_MAX entries) are the data model.
// frameKey(f) = "E:<id>" (EXT) or "S:<id>" (STD). One rAF loop, throttled to RENDER_INTERVAL,
// draws whichever of the ID List / Traffic Dump is on show; updateStats() runs every tick.
// Toolbar filters: STD/EXT, DATA/RTR, ID list with ranges ("024, 100-1FF") + Exclude, data
// substring (hex/ASCII), Only unseen / Only highlighted (byte colours), Only RX.
//
// Navigate by the `// ── Section ──` headers. CLAUDE.md has the rules, .claude/core-arch.md the
// section list, data structures and byte-colour semantics.

// port, reader → can-link.js (shared transport)
let paused = false;
let frames = new Map(); // frameKey → {id, isExt, isRtr, dlc, data, byteChangedAt, count, firstSeen, lastSeen, timestamps (a rate window, can-link.js), hasRx, hasTx}
let totalFrames = 0;
let parseErrors = 0;
// frameBuffer, termBuffer → can-link.js (shared transport)
let sortKey = 'id';
let sortAsc = true;
let terminalMode = false;
let frameRateBuffer = []; // timestamps - a rate window, fed by countRxFrame (can-link.js)
let bytesReceived = 0;
let lastRenderTime = 0;
let changedIds = new Set();
// notchedBytes: Map<frameKey, Set<byteIndex>> - bytes that changed during the notch window (shown amber)
let notchedBytes = new Map();
// stableBytes: Map<frameKey, Map<byteIndex, value>> - bytes unchanged during notch at their observed value (shown grey)
// Grey only applies while the current byte value matches the snapshotted value.
let stableBytes  = new Map();
let notching = false;
let notchTimer = null;
let notchTicker = null;
let notchSnapshot = null;
// When "Filter out" applies the notch IDs, remember what we set + the prior filter so a
// second press can revert. null = nothing applied by Filter out.
let filterOutState = null; // { applied, prevValue, prevExclude }
let hotMs = 500; // configurable highlight duration (log slider pos=25 → 500ms)

// Connection/protocol state + gs_usb constants → can-link.js (shared transport):
//   port, reader, usbSerDev/In/Out, connMode, gsFclk/gsIface/gsEchoId/gsBtConst,
//   SERIAL_USB_FILTERS, _onAndroid, GSUSB_FILTERS, GS_BREQ, GS_MODE, GS_MODE_LISTEN_ONLY,
//   CAN_EFF_FLAG/CAN_RTR_FLAG/CAN_ERR_FLAG/CAN_SFF_MASK/CAN_EFF_MASK.

// Hard-clamp a CAN-ID text input in place: strip non-hex, uppercase, cap to the
// fixed hex width the hardware expects (3 for 11-bit, 8 for 29-bit), and clamp the
// value to range (0x7FF / 0x1FFFFFFF). Leading zeros are preserved as typed.
// Marks the field .invalid when empty. Returns the numeric value (0 when empty).
function clampIdInput(el, ext) {
  if (!el) return 0;
  const maxHex = ext ? 8 : 3;
  const mask = ext ? CAN_EFF_MASK : CAN_SFF_MASK;
  let s = String(el.value || '').replace(/[^0-9A-Fa-f]/g, '').toUpperCase().slice(0, maxHex);
  if (s !== '' && parseInt(s, 16) > mask) s = mask.toString(16).toUpperCase();
  if (el.value !== s) el.value = s;
  el.maxLength = maxHex;
  el.classList.toggle('invalid', s === '');
  return s === '' ? 0 : parseInt(s, 16);
}
window.clampIdInput = clampIdInput;
// SLCAN_BITRATE_HZ + getBitrateHz() → can-link.js (shared transport)

const pinnedKeys = new Set(); // frameKeys pinned to the top of the ID List
const frameColors = new Map(); // frameKey → CSS hex color string, shown as row left-border
let lastInspectedFrame = null; // used to refresh the inspector after a color change

// Repurposed "Reset prefs": resets the ACTIVE workspace to factory defaults
// (pins, colours, notes, filters, notch, baud, TX rows, ISO-TP). Theme is global
// and is left untouched. Other workspaces are unaffected.
function togglePin(key) {
  if (pinnedKeys.has(key)) pinnedKeys.delete(key);
  else pinnedKeys.add(key);
  scheduleSave(); // persist into the active workspace
  changedIds.clear(); // prevent stale changedIds from triggering flash animations
  rerenderTable();
}

function setFrameColor(key, color) {
  if (color) frameColors.set(key, color);
  else frameColors.delete(key);
  scheduleSave(); // persist into the active workspace
  refreshFrameColorInDump(key);
  rerenderTable();
  // Update the inspector ID text color in-place - avoid full re-render which resets the view
  const idEl = document.getElementById('inspectIdDisplay');
  if (idEl && lastInspectedFrame && frameKey(lastInspectedFrame) === key) {
    idEl.style.color = color || 'var(--text)';
  }
}

function refreshFrameColorInDump(key) {
  const color = frameColors.get(key) || '';
  dumpRowEls.forEach(tr => {
    if (tr.dataset.frameKey !== key) return;
    tr.style.boxShadow = `inset 3px 0 0 ${color || 'transparent'}`;
    tr.cells[1].style.color = color || 'var(--amber)';
  });
}

function snapMs(ms) {
  if (ms < 100)  return Math.round(ms / 10) * 10;
  if (ms < 1000) return Math.round(ms / 50) * 50;
  return Math.round(ms / 1000) * 1000;
}
function snapSeconds(s) {
  if (s < 1)  return Math.round(s * 10) / 10;
  if (s < 10) return Math.round(s * 2) / 2;
  return Math.round(s);
}

let _notchCloseHandler = null;
function toggleNotchPanel() {
  const panel = document.getElementById('notchPanel');
  const open = panel.style.display !== 'none';
  // Always drop any prior outside-click listener first. Closing via the arrow button re-enters here
  // (the old code only self-removed on an *outside* click), so without this listeners stacked on
  // every open/close cycle.
  if (_notchCloseHandler) { document.removeEventListener('click', _notchCloseHandler); _notchCloseHandler = null; }
  panel.style.display = open ? 'none' : 'flex';
  if (!open) {
    // Close on outside click
    setTimeout(() => {
      _notchCloseHandler = (e) => {
        if (!panel.contains(e.target) && e.target.id !== 'notchArrowBtn') {
          panel.style.display = 'none';
          document.removeEventListener('click', _notchCloseHandler);
          _notchCloseHandler = null;
        }
      };
      document.addEventListener('click', _notchCloseHandler);
    }, 0);
  }
}
const frameNotes = new Map(); // key → note string

function saveNotes() {
  scheduleSave(); // persist into the active workspace
  // Dump rows are built once and kept, so rebuild the visible ones to show the edited note.
  dumpRowElsDirty = true; dumpLastFirst = -1;
  if (dumpViewActive) renderDump();
}

// ── Ring buffer - O(1) push and oldest-first iteration ──────────────────────
class RingBuffer {
  constructor(capacity) {
    this.buf  = new Array(capacity);
    this.cap  = capacity;
    this.head = 0; // points to oldest entry
    this.size = 0;
    this.pushed = 0; // entries ever pushed; also the next item's `seq` (stamped on push, never reset)
  }
  push(item) {
    item.seq = this.pushed++;   // absolute order: the oldest retained entry is seq `pushed - size`
    if (this.size < this.cap) {
      this.buf[(this.head + this.size) % this.cap] = item;
      this.size++;
    } else {
      // Overwrite oldest
      this.buf[this.head] = item;
      this.head = (this.head + 1) % this.cap;
    }
  }
  get(i) { // i=0 is oldest
    return this.buf[(this.head + i) % this.cap];
  }
  clear() { this.head = 0; this.size = 0; }
  // Return filtered subset as array (only allocates result, not a copy of full buffer)
  filter(fn) {
    const out = [];
    for (let i = 0; i < this.size; i++) {
      const item = this.buf[(this.head + i) % this.cap];
      if (fn(item)) out.push(item);
    }
    return out;
  }
}

// Dump view - ring buffer of raw frames
let DUMP_MAX = 100000; // max entries kept in memory (user-configurable)
const DUMP_ROW_H = 26;  // px per row (must match CSS)
const DUMP_VISIBLE = 60; // rows rendered at a time
let dumpLog = new RingBuffer(DUMP_MAX);
let dumpViewActive = false;
let idsViewActive = true;   // the ID List is the view on load
let dumpRowEls = new Map(); // dump entry → <tr> element, for incremental rendering
let dumpRowElsDirty = false; // true = clear all cached rows on next renderDump

function setBufferSize(size) {
  DUMP_MAX = size;
  const newLog = new RingBuffer(size);
  // Copy existing entries that fit
  const keep = Math.min(dumpLog.size, size);
  const offset = dumpLog.size - keep;
  // Preserve absolute sequence numbers, including the next push after an empty resize.
  newLog.pushed = dumpLog.pushed - keep;
  for (let i = 0; i < keep; i++) newLog.push(dumpLog.get(offset + i));
  dumpLog = newLog;
  dumpLastFirst = -1; dumpLastLast = -1; dumpLastPushed = -1;
  dumpFilterDirty = true; dumpFilterCache = null;
  dumpRowElsDirty = true;
  document.getElementById('dumpBody').innerHTML = '';
  dumpRowEls.clear();
  if (dumpViewActive) renderDump();
}

let RENDER_INTERVAL = 100; // ms - changed by setFpsLimit()
function setFpsLimit(fps) {
  RENDER_INTERVAL = fps === 0 ? 16 : Math.round(1000 / fps);
}

// Check transport availability per adapter mode.
const serialAdapterAvailable = !!navigator.serial || !!(_onAndroid && navigator.usb);
if (!serialAdapterAvailable) {
  document.getElementById('noSerialBanner').style.display = 'block';
  const opt = document.querySelector('#adapterType option[value="serial"]');
  if (opt) opt.disabled = true;
}
// gs_usb is WebUSB-only - disable the option if WebUSB is unavailable
if (!navigator.usb) {
  const opt = document.querySelector('#adapterType option[value="gsusb"]');
  if (opt) opt.disabled = true;
}
if (!window.WebSocket) {
  const opt = document.querySelector('#adapterType option[value="socket"]');
  if (opt) opt.disabled = true;
}
if (!serialAdapterAvailable && !navigator.usb && !window.WebSocket) {
  document.getElementById('connectBtn').disabled = true;
}
{
  const sel = document.getElementById('adapterType');
  const current = sel && sel.options[sel.selectedIndex];
  if (sel && current && current.disabled) {
    const firstEnabled = Array.from(sel.options).find(o => !o.disabled);
    if (firstEnabled) sel.value = firstEnabled.value;
  }
}

// ── TX Scheduler ──────────────────────────────────────────────────────────────
// Periodic CAN frame transmission. Each message has: ID, STD/EXT, RTR, DLC, data (hex),
// period (ms, min 10), enable checkbox, and a Send Once button.
// Data field validated live: must be correct byte count in hex (spaced or concatenated).
// Enable checkbox disabled while data is invalid or period < 10ms.
// "Suspend All" button pauses all timers without losing enabled state.
// Pause (bus close) also triggers Suspend All; Resume re-enables.
// TX frames appear in ID List and Traffic Dump with an orange TX badge.
// TX-only frames are not subject to notch/highlight logic.
let txMessages = [];
let txSeq = 0;
let txSuspended = false;

function toggleTxPanel() {
  const content = document.getElementById('txContent');
  const chevron = document.getElementById('txChevron');
  const open    = content.style.display !== 'none';
  content.style.display = open ? 'none' : '';
  chevron.style.transform = open ? 'rotate(0deg)' : 'rotate(180deg)';
  scheduleSave(); // panel state is a global UI pref
}

// Expand the scheduler if collapsed - called when transmission starts.
function txAutoExpand() {
  const content = document.getElementById('txContent');
  if (content && content.style.display === 'none') toggleTxPanel();
}

window.txAutoExpand = txAutoExpand;   // modules (fuzz.js) expand the panel when they start sending

// Collapse/expand the automatic (module-driven) message section independently.
function toggleTxModule() {
  const body = document.getElementById('txModuleBody');
  const chev = document.getElementById('txModuleChevron');
  const open = body.style.display !== 'none';
  body.style.display = open ? 'none' : '';
  if (chev) chev.style.transform = open ? 'rotate(0deg)' : 'rotate(180deg)';
}

function addTxMessage() {
  txAutoExpand();
  const msg = { seq: txSeq++, enabled: false, ext: false, rtr: false,
                id: '000', dlc: 8, data: '00 00 00 00 00 00 00 00', period: 100, timer: null, note: '' };
  txMessages.push(msg);
  renderTxRows();
  scheduleSave();
}

function removeTxMessage(seq) {
  const msg = txMessages.find(m => m.seq === seq);
  if (msg) { msg.enabled = false; txCancel(msg); }   // cancel queued work and prevent rearming
  txMessages = txMessages.filter(m => m.seq !== seq);
  renderTxRows();
  scheduleSave();
}

// The rows share one grid (.tx-grid, the column template in the CSS), so the labels are printed once,
// in a header row above them.
const TX_HEAD_HTML = `<div class="tx-grid tx-head">
  <span></span><span>ID</span><span></span><span>RTR</span><span>DLC</span><span>Data (hex)</span>
  <span>Period (ms)</span><span>Enable</span><span></span><span></span><span></span>
</div>`;
function renderTxRows() {
  const body = document.getElementById('txBody');
  // Changing format or DLC replaces the focused select along with its row.
  const focused = body.querySelector('select:focus');
  const rows = txMessages.map(msg => {
    const maxIdLen = msg.ext ? 8 : 3;
    return `<div class="tx-row tx-grid" data-seq="${msg.seq}">
      <button class="btn" style="padding:0 7px;font-size:var(--fs-s);color:var(--red);border-color:transparent"
        aria-label="Remove" onclick="removeTxMessage(${msg.seq})" title="Remove">✕</button>
      <input type="text" style="width:${msg.ext?80:50}px" maxlength="${maxIdLen}"
        aria-label="ID (hex)" value="${escHtml(msg.id.toUpperCase().padStart(maxIdLen,'0'))}"
        oninput="txSyncField(${msg.seq},'id',this.value)"
        placeholder="${msg.ext?'00000000':'000'}">
      <select id="txfmt-${msg.seq}" aria-label="ID format" onchange="txSetExt(${msg.seq}, this.value==='EXT')">
        <option ${!msg.ext?'selected':''}>STD</option>
        <option ${msg.ext?'selected':''}>EXT</option>
      </select>
      <input type="checkbox" aria-label="RTR" ${msg.rtr?'checked':''} onchange="txSyncField(${msg.seq},'rtr',this.checked)">
      <select id="txdlc-${msg.seq}" aria-label="DLC" style="width:44px" onchange="txSetDlc(${msg.seq}, parseInt(this.value))">
        ${[0,1,2,3,4,5,6,7,8].map(n=>`<option ${msg.dlc===n?'selected':''}>${n}</option>`).join('')}
      </select>
      <input type="text" style="width:${Math.max(80, msg.dlc*27)}px" maxlength="${msg.dlc*3}"
        aria-label="Data (hex)" value="${escHtml(msg.data)}" placeholder="hex bytes"
        oninput="txSyncField(${msg.seq},'data',this.value)"
        class="${!msg.rtr && !txValidateData(msg) ? 'tx-data-invalid' : ''}"
        ${msg.rtr ? 'disabled' : ''}>
      <input type="number" style="width:64px;${!txValidPeriod(msg) ? 'border-color:var(--red);background:#f8717115;' : ''}" min="10" max="60000" step="10"
        aria-label="Period (ms)" value="${escHtml(String(msg.period))}" onchange="txSetPeriod(${msg.seq}, this.valueAsNumber)">
      <input type="checkbox" title="Enable - send periodically" ${msg.enabled ? 'checked' : ''}
        ${!txValidateData(msg) || !txValidPeriod(msg) ? 'disabled' : ''}
        onchange="txSetEnabled(${msg.seq}, this.checked)">
      <button class="btn" id="txonce-${msg.seq}" style="padding:0 8px;font-size:var(--fs-s);"
        aria-label="Send once" onclick="txSendOnce(this,${msg.seq})" title="Send once" ${!txValidateData(msg) ? 'disabled' : ''}>
        ▶
      </button>
      <span class="tx-status ${msg.enabled ? (txSuspended ? 'paused' : 'running') : 'stopped'}" id="txstat-${msg.seq}">
        ${msg.enabled ? (txSuspended ? 'Paused' : 'ON') : 'OFF'}
      </span>
      <input type="text" class="note-input" placeholder="Note" maxlength="120"
        value="${escHtml(msg.note || '')}"
        oninput="(txMessages.find(m=>m.seq===${msg.seq})||{}).note=this.value">
    </div>`;
  }).join('');
  body.innerHTML = rows ? TX_HEAD_HTML + rows
    : '<div style="padding:8px 16px;font-size:var(--fs-m);color:var(--text2);font-family:var(--sans)">No messages. Click Add to create one.</div>';
  if (focused) document.getElementById(focused.id)?.focus();
  updateTxIndicator();
  renderTxModuleRows();
}

// Tokenize the data field into byte strings. Accepts "AA BB CC"
// (space-separated) or "AABBCC" (concatenated); a trailing half-byte is dropped.
function txDataTokens(raw) {
  const s = raw.trim();
  if (s === '') return [];
  return s.includes(' ') ? s.split(/\s+/).filter(Boolean) : (s.match(/.{2}/g) || []);
}

// Numeric data bytes for a TX message, padded/truncated to its DLC.
function txDataBytes(msg) {
  if (msg.rtr) return []; // DLC requests a length, the disabled data field stays local
  const tokens = txDataTokens(msg.data).slice(0, msg.dlc);
  while (tokens.length < msg.dlc) tokens.push('00');
  return tokens.map(b => (parseInt(b, 16) || 0) & 0xFF);
}

function txValidateData(msg) {
  if (msg.rtr) return true; // RTR doesn't use data
  if (msg.dlc === 0) return true;
  const raw = msg.data.trim();
  if (raw === '') return false;
  // Concatenated form must be an even number of hex digits
  if (!raw.includes(' ') && raw.length % 2 !== 0) return false;
  const bytes = txDataTokens(raw);
  if (bytes.length !== msg.dlc) return false;
  return bytes.every(b => /^[0-9A-Fa-f]{2}$/.test(b));
}

function txAutoDisable(seq) {
  const msg = txMessages.find(m => m.seq === seq);
  if (!msg || !msg.enabled) return;
  msg.enabled = false;
  txCancel(msg);
  const el = document.getElementById(`txstat-${seq}`);
  if (el) { el.textContent = 'OFF'; el.className = 'tx-status stopped'; }
  // Uncheck the enable checkbox if still in DOM
  const cb = document.querySelector(`.tx-row[data-seq="${seq}"] input[type=checkbox][title]`);
  if (cb) cb.checked = false;
  updateTxIndicator();
}

function txSyncField(seq, field, val) {
  const msg = txMessages.find(m => m.seq === seq);
  if (!msg) return;
  txAutoDisable(seq);
  if (field === 'id') {
    const idInput = document.querySelector(`.tx-row[data-seq="${seq}"] input[oninput*="'id'"]`);
    if (idInput) { clampIdInput(idInput, msg.ext); val = idInput.value; }
  }
  msg[field] = val;
  if (field === 'data') {
    const input = document.querySelector(`.tx-row[data-seq="${seq}"] input[oninput*="'data'"]`);
    const enableCb = document.querySelector(`.tx-row[data-seq="${seq}"] input[type=checkbox][title]`);
    const valid = txValidateData(msg);
    if (input) input.classList.toggle('tx-data-invalid', !valid);
    if (enableCb) enableCb.disabled = !valid || !txValidPeriod(msg);
    const onceBtn = document.getElementById(`txonce-${seq}`);
    if (onceBtn) onceBtn.disabled = !valid;
    if (!valid && msg.enabled) {
      msg.enabled = false;
      txCancel(msg);
      const el = document.getElementById(`txstat-${seq}`);
      if (el) { el.textContent = 'OFF'; el.className = 'tx-status stopped'; }
    }
  }
  if (field === 'rtr') {
    const dataInput = document.querySelector(`.tx-row[data-seq="${seq}"] input[placeholder="hex bytes"]`);
    if (dataInput) {
      dataInput.disabled = val;
      dataInput.classList.toggle('tx-data-invalid', !val && !txValidateData(msg));
    }
    const enableCb = document.querySelector(`.tx-row[data-seq="${seq}"] input[type=checkbox][title]`);
    if (enableCb) enableCb.disabled = !txValidateData(msg) || !txValidPeriod(msg);
    const onceBtn = document.getElementById(`txonce-${seq}`);
    if (onceBtn) onceBtn.disabled = !txValidateData(msg);
    const el = document.getElementById(`txstat-${seq}`);
    if (el) { el.textContent = 'OFF'; el.className = 'tx-status stopped'; }
  }
}

function txSetExt(seq, isExt) {
  const msg = txMessages.find(m => m.seq === seq);
  if (!msg) return;
  txAutoDisable(seq);
  msg.ext = isExt;
  msg.id = msg.id.padStart(isExt ? 8 : 3, '0').slice(-(isExt ? 8 : 3));
  renderTxRows();
}

function txSetDlc(seq, dlc) {
  const msg = txMessages.find(m => m.seq === seq);
  if (!msg) return;
  txAutoDisable(seq);
  msg.dlc = dlc;
  const bytes = txDataTokens(msg.data);
  while (bytes.length < dlc) bytes.push('00');
  msg.data = bytes.slice(0, dlc).join(' ');
  // Re-validate after adjusting data
  if (!txValidateData(msg) && msg.enabled) {
    msg.enabled = false;
    txCancel(msg);
  }
  renderTxRows();
}

function txValidPeriod(msg) {
  return Number.isInteger(msg.period) && msg.period >= 10 && msg.period <= 60000;
}

function txSetPeriod(seq, ms) {
  const msg = txMessages.find(m => m.seq === seq);
  if (!msg) return;
  txAutoDisable(seq); // editing the period disables the message until re-enabled
  msg.period = ms || 0;
  // Update period input border and enable checkbox in-place (no full re-render)
  const valid = txValidPeriod(msg);
  const periodInput = document.querySelector(`.tx-row[data-seq="${seq}"] input[type=number]`);
  if (periodInput) {
    periodInput.style.borderColor = valid ? '' : 'var(--red)';
    periodInput.style.background  = valid ? '' : '#f8717115';
  }
  const enableCb = document.querySelector(`.tx-row[data-seq="${seq}"] input[type=checkbox][title]`);
  if (enableCb) enableCb.disabled = !txValidateData(msg) || !valid;
}

function txSetEnabled(seq, enabled) {
  const msg = txMessages.find(m => m.seq === seq);
  if (!msg) return;
  if (enabled && (!txValidateData(msg) || !txValidPeriod(msg) || !window.txReady())) {
    if (!window.txReady()) txUnavailable(msg);
    const cb = document.querySelector(`.tx-row[data-seq="${seq}"] input[type=checkbox][title]`);
    if (cb) cb.checked = false;
    return;
  }
  msg.enabled = enabled;
  if (enabled) txAutoExpand();
  if (enabled && !txSuspended) {
    txArm(msg, true);
  } else {
    txCancel(msg);
  }
  const el = document.getElementById(`txstat-${seq}`);
  if (el) {
    el.textContent = enabled ? (txSuspended ? 'Paused' : 'ON') : 'OFF';
    el.className = `tx-status ${enabled ? (txSuspended ? 'paused' : 'running') : 'stopped'}`;
  }
  updateTxIndicator();
}

// Abort work still queued for this run. A write already handed to the
// adapter must settle before another periodic send on this row can start.
function txCancel(msg) {
  clearTimeout(msg.timer); msg.timer = null;
  msg.run?.abort();
  msg.run = null;
}
async function txArm(msg, immediate = false) {
  txCancel(msg);
  msg.run = new AbortController();
  const { signal } = msg.run;
  const tick = async () => {
    if (signal.aborted) return;
    msg.timer = null;
    const write = msg.pending = txSendOne(msg, signal);
    await write;
    if (msg.pending === write) msg.pending = null;
    if (!signal.aborted) msg.timer = setTimeout(tick, msg.period);
  };
  if (msg.pending) await msg.pending;
  if (signal.aborted) return;
  if (immediate) tick(); // enable sends immediately, Resume waits one period
  else msg.timer = setTimeout(tick, msg.period);
}

// Throttled TX-error log: a persistently failing bus (adapter unplugged) would otherwise show only a
// tiny status badge with nothing in the console. Throttle so a fast TX loop can't flood the log.
let _lastTxErrLog = 0;
function logTxErr(e) {
  const t = Date.now();
  if (t - _lastTxErrLog > 2000) { _lastTxErrLog = t; log(`TX failed: ${e.message}`, 'err'); }
}

// Raw wire-send only - no dump/frames-map recording. Shared by recorded sends and window.canForward.
// Takes a frame { id, isExt, isRtr, dlc, data: [bytes] }; the encoders are can-link.js's.
async function txTransmitRaw(f, signal) {
  if (connMode === 'gsusb') {
    // Not queued like the SLCAN branch: one transferOut is one whole binary frame, so overlapping
    // un-awaited sends (canForward bursts) cannot interleave bytes. withTxLock is not for this - it
    // holds whole request→response transactions, and telemetry would wait behind an XCP reply.
    if (!usbSerDev) throw new Error('gs_usb disconnected');
    const r = await usbSerDev.transferOut(usbSerOut, gsUsbPackFrame(f.id, f.isExt, f.isRtr, f.dlc, f.data));
    if (r && r.status !== 'ok') throw new Error(`gs_usb TX ${r.status}`);
  } else await sendCommand(slcanEncode(f.id, f.isExt, f.isRtr, f.dlc, f.data), signal);
}

// The ID List costs ~45 µs per row per render (measured: 2,000 IDs ≈ 90 ms of every 100 ms tick,
// 5,000 ≈ 220 ms), so random-ID traffic past FRAMES_MAX drops the least recently seen unpinned IDs -
// a tenth at a time, so the scan is not per frame - and the header's "capped" badge says so.
const FRAMES_MAX = 2000;
let framesCapped = false;
function framesMakeRoom() {
  if (frames.size < FRAMES_MAX) return;
  const old = [];
  for (const [k, f] of frames) if (!pinnedKeys.has(k)) old.push([f.lastSeen, k]);
  old.sort((a, b) => a[0] - b[0]);
  const drop = Math.min(old.length, frames.size - Math.floor(FRAMES_MAX * 0.9));
  for (let i = 0; i < drop; i++) frames.delete(old[i][1]);
  if (drop > 0) framesCapped = true;
}

// Send and record the same snapshot. A failed write or a late completion from a
// previous connection must never appear as successful TX in the current capture.
async function sendAndRecordTx(frame, signal) {
  const generation = txLockGeneration;
  await txTransmitRaw(frame, signal);
  if (generation !== txLockGeneration) throw new Error('Connection changed during TX');
  return recordTxFrame(frame.id, frame.isExt, frame.isRtr, frame.dlc, frame.data);
}

// Record a transmitted frame in the dump and frames map. Callers own the
// data array and must not modify it after handing it to the capture.
function recordTxFrame(id, isExt, isRtr, dlc, data) {
  const now = Date.now();
  const entry = { ts: now, isTx: true, id, isExt, isRtr, dlc, data };
  dumpLog.push(entry);
  const key = frameKey({ isExt, id });
  if (frames.has(key)) {
    const ex = frames.get(key);
    ex.hasTx = true; ex.count++; ex.lastSeen = now; rateWindowPush(ex.timestamps);
    if (!ex.hasRx) { ex.data = data; ex.dlc = dlc; ex.isRtr = isRtr; } // ID list shows latest TX payload
  } else {
    framesMakeRoom();
    frames.set(key, { id, isExt, isRtr, dlc, data,
      byteChangedAt: [], count: 1, firstSeen: now, lastSeen: now, timestamps: [performance.now()],
      hasRx: false, hasTx: true });
  }
  if (window.scriptLinkFrame) scriptLinkFrame({ id, isExt, isRtr, dlc, data }); // ← Script link hook (our own TX)
  return entry.seq;
}

function txUnavailable(msg) {
  txAutoDisable(msg.seq);
  const el = document.getElementById(`txstat-${msg.seq}`);
  if (el) { el.textContent = window.fuzzBusReady() ? 'LISTEN ONLY' : 'NO BUS'; el.className = 'tx-status error'; }
}

async function txSendOne(msg, signal) {
  if (!window.txReady()) { txUnavailable(msg); return; }
  try {
    const id = parseInt(msg.id, 16);
    const dataBytes = txDataBytes(msg);
    const mirror = { id, isExt: msg.ext, isRtr: msg.rtr, dlc: msg.dlc, data: dataBytes };
    await sendAndRecordTx(mirror, signal);
    // Mirror the transmitted frame into the RAMN decoder and the Carlito uplink decoders, as an
    // RX frame would, so a frame sent by hand drives the game exactly as one on the wire does.
    // Carlito picks it up via ramnGetState / its uplink sources next tick.
    if (window.ramnIngestFrame) ramnIngestFrame(mirror);
    if (window.carlitoUplinkIngestFrame) carlitoUplinkIngestFrame(mirror);
    if (msg.enabled && !signal?.aborted) {
      const el = document.getElementById(`txstat-${msg.seq}`);
      if (el) {
        el.textContent = txSuspended ? 'Paused' : 'ON';
        el.className = `tx-status ${txSuspended ? 'paused' : 'running'}`;
      }
    }
  } catch(e) {
    if (signal?.aborted) return;
    logTxErr(e);
    const el = document.getElementById(`txstat-${msg.seq}`);
    if (el) { el.textContent = 'ERR'; el.className = 'tx-status error'; }
  }
}

function txSendOnce(btn, seq) {
  const msg = txMessages.find(m => m.seq === seq);
  if (!msg) return;
  if (!txValidateData(msg)) return; // never transmit an invalid/short data field
  txSendOne(msg);
  if (!window.txReady()) return;
  btn.classList.add('flash-green');
  setTimeout(() => btn.classList.remove('flash-green'), 250);
}

function stopAllTx() {
  txMessages.forEach(m => { txCancel(m); m.enabled = false; });
  txSuspended = false;
  const btn = document.getElementById('txSuspendBtn');
  if (btn) {
    btn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:13px;height:13px"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg> Suspend All`;
    btn.classList.remove('active-notch');
  }
  renderTxRows();
}

// TX Scheduler "Transmitting" indicator - visible whenever timers are actively
// sending (≥1 enabled message and not suspended). Lives on the panel header so
// the feedback is right next to the controls, and tints the header to draw the eye.
function updateTxIndicator() {
  const active = !txSuspended && txMessages.some(m => m.enabled);
  const badge = document.getElementById('txActiveBadge');
  if (badge) badge.style.display = active ? 'inline-flex' : 'none';
  const panel = document.getElementById('txPanel');
  if (panel) panel.classList.toggle('transmitting', active);
}

// One read-only TX-scheduler row mirroring a frame driven by another module
// (Quick Watch, Fuzzer). Non-editable - purely informational - and tinted with
// the TX warning colour so it reads as "this is being transmitted, not by you".
function txModuleRowHtml(module, idText, ext, dataText, periodText, note) {
  return `<div class="tx-row tx-module-row" title="Sent by ${escHtml(module)} - read-only">
    <span class="tx-module-tag">${escHtml(module)}</span>
    <span class="tx-sep"></span>
    <span class="tx-lbl">ID</span><span class="tx-module-val">${escHtml(idText)}</span>
    <span class="tx-module-type">${ext ? 'EXT' : 'STD'}</span>
    <span class="tx-sep"></span>
    <span class="tx-lbl">Data</span><span class="tx-module-val">${escHtml(dataText)}</span>
    <span class="tx-sep"></span>
    <span class="tx-lbl">Period</span><span class="tx-module-val">${escHtml(periodText)}</span>
    <span class="tx-sep"></span>
    <span class="tx-module-note">${escHtml(note || '')}</span>
  </div>`;
}

// Refresh the read-only module-driven rows beneath the editable TX rows.
function renderTxModuleRows() {
  const body = document.getElementById('txModuleBody');
  const section = document.getElementById('txModuleSection');
  if (!body || !section) return;
  const rows = [];
  // OBD-II Quick Watch - one round-robin poll per watched PID on the ISO-TP Tx ID.
  if (obdWatchOn && obdWatch.length) {
    const cfg = isotpCfg();
    const idHex = (cfg.txId >>> 0).toString(16).toUpperCase().padStart(cfg.isExt ? 8 : 3, '0');
    const eff = Math.max(60, obdPollMs) * obdWatch.length;       // effective per-PID interval
    const periodText = txSuspended ? 'paused' : `~${eff} ms`;
    obdWatch.forEach(pid => {
      const ph = pid.toString(16).toUpperCase().padStart(2, '0');
      const name = OBD_PID01[pid] ? ` · ${OBD_PID01[pid]}` : '';
      rows.push(txModuleRowHtml('Quick Watch', idHex, cfg.isExt, `01 ${ph}`, periodText, `Mode 01 PID ${ph}${name}`));
    });
  }
  // Fuzzer - randomized frames; show a single summary row.
  const fz = window.fuzzModuleSummary ? window.fuzzModuleSummary() : null;
  if (fz) rows.push(txModuleRowHtml('Fuzzer', fz.idText, fz.ext, fz.dataText, fz.periodText, fz.note));

  body.innerHTML = rows.join('');
  section.style.display = rows.length ? '' : 'none';   // body's own collapse is via toggleTxModule
  const cnt = document.getElementById('txModuleCount');
  if (cnt) cnt.textContent = rows.length;
}
window.renderTxModuleRows = renderTxModuleRows;   // fuzz.js refreshes its summary row through this

// ── Fuzzer hooks (used by fuzz.js) ────────
// Single seam the fuzzer calls to put a raw frame on the wire. Mirrors the
// transport branch + dumpLog/frames bookkeeping in txSendOne, but takes raw
// values (id number, byte array) instead of a scheduler row object.
window.fuzzBusReady = () => busIsOpen && (port || usbSerDev || slcanSocket || demoMode);
// TX allowed only on an open bus that isn't listen-only. Single accessor so modules don't each
// reach into the #listenOnly DOM id (which throws if renamed). Mirrors obdBusReady's intent.
window.txReady = () => !!window.fuzzBusReady() && !document.getElementById('listenOnly').checked;
window.fuzzBusPaused = () => paused;

// IDs currently observed in the ID list (numbers) for idMode:'observed'.
window.fuzzObservedIds = (wantExt) => {
  const out = [];
  for (const f of frames.values()) if (!!f.isExt === !!wantExt) out.push(f.id);
  return out;
};

// Cross-module TX arbiter. fuzz/xcp/canopen all transmit through window.fuzzTxFrame; without
// serialization a running fuzzer + an XCP transaction + a CANopen SDO could interleave their
// transferOut/sendCommand writes on the bus. withTxLock chains transactions so only one is in
// flight at a time. The fuzzer acquires the lock per frame and releases between interval ticks,
// so it can't starve the request→response modules. (SLCAN byte-writes are already serialized in
// sendCommand; this is the higher-level mutual exclusion across the shared fuzzTxFrame seam.
// Manual TX / ISO-TP are separate single-user flows and don't share this lock.)
let txLockChain = Promise.resolve();
let txLockGeneration = 0;
function resetTxQueues() {
  resetSerialWrites();
  txLockGeneration++;
  txLockChain = Promise.resolve();
}
window.withTxLock = (fn) => {
  const generation = txLockGeneration;
  const run = txLockChain.then(() => generation === txLockGeneration && fn());
  txLockChain = run.then(() => {}, () => {});     // keep the chain alive; one failure doesn't poison it
  return run;
};

// Active protocol logs can request the exact recorded sequence without changing
// the boolean result used by the fuzzer. Each send owns its own output object.
window.fuzzTxFrame = (id, isExt, dlc, bytes, capture, signal) => window.withTxLock(async () => {
  if (signal?.aborted || !window.txReady()) return false;
  try {
    const mirror = { id, isExt, isRtr: false, dlc, data: [...bytes] };
    const seq = await sendAndRecordTx(mirror, signal);
    if (capture) capture.dumpSeq = seq;
    if (window.ramnIngestFrame) ramnIngestFrame(mirror);
    if (window.carlitoUplinkIngestFrame) carlitoUplinkIngestFrame(mirror);
    return true;
  } catch(e) { if (!signal?.aborted) logTxErr(e); return false; }
});

// ── Utilities ────────────────────────────────────────────────────────────────
function frameKey(f) {
  return `${f.isExt ? 'E' : 'S'}:${f.id}`;
}

// Shared formatters used by several modules (j1939/chademo/xcp/canopen). Defined once
// here and aliased in each module (sloppycan.js runs before the deferred modules) instead
// of re-implementing the same logic per file.
window.canRelTs = (ts) => {
  const s = (Date.now() - ts) / 1000;
  return s < 1 ? 'now' : s < 60 ? s.toFixed(1) + 's ago' : Math.round(s / 60) + 'm ago';
};
window.canHexBytes = (data) => Array.from(data).map(b => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
window.canParseIntAuto = (str) => {
  const t = (str || '').trim();
  const v = /^0x/i.test(t) ? parseInt(t.slice(2), 16) : parseInt(t, /^[0-9a-f]+$/i.test(t) && /[a-f]/i.test(t) ? 16 : 10);
  return Number.isFinite(v) ? v >>> 0 : NaN;
};

// Shared "stacked log tab" factory used by the chademo / xcp / canopen / dronecan modules. Each of those
// tabs is a top panel (session/nodes) stacked over a scrolling frame-log table, driven by an
// identical rAF render loop with dirty/visibility gating + ~15 fps throttle, and an identical
// log ring (append + cap + optional same-id coalesce) + table builder (empty-state, near-bottom
// scroll-follow). This owns all of that; the module supplies only its decode/session/TX specifics.
//
// cfg: { wrapId, logElId, trafficLinkClass, tableClass, theadHtml, emptyHtml, row(e), renderTop(),
//        onTick?, coalesce?(prev,e), renderMs=67, logMax=600, readoutElId?, txHintElId? }
// row(e) returns a renderKeyedRows row spec ({ cls?, cells: [...] }); rows are keyed by entry.
// returns: { markDirty, pushLog, clearLog, render, ready, showTxHint, readout }
window.makeStackedLogTab = function (cfg) {
  const trafficLink = `<a href="#" data-seecan="" title="See this frame in the Traffic Dump" class="${cfg.trafficLinkClass}">⊞</a>`;
  const renderMs = cfg.renderMs || 67;     // ~15 fps cap on the render
  const logMax   = cfg.logMax   || 600;
  let log = [];
  let seq = 0;                             // per-entry key for the keyed log rows
  let dirty = false, wasHidden = true, lastRender = 0, lastTick = 0;

  function markDirty() { dirty = true; }

  // Append to the ring, coalescing a consecutive same-stream entry into the previous row (so a
  // fast DAQ/PDO burst updates one row + a ×N badge instead of flooding the DOM).
  function pushLog(e) {
    const prev = log[log.length - 1];
    if (prev && cfg.coalesce && e.ts >= prev.ts && cfg.coalesce(prev, e)) {
      prev.ts = e.ts; prev.dumpSeq = e.dumpSeq; prev.data = e.data; prev.summary = e.summary;
      prev.count = (prev.count || 1) + 1; dirty = true; return;
    }
    e.seq = ++seq;
    log.push(e);
    if (log.length > logMax) log.shift();
    dirty = true;
  }

  function clearLog() { log = []; dirty = true; }

  // Update the frame-log table in place (keyed by entry, so a coalesced entry updates its own row),
  // sticking to the bottom if already near it.
  function renderLog() {
    const el = document.getElementById(cfg.logElId);
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    renderKeyedTable(el, cfg, log, e => e.seq, e => {
      const row = cfg.row(e);
      // Keep the anchor stable when a DAQ/PDO sample replaces its predecessor.
      // Synthetic events (e.g. a timeout) have no corresponding capture.
      if (e.dumpSeq != null) {
        row.data = { seecanSeq: e.dumpSeq };
        row.cells[0].lead = trafficLink;
      }
      return row;
    });
    if (log.length && nearBottom) el.scrollTop = el.scrollHeight;
  }

  function render() {
    const wrap = document.getElementById(cfg.wrapId);
    if (!wrap || wrap.style.display === 'none') { wasHidden = true; return; }
    if (wasHidden) { wasHidden = false; dirty = true; }
    if (cfg.onTick) cfg.onTick();                 // unthrottled per-frame (e.g. button enable state)
    if (!dirty) return;
    // Throttle the full-table rebuild; don't clear dirty while throttled so the next RAF still
    // renders once the window elapses.
    const now = performance.now();
    if (now - lastRender < renderMs) return;
    lastRender = now;
    dirty = false;
    cfg.renderTop();
    renderLog();
  }

  function loop() {
    const now = performance.now();
    if (now - lastTick >= 1000) { dirty = true; lastTick = now; }   // tick relative timestamps
    render();
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);   // first tick on the next frame, after the caller's `const tab = …` settles

  // Opt-in active-TX helpers (xcp/co). Bus-ready test is identical across modules.
  const ready = () => window.txReady ? window.txReady()
    : (!!(window.fuzzBusReady && window.fuzzBusReady()) && !document.getElementById('listenOnly').checked);
  const showTxHint = () => { const h = cfg.txHintElId && document.getElementById(cfg.txHintElId); if (h) h.style.display = ''; };
  const readout = (msg, isErr) => { const el = cfg.readoutElId && document.getElementById(cfg.readoutElId); if (el) { el.textContent = msg; el.classList.toggle('err', !!isErr); } };

  return { markDirty, pushLog, clearLog, render, ready, showTxHint, readout };
};

// ── Connection / bus state reset ──────────────────────────────────────────────
function resetConnectionState() {
  frameBuffer  = '';
  termBuffer   = '';
  terminalMode = false;
  busIsOpen    = false;
  notchedBytes.clear();
  stableBytes.clear();
  notching      = false;
  notchSnapshot = null;
  dumpFilterDirty = true;   // "Only unseen" reads the notch state
}

// Keep the Data-filter placeholder in step with the Display format, so it's clear
// which representation the search matches (Hex+ASCII searches both).
function syncDataPlaceholder() {
  const el = document.getElementById('filterData');
  if (!el) return;
  el.placeholder = 'Data bytes';
}

function getFilter() {
  const frameType  = document.getElementById('filterFrameType').value;
  const dataType   = document.getElementById('filterDataType').value;
  const idsRaw     = document.getElementById('filterIds').value.trim();
  const idsExclude = document.getElementById('filterIdsExclude').checked;
  const dataRaw    = document.getElementById('filterData').value.trim().toLowerCase();
  const ids = idsRaw ? idsRaw.split(',').map(s => {
    const t = s.trim();
    const range = t.match(/^([0-9A-Fa-f]+)\s*-\s*([0-9A-Fa-f]+)$/);
    if (range) {
      const lo = parseInt(range[1], 16), hi = parseInt(range[2], 16);
      return isNaN(lo) || isNaN(hi) ? null : { range: true, lo: Math.min(lo,hi), hi: Math.max(lo,hi) };
    }
    const v = parseInt(t, 16);
    return isNaN(v) ? null : { range: false, val: v };
  }).filter(Boolean) : [];
  const onlyHighlighted = document.getElementById('filterOnlyHighlighted').checked;
  const onlyUnseen      = document.getElementById('filterOnlyUnseen').checked;
  const onlyRx          = document.getElementById('filterOnlyRx').checked;
  const dataFmt         = document.getElementById('byteFormat').value; // scope the Data search to the Display format
  return { frameType, dataType, ids, idsExclude, dataRaw, dataFmt, onlyHighlighted, onlyUnseen, onlyRx };
}

// Red-outline the Filter IDs field when any comma-separated token is not a valid
// hex ID or hex range (e.g. "024", "000-02F").
function validateFilterIds() {
  const el = document.getElementById('filterIds');
  const raw = el.value.trim();
  const bad = raw && raw.split(',').some(s => {
    const t = s.trim();
    if (!t) return false;
    if (/^[0-9A-Fa-f]+\s*-\s*[0-9A-Fa-f]+$/.test(t)) return false;
    return isNaN(parseInt(t, 16)) || !/^[0-9A-Fa-f]+$/.test(t);
  });
  el.classList.toggle('invalid', !!bad);
  syncFilterOutState();
}

// If the user manually edits the ID filter / Exclude away from what "Filter out"
// applied, the second-press revert no longer applies - drop the state so the
// button label flips back from "Undo filter" to "Filter out".
function syncFilterOutState() {
  if (!filterOutState) return;
  const field = document.getElementById('filterIds');
  const excl  = document.getElementById('filterIdsExclude');
  if (!field || field.value !== filterOutState.applied || !excl || !excl.checked) {
    filterOutState = null;
    updateFilterOutBtn();
  }
}

function applyFilter(f, flt) {
  if (flt.frameType === 'std' && f.isExt) return false;
  if (flt.frameType === 'ext' && !f.isExt) return false;
  if (flt.dataType === 'data' && f.isRtr) return false;
  if (flt.dataType === 'rtr'  && !f.isRtr) return false;
  if (flt.ids.length > 0) {
    const match = flt.ids.some(e => e.range ? (f.id >= e.lo && f.id <= e.hi) : f.id === e.val);
    if (flt.idsExclude ? match : !match) return false;
  }
  if (flt.dataRaw) {
    // Search the representation that matches the current Display format:
    // Hex → hex only, ASCII → ASCII only, Binary → bits only, Hex+ASCII → either.
    const data   = f.data || [];
    const needle = flt.dataRaw.replace(/\s+/g, '');           // hex/bin ignore whitespace
    const hexStr = () => data.map(b => b.toString(16).padStart(2,'0')).join('');
    const binStr = () => data.map(b => b.toString(2).padStart(8,'0')).join('');
    const ascStr = () => data.map(b => (b >= 32 && b < 127) ? String.fromCharCode(b) : '.').join('').toLowerCase();
    let match;
    switch (flt.dataFmt) {
      case 'hex':   match = hexStr().includes(needle); break;
      case 'bin':   match = binStr().includes(needle); break;
      case 'ascii': match = ascStr().includes(flt.dataRaw); break;            // keep internal spaces
      default:      match = hexStr().includes(needle) || ascStr().includes(flt.dataRaw); // hexascii
    }
    if (!match) return false;
  }
  // Only RX: exclude frames that are TX-only (hasTx true, hasRx false); for dump entries use isTx
  if (flt.onlyRx) {
    if (f.isTx === true) return false;          // dump entry: explicitly TX
    if (f.hasTx && !f.hasRx) return false;       // ID list: TX-only frame
  }
  if (flt.onlyHighlighted || flt.onlyUnseen) {
    // TX frames are not subject to notch/highlight logic - skip these filters for them
    const isTxFrame = f.isTx === true || (f.hasTx && !f.hasRx);
    if (!isTxFrame) {
      const now = Date.now();
      const key = frameKey(f);
      const isNewId   = notchSnapshot !== null && !notchSnapshot.has(key);
      const noisySet  = notchedBytes.get(key) || null;
      const stableMap = stableBytes.get(key)  || null;
      // Dump entries have no byteChangedAt; use data array for byte-level checks
      const isDumpEntry = f.byteChangedAt === undefined;

      if (flt.onlyHighlighted && !isDumpEntry) {
        // "Only highlighted" relies on per-byte timestamps - only meaningful in ID List
        if (isNewId) return true;
        const hot = (f.byteChangedAt || []).some((t, i) => {
          if (noisySet  && noisySet.has(i))  return false;
          if (stableMap && stableMap.has(i) && f.data[i] === stableMap.get(i)) return false;
          return (now - t) < hotMs;
        });
        if (!hot) return false;
      }

      if (flt.onlyUnseen) {
        if (isNewId) return true;
        // For dump entries use f.data directly; for ID List use byteChangedAt indices
        const bytes = isDumpEntry ? (f.data || []) : (f.byteChangedAt || []);
        const hasUnnotched = bytes.some((_, i) => {
          if (noisySet  && noisySet.has(i))  return false;
          if (stableMap && stableMap.has(i) && (f.data || [])[i] === stableMap.get(i)) return false;
          return true;
        });
        if (!hasUnnotched) return false;
      }
    }
  }
  return true;
}

// ── "All frames filtered out" notice ──────────────────────────────────────
// Map each active filter dimension to the toolbar control(s) the user should
// look at, so attention follows the real cause (not always the ID field).
function activeFilterEls(flt) {
  const by = id => document.getElementById(id);
  const els = [];
  if (flt.frameType !== 'all') els.push(by('filterFrameType'));
  if (flt.dataType  !== 'all') els.push(by('filterDataType'));
  if (flt.ids.length > 0) {
    els.push(by('filterIds'));
    if (flt.idsExclude) els.push(by('filterIdsExclude').closest('label'));
  }
  if (flt.dataRaw)         els.push(by('filterData'));
  if (flt.onlyRx)          els.push(by('filterOnlyRx').closest('label'));
  if (flt.onlyHighlighted) els.push(by('filterOnlyHighlighted').closest('label'));
  if (flt.onlyUnseen)      els.push(by('filterOnlyUnseen').closest('label'));
  return els.filter(Boolean);
}

// True when at least one filter dimension is narrowing results.
function hasActiveFilter(flt) {
  return activeFilterEls(flt).length > 0;
}

const filterEmptyOn = { ids: false, dump: false };
let filterAttentionOn = false;

// Drive the amber highlight on the active filter controls. Pulse once on first
// entry into the empty state, then hold a steady border until results return.
function refreshFilterAttention(flt) {
  // Only one view is visible at a time - let it own the shared toolbar highlight.
  const anyEmpty = dumpViewActive ? filterEmptyOn.dump : filterEmptyOn.ids;
  document.querySelectorAll('.filter-attention').forEach(el => el.classList.remove('filter-attention'));
  if (anyEmpty) {
    const els = activeFilterEls(flt);
    els.forEach(el => el.classList.add('filter-attention'));
    if (!filterAttentionOn) {
      els.forEach(el => {
        el.classList.remove('filter-pulse');
        void el.offsetWidth; // restart the animation
        el.classList.add('filter-pulse');
        el.addEventListener('animationend', () => el.classList.remove('filter-pulse'), { once: true });
      });
    }
  } else {
    document.querySelectorAll('.filter-pulse').forEach(el => el.classList.remove('filter-pulse'));
  }
  filterAttentionOn = anyEmpty;
}

// Show/hide the centered notice for one view, then refresh the shared attention.
function setFilterEmptyState(view, show, flt) {
  const notice = document.getElementById(view === 'ids' ? 'idsFilterEmpty' : 'dumpFilterEmpty');
  if (!notice) return;
  notice.style.display = show ? 'flex' : 'none';
  filterEmptyOn[view] = show;
  refreshFilterAttention(flt);
}

// Reset every filter control to its default and re-render both views.
function clearAllFilters() {
  document.getElementById('filterFrameType').value = 'all';
  document.getElementById('filterDataType').value  = 'all';
  document.getElementById('filterIds').value  = '';
  document.getElementById('filterData').value = '';
  document.getElementById('filterIdsExclude').checked      = false;
  document.getElementById('filterOnlyRx').checked          = false;
  document.getElementById('filterOnlyHighlighted').checked = false;
  document.getElementById('filterOnlyUnseen').checked      = false;
  validateFilterIds();
  filterOutState = null;
  if (typeof updateFilterOutBtn === 'function') updateFilterOutBtn();
  document.querySelectorAll('.filter-attention').forEach(el => el.classList.remove('filter-attention'));
  document.querySelectorAll('.filter-pulse').forEach(el => el.classList.remove('filter-pulse'));
  dumpFilterDirty = true; dumpLastPushed = -1;
  rerenderTable(); renderDump();
}

function toggleConsole() {
  const panel   = document.getElementById('logPanel');
  const pane    = document.getElementById('pane-console');
  const chevron = document.getElementById('consoleChevron');
  const open    = pane.style.display !== 'none';
  pane.style.display = open ? 'none' : '';
  panel.style.height  = open ? '28px' : '200px';
  panel.classList.toggle('expanded', !open); // .console-open-only controls show only while expanded
  chevron.style.transform = open ? 'rotate(180deg)' : 'rotate(0deg)';
  scheduleSave(); // panel state is a global UI pref
}

function log(msg, cls = '') {
  const body = document.getElementById('pane-console');
  const now = new Date();
  const ts = `${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}:${String(now.getSeconds()).padStart(2,'0')}.${String(now.getMilliseconds()).padStart(3,'0')}`;
  const el = document.createElement('div');
  el.className = 'log-entry';
  el.innerHTML = `<span class="log-ts">${ts}</span><span class="log-msg ${cls}">${escHtml(String(msg))}</span>`;
  body.appendChild(el);
  body.scrollTop = body.scrollHeight;
  while (body.children.length > 500) body.removeChild(body.firstChild);
  // Auto-expand console on errors - only when opted in (off by default, so a burst of errors
  // doesn't keep popping the console open while the user works).
  if (cls === 'err' && body.style.display === 'none' && document.getElementById('autoExpandErr')?.checked) toggleConsole();
  // With no link the console bar is hidden; an error (a failed connect) brings it back to be found.
  if (cls === 'err' && document.body.classList.contains('no-link')) document.getElementById('logPanel').classList.add('show-err');
}

function escHtml(s) {
  // Escapes quotes too, so output is safe in double/single-quoted attribute contexts
  // (e.g. value="${escHtml(note)}") and not just element-text contexts. User notes persist
  // in workspaces and can be imported, so an un-escaped quote would be stored XSS.
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
          .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

// Transient toast (top-right). type: 'err' | 'warn' | 'ok'. Click to dismiss.
function showToast(msg, type = 'err', ms = 5000) {
  const host = document.getElementById('toastHost');
  if (!host) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = String(msg);
  const dismiss = () => { el.classList.add('hide'); setTimeout(() => el.remove(), 200); };
  el.onclick = dismiss;
  host.appendChild(el);
  setTimeout(dismiss, ms);
}

function termLog(direction, text) {
  const body = document.getElementById('termBody');
  const now = new Date();
  const ts = `${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}:${String(now.getSeconds()).padStart(2,'0')}.${String(now.getMilliseconds()).padStart(3,'0')}`;
  const el = document.createElement('div');
  el.className = 'log-entry';
  const dirColor = direction === 'tx' ? 'var(--amber)' : 'var(--green)';
  const dirLabel = direction === 'tx' ? 'TX' : 'RX';
  el.innerHTML = `<span class="log-ts">${ts}</span><span style="color:${dirColor};font-weight:500;min-width:20px">${dirLabel}</span><span class="log-msg" style="color:var(--text)">${escHtml(text)}</span>`;
  body.appendChild(el);
  body.scrollTop = body.scrollHeight;
  while (body.children.length > 1000) body.removeChild(body.firstChild);
}

function termKeydown(e) {
  if (e.key === 'Enter') { termSend(); return; }
  // ArrowUp/Down walk the command history with a cursor (mirrors isotpKeydown), instead of
  // always jumping to the last entry.
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (!termHistory.length) return;
    if (termHistoryIdx === -1) termHistoryIdx = termHistory.length - 1;
    else if (termHistoryIdx > 0) termHistoryIdx--;
    e.target.value = termHistory[termHistoryIdx];
  }
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    if (termHistoryIdx === -1) return;
    if (termHistoryIdx < termHistory.length - 1) {
      e.target.value = termHistory[++termHistoryIdx];
    } else {
      termHistoryIdx = -1;
      e.target.value = '';
    }
  }
}

const termHistory = [];
let termHistoryIdx = -1;
async function termSend() {
  const input = document.getElementById('termInput');
  const cmd = input.value.trim();
  if (!cmd) return;
  termHistory.push(cmd);
  termHistoryIdx = -1;
  input.value = '';
  await sendCommand(cmd);
}

// encodeCmd, sendCommand/sendCommandRaw (serialized SLCAN write), recentTx/recentTxPush,
// and busIsOpen → can-link.js (shared transport).

function getOpenCmd() {
  return document.getElementById('listenOnly').checked ? 'L' : 'O';
}
function getBaudCmd() {
  return document.getElementById('baudRate').value; // S0–S8
}

async function busOpen() {
  const listenOnly = document.getElementById('listenOnly').checked;
  try {
    if (connMode === 'gsusb') {
      await gsSetMode(true, listenOnly);
      log(`Bus opened (gs_usb ${getBitrateHz()/1000}k${listenOnly ? ', listen-only' : ''})`, 'ok');
    } else {
      const baudCmd = getBaudCmd();
      await sendCommand(baudCmd);
      const cmd = getOpenCmd();
      await sendCommand(cmd);
      log(`Bus opened (${baudCmd}, ${cmd})`, 'ok');
    }
    busIsOpen = true;   // only mark open if the open commands actually went out
    paused = false;
    updateBusPauseBtn();
    if (window.carlitoBusReady) window.carlitoBusReady(); // ← open Carlito if it was requested before a bus existed
  } catch (e) {
    log(`Bus open failed: ${e.message}`, 'err');
  }
}

// SLCAN re-open watchdog. A same-site Carlito iframe shares this main thread, so a level load stalls
// the RX pump; RAMN's device→host buffer overflows and the board closes the channel itself. With
// no RX frames for 2 s on an open, unpaused SLCAN bus, re-send the open command.
// Count frames, not bytes: a closed RAMN still transmits our `t` frames and acks each with `\r`, so
// Carlito's telemetry keeps the byte count moving while no frame comes back.
// Only within 5 s of a main-thread stall (this tick arriving late): a bus the user silenced on
// purpose (challenges, UDS) is quiet without a stall, and RAMN's `O` resets its CAN peripheral.
// The real fix is a Worker RX pump (TODO in .claude/modules.md).
let slcanWatchFrames = -1, slcanWatchWarned = false, slcanWatchLast = performance.now(), slcanRecoverUntil = 0;
setInterval(() => {
  const now = performance.now();
  // Stalled: RAMN may have closed. Only re-baseline on this tick - the pump hasn't drained what
  // queued during the stall yet, so comparing counts across it would fire on a board still open.
  const stalled = now - slcanWatchLast > 2500;
  if (stalled) slcanRecoverUntil = now + 5000;
  slcanWatchLast = now;
  const armed = busIsOpen && !paused && !demoMode && !terminalMode && connMode !== 'gsusb' && (port || usbSerDev || slcanSocket);
  if (armed && !stalled && now < slcanRecoverUntil && totalFrames === slcanWatchFrames) {
    sendCommand(getOpenCmd()).catch(() => {});
    if (!slcanWatchWarned) log('No RX frames for 2 s after a stall - re-sending SLCAN open command', 'warn');
    slcanWatchWarned = true;
  } else slcanWatchWarned = false;
  slcanWatchFrames = armed ? totalFrames : -1;
}, 2000);

function toggleTxSuspend() {
  txSuspended = !txSuspended;
  const btn = document.getElementById('txSuspendBtn');
  if (txSuspended) {
    // Stop all running timers
    txMessages.forEach(m => txCancel(m));
    btn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:13px;height:13px"><polygon points="5 3 19 12 5 21 5 3"/></svg> Resume All`;
    btn.classList.add('active-notch'); // amber highlight
    log('TX suspended', 'warn');
  } else {
    // Restart timers for all enabled messages
    txMessages.forEach(m => {
      if (m.enabled && !m.timer) txArm(m);
    });
    btn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:13px;height:13px"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg> Suspend All`;
    btn.classList.remove('active-notch');
    log('TX resumed', 'ok');
  }
  obdWatchUpdateIndicator();
  renderTxRows();
}

// openWebUSBCDC (Android CDC-ACM open) → can-link.js (shared transport)

// ── gs_usb transport ───────────────────────────────────────────────────────────
// The gs_usb device primitives and the frame encoder live in can-link.js.

// dispatchSerialText + usbSerialPump (Android WebUSB RX) → can-link.js (shared transport)

// Hardware-connection warning. Returns a Promise<bool> (true = proceed).
// Offers a "don't show again for this workspace" checkbox, persisted on the
// workspace. The dismissal is cleared when the workspace is reset.
function hwConnectWarning() {
  const ws = workspaces.find(w => w.id === activeWsId);
  if (ws && ws.hwWarnDismissed) return Promise.resolve(true);

  return new Promise(resolve => {
    const ov = document.createElement('div');
    ov.style.cssText = 'position:fixed;inset:0;z-index:9999;display:flex;align-items:center;'
      + 'justify-content:center;background:#0008;backdrop-filter:blur(2px)';
    ov.innerHTML =
      `<div style="background:var(--bg2);border:1px solid var(--border2);border-radius:0;`
      + `max-width:440px;padding:22px 24px;font-family:var(--sans);color:var(--text);box-shadow:0 8px 40px #000a">`
      + `<div style="font-weight:600;font-size:var(--fs-l);margin-bottom:10px;color:var(--amber)">Connect to hardware?</div>`
      + `<div style="font-size:var(--fs-m);line-height:1.5;color:var(--text2)">This AI-built tool is for education only. `
      + `Use it only with testbeds and simulators. Connecting to a real vehicle is dangerous, strongly discouraged, `
      + `and against sloppyCAN's license.</div>`
      + `<label style="display:flex;align-items:center;gap:8px;margin-top:16px;font-size:var(--fs-m);color:var(--text2);cursor:pointer">`
      + `<input type="checkbox" id="hwWarnDismiss"> Don't show again for this workspace</label>`
      + `<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:18px">`
      + `<button id="hwWarnCancel" style="padding:7px 14px;border-radius:0;border:1px solid var(--border2);`
      + `background:var(--bg3);color:var(--text);cursor:pointer;font-family:var(--sans)">Cancel</button>`
      + `<button id="hwWarnOk" style="padding:7px 14px;border-radius:0;border:1px solid var(--amber);`
      + `background:var(--amber-dim);color:var(--amber);cursor:pointer;font-family:var(--sans)">Continue</button></div></div>`;
    document.body.appendChild(ov);
    const close = (val) => { ov.remove(); resolve(val); };
    ov.querySelector('#hwWarnCancel').onclick = () => close(false);
    ov.querySelector('#hwWarnOk').onclick = () => {
      if (ws && ov.querySelector('#hwWarnDismiss').checked) {
        ws.hwWarnDismissed = true;
        saveWorkspaces();
      }
      close(true);
    };
    ov.addEventListener('click', e => { if (e.target === ov) close(false); });
  });
}

async function connectSerial() {
  const adapter = document.getElementById('adapterType').value; // 'serial' | 'socket' | 'gsusb'
  if (!await hwConnectWarning()) return;
  try {
    if (adapter === 'socket') {
      connMode = 'socket';
      const rawUrl = document.getElementById('socketTunnelUrl').value;
      const url = normalizeSocketTunnelUrl(rawUrl);
      slcanSocket = await openSocketTunnel(url);
      slcanSocketUrl = url;
      const displayUrl = rawUrl.trim() || url;
      document.getElementById('socketTunnelUrl').value = displayUrl;
      log(`Socket tunnel opened (${displayUrl})`, 'ok');
      document.getElementById('deviceInfo').textContent = `SLCAN tunnel: ${displayUrl}`;
    } else if (adapter === 'gsusb') {
      connMode = 'gsusb';
      const {dev, inEp, outEp, name} = await openGsUsb();
      usbSerDev = dev; usbSerIn = inEp; usbSerOut = outEp;
      await gsSetBitTiming(getBitrateHz());
      log(`gs_usb device opened (${name})`, 'ok');
      document.getElementById('deviceInfo').textContent = `${name} (gs_usb)`;
      if (terminalMode) switchViewTab('ids'); // terminal tab is hidden in gs_usb mode
      gsUsbPump();
    } else if (_onAndroid && navigator.usb) {
      connMode = 'serial';
      const {dev, inEp, outEp} = await openWebUSBCDC();
      usbSerDev = dev; usbSerIn = inEp; usbSerOut = outEp;
      log('USB serial opened (Android WebUSB path)', 'ok');
      usbSerialPump();
    } else {
      connMode = 'serial';
      port = await navigator.serial.requestPort();
      await port.open({ baudRate: 115200, bufferSize: SERIAL_BUFFER_SIZE });
      log('Port opened successfully', 'ok');
      startReadLoop();
    }

    if (connMode !== 'gsusb') {
      // Query version - give the UART a moment to settle (SLCAN only)
      await new Promise(r => setTimeout(r, 150));
      await sendCommand('V');
      await new Promise(r => setTimeout(r, 100));
      await sendCommand('N');
      await new Promise(r => setTimeout(r, 100));
    }

    // Auto-open the bus if checked (shares busOpen() so the open sequence isn't duplicated)
    if (document.getElementById('autoOpen').checked) {
      await busOpen();
    }

    closeConnectPopover();
    document.getElementById('connectBtn').style.display = 'none';
    document.getElementById('demoBtn').style.display = 'none';
    document.getElementById('disconnectBtn').style.display = '';
    document.getElementById('listenOnly').disabled = true;
    document.getElementById('baudRate').disabled = true;
    document.getElementById('adapterType').disabled = true;
    document.getElementById('autoOpen').disabled = true;
    updateAdapterSettingsUi();
    if (document.getElementById('listenOnly').checked) {
      document.getElementById('vtab-isotp').disabled = true;
      document.getElementById('txPanel').style.opacity = '0.4';
      document.getElementById('txPanel').style.pointerEvents = 'none';
    }
    // gs_usb has no SLCAN text terminal
    const termAvail = connMode !== 'gsusb';
    document.getElementById('termInput').disabled = !termAvail;
    document.getElementById('termInput').style.opacity = termAvail ? '1' : '0.4';
    updateBusPauseBtn();
    setStatus(true);
    syncLinkState();
    startRenderLoop();
    reflowHeader();
  } catch (e) {
    if (e.name !== 'NotFoundError') {
      log(`Connection error: ${e.message}`, 'err');
      log('Connection failed - make sure the adapter is not already open in another program or browser tab, then review your settings (Adapter, Baudrate, Advanced).', 'warn');
      showToast('Connection failed - is the adapter already in use by another app or tab? Otherwise check your adapter settings.', 'err');
      flashSettingsHint();
    }
    resetTxQueues();
    // gs_usb that opened but failed later setup (bit-timing / busOpen): take it back out of START
    // and close it. Null ALL transport refs (usbSerIn/usbSerOut were left set before) so a retry
    // starts from clean state.
    try { if (connMode === 'gsusb' && usbSerDev) await gsSetMode(false, false); } catch(_) {}
    try {
      if (slcanSocket) {
        const ws = slcanSocket;
        slcanSocket = null;
        slcanSocketUrl = '';
        ws.close();
      }
    } catch(_) {}
    // A started read loop holds the port's reader lock, and close() rejects on a locked stream - the
    // port would stay open and the next Connect fail with "already open". Cancel the reader and let
    // the loop's finally release the lock first. `port` is nulled BEFORE that, so the finally does not
    // take this half-built session for a live one and run disconnectSerial over it.
    const p = port; port = null;
    await stopReadLoop();
    try { if (p) await p.close(); } catch(_) {}
    try { if (usbSerDev) await usbSerDev.close(); } catch(_) {}
    usbSerDev = null; usbSerIn = null; usbSerOut = null;
    slcanSocket = null; slcanSocketUrl = '';
    connMode = 'serial';
  }
}

// Transform the Demo button into a page-reload button (used after demo start, labelled "Stop demo"
// since reloading is what stopping it means, and after a hardware disconnect, labelled "Reload", so
// the stale Demo entry point isn't offered).
function makeReloadBtn(label) {
  const demoBtn = document.getElementById('demoBtn');
  demoBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 4v6h6"/><path d="M3.51 15a9 9 0 1 0 .49-3.49"/></svg> <span>${label}</span>`;
  demoBtn.title = 'Reload the page.';
  demoBtn.style.borderColor = 'var(--border2)';
  demoBtn.style.color = 'var(--text2)';
  demoBtn.onclick = () => location.reload();
}

// Briefly pulse one or more elements (amber ring) to draw the eye to them.
function flashEls(...ids) {
  ids.forEach(id => {
    const n = typeof id === 'string' ? document.getElementById(id) : id;
    if (n) { n.classList.add('settings-flash'); setTimeout(() => n.classList.remove('settings-flash'), 2400); }
  });
}

// After a failed connection attempt: re-open the Connect popover and pulse the
// adapter dropdown so the user reviews the settings that now live there.
function flashSettingsHint() {
  toggleConnectPopover(true);
  flashEls('adapterType');
}

// Carlito needs a live traffic source (#6). Returns true if a bus/demo is active;
// otherwise nudges the user toward Connect/Demo (flash + top-right toast) and returns false.
function requireBusForCarlito() {
  if (window.fuzzBusReady && window.fuzzBusReady()) return true;
  flashEls('connectBtn', 'demoBtn');
  showToast('Connect to a CAN bus or start Demo first - Carlito needs a live bus to drive.', 'warn');
  return false;
}
window.requireBusForCarlito = requireBusForCarlito;

async function disconnectSerial() {
  busIsOpen = false; // block new transmitters while the adapter closes
  obdStopPolling('disconnected', true); // before the first asynchronous adapter close
  stopAllTx();
  if (window.fuzzStop) window.fuzzStop();
  // A replacement connection need not wait for the old adapter.
  txMessages.forEach(m => { m.pending = null; });
  resetTxQueues();
  if (slcanSocket) {
    const ws = slcanSocket;
    slcanSocket = null;
    slcanSocketUrl = '';
    try { ws.close(); } catch(e) {}
  } else if (usbSerDev) {
    if (connMode === 'gsusb') { try { await gsSetMode(false, false); } catch(e) {} }
    const dev = usbSerDev;
    usbSerDev = null; usbSerIn = null; usbSerOut = null;
    try { await dev.close(); } catch(e) {}
  } else {
    // `port` first, so readLoop's finally does not start a second, overlapping disconnectSerial; then
    // wait for the loop to release the reader lock, which close() needs (see stopReadLoop).
    const p = port; port = null;
    await stopReadLoop();
    try { if (p) { await p.close(); } } catch(_) {}
    reader = null;
  }
  resetConnectionState();
  // An ISO-TP transaction cannot finish without the bus: end it, so no timer outlives the link and
  // its entry does not sit on "waiting…".
  { const el = isotpPendingEl; isotpCancelAll(); isotpPendingEl = null; if (el) isotpMarkError(el, 'disconnected'); }
  if (window.xcpStop) window.xcpStop();
  if (window.canopenStop) window.canopenStop();
  if (window.dronecanStop) window.dronecanStop();
  if (window.ramnStop) window.ramnStop(); // ← RAMN dashboard hook
  bytesReceived = 0;
  document.getElementById('statBytes').textContent = '0';
  setStatus(false);
  syncLinkState();
  stopRenderLoop();
  document.getElementById('connectBtn').style.display = '';
  document.getElementById('demoBtn').style.display = '';
  makeReloadBtn('Reload'); // after a disconnect, offer Reload rather than Demo
  document.getElementById('disconnectBtn').style.display = 'none';
  document.getElementById('notchBtn').disabled = true;
  document.getElementById('notchArrowBtn').disabled = true;
  document.getElementById('notchBtn').classList.remove('active-notch');
  document.getElementById('notchLabel').textContent = 'Notch';
  document.getElementById('listenOnly').disabled = false;
  if (pendingListenOnly !== null) {
    document.getElementById('listenOnly').checked = pendingListenOnly;
    pendingListenOnly = null;
  }
  document.getElementById('baudRate').disabled = false;
  document.getElementById('adapterType').disabled = false;
  document.getElementById('autoOpen').disabled = false;
  updateAdapterSettingsUi();
  document.getElementById('vtab-isotp').disabled = false;
  document.getElementById('txPanel').style.opacity = '';
  document.getElementById('txPanel').style.pointerEvents = '';
  document.getElementById('termInput').disabled = true;
  document.getElementById('termInput').style.opacity = '0.4';
  document.getElementById('deviceInfo').textContent = '';
  connMode = 'serial';
  updateBusPauseBtn();
  reflowHeader();
  log('Disconnected', 'warn');
}

// The "Connected" status pill was removed (#2) - live traffic already conveys state.
// Kept as a no-op so existing call sites don't need touching.
function setStatus(_connected) {}

// The one "link" state behind the welcome screen and the chrome (body.no-link, see the CSS):
// set while no adapter is connected, no Demo runs and nothing is captured. Keyed on the link,
// not the bus: with auto-open off an adapter connects with the bus closed, and Open Bus must
// show. A disconnect keeps captured frames (and the toolbar to filter / export them) on screen;
// Clear after it brings the welcome back. Called on connect, startDemo, disconnect and Clear.
function syncLinkState() {
  const linkUp = demoMode || !!port || !!usbSerDev || !!slcanSocket;
  const noLink = !linkUp && frames.size === 0;
  // The welcome lives in the ID List: going no-link from another tab (Clear on the Dump after a
  // disconnect) would otherwise leave that tab with its chrome hidden and no welcome.
  if (noLink && !document.body.classList.contains('no-link') && !idsViewActive) switchViewTab('ids');
  document.body.classList.toggle('no-link', noLink);
  if (linkUp) document.getElementById('logPanel').classList.remove('show-err');   // only for a failed connect
}

// readLoop (Web Serial RX), processBuffer, escRawLine, parseSLCAN, HEX_STR_RE/isHexStr,
// hexToBytes → can-link.js (shared transport).

// Re-entrancy guard: demo replay and Carlito telemetry inject frames back through
// window.ingestFrame, which re-runs the whole module hook chain. A hook that re-injects
// (directly or via a feedback loop) could recurse without bound - cap the depth and drop
// frames past it (throttled warn) rather than overflow the stack.
let ingestDepth = 0;
const INGEST_MAX_DEPTH = 8;
let ingestLoopWarnedAt = 0;
function ingestFrame(frame, opts) {
  if (ingestDepth >= INGEST_MAX_DEPTH) {
    const t = Date.now();
    if (t - ingestLoopWarnedAt > 2000) { ingestLoopWarnedAt = t; log('Ingest re-entrancy limit hit - dropping injected frame', 'err'); }
    return;
  }
  ingestDepth++;
  try { ingestFrameBody(frame, opts); }
  finally { ingestDepth--; }
}
function ingestFrameBody(frame, opts) {
  const key = frameKey(frame);
  const now = Date.now();
  const fwd = !!(opts && opts.fwd);   // forwarded onto the bus (Carlito gateway) → counts as RX+TX, shows once as "FW"

  // Always append to dump log (ring buffer - O(1), no GC pressure)
  const dumpSeq = dumpLog.pushed; // save before hooks can ingest another frame
  dumpLog.push({ ts: now, isTx: false, isFwd: fwd, id: frame.id, isExt: frame.isExt, isRtr: frame.isRtr, dlc: frame.dlc, data: frame.data.slice() });
  // Here, not with the module hooks below: one of them can answer synchronously (j1939ServeRequest →
  // canForward), and scripts must see the request before its answer, as the dump does.
  if (window.scriptLinkFrame) scriptLinkFrame(frame); // ← Script link hook

  if (frames.has(key)) {
    const existing = frames.get(key);
    const prevData = existing.data;
    const newByteChangedAt = frame.data.map((b, i) =>
      b !== prevData[i] ? now : (existing.byteChangedAt[i] || 0)
    );
    for (let i = prevData.length; i < frame.data.length; i++) newByteChangedAt[i] = now;
    // Only flash the row if at least one byte that changed is not noisy (amber)
    const noisySet = notchedBytes.get(key) || null;
    const anyNonNoisyChanged = frame.data.some((b, i) => {
      if (b === prevData[i]) return false;
      if (noisySet && noisySet.has(i)) return false;
      return true;
    });
    if (anyNonNoisyChanged) changedIds.add(key);
    existing.data = frame.data;
    existing.byteChangedAt = newByteChangedAt;
    existing.dlc = frame.dlc;
    existing.isRtr = frame.isRtr;
    existing.count++;
    existing.lastSeen = now;
    existing.hasRx = true;
    if (fwd) { existing.hasTx = true; existing.isFwd = true; }
    rateWindowPush(existing.timestamps);   // age-pruned (can-link.js), so the Rate column is not capped
  } else {
    framesMakeRoom();
    frames.set(key, {
      id: frame.id, isExt: frame.isExt, isRtr: frame.isRtr,
      dlc: frame.dlc, data: frame.data,
      byteChangedAt: frame.data.map(() => now),
      count: 1, firstSeen: now, lastSeen: now, timestamps: [performance.now()],   // rate window clock (can-link.js)
      hasRx: true, hasTx: fwd, isFwd: fwd
    });
    changedIds.add(key);
  }
  // Pass every received frame to the ISO-TP engine (no-op unless a request is pending)
  isotpIngestFrame(frame);
  if (window.j1939IngestFrame) j1939IngestFrame(frame); // ← J1939 hook
  if (window.chademoIngestFrame) chademoIngestFrame(frame, dumpSeq); // ← CHAdeMO hook
  if (window.xcpIngestFrame) xcpIngestFrame(frame, dumpSeq); // ← XCP hook
  if (window.canopenIngestFrame) canopenIngestFrame(frame, dumpSeq); // ← CANopen hook
  if (window.dronecanIngestFrame) dronecanIngestFrame(frame, dumpSeq); // ← DroneCAN hook
  if (window.graphIngestFrame) graphIngestFrame(frame); // ← Graph hook
  if (window.ramnIngestFrame) ramnIngestFrame(frame); // ← RAMN dashboard hook
  if (window.carlitoUplinkIngestFrame) carlitoUplinkIngestFrame(frame); // ← Carlito uplink decoders
}

function updateStats() {
  document.getElementById('statIds').textContent    = frames.size;
  const capEl = document.getElementById('statIdsCap');
  const capShow = framesCapped ? '' : 'none';
  if (capEl.style.display !== capShow) capEl.style.display = capShow;
  document.getElementById('statRate').textContent   = rateWindowCount(frameRateBuffer);
  document.getElementById('statErrors').textContent = parseErrors;
  const pct = Math.round(dumpLog.size / DUMP_MAX * 100);
  document.getElementById('statDumpBuf').textContent = pct + '%';
  document.getElementById('statDumpBuf').style.color = dumpLog.size >= DUMP_MAX ? 'var(--red)' : 'var(--amber)';
  const statsTitle = `${totalFrames.toLocaleString()} frames · ${bytesReceived.toLocaleString()} bytes received`;
  const statsEl = document.getElementById('headerStats');
  if (statsEl.title !== statsTitle) statsEl.title = statsTitle;
  // Errors only when there are any, Memory only when it is filling up. Showing one changes the
  // header's width, so re-measure it then (rarely: these flip, they don't flicker).
  const errBox = document.getElementById('statErrorsBox'), memBox = document.getElementById('statMemBox');
  const errShow = parseErrors > 0 ? '' : 'none', memShow = pct >= 75 ? '' : 'none';
  if (errBox.style.display !== errShow || memBox.style.display !== memShow) {
    errBox.style.display = errShow; memBox.style.display = memShow;
    reflowHeader();
  }
}

// Single RAF render loop - runs continuously, throttled to RENDER_INTERVAL
let rafId = null;
function startRenderLoop() {
  if (rafId) return;
  function loop(ts) {
    if (ts - lastRenderTime >= RENDER_INTERVAL) {
      lastRenderTime = ts;
      updateStats();
      if (!terminalMode && dumpViewActive) renderDump();
      // Behind another tab the ID List is not drawn at all (it costs ~45 µs a row; switchViewTab
      // draws it on the way back), and the flashes queued meanwhile would be stale by then.
      if (!terminalMode && idsViewActive) rerenderTable();
      else changedIds.clear();
    }
    rafId = requestAnimationFrame(loop);
  }
  rafId = requestAnimationFrame(loop);
}
function stopRenderLoop() {
  if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
}

// ── Responsive header: icons-only fallback (#4) ───────────────────────────────────

// Do the action buttons wrap onto more than one row? (Uses viewport-relative tops so
// it's correct even though the buttons have different positioned offsetParents. The
// deliberate full-width .header-sep break at ≤1200px is intentionally NOT counted.)
function _buttonsWrap() {
  const ids = ['connectBtn', 'demoBtn', 'ramnBtn', 'droneBtn', 'truckBtn', 'tractorBtn', 'boatBtn', 'carlitoBtn', 'busPauseBtn', 'clearMainBtn', 'disconnectBtn'];
  const tops = ids.map(id => document.getElementById(id))
                  .filter(b => b && b.offsetParent !== null)
                  .map(b => Math.round(b.getBoundingClientRect().top));
  if (tops.length < 2) return false;
  const t0 = tops[0];
  return tops.some(t => t > t0 + 2);
}

// Go icons-only only when the action buttons would otherwise wrap (measured against the
// stats as currently shown).
let _reflowing = false;
function reflowHeader() {
  if (_reflowing) return;
  _reflowing = true;
  const h = document.querySelector('header');
  h.classList.remove('header-compact');
  if (_buttonsWrap()) h.classList.add('header-compact');
  _reflowing = false;
}

(function initHeaderReflow() {
  let raf = 0;
  const schedule = () => { if (raf) return; raf = requestAnimationFrame(() => { raf = 0; reflowHeader(); }); };
  window.addEventListener('resize', schedule);
  schedule();
})();

function rerenderTable() {
  const flt = getFilter();
  const fmt = document.getElementById('byteFormat').value;

  // Pinned IDs stay visible in the ID List even when the filter would hide them.
  // (The Traffic Dump filter is separate and still applies to everything there.)
  let rows = Array.from(frames.values()).filter(f => applyFilter(f, flt) || pinnedKeys.has(frameKey(f)));
  const rateOf = new Map(rows.map(f => [f, rateWindowCount(f.timestamps)]));   // once per render: column + sort

  // Sort each group (pinned / unpinned) independently, then concat
  const cmp = (a, b) => {
    let va, vb;
    switch (sortKey) {
      case 'id': va = a.id; vb = b.id; break;
      case 'type': va = (a.isExt ? 1 : 0); vb = (b.isExt ? 1 : 0); break;
      case 'len': va = a.dlc; vb = b.dlc; break;
      case 'count': va = a.count; vb = b.count; break;
      case 'rate': va = rateOf.get(a); vb = rateOf.get(b); break;
      case 'age': va = a.lastSeen; vb = b.lastSeen; break;
      default: va = a.id; vb = b.id;
    }
    return sortAsc ? (va > vb ? 1 : va < vb ? -1 : 0) : (va < vb ? 1 : va > vb ? -1 : 0);
  };
  const pinned   = rows.filter(f => pinnedKeys.has(frameKey(f))).sort(cmp);
  const unpinned = rows.filter(f => !pinnedKeys.has(frameKey(f))).sort(cmp);
  rows = [...pinned, ...unpinned];

  // HEX+ASCII: pad every hex block to a constant slot count so the ASCII column
  // starts at the same x for every row (#11). 8 bytes min; widen for CAN-FD frames.
  const hexSlots = Math.max(8, rows.reduce((m, f) => Math.max(m, f.isRtr ? 0 : f.data.length), 0));

  const tbody = document.getElementById('frameBody');
  const now2 = Date.now();

  if (frames.size === 0) {
    document.getElementById('idsNoFrames').style.display = '';
    document.getElementById('frameTable').style.display = 'none';
    setFilterEmptyState('ids', false, flt);
    return;
  }
  // Frames exist but the filter hides them all → show the "filtered out" notice.
  const filterEmpty = rows.length === 0;
  setFilterEmptyState('ids', filterEmpty, flt);
  document.getElementById('idsNoFrames').style.display = 'none';
  document.getElementById('frameTable').style.display = filterEmpty ? 'none' : 'table';

  // Build key→row index map
  const existingRows = {};
  Array.from(tbody.rows).forEach(row => { existingRows[row.dataset.key] = row; });

  // Remove rows no longer visible
  const visibleKeys = new Set(rows.map(f => frameKey(f)));
  Array.from(tbody.rows).forEach(row => {
    if (!visibleKeys.has(row.dataset.key)) tbody.removeChild(row);
  });

  const flashRows = [];   // rows whose "changed" flash restarts this tick (one reflow for all, below)
  rows.forEach((f, i) => {
    const key = frameKey(f);
    const idHex = f.isExt
      ? f.id.toString(16).toUpperCase().padStart(8, '0')
      : f.id.toString(16).toUpperCase().padStart(3, '0');
    const typeLabel = f.isRtr ? 'RTR' : f.isExt ? 'EXT' : 'STD';
    const typeClass = f.isRtr ? 'rtr' : f.isExt ? 'ext' : 'std';
    const rxBadge  = f.isFwd ? ' <span class="td-type fw">FW</span>' : f.hasRx ? ' <span class="td-type rx">RX</span>' : '';
    const txBadge  = f.isFwd ? '' : f.hasTx ? ' <span class="td-type tx">TX</span>' : '';
    const byteChangedAt = f.byteChangedAt || [];
    const noisySet  = f.hasRx ? (notchedBytes.get(key) || null) : null;
    const stableMap = f.hasRx ? (stableBytes.get(key)  || null) : null;
    const byteClass = (i) => {
      if (!f.hasRx) return ' tx-byte'; // TX-only frames: subtle blue tint
      if (noisySet && noisySet.has(i)) return ' noisy';
      // Stable only if current value still matches the snapshotted value
      if (stableMap && stableMap.has(i) && f.data[i] === stableMap.get(i)) return ' stable';
      if ((now2 - (byteChangedAt[i] || 0)) < hotMs) return ' hot';
      return '';
    };
    const dataHtml = f.isRtr
      ? '<span style="color:var(--text3)">-</span>'
      : fmt === 'hexascii'
        ? f.data.map((b, i) => `<span class="byte${byteClass(i)}">${b.toString(16).toUpperCase().padStart(2,'0')}</span>`).join('') +
          '<span class="byte byte-pad">00</span>'.repeat(Math.max(0, hexSlots - f.data.length)) +
          (f.data.length ? `<span class="byte ascii-str" style="margin-left:6px;color:var(--text2);letter-spacing:0.02em">${f.data.map((b, i) => (b >= 32 && b < 127) ? `<span style="${byteClass(i) === ' noisy' ? 'color:var(--amber)' : byteClass(i) === ' hot' ? 'color:var(--green)' : byteClass(i) === ' stable' ? 'color:var(--text3);opacity:0.55' : ''}">${escHtml(String.fromCharCode(b))}</span>` : `<span style="color:var(--text3)">.</span>`).join('')}</span>` : '')
        : f.data.map((b, i) => `<span class="byte${byteClass(i)}">${escHtml(formatByte(b, fmt))}</span>`).join('');
    const rate = rateOf.get(f);
    const ageMs = now2 - f.lastSeen;
    const ageStr = ageMs < 1000 ? `${ageMs}ms` : `${(ageMs/1000).toFixed(1)}s`;
    const fresh = ageMs < 500;

    let row = existingRows[key];
    if (!row) {
      // Create the row and ALL cells once - never use row.innerHTML again for this row.
      row = tbody.insertRow();
      row.dataset.key = key;
      row.style.cursor = 'pointer';
      row.title = 'Click to inspect';
      if (lastInspectedFrame && frameKey(lastInspectedFrame) === key) row.classList.add('peek-sel');   // a rebuilt row keeps the mark
      // cell[0]: pin button
      const c0 = row.insertCell(0);
      c0.style.cssText = 'width:28px;padding:2px 4px;text-align:center';
      // cell[1]: ID
      row.insertCell(1).className = 'td-id';
      // cell[2]: type badges
      row.insertCell(2);
      // cell[3]: DLC
      row.insertCell(3).className = 'td-len';
      // cell[4]: data bytes (always updated)
      row.insertCell(4).className = 'td-data';
      // cell[5]: count
      row.insertCell(5).className = 'td-count';
      // cell[6]: rate
      row.insertCell(6).className = 'td-rate';
      // cell[7]: age
      row.insertCell(7).className = 'td-age';
      // cell[8]: notes
      row.insertCell(8).style.cssText = 'min-width:100px;padding:4px 8px;color:var(--text2);font-family:var(--sans);font-size:var(--fs-s);font-style:italic;max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
    }

    // ── Row-level state (always applied) ──────────────────────────────────────
    if (changedIds.has(key)) flashRows.push(row);
    const isNewId  = notchSnapshot !== null && !notchSnapshot.has(key);
    const isPinned = pinnedKeys.has(key);
    const colorStr = frameColors.get(key) || '';
    row.classList.toggle('new-id', isNewId);
    row.classList.toggle('pinned-row', isPinned);
    row.style.borderLeft = `3px solid ${colorStr || 'transparent'}`;

    // ── cell[0]: pin button - only rebuild when pin state changes ─────────────
    if (row.dataset.pinned !== (isPinned ? '1' : '0')) {
      row.dataset.pinned = isPinned ? '1' : '0';
      const pinSvg = `<svg viewBox="0 0 24 24" fill="${isPinned ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" style="width:12px;height:12px"><line x1="12" y1="17" x2="12" y2="22"/><path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z"/></svg>`;
      row.cells[0].innerHTML = `<button class="pin-btn${isPinned ? ' pinned' : ''}" data-pin title="${isPinned ? 'Unpin' : 'Pin to top'}">${pinSvg}</button>`;
    }

    // ── cells[1-3, 8]: rarely-changing static content ─────────────────────────
    const noteStr = frameNotes.get(key) || '';
    const fp = f.dlc + '|' + typeClass + '|' + (f.hasRx?'R':'') + (f.hasTx?'T':'') + (f.isFwd?'F':'') +
               '|' + (isNewId ? 'N' : '') + '|' + noteStr + '|' + colorStr;
    if (row.dataset.fp !== fp) {
      row.dataset.fp = fp;
      row.cells[1].style.color = colorStr || 'var(--amber)';
      row.cells[1].textContent = '0x' + idHex;
      row.cells[2].innerHTML   = `<span class="td-type ${typeClass}">${typeLabel}</span>${rxBadge}${txBadge}`;
      row.cells[3].textContent = f.dlc;
      row.cells[8].textContent = noteStr;
      row.cells[8].title       = noteStr;
    }

    // ── cell[4]: data bytes - byte colors are time-dependent, but write only on change so a
    // selection in the data column survives the tick ──
    setHtmlIfChanged(row.cells[4], dataHtml);

    // ── cells[5-7]: live counters - always update ─────────────────────────────
    row.cells[5].textContent = f.count.toLocaleString();
    row.cells[6].textContent = rate + '/s';
    row.cells[7].className   = 'td-age' + (fresh ? ' fresh' : '');
    row.cells[7].textContent = ageStr;

    // Re-position row
    if (tbody.children[i] !== row) {
      tbody.insertBefore(row, tbody.children[i] || null);
    }
  });

  // Restart the CSS "changed" flash: remove, ONE forced reflow for every row, re-add.
  if (flashRows.length) {
    for (const row of flashRows) row.classList.remove('changed');
    void tbody.offsetWidth;
    for (const row of flashRows) row.classList.add('changed');
  }
  changedIds.clear();
}

function formatByte(b, fmt) {
  switch (fmt) {
    case 'hex': return b.toString(16).toUpperCase().padStart(2, '0');
    case 'bin': return b.toString(2).padStart(8, '0');
    case 'ascii': return (b >= 32 && b < 127) ? String.fromCharCode(b) : '.';
    default: return b.toString(16).toUpperCase().padStart(2, '0');
  }
}

// Keyboard activation for the click-sortable <th> headers (they're <th>, not <button>, so Enter/
// Space don't fire onclick on their own). Keeps the ID-list headers operable without a mouse.
function thSortKey(e, key) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSort(key); } }

function setSort(key) {
  if (sortKey === key) {
    sortAsc = !sortAsc;
  } else {
    sortKey = key;
    sortAsc = true;
  }
  document.querySelectorAll('thead th').forEach(th => {
    th.classList.remove('sort-asc', 'sort-desc');
  });
  const th = document.getElementById(`th-${key}`);
  if (th) th.classList.add(sortAsc ? 'sort-asc' : 'sort-desc');
  rerenderTable();
}

// ── View tabs (ID List / Traffic Dump) ───────────────────────────────────────
// `proto` names the J1939 panel's mode: J1939, NMEA 2000 and ISOBUS are three tabs on one panel.
function switchViewTab(name, proto) {
  const wasTerminal = terminalMode;
  const goingTerminal = name === 'term';

  if (goingTerminal && !wasTerminal) {
    frameBuffer  = '';
    termBuffer   = '';
    terminalMode = true;
    updateBusPauseBtn(); // disable pause btn while in terminal
  } else if (!goingTerminal && wasTerminal) {
    frameBuffer  = '';
    termBuffer   = '';
    terminalMode = false;
    updateBusPauseBtn(); // re-enable pause btn
  }

  dumpViewActive = name === 'dump';
  idsViewActive = name === 'ids';

  document.getElementById('vtab-ids').classList.toggle('active', name === 'ids');
  document.getElementById('vtab-dump').classList.toggle('active', name === 'dump');
  document.getElementById('vtab-term').classList.toggle('active', name === 'term');
  document.getElementById('vtab-isotp').classList.toggle('active', name === 'isotp');
  // The mode as it stands; a mode the click changes re-marks its tab in j1939SetProto.
  const j1939Mode = window.j1939GetProto ? window.j1939GetProto() : 'j1939';
  for (const m of ['j1939', 'nmea2000', 'iso11783'])
    document.getElementById('vtab-' + m).classList.toggle('active', name === 'j1939' && m === j1939Mode);
  document.getElementById('vtab-chademo').classList.toggle('active', name === 'chademo');
  document.getElementById('vtab-xcp').classList.toggle('active', name === 'xcp');
  document.getElementById('vtab-canopen').classList.toggle('active', name === 'canopen');
  document.getElementById('vtab-dronecan').classList.toggle('active', name === 'dronecan');
  document.getElementById('vtab-graph').classList.toggle('active', name === 'graph');
  document.getElementById('vtab-fuzz').classList.toggle('active', name === 'fuzz');
  // Mirror the active state to aria-selected for screen readers, and keep a roving tabindex so only
  // the selected tab is in the Tab order (arrow keys move between tabs - see onViewTabKey).
  document.querySelectorAll('.view-tabs .view-tab').forEach(t => {
    const on = t.classList.contains('active');
    t.setAttribute('aria-selected', on ? 'true' : 'false');
    t.tabIndex = on ? 0 : -1;
  });

  const isIdsOrDump = name === 'ids' || name === 'dump';
  document.getElementById('sharedToolbar').style.display          = isIdsOrDump       ? 'flex'  : 'none';
  document.getElementById('peekRow').style.display                = isIdsOrDump       ? 'flex'  : 'none';   // the lists + the inspector peek
  document.getElementById('dumpOnlyControls').style.display        = name === 'dump'  ? 'flex'  : 'none';
  document.getElementById('filterOnlyHighlightedLabel').style.display = name === 'dump' ? 'none' : '';
  document.getElementById('tableWrap').style.display       = name === 'ids'   ? ''      : 'none';
  document.getElementById('dumpHeader').style.display      = name === 'dump'  ? 'block' : 'none';
  document.getElementById('dumpWrap').style.display     = name === 'dump'    ? '' : 'none';
  document.getElementById('termWrap').style.display     = name === 'term'    ? 'flex' : 'none';
  document.getElementById('isotpWrap').style.display    = name === 'isotp'   ? 'flex' : 'none';
  document.getElementById('j1939Wrap').style.display    = name === 'j1939'   ? 'flex' : 'none';
  document.getElementById('chademoWrap').style.display  = name === 'chademo' ? 'flex' : 'none';
  document.getElementById('xcpWrap').style.display      = name === 'xcp'     ? 'flex' : 'none';
  document.getElementById('canopenWrap').style.display  = name === 'canopen' ? 'flex' : 'none';
  document.getElementById('dronecanWrap').style.display = name === 'dronecan' ? 'flex' : 'none';
  document.getElementById('graphWrap').style.display    = name === 'graph'   ? 'flex' : 'none';
  document.getElementById('fuzzWrap').style.display     = name === 'fuzz'    ? 'flex' : 'none';

  // In demo mode, opening a tab with its own base traffic offers to switch to it (the traffic
  // already follows the Carlito vehicle, demoOnTelemetry). The J1939 / NMEA 2000 / ISOBUS tabs
  // select their mode through j1939ProtoClick, which makes that same offer in demo.
  if (name === 'j1939' && window.j1939ProtoClick) window.j1939ProtoClick(proto || window.j1939GetProto());
  if (name === 'chademo' && window.demoMaybeSwitch) window.demoMaybeSwitch('chademo', 'CHAdeMO');
  if (name === 'canopen' && window.demoMaybeSwitch) window.demoMaybeSwitch('canopen', 'CANopen');
  if (name === 'dronecan' && window.demoMaybeSwitch) window.demoMaybeSwitch('dronecan', 'DroneCAN');

  if (name === 'dump')  renderDump();
  if (name === 'graph' && window.graphOnShow) window.graphOnShow();
  if (name === 'fuzz'  && window.fuzzOnShow)  window.fuzzOnShow();
  if (name === 'xcp'   && window.xcpOnShow)   window.xcpOnShow();
  if (name === 'canopen' && window.canopenOnShow) window.canopenOnShow();
  if (name === 'dronecan' && window.dronecanOnShow) window.dronecanOnShow();
  // Showing this tab IS selecting a protocol, because it holds exactly one; the J1939 panel holds
  // three and asks only when a tab CHANGES its mode (j1939ProtoClick). One table, in vehicle-panel.js.
  if (name === 'dronecan' && window.vehiclePanelRequestForProto) window.vehiclePanelRequestForProto('dronecan');
  if (name === 'ids')   rerenderTable();   // the render loop skips it while hidden, and is stopped after a disconnect
  if (name === 'term')  { document.getElementById('termInput').focus(); updateTermTrafficWarn(); }
  if (name === 'isotp') { document.getElementById('isotpInput').focus(); obdOnShow(); }
  updateNotchBtn();
}

// Roving-focus keyboard nav for the tablist (WAI-ARIA tabs pattern): Arrow keys move focus between
// enabled tabs and activate them; Home/End jump to the first/last. Skips disabled tabs (e.g. the
// Serial Terminal tab before connect).
function onViewTabKey(e) {
  const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
  if (!keys.includes(e.key)) return;
  const tabs = [...document.querySelectorAll('.view-tabs .view-tab')].filter(t => !t.disabled && t.style.display !== 'none');
  if (!tabs.length) return;
  const cur = tabs.indexOf(document.activeElement);
  let next;
  if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = tabs.length - 1;
  else { const from = cur < 0 ? 0 : cur; next = (from + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length; }
  e.preventDefault();
  tabs[next].focus();
  tabs[next].click();   // activate (switchViewTab updates aria-selected + roving tabindex)
}

// Shared "a filter control changed" handler - invalidates the dump filter cache and re-renders both
// tables. Extracted from ~7 identical multi-statement inline onchange/oninput handlers in index.html.
function onFilterChange() {
  dumpFilterDirty = true; dumpLastPushed = -1;
  rerenderTable();
  renderDump();
}

// Byte-format select changed: also drops the per-row cache (dumpLastFirst) and re-syncs the data
// filter placeholder, then re-renders (dump only when its view is active).
function onByteFormatChange() {
  dumpFilterDirty = true; dumpLastPushed = -1; dumpLastFirst = -1;
  dumpRowElsDirty = true; // kept dump rows hold bytes formatted the old way
  syncDataPlaceholder();
  rerenderTable();
  if (dumpViewActive) renderDump();
}

// Highlight-duration slider: log-mapped slider position → hotMs (snapped), updating only the label.
function onHotDurationInput(sliderVal) {
  hotMs = snapMs(Math.round(Math.pow(10, sliderVal / 100 * 3 + 2)));
  document.getElementById('hotDurVal').textContent =
    hotMs >= 10000 ? (hotMs / 1000).toFixed(0) + 's' : hotMs >= 1000 ? (hotMs / 1000).toFixed(1) + 's' : hotMs + 'ms';
}

function formatDumpData(entry, fk) {
  const fmt = document.getElementById('byteFormat').value;
  if (entry.isRtr) return '<span style="color:var(--text3)">RTR</span>';
  if (!entry.data.length) return '';
  const noisy  = fk ? (notchedBytes.get(fk) || null) : null;
  const stable = fk ? (stableBytes.get(fk)  || null) : null;
  // Mirror ID List logic: stable only when byte value still matches the snapshot value
  const cls = (b, i) => {
    if (entry.isTx)                                 return 'byte tx-byte';
    if (noisy?.has(i))                              return 'byte noisy';
    if (stable?.has(i) && b === stable.get(i))      return 'byte stable';
    return 'byte';
  };
  if (fmt === 'hexascii') {
    const hex = entry.data.map((b, i) => `<span class="${cls(b,i)}">${b.toString(16).toUpperCase().padStart(2,'0')}</span>`).join('');
    // Pad the hex block to a constant slot count so the ASCII column aligns across rows (#11).
    // Dump rows are cached individually (no global re-render), so a fixed count - 8 = classic
    // CAN max DLC - keeps alignment stable while scrolling.
    const pad = '<span class="byte byte-pad">00</span>'.repeat(Math.max(0, 8 - entry.data.length));
    const asc = entry.data.map(b => (b >= 32 && b < 127) ? escHtml(String.fromCharCode(b)) : '<span style="color:var(--text3)">.</span>').join('');
    return hex + pad + `<span class="byte ascii-str" style="margin-left:6px;color:var(--text2)">${asc}</span>`;
  }
  return entry.data.map((b, i) => `<span class="${cls(b,i)}">${escHtml(formatByte(b, fmt))}</span>`).join('');
}

// Both views start at the oldest retained frame, even if filtered out or the wall clock changed.
function dumpTimeOrigin() { return dumpLog.size ? dumpLog.get(0).ts : 0; }
let dumpAutoScroll = true; // follows new frames unless user scrolls up
let dumpScrollLocked = false; // user explicitly paused auto-scroll
let dumpLastFirst = -1, dumpLastLast = -1, dumpLastPushed = -1; // dirty-check
let dumpFilterDirty = true;  // set when the filter (or the notch state it reads) changes: full re-filter
let dumpFilterCache = null;  // cached filtered array, in seq order; null = no active filter
let dumpFilterSig   = '';    // the filter the cache was built for (JSON of getFilter())
let dumpFilterNext  = 0;     // seq of the first dumpLog entry the cache has not looked at yet

function onDumpScroll() {
  const wrap = document.getElementById('dumpWrap');
  const spacerH = parseInt(document.getElementById('dumpSpacer').style.height) || 0;
  const distFromBottom = spacerH - wrap.scrollTop - wrap.clientHeight;
  if (!dumpScrollLocked) dumpAutoScroll = distFromBottom < DUMP_ROW_H * 2;
  dumpLastFirst = -1; // force redraw on scroll
  renderDump();
}

function toggleDumpScroll() {
  dumpScrollLocked = !dumpScrollLocked;
  const btn = document.getElementById('dumpScrollBtn');
  if (dumpScrollLocked) {
    dumpAutoScroll = false;
    btn.textContent = '▶ Resume scroll';
    btn.classList.add('active-notch');
  } else {
    dumpAutoScroll = true;
    btn.textContent = '⏸ Pause scroll';
    btn.classList.remove('active-notch');
    const wrap = document.getElementById('dumpWrap');
    wrap.scrollTop = wrap.scrollHeight;
    renderDump();
  }
}

function renderDump() {
  if (!dumpViewActive) return;
  const wrap   = document.getElementById('dumpWrap');
  const spacer = document.getElementById('dumpSpacer');
  const table  = document.getElementById('dumpTable');
  const tbody  = document.getElementById('dumpBody');
  const flt = getFilter();
  const hasFilter = hasActiveFilter(flt);

  // The filtered view is kept incrementally: only entries pushed since the last render are tested,
  // and entries the ring has overwritten are dropped off the front. The whole ring is re-filtered only
  // when the filter itself changes (its signature, or dumpFilterDirty for the notch state it reads).
  if (!hasFilter) {
    dumpFilterCache = null;
    dumpFilterDirty = false;
  } else {
    const sig = JSON.stringify(flt);
    const firstSeq = dumpLog.pushed - dumpLog.size;
    if (dumpFilterDirty || !dumpFilterCache || sig !== dumpFilterSig) {
      dumpFilterCache = dumpLog.filter(e => applyFilter(e, flt));
      dumpFilterSig = sig;
      dumpFilterDirty = false;
    } else if (dumpFilterNext < dumpLog.pushed) {
      let drop = 0;
      while (drop < dumpFilterCache.length && dumpFilterCache[drop].seq < firstSeq) drop++;
      if (drop) dumpFilterCache.splice(0, drop);
      for (let q = Math.max(dumpFilterNext, firstSeq); q < dumpLog.pushed; q++) {
        const e = dumpLog.get(q - firstSeq);
        if (applyFilter(e, flt)) dumpFilterCache.push(e);
      }
    }
    dumpFilterNext = dumpLog.pushed;
    // No row eviction needed: rows are keyed by entry (see below), so a ring wrap only moves them.
  }
  const filtered = dumpFilterCache; // null = use ring buffer directly

  const total = filtered ? filtered.length : dumpLog.size;
  const getEntry = filtered ? (i => filtered[i]) : (i => dumpLog.get(i));

  // Frames logged but the filter hides them all → show the "filtered out" notice.
  // Run before the skip-redraw early return so it updates even when the window is unchanged.
  setFilterEmptyState('dump', dumpLog.size > 0 && total === 0, flt);
  const noFrames = document.getElementById('dumpNoFrames');
  const noFramesShow = dumpLog.size ? 'none' : '';
  if (noFrames.style.display !== noFramesShow) noFrames.style.display = noFramesShow;

  const totalH = total * DUMP_ROW_H;
  spacer.style.height = (totalH + 28) + 'px'; // +28 for thead

  // Auto-scroll: set scrollTop after updating spacer height
  if (dumpAutoScroll && !dumpScrollLocked && total > 0) {
    wrap.scrollTop = totalH + 28;
  }

  const scrollTop = wrap.scrollTop;
  const firstRow  = Math.max(0, Math.floor(scrollTop / DUMP_ROW_H) - 5);
  const lastRow   = Math.min(total - 1, firstRow + DUMP_VISIBLE + 10);

  // A full lap between paints leaves head and size unchanged. Check the push count instead.
  if (firstRow === dumpLastFirst && lastRow === dumpLastLast && dumpLog.pushed === dumpLastPushed) return;
  dumpLastFirst = firstRow;
  dumpLastLast  = lastRow;
  dumpLastPushed = dumpLog.pushed;

  const dumpStartTs = dumpTimeOrigin();

  // Clear stale row cache when filter was just recomputed or externally invalidated
  if (dumpRowElsDirty) {
    dumpRowEls.forEach(tr => tbody.contains(tr) && tbody.removeChild(tr));
    dumpRowEls.clear();
    dumpRowElsDirty = false;
  }

  // Rows are keyed by ENTRY, not by index: once the ring wraps, every entry's index drops by one per
  // new frame, and index keys recreated every visible row on every render (restarting the hover
  // fade, splitting clicks). Keyed by entry, a row only moves. Only the viewport creates rows; the
  // buffer around it keeps (and repositions) rows already built; everything else is evicted.
  const relStr = e => ((e.ts - dumpStartTs) / 1000).toFixed(3) + 's';
  const evictBuffer = DUMP_VISIBLE * 2;
  const keepLo = Math.max(0, firstRow - evictBuffer), keepHi = Math.min(total - 1, lastRow + evictBuffer);
  const keep = new Set();
  for (let i = keepLo; i <= keepHi; i++) {
    const e = getEntry(i);
    let tr = dumpRowEls.get(e);
    if (!tr) {
      if (i < firstRow || i > lastRow) continue;
      tr = dumpBuildRow(e);
      tbody.appendChild(tr);
      dumpRowEls.set(e, tr);
    }
    keep.add(e);
    if (tr._i !== i) { tr._i = i; tr.style.transform = `translateY(${i * DUMP_ROW_H}px)`; }
    // The time base moves when the ring wraps (see dumpStartTs above), so a kept row's time follows it.
    if (tr._base !== dumpStartTs) { tr._base = dumpStartTs; tr.cells[0].textContent = relStr(e); }
  }
  dumpRowEls.forEach((tr, e) => { if (!keep.has(e)) { tr.remove(); dumpRowEls.delete(e); } });

  table.style.top = '0';
}

// One Traffic Dump row (position and relative time are set by renderDump, which owns both).
function dumpBuildRow(e) {
  const idHex  = '0x' + e.id.toString(16).toUpperCase().padStart(e.isExt ? 8 : 3, '0');
  const typeLabel = e.isRtr ? 'RTR' : e.isExt ? 'EXT' : 'STD';
  const typeClass = e.isRtr ? 'rtr' : e.isExt ? 'ext' : 'std';
  const dirBadge  = e.isFwd
    ? ' <span class="td-type fw">FW</span>'
    : e.isTx
      ? ' <span class="td-type tx">TX</span>'
      : ' <span class="td-type rx">RX</span>';
  const tr = document.createElement('tr');
  const fk = frameKey(e);
  const dumpColor = frameColors.get(fk) || '';
  const isNewDump = notchSnapshot !== null && !notchSnapshot.has(fk);
  // The colour stripe is an inset shadow, not a border: a border would narrow the row's columns by
  // 3px against the header's (see the #dumpTable tr rule in sloppycan.css).
  tr.style.cssText = `position:absolute;width:100%;cursor:pointer;box-shadow:inset 3px 0 0 ${dumpColor || 'transparent'}`;
  if (isNewDump) tr.classList.add('new-id');
  tr.title = 'Click to inspect';
  tr.dataset.frameKey = fk;
  tr.innerHTML = `
    <td style="color:var(--text3)"></td>
    <td style="color:${dumpColor || 'var(--amber)'};font-weight:500;font-family:var(--mono)">${idHex}</td>
    <td><span class="td-type ${typeClass}">${typeLabel}</span>${dirBadge}</td>
    <td style="color:var(--text2);text-align:center">${e.dlc}</td>
    <td class="td-data">${formatDumpData(e, fk)}</td>
    <td style="color:var(--text2);font-family:var(--sans);font-size:var(--fs-s);font-style:italic">${escHtml(frameNotes.get(frameKey(e)) || '')}</td>
  `;
  tr.addEventListener('click', () => inspectFrame(e));
  return tr;
}

// ── Frame Inspector ───────────────────────────────────────────────────────────
// CAN bit helpers (module scope so they aren't re-created on every inspectFrame call).
// integer → bit array MSB first, padded to `len` bits
const toBits = (val, len) => Array.from({length: len}, (_, i) => (val >> (len-1-i)) & 1);
// CAN CRC-15 per ISO 11898 (poly = 0x4599)
const CAN_CRC15_POLY = 0x4599;
function computeCrc15(bitArray) {
  let crc = 0;
  for (const b of bitArray) {
    const feedback = ((crc >> 14) ^ b) & 1;
    crc = (crc << 1) & 0x7FFF;
    if (feedback) crc ^= CAN_CRC15_POLY;
  }
  return crc;
}

// Build the ordered bit-field model of a CAN frame (SOF → IFS), computing the CRC-15 over the
// SOF..data bits. Pure - depends only on the frame contents. Returns { fields, crcVal }.
//   Standard: SOF | ID(11) | RTR | IDE(0) | r0 | DLC(4) | DATA | CRC(15) | CRCDELIM | ACK | ACKDELIM | EOF(7) | IFS(3)
//   Extended: SOF | BASEID(11) | SRR | IDE(1) | EXTID(18) | RTR | r1 | r0 | DLC(4) | DATA | CRC(15) | …
function buildCanFields(id, isExt, isRtr, data, dlc) {
  let fields;
  if (!isExt) {
    fields = [
      { label: 'SOF',        cls: 'sof',  bits: [0] },
      { label: 'ID (11-bit)',cls: 'id',   bits: toBits(id, 11) },
      { label: 'RTR',        cls: 'ctrl', bits: [isRtr ? 1 : 0] },
      { label: 'IDE',        cls: 'ctrl', bits: [0] },
      { label: 'r0',         cls: 'ctrl', bits: [0] },
      { label: 'DLC',        cls: 'ctrl', bits: toBits(dlc, 4) },
    ];
  } else {
    const baseId = (id >> 18) & 0x7FF;
    const extId  = id & 0x3FFFF;
    fields = [
      { label: 'SOF',          cls: 'sof',  bits: [0] },
      { label: 'Base ID (11)', cls: 'id',   bits: toBits(baseId, 11) },
      { label: 'SRR',          cls: 'ctrl', bits: [1] },
      { label: 'IDE',          cls: 'ctrl', bits: [1] },
      { label: 'Ext ID (18)',  cls: 'id',   bits: toBits(extId, 18) },
      { label: 'RTR',          cls: 'ctrl', bits: [isRtr ? 1 : 0] },
      { label: 'r1',           cls: 'ctrl', bits: [0] },
      { label: 'r0',           cls: 'ctrl', bits: [0] },
      { label: 'DLC',          cls: 'ctrl', bits: toBits(dlc, 4) },
    ];
  }
  data.forEach((byte, idx) => fields.push({ label: `D${idx}`, cls: 'data', bits: toBits(byte, 8) }));

  // CRC-15 over SOF through end of data
  const crcVal = computeCrc15(fields.flatMap(fld => fld.bits));
  fields.push({ label: 'CRC (15)',  cls: 'crc', bits: toBits(crcVal, 15) });
  fields.push({ label: 'CRC Delim', cls: 'crc', bits: [1] });
  fields.push({ label: 'ACK',       cls: 'eof', bits: [0] });  // dominant = 0 (acknowledged)
  fields.push({ label: 'ACK Delim', cls: 'eof', bits: [1] });
  fields.push({ label: 'EOF',       cls: 'eof', bits: Array(7).fill(1) });
  fields.push({ label: 'IFS',       cls: 'eof', bits: Array(3).fill(1) });
  return { fields, crcVal };
}

// Map a field label to its frame section (for colour-coding the stuffed bitstream).
function inspectSectionOf(label) {
  if (label === 'SOF') return 'sof';
  if (['ID (11-bit)', 'Base ID (11)', 'Ext ID (18)'].includes(label)) return 'id';
  if (['RTR','IDE','SRR','r0','r1'].includes(label)) return 'flags';
  if (label === 'DLC') return 'dlc';
  if (/^D\d+$/.test(label)) return 'data';
  if (label === 'CRC (15)' || label === 'CRC Delim') return 'crc';
  if (label === 'ACK' || label === 'ACK Delim') return 'ack';
  if (label === 'EOF') return 'eof';
  if (label === 'IFS') return 'ifs';
  return 'other';
}

// CAN bit-stuffing simulation: from SOF through CRC, insert the opposite bit after any run of 5
// equal bits; post-CRC fields (CRC Delim, ACK, ACK Delim, EOF, IFS) are appended unstuffed. Each
// emitted bit is tagged { bit, stuffed, sec } for rendering. Returns { stuffed, stuffCount }.
const INSPECT_POST_STUFF_LABELS = ['CRC Delim','ACK','ACK Delim','EOF','IFS'];
function simulateBitStuffing(fields) {
  const stuffableFields = fields.filter(fld => !INSPECT_POST_STUFF_LABELS.includes(fld.label));
  // Raw stuffable bit array tagged with section
  const rawWithSec = stuffableFields.flatMap(fld =>
    fld.bits.map(b => ({ bit: b, sec: inspectSectionOf(fld.label) }))
  );
  // Apply stuffing - track lastEmittedBit to correctly handle runs after a stuff bit
  const stuffed = [];
  let runLen = 1, lastEmittedBit = -1;
  for (let i = 0; i < rawWithSec.length; i++) {
    const { bit: b, sec } = rawWithSec[i];
    stuffed.push({ bit: b, stuffed: false, sec });
    if (i === 0) { lastEmittedBit = b; continue; }
    if (b === lastEmittedBit) {
      runLen++;
      if (runLen === 5) {
        const sb = b ^ 1;
        stuffed.push({ bit: sb, stuffed: true, sec }); // inherit current section
        lastEmittedBit = sb;
        runLen = 1;
      } else {
        lastEmittedBit = b;
      }
    } else {
      runLen = 1;
      lastEmittedBit = b;
    }
  }
  // Append post-stuffing bits (CRC Delim, ACK, ACK Delim, EOF, IFS)
  fields.filter(fld => INSPECT_POST_STUFF_LABELS.includes(fld.label)).forEach(fld => {
    const sec = inspectSectionOf(fld.label);
    fld.bits.forEach(b => stuffed.push({ bit: b, stuffed: false, sec }));
  });
  return { stuffed, stuffCount: stuffed.filter(s => s.stuffed).length };
}

// The inspector is a "peek" panel beside the ID List / Traffic Dump (#peekRow): a row click opens
// it and it stays open across the two; × / Esc / Clear close it. A snapshot of the clicked frame,
// not live (re-rendering would drop the note field's focus).
function inspectFrame(f) {
  lastInspectedFrame = f;
  document.getElementById('inspectWrap').hidden = false;
  inspectMarkRow(frameKey(f));

  const isExt = f.isExt;
  const isRtr = f.isRtr;
  const id    = f.id;
  const data  = f.data || [];
  const dlc   = f.dlc;
  const noteKey = frameKey({ isExt, id });

  const { fields, crcVal } = buildCanFields(id, isExt, isRtr, data, dlc);

  // Split fields into 3 rows: [SOF..DLC], [Data bytes], [CRC..]
  const dlcIdx   = fields.findIndex(fld => fld.label === 'DLC');
  const crcIdx   = fields.findIndex(fld => fld.label === 'CRC (15)');
  const row1Fields = fields.slice(0, dlcIdx + 1);
  const row2Fields = fields.slice(dlcIdx + 1, crcIdx);
  const row3Fields = fields.slice(crcIdx);

  function renderFieldRow(flds) {
    return `<div class="bitfield" style="margin-bottom:6px">${flds.map(f => {
      const bitsHtml = f.bits.map(b => {
        if (b === 'x') return `<div class="bf-bit bx ${f.cls === 'data' ? 'data-b' : f.cls === 'crc' ? 'crc-b' : ''}">?</div>`;
        const cls  = b === 1 ? 'b1' : 'b0';
        const extra = f.cls === 'id' ? 'id' : f.cls === 'ctrl' ? 'ctrl' : f.cls === 'data' ? 'data-b' : f.cls === 'crc' ? 'crc-b' : '';
        return `<div class="bf-bit ${cls} ${extra}">${b}</div>`;
      }).join('');
      // Width follows the bit count, so the 11-bit ID isn't crammed into a 1-bit field's width.
      return `<div class="bf-field" style="flex-grow:${f.bits.length}"><div class="bf-label ${f.cls}">${escHtml(f.label)}</div><div class="bf-bits">${bitsHtml}</div></div>`;
    }).join('')}</div>`;
  }

  const fieldHtml = renderFieldRow(row1Fields) +
    (row2Fields.length ? renderFieldRow(row2Fields) : '') +
    renderFieldRow(row3Fields);

  // Field table
  const idHex  = isExt ? f.id.toString(16).toUpperCase().padStart(8,'0') : f.id.toString(16).toUpperCase().padStart(3,'0');
  const idBin  = isExt ? f.id.toString(2).padStart(29,'0') : f.id.toString(2).padStart(11,'0');
  const idDec  = f.id.toString(10);
  const dataHexStr = data.map(b => b.toString(16).toUpperCase().padStart(2,'0')).join(' ');
  const dataAscii  = data.map(b => (b >= 32 && b < 127) ? String.fromCharCode(b) : '.').join('');

  const tableRows = [
    ['Frame type',   isExt ? 'Extended (29-bit ID)' : 'Standard (11-bit ID)'],
    ['Direction',    isRtr ? 'Remote (RTR)' : 'Data'],
    ['ID (hex)',     (isExt ? '0x' : '') + idHex],
    ['ID (binary)',  idBin.replace(/(.{4})/g,'$1 ').trim()],
    ['ID (decimal)', idDec],
    ['DLC',          `${dlc} byte${dlc !== 1 ? 's' : ''}`],
    ['Data (hex)',   dataHexStr || '-'],
    ['Data (ASCII)', dataAscii || '-'],
    ['CRC-15',       `0x${crcVal.toString(16).toUpperCase().padStart(4,'0')} (${crcVal.toString(2).padStart(15,'0')})`],
    ['Total bits', `${fields.reduce((s,f)=>s+f.bits.length,0)} (before stuffing)`],
  ].map(([label, val]) =>
    `<tr><td>${escHtml(label)}</td><td>${escHtml(String(val))}</td></tr>`
  ).join('');

  // ── Bit stuffing ────────────────────────────────────────────────────────────
  const { stuffed, stuffCount } = simulateBitStuffing(fields);

  const SECTION_COLORS = {
    sof: '#e2e8f0', id: '#60a5fa', flags: '#f59e0b', dlc: '#f97316',
    data: '#00e87a', crc: '#a78bfa', ack: '#f87171', eof: '#64748b', ifs: '#334155',
  };
  const SECTION_LABELS = [
    ['sof','SOF'],['id','ID'],['flags','Flags'],['dlc','DLC'],['data','Data'],
    ['crc','CRC+Delim'],['ack','ACK+Delim'],['eof','EOF'],['ifs','IFS'],
  ];

  const stuffBitsHtml = stuffed.map(s => {
    const color = SECTION_COLORS[s.sec] || '#8892a4';
    if (s.stuffed) return `<span class="stuff-bit" style="color:${color}">${s.bit}</span>`;
    return `<span style="color:${color}">${s.bit}</span>`;
  }).join('');

  const legendHtml = `<div style="display:flex;flex-wrap:wrap;gap:8px 14px;margin-bottom:10px;font-family:var(--sans);font-size:var(--fs-s);color:var(--text2)">` +
    SECTION_LABELS.map(([sec, lbl]) =>
      `<span style="display:flex;align-items:center;gap:4px">` +
      `<span style="width:9px;height:9px;border-radius:0;background:${SECTION_COLORS[sec]};flex-shrink:0"></span>${escHtml(lbl)}</span>`
    ).join('') +
    `<span style="display:flex;align-items:center;gap:4px">` +
    `<span class="stuff-bit" style="font-family:var(--mono);font-size:var(--fs-s);color:var(--text2)">·</span>underlined = stuff bit</span>` +
    `</div>`;

  const currentColor = frameColors.get(noteKey) || '';
  const colorPickerVal = currentColor || '#3b82f6';

  const html = `
    <div style="display:flex;align-items:center;gap:12px;margin-bottom:18px;flex-wrap:wrap">
      <div style="display:flex;align-items:baseline;gap:6px">
        <span style="font-size:var(--fs-s);font-weight:600;text-transform:uppercase;letter-spacing:0.08em;color:var(--text2);font-family:var(--sans)">ID</span>
        <div id="inspectIdDisplay" style="font-size:var(--fs-xl);font-weight:600;font-family:var(--mono);color:${currentColor || 'var(--text)'}">${(isExt ? '0x' : '') + idHex}</div>
      </div>
      <span class="td-type ${isRtr ? 'rtr' : isExt ? 'ext' : 'std'}">${isRtr ? 'RTR' : isExt ? 'EXT' : 'STD'}</span>
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap" title="Sets the highlight colour for this ID across the ID List, Traffic Dump, and Graph tabs.">
        ${['#f87171','#fb923c','#f59e0b','#a3e635','#00e87a','#22d3ee','#60a5fa','#818cf8','#a78bfa','#f472b6'].map(c =>
          `<span title="ID colour ${c}" onclick="setFrameColor('${noteKey}','${c}')"
            style="width:14px;height:14px;border-radius:0;background:${c};cursor:pointer;flex-shrink:0;${currentColor===c?'outline:2px solid #fff;outline-offset:1px':'opacity:0.75'}"></span>`
        ).join('')}
        <input type="color" value="${colorPickerVal}"
          style="width:26px;height:22px;padding:1px 2px;border:1px solid var(--border2);border-radius:0;cursor:pointer;background:transparent;${currentColor && !['#f87171','#fb923c','#f59e0b','#a3e635','#00e87a','#22d3ee','#60a5fa','#818cf8','#a78bfa','#f472b6'].includes(currentColor) ? `outline:2px solid ${currentColor};outline-offset:2px` : ''}"
          oninput="setFrameColor('${noteKey}',this.value)">
        ${currentColor ? `<button class="btn" style="padding:0 7px;font-size:var(--fs-s)" onclick="setFrameColor('${noteKey}','')">Clear</button>` : ''}
      </div>
    </div>

    <input id="inspectNoteArea" type="text"
      style="width:100%;margin-bottom:8px;background:var(--bg2);border:1px solid var(--border2);border-radius:0;color:var(--text);font-family:var(--sans);font-size:var(--fs-m);padding:0 12px;outline:none;box-sizing:border-box"
      placeholder="Add notes about this frame ID…"
      value="${escHtml(frameNotes.get(noteKey) || '')}"
      oninput="frameNotes.set('${noteKey}', this.value);saveNotes();rerenderTable()">

    <div class="inspect-title">Bit Field Layout <span style="font-size:var(--fs-s);font-weight:400;color:var(--text2);letter-spacing:0;text-transform:none">- without bit stuffing</span></div>
    <div class="bitfield-wrap">
      ${fieldHtml}
    </div>

    <div class="inspect-title">Bitstream
      <span style="font-size:var(--fs-s);font-weight:400;color:var(--text2);letter-spacing:0;text-transform:none"
        title="With bit stuffing: after five equal bits the transmitter inserts one opposite bit.">
        ${stuffed.length} bits, ${stuffCount} stuffed
      </span>
      <a href="explainers/can-signals-explainer.html?bits=${stuffed.map(s => s.bit).join('')}" target="_blank"
        style="font-size:var(--fs-s);font-weight:400;color:var(--accent,#60a5fa);text-decoration:none;letter-spacing:0;text-transform:none;margin-left:8px"
        title="See these bits as CAN_H / CAN_L oscilloscope waveforms">Oscilloscope ↗</a>
    </div>
    <div class="stuff-wrap">
      ${legendHtml}
      <div style="font-family:var(--mono);font-size:var(--fs-m);letter-spacing:0.1em;word-break:break-all">${stuffBitsHtml}</div>
    </div>

    <div class="inspect-title">Field Details</div>
    <table class="inspect-table">
      <thead><tr><th>Field</th><th>Value</th></tr></thead>
      <tbody>${tableRows}</tbody>
    </table>
  `;

  document.getElementById('inspectContent').innerHTML = html;
}

// States: 'closed' → 'open' → 'paused'
// Button shows the *current action* (what clicking will do):
//   bus closed  → "Open Bus"   (sends O or L depending on listen-only checkbox)
//   bus open    → "Pause"      (sends C, suspends TX scheduler)
//   paused      → "Resume"     (sends O/L, resumes TX scheduler)

function updateBusPauseBtn() {
  const btn   = document.getElementById('busPauseBtn');
  const icon  = document.getElementById('busPayIcon');
  const label = document.getElementById('busPayLabel');
  const badge = document.getElementById('pausedBadge');

  // Pause button is disabled only when there is no connection (#8 - no terminal-mode conflict gating).
  const hasConnection = demoMode || (port !== null) || (usbSerDev !== null) || (slcanSocket !== null);
  btn.disabled = !hasConnection;

  if (!busIsOpen) {
    icon.innerHTML    = '<circle cx="12" cy="12" r="9"/><path d="M12 8v4l3 3"/>';
    label.textContent = 'Open Bus';
    badge.style.display = 'none';
    btn.classList.remove('term-open');
  } else if (paused) {
    icon.innerHTML    = '<polygon points="5 3 19 12 5 21 5 3"/>';
    label.textContent = 'Resume';
    badge.style.display = 'inline-flex';
    btn.classList.remove('term-open');
  } else {
    icon.innerHTML    = '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>';
    label.textContent = 'Pause';
    badge.style.display = 'none';
  }
  updateNotchBtn();
  updateTerminalTab();
}

// Show the Serial Terminal tab only while it is usable: connected (not gs_usb, which has no SLCAN
// text channel) or in demo. Hidden, not disabled; losing it while it is the open tab goes to the ID List.
function updateTerminalTab() {
  const tab = document.getElementById('vtab-term');
  const connected = demoMode || !!port || !!usbSerDev || !!slcanSocket;
  const show = connected && connMode !== 'gsusb';
  tab.style.display = show ? '' : 'none';
  if (!show && tab.classList.contains('active')) switchViewTab('ids');
  if (show) updateTermTrafficWarn();
}

// Serial-tab warning (#9): show whenever live traffic is streaming - an open bus (RX) and/or
// Carlito telemetry - while not paused, since that muddies the raw command console.
// Called from updateTerminalTab() (so on every bus-state change), on tab switch, and on Carlito open/close.
function updateTermTrafficWarn() {
  const warn = document.getElementById('termTrafficWarn');
  if (!warn) return;
  const carlitoOpen = window.carlitoIsOpen && window.carlitoIsOpen();
  const live = !paused && (busIsOpen || carlitoOpen);
  warn.style.display = live ? 'flex' : 'none';
  // Pause bus only while the bus is what's streaming: busPauseClick on a closed bus would open it.
  document.getElementById('termPauseBtn').style.display = busIsOpen ? '' : 'none';
}
window.updateTermTrafficWarn = updateTermTrafficWarn;

async function busPauseClick() {
  if (!busIsOpen) {
    // Open bus
    if (demoMode) {
      busIsOpen = true;
      paused = false;
      demoStartBaseTimers();
      if (txSuspended) toggleTxSuspend();
      updateBusPauseBtn();
    } else {
      await busOpen();
    }
  } else if (!paused) {
    paused = true;
    if (demoMode) {
      demoStopBaseTimers();
    } else if (connMode === 'gsusb') {
      await gsSetMode(false, false);
    } else {
      await sendCommand('C');
    }
    if (!txSuspended) toggleTxSuspend();
    log('Bus closed (paused)', 'warn');
    updateBusPauseBtn();
  } else {
    paused = false;
    if (demoMode) {
      demoStartBaseTimers();
    } else if (connMode === 'gsusb') {
      await gsSetMode(true, document.getElementById('listenOnly').checked);
      log('Bus opened (gs_usb, resumed)', 'ok');
    } else {
      const cmd = getOpenCmd();
      await sendCommand(cmd);
      log(`Bus opened (resumed, ${cmd})`, 'ok');
    }
    if (txSuspended) toggleTxSuspend();
    updateBusPauseBtn();
    rerenderTable();
  }
}

function updateNotchBtn() {
  const onIds = document.getElementById('vtab-ids').classList.contains('active');
  const onDump = document.getElementById('vtab-dump').classList.contains('active');
  const enabled = busIsOpen && !paused && (onIds || onDump);
  document.getElementById('notchBtn').disabled = !enabled;
  document.getElementById('notchArrowBtn').disabled = !enabled;
}

// Marks the inspected ID's ID List row (rows are keyed and updated in place, so the class sticks).
// Dump rows are virtual and rebuilt on scroll, so they carry no mark.
function inspectMarkRow(key) {
  document.querySelectorAll('#frameBody tr.peek-sel').forEach(r => r.classList.remove('peek-sel'));
  if (key) document.querySelector(`#frameBody tr[data-key="${CSS.escape(key)}"]`)?.classList.add('peek-sel');
}
function inspectClose() {
  document.getElementById('inspectWrap').hidden = true;
  lastInspectedFrame = null;
  inspectMarkRow(null);
}
// Esc closes the peek, unless another window claimed the press (the shared _scEscHandled flag) or
// the key belongs to a field (the inspector's own note input included). On `window`, so the floating
// windows' document listeners, which sit on top of it, get the press first.
window.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || e._scEscHandled || document.getElementById('inspectWrap').hidden) return;
  if (e.target.closest && e.target.closest('input, textarea, select')) return;
  e._scEscHandled = true;
  inspectClose();
});

function clearInspector() {
  document.getElementById('inspectContent').innerHTML = '';
  inspectClose();
}

function clearFrames() {
  frames.clear();
  framesCapped = false;
  changedIds.clear();
  if (notching) {
    clearInterval(notchTicker); notchTicker = null;
    clearTimeout(notchTimer);  notchTimer  = null;
    notching = false;
  }
  notchedBytes.clear(); stableBytes.clear();
  notchSnapshot = null;
  dumpLog.clear();
  dumpAutoScroll = true;
  dumpLastFirst = -1; dumpLastLast = -1; dumpLastPushed = -1;
  dumpFilterDirty = true; dumpFilterCache = null;
  dumpRowElsDirty = true;
  document.getElementById('dumpBody').innerHTML = '';
  dumpRowEls.clear();
  document.getElementById('termBody').innerHTML = '';
  clearInspector();
  if (dumpViewActive) renderDump();
  document.getElementById('notchLabel').textContent = 'Notch';
  document.getElementById('notchBtn').classList.remove('active-notch');
  if (window.j1939Clear) j1939Clear(); // ← J1939 hook
  if (window.chademoClear) chademoClear(); // ← CHAdeMO hook
  if (window.xcpClear) xcpClear(); // ← XCP hook
  if (window.canopenClear) canopenClear(); // ← CANopen hook
  if (window.dronecanClear) dronecanClear(); // ← DroneCAN hook
  if (window.ramnClear) ramnClear(); // ← RAMN dashboard hook
  totalFrames = 0;
  parseErrors = 0;
  frameRateBuffer = [];
  bytesReceived = 0;
  document.getElementById('statBytes').textContent = '0';
  updateStats();
  document.getElementById('frameBody').innerHTML = '';
  document.getElementById('frameTable').style.display = 'none';
  document.getElementById('idsNoFrames').style.display = '';
  syncLinkState();
  log('Cleared', 'warn');
}

// ── Notch ────────────────────────────────────────────────────────────────────
// Observes traffic for a configurable duration (0.1s–100s, default 1s).
// Bytes that changed → amber (noisy). Bytes that didn't change → grey (stable, value-locked).
// New IDs appearing after a notch → cyan row background.
// Click during notch to interrupt early with results so far. Click again to clear.
function notchFinish(snapshot) {
  clearInterval(notchTicker); notchTicker = null;
  clearTimeout(notchTimer);  notchTimer = null;
  notching = false;

  notchedBytes.clear(); stableBytes.clear();
  frames.forEach((f, key) => {
    if (!snapshot.has(key)) return; // new frame - appeared after notch started
    const { ts: before, data: snapData, lastSeen: snapLastSeen } = snapshot.get(key);
    if (f.lastSeen <= snapLastSeen) return; // not received during the notch window
    const after  = f.byteChangedAt || [];
    const noisy  = new Set();
    const stable = new Map(); // idx → snapshotted value
    before.forEach((t, i) => {
      const changed = after[i] !== undefined && after[i] !== t;
      if (changed) noisy.add(i);
      else         stable.set(i, snapData[i]); // record the value observed
    });
    // New bytes (DLC grew during notch) are noisy
    for (let i = before.length; i < after.length; i++) noisy.add(i);
    if (noisy.size  > 0) notchedBytes.set(key, noisy);
    if (stable.size > 0) stableBytes.set(key, stable); // Map not Set
  });

  const noisyCount = Array.from(notchedBytes.values()).reduce((s, v) => s + v.size, 0);
  const btn   = document.getElementById('notchBtn');
  const label = document.getElementById('notchLabel');
  label.textContent = notchedBytes.size > 0 ? 'Clear Notch' : 'Notch';
  btn.disabled = false;
  document.getElementById('notchArrowBtn').disabled = false;
  if (notchedBytes.size > 0) btn.classList.add('active-notch');
  updateFilterOutBtn();
  log(`Notch complete - ${noisyCount} noisy byte(s) across ${notchedBytes.size} ID(s)`, 'ok');
  rerenderTable();
  dumpRowElsDirty = true; dumpLastPushed = -1; dumpFilterDirty = true; renderDump();
}

function notchClick() {
  if (notching) {
    // Interrupt: finish immediately with results so far
    notchFinish(notchSnapshot);
    return;
  }
  if (notchedBytes.size > 0) {
    // Clear existing notch
    notchedBytes.clear(); stableBytes.clear();
    notchSnapshot = null;
    document.getElementById('notchLabel').textContent = 'Notch';
    document.getElementById('notchBtn').classList.remove('active-notch');
    updateFilterOutBtn();
    log('Notch cleared', 'warn');
    rerenderTable();
    dumpRowElsDirty = true; dumpLastPushed = -1; dumpFilterDirty = true; renderDump();
    return;
  }

  notching = true;
  const btn   = document.getElementById('notchBtn');
  const label = document.getElementById('notchLabel');
  btn.disabled = false; // keep enabled so user can interrupt
  document.getElementById('notchArrowBtn').disabled = true;

  const durationS  = Math.min(100, Math.max(0.1, parseFloat(document.getElementById('notchDuration').value) || 1));
  const durationMs = Math.round(durationS * 1000);

  // Snapshot - store byteChangedAt timestamps, current data values, and lastSeen.
  // lastSeen is used in notchFinish to skip frames that weren't received during the window.
  notchSnapshot = new Map();
  frames.forEach((f, key) => {
    notchSnapshot.set(key, {
      ts:       (f.byteChangedAt || []).slice(),
      data:     (f.data || []).slice(),
      lastSeen: f.lastSeen
    });
  });
  dumpFilterDirty = true;   // "Only unseen" reads notchSnapshot

  // Countdown
  let elapsed = 0;
  label.textContent = `Stop (${durationS.toFixed(1)}s)`;
  notchTicker = setInterval(() => {
    elapsed += 100;
    const left = Math.max(0, durationS - elapsed / 1000);
    label.textContent = `Stop (${left.toFixed(1)}s)`;
  }, 100);

  notchTimer = setTimeout(() => notchFinish(notchSnapshot), durationMs);
}

// Toggle the notch IDs in/out of the ID filter. First press applies them as an Exclude
// filter (hiding the characterized baseline); a second press reverts to the prior filter.
function filterOutNotched() {
  const field = document.getElementById('filterIds');
  const excl  = document.getElementById('filterIdsExclude');

  // Second press - our applied filter is still in place: revert to what was there before.
  if (filterOutState && field.value === filterOutState.applied && excl.checked) {
    field.value   = filterOutState.prevValue;
    excl.checked  = filterOutState.prevExclude;
    filterOutState = null;
    filterOutApply(field, excl);
    return;
  }

  if (notchedBytes.size === 0 && stableBytes.size === 0) return;
  // Union of frame keys active during the notch window → numeric IDs → dedup → sorted hex.
  const idSet = new Set();
  [...notchedBytes.keys(), ...stableBytes.keys()].forEach(k => {
    const f = frames.get(k);
    idSet.add(f ? f.id : parseInt(k.split(':')[1], 10));
  });
  const applied = [...idSet].sort((a, b) => a - b)
                            .map(id => id.toString(16).toUpperCase().padStart(3, '0'))
                            .join(', ');

  if (field.value.trim() !== '' && field.value !== applied &&
      !confirm('This will overwrite the current ID filter with the IDs seen during the notch.\n\nProceed?')) {
    return;
  }
  filterOutState = { applied, prevValue: field.value, prevExclude: excl.checked };
  field.value  = applied;
  excl.checked = true;
  filterOutApply(field, excl);
}

// Re-apply the filter, flash the affected controls, and refresh the button state.
function filterOutApply(field, excl) {
  validateFilterIds();
  dumpFilterDirty = true; dumpLastPushed = -1;
  rerenderTable(); renderDump();
  isotpFlashField(field);                  // flash the filter field
  isotpFlashField(excl.closest('label'));  // flash the Exclude checkbox's label
  updateFilterOutBtn();
}

function updateFilterOutBtn() {
  const b = document.getElementById('filterOutBtn');
  if (!b) return;
  // Stay enabled while a filter is applied so it can be reverted, even after the notch clears.
  b.disabled = notchedBytes.size === 0 && !filterOutState;
  b.classList.toggle('active-notch', !!filterOutState);
  const lbl = document.getElementById('filterOutLabel');
  if (lbl) lbl.textContent = filterOutState ? 'Undo filter' : 'Filter out';
}

// ── Resize handle ────────────────────────────────────────────────────────────
(function() {
  const handle = document.getElementById('resizeHandle');
  const panel  = document.getElementById('logPanel');
  const MIN_H  = 80;
  const MAX_H  = window.innerHeight * 0.75;
  let dragging = false, startY = 0, startH = 0;

  handle.addEventListener('mouseenter', () => handle.style.background = 'var(--border2)');
  handle.addEventListener('mouseleave', () => { if (!dragging) handle.style.background = 'transparent'; });

  // Pointer events (+ touch-action:none in the CSS), so a finger can drag it too.
  // preventDefault stays on mousedown: cancelling pointerdown would skip it (desktop unchanged).
  handle.addEventListener('mousedown', e => e.preventDefault());
  handle.addEventListener('pointerdown', e => {
    dragging = true;
    startY = e.clientY;
    startH = panel.offsetHeight;
    document.body.style.cursor = 'ns-resize';
    document.body.style.userSelect = 'none';
  });

  window.addEventListener('pointermove', e => {
    if (!dragging) return;
    // Dragging up = larger panel (delta is negative when moving up)
    const delta = startY - e.clientY;
    const newH  = Math.min(MAX_H, Math.max(MIN_H, startH + delta));
    panel.style.height = newH + 'px';
  });

  const dragEnd = () => {
    if (!dragging) return;
    dragging = false;
    handle.style.background = 'transparent';
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  };
  window.addEventListener('pointerup', dragEnd);
  window.addEventListener('pointercancel', dragEnd);
})();

// ── Demo Mode ────────────────────────────────────────────────────────────────
// Simulates the 10 RAMN CAN IDs in DEMO_CONFIG without a real serial device.
// Frame format: 2-byte payload (the RAMN Control Panel's, ramnCtrlPayload; 0x0000 without it)
// + 2-byte counter (BE) + 4-byte CRC-32/ISO-HDLC (LE).
// IDs 0x024/0x039/0x062 at 10ms; others at 100ms.
// Demo mode is permanent for the session - reload the page to exit.
// sendCommand() is a no-op in demo mode except when the Serial Terminal tab is active.
let demoMode = false;
let demoTimers = [];
let demoCounters = {};
// Only one "base traffic" generator runs at a time. Starts on the traffic for the
// active tab (RAMN by default); switching to the J1939/N2K, CHAdeMO, CANopen, or DroneCAN
// tab in demo mode prompts to change it, and the vehicle on the Carlito link changes it with
// no prompt (demoOnTelemetry) - back to RAMN included, with no reload.
// 'ramn' | 'j1939' | 'nmea2000' | 'iso11783' (drive demoInjectN2k) | 'chademo' | 'canopen' | 'dronecan'.
let demoBaseTraffic = 'ramn';

const DEMO_CONFIG = [
  { id: 0x024, period: 10  },
  { id: 0x039, period: 10  },
  { id: 0x062, period: 10  },
  { id: 0x077, period: 100 },
  { id: 0x098, period: 100 },
  { id: 0x150, period: 100 },
  { id: 0x1A7, period: 100 },
  { id: 0x1BB, period: 100 },
  { id: 0x1B8, period: 100 },
  { id: 0x1D3, period: 100 },
];

// CRC-32/ISO-HDLC (polynomial 0xEDB88320, init 0xFFFFFFFF, XOR out 0xFFFFFFFF)
function crc32(bytes) {
  let crc = 0xFFFFFFFF;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) {
      crc = (crc & 1) ? (crc >>> 1) ^ 0xEDB88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function demoTick(id) {
  if (window.ramnTrafficOn && !window.ramnTrafficOn()) return;   // RAMN Control's Disable traffic
  if (window.ramnIdSilenced && window.ramnIdSilenced(id)) return; // its ECU got UDS 31 01 02 00 (ramn.js)
  const cnt = (demoCounters[id] = ((demoCounters[id] || 0) + 1) & 0xFFFF);
  // RAMN Control Panel (demo only) supplies the payload bytes; default 0x0000.
  const payload = window.ramnCtrlPayload ? window.ramnCtrlPayload(id) : [0x00, 0x00];
  const counter = [(cnt >> 8) & 0xFF, cnt & 0xFF]; // 2-byte counter BE
  const head4 = [...payload, ...counter];
  const crcVal = crc32(head4);
  const crcBytes = [
    crcVal & 0xFF, (crcVal >> 8) & 0xFF,
    (crcVal >> 16) & 0xFF, (crcVal >> 24) & 0xFF
  ]; // 4-byte CRC LE
  const data = [...head4, ...crcBytes]; // 8 bytes total

  // Build a synthetic parsed frame and inject it
  const frame = { id, isExt: false, isRtr: false, dlc: 8, data };
  ingestFrame(frame);
  countRxFrame();
}

// Demo: inject J1939 / NMEA 2000 / ISOBUS frames for the active J1939-tab proto mode
// (j1939.js returns the frame set for whichever mode is selected).
function demoInjectN2k() {
  if (!window.j1939DemoFrames) return;
  for (const fr of window.j1939DemoFrames()) {
    ingestFrame(fr);
    countRxFrame();
  }
}

// ── Demo base-traffic engine ───────────────────────────────────────────────────
// Exactly one base-traffic generator is active at a time (tracked by demoBaseTraffic).
const DEMO_J1939_KINDS = ['j1939', 'nmea2000', 'iso11783'];
const DEMO_N2K_RAMN_IDS = [0x024, 0x039, 0x062];   // brake, accel, steer - what the NMEA 2000 demo keeps of RAMN

function demoStopBaseTimers() {
  demoTimers.forEach(t => clearInterval(t));
  demoTimers = [];
  if (window.chademoDemoLoopStop) window.chademoDemoLoopStop(); // safe no-ops if not running
  if (window.canopenDemoStop) window.canopenDemoStop();
  if (window.dronecanDemoStop) window.dronecanDemoStop();
}

function demoStartBaseTimers() {
  demoStopBaseTimers();
  if (demoBaseTraffic === 'ramn') {
    DEMO_CONFIG.forEach(({ id, period }) => {
      demoTimers.push(setInterval(() => demoTick(id), period));
    });
  } else if (demoBaseTraffic === 'chademo') {
    if (window.chademoDemoLoopStart) window.chademoDemoLoopStart();
  } else if (demoBaseTraffic === 'canopen') {
    if (window.canopenDemoStart) window.canopenDemoStart();
  } else if (demoBaseTraffic === 'dronecan') {
    if (window.dronecanDemoStart) window.dronecanDemoStart();
  } else { // j1939 / nmea2000 / iso11783
    demoTimers.push(setInterval(demoInjectN2k, 100));
    // NMEA 2000 has no standard throttle command, so the boat's pedals stay RAMN frames beside the
    // N2K traffic - the mixed 11/29-bit bus a RAMN board and a boat make live. 0x062 rides along:
    // a boat steers on the 127245 rudder order (j1939.js), which the game prefers over steer, but
    // a car on N2K traffic would otherwise get pedals and no wheel. Gated like the J1939 drive
    // frames (j1939DemoDriveCtrl: traffic off, or a drone on the link).
    if (demoBaseTraffic === 'nmea2000') DEMO_N2K_RAMN_IDS.forEach(id => {
      const { period } = DEMO_CONFIG.find(c => c.id === id);
      demoTimers.push(setInterval(() => {
        if (window.j1939DemoDriveCtrl && !window.j1939DemoDriveCtrl()) return;
        demoTick(id);
      }, period));
    });
  }
}

// Pick the base traffic to start demo with, based on the tab the user is viewing -
// pressing Demo while on the J1939, NMEA 2000, ISOBUS, CHAdeMO, CANopen, or DroneCAN tab starts
// that traffic directly (no prompt). Defaults to RAMN.
function demoInitialBaseTraffic() {
  const active = document.querySelector('.view-tabs .view-tab.active')?.id || '';
  if (['vtab-j1939', 'vtab-nmea2000', 'vtab-iso11783'].includes(active)) return window.j1939GetProto ? window.j1939GetProto() : 'j1939';
  if (active === 'vtab-chademo') return 'chademo';
  if (active === 'vtab-canopen') return 'canopen';
  if (active === 'vtab-dronecan') return 'dronecan';
  return 'ramn';
}

// Switch the active base traffic (assumes demo mode + a confirmed choice).
function demoSetBaseTraffic(kind) {
  demoStopBaseTimers();
  demoBaseTraffic = kind;
  // Leaving RAMN means nothing on the bus decodes RAMN frames any more - the same "nothing on
  // the bus" ramnSetTraffic(false) gives RAMN Control's Disable traffic, so carlito.js's uplink
  // stops repeating the last decoded values.
  if (kind !== 'ramn' && window.ramnClear) ramnClear();
  if (DEMO_J1939_KINDS.includes(kind) && window.j1939SetProto) window.j1939SetProto(kind);
  demoStartBaseTimers();
  // Grey the RAMN Control Panel (and un-grey it) the moment the base traffic changes.
  if (window.ramnSyncTrafficUI) window.ramnSyncTrafficUI();
}

// Display label for a demoBaseTraffic kind, for the RAMN Control Panel's off note.
function demoTrafficLabel(kind) {
  return kind === 'nmea2000' ? 'NMEA 2000' : kind === 'iso11783' ? 'ISO 11783' :
    kind === 'chademo' ? 'CHAdeMO' : kind === 'canopen' ? 'CANopen' :
    kind === 'dronecan' ? 'DroneCAN' : kind === 'j1939' ? 'J1939' : 'RAMN';
}
window.demoGetBaseTraffic = () => demoBaseTraffic;
// A different name from the window accessor: a top-level function IS a window property, so
// assigning window.demoBaseTrafficLabel over it would make the accessor call itself.
window.demoBaseTrafficLabel = () => demoTrafficLabel(demoBaseTraffic);

// Prompt the user before changing demo base traffic. Returns true if the requested
// kind is (now) the active base traffic. No-op outside demo mode.
function demoMaybeSwitch(kind, label) {
  if (!demoMode) return true;
  if (demoBaseTraffic === kind) return true;
  if (!confirm(`Switch demo traffic to ${label}?\n\nThis replaces the current demo traffic. To return to the default RAMN traffic, drive a car in Carlito or reload the page.`))
    return false;
  if (confirm('Clear the frame buffer first?\n\nThis removes the previous demo traffic from the ID List, Traffic Dump, and decoder logs.'))
    clearFrames();
  demoSetBaseTraffic(kind);
  return true;
}
window.demoMaybeSwitch = demoMaybeSwitch;

// ── Demo traffic follows the Carlito vehicle ───────────────────────────────────
// The machine on the link picks the base traffic, through carlito-registry.js's carlitoIsFamily
// (the one detection rule), and which traffic is that machine's comes off vehicle-panel.js's
// table (the one bus -> machine table). A car has no car-only signal to detect, so a live link
// that is none of those machines is RAMN - the traffic the car, plane and train are all driven with.
function demoVehicleTraffic(t) {
  if (!t) return null;
  const table = window.vehiclePanelProtoTable ? window.vehiclePanelProtoTable() : [];
  const hit = table.find(([, fam]) => window.carlitoIsFamily && window.carlitoIsFamily(fam, t));
  return hit ? { fam: hit[1], kind: hit[0] } : { fam: null, kind: 'ramn' };
}
// No prompt and no frame clearing: following the vehicle is what the user asked of the game.
function demoFollow(v) {
  if (v.kind === demoBaseTraffic) return;
  demoSetBaseTraffic(v.kind);
  log(`Demo traffic follows Carlito: ${demoTrafficLabel(v.kind)}${v.fam ? ' for the ' + v.fam : ''}`);
}
// Acts only on a CHANGE of the vehicle's traffic, so a tab the user switched to afterwards keeps
// its traffic. `null` (the link gone) leaves the traffic alone, and makes the next link's first
// payload count as a change.
let demoFollowKind = null;
function demoOnTelemetry(t) {
  if (!t) { demoFollowKind = null; return; }
  if (!demoMode) return;
  const v = demoVehicleTraffic(t);
  if (v.kind === demoFollowKind) return;
  demoFollowKind = v.kind;
  demoFollow(v);
}
// vehicle-panel.js is deferred, so it exists only once this classic script has run.
document.addEventListener('DOMContentLoaded', () => {
  if (window.vehiclePanelSubscribe) window.vehiclePanelSubscribe(demoOnTelemetry);
});

// Simulate a "Service Not Supported" (NRC 0x11) ISO-TP response in demo mode.
// Injects a fake SF from rxId after a short random delay to mimic ECU latency.
// PIDs the demo ECU claims to support (Mode 01). The 0x20/0x40 entries are the
// "more supported PIDs follow" chain bits, so a probe walks all three blocks.
const DEMO_OBD_PIDS = new Set([
  0x01, 0x04, 0x05, 0x0B, 0x0C, 0x0D, 0x0E, 0x0F, 0x10, 0x11, 0x1C, 0x1F,
  0x20, 0x2F, 0x40, 0x42, 0x46,
]);

// 4-byte supported-PID bitmask for the block whose first PID is base+1 (MSB = base+1).
function demoObdBitmask(base, pidSet = DEMO_OBD_PIDS) {
  let v = 0;
  for (let i = 1; i <= 0x20; i++) if (pidSet.has(base + i)) v |= (1 << (0x20 - i));
  return [(v>>>24)&0xFF, (v>>>16)&0xFF, (v>>>8)&0xFF, v&0xFF];
}

// A second demo ECU (transmission) that answers only a subset - used to demonstrate
// functional-broadcast multi-responder. Returns null for anything it doesn't handle.
const DEMO_OBD_PIDS2 = new Set([0x05, 0x1C]);
function demoObdResponse2(req) {
  const mode = req[0];
  if (mode === 0x01) {
    const pid = req[1];
    if (pid === 0x00) return [0x41, 0x00, ...demoObdBitmask(0x00, DEMO_OBD_PIDS2)];
    if (pid === 0x05) return [0x41, 0x05, 68 + 40];   // transmission fluid ~68 °C
    if (pid === 0x1C) return [0x41, 0x1C, 0x06];
    return null;
  }
  if (mode === 0x03 || mode === 0x07 || mode === 0x0A) return [mode + 0x40, 1, 0x07, 0x00]; // P0700
  if (mode === 0x04) return [0x44];
  return null;
}

// Build a plausible, slowly-animated OBD response payload for a request, or null
// (null → no reply, i.e. a realistic timeout for unsupported asks).
function demoObdResponse(req) {
  const mode = req[0];
  const t = Date.now() / 1000;
  const osc = (lo, hi, period, phase=0) => lo + (hi - lo) * (0.5 + 0.5 * Math.sin(t * 2*Math.PI/period + phase));
  if (mode === 0x01) {
    const pid = req[1];
    if (pid === 0x00 || pid === 0x20 || pid === 0x40 || pid === 0x60)
      return [0x41, pid, ...demoObdBitmask(pid)];
    if (!DEMO_OBD_PIDS.has(pid)) return null;
    const r = v => [0x41, pid, ...(Array.isArray(v) ? v : [v])];
    switch (pid) {
      case 0x01: return r([0x00, 0x07, 0xE5, 0x00]);                  // monitors, MIL off
      case 0x04: return r(Math.round(osc(20, 75, 11) * 255 / 100));   // load %
      case 0x05: return r(Math.round(osc(82, 98, 60)) + 40);          // coolant °C
      case 0x0B: return r(Math.round(osc(30, 95, 7)));                // MAP kPa
      case 0x0C: { const rpm = Math.round(osc(780, 3200, 9)) * 4; return r([(rpm>>8)&0xFF, rpm&0xFF]); }
      case 0x0D: return r(Math.round(osc(0, 120, 17)));               // speed km/h
      case 0x0E: return r(Math.round((osc(-5, 35, 9) + 64) * 2));     // timing advance
      case 0x0F: return r(Math.round(osc(20, 45, 90)) + 40);          // intake air °C
      case 0x10: { const maf = Math.round(osc(2, 60, 8) * 100); return r([(maf>>8)&0xFF, maf&0xFF]); }
      case 0x11: return r(Math.round(osc(12, 80, 11) * 255 / 100));   // throttle %
      case 0x1C: return r(0x06);                                       // OBD standard (EOBD+OBD+OBD II)
      case 0x1F: { const s = Math.floor(t) % 65536; return r([(s>>8)&0xFF, s&0xFF]); } // run time
      case 0x2F: return r(Math.round(osc(15, 90, 200) * 255 / 100));  // fuel level %
      case 0x42: { const mv = Math.round(osc(13600, 14200, 5)); return r([(mv>>8)&0xFF, mv&0xFF]); } // voltage
      case 0x46: return r(22 + 40);                                    // ambient °C
      default:   return r(0x00);
    }
  }
  if (mode === 0x03 || mode === 0x07 || mode === 0x0A) {
    // Stored / pending / permanent DTCs (count followed by two-byte codes)
    return [mode + 0x40, 2, 0x01, 0x33, 0x04, 0x20]; // P0133, P0420
  }
  if (mode === 0x04) return [0x44];                                    // DTCs cleared
  if (mode === 0x09 && req[1] === 0x02) {
    // VIN - 0x49 0x02 <count=01> + 17 ASCII chars (multi-frame ISO-TP)
    const vin = 'SLOPPYCAN0DEMO001';
    return [0x49, 0x02, 0x01, ...vin.split('').map(c => c.charCodeAt(0))];
  }
  return null;
}

function demoIsoTpRespond(requestPayload, cfg) {
  const mode  = requestPayload[0];
  const isObd = mode >= 0x01 && mode <= 0x0A;

  // Functional broadcast → simulate two ECUs answering on their own IDs.
  if (isObd && isotpIsFunctional(cfg)) {
    const eng  = cfg.isExt ? 0x18DAF110 : 0x7E9; // engine
    const tcm  = cfg.isExt ? 0x18DAF11A : 0x7EA; // transmission
    const r1 = demoObdResponse(requestPayload);
    const r2 = demoObdResponse2(requestPayload);
    if (r1) demoInjectIsoTp(r1, eng, cfg);
    if (r2) demoInjectIsoTp(r2, tcm, cfg);
    return;
  }

  // A RAMN ECU's own routine (ramn.js: Request Silence) answers before the generic responder.
  const ramnAnswer = !isObd && obdProtoMode !== 'kwp' && window.ramnUdsAnswer
    ? window.ramnUdsAnswer(cfg.txId, requestPayload) : null;
  if (ramnAnswer && !ramnAnswer.length) return;   // a suppressed positive answer
  const respPayload = ramnAnswer || (isObd
    ? demoObdResponse(requestPayload)
    : obdProtoMode === 'kwp'
      ? demoKwpResponse(requestPayload)
      : demoUdsResponse(requestPayload));
  if (!respPayload) return; // unsupported OBD ask → no reply (timeout)
  demoInjectIsoTp(respPayload, cfg.rxId, cfg);
}

// Demo KWP2000 responder - positive response (SID+0x40) for known SIDs, else
// NRC serviceNotSupported. Lets palette requests round-trip without hardware.
function demoKwpResponse(req) {
  const sid = req[0];
  const ascii = s => Array.from(s, c => c.charCodeAt(0));
  switch (sid) {
    case 0x81: return [0xC1, 0xEA, 0x8F];               // StartCommunication + key bytes
    case 0x82: return [0xC2];                           // StopCommunication
    case 0x3E: return [0x7E];                           // TesterPresent
    case 0x10: return [0x50, req[1] ?? 0x81];           // StartDiagnosticSession
    case 0x11: return [0x51, req[1] ?? 0x01];           // ECUReset
    case 0x1A: return [0x5A, req[1] ?? 0x9A, ...ascii('SLOPPYCAN-ECU')]; // ReadECUIdentification
    case 0x21: return [0x61, req[1] ?? 0xF0, 0x12, 0x34, 0x56, 0x78];    // ReadDataByLocalIdentifier
    default:   return [0x7F, sid, 0x11];               // serviceNotSupported
  }
}

// Demo UDS (ISO 14229) responder - positive response (SID+0x40) for the SIDs the
// UDS palette can send, else NRC serviceNotSupported. Mirrors demoKwpResponse so
// the tab's shortcuts round-trip without hardware.
function demoUdsResponse(req) {
  const sid = req[0];
  const ascii = s => Array.from(s, c => c.charCodeAt(0));
  switch (sid) {
    case 0x10: return [0x50, req[1] ?? 0x03, 0x00, 0x32, 0x01, 0xF4]; // DiagnosticSessionControl (+P2/P2*)
    case 0x11: return [0x51, req[1] ?? 0x01];                          // ECUReset
    case 0x3E: return [0x7E, req[1] ?? 0x00];                          // TesterPresent
    case 0x14: return [0x54];                                          // ClearDiagnosticInformation
    case 0x19: { // ReadDTCInformation
      const sf = req[1];
      if (sf === 0x01 || sf === 0x02 || sf === 0x07) {
        const severity = sf === 0x07;
        if (req.length !== (severity ? 4 : 3)) return [0x7F, 0x19, 0x13];
        const mask = req[severity ? 3 : 2];
        const records = [[0x01,0x33,0x04,0x2F], [0x04,0x20,0x00,0x08]]; // P0133, P0420
        // Both synthetic faults have severity 0x20.
        const matches = records.filter(r => (r[3] & mask) && (!severity || (req[2] & 0x20)));
        return sf === 0x02 ? [0x59, sf, 0xFF, ...matches.flat()] : [0x59, sf, 0xFF, 0x01, 0, matches.length];
      }
      return [0x7F, 0x19, sf == null ? 0x13 : 0x12];
    }
    case 0x22: return [0x62, req[1] ?? 0xF1, req[2] ?? 0x84, ...ascii('SLOPPYCAN0DEMO')]; // ReadDataByIdentifier
    case 0x27: { // SecurityAccess: odd level = requestSeed (returns seed), even = sendKey
      const lvl = req[1] ?? 0x01;
      return (lvl % 2 === 1) ? [0x67, lvl, 0x11, 0x22, 0x33, 0x44] : [0x67, lvl];
    }
    case 0x28: return [0x68, req[1] ?? 0x00];                          // CommunicationControl
    case 0x31: return [0x71, req[1] ?? 0x01, req[2] ?? 0xF0, req[3] ?? 0x0F, 0x00]; // RoutineControl
    case 0x85: return [0xC5, req[1] ?? 0x02];                          // ControlDTCSetting
    case 0x87: return [0xC7, req[1] ?? 0x01];                          // LinkControl
    default:   return [0x7F, sid, 0x11];                              // serviceNotSupported
  }
}

// Inject a full ISO-TP response (SF, or FF + CFs) as RX frames from one responder.
// One base latency for the whole sequence so frames keep their order (each CF must
// arrive after its FF) - a per-frame random delay could reorder them.
function demoInjectIsoTp(respPayload, respId, cfg) {
  const frames = isotpBuildFrames(respPayload, cfg);
  const epoch = isotpEpoch;
  const base   = 50 + Math.random() * 60; // 50–110 ms simulated ECU latency
  frames.forEach((data, i) => {
    setTimeout(() => {
      if (epoch !== isotpEpoch) return; // cancelled or superseded demo transaction
      ingestFrame({ id: respId, isExt: cfg.isExt, isRtr: false, dlc: data.length, data });
      countRxFrame();
    }, base + i * 12); // CFs staggered 12 ms apart, in order
  });
}

function startDemo() {
  if (demoMode) return;
  demoMode = true;

  busIsOpen = true;
  demoCounters = {};
  demoBaseTraffic = demoInitialBaseTraffic();
  demoStartBaseTimers();
  if (window.ramnSyncTrafficUI) window.ramnSyncTrafficUI(); // a demo started on a non-RAMN tab

  document.getElementById('connectBtn').style.display = 'none';
  document.getElementById('disconnectBtn').style.display = 'none';
  makeReloadBtn('Stop demo'); // transform Demo button into a page-reload button
  document.getElementById('listenOnly').disabled = true;
  document.getElementById('baudRate').disabled = true;
  document.getElementById('autoOpen').disabled = true;
  document.getElementById('notchBtn').disabled = false;
  document.getElementById('termInput').disabled = false;
  document.getElementById('termInput').style.opacity = '1';

  updateBusPauseBtn();
  updateNotchBtn();
  syncLinkState();
  startRenderLoop();
  reflowHeader();
  if (window.ramnDemoStarted) window.ramnDemoStarted(); // ← RAMN demo hook
  if (window.carlitoBusReady) window.carlitoBusReady(); // ← open Carlito if it was requested before a bus existed
  log('Demo mode started - reload the page to exit demo mode.', 'ok');
}

// ── ISO-TP / UDS ─────────────────────────────────────────────────────────────
// Simplified ISO 15765-2 transport layer, client (tester) mode only.
// Supports: Single Frame (SF), First Frame (FF), Consecutive Frame (CF),
// Flow Control (FC). Addressing: Normal or Extended (+1 address byte).
//
// Request flow (tester → ECU):
//   SF  (payload ≤ maxSF bytes)  → arm timeout → await SF/FF response
//   FF + CFs                     → arm timeout → await FC from ECU → flush CFs
//                                              → arm timeout → await SF/FF response
//
// Response flow (ECU → tester):
//   SF  → complete
//   FF  → send FC → await CFs → complete when totalLen reached

let isotpHistory    = [];    // UP-arrow command history
let isotpHistoryIdx = -1;
let isotpRxState    = null;  // {totalLen, data[], seqExpected} - ongoing multi-frame rx
let isotpPendingEl  = null;  // DOM wrap element awaiting a response
let isotpTimer      = null;  // N_Bs / N_Cr timeout handle
let isotpTxQueue    = [];    // CF frames queued to send after FC
let isotpCfRun      = null;  // sole active consecutive-frame sender
let isotpEpoch      = new AbortController(); // owns queued writes and delayed callbacks
let isotpEntrySeq   = 0;     // monotonic counter for unique decode-panel IDs
// Functional-addressing (0x7DF / 0x18DB33F1) multi-responder state. Active only for
// manual sends to a functional Tx ID; the single-responder path above is untouched.
let isotpFuncMode   = false; // true while aggregating responses from multiple ECUs
let isotpRxMap      = new Map(); // responderId -> {totalLen, data[], seqExpected, cfRxCount}
let isotpFuncCount  = 0;     // responders seen in the current functional window

const ISOTP_TIMEOUT = 1000;  // ms - simplified fixed timeout for all N_x timers

function isotpCfg() {
  const txId     = parseInt(document.getElementById('isotpTxId').value.trim(), 16);
  const rxId     = parseInt(document.getElementById('isotpRxId').value.trim(), 16);
  const isExt    = document.getElementById('isotpCanType').value === 'ext';
  const addrMode = document.getElementById('isotpAddrMode').value; // 'normal'|'extended'
  const addrByte = addrMode === 'extended'
    ? (parseInt(document.getElementById('isotpAddrByte').value.trim(), 16) & 0xFF)
    : -1;
  const blockSize = (parseInt(document.getElementById('isotpBlockSize').value.trim(), 16) || 0) & 0xFF;
  const stminDec  = isotpDecodeStmin(document.getElementById('isotpStmin').value.trim());
  const stmin     = stminDec.raw;
  const padStr    = document.getElementById('isotpPadding').value.trim();
  const padding   = /^[0-9A-Fa-f]{2}$/.test(padStr) ? parseInt(padStr, 16) : null;
  return { txId, rxId, isExt, addrMode, addrByte, blockSize, stmin, stminMs: stminDec.ms, padding };
}

function isotpPadFrame(bytes, padding) {
  if (padding === null || bytes.length >= 8) return bytes;
  const out = bytes.slice();
  while (out.length < 8) out.push(padding);
  return out;
}

// Build CAN data byte arrays for a complete ISO-TP message.
function isotpBuildFrames(payload, cfg) {
  const pfx    = cfg.addrMode === 'extended' ? [cfg.addrByte] : [];
  const maxSF  = 7 - pfx.length;   // max payload in a Single Frame
  const maxFF  = 6 - pfx.length;   // payload bytes packed in First Frame
  const maxCF  = 7 - pfx.length;   // payload bytes per Consecutive Frame
  const frames = [];

  if (payload.length <= maxSF) {
    frames.push(isotpPadFrame([...pfx, payload.length, ...payload], cfg.padding));
  } else {
    const len = payload.length;
    frames.push([...pfx, 0x10 | ((len >> 8) & 0x0F), len & 0xFF, ...payload.slice(0, maxFF)]);
    let off = maxFF, seq = 1;
    while (off < len) {
      frames.push(isotpPadFrame([...pfx, 0x20 | (seq & 0x0F), ...payload.slice(off, off + maxCF)], cfg.padding));
      off += maxCF;
      seq = (seq + 1) & 0x0F;
    }
  }
  return frames;
}

// Transmit one CAN data frame via SLCAN and record it in the dump log. `txIdOverride`
// lets the functional path send a Flow Control to a responder's physical ID instead of cfg.txId.
async function isotpTxCan(data, cfg, txIdOverride) {
  if (document.getElementById('listenOnly').checked) throw new Error('Bus is listen-only');
  const txId = txIdOverride ?? cfg.txId;
  return sendAndRecordTx({ id: txId, isExt: cfg.isExt, isRtr: false, dlc: data.length, data: [...data] }, isotpEpoch.signal);
}

// Bind the actual first request frame to its own log row, even if another
// request takes over while the write is pending. Keep no payloads alive on eviction.
async function isotpSendFirst(data, cfg, wrap) {
  const seq = await isotpTxCan(data, cfg);
  if (!wrap.isConnected) return; // silent watches and cleared logs
  const link = wrap.querySelector('[data-seecan]');
  if (link) {
    link.dataset.seecanSeq = seq;
    link.disabled = false;
  }
}

// A failed CTS belongs to the reassembly that requested it. A later
// transfer (even from the same ECU) must survive a delayed rejection.
async function isotpSendFC(cfg, rid = null) {
  const state = rid === null ? isotpRxState : isotpRxMap.get(rid);
  const target = rid === null ? undefined : isotpPhysicalIdFor(rid, cfg.isExt);
  const pfx = cfg.addrMode === 'extended' ? [cfg.addrByte] : [];
  const data = isotpPadFrame([...pfx, 0x30, cfg.blockSize, cfg.stmin], cfg.padding);
  try {
    await isotpTxCan(data, cfg, target);
  } catch (e) {
    if (rid === null) {
      if (isotpRxState === state) isotpTxFailed(e, isotpEpoch);
    } else if (isotpRxMap.get(rid) === state) {
      isotpRxMap.delete(rid);
      isotpFuncAppendResponse(isotpPendingEl, rid, null, { error: 'FC send failed: ' + e.message });
    }
  }
}

// ── Functional addressing helpers ────────────────────────────────────────────
// A request is functional (broadcast to all ECUs) when Tx is the OBD functional ID.
// Functional + extended addressing is exotic and stays on the single-responder path.
function isotpIsFunctional(cfg) {
  if (cfg.addrMode !== 'normal') return false;
  return (!cfg.isExt && cfg.txId === 0x7DF) || (cfg.isExt && cfg.txId === 0x18DB33F1);
}
// True if `id` is a valid OBD responder for a functional request (any ECU in the range).
function isotpIsResponder(id, isExt, cfg) {
  if (isExt !== cfg.isExt) return false;
  return cfg.isExt ? (id & 0xFFFFFF00) === 0x18DAF100
                   : (id >= 0x7E8 && id <= 0x7EF);
}
// Map a responder ID to the ECU's physical request ID (where its Flow Control must go).
function isotpPhysicalIdFor(rid, isExt) {
  return isExt ? (0x18DA0000 | ((rid & 0xFF) << 8) | 0xF1) : (rid - 8);
}

// Decode an ISO 15765-2 STmin byte into a millisecond gap. 0x00–0x7F = that many ms; 0xF1–0xF9 =
// 100–900 µs (sub-ms; floored to 1 ms since setTimeout can't do better); all else reserved → 127 ms.
function isotpStminToMs(b) {
  if (b <= 0x7F) return b;
  if (b >= 0xF1 && b <= 0xF9) return 1;
  return 127;
}

// Send queued CF frames, pacing by the RECEIVER-dictated BlockSize/STmin from its Flow Control
// (ISO 15765-2: the sender must honor the FC params). bs/stminMs come from the ECU's FC frame;
// when absent (short FC) we fall back to our own configured values.
async function isotpFlushCFs(cfg, fc) {
  const run = isotpCfRun = { paused:false, resume:null };
  let count = 0;
  while (run === isotpCfRun && isotpTxQueue.length) {
    // WAIT may arrive during a write or STmin. Finish that delay before
    // adopting any new grant. Without a grant the WAIT timer stays armed.
    if (run.paused) {
      if (!run.resume) { isotpCfRun = null; return; }
      fc = run.resume;
      run.paused = false;
      run.resume = null;
      count = 0;
    }
    await isotpTxCan(isotpTxQueue.shift(), cfg);
    if (run !== isotpCfRun) return;
    count++;
    const bs = fc.bs ?? cfg.blockSize;
    if (!isotpTxQueue.length || (bs && count >= bs && !run.paused)) break;
    const gap = fc.stmin == null ? cfg.stminMs : isotpStminToMs(fc.stmin);
    if (gap > 0) await new Promise(resolve => setTimeout(resolve, gap));
  }
  if (run !== isotpCfRun) return;
  isotpCfRun = null;
  isotpArmTimer(); // wait for the next block grant or the response
}

function isotpArmTimer() {
  if (isotpTimer) clearTimeout(isotpTimer);
  isotpTimer = setTimeout(() => {
    isotpTimer = null;
    if (isotpFuncMode) { isotpFuncFinalize(); return; }
    const el = isotpPendingEl;
    isotpCancelAll(); isotpPendingEl = null;
    if (el) isotpMarkTimeout(el);
  }, ISOTP_TIMEOUT);
}

// A CAN write in a send / CF flush failed: end the transaction with an error. Left alone it sits on
// "waiting…" with no timer armed, and every RX frame keeps paying for isotpIngestFrame's slow path.
// `epoch` is the isotpEpoch the send started under - a later transaction is not this failure's to end.
function isotpTxFailed(e, epoch) {
  if (epoch !== isotpEpoch) return;
  log(`ISO-TP send failed: ${e && e.message}`, 'err');
  const el = isotpPendingEl;
  isotpCancelAll(); isotpPendingEl = null;
  if (el) isotpMarkError(el, `send failed: ${e && e.message}`);
}

function isotpCancelAll() {
  if (isotpTimer) { clearTimeout(isotpTimer); isotpTimer = null; }
  isotpRxState  = null;
  isotpTxQueue  = [];
  isotpCfRun = null;
  isotpRxMap.clear();
  isotpFuncMode = false;
  isotpEpoch.abort();
  isotpEpoch = new AbortController();
  // NOTE: obdCapture is intentionally NOT cleared here - the success path calls isotpCancelAll()
  // *before* isotpMarkDone(), which needs the poll identity. Cancellation uses obdCancelPoll().
}

// ── RX state machine ─────────────────────────────────────────────────────────
// Called from ingestFrame() for every received CAN frame. Fast early-exit when
// there is no pending request, so there is no performance impact on normal use.
// Decode the ISO-TP PCI of a received frame into a structured descriptor (pure; no state).
// Returns null for a truncated address or data frame, else { kind, off, … } where
// kind ∈ 'sf' | 'ff' | 'cf' | 'fc' | 'unknown'. Shared by physical + functional RX.
function isotpDecodePci(d, addrMode) {
  const off = addrMode === 'extended' ? 1 : 0;
  if (d.length <= off) return null;
  const pciHi = (d[off] >> 4) & 0x0F;
  if (pciHi === 0) {
    const len     = d[off] & 0x0F;
    if (d.length < off + 1 + len) return null;
    const payload = d.slice(off + 1, off + 1 + len);
    // NRC 0x78 - ResponsePending
    return { kind: 'sf', off, payload, pending: payload.length >= 3 && payload[0] === 0x7F && payload[2] === 0x78 };
  }
  if ((pciHi === 1 || pciHi === 2) && d.length < off + 2) return null;
  if (pciHi === 1) return { kind: 'ff', off, totalLen: ((d[off] & 0x0F) << 8) | d[off + 1], data: [...d.slice(off + 2)] };
  if (pciHi === 2) return { kind: 'cf', off, seq: d[off] & 0x0F, data: d.slice(off + 1) };
  if (pciHi === 3) return { kind: 'fc', off, fs: d[off] & 0x0F, bs: d[off + 1], stmin: d[off + 2] }; // bs/stmin undefined on a short FC → caller falls back to cfg
  return { kind: 'unknown', off };
}

// Append a CF descriptor to a reassembly state ({ totalLen, data, seqExpected, cfRxCount }).
// Returns 'seqError' (drop), 'complete' (data ≥ totalLen), or 'continue'. cfRxCount tracks how
// many CFs have arrived in the current block so the caller knows when to send the next FC.
function isotpAppendCf(st, pci) {
  if (pci.seq !== st.seqExpected) return 'seqError';
  st.seqExpected = (st.seqExpected + 1) & 0x0F;
  st.data.push(...pci.data);
  st.cfRxCount++;
  return st.data.length >= st.totalLen ? 'complete' : 'continue';
}

function isotpIngestFrame(frame) {
  if (!isotpPendingEl && !isotpRxState && isotpTxQueue.length === 0 && isotpRxMap.size === 0) return;
  const cfg = isotpCfg();
  if (isotpFuncMode) { isotpIngestFunctional(frame, cfg); return; }
  if (isNaN(cfg.rxId) || frame.id !== cfg.rxId || frame.isExt !== cfg.isExt) return;

  const pci = isotpDecodePci(frame.data, cfg.addrMode);
  if (!pci) return;

  // Probe and watch request one short Mode 01 PID. A delayed answer for a
  // different PID must not complete this poll or restart its timeout.
  if (obdCapture) {
    if (pci.kind !== 'sf') return;
    const [sid, pid] = pci.payload;
    if (!(sid === 0x41 && pid === obdCapture.pid) && !(sid === 0x7F && pid === 0x01)) return;
  }
  if (pci.kind === 'sf') {
    // ── Single Frame response ─────────────────────────────────────────────
    if (pci.pending) { // ResponsePending: annotate entry, reset timer, keep waiting
      if (isotpPendingEl) isotpAddPendingNote(isotpPendingEl, pci.payload);
      isotpArmTimer();
      return;
    }
    const el = isotpPendingEl;
    isotpCancelAll(); isotpPendingEl = null;
    if (el) isotpMarkDone(el, pci.payload);

  } else if (pci.kind === 'ff') {
    // ── First Frame response ──────────────────────────────────────────────
    // A malformed FF whose own payload already covers the declared length needs no CFs - complete
    // now instead of arming RX state and sending an FC, then waiting for a CF that never arrives.
    if (pci.data.length >= pci.totalLen) {
      const el = isotpPendingEl;
      isotpCancelAll(); isotpPendingEl = null;
      if (el) isotpMarkDone(el, pci.data.slice(0, pci.totalLen));
      return;
    }
    isotpRxState = { totalLen: pci.totalLen, data: pci.data, seqExpected: 1, cfRxCount: 0 };
    isotpSendFC(cfg);
    isotpArmTimer();

  } else if (pci.kind === 'cf') {
    // ── Consecutive Frame response ────────────────────────────────────────
    if (!isotpRxState) return;
    const r = isotpAppendCf(isotpRxState, pci);
    if (r === 'seqError') {
      const el = isotpPendingEl;
      isotpCancelAll(); isotpPendingEl = null;
      if (el) isotpMarkError(el, 'CF sequence error');
      return;
    }
    if (r === 'complete') {
      const payload = isotpRxState.data.slice(0, isotpRxState.totalLen);
      const el      = isotpPendingEl;
      isotpCancelAll(); isotpPendingEl = null;
      if (el) isotpMarkDone(el, payload);
    } else if (cfg.blockSize > 0 && isotpRxState.cfRxCount >= cfg.blockSize) {
      // Block exhausted - send the next FC so ECU continues sending CFs
      isotpRxState.cfRxCount = 0;
      isotpSendFC(cfg);
      isotpArmTimer();     // restart N_Cr timeout waiting for next CF
    } else {
      isotpArmTimer(); // reset N_Cr timeout
    }

  } else if (pci.kind === 'fc') {
    // ── Flow Control (ECU → tester, for our multi-frame request) ──────────
    if (pci.fs === 0 && isotpTxQueue.length > 0) { // CTS - clear to send
      if (isotpTimer) { clearTimeout(isotpTimer); isotpTimer = null; }
      if (isotpCfRun) {
        // Duplicate CTS must not start a concurrent drain or replace a grant.
        if (isotpCfRun.paused && !isotpCfRun.resume) isotpCfRun.resume = pci;
        return;
      }
      const epoch = isotpEpoch;
      isotpFlushCFs(cfg, pci).catch(e => isotpTxFailed(e, epoch));
    } else if (pci.fs === 1 && isotpTxQueue.length > 0) { // Wait - ECU asks us to pause; hold CFs and re-arm N_Bs to await the next FC
      if (isotpCfRun) {
        isotpCfRun.paused = true;
        isotpCfRun.resume = null;
      }
      isotpArmTimer();
    } else if (pci.fs === 2) { // Overflow - ECU can't buffer our message; abort rather than time out
      const el = isotpPendingEl;
      isotpCancelAll(); isotpPendingEl = null;
      if (el) isotpMarkError(el, 'flow control: overflow - ECU cannot buffer the message');
    }
  }
}

// ── Functional-addressing RX (multiple ECUs, keyed per responder) ─────────────
// Active only while isotpFuncMode is true (a manual send to 0x7DF / 0x18DB33F1).
// Each responder gets its own reassembly state; the window stays open (rearming the
// timer) until ISOTP_TIMEOUT of silence, then isotpFuncFinalize() closes the entry.
function isotpIngestFunctional(frame, cfg) {
  if (!isotpIsResponder(frame.id, frame.isExt, cfg)) return;
  const pci = isotpDecodePci(frame.data, cfg.addrMode);
  if (!pci) return;
  const rid = frame.id;

  if (pci.kind === 'sf') {
    // ── Single Frame from this ECU ────────────────────────────────────────────
    if (pci.pending) {
      if (isotpPendingEl) isotpFuncAppendResponse(isotpPendingEl, rid, pci.payload, { pending: true });
      isotpArmTimer();
      return;
    }
    if (isotpPendingEl) isotpFuncAppendResponse(isotpPendingEl, rid, pci.payload);
    isotpFuncCount++;
    isotpArmTimer();

  } else if (pci.kind === 'ff') {
    // ── First Frame from this ECU - start its own reassembly, FC to its physical ID
    isotpRxMap.set(rid, { totalLen: pci.totalLen, data: pci.data, seqExpected: 1, cfRxCount: 0 });
    isotpSendFC(cfg, rid);
    isotpArmTimer();

  } else if (pci.kind === 'cf') {
    // ── Consecutive Frame from this ECU ───────────────────────────────────────
    const st = isotpRxMap.get(rid);
    if (!st) return;
    const r = isotpAppendCf(st, pci);
    if (r === 'seqError') {
      isotpRxMap.delete(rid);
      if (isotpPendingEl) isotpFuncAppendResponse(isotpPendingEl, rid, null, { error: 'CF sequence error' });
      isotpArmTimer();
      return;
    }
    if (r === 'complete') {
      const payload = st.data.slice(0, st.totalLen);
      isotpRxMap.delete(rid);
      if (isotpPendingEl) isotpFuncAppendResponse(isotpPendingEl, rid, payload);
      isotpFuncCount++;
      isotpArmTimer();
    } else if (cfg.blockSize > 0 && st.cfRxCount >= cfg.blockSize) {
      st.cfRxCount = 0;
      isotpSendFC(cfg, rid);
      isotpArmTimer();
    } else {
      isotpArmTimer();
    }
  }
  // 'fc' / 'unknown' are not expected - functional requests are Single Frame only.
}

// Close the functional collection window: mark any incomplete responders, replace the
// "listening…" line with a summary (or fall back to the normal timeout if nobody answered).
function isotpFuncFinalize() {
  const el = isotpPendingEl;
  for (const rid of isotpRxMap.keys()) {
    if (el) isotpFuncAppendResponse(el, rid, null, { error: 'incomplete - timeout' });
  }
  const seen = isotpFuncCount;
  isotpCancelAll();
  isotpPendingEl = null;
  if (!el) return;
  const wt = el.querySelector('.isotp-rx-waiting');
  if (seen === 0) {
    if (wt) { wt.style.fontStyle = 'normal'; wt.innerHTML = `<span style="min-width:22px;flex-shrink:0"></span><span style="color:var(--red)">no response - timeout (${ISOTP_TIMEOUT} ms)</span>`; }
    el.style.borderLeftColor = 'var(--red)';
    isotpShowTimeoutBanner();
  } else {
    if (wt) wt.remove();
    el.style.borderLeftColor = 'var(--green)';
  }
}

// Append one ECU's decoded response as a tagged sub-row under the request entry.
function isotpFuncAppendResponse(wrap, rid, payload, opts) {
  opts = opts || {};
  if (!wrap.isConnected) return;
  const rx = wrap.querySelector('.isotp-rx');
  const wt = wrap.querySelector('.isotp-rx-waiting');
  const idHex = rid.toString(16).toUpperCase().padStart(rid > 0x7FF ? 8 : 3, '0');
  const div = document.createElement('div');
  div.style.cssText = 'margin-bottom:4px';
  if (opts.error) {
    div.innerHTML =
      `<div style="display:flex;gap:8px;align-items:baseline;font-size:var(--fs-m)">` +
        `<span class="isotp-ecu-tag">${escHtml(idHex)}</span>` +
        `<span style="color:var(--red)">${escHtml(opts.error)}</span></div>`;
  } else if (opts.pending) {
    const hex = payload.map(b => b.toString(16).toUpperCase().padStart(2,'0')).join(' ');
    div.innerHTML =
      `<div style="display:flex;gap:8px;align-items:baseline;font-size:var(--fs-m)">` +
        `<span class="isotp-ecu-tag">${escHtml(idHex)}</span>` +
        `<span style="color:var(--amber)">${escHtml(hex)}</span>` +
        `<span style="color:var(--amber);font-family:var(--sans);font-size:var(--fs-s)">Response Pending</span></div>`;
  } else {
    const id  = 'u' + (isotpEntrySeq++) + 'f';
    const hex = payload.map(b => b.toString(16).toUpperCase().padStart(2,'0')).join(' ');
    const isNeg = payload[0] === 0x7F;
    const color = isNeg ? 'var(--red)' : 'var(--green)';
    const dec = udsSection(decodePayload(payload), id);
    div.innerHTML =
      `<div style="display:flex;gap:8px;align-items:baseline;font-size:var(--fs-m)">` +
        `<span class="isotp-ecu-tag">${escHtml(idHex)}</span>` +
        `<span style="color:${color};letter-spacing:0.05em;word-break:break-all">${escHtml(hex)}</span></div>` +
      (dec ? `<div style="padding-left:34px">${dec}</div>` : '');
    // Explainer link follows the RX-ID-prioritized responder only (a broadcast yields many).
    if (rid === isotpCfg().rxId) {
      const btn = wrap.querySelector('.isotp-explainer-btn');
      if (btn) btn.href = isotpExplainerUrl(wrap.dataset.txHex || '', hex);
    }
  }
  if (wt) rx.insertBefore(div, wt); else rx.appendChild(div);
  document.getElementById('isotpLog').scrollTop = document.getElementById('isotpLog').scrollHeight;
}

// ── OBD-II / UDS / KWP2000 parsers + tables → diag-parse.js ───────────────────
// Extracted to diag-parse.js (loaded immediately before this file). It defines the
// decoders and reference tables - OBD_MODE/OBD_PID*, UDS_*, KWP_*, obdDecode,
// udsDecode*, kwpDecode, decodePayload, udsSection/udsToggle, etc. - all globals,
// available here at call time. The DIAG-MODE palettes below (KWP_PALETTE /
// UDS_PALETTE) read those tables at eval time, which is why diag-parse.js loads first.

// ── DOM helpers ───────────────────────────────────────────────────────────────
// Keyed table rows, for tables that refresh several times a second (J1939, the stacked protocol
// logs, DroneCAN). Rebuilding a table with innerHTML makes new <tr>s every time, which restarts the
// hover fade (flicker), splits a click whose mousedown and mouseup land on different nodes, and
// wipes any text selection. These reuse one <tr> per key and write a cell only when its HTML changed.
let keyedHeldEl = null;   // element under a held pointer button; rows don't move/appear/vanish under it
document.addEventListener('pointerdown', e => { keyedHeldEl = e.target; }, true);
document.addEventListener('pointerup', () => { keyedHeldEl = null; }, true);
document.addEventListener('pointercancel', () => { keyedHeldEl = null; }, true);
window.addEventListener('blur', () => { keyedHeldEl = null; });   // pointerup can land in another window or an iframe

// innerHTML, written only when the string differs from the last one written here.
function setHtmlIfChanged(el, html) {
  if (el._html === html) return false;
  el.innerHTML = html;
  el._html = html;
  return true;
}

// cell spec: an HTML string, or { html, lead?, cls?, style?, title?, span? }. `lead` is HTML for a
// leading element kept apart from `html` (e.g. a ⊞ link before a ticking "2.1s ago"), so the
// timestamp can change every tick without replacing the link under the pointer.
function keyedCell(td, spec) {
  const s = (spec !== null && typeof spec === 'object') ? spec : { html: spec };
  const html = s.html == null ? '' : String(s.html);
  if (s.lead != null) {
    if (!td._lead) {
      td.textContent = ''; td._html = undefined;
      td._lead = td.appendChild(document.createElement('span'));
      td.appendChild(document.createTextNode(' '));
      td._body = td.appendChild(document.createElement('span'));
    }
    setHtmlIfChanged(td._lead, String(s.lead));
    setHtmlIfChanged(td._body, html);
  } else {
    if (td._lead) { td._lead = td._body = null; td._html = undefined; }
    setHtmlIfChanged(td, html);
  }
  const span = s.span || 1;
  if (td.colSpan !== span) td.colSpan = span;
  const cls = s.cls || '';
  if (td.className !== cls) td.className = cls;
  const st = s.style || '';
  if (td._style !== st) { td.style.cssText = st; td._style = st; }
  const ti = s.title || '';
  if (td.title !== ti) td.title = ti;
}

// Reconcile tbody's rows with items. rowOf(item, i) -> { cls?, style?, title?, data?: {k: v}, cells: [cell spec] }.
// Rows are created/removed only for keys that appear/vanish and moved only when out of place. While a
// pointer button is held inside the table, existing rows still update in place but nothing is
// inserted, removed or moved (so a click cannot be split); returns false then, and the caller's next
// render (they all tick at least 1×/s) catches up.
function renderKeyedRows(tbody, items, keyOf, rowOf) {
  const rows = tbody._keyed || (tbody._keyed = new Map());
  const table = tbody.closest('table') || tbody;
  const hold = !!(keyedHeldEl && table.contains(keyedHeldEl));
  const seen = new Set();
  const keys = items.map((it, i) => {
    let k = String(keyOf(it, i));
    if (seen.has(k)) { let n = 2; while (seen.has(k + '#' + n)) n++; k += '#' + n; }   // duplicate keys stay distinct
    seen.add(k);
    return k;
  });
  if (!hold) for (const [k, tr] of rows) if (!seen.has(k)) { tr.remove(); rows.delete(k); }
  let pos = 0;
  for (let i = 0; i < items.length; i++) {
    let tr = rows.get(keys[i]);
    if (!tr) {
      if (hold) continue;
      tr = document.createElement('tr');
      rows.set(keys[i], tr);
    }
    const spec = rowOf(items[i], i);
    const cls = spec.cls || '';
    if (tr.className !== cls) tr.className = cls;
    const st = spec.style || '';
    if (tr._style !== st) { tr.style.cssText = st; tr._style = st; }
    const ti = spec.title || '';
    if (tr.title !== ti) tr.title = ti;
    if (spec.data) for (const d in spec.data) { const v = String(spec.data[d]); if (tr.dataset[d] !== v) tr.dataset[d] = v; }
    const cells = spec.cells;
    while (tr.cells.length < cells.length) tr.insertCell();
    while (tr.cells.length > cells.length) tr.deleteCell(-1);
    for (let c = 0; c < cells.length; c++) keyedCell(tr.cells[c], cells[c]);
    if (!hold) {
      if (tbody.children[pos] !== tr) tbody.insertBefore(tr, tbody.children[pos] || null);
      pos++;
    }
  }
  return !hold;
}

// A container that shows either cfg.emptyHtml or one table: the <table><thead><tbody> shell is built
// once and its rows reconciled with renderKeyedRows. cfg: { tableClass, theadHtml?, emptyHtml? }.
function renderKeyedTable(el, cfg, items, keyOf, rowOf) {
  if (!items.length) { el._keyedTbody = null; setHtmlIfChanged(el, cfg.emptyHtml || ''); return null; }
  let tb = el._keyedTbody;
  if (!tb || !el.contains(tb)) {
    el.innerHTML = el._html = `<table class="${cfg.tableClass || ''}"><thead>${cfg.theadHtml || ''}</thead><tbody></tbody></table>`;
    tb = el._keyedTbody = el.querySelector('tbody');
  }
  renderKeyedRows(tb, items, keyOf, rowOf);
  return tb;
}
window.setHtmlIfChanged = setHtmlIfChanged;
window.renderKeyedRows  = renderKeyedRows;
window.renderKeyedTable = renderKeyedTable;

// ISO-TP buttons gain data-seecan-seq once the first frame is recorded.
// Stacked logs keep the capture sequence on the row so merging frames preserves the link node.
document.addEventListener('click', e => {
  const a = e.target.closest && e.target.closest('[data-seecan]');
  if (!a) return;
  e.preventDefault();
  if (a.disabled) return;
  const target = a.closest('[data-seecan-seq]');
  if (target) jumpToDumpEntry(+target.dataset.seecanSeq);
});

function isotpTs() {
  const n = new Date();
  return `${String(n.getHours()).padStart(2,'0')}:${String(n.getMinutes()).padStart(2,'0')}:${String(n.getSeconds()).padStart(2,'0')}.${String(n.getMilliseconds()).padStart(3,'0')}`;
}

function isotpExplainerUrl(txHex, rxHex) {
  const p = new URLSearchParams({
    txId:      document.getElementById('isotpTxId').value.trim(),
    rxId:      document.getElementById('isotpRxId').value.trim(),
    canType:   document.getElementById('isotpCanType').value,
    addrMode:  document.getElementById('isotpAddrMode').value,
    addrByte:  document.getElementById('isotpAddrByte').value.trim(),
    testerBlockSize: document.getElementById('isotpBlockSize').value.trim().toUpperCase().padStart(2,'0'),
    testerStmin:     document.getElementById('isotpStmin').value.trim().toUpperCase().padStart(2,'0'),
    testerPadding:   document.getElementById('isotpPadding').value.trim(),
    theme:     document.body.classList.contains('light') ? 'light' : 'dark',
    reqPayload: txHex,
  });
  if (rxHex) p.set('respPayload', rxHex);
  return 'explainers/isotp-explainer.html?' + p.toString();
}

function isotpAppendEntry(payload) {
  const log  = document.getElementById('isotpLog');
  const id   = 'u' + (isotpEntrySeq++);
  const hex  = payload.map(b => b.toString(16).toUpperCase().padStart(2,'0')).join(' ');
  const txD  = udsSection(decodePayload(payload), id + 't');
  const wrap = document.createElement('div');
  wrap.dataset.entryId = id;
  wrap.dataset.txHex   = hex;
  wrap.style.cssText = 'margin-bottom:14px;border-left:2px solid var(--border2);padding-left:10px;transition:border-color 0.3s';
  wrap.innerHTML =
    `<div style="display:flex;gap:10px;align-items:baseline;margin-bottom:2px">` +
      `<span style="color:var(--amber);font-weight:700;font-size:var(--fs-s);min-width:22px;flex-shrink:0">TX</span>` +
      `<span style="color:var(--text);letter-spacing:0.05em;word-break:break-all;font-size:var(--fs-m)">${escHtml(hex)}</span>` +
      `<span style="color:var(--text3);font-size:var(--fs-s);margin-left:auto;white-space:nowrap;padding-left:12px">${isotpTs()}</span>` +
      `<button type="button" data-seecan="" disabled` +
        ` style="font-size:var(--fs-s);color:var(--blue);background:none;border:none;cursor:pointer;white-space:nowrap;padding-left:8px;flex-shrink:0"` +
        ` title="Jump to this exchange in the Traffic Dump (pauses auto-scroll)">⊞ See CAN Traffic</button>` +
      `<a class="isotp-explainer-btn" href="${isotpExplainerUrl(hex, '')}" target="_blank"` +
        ` style="font-size:var(--fs-s);color:var(--blue);text-decoration:none;white-space:nowrap;padding-left:8px;flex-shrink:0"` +
        ` title="Open in ISO-TP Explainer">↗ See ISO-TP traffic</a>` +
    `</div>` +
    (txD ? `<div style="padding-left:30px;margin-bottom:4px">${txD}</div>` : '') +
    `<div class="isotp-rx">` +
      `<div class="isotp-rx-waiting" style="display:flex;gap:10px;align-items:center;color:var(--text2);font-style:italic;font-size:var(--fs-s)">` +
        `<span style="min-width:22px;flex-shrink:0"></span><span>waiting…</span>` +
      `</div>` +
    `</div>`;
  log.appendChild(wrap);
  log.scrollTop = log.scrollHeight;
  return wrap;
}

function isotpAddPendingNote(wrap, payload) {
  if (!wrap.isConnected) return;
  const rx  = wrap.querySelector('.isotp-rx');
  const wt  = wrap.querySelector('.isotp-rx-waiting');
  const hex = payload.map(b => b.toString(16).toUpperCase().padStart(2,'0')).join(' ');
  const div = document.createElement('div');
  div.style.cssText = 'display:flex;gap:10px;align-items:baseline;margin-bottom:3px;font-size:var(--fs-m)';
  div.innerHTML =
    `<span style="color:var(--amber);font-weight:700;font-size:var(--fs-s);min-width:22px;flex-shrink:0">RX</span>` +
    `<span style="color:var(--amber);letter-spacing:0.05em">${escHtml(hex)}</span>` +
    `<span style="color:var(--amber);font-family:var(--sans);font-size:var(--fs-s);margin-left:8px">Response Pending - ECU still processing</span>`;
  rx.insertBefore(div, wt);
  document.getElementById('isotpLog').scrollTop = document.getElementById('isotpLog').scrollHeight;
}

function isotpMarkDone(wrap, payload) {
  obdCompletePoll(payload);
  if (!wrap.isConnected) return;
  const id    = (wrap.dataset.entryId || 'u0') + 'r';
  const rx    = wrap.querySelector('.isotp-rx');
  const wt    = wrap.querySelector('.isotp-rx-waiting');
  const isNeg = payload[0] === 0x7F;
  const color = isNeg ? 'var(--red)' : 'var(--green)';
  const hex   = payload.map(b => b.toString(16).toUpperCase().padStart(2,'0')).join(' ');
  const rxD   = udsSection(decodePayload(payload), id);
  const el    = document.createElement('div');
  el.innerHTML =
    `<div style="display:flex;gap:10px;align-items:baseline;margin-bottom:2px;font-size:var(--fs-m)">` +
      `<span style="color:${color};font-weight:700;font-size:var(--fs-s);min-width:22px;flex-shrink:0">RX</span>` +
      `<span style="color:${color};letter-spacing:0.05em;word-break:break-all">${escHtml(hex)}</span>` +
    `</div>` +
    (rxD ? `<div style="padding-left:30px">${rxD}</div>` : '');
  if (wt) rx.replaceChild(el, wt); else rx.appendChild(el);
  wrap.style.borderLeftColor = isNeg ? 'var(--red)' : 'var(--green)';
  // Update the explainer link to include both TX and RX payloads
  const btn = wrap.querySelector('.isotp-explainer-btn');
  if (btn) btn.href = isotpExplainerUrl(wrap.dataset.txHex || '', hex);
  document.getElementById('isotpLog').scrollTop = document.getElementById('isotpLog').scrollHeight;
}

function isotpMarkTimeout(wrap) {
  obdCompletePoll(null);
  if (!wrap.isConnected) return;
  const wt = wrap.querySelector('.isotp-rx-waiting');
  if (wt) { wt.style.fontStyle='normal'; wt.innerHTML=`<span style="min-width:22px;flex-shrink:0"></span><span style="color:var(--red)">no response - timeout (${ISOTP_TIMEOUT} ms)</span>`; }
  wrap.style.borderLeftColor = 'var(--red)';
  isotpShowTimeoutBanner();
}

function isotpShowTimeoutBanner() {
  const log = document.getElementById('isotpLog');
  if (log.querySelector('.isotp-timeout-banner')) return; // already shown
  const el = document.createElement('div');
  el.className = 'isotp-timeout-banner';
  el.style.cssText = 'position:sticky;top:0;z-index:10;display:flex;align-items:center;gap:10px;'
    + 'background:var(--bg2);border:1px solid var(--red);border-radius:0;'
    + 'padding:7px 12px;margin-bottom:10px;font-size:var(--fs-s);color:var(--red)';
  el.innerHTML =
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14" style="flex-shrink:0"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>` +
    `<span style="flex:1">No response received - the ECU did not reply within ${ISOTP_TIMEOUT} ms. Check IDs, addressing mode, and that the bus is not paused.</span>` +
    `<button onclick="clearIsotpLog()" style="background:var(--red);border:none;color:#fff;border-radius:0;padding:3px 9px;font-size:var(--fs-s);cursor:pointer;font-family:var(--sans);white-space:nowrap">Clear</button>` +
    `<button onclick="this.closest('.isotp-timeout-banner').remove()" style="background:transparent;border:1px solid var(--red);color:var(--red);border-radius:0;padding:3px 7px;font-size:var(--fs-s);cursor:pointer;font-family:var(--sans)">✕</button>`;
  log.insertBefore(el, log.firstChild);
}

function isotpMarkError(wrap, reason) {
  obdCompletePoll(null);
  if (!wrap.isConnected) return;
  const wt = wrap.querySelector('.isotp-rx-waiting');
  if (wt) { wt.style.fontStyle='normal'; wt.innerHTML=`<span style="min-width:22px;flex-shrink:0"></span><span style="color:var(--red)">error - ${escHtml(reason)}</span>`; }
  wrap.style.borderLeftColor = 'var(--red)';
}

function isotpLogWarn(msg) {
  const log = document.getElementById('isotpLog');
  const el  = document.createElement('div');
  el.style.cssText = 'color:var(--red);margin-bottom:6px;font-family:var(--sans);font-size:var(--fs-s)';
  el.textContent = '⚠ ' + msg;
  log.appendChild(el);
  log.scrollTop = log.scrollHeight;
}

function clearIsotpLog() {
  obdStopPolling('cleared');
  document.getElementById('isotpLog').innerHTML = '';
  isotpCancelAll();
  isotpPendingEl = null;
}

function isotpFmtHex(el) {
  const clean = el.value.replace(/\s+/g, '');
  if (clean) el.value = clean.match(/.{1,2}/g).join(' ').toUpperCase();
}

function isotpDecodeStmin(hexStr) {
  const v = Math.max(0, Math.min(0xFF, parseInt(hexStr, 16) || 0));
  if (v <= 0x7F) return { raw: v, ms: v,        label: v + ' ms' };
  if (v >= 0xF1 && v <= 0xF9) { const us = (v - 0xF0) * 100; return { raw: v, ms: us / 1000, label: us + ' µs' }; }
  return { raw: v, ms: 127, label: 'reserved (→ 127 ms)' };   // ISO 15765-2: a sender uses 127 ms (= isotpStminToMs)
}

function isotpValidateHex2(id) {
  const el = document.getElementById(id);
  const valid = /^[0-9A-Fa-f]{0,2}$/.test(el.value.trim()) && el.value.trim().length > 0;
  el.classList.toggle('invalid', !valid);
  return valid;
}

function isotpUpdateStminLabel() {
  const el = document.getElementById('isotpStmin');
  const val = el.value.trim();
  const valid = /^[0-9A-Fa-f]{1,2}$/.test(val);
  el.classList.toggle('invalid', !valid);
  const lbl = document.getElementById('isotpStminLabel');
  if (!valid) { lbl.textContent = 'invalid'; lbl.style.color = 'var(--red)'; return; }
  const d = isotpDecodeStmin(val);
  lbl.textContent = d.label + (d.label.includes('reserved') ? ' ⚠' : '');
  lbl.style.color = d.label.includes('reserved') ? 'var(--amber)' : 'var(--text2)';
}

function isotpAddrModeChanged() {
  const ext = document.getElementById('isotpAddrMode').value === 'extended';
  document.getElementById('isotpAddrByteWrap').style.display = ext ? 'flex' : 'none';
}

// Clamp the Tx/Rx ID fields to range/width (red when empty) and flag a broadcast Tx (orange Rx + hint).
function isotpIdInput() {
  const txEl = document.getElementById('isotpTxId');
  const rxEl = document.getElementById('isotpRxId');
  const isExt = document.getElementById('isotpCanType').value === 'ext';
  const txId = clampIdInput(txEl, isExt);
  clampIdInput(rxEl, isExt);
  const broadcast = txEl.value !== '' && ((!isExt && txId === 0x7DF) || (isExt && txId === 0x18DB33F1));
  rxEl.classList.toggle('isotp-broadcast', broadcast && rxEl.value !== '' && !rxEl.classList.contains('invalid'));
  document.getElementById('isotpBroadcastHint').style.display = broadcast ? 'inline-flex' : 'none';
  // Remember the active mode's IDs while they're valid (per-field). An emptied field is
  // never written here, so switching away discards it and the last valid value survives.
  const mem = isotpModeIds[obdProtoMode];
  if (txEl.value !== '') mem.tx = txEl.value;
  if (rxEl.value !== '') mem.rx = rxEl.value;
}

// Warn when switching to/from KWP with a populated log (the decodes above won't match).
function isotpProtoSwitchWarn() {
  const log = document.getElementById('isotpLog');
  if (log.querySelector('.isotp-proto-warn')) return;
  const el = document.createElement('div');
  el.className = 'isotp-proto-warn';
  el.style.cssText = 'display:flex;align-items:center;gap:10px;background:var(--bg2);'
    + 'border:1px solid var(--amber);border-radius:0;padding:7px 12px;margin-bottom:10px;'
    + 'font-size:var(--fs-s);color:var(--amber)';
  el.innerHTML =
    `<span style="flex:1">⚠ Protocol switched - earlier entries above were decoded under a different protocol and may read incorrectly.</span>` +
    `<button onclick="clearIsotpLog()" style="background:var(--amber);border:none;color:#000;border-radius:0;padding:3px 9px;font-size:var(--fs-s);cursor:pointer;font-family:var(--sans);white-space:nowrap">Clear</button>` +
    `<button onclick="this.closest('.isotp-proto-warn').remove()" style="background:transparent;border:1px solid var(--amber);color:var(--amber);border-radius:0;padding:3px 7px;font-size:var(--fs-s);cursor:pointer;font-family:var(--sans)">✕</button>`;
  log.insertBefore(el, log.firstChild);
}

function jumpToDumpEntry(seq) {
  const idx = seq - (dumpLog.pushed - dumpLog.size);
  if (!Number.isInteger(idx) || idx < 0 || idx >= dumpLog.size)
    return showToast('This frame is no longer in the Traffic Dump.', 'warn');
  const entry = dumpLog.get(idx);
  if (!applyFilter(entry, getFilter()))
    return showToast('The current filters hide this frame. Adjust the filters and try again.', 'warn');

  if (!dumpScrollLocked) toggleDumpScroll();
  switchViewTab('dump'); // renderDump refreshes the filtered cache before we use it
  const row = dumpFilterCache ? dumpFilterCache.indexOf(entry) : idx;
  const wrap = document.getElementById('dumpWrap');
  wrap.scrollTop = Math.max(0, (row - 3) * DUMP_ROW_H);
  renderDump();
  flashEls(dumpRowEls.get(entry));
}

// ── Send ─────────────────────────────────────────────────────────────────────
async function isotpSend() {
  const input = document.getElementById('isotpInput');
  const raw   = input.value.trim();
  if (!raw) return;

  // Accept both "22 F1 90" and "22F190"
  let parts;
  const noSpaces = raw.replace(/\s+/g, '');
  if (raw.includes(' ')) {
    parts = raw.split(/\s+/).filter(Boolean);
  } else {
    if (noSpaces.length % 2 !== 0) { isotpLogWarn('Odd number of hex digits'); return; }
    parts = noSpaces.match(/.{2}/g) || [];
  }
  if (parts.some(p => !/^[0-9A-Fa-f]{1,2}$/.test(p))) { isotpLogWarn('Invalid hex'); return; }
  const payload = parts.map(p => parseInt(p.padStart(2,'0'), 16));
  // ISO-TP (15765-2) First Frame length is a 12-bit field; >4095 B silently truncates here (no
  // 2016 escape support). Reject rather than send a corrupted length.
  if (payload.length > 4095) { isotpLogWarn(`Payload too large (${payload.length} B) - ISO-TP max is 4095 B`); return; }

  const cfg = isotpCfg();
  if (isNaN(cfg.txId) || isNaN(cfg.rxId)) { isotpLogWarn('Invalid Tx/Rx ID'); return; }
  if (!window.txReady()) { isotpLogWarn(window.fuzzBusReady() ? 'Bus is listen-only' : 'Bus is not open'); return; }
  if (paused) { isotpLogWarn('Bus is paused - message will be sent but no response can be received while paused'); }

  // History
  if (raw !== isotpHistory[isotpHistory.length - 1]) isotpHistory.push(raw);
  isotpHistoryIdx = -1;
  input.value = '';

  // A manual request supersedes the probe sequence. A running watch can
  // resume its round-robin once the manual transaction finishes.
  obdProbeQueue = [];
  obdCancelPoll('superseded by manual request');
  obdMaybeStopPump();
  isotpCancelAll();
  isotpPendingEl = null;

  // Functional broadcast (0x7DF / 0x18DB33F1) → aggregate responses from every ECU.
  isotpFuncMode  = isotpIsFunctional(cfg);
  isotpFuncCount = 0;

  // Log TX entry (with UDS decode) and keep reference for inline RX update
  isotpPendingEl = isotpAppendEntry(payload);
  if (isotpFuncMode) {
    const wt = isotpPendingEl.querySelector('.isotp-rx-waiting span:last-child');
    if (wt) wt.textContent = 'listening for ECUs…';
  }

  const frames = isotpBuildFrames(payload, cfg);
  const epoch  = isotpEpoch;
  try { await isotpSendFirst(frames[0], cfg, isotpPendingEl); }
  catch (e) { isotpTxFailed(e, epoch); return; }
  if (epoch !== isotpEpoch) return;   // cancelled or replaced during the write (another send, a disconnect)
  if (frames.length === 1) {
    isotpArmTimer();
  } else {
    // Multi-frame request: FF sent above, wait for FC, then send CFs
    isotpTxQueue  = frames.slice(1);
    isotpArmTimer(); // waiting for FC from ECU
  }

  if (demoMode && !paused) demoIsoTpRespond(payload, cfg);
}

// ── OBD-II / SAE J1979 sub-mode (lives inside the ISO-TP/UDS tab) ──────────────
// Surfaces the existing obdDecode engine with one-click requests, a supported-PID
// probe, and a live polling dashboard. All TX rides the ISO-TP state machine, so
// requests serialize on the single in-flight transaction (isotpPendingEl).
let obdProtoMode = 'uds';      // 'uds' | 'obd' | 'kwp'
let obdInited    = false;      // palette/picker/watch DOM built once
let obdCapture = null;         // current Mode 01 poll {pid, watch}
let obdSupported = null;       // Set<pid> from last probe (null = not probed)
let obdProbeQueue = [];        // remaining probe blocks (0x00/0x20/0x40/0x60)
let obdWatch     = [];         // ordered Mode-01 PIDs being watched
let obdWatchOn   = false;
let obdWatchIdx  = 0;          // round-robin cursor
let obdWatchVals = new Map();  // pid -> display text
let obdPollMs    = 500;
let obdPumpTimer = null;

// Request palette - common one-click asks.
const OBD_PALETTE = [
  { label:'Engine RPM',     bytes:[0x01,0x0C] },
  { label:'Vehicle speed',  bytes:[0x01,0x0D] },
  { label:'Coolant',        bytes:[0x01,0x05] },
  { label:'Throttle',       bytes:[0x01,0x11] },
  { label:'MAF',            bytes:[0x01,0x10] },
  { label:'Fuel level',     bytes:[0x01,0x2F] },
  { label:'Monitors/MIL',   bytes:[0x01,0x01] },
  { label:'Stored DTCs',    bytes:[0x03] },
  { label:'Pending DTCs',   bytes:[0x07] },
  { label:'Permanent DTCs', bytes:[0x0A] },
  { label:'Clear DTCs',     bytes:[0x04], danger:true },
  { label:'VIN',            bytes:[0x09,0x02] },
  { label:'CalID',          bytes:[0x09,0x04] },
];
// Curated, watchable Mode-01 PIDs (short label).
const OBD_WATCHABLE = [
  [0x0C,'RPM'], [0x0D,'Speed'], [0x05,'Coolant'], [0x11,'Throttle'],
  [0x10,'MAF'], [0x2F,'Fuel level'], [0x0F,'Intake temp'], [0x04,'Engine load'],
  [0x42,'Voltage'], [0x0E,'Timing'], [0x0B,'MAP'], [0x46,'Ambient'],
];

function obdHex(bytes) { return bytes.map(b => b.toString(16).toUpperCase().padStart(2,'0')).join(' '); }
function obdBusReady() { return window.fuzzBusReady() && !document.getElementById('listenOnly').checked; }

// Toggle UDS <-> OBD sub-mode. On first entry to OBD, adopt OBD default IDs only if
// the fields still hold the UDS defaults (don't clobber a user's custom IDs).
// Briefly highlight a field so the user notices its value changed on a mode switch.
function isotpFlashField(el) {
  el.classList.remove('field-flash');
  void el.offsetWidth;            // restart the animation
  el.classList.add('field-flash');
  setTimeout(() => el.classList.remove('field-flash'), 1000);
}

// Per-mode remembered Tx/Rx IDs (last valid value), seeded with each protocol's defaults.
// Kept fresh by isotpIdInput(); switching modes loads the entering mode's pair.
const isotpModeIdDefaults = () => ({ uds:{tx:'7E1',rx:'7E9'}, obd:{tx:'7DF',rx:'7E9'}, kwp:{tx:'7E5',rx:'7ED'} });
let isotpModeIds = isotpModeIdDefaults();
function isotpSetProtoMode(mode) {
  const next = ['obd', 'kwp'].includes(mode) ? mode : 'uds';
  const prev = obdProtoMode;
  // Warn when crossing the KWP boundary with a populated log (decodes won't match).
  if ((obdProtoMode === 'kwp') !== (next === 'kwp') &&
      document.getElementById('isotpLog').children.length > 0) {
    isotpProtoSwitchWarn();
  }
  if (prev === 'obd' && next !== prev) obdStopPolling('protocol changed', true);
  obdProtoMode = next;
  // Load the entering mode's remembered IDs (last valid, or its default). A cleared/invalid
  // field in the leaving mode was never remembered, so it's discarded - not carried over.
  if (prev !== next) {
    const tx = document.getElementById('isotpTxId'), rx = document.getElementById('isotpRxId');
    const m = isotpModeIds[next];
    if (tx.value.trim().toUpperCase() !== m.tx) { tx.value = m.tx; isotpFlashField(tx); }
    if (rx.value.trim().toUpperCase() !== m.rx) { rx.value = m.rx; isotpFlashField(rx); }
  }
  document.getElementById('isotpModeUds').classList.toggle('active', obdProtoMode === 'uds');
  document.getElementById('isotpModeObd').classList.toggle('active', obdProtoMode === 'obd');
  document.getElementById('isotpModeKwp').classList.toggle('active', obdProtoMode === 'kwp');
  document.getElementById('obdWrap').style.display = obdProtoMode === 'obd' ? 'flex' : 'none';
  document.getElementById('kwpWrap').style.display = obdProtoMode === 'kwp' ? 'flex' : 'none';
  document.getElementById('udsWrap').style.display = obdProtoMode === 'uds' ? 'flex' : 'none';
  document.getElementById('isotpInputLabel').textContent =
    obdProtoMode === 'obd' ? 'OBD' : obdProtoMode === 'kwp' ? 'KWP' : 'UDS';
  // Per-mode example in the terminal input - match each protocol's own frame format.
  document.getElementById('isotpInput').placeholder =
    obdProtoMode === 'obd' ? '01 0C'
    : obdProtoMode === 'kwp' ? '21 F0'
    : '22 F1 84';
  // The bar's one learn link follows the protocol.
  const protoLink = document.getElementById('isotpProtoLearnLink');
  const protoInfo = obdProtoMode === 'obd' ? ['explainers/obd2-explainer.html', 'Learn how OBD-II works ↗']
    : obdProtoMode === 'kwp' ? ['explainers/kwp2000-explainer.html', 'Learn how KWP2000 works ↗']
    : ['explainers/uds-explainer.html', 'Learn how UDS works ↗'];
  protoLink.href = protoInfo[0];
  protoLink.textContent = protoInfo[1];
  if (obdProtoMode === 'obd') {
    obdInit();
    obdUpdateAvailability();
  }
  if (obdProtoMode === 'kwp') kwpInit();   // leave Tx/Rx IDs untouched in KWP mode
  if (obdProtoMode === 'uds') udsInit();
  isotpIdInput();
  if (window.obdScheduleSave) window.obdScheduleSave();
}

// Service palettes (KWP + UDS). Each entry is either a plain fixed-byte button
// ({label,bytes}) or a split button with a ▾ caret panel ({label,sid,params:[...]}),
// where params are {kind:'select',map,def} or {kind:'hex',label,def}. Every send stuffs
// #isotpInput + calls isotpSend(), so it's logged like a manual send (mirrors obdSend).

// Parse a hex string (space or comma separated, 1-2 digits per byte) like isotpSend does.
function svcParseHex(s) {
  return s.trim().split(/[\s,]+/).filter(Boolean).map(t => {
    if (!/^[0-9A-Fa-f]{1,2}$/.test(t)) return NaN;
    return parseInt(t, 16);
  });
}
// Bytes for one param, read from its live DOM element.
function svcParamBytes(p, el) {
  if (p.kind === 'select') return [parseInt(el.value, 10)];
  return svcParseHex(el.value);
}
// Build a palette into a container, reused by KWP + UDS.
function buildSvcPalette(containerId, palette, sendFn) {
  const pal = document.getElementById(containerId);
  pal.innerHTML = '';
  palette.forEach(entry => {
    if (!entry.params) {                       // plain fixed-byte button
      const b = document.createElement('button');
      b.className = 'obd-btn';
      b.textContent = entry.label;
      b.title = obdHex(entry.bytes);
      b.onclick = () => sendFn(entry.bytes);
      pal.appendChild(b);
      return;
    }
    // Split button: face (sends current values) + caret (opens param panel).
    const wrap = document.createElement('span');
    wrap.className = 'svc-split';
    const face = document.createElement('button');
    face.className = 'obd-btn';
    face.textContent = entry.label;
    const panel = document.createElement('div');
    panel.className = 'svc-panel';
    const els = [];
    entry.params.forEach(p => {
      const row = document.createElement('div');
      row.className = 'svc-prow';
      const lab = document.createElement('span');
      lab.className = 'svc-plabel';
      let input;
      if (p.kind === 'select') {
        lab.textContent = p.label || 'Sub-function';
        input = document.createElement('select');
        Object.keys(p.map).map(Number).sort((a,b)=>a-b).forEach(k => {
          const o = document.createElement('option');
          o.value = k; o.textContent = `${udsH(k)}  ${p.map[k]}`;
          if (k === p.def) o.selected = true;
          input.appendChild(o);
        });
      } else {
        lab.textContent = `${p.label} (hex)`;
        input = document.createElement('input');
        input.type = 'text'; input.value = p.def; input.className = 'svc-phex';
      }
      els.push({ p, el: input, row });
      row.appendChild(lab); row.appendChild(input);
      panel.appendChild(row);
    });
    const send = document.createElement('button');
    send.className = 'obd-btn'; send.textContent = 'Send';
    // Recheck visibility and values on both send paths, even after a
    // programmatic edit that didn't fire an input event.
    const refresh = () => {
      const bytes = [entry.sid];
      let error = '';
      for (const { p, el, row } of els) {
        const visible = !p.visibleWhen || p.visibleWhen(els);
        row.style.display = visible ? '' : 'none';
        el.setCustomValidity('');
        if (!visible) continue;
        const part = svcParamBytes(p, el);
        if (!part.every(Number.isInteger) || (p.size && part.length !== p.size)) {
          const hint = p.size ? `expected ${p.size} hex byte${p.size === 1 ? '' : 's'}` : 'invalid hex byte';
          el.setCustomValidity(hint);
          error ||= `${p.label || 'Sub-function'}: ${hint}`;
        }
        bytes.push(...part);
      }
      face.title = send.title = error || obdHex(bytes);
      face.disabled = send.disabled = !!error;
      return error ? null : bytes;
    };
    els.forEach(({ el }) => { el.addEventListener('input', refresh); el.addEventListener('change', refresh); });
    refresh();
    face.onclick = send.onclick = () => {
      const bytes = refresh();
      if (!bytes) return;
      sendFn(bytes);
      panel.classList.remove('open');
    };
    panel.appendChild(send);
    const caret = document.createElement('button');
    caret.className = 'svc-caret'; caret.textContent = '▾';
    caret.onclick = () => svcTogglePanel(panel, caret);
    wrap.appendChild(face); wrap.appendChild(caret); wrap.appendChild(panel);
    pal.appendChild(wrap);
  });
}
// Toggle a param panel; close others + close on outside click (mirrors toggleNotchPanel).
function svcTogglePanel(panel, caret) {
  const open = panel.classList.contains('open');
  document.querySelectorAll('.svc-panel.open').forEach(p => p.classList.remove('open'));
  if (open) return;
  panel.classList.add('open');
  setTimeout(() => {
    const close = (e) => {
      if (!panel.contains(e.target) && e.target !== caret) {
        panel.classList.remove('open');
        document.removeEventListener('click', close);
      }
    };
    document.addEventListener('click', close);
  }, 0);
}

const KWP_PALETTE = [
  { label:'StartComms',    bytes:[0x81] },
  { label:'StartSession',  sid:0x10, params:[{kind:'select', map:KWP_DIAG_MODE, def:0x81}] },
  { label:'TesterPresent', bytes:[0x3E] },
  { label:'ReadECUIdent',  sid:0x1A, params:[{kind:'hex', label:'Option', def:'9A'}] },
  { label:'ReadByLocalId', sid:0x21, params:[{kind:'hex', label:'Local ID', def:'F0'}] },
  { label:'ECUReset',      sid:0x11, params:[{kind:'hex', label:'Reset type', def:'01'}] },
  { label:'StopComms',     bytes:[0x82] },
];
let kwpInited = false;
function kwpInit() {
  if (kwpInited) return;
  kwpInited = true;
  buildSvcPalette('kwpPalette', KWP_PALETTE, kwpSend);
}
function kwpSend(bytes) {
  if (!obdBusReady()) { isotpLogWarn('KWP TX disabled - bus closed or listen-only'); return; }
  document.getElementById('isotpInput').value = obdHex(bytes);
  isotpSend();
}

// UDS service palette (ISO 14229) - mirrors KWP. Reuses the UDS_* decode tables for options.
const UDS_PALETTE = [
  { label:'DiagnosticSessionControl', sid:0x10, params:[{kind:'select', map:UDS_SESSION, def:0x03}] },
  { label:'ECUReset',                 sid:0x11, params:[{kind:'select', map:UDS_RESET, def:0x01}] },
  { label:'TesterPresent',            bytes:[0x3E,0x00] },
  { label:'ReadDTCInformation',       sid:0x19, params:[
      {kind:'select', map:UDS_DTC_SF, def:0x02},
      ...UDS_DTC_FIELDS.map(({label, size, sf}) => ({
        kind:'hex', label, size, def:size === 3 ? '' : 'FF',
        visibleWhen: els => sf.includes(Number(els[0].el.value)),
      })) ] },
  { label:'ReadDataByIdentifier',     sid:0x22, params:[{kind:'hex', label:'DID', def:'F1 84'}] },
  { label:'ClearDiagnosticInformation', sid:0x14, params:[{kind:'hex', label:'Group', def:'FF FF FF'}] },
  { label:'SecurityAccess',           sid:0x27, params:[
      {kind:'hex', label:'Level', def:'01'},
      // Even level = sendKey: the key is appended after the level byte (ISO 14229).
      {kind:'hex', label:'Key', def:'', visibleWhen: els => {
        const lvl = parseInt((els[0].el.value || '').trim().split(/[\s,]+/)[0], 16);
        return Number.isFinite(lvl) && (lvl % 2 === 0);
      }} ] },
  { label:'CommunicationControl',     sid:0x28, params:[{kind:'select', map:UDS_COMM_SF, def:0x00},{kind:'hex', label:'Comm type', def:'01'}] },
  { label:'RoutineControl',           sid:0x31, params:[{kind:'select', map:UDS_RTN_SF, def:0x01},{kind:'hex', label:'Routine ID', def:'F0 0F'}] },
  { label:'ControlDTCSetting',        sid:0x85, params:[{kind:'select', map:UDS_DTC_ON, def:0x02}] },
  { label:'LinkControl',              sid:0x87, params:[
      {kind:'select', map:UDS_LNK_SF, def:0x01},
      // 0x03 transitionBaudrate carries no record - hide the field for that sub-function.
      {kind:'hex', label:'Baudrate record', def:'12', visibleWhen: els => parseInt(els[0].el.value, 10) !== 0x03} ] },
];
let udsInited = false;
function udsInit() {
  if (udsInited) return;
  udsInited = true;
  buildSvcPalette('udsPalette', UDS_PALETTE, udsSend);
}
function udsSend(bytes) {
  if (!obdBusReady()) { isotpLogWarn('UDS TX disabled - bus closed or listen-only'); return; }
  document.getElementById('isotpInput').value = obdHex(bytes);
  isotpSend();
}

// Build palette / picker / watch DOM once.
function obdInit() {
  if (obdInited) return;
  obdInited = true;

  // Request palette
  const pal = document.getElementById('obdPalette');
  pal.innerHTML = '';
  OBD_PALETTE.forEach(p => {
    const b = document.createElement('button');
    b.className = 'obd-btn' + (p.danger ? ' obd-btn-danger' : '');
    b.textContent = p.label;
    b.title = obdHex(p.bytes);
    b.dataset.pid = p.bytes[0] === 0x01 ? p.bytes[1] : '';
    b.onclick = () => {
      if (p.danger && !confirm('Clear all stored DTCs and reset the MIL? This affects the vehicle.')) return;
      obdSend(p.bytes);
    };
    pal.appendChild(b);
  });

  // Mode + PID picker
  const modeSel = document.getElementById('obdPickMode');
  const pidSel  = document.getElementById('obdPickPid');
  const fillPids = () => {
    const map = modeSel.value === '09' ? OBD_PID09 : OBD_PID01;
    pidSel.innerHTML = '';
    Object.keys(map).map(Number).sort((a,b)=>a-b).forEach(pid => {
      const o = document.createElement('option');
      o.value = pid;
      o.textContent = `${udsH(pid)}  ${map[pid]}`;
      pidSel.appendChild(o);
    });
  };
  modeSel.onchange = fillPids;
  fillPids();
  document.getElementById('obdPickSend').onclick = () =>
    obdSend([parseInt(modeSel.value, 16), parseInt(pidSel.value, 10)]);

  // Watch selector (checkboxes)
  const sel = document.getElementById('obdWatchSelect');
  sel.innerHTML = '';
  OBD_WATCHABLE.forEach(([pid, label]) => {
    const lab = document.createElement('label');
    lab.className = 'obd-watch-check';
    lab.innerHTML = `<input type="checkbox" data-pid="${pid}"><span>${label}</span>`;
    lab.querySelector('input').onchange = e => obdWatchToggle(pid, e.target.checked);
    sel.appendChild(lab);
  });

  document.getElementById('obdPollMs').onchange = e => { obdPollMs = parseInt(e.target.value,10) || 500; obdRestartPump(); };
  document.getElementById('obdProbeBtn').onclick = obdProbeStart;
  document.getElementById('obdWatchBtn').onclick = () => obdWatchOn ? obdWatchStop() : obdWatchStart();

  // Restore persisted watch selection
  (window._obdPending || []).forEach(pid => {
    const cb = sel.querySelector(`input[data-pid="${pid}"]`);
    if (cb) { cb.checked = true; obdWatch.push(pid); }
  });
  obdRenderWatch();
}

// Send a request that IS logged in the conversation (palette / picker / manual).
function obdSend(bytes) {
  if (!obdBusReady()) { isotpLogWarn('OBD TX disabled - bus closed or listen-only'); return; }
  document.getElementById('isotpInput').value = obdHex(bytes);
  isotpSend();
}

// One Mode 01 PID per poll. Only probe requests appear in the log.
function obdRequest(pid, kind) {
  if (!obdBusReady() || isotpPendingEl || isotpRxState || isotpTxQueue.length || isotpFuncMode || isotpRxMap.size) return false;
  const cfg = isotpCfg();
  if (isNaN(cfg.txId) || isNaN(cfg.rxId)) {
    isotpLogWarn('Polling stopped - invalid Tx/Rx ID');
    obdStopPolling('invalid Tx/Rx ID');
    return;
  }
  const payload = [0x01, pid];
  isotpCancelAll();
  const epoch = isotpEpoch;
  obdCapture = { pid, watch:kind === 'watch' };
  isotpPendingEl = obdCapture.watch ? document.createElement('div') : isotpAppendEntry(payload);
  const frames = isotpBuildFrames(payload, cfg);
  // A queued serial write may outlive a cancelled or timed-out poll.
  // Keep the normal timeout on failure to avoid retrying every pump tick.
  isotpSendFirst(frames[0], cfg, isotpPendingEl).catch(e => {
    if (epoch === isotpEpoch) log(`ISO-TP send failed: ${e.message}`, 'err');
  });
  if (frames.length > 1) { isotpTxQueue = frames.slice(1); }
  isotpArmTimer();
  if (demoMode && !paused) demoIsoTpRespond(payload, cfg);
  return true;
}

function obdCompletePoll(payload) {
  const poll = obdCapture;
  obdCapture = null;
  if (!poll) return;
  if (poll.watch) obdWatchDone(poll.pid, payload);
  else obdProbeDone(poll.pid, payload);
}

// Only cancel ISO-TP state owned by the poller. A manual request may be
// using the same transport while the watch waits for its next turn.
function obdCancelPoll(reason) {
  if (!obdCapture) return;
  obdCapture = null;
  const el = isotpPendingEl;
  isotpCancelAll();
  isotpPendingEl = null;
  if (el) isotpMarkError(el, reason);
}

function obdStopPolling(reason, resetResults = false) {
  obdProbeQueue = [];
  obdCancelPoll(reason);
  obdWatchStop();
  if (resetResults && obdInited) {
    obdSupported = null;
    obdWatchVals.clear();
    obdRenderProbe();
    obdRenderWatch();
    document.querySelectorAll('#obdPalette .obd-unsup').forEach(el => el.classList.remove('obd-unsup'));
  }
}

// Drives the probe queue and the watch round-robin - one request at a time.
function obdPump() {
  if (!obdBusReady()) { obdStopPolling('bus unavailable'); return; }
  if (obdProbeQueue.length) {
    if (obdRequest(obdProbeQueue[0], 'probe')) obdProbeQueue.shift();
    return;
  }
  if (obdWatchOn && obdWatch.length && !txSuspended) {
    const pid = obdWatch[obdWatchIdx % obdWatch.length];
    if (obdRequest(pid, 'watch')) obdWatchIdx++;
  }
}

function obdEnsurePump() {
  if (!obdPumpTimer) obdPumpTimer = setInterval(obdPump, Math.max(60, obdPollMs));
}
function obdRestartPump() {
  if (obdPumpTimer) { clearInterval(obdPumpTimer); obdPumpTimer = null; obdEnsurePump(); }
}
function obdMaybeStopPump() {
  if (!obdPumpTimer) return;
  if (obdWatchOn || obdProbeQueue.length) return;
  clearInterval(obdPumpTimer); obdPumpTimer = null;
}

// ── Supported-PIDs probe ──────────────────────────────────────────────────────
function obdProbeStart() {
  if (!obdBusReady()) { isotpLogWarn('Probe disabled - bus closed or listen-only'); return; }
  if (obdCapture && !obdCapture.watch) obdCancelPoll('probe restarted');
  obdSupported = new Set();
  obdProbeQueue = [0x00, 0x20, 0x40, 0x60];
  obdRenderProbe();
  obdEnsurePump();
}
function obdProbeDone(blk, payload) {
  if (payload && (payload[0] === 0x41) && payload[1] === blk && payload.length >= 6) {
    const v = (payload[2]<<24) | (payload[3]<<16) | (payload[4]<<8) | payload[5];
    for (let i = 1; i <= 0x20; i++) if (v & (1 << (0x20 - i))) obdSupported.add(blk + i);
  }
  obdRenderProbe();
  obdUpdateAvailability();
  obdMaybeStopPump();
}
function obdRenderProbe() {
  const grid = document.getElementById('obdProbeGrid');
  grid.innerHTML = '';
  if (!obdSupported) { grid.style.display = 'none'; return; }
  grid.style.display = 'flex';
  for (let pid = 0x01; pid <= 0x60; pid++) {
    const cell = document.createElement('span');
    const sup  = obdSupported.has(pid);
    cell.className = 'obd-pidcell' + (sup ? ' sup' : '');
    cell.textContent = pid.toString(16).toUpperCase().padStart(2,'0');
    if (OBD_PID01[pid]) cell.title = OBD_PID01[pid];
    grid.appendChild(cell);
  }
}

// ── Quick Watch ───────────────────────────────────────────────────────────────
function obdWatchToggle(pid, on) {
  if (on) { if (!obdWatch.includes(pid)) obdWatch.push(pid); }
  else {
    if (obdCapture?.watch && obdCapture.pid === pid) obdCancelPoll('PID removed');
    obdWatch = obdWatch.filter(p => p !== pid);
    obdWatchVals.delete(pid);
    if (!obdWatch.length) obdWatchStop();
  }
  obdRenderWatch();
  if (obdWatchOn) obdWatchUpdateIndicator();
  if (window.obdScheduleSave) window.obdScheduleSave();
}
function obdWatchStart() {
  if (!obdBusReady()) { isotpLogWarn('Watch disabled - bus closed or listen-only'); return; }
  if (!obdWatch.length) {
    const grid = document.getElementById('obdWatchGrid');
    if (grid) grid.innerHTML = '<span style="color:var(--amber);font-size:var(--fs-s);font-family:var(--sans)">No PIDs selected - tick boxes above, then Start.</span>';
    isotpLogWarn('Select at least one PID to watch');
    return;
  }
  obdWatchOn = true; obdWatchIdx = 0;
  document.getElementById('obdWatchBtn').textContent = 'Stop';
  document.getElementById('obdWatchBtn').classList.add('obd-btn-active');
  obdEnsurePump();
  txAutoExpand();
  obdWatchUpdateIndicator();
}
function obdWatchStop() {
  if (obdCapture?.watch) obdCancelPoll('watch stopped');
  if (!obdWatchOn) { obdMaybeStopPump(); return; }
  obdWatchOn = false;
  const btn = document.getElementById('obdWatchBtn');
  if (btn) { btn.textContent = 'Start'; btn.classList.remove('obd-btn-active'); }
  obdMaybeStopPump();
  obdWatchUpdateIndicator();
}
// Global indicator in the TX Scheduler header - Quick Watch polls = active TX.
function obdWatchUpdateIndicator() {
  const badge = document.getElementById('obdWatchActiveBadge');
  if (!badge) return;
  badge.style.display = obdWatchOn ? 'inline-flex' : 'none';
  const cnt = document.getElementById('obdWatchActiveCount');
  if (cnt) cnt.textContent = obdWatch.length;
  const lbl = document.getElementById('obdWatchActiveLabel');
  if (lbl) lbl.textContent = txSuspended ? 'Quick Watch (paused)' : 'Quick Watch';
  renderTxModuleRows();
}
function obdWatchDone(pid, payload) {
  if (payload && payload[0] === 0x41 && payload[1] === pid) {
    const dec = obdDecode(payload);
    const row = dec && dec.rows[dec.rows.length - 1];
    obdWatchVals.set(pid, row ? row.v : '-');
  } else {
    obdWatchVals.set(pid, payload ? '-' : 'timeout');
  }
  obdRenderWatch();
}
function obdRenderWatch() {
  const grid = document.getElementById('obdWatchGrid');
  if (!grid) return;
  grid.innerHTML = '';
  // Empty grid stays empty (saves space); the "no PIDs" hint is shown only when the
  // user actually presses Start with nothing ticked - see obdWatchStart().
  if (!obdWatch.length) return;
  obdWatch.forEach(pid => {
    const label = (OBD_WATCHABLE.find(w => w[0] === pid) || [pid, OBD_PID01[pid] || udsH(pid)])[1];
    const tile = document.createElement('div');
    tile.className = 'obd-tile';
    tile.innerHTML = `<div class="obd-tile-label">${escHtml(label)}</div>` +
                     `<div class="obd-tile-val">${escHtml(obdWatchVals.get(pid) || '-')}</div>`;
    grid.appendChild(tile);
  });
}

// Enable/disable TX affordances + show a hint when the bus can't transmit.
function obdUpdateAvailability() {
  const ready = obdBusReady();
  document.querySelectorAll('#obdPalette .obd-btn, #obdPickSend, #obdProbeBtn, #obdWatchBtn')
    .forEach(el => { el.disabled = !ready; });
  // Dim palette/picker entries the probe found unsupported
  if (obdSupported) {
    document.querySelectorAll('#obdPalette .obd-btn[data-pid]').forEach(el => {
      const pid = el.dataset.pid;
      el.classList.toggle('obd-unsup', pid !== '' && !obdSupported.has(parseInt(pid,10)));
    });
  }
  const hint = document.getElementById('obdHint');
  if (hint) hint.style.display = ready ? 'none' : 'block';
  if (!ready) obdStopPolling('bus unavailable');
}

function obdOnShow() {
  if (obdProtoMode === 'obd') { obdInit(); obdUpdateAvailability(); }
}

// Persistence helpers used by collectSettings/applySettings.
function obdCollectWatch() {
  if (!obdInited) return (window._obdPending || []);
  return [...obdWatch];
}
function obdApply(watchPids) {
  window._obdPending = watchPids || [];
  if (obdInited) {
    obdWatch = [];
    document.querySelectorAll('#obdWatchSelect input[data-pid]').forEach(cb => {
      const pid = parseInt(cb.dataset.pid, 10);
      cb.checked = (window._obdPending).includes(pid);
      if (cb.checked) obdWatch.push(pid);
    });
    obdRenderWatch();
  }
}
window.obdStop = obdWatchStop; // scheduler badge stops Quick Watch only

function isotpKeydown(e) {
  const input = document.getElementById('isotpInput');
  if (e.key === 'Enter') { isotpSend(); return; }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (!isotpHistory.length) return;
    if (isotpHistoryIdx === -1) isotpHistoryIdx = isotpHistory.length - 1;
    else if (isotpHistoryIdx > 0) isotpHistoryIdx--;
    input.value = isotpHistory[isotpHistoryIdx];
  }
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    if (isotpHistoryIdx === -1) return;
    if (isotpHistoryIdx < isotpHistory.length - 1) {
      input.value = isotpHistory[++isotpHistoryIdx];
    } else {
      isotpHistoryIdx = -1;
      input.value = '';
    }
  }
}

// ── Theme toggle ─────────────────────────────────────────────────────────────
function toggleTheme() {
  const light = document.body.classList.toggle('light');
  // Swap icon: sun (light mode active) ↔ moon (dark mode active)
  document.getElementById('themeIcon').innerHTML = light
    ? '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>'
    : '<circle cx="12" cy="12" r="5"/><path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42"/>';
  try { localStorage.setItem('slcanTheme', light ? 'light' : 'dark'); } catch(_) {}
}
// Restore saved theme on load
try { if (localStorage.getItem('slcanTheme') === 'light') {
  document.body.classList.add('light');
  document.getElementById('themeIcon').innerHTML = '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>';
}} catch(_) {}

// ── CSV Export ───────────────────────────────────────────────────────────────
function exportDumpCSV(saveAll) {
  const flt = saveAll ? null : getFilter();
  const startTs = dumpTimeOrigin();
  // All columns below are integer/hex/enumerated (no comma, quote, or newline can occur), so quoting
  // is a no-op today - csvCell future-proofs the format if a free-text column (e.g. notes) is added.
  const csvCell = v => { const s = String(v); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const header  = ['Time_ms','ID','Type','Dir','DLC','D0','D1','D2','D3','D4','D5','D6','D7'];
  const lines   = [header.map(csvCell).join(',')];
  let count = 0;

  for (let i = 0; i < dumpLog.size; i++) {
    const e = dumpLog.get(i);
    if (flt && !applyFilter(e, flt)) continue;
    // Frames are timestamped with Date.now() (integer ms), so sub-ms digits would
    // always be .000 - keep the column as integer milliseconds.
    const relMs = Math.round(e.ts - startTs);
    const idHex = e.isExt
      ? '0x' + e.id.toString(16).toUpperCase().padStart(8,'0')
      : e.id.toString(16).toUpperCase().padStart(3,'0');
    const type  = e.isRtr ? 'RTR' : e.isExt ? 'EXT' : 'STD';
    const dir   = e.isFwd ? 'FW' : e.isTx ? 'TX' : 'RX';
    const bytes = Array.from({length: 8}, (_, j) =>
      e.data[j] !== undefined ? e.data[j].toString(16).toUpperCase().padStart(2,'0') : '');
    lines.push([relMs, idHex, type, dir, e.dlc, ...bytes].map(csvCell).join(','));
    count++;
  }

  const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  a.href     = url;
  a.download = `can_dump_${new Date().toISOString().slice(0,19).replace(/[:T]/g,'-')}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  document.getElementById('dumpExportCount').textContent = `${count.toLocaleString()} rows saved`;
  setTimeout(() => { document.getElementById('dumpExportCount').textContent = ''; }, 3000);
}

// ── Workspaces & persistence ──────────────────────────────────────────────────
// Named per-vehicle profiles. Two localStorage buckets:
//   slcanWorkspaces - { version, activeId, list:[{id,name,createdAt,updatedAt,data}] }
//                     data = pins, colours, notes, filters, byte format, notch,
//                     baud, listen-only/auto-open, TX rows, ISO-TP config (per-vehicle)
//   slcanPrefs      - global UI ergonomics (FPS, buffer, panel collapse states)
//   slcanTheme      - unchanged, handled by toggleTheme()
let workspaces = [];
let activeWsId = null;
let _saveTimer = null;
// A workspace can request listen-only during a session, but cannot undo it
// while the control is locked. Preserve its preference for the next connection.
let pendingListenOnly = null;
let _restoring = false;   // true while applying settings at startup → suppress autosave

function uid() { return 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

// Factory defaults for a fresh workspace - mirror the HTML default control values.
function defaultWorkspaceData() {
  return {
    pins: [], colors: [], notes: [],
    byteFormat: 'hexascii',
    filter: { frameType: 'all', dataType: 'all', ids: '', idsExclude: false, data: '',
              onlyUnseen: false, onlyHighlighted: false, onlyRx: false },
    notch: { duration: '1', hotMs: 500 },
    adapterType: 'serial', socketUrl: 'ws://127.0.0.1:29542/',
    baud: 'S6', listenOnly: false, autoOpen: true,
    tx: [ { enabled: false, ext: false, rtr: false, id: '7DF', dlc: 8,
            data: '02 3E 00 00 00 00 00 00', period: 100, note: 'Broadcasts UDS Tester Present' } ],
    isotp: { txId: '7E1', rxId: '7E9', canType: 'std', addrMode: 'normal', addrByte: 'F1',
             blockSize: '00', stmin: '00', padding: '', proto: 'uds', obdWatch: [] },
    graphSignals: [],
    fuzz: null,
    j1939Proto: 'j1939',
    xcp: { cro: 0x552, dto: 0x553, isExt: false, byteOrder: 'auto' },
    canopen: { node: 1, sdoTimeout: 1000, sdoReqId: null, sdoRspId: null },
    dronecan: { txEnabled: true, escBaseNode: 11, fcNode: 1 }
  };
}

// One TX row as it may be loaded: a shared workspace file is untrusted, and these fields are
// interpolated into renderTxRows' markup, so each is cut down to what the row can hold.
function normalizeTxEntry(m) {
  m = (m && typeof m === 'object') ? m : {};
  const ext = !!m.ext;
  const int = (v, lo, hi, fb) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fb; };
  return {
    enabled: false, ext, rtr: !!m.rtr,
    id: String(m.id ?? '').replace(/[^0-9A-Fa-f]/g, '').slice(0, ext ? 8 : 3) || '0',
    dlc: int(m.dlc, 0, 8, 8),
    // Filtered and length-capped but NOT re-split: cutting an over-long field down to 8 bytes
    // would turn a payload txValidateData rejects into one it accepts, and send what nobody typed.
    data: String(m.data ?? '').replace(/[^0-9A-Fa-f ]/g, '').trim().slice(0, 64),
    period: int(m.period, 10, 60000, 100),
    note: typeof m.note === 'string' ? m.note.slice(0, 120) : '',
  };
}

const WS_COLOR_RE = /^#[0-9a-f]{3,8}$/i;     // colours land in style="color:..." unescaped
const WS_FRAME_KEY_RE = /^[SE]:\d{1,10}$/;   // frameKey()'s shape

// Coerce a (possibly hand-edited / malformed / hostile) workspace blob to the expected shape, into
// a NEW object, so applySettings can neither throw partway through (a string `tx` would blow up
// after pins/colours/notes were already cleared) nor put an imported value into markup. Every load
// path goes through here: import, the startup restore, and applySettings itself. Wrong-typed
// array/object fields fall back to their defaults; scalars that only reach a control's .value rely
// on applySettings' own ?? fallbacks; fuzz is validated by fuzzApply, which owns its shape.
function sanitizeWorkspaceData(d) {
  const def = defaultWorkspaceData();
  const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
  const src = isObj(d) ? d : {};
  const out = Object.assign({}, def, src);
  const arr = v => Array.isArray(v) ? v : [];
  const isKey = k => typeof k === 'string' && WS_FRAME_KEY_RE.test(k);
  const pairs = (v, okVal) => arr(v).filter(p => Array.isArray(p) && isKey(p[0]) && okVal(p[1])).map(p => [p[0], p[1]]);
  out.pins   = arr(src.pins).filter(isKey);
  out.colors = pairs(src.colors, c => typeof c === 'string' && WS_COLOR_RE.test(c));
  out.notes  = pairs(src.notes, n => typeof n === 'string');
  out.tx     = Array.isArray(src.tx) ? src.tx.map(normalizeTxEntry) : def.tx;
  out.graphSignals = arr(src.graphSignals).filter(g => isObj(g) && isKey(g.frameKey)).map(g => ({
    frameKey: g.frameKey, byteIndex: Math.min(7, Math.max(0, g.byteIndex | 0)),
    width: g.width, endian: g.endian, signed: !!g.signed,
    name: typeof g.name === 'string' && g.name ? g.name.slice(0, 80) : undefined,
  }));
  for (const k of ['filter', 'notch', 'isotp', 'xcp', 'canopen', 'dronecan'])
    out[k] = isObj(src[k]) ? Object.assign({}, src[k]) : def[k];
  out.fuzz = isObj(src.fuzz) ? src.fuzz : null;
  out.socketUrl = (typeof src.socketUrl === 'string' && sanitizeSocketTunnelUrlForSave(src.socketUrl)) || def.socketUrl;
  out.isotp.obdWatch = arr(out.isotp.obdWatch).filter(p => Number.isInteger(p));
  return out;
}

const _el = id => document.getElementById(id);

// Snapshot every per-vehicle setting from in-memory state + the DOM.
function collectSettings() {
  return {
    pins: [...pinnedKeys],
    colors: [...frameColors],
    notes: [...frameNotes],
    byteFormat: _el('byteFormat').value,
    filter: {
      frameType: _el('filterFrameType').value,
      dataType: _el('filterDataType').value,
      ids: _el('filterIds').value,
      idsExclude: _el('filterIdsExclude').checked,
      data: _el('filterData').value,
      onlyUnseen: _el('filterOnlyUnseen').checked,
      onlyHighlighted: _el('filterOnlyHighlighted').checked,
      onlyRx: _el('filterOnlyRx').checked,
    },
    notch: { duration: _el('notchDuration').value, hotMs },
    adapterType: _el('adapterType').value || 'serial',
    socketUrl: sanitizeSocketTunnelUrlForSave(_el('socketTunnelUrl').value),
    baud: _el('baudRate').value,
    listenOnly: pendingListenOnly ?? _el('listenOnly').checked,
    autoOpen: _el('autoOpen').checked,
    tx: txMessages.map(m => ({ enabled: m.enabled, ext: m.ext, rtr: m.rtr, id: m.id,
                               dlc: m.dlc, data: m.data, period: m.period, note: m.note })),
    isotp: {
      txId: _el('isotpTxId').value || isotpModeIds[obdProtoMode].tx,
      rxId: _el('isotpRxId').value || isotpModeIds[obdProtoMode].rx,
      canType: _el('isotpCanType').value, addrMode: _el('isotpAddrMode').value,
      addrByte: _el('isotpAddrByte').value, blockSize: _el('isotpBlockSize').value,
      stmin: _el('isotpStmin').value, padding: _el('isotpPadding').value,
      proto: obdProtoMode, obdWatch: obdCollectWatch(),
    },
    graphSignals: window.graphCollect ? window.graphCollect() : (window._graphPending || []),
    fuzz: window.fuzzCollect ? window.fuzzCollect() : (window._fuzzPending || null),
    j1939Proto: window.j1939GetProto ? window.j1939GetProto() : (window._j1939ProtoPending || 'j1939'),
    xcp: window.xcpCollect ? window.xcpCollect() : (window._xcpPending || null),
    canopen: window.canopenCollect ? window.canopenCollect() : (window._canopenPending || null),
    dronecan: window.dronecanCollect ? window.dronecanCollect() : (window._dronecanPending || null)
  };
}

// Refresh the notch slider labels + hot-duration slider position from current state.
function updateNotchLabels() {
  const dur = parseFloat(_el('notchDuration').value) || 1;
  _el('notchDurVal').textContent = dur < 10 ? dur.toFixed(1) + 's' : dur.toFixed(0) + 's';
  // Inverse of the log slider mapping in index.html (pos → hotMs).
  _el('hotDuration').value = Math.max(0, Math.min(100, Math.round((Math.log10(Math.max(1, hotMs)) - 2) / 3 * 100)));
  _el('hotDurVal').textContent = hotMs >= 10000 ? (hotMs / 1000).toFixed(0) + 's'
    : hotMs >= 1000 ? (hotMs / 1000).toFixed(1) + 's' : hotMs + 'ms';
}

// Write a settings snapshot back into in-memory state + the DOM, then refresh views.
// TX rows are always restored DISABLED - never auto-transmit on load/switch.
function applySettings(d) {
  // Sanitised BEFORE anything is cleared, so a blob that cannot be read leaves state untouched.
  try { d = sanitizeWorkspaceData(d || defaultWorkspaceData()); }
  catch (e) { log('Workspace settings could not be read: ' + e.message, 'err'); return false; }
  _restoring = true;
  // Guard every restore step: a throw here (bad imported workspace, misbehaving module
  // *Apply hook) must NOT leave _restoring stuck true, or scheduleSave() early-returns
  // forever and all persistence is silently dead for the rest of the session.
  try {

  obdStopPolling('workspace changed', true);
  pinnedKeys.clear(); (d.pins   || []).forEach(k => pinnedKeys.add(k));
  frameColors.clear(); (d.colors || []).forEach(([k, v]) => frameColors.set(k, v));
  frameNotes.clear(); (d.notes  || []).forEach(([k, v]) => frameNotes.set(k, v));

  _el('byteFormat').value = d.byteFormat || 'hexascii';

  const f = d.filter || {};
  _el('filterFrameType').value      = f.frameType ?? 'all';
  _el('filterDataType').value       = f.dataType ?? 'all';
  _el('filterIds').value            = f.ids ?? '';
  _el('filterIdsExclude').checked   = !!f.idsExclude;
  _el('filterData').value           = f.data ?? '';
  _el('filterOnlyUnseen').checked   = !!f.onlyUnseen;
  _el('filterOnlyHighlighted').checked = !!f.onlyHighlighted;
  _el('filterOnlyRx').checked       = !!f.onlyRx;

  const n = d.notch || {};
  hotMs = typeof n.hotMs === 'number' ? n.hotMs : 500;
  _el('notchDuration').value = n.duration ?? '1';
  updateNotchLabels();

  const wantedAdapter = (d.adapterType === 'gsusb' || d.adapterType === 'socket') ? d.adapterType : 'serial';
  const adapterSel = _el('adapterType');
  const wantedOpt = adapterSel.querySelector(`option[value="${wantedAdapter}"]`);
  if (wantedOpt && !wantedOpt.disabled) adapterSel.value = wantedAdapter;
  else {
    const firstEnabled = Array.from(adapterSel.options).find(o => !o.disabled);
    if (firstEnabled) adapterSel.value = firstEnabled.value;
  }
  _el('socketTunnelUrl').value = d.socketUrl || 'ws://127.0.0.1:29542/';
  updateAdapterSettingsUi();
  _el('baudRate').value    = d.baud ?? 'S6';
  const listen = _el('listenOnly');
  pendingListenOnly = listen.disabled && listen.checked ? !!d.listenOnly : null;
  if (pendingListenOnly === null) listen.checked = !!d.listenOnly;
  _el('autoOpen').checked   = d.autoOpen !== false;

  txMessages.forEach(m => { m.enabled = false; txCancel(m); });
  txMessages = d.tx.map(m => Object.assign({}, m, { seq: txSeq++, timer: null }));   // normalised by the sanitise above
  renderTxRows();

  const it = d.isotp || {};
  _el('isotpTxId').value     = it.txId ?? '7DF';
  _el('isotpRxId').value     = it.rxId ?? '7E9';
  _el('isotpCanType').value  = it.canType ?? 'std';
  _el('isotpAddrMode').value = it.addrMode ?? 'normal';
  _el('isotpAddrByte').value = it.addrByte ?? 'F1';
  _el('isotpBlockSize').value = it.blockSize ?? '00';
  _el('isotpStmin').value    = it.stmin ?? '00';
  _el('isotpPadding').value  = it.padding ?? '';
  isotpAddrModeChanged();
  isotpUpdateStminLabel();
  obdApply(it.obdWatch || []);
  const proto = ['obd', 'kwp'].includes(it.proto) ? it.proto : 'uds';
  // Reset all three protos to their built-in defaults first: only the ACTIVE proto's Tx/Rx is
  // persisted per workspace, so without this the other two would carry the previous workspace's
  // remembered ids (cross-workspace bleed).
  isotpModeIds = isotpModeIdDefaults();
  if (it.txId) isotpModeIds[proto].tx = String(it.txId).trim().toUpperCase();
  if (it.rxId) isotpModeIds[proto].rx = String(it.rxId).trim().toUpperCase();
  isotpSetProtoMode(proto);

  // Graph signals: stash for the deferred graph.js to pick up on load, and apply now if it's loaded.
  window._graphPending = d.graphSignals || [];
  if (window.graphApply) window.graphApply(window._graphPending);

  // Fuzzer config: stash for deferred fuzz.js, apply now if loaded (never auto-runs).
  window._fuzzPending = d.fuzz || null;
  if (window.fuzzApply) window.fuzzApply(window._fuzzPending);

  // J1939/NMEA protocol mode: stash for deferred j1939.js, apply now if loaded.
  window._j1939ProtoPending = d.j1939Proto || 'j1939';
  if (window.j1939Apply) window.j1939Apply(window._j1939ProtoPending);

  // XCP config: stash for deferred xcp.js, apply now if loaded.
  window._xcpPending = d.xcp || null;
  if (window.xcpApply) window.xcpApply(window._xcpPending);

  // CANopen config: stash for deferred canopen.js, apply now if loaded.
  window._canopenPending = d.canopen || null;
  if (window.canopenApply) window.canopenApply(window._canopenPending);

  // DroneCAN config: stash for deferred dronecan.js, apply now if loaded.
  window._dronecanPending = d.dronecan || null;
  if (window.dronecanApply) window.dronecanApply(window._dronecanPending);

  changedIds.clear();
  dumpFilterDirty = true; dumpLastPushed = -1; dumpRowElsDirty = true;
  rerenderTable();
  if (dumpViewActive) renderDump();

  } finally {
    _restoring = false;
  }
}

// ── Global UI prefs (not per-vehicle) ──
function collectPrefs() {
  return {
    fps: _el('fpsLimit').value,
    buffer: _el('bufferSizeSelect').value,
    txPanelOpen: _el('txContent').style.display !== 'none',
    consoleOpen: _el('pane-console').style.display !== 'none',
  };
}

function applyPrefs(p) {
  p = p || {};
  if (p.fps != null)    { _el('fpsLimit').value = p.fps; setFpsLimit(parseInt(p.fps)); }
  if (p.buffer != null) { _el('bufferSizeSelect').value = p.buffer; setBufferSize(parseInt(p.buffer)); }
  if (p.txPanelOpen != null && (_el('txContent').style.display !== 'none') !== p.txPanelOpen) toggleTxPanel();
  if (p.consoleOpen != null && (_el('pane-console').style.display !== 'none') !== p.consoleOpen) toggleConsole();
}

// ── Save (debounced) ──
function scheduleSave() {
  if (_restoring) return;
  clearTimeout(_saveTimer);
  _saveTimer = setTimeout(saveNow, 300);
}

// Navigation can discard the debounce timer. Avoid rewriting a clean workspace
// on exit (another tab may have saved more recent settings).
window.addEventListener('pagehide', () => {
  if (_saveTimer !== null) saveNow();
});

function saveNow() {
  clearTimeout(_saveTimer);
  _saveTimer = null;
  const ws = workspaces.find(w => w.id === activeWsId);
  if (ws) { ws.data = collectSettings(); ws.updatedAt = Date.now(); }
  saveWorkspaces();
  saveGlobalPrefs();
}

// Surface a storage write failure (e.g. QuotaExceededError from a large notes set / many
// workspaces) once per session - saves run on a 300 ms debounce, so logging every failure would
// flood the pane. The user otherwise believes their config persisted when it silently didn't.
let _storageWarned = false;
function _warnStorageFailed(what, e) {
  if (_storageWarned) return;
  _storageWarned = true;
  log(`Could not save ${what} to local storage (${e && e.name || 'error'}) - settings may not persist this session`, 'err');
}

function saveWorkspaces() {
  try { localStorage.setItem('slcanWorkspaces',
    JSON.stringify({ version: 1, activeId: activeWsId, list: workspaces })); }
  catch(e) { _warnStorageFailed('workspaces', e); }
}

function saveGlobalPrefs() {
  try { localStorage.setItem('slcanPrefs', JSON.stringify(collectPrefs())); }
  catch(e) { _warnStorageFailed('preferences', e); }
}

// ── Workspace operations ──
function renderWsSelect() {
  const sel = _el('wsSelect');
  if (!sel) return;
  sel.innerHTML = workspaces.map(w =>
    `<option value="${escHtml(w.id)}"${w.id === activeWsId ? ' selected' : ''}>${escHtml(w.name)}</option>`).join('');
  updateWsDeleteLabel();
}

// The "Default" workspace can't be removed (it always reappears), so offer Reset instead of Delete.
function updateWsDeleteLabel() {
  const btn = _el('wsDeleteBtn');
  if (!btn) return;
  const ws = workspaces.find(w => w.id === activeWsId);
  btn.textContent = (ws && ws.name === 'Default') ? 'Reset' : 'Delete';
}

function switchWorkspace(id) {
  if (id === activeWsId) return;
  saveNow();                       // persist the workspace we're leaving
  const ws = workspaces.find(w => w.id === id);
  if (!ws) return;
  stopAllTx();                     // safety: never carry transmission across a switch
  activeWsId = id;
  applySettings(ws.data);
  renderWsSelect();
  saveWorkspaces();
  log('Switched to workspace: ' + ws.name, 'ok');
}

function newWorkspace() {
  const name = (prompt('New workspace name:', 'Workspace ' + (workspaces.length + 1)) || '').trim();
  if (!name) return;
  saveNow();
  stopAllTx();
  const ws = { id: uid(), name, createdAt: Date.now(), updatedAt: Date.now(), data: defaultWorkspaceData() };
  workspaces.push(ws);
  activeWsId = ws.id;
  applySettings(ws.data);
  renderWsSelect();
  saveWorkspaces();
  log('Created workspace: ' + name, 'ok');
}

function renameWorkspace() {
  const ws = workspaces.find(w => w.id === activeWsId);
  if (!ws) return;
  const name = (prompt('Rename workspace:', ws.name) || '').trim();
  if (!name) return;
  ws.name = name;
  renderWsSelect();
  saveWorkspaces();
}

function duplicateWorkspace() {
  const ws = workspaces.find(w => w.id === activeWsId);
  if (!ws) return;
  saveNow();
  const copy = { id: uid(), name: ws.name + ' copy', createdAt: Date.now(), updatedAt: Date.now(),
                 data: JSON.parse(JSON.stringify(ws.data)) };
  workspaces.push(copy);
  activeWsId = copy.id;
  stopAllTx();
  applySettings(copy.data);
  renderWsSelect();
  saveWorkspaces();
  log('Duplicated workspace: ' + copy.name, 'ok');
}

function deleteWorkspace() {
  const ws = workspaces.find(w => w.id === activeWsId);
  if (!ws) return;
  // "Default" is permanent - reset it to factory settings in place instead of deleting.
  if (ws.name === 'Default') {
    if (!confirm('Reset workspace "Default" to factory settings? This cannot be undone.')) return;
    stopAllTx();
    ws.data = defaultWorkspaceData();
    delete ws.hwWarnDismissed;
    ws.updatedAt = Date.now();
    applySettings(ws.data);
    renderWsSelect();
    saveWorkspaces();
    log('Reset workspace: Default', 'warn');
    return;
  }
  if (!confirm(`Delete workspace "${ws.name}"? This cannot be undone.`)) return;
  workspaces = workspaces.filter(w => w.id !== activeWsId);
  if (workspaces.length === 0) {
    workspaces.push({ id: uid(), name: 'Default', createdAt: Date.now(), updatedAt: Date.now(),
                      data: defaultWorkspaceData() });
  }
  activeWsId = workspaces[0].id;
  stopAllTx();
  applySettings(workspaces[0].data);
  renderWsSelect();
  saveWorkspaces();
  log('Deleted workspace: ' + ws.name, 'warn');
}

function exportWorkspace() {
  const ws = workspaces.find(w => w.id === activeWsId);
  if (!ws) return;
  saveNow();
  const blob = new Blob([JSON.stringify({ name: ws.name, data: ws.data }, null, 2)],
                        { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'sloppycan_' + ws.name.replace(/[^\w.-]+/g, '_') + '.json';
  a.click();
  URL.revokeObjectURL(url);
}

function importWorkspace(file) {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      // Parsed and sanitised in full before anything is pushed or activated: a file that fails
      // either step leaves the current workspace exactly as it was.
      const obj = JSON.parse(reader.result);
      if (!obj?.data || typeof obj.data !== 'object' || Array.isArray(obj.data))
        throw new Error('not a workspace file');
      const ws = { id: uid(), name: String(obj.name || 'Imported'),
                   createdAt: Date.now(), updatedAt: Date.now(),
                   data: sanitizeWorkspaceData(obj.data) };
      // A shared file must not quietly point the socket adapter at someone else's server, which
      // would see every frame sent and could feed back invented traffic. Loopback is kept;
      // anything else is dropped and named, so a trusted LAN tunnel is one paste away.
      let sockHost = '';
      try { sockHost = new URL(ws.data.socketUrl.replace(/^socket:/i, 'ws:')).hostname; } catch (_) {}
      if (!/^(127(\.\d{1,3}){3}|localhost|\[::1\])$/.test(sockHost)) {
        log(`Import: socket tunnel URL ${ws.data.socketUrl} was not kept - re-enter it if you trust it`, 'warn');
        ws.data.socketUrl = defaultWorkspaceData().socketUrl;
      }
      saveNow();  // include edits made while the file was being read
      stopAllTx();
      workspaces.push(ws);
      activeWsId = ws.id;
      applySettings(ws.data);
      renderWsSelect();
      saveWorkspaces();
      log('Imported workspace: ' + ws.name, 'ok');
    } catch (e) { log('Import failed: ' + e.message, 'err'); }
  };
  reader.onerror = () => log('Workspace read failed', 'err');
  reader.readAsText(file);
}

function toggleWsMenu() {
  const panel = _el('wsMenu');
  const open = panel.style.display !== 'none';
  panel.style.display = open ? 'none' : 'flex';
  if (!open) {
    updateWsDeleteLabel();
    setTimeout(() => {
      const close = (e) => {
        if (!panel.contains(e.target) && e.target.id !== 'wsMenuBtn') {
          panel.style.display = 'none';
          document.removeEventListener('click', close);
        }
      };
      document.addEventListener('click', close);
    }, 0);
  }
}
function closeWsMenu() { _el('wsMenu').style.display = 'none'; }

// Unified Help panel (#10) - filter syntax + byte colours + Notch workflow + view notes.
function toggleHelp() {
  const panel = _el('helpPanel');
  const open = panel.style.display !== 'none';
  panel.style.display = open ? 'none' : 'block';
  if (!open) {
    setTimeout(() => {
      const close = (e) => {
        if (!panel.contains(e.target) && !e.target.closest('#helpBtn')) {
          panel.style.display = 'none';
          document.removeEventListener('click', close);
        }
      };
      document.addEventListener('click', close);
    }, 0);
  }
}

// A popover anchored to its button: toggles (or forces open / closed), and closes on a click
// outside both. toggleNotchPanel's shape: the old listener is always dropped first, so open/close
// cycles never stack them. Not named togglePopover: an inline onclick resolves names on the element
// first, so that would call the button's own HTMLElement.togglePopover() and throw.
const _popoverClosers = new Map();
function toggleDropdown(menuId, btnId, open) {
  const menu = _el(menuId);
  if (!menu) return;
  if (open === undefined) open = menu.style.display === 'none';
  const old = _popoverClosers.get(menuId);
  if (old) { document.removeEventListener('click', old); _popoverClosers.delete(menuId); }
  menu.style.display = open ? 'flex' : 'none';
  if (!open) return;
  setTimeout(() => {
    const close = (e) => {
      if (menu.contains(e.target) || e.target.closest('#' + btnId)) return;
      toggleDropdown(menuId, btnId, false);
    };
    _popoverClosers.set(menuId, close);
    document.addEventListener('click', close);
  }, 0);
}

// Connect popover - holds all adapter settings + a confirm Connect button (#1).
// Anchored to the header Connect button; outside-click closes (same pattern as the menus above).
let connectOpener = null;
function toggleConnectPopover(forceOpen, opener = _el('connectBtn')) {
  const panel = _el('connectPopover');
  if (forceOpen !== true && panel.style.display !== 'none') return closeConnectPopover();
  connectOpener = opener;
  panel.style.display = 'flex';
  _el('connectBtn').setAttribute('aria-expanded', 'true');
  document.querySelector('.welcome-connect').setAttribute('aria-expanded', 'true');
  document.addEventListener('click', outsideConnectPopover);
  document.addEventListener('keydown', escapeConnectPopover);
  // The welcome tile follows the popover in tab order.
  if (opener.matches('.welcome-connect')) _el('adapterType').focus();
}
function outsideConnectPopover(e) {
  if (!e.target.closest('#connectPopover, #connectBtn, .welcome-connect')) closeConnectPopover();
}
function escapeConnectPopover(e) {
  if (e.key !== 'Escape' || e._scEscHandled) return;
  e._scEscHandled = true;
  const opener = connectOpener;
  closeConnectPopover();
  opener.focus();
}
function closeConnectPopover() {
  _el('connectPopover').style.display = 'none';
  _el('connectBtn').setAttribute('aria-expanded', 'false');
  document.querySelector('.welcome-connect').setAttribute('aria-expanded', 'false');
  connectOpener = null;
  document.removeEventListener('click', outsideConnectPopover);
  document.removeEventListener('keydown', escapeConnectPopover);
}
function normalizeSocketTunnelUrl(raw) {
  let v = String(raw || '').trim();
  if (!v) throw new Error('Socket tunnel URL is required');
  const isHttps = typeof window !== 'undefined' && window.location && window.location.protocol === 'https:';
  if (/^socket:\/\//i.test(v)) {
    v = (isHttps ? 'wss://' : 'ws://') + v.slice('socket://'.length);
  } else if (!/^wss?:\/\//i.test(v)) {
    v = (isHttps ? 'wss://' : 'ws://') + v;
  }
  let url;
  try { url = new URL(v); }
  catch (_) { throw new Error('Socket tunnel URL must be a valid endpoint (e.g. socket://host:port or ws://host:port)'); }
  if (!/^wss?:$/.test(url.protocol)) throw new Error('Socket tunnel URL must use socket://, ws://, or wss://');
  if (!url.hostname) throw new Error('Socket tunnel URL must include a host');
  return url.toString();
}
// Persist only non-sensitive endpoint coordinates; credentials/query/hash are intentionally dropped.
function sanitizeSocketTunnelUrlForSave(raw) {
  const v = String(raw || '').trim();
  if (!v) return '';
  const isSocketProto = /^socket:\/\//i.test(v);
  const isHttps = typeof window !== 'undefined' && window.location && window.location.protocol === 'https:';
  let toParse = isSocketProto ? ((isHttps ? 'wss://' : 'ws://') + v.slice('socket://'.length)) : (!/^wss?:\/\//i.test(v) ? ((isHttps ? 'wss://' : 'ws://') + v) : v);
  try {
    const url = new URL(toParse);
    if (!/^wss?:$/.test(url.protocol)) return '';
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    if (isSocketProto) {
      return 'socket://' + url.host + (url.pathname === '/' ? '' : url.pathname);
    }
    return url.toString();
  } catch (_) {
    return '';
  }
}
function updateAdapterSettingsUi() {
  const adapter = _el('adapterType')?.value || 'serial';
  const row = _el('socketTunnelRow');
  const input = _el('socketTunnelUrl');
  if (row) row.style.display = adapter === 'socket' ? 'flex' : 'none';
  if (input) input.disabled = adapter !== 'socket' || _el('adapterType').disabled;
}

// Autosave: one delegated listener persists any settings-control change/input,
// instead of editing the many inline handlers. Debounced; ignored while restoring.
document.addEventListener('change', e => {
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA')) scheduleSave();
});
document.addEventListener('input', e => {
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) scheduleSave();
});

// ── Startup ──────────────────────────────────────────────────────────────────
log('sloppyCAN ready. Click Connect to open your serial adapter.', 'ok');
updateAdapterSettingsUi();

// Restore global UI prefs + workspaces (with one-time migration from legacy keys)
let _prefs = {};
try { _prefs = JSON.parse(localStorage.getItem('slcanPrefs') || '{}'); } catch(_) {}

let _wsStore = null, _wsRaw = null;
try { _wsRaw = localStorage.getItem('slcanWorkspaces'); _wsStore = JSON.parse(_wsRaw || 'null'); } catch(_) {}
// A store that is not what saveWorkspaces writes must not stop the app starting: keep the entries
// that are workspaces, sanitise their data, and park the raw string if anything was dropped.
const _wsAll = (_wsStore && Array.isArray(_wsStore.list)) ? _wsStore.list : [];
const _wsList = _wsAll
  .filter(w => w && typeof w === 'object' && typeof w.id === 'string' && typeof w.name === 'string')
  .map(w => Object.assign({}, w, { data: sanitizeWorkspaceData(w.data) }));
if (_wsRaw && (_wsList.length < _wsAll.length || !_wsList.length)) {
  try { localStorage.setItem('slcanWorkspaces.corrupt', _wsRaw); } catch(_) {}
  log(_wsList.length
    ? `${_wsAll.length - _wsList.length} saved workspace(s) were unreadable and were dropped (raw copy kept in localStorage 'slcanWorkspaces.corrupt')`
    : `Saved workspaces were unreadable - starting a fresh Default workspace (raw copy kept in localStorage 'slcanWorkspaces.corrupt')`, 'warn');
}

if (_wsList.length) {
  workspaces = _wsList;
  activeWsId = (_wsStore.activeId && workspaces.some(w => w.id === _wsStore.activeId))
    ? _wsStore.activeId : workspaces[0].id;
} else {
  // First run (or pre-workspaces install): migrate legacy pins/colours/notes into "Default".
  const data = defaultWorkspaceData();
  try { data.pins   = JSON.parse(localStorage.getItem('slcanPins')   || '[]'); } catch(_) {}
  try { data.colors = JSON.parse(localStorage.getItem('slcanColors') || '[]'); } catch(_) {}
  try { data.notes  = JSON.parse(localStorage.getItem('slcanNotes')  || '[]'); } catch(_) {}
  const def = { id: uid(), name: 'Default', createdAt: Date.now(), updatedAt: Date.now(), data };
  workspaces = [def];
  activeWsId = def.id;
  try {
    localStorage.removeItem('slcanPins');
    localStorage.removeItem('slcanColors');
    localStorage.removeItem('slcanNotes');
  } catch(_) {}
}

window.graphScheduleSave = scheduleSave; // let graph.js persist signal add/remove
window.j1939ScheduleSave = scheduleSave; // let j1939.js persist the J1939 / NMEA 2000 / ISOBUS tab's mode
window.ingestFrame = ingestFrame; // let chademo.js demo loop replay frames into the pipeline
// Forward a Carlito telemetry frame ({id,isExt,isRtr,dlc,data[]}). Ingested once (RX pipeline +
// dashboards); only when the bus can actually transmit (open, connected, NOT listen-only) is it also
// sent on the wire and the single dump/ID-list entry tagged "FW" (gateway model: counts as RX+TX,
// shown once). Otherwise (no bus, or listen-only monitoring) it's a plain RX inject with no transmit -
// transmitting in listen-only makes the adapter reject every frame with BELL (0x07).
window.canForward = function (frame) {
  const txReady = obdBusReady(); // bus open + connected + not listen-only (canonical TX-ready check)
  ingestFrame(frame, { fwd: txReady });
  if (!txReady) return;
  // Fire-and-forget; the write is serialized inside sendCommand. txTransmitRaw is async, so swallow
  // any late rejection on the returned promise after reporting it.
  // Returned so a caller that must keep its own frames in order (script-link.js) can await it.
  return txTransmitRaw({
    id: frame.id >>> 0, isExt: !!frame.isExt, isRtr: !!frame.isRtr,
    dlc: frame.dlc != null ? frame.dlc : frame.data.length, data: frame.data,
  }).catch(logTxErr);
};
window.fuzzScheduleSave  = scheduleSave; // let fuzz.js persist config changes
window.obdScheduleSave   = scheduleSave; // persist OBD sub-mode + watch selection
window.xcpScheduleSave   = scheduleSave; // let xcp.js persist CRO/DTO/byte-order config
window.xcpDemoActive     = () => demoMode; // demo XCP slave answers only in Demo mode
window.canopenScheduleSave = scheduleSave; // let canopen.js persist node/SDO config
window.canopenDemoActive   = () => demoMode; // demo CANopen node answers only in Demo mode
window.dronecanScheduleSave = scheduleSave; // let dronecan.js persist node-ID/publish config
window.demoIsActive        = () => demoMode; // let modules gate demo-base-traffic switching

applyPrefs(_prefs);
renderWsSelect();
applySettings(workspaces.find(w => w.id === activeWsId).data);
saveWorkspaces();
saveGlobalPrefs();

// Delegated click on ID list - survives innerHTML rerenders; ignore pin button clicks
document.getElementById('frameBody').addEventListener('click', e => {
  const row = e.target.closest('tr');
  if (e.target.closest('[data-pin]')) {
    e.stopPropagation();   // a pin click is not an "outside click" for the Notch panel
    if (row && row.dataset.key) togglePin(row.dataset.key);
    return;
  }
  if (!row || !row.dataset.key) return;
  const f = frames.get(row.dataset.key);
  if (f) inspectFrame(f);
});

// Right-click an ID list row → minimal "Graph this ID" menu
document.getElementById('frameBody').addEventListener('contextmenu', e => {
  const row = e.target.closest('tr');
  if (!row || !row.dataset.key || !window.graphContextMenu) return;
  e.preventDefault();
  window.graphContextMenu(e.clientX, e.clientY, row.dataset.key);
});

// ── Onboarding arrow (welcome screen) ───────────────────────────────────────
// The welcome's Connect tile draws an arrow from itself to the Connect popover's button and
// pulses it. Geometry is recomputed on resize so it never goes stale.
(function onboardSpotlight() {
  const svg  = document.getElementById('onboardArrow');
  const path = document.getElementById('oaPath');
  if (!svg || !path) return;

  let activeChip = null, activeTarget = null;

  // Point on rect r's border along the line from its centre toward (tx, ty).
  function edgePoint(r, tx, ty) {
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const dx = tx - cx, dy = ty - cy;
    if (!dx && !dy) return { x: cx, y: cy };
    const sx = dx ? (r.width / 2) / Math.abs(dx) : Infinity;
    const sy = dy ? (r.height / 2) / Math.abs(dy) : Infinity;
    const s = Math.min(sx, sy);
    return { x: cx + dx * s, y: cy + dy * s };
  }

  function draw() {
    if (!activeChip || !activeTarget) return;
    const c = activeChip.getBoundingClientRect();
    const t = activeTarget.getBoundingClientRect();
    if (!t.width || !t.height) { hide(); return; }   // target hidden → bail
    const s = edgePoint(c, t.left + t.width / 2, t.top + t.height / 2);
    const e = edgePoint(t, c.left + c.width / 2, c.top + c.height / 2);
    const dx = e.x - s.x, dy = e.y - s.y;
    const len = Math.hypot(dx, dy) || 1;
    const bend = Math.min(70, len * 0.18);           // gentle arc, perpendicular to the line
    const mx = (s.x + e.x) / 2 + (-dy / len) * bend;
    const my = (s.y + e.y) / 2 + ( dx / len) * bend;
    path.setAttribute('d', `M ${s.x} ${s.y} Q ${mx} ${my} ${e.x} ${e.y}`);
  }

  let _autoT = 0;

  // Draw the arrow from a source element to a target element, optionally auto-hiding after autoMs.
  function showArrowBetween(sourceEl, target, autoMs) {
    if (!sourceEl || !target) return;
    clearTimeout(_autoT);
    if (activeTarget && activeTarget !== target) activeTarget.classList.remove('onboard-pulse');
    activeChip = sourceEl; activeTarget = target;
    target.classList.add('onboard-pulse');
    svg.classList.add('show');
    draw();
    if (autoMs) _autoT = setTimeout(hide, autoMs);
  }

  function hide() {
    clearTimeout(_autoT);
    if (activeTarget) activeTarget.classList.remove('onboard-pulse');
    activeChip = activeTarget = null;
    svg.classList.remove('show');
  }

  // Programmatic trigger (the welcome's Connect tile).
  window.onboardArrowTo = (sourceEl, targetSel, ms) => showArrowBetween(sourceEl, document.querySelector(targetSel), ms);

  window.addEventListener('resize', draw);
})();
