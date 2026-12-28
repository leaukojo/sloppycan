// ── fuzz.js ───────────────────────────────────────────────────────────────────
// Self-contained CAN fuzzing module (same bolt-on pattern as graph.js /
// j1939.js). Transmits crafted frames with varied ID / DLC / payload.
// All wire I/O goes through the core seam window.fuzzTxFrame(id,isExt,dlc,bytes) 
// so both SLCAN and gs_usb work.
// Integration points in the core (all optional-chained):
//   window.fuzzTxFrame / fuzzBusReady / fuzzObservedIds  (provided by sloppycan.js)
//   window.fuzzOnShow / fuzzStop / fuzzCollect / fuzzApply  (provided here)
//   window.fuzzScheduleSave  (= scheduleSave, set at startup)
//   switchViewTab 'fuzz' case, disconnectSerial → fuzzStop().

// ── State ──
let fuzzCfg = fuzzDefaultCfg();
let fuzzRunning = false;
let fuzzTimer = null;
let fuzzCount = 0;
let fuzzBusy = false;
let fuzzRun = null;
const FUZZ_MAX_FAILS = 5;   // auto-stop after this many consecutive TX failures (e.g. adapter unplugged)
const FUZZ_BURST_MAX = 500; // frames per tick; mirrored in #fuzzBurst's max
let fzFailStreak = 0;
// run-time cursors (not persisted)
let fzIdCur = 0, fzObsCur = 0, fzDlcCur = 0, fzSeqBits = 0, fzSweepCur = 0;
let fzByteInc = [0,0,0,0,0,0,0,0];

function fuzzDefaultCfg() {
  return {
    idMode: 'range', isExt: false,
    idStart: 0x000, idEnd: 0x7FF, idScan: 'seq',
    singleId: 0x7DF, obsScan: 'seq',
    dlcMode: 'fixed', dlcFixed: 8,
    payMode: 'random',
    randomBytes: [true,true,true,true,true,true,true,true],
    byteMasks: Array.from({length:8}, () => ({ mode:'rand', value:0 })),
    bitGrid: Array.from({length:8}, () => Array.from({length:8}, () => 'fuzz')),
    bitPat: 'rand',
    gap: 50, burst: 1
  };
}

// The mode switches are .seg groups: <div class="seg" data-fuzz="fuzzIdMode"> holding
// <button data-v="range">. The active button is the group's value.
const fuzzSegGet = n => { const b = document.querySelector(`.seg[data-fuzz="${n}"] button.active`); return b ? b.dataset.v : undefined; };
function fuzzSegSet(n, v) {
  document.querySelectorAll(`.seg[data-fuzz="${n}"] button`).forEach(b => b.classList.toggle('active', b.dataset.v === v));
}

// ── One-time dynamic UI build ──
function fuzzInitUI() {
  // One delegated listener for every .seg group.
  document.getElementById('fuzzWrap').addEventListener('click', e => {
    const b = e.target.closest('.seg[data-fuzz] button');
    if (!b) return;
    fuzzSegSet(b.parentElement.dataset.fuzz, b.dataset.v);
    fuzzCfgChange();
  });
  // Random-mode byte checkboxes
  const rb = document.getElementById('fuzzRandomBytes');
  rb.innerHTML = '';
  for (let i = 0; i < 8; i++) {
    const lbl = document.createElement('label');
    lbl.className = 'fuzz-bytechk';
    lbl.innerHTML = `<input type="checkbox" data-bi="${i}" checked> ${i}`;
    lbl.querySelector('input').addEventListener('change', fuzzCfgChange);
    rb.appendChild(lbl);
  }
  // Per-byte mask table (Mode row + Value row)
  const mb = document.getElementById('fuzzMaskBody');
  let modeRow = '<tr><td class="fuzz-mask-lbl">Mode</td>';
  let valRow  = '<tr><td class="fuzz-mask-lbl">Fixed value</td>';
  for (let i = 0; i < 8; i++) {
    modeRow += `<td><select class="fuzz-sel fuzz-msel" data-bi="${i}">
      <option value="rand">rand</option><option value="fixed">fixed</option><option value="inc">inc</option></select></td>`;
    valRow  += `<td><input type="text" class="fuzz-hex fuzz-mval" data-bi="${i}" value="00" maxlength="2"></td>`;
  }
  mb.innerHTML = modeRow + '</tr>' + valRow + '</tr>';
  mb.querySelectorAll('.fuzz-msel, .fuzz-mval').forEach(el =>
    el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', fuzzCfgChange));
  // 8×8 bit grid (rows = bytes, cols = bits MSB-left)
  const g = document.getElementById('fuzzBitgrid');
  g.innerHTML = '';
  for (let r = 0; r < 8; r++) {
    const row = document.createElement('div');
    row.className = 'fuzz-grid-row';
    const tag = document.createElement('span');
    tag.className = 'fuzz-grid-tag';
    tag.textContent = 'B' + r;
    row.appendChild(tag);
    for (let c = 0; c < 8; c++) {
      const cell = document.createElement('div');
      cell.className = 'fuzz-cell fuzz';
      cell.dataset.r = r; cell.dataset.c = c;
      cell.addEventListener('click', () => fuzzCycleCell(r, c, cell));
      row.appendChild(cell);
    }
    g.appendChild(row);
  }
}

const FZ_STATES = ['fuzz','always','never'];
function fuzzCycleCell(r, c, cell) {
  const cur = fuzzCfg.bitGrid[r][c];
  const next = FZ_STATES[(FZ_STATES.indexOf(cur) + 1) % 3];
  fuzzCfg.bitGrid[r][c] = next;
  cell.classList.remove('fuzz','always','never');
  cell.classList.add(next);
  if (window.fuzzScheduleSave) window.fuzzScheduleSave();
}

// ── Read DOM → fuzzCfg, refresh visibility, persist ──
function fuzzCfgChange() {
  const radio = fuzzSegGet;
  fuzzCfg.idMode  = radio('fuzzIdMode') || 'range';
  fuzzCfg.isExt   = document.getElementById('fuzzIsExt').value === '1';
  fuzzCfg.idStart = window.clampIdInput(document.getElementById('fuzzIdStart'), fuzzCfg.isExt);
  fuzzCfg.idEnd   = window.clampIdInput(document.getElementById('fuzzIdEnd'), fuzzCfg.isExt);
  fuzzCfg.idScan  = radio('fuzzIdScan') || 'seq';
  fuzzCfg.singleId = window.clampIdInput(document.getElementById('fuzzSingleId'), fuzzCfg.isExt);
  fuzzCfg.obsScan = radio('fuzzObsScan') || 'seq';
  fuzzCfg.dlcMode = radio('fuzzDlcMode') || 'fixed';
  fuzzCfg.dlcFixed = Math.min(8, Math.max(0, parseInt(document.getElementById('fuzzDlcFixed').value, 10) || 0));
  fuzzCfg.payMode = radio('fuzzPayMode') || 'random';
  fuzzCfg.bitPat  = radio('fuzzBitPat') || 'rand';
  fuzzCfg.gap     = Math.max(1, parseInt(document.getElementById('fuzzGap').value, 10) || 50);
  const burstEl = document.getElementById('fuzzBurst');
  fuzzCfg.burst   = Math.min(FUZZ_BURST_MAX, Math.max(1, parseInt(burstEl.value, 10) || 1));
  // max="500" does not stop typing, so show the cap rather than a number that is not being sent.
  if (parseInt(burstEl.value, 10) > FUZZ_BURST_MAX) burstEl.value = FUZZ_BURST_MAX;
  document.querySelectorAll('#fuzzRandomBytes input').forEach(el => {
    fuzzCfg.randomBytes[+el.dataset.bi] = el.checked;
  });
  document.querySelectorAll('.fuzz-msel').forEach(el => {
    fuzzCfg.byteMasks[+el.dataset.bi].mode = el.value;
  });
  document.querySelectorAll('.fuzz-mval').forEach(el => {
    fuzzCfg.byteMasks[+el.dataset.bi].value = (parseInt(el.value, 16) || 0) & 0xFF;
  });

  // Visibility of the sub-option groups
  document.getElementById('fuzzRangeOpts').style.display    = fuzzCfg.idMode === 'range'    ? 'flex' : 'none';
  document.getElementById('fuzzSingleOpts').style.display   = fuzzCfg.idMode === 'single'   ? 'flex' : 'none';
  document.getElementById('fuzzObservedOpts').style.display = fuzzCfg.idMode === 'observed' ? 'flex' : 'none';
  document.getElementById('fuzzRandomOpts').style.display   = fuzzCfg.payMode === 'random'  ? 'flex' : 'none';
  document.getElementById('fuzzMaskOpts').style.display     = fuzzCfg.payMode === 'mask'    ? 'block' : 'none';
  document.getElementById('fuzzBitgridOpts').style.display  = fuzzCfg.payMode === 'bitgrid' ? 'flex' : 'none';

  fuzzUpdateObservedNote();
  if (window.fuzzScheduleSave) window.fuzzScheduleSave();
}

// ── Frame generation ──
function fuzzIdMask() { return fuzzCfg.isExt ? 0x1FFFFFFF : 0x7FF; }

function fuzzNextId() {
  const mask = fuzzIdMask();
  if (fuzzCfg.idMode === 'single') return fuzzCfg.singleId & mask;
  if (fuzzCfg.idMode === 'observed') {
    const list = window.fuzzObservedIds ? window.fuzzObservedIds(fuzzCfg.isExt) : [];
    if (!list.length) return null;
    if (fuzzCfg.obsScan === 'rand') return list[Math.floor(Math.random() * list.length)] & mask;
    return list[(fzObsCur++) % list.length] & mask;
  }
  // range
  let lo = fuzzCfg.idStart & mask, hi = fuzzCfg.idEnd & mask;
  if (hi < lo) { const t = lo; lo = hi; hi = t; }
  const span = hi - lo + 1;
  if (fuzzCfg.idScan === 'rand') return (lo + Math.floor(Math.random() * span)) & mask;
  return (lo + ((fzIdCur++) % span)) & mask;
}

function fuzzNextDlc() {
  if (fuzzCfg.dlcMode === 'rand') return Math.floor(Math.random() * 9);
  if (fuzzCfg.dlcMode === 'inc')  return (fzDlcCur++) % 9;
  return fuzzCfg.dlcFixed;
}

function fuzzBitgridByte(r) {
  // base from always(1)/never(0); fuzz bits filled per pattern by caller helpers
  let v = 0;
  for (let c = 0; c < 8; c++) if (fuzzCfg.bitGrid[r][c] === 'always') v |= (1 << (7 - c));
  return v;
}

function fuzzNextPayload(dlc) {
  const out = new Array(dlc);
  if (fuzzCfg.payMode === 'mask') {
    for (let i = 0; i < dlc; i++) {
      const m = fuzzCfg.byteMasks[i] || { mode:'rand', value:0 };
      out[i] = m.mode === 'fixed' ? (m.value & 0xFF)
             : m.mode === 'inc'   ? ((fzByteInc[i]++) & 0xFF)
             : Math.floor(Math.random() * 256);
    }
    return out;
  }
  if (fuzzCfg.payMode === 'bitgrid') {
    // Collect fuzz-bit positions in row-major, MSB-left order (within dlc bytes).
    const pos = [];
    for (let r = 0; r < dlc; r++)
      for (let c = 0; c < 8; c++)
        if (fuzzCfg.bitGrid[r][c] === 'fuzz') pos.push([r, c]);
    for (let i = 0; i < dlc; i++) out[i] = fuzzBitgridByte(i) & 0xFF;
    if (pos.length) {
      if (fuzzCfg.bitPat === 'sweep') {
        const [r, c] = pos[(fzSweepCur++) % pos.length];
        out[r] |= (1 << (7 - c));
      } else if (fuzzCfg.bitPat === 'seq') {
        const n = fzSeqBits++;
        // Use float division, not `>>`, to address bit k: `n >> k` masks k to 0–31 so a fuzz grid with
        // >31 cells would alias/lose high bits. This keeps a clean sweep up to ~52 cells (Number safe int).
        pos.forEach(([r, c], k) => { if (Math.floor(n / 2 ** k) % 2) out[r] |= (1 << (7 - c)); });
      } else { // rand
        pos.forEach(([r, c]) => { if (Math.random() < 0.5) out[r] |= (1 << (7 - c)); });
      }
    }
    return out;
  }
  // random bytes (only the enabled indices vary; others stay 0)
  for (let i = 0; i < dlc; i++) out[i] = fuzzCfg.randomBytes[i] ? Math.floor(Math.random() * 256) : 0;
  return out;
}

// ── Run loop ──
async function fuzzTick() {
  if (!fuzzRunning || fuzzBusy) return;
  const { signal } = fuzzRun;
  // Gate on full TX-readiness (open bus AND not listen-only), not just bus-ready, so toggling
  // listen-only mid-run halts immediately instead of waiting for FUZZ_MAX_FAILS write failures.
  if (!fuzzTxReady()) { fuzzStop(); return; }
  fuzzBusy = true;
  try {
    for (let b = 0; b < fuzzCfg.burst; b++) {
      const id = fuzzNextId();
      if (id === null) continue; // observed mode with empty list
      const dlc = fuzzNextDlc();
      const bytes = fuzzNextPayload(dlc);
      const ok = await window.fuzzTxFrame(id, fuzzCfg.isExt, dlc, bytes, null, signal);
      if (signal.aborted) return; // a restart owns its own counters and burst
      if (ok) { fuzzCount++; fzFailStreak = 0; }
      else if (++fzFailStreak >= FUZZ_MAX_FAILS) {
        if (window.log) window.log(`Fuzzer stopped: ${FUZZ_MAX_FAILS} consecutive TX failures`, 'err');
        fuzzStop();
        break;
      }
    }
  } finally {
    if (!signal.aborted) fuzzBusy = false;
  }
  fuzzUpdateIndicator();
}

function fuzzToggleRun() {
  if (fuzzRunning) { fuzzStop(); return; }
  // TX disabled when no open bus or listen-only - reveal the inline hint (instead of an alert).
  if (!fuzzTxReady()) { const hint = document.getElementById('fuzzTxHint'); if (hint) hint.style.display = ''; return; }
  if (!confirm('Start fuzzing? This transmits crafted frames onto the bus and can affect a live vehicle. Only proceed on a bus you control.')) return;
  fuzzCount = 0;
  fzIdCur = fzObsCur = fzDlcCur = fzSeqBits = fzSweepCur = fzFailStreak = 0;
  fzByteInc = [0,0,0,0,0,0,0,0];
  fuzzRun = new AbortController();
  fuzzRunning = true;
  fuzzTimer = setInterval(fuzzTick, fuzzCfg.gap);
  if (window.txAutoExpand) window.txAutoExpand();
  fuzzUpdateIndicator();
}

// The interval is armed once at start, so a Gap edit mid-run re-arms it - on the input's CHANGE
// (Enter, blur, spinner), never per keystroke: typing 250 passes through a 2 ms gap on the way.
function fuzzGapCommit() {
  fuzzCfgChange();
  if (!fuzzRunning || !fuzzTimer) return;
  clearInterval(fuzzTimer);
  fuzzTimer = setInterval(fuzzTick, fuzzCfg.gap);
}

function fuzzStop() {
  if (fuzzTimer) { clearInterval(fuzzTimer); fuzzTimer = null; }
  fuzzRun?.abort();
  fuzzRun = null;
  fuzzBusy = false;
  fuzzRunning = false;
  fuzzUpdateIndicator();
}

// TX is allowed only on an open bus that isn't listen-only (mirror obdBusReady).
function fuzzTxReady() {
  if (window.txReady) return window.txReady();
  return !!(window.fuzzBusReady && window.fuzzBusReady()) && !document.getElementById('listenOnly').checked;
}

function fuzzUpdateIndicator() {
  const startBtn = document.getElementById('fuzzStartBtn');
  if (startBtn) {
    startBtn.textContent = fuzzRunning ? 'Stop' : 'Start';
    startBtn.classList.toggle('running', fuzzRunning);
    startBtn.classList.toggle('primary', !fuzzRunning);
  }
  // Only ever hide the hint here (when ready or running); it's revealed on attempt in fuzzToggleRun,
  // so it isn't shown before the user tries to start fuzzing.
  const hint = document.getElementById('fuzzTxHint');
  if (hint && (fuzzRunning || fuzzTxReady())) hint.style.display = 'none';
  const counter = document.getElementById('fuzzCounter');
  if (counter) counter.textContent = `${fuzzCount} frames sent`;
  const badge = document.getElementById('fuzzActiveBadge');
  if (badge) badge.style.display = fuzzRunning ? 'inline-flex' : 'none';
  const bc = document.getElementById('fuzzActiveCount');
  if (bc) bc.textContent = fuzzCount;
  if (window.renderTxModuleRows) window.renderTxModuleRows();   // mirror into the TX Scheduler
}

// Summary of the frames the fuzzer is currently transmitting, for the read-only
// TX-Scheduler mirror row. Returns null when not running.
window.fuzzModuleSummary = function () {
  if (!fuzzRunning) return null;
  const w = fuzzCfg.isExt ? 8 : 3;
  const h = v => (v >>> 0).toString(16).toUpperCase().padStart(w, '0');
  let idText;
  if (fuzzCfg.idMode === 'single')        idText = h(fuzzCfg.singleId);
  else if (fuzzCfg.idMode === 'observed') idText = 'observed IDs';
  else                                    idText = `${h(fuzzCfg.idStart)}–${h(fuzzCfg.idEnd)}`;
  return { idText, ext: fuzzCfg.isExt, dataText: 'randomized', periodText: `~${fuzzCfg.gap} ms`,
           note: `Fuzzer · ${fuzzCfg.idMode}` };
};

// ── Tab show + persistence hooks ──
// The observed-ID count, so the user knows the target pool. Follows the Std / Ext select.
function fuzzUpdateObservedNote() {
  const note = document.getElementById('fuzzObservedNote');
  if (note && window.fuzzObservedIds) {
    note.textContent = `${window.fuzzObservedIds(fuzzCfg.isExt).length} ${fuzzCfg.isExt ? 'ext' : 'std'} IDs`;
  }
}

window.fuzzOnShow = function () {
  fuzzUpdateObservedNote();
  fuzzUpdateIndicator();   // refresh the TX-disabled hint for the current bus state
};

window.fuzzStop = fuzzStop;

window.fuzzCollect = function () {
  // Deep-ish copy of the serializable config (never the run state).
  return {
    idMode: fuzzCfg.idMode, isExt: fuzzCfg.isExt,
    idStart: fuzzCfg.idStart, idEnd: fuzzCfg.idEnd, idScan: fuzzCfg.idScan,
    singleId: fuzzCfg.singleId, obsScan: fuzzCfg.obsScan,
    dlcMode: fuzzCfg.dlcMode, dlcFixed: fuzzCfg.dlcFixed,
    payMode: fuzzCfg.payMode,
    randomBytes: [...fuzzCfg.randomBytes],
    byteMasks: fuzzCfg.byteMasks.map(m => ({ mode: m.mode, value: m.value })),
    bitGrid: fuzzCfg.bitGrid.map(row => [...row]),
    bitPat: fuzzCfg.bitPat, gap: fuzzCfg.gap, burst: fuzzCfg.burst
  };
};

window.fuzzApply = function (cfg) {
  fuzzStop(); // never auto-run on load/workspace switch
  const def = fuzzDefaultCfg();
  fuzzCfg = Object.assign(fuzzDefaultCfg(), (cfg && typeof cfg === 'object') ? cfg : {});
  // A workspace file is untrusted: the enums feed a querySelector and classList.add, so anything
  // off-list falls back to its default rather than throwing halfway through applySettings.
  const ENUMS = { idMode: ['range', 'single', 'observed'], idScan: ['seq', 'rand'], obsScan: ['seq', 'rand'],
                  dlcMode: ['fixed', 'rand', 'inc'], payMode: ['random', 'mask', 'bitgrid'], bitPat: ['rand', 'seq', 'sweep'] };
  for (const [k, ok] of Object.entries(ENUMS)) if (!ok.includes(fuzzCfg[k])) fuzzCfg[k] = def[k];
  fuzzCfg.isExt = !!fuzzCfg.isExt;
  for (const k of ['idStart', 'idEnd', 'singleId']) fuzzCfg[k] = (Number(fuzzCfg[k]) || 0) >>> 0;
  fuzzCfg.dlcFixed = Math.min(8, Math.max(0, parseInt(fuzzCfg.dlcFixed, 10) || 0));
  fuzzCfg.gap   = Math.max(1, parseInt(fuzzCfg.gap, 10) || 50);
  fuzzCfg.burst = Math.min(FUZZ_BURST_MAX, Math.max(1, parseInt(fuzzCfg.burst, 10) || 1));
  // Repair nested arrays if a partial/legacy object came in.
  if (!Array.isArray(fuzzCfg.randomBytes) || fuzzCfg.randomBytes.length !== 8)
    fuzzCfg.randomBytes = [true,true,true,true,true,true,true,true];
  fuzzCfg.randomBytes = fuzzCfg.randomBytes.map(Boolean);
  if (!Array.isArray(fuzzCfg.byteMasks) || fuzzCfg.byteMasks.length !== 8)
    fuzzCfg.byteMasks = Array.from({length:8}, () => ({ mode:'rand', value:0 }));
  fuzzCfg.byteMasks = fuzzCfg.byteMasks.map(m => (m && ['rand', 'fixed', 'inc'].includes(m.mode))
    ? { mode: m.mode, value: (m.value | 0) & 0xFF } : { mode: 'rand', value: 0 });
  if (!Array.isArray(fuzzCfg.bitGrid) || fuzzCfg.bitGrid.length !== 8)
    fuzzCfg.bitGrid = Array.from({length:8}, () => Array.from({length:8}, () => 'fuzz'));
  fuzzCfg.bitGrid = fuzzCfg.bitGrid.map(row => Array.from({length:8}, (_, c) =>
    (Array.isArray(row) && ['fuzz', 'always', 'never'].includes(row[c])) ? row[c] : 'fuzz'));
  fuzzWriteToDOM();
};

// Push fuzzCfg back into the form controls (used by fuzzApply + init).
function fuzzWriteToDOM() {
  const setRadio = fuzzSegSet;
  const hex = (v, w) => (v >>> 0).toString(16).toUpperCase().padStart(w, '0');
  setRadio('fuzzIdMode', fuzzCfg.idMode);
  document.getElementById('fuzzIsExt').value = fuzzCfg.isExt ? '1' : '0';
  const w = fuzzCfg.isExt ? 8 : 3;
  document.getElementById('fuzzIdStart').value = hex(fuzzCfg.idStart, w);
  document.getElementById('fuzzIdEnd').value   = hex(fuzzCfg.idEnd, w);
  setRadio('fuzzIdScan', fuzzCfg.idScan);
  document.getElementById('fuzzSingleId').value = hex(fuzzCfg.singleId, w);
  setRadio('fuzzObsScan', fuzzCfg.obsScan);
  setRadio('fuzzDlcMode', fuzzCfg.dlcMode);
  document.getElementById('fuzzDlcFixed').value = fuzzCfg.dlcFixed;
  setRadio('fuzzPayMode', fuzzCfg.payMode);
  setRadio('fuzzBitPat', fuzzCfg.bitPat);
  document.getElementById('fuzzGap').value = fuzzCfg.gap;
  document.getElementById('fuzzBurst').value = fuzzCfg.burst;
  document.querySelectorAll('#fuzzRandomBytes input').forEach(el => { el.checked = !!fuzzCfg.randomBytes[+el.dataset.bi]; });
  document.querySelectorAll('.fuzz-msel').forEach(el => { el.value = fuzzCfg.byteMasks[+el.dataset.bi].mode; });
  document.querySelectorAll('.fuzz-mval').forEach(el => { el.value = (fuzzCfg.byteMasks[+el.dataset.bi].value & 0xFF).toString(16).toUpperCase().padStart(2, '0'); });
  document.querySelectorAll('#fuzzBitgrid .fuzz-cell').forEach(cell => {
    const st = fuzzCfg.bitGrid[+cell.dataset.r][+cell.dataset.c];
    cell.classList.remove('fuzz','always','never');
    cell.classList.add(st);
  });
  // sync visibility without re-persisting (call after DOM written)
  document.getElementById('fuzzRangeOpts').style.display    = fuzzCfg.idMode === 'range'    ? 'flex' : 'none';
  document.getElementById('fuzzSingleOpts').style.display   = fuzzCfg.idMode === 'single'   ? 'flex' : 'none';
  document.getElementById('fuzzObservedOpts').style.display = fuzzCfg.idMode === 'observed' ? 'flex' : 'none';
  document.getElementById('fuzzRandomOpts').style.display   = fuzzCfg.payMode === 'random'  ? 'flex' : 'none';
  document.getElementById('fuzzMaskOpts').style.display     = fuzzCfg.payMode === 'mask'    ? 'block' : 'none';
  document.getElementById('fuzzBitgridOpts').style.display  = fuzzCfg.payMode === 'bitgrid' ? 'flex' : 'none';
}

// ── Init (deferred: DOM is ready) ──
fuzzInitUI();
if (window._fuzzPending) window.fuzzApply(window._fuzzPending);
else fuzzWriteToDOM();
fuzzUpdateIndicator();
