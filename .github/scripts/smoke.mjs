// Headless-Chrome smoke test: the pages load clean, every module self-test passes (fresh and
// after demo traffic), each demo base traffic runs, and telemetry reaches the frame table.
//
//   npm install --no-save --no-package-lock puppeteer  (Node 24 in CI)
// If the Chrome download is unavailable, set PUPPETEER_EXECUTABLE_PATH to local Chrome/Chromium.
// The browser must allow local file URLs.
//   node .github/scripts/smoke.mjs [repo-root] [--update-golden]
//
// repo-root defaults to the checkout this script lives in; pass a copy to prove a check fails.
// --update-golden rewrites golden-frames.json after an INTENDED frame change (see golden-frames.mjs).
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import puppeteer from 'puppeteer';
import { runGolden, runGoldenPackers, PAYLOADS, COMMON } from './golden-frames.mjs';

const ARGS = process.argv.slice(2);
const UPDATE_GOLDEN = ARGS.includes('--update-golden');
const ROOT = resolve(ARGS.find(a => !a.startsWith('--')) || resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'));
const url = (f) => pathToFileURL(resolve(ROOT, f)).href;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Console errors that are not the page's fault. Keep this short and say why for each.
const CONSOLE_ALLOW = [
  // Google Fonts is the one external dependency; a runner without network fails to fetch it.
  (text, loc) => /fonts\.(googleapis|gstatic)\.com/.test(loc || '') || /fonts\.(googleapis|gstatic)\.com/.test(text),
  // A failing self-test also console.error()s its list; runSelfTests reports each failure itself.
  (text) => /self-test: \d+ failure/.test(text),
];

const failures = [];
const fail = (where, what) => failures.push(`[${where}] ${what}`);

const browser = await puppeteer.launch({
  headless: true,
  // GitHub's Ubuntu runners cannot start Chrome's sandbox.
  args: process.env.CI ? ['--no-sandbox', '--disable-setuid-sandbox'] : [],
});

// One tab, re-used; `where` names the step that is running so a failure says where it came from.
let where = 'setup';
const page = await browser.newPage();
page.on('pageerror', (e) => fail(where, 'page error: ' + (e && e.message || e)));
page.on('console', (m) => {
  if (m.type() !== 'error') return;
  const loc = m.location() && m.location().url;
  if (CONSOLE_ALLOW.some(ok => ok(m.text(), loc))) return;
  fail(where, 'console error: ' + m.text() + (loc ? ` (${loc})` : ''));
});
// Nothing this test does should prompt. Dismiss whatever does, and count it as a failure.
page.on('dialog', async (d) => {
  fail(where, `unexpected ${d.type()}: ${d.message()}`);
  await d.dismiss().catch(() => {});
});

async function load(file) {
  await page.goto(url(file), { waitUntil: 'load' });
  await sleep(300);   // let deferred modules finish their load-time work
}

// Every window.*SelfTest on the page. Return shapes differ (an array of failures, or
// { pass, failures }); both are normalised to a list here.
// `expected` filters failures a page is known to produce (see the bridge page below).
//
// HERMETICITY IS CHECKED, not assumed: each test runs twice and must give the same answer, and
// every form control's value, dcCfg and (with `sources`) every carlitoUplinkSources value must
// read the same after the run as before it. `sources` is off once demo traffic is running,
// because a bus-held command can expire on its own TTL while the tests run.
async function runSelfTests(label, expected = null, sources = true) {
  where = label;
  const res = await page.evaluate((sources) => {
    const snap = () => {
      const s = {};
      document.querySelectorAll('input, select, textarea').forEach((el, i) => {
        if (el.type === 'file') return;
        s['control ' + (el.id || el.name || '#' + i)] = (el.type === 'checkbox' || el.type === 'radio') ? el.checked : el.value;
      });
      if (typeof dcCfg !== 'undefined') s['dcCfg'] = JSON.stringify(dcCfg);
      if (sources) for (const k of Object.keys(window.carlitoUplinkSources || {})) {
        try { s['source ' + k] = String(JSON.stringify(window.carlitoUplinkSources[k]())); } catch (e) { s['source ' + k] = 'threw'; }
      }
      return s;
    };
    const norm = (v) => Array.isArray(v) ? v : (v && v.failures) || (v && v.pass === false ? ['failed'] : []);
    const call = (k) => { try { return norm(window[k]()); } catch (e) { return ['threw: ' + (e && e.stack || e)]; } };
    const before = snap();
    const out = {}, unstable = [];
    for (const k of Object.keys(window).filter(k => /SelfTest$/.test(k) && typeof window[k] === 'function')) {
      out[k] = call(k);
      // First lines only: a throw's stack names the call site, which differs between the two runs.
      const key = (r) => JSON.stringify(r.map(f => String(f).split('\n')[0]));
      if (key(call(k)) !== key(out[k])) unstable.push(k);
    }
    const after = snap();
    const changed = Object.keys(before).filter(k => before[k] !== after[k]).map(k => `${k}: ${before[k]} -> ${after[k]}`);
    return { out, unstable, changed };
  }, sources);
  const names = Object.keys(res.out);
  if (!names.length) fail(label, 'no window.*SelfTest functions found');
  for (const n of names) for (const f of res.out[n]) if (!(expected && expected.test(f))) fail(label, `${n}: ${f}`);
  for (const n of res.unstable) fail(label, `${n} gave a different answer on a second run (order-dependent)`);
  for (const c of res.changed) fail(label, `self-tests left state changed - ${c}`);
  return names;
}

// Every name an inline on*="..." handler calls must be a function ON WINDOW - the static check
// only proves it is declared somewhere, which a function private to a module's IIFE also is.
// Run on the live DOM, so rows the page has rendered by now are covered too.
async function checkHandlers(label) {
  const missing = await page.evaluate(() => {
    const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'return', 'function', 'typeof', 'new', 'catch']);
    const out = new Set();
    for (const el of document.querySelectorAll('*')) {
      for (const attr of el.getAttributeNames()) {
        if (!attr.startsWith('on')) continue;
        const code = el.getAttribute(attr);
        for (const m of code.matchAll(/(^|[^\w$.]|window\.)([A-Za-z_$][\w$]*)\s*\(/g)) {
          if (!KEYWORDS.has(m[2]) && typeof window[m[2]] !== 'function') out.add(`${attr}="${code}" calls ${m[2]}()`);
        }
      }
    }
    return [...out];
  });
  for (const m of missing) fail(label, `inline handler ${m}, which is not a function on window`);
}

// A packer that throws is skipped with a console.warn, not an error, so it is caught here.
page.on('console', (m) => {
  if (m.type() === 'warn' && /packer threw/.test(m.text())) fail(where, 'console warning: ' + m.text());
  // carlito.js names every flavor no loaded module packs or declares; on either page that is a gap.
  if (m.type() === 'info' && /nothing loaded to pack or declare/.test(m.text())) fail(where, 'console info: ' + m.text());
});

// ── 1. Page loads ────────────────────────────────────────────────────────────
where = 'load carlito-bridge.html';
await load('carlito-bridge.html');
// The bridge loads the packer modules without j1939.js, so two self-tests report the round
// trip they could not run there - by design, in words that say so. Anything else is a failure.
const bridgeTests = await runSelfTests('self-tests (carlito-bridge.html)', /j1939\.js is not loaded on this page/);
console.log('bridge self-tests found: ' + bridgeTests.join(', '));
await checkHandlers('handlers (carlito-bridge.html)');

// ── 1b. The bridge downlink sends every frame it was given ────────────────────
// carlito-bridge.js coalesces stale telemetry by id. A Fast Packet or DroneCAN multi-frame
// transfer sends every frame under one id (so do 127505's tank instances), so coalescing that
// keeps one frame per id corrupts every one of them. With a fake open SLCAN port whose send
// resolves at once (no timer, so a slow runner cannot make a batch go stale before the next
// message), nothing is stale: every frame canForward is handed must go out. Two messages per
// payload, because the slow ids ride every other one.
where = 'bridge downlink';
const lost = await page.evaluate(async (P) => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const sent = [], wanted = [];
  busIsOpen = true; port = {}; connMode = 'serial';
  document.getElementById('listenOnly').checked = false;
  sendCommand = async (line) => { sent.push(line); };
  const fwd = window.canForward;
  window.canForward = (f) => { wanted.push((f.id >>> 0).toString(16)); return fwd(f); };
  const lineId = (l) => parseInt(l[0] === 'T' ? l.slice(1, 9) : l.slice(1, 4), 16).toString(16);
  const count = (a) => a.reduce((m, k) => (m[k] = (m[k] || 0) + 1, m), {});
  const out = [];
  for (const name of ['boat', 'drone']) {
    sent.length = 0; wanted.length = 0;
    for (let i = 0; i < 2; i++) { window.carlitoDebugInjectTelemetry(P[name]); await sleep(300); }
    window.carlitoDebugInjectTelemetry(null);
    const w = count(wanted), s = count(sent.map(lineId));
    for (const id of Object.keys(w)) if (w[id] !== (s[id] || 0)) out.push(`${name}: id 0x${id.toUpperCase()} - ${w[id]} frame(s) forwarded, ${s[id] || 0} sent`);
    if (!wanted.length) out.push(`${name}: nothing was forwarded`);
  }
  window.canForward = fwd;
  return out;
}, PAYLOADS);
for (const l of lost) fail(where, l);

// Hold a mock write across disconnect. Neither the rest of its multi-frame
// batch nor another queued ID may follow the first fresh frame on reconnect.
where = 'bridge reconnect';
for (const issue of await page.evaluate(async () => {
  const issues = [], sent = [];
  let release;
  const held = new Promise(r => { release = r; });
  sendCommand = line => { sent.push(line); return sent.length === 1 ? held : Promise.resolve(); };
  const put = (id, value) => window.canForward({ id, data: [value] });
  put(1, 1); put(1, 2); put(2, 3);
  await Promise.resolve();
  await disconnectSerial();
  port = {}; busIsOpen = true;
  put(3, 4);
  await Promise.resolve();
  if (sent.join() !== 't001101,t003104') issues.push('new bridge blocked by old write: ' + sent);
  release();
  await new Promise(r => setTimeout(r, 0));
  if (sent.join() !== 't001101,t003104') issues.push('replayed old bridge frames: ' + sent);
  return issues;
})) fail(where, issue);

where = 'welcome keyboard navigation';
await load('index.html');
await page.focus('.welcome-connect');
await page.keyboard.press('Enter');
if (!await page.$('#adapterType:focus')) fail(where, 'Connect skipped adapter settings');
await page.keyboard.press('Escape');
if (!await page.$('.welcome-connect:focus[aria-expanded="false"]') ||
    await page.$eval('#connectPopover', el => el.offsetWidth !== 0))
  fail(where, 'Escape did not dismiss settings and restore focus');

where = 'script link reconnect';
await load('index.html');
for (const issue of await page.evaluate(async () => {
  const issues = [], seen = [], sockets = [], sent = [];
  window.WebSocket = class {
    static OPEN = 1;
    constructor() { sockets.push(this); }
    open() { this.readyState = 1; this.onopen(); }
    close() { this.readyState = 3; this.onclose(); }
    send(lines) { sent.push(lines); }
  };
  let release;
  const held = new Promise(r => { release = r; });
  window.canForward = f => {
    window.scriptLinkFrame(f); // synchronous echo must be suppressed
    seen.push(f.isRtr ? 'R' + f.dlc : f.data.join('.'));
    if (seen.length === 1) return held;
  };
  document.getElementById('scriptBtn').click();
  const toggle = document.querySelector('.sl-toggle');
  toggle.click();
  const first = sockets[0];
  first.open();
  first.onmessage({ data: '123#01\n123#02\n' });
  first.close();
  // Trigger the foreground retry without waiting for backoff.
  document.dispatchEvent(new Event('visibilitychange'));
  const next = sockets[1];
  next.open();
  first.onmessage({ data: '123#03\n' });
  next.onmessage({ data: '123#04.05\r\n123#R4\n' });
  if (seen.join() !== '1,4.5,R4') issues.push('retry blocked by old script write: ' + seen);
  release();
  await new Promise(r => setTimeout(r, 0));
  if (seen.join() !== '1,4.5,R4' || sent.length) issues.push('stale or echoed script frames: ' + seen + '/' + sent);
  toggle.click();
  return issues;
})) fail(where, issue);

where = 'load index.html';
await load('index.html');
await checkHandlers('handlers (index.html)');

// ── 2. Self-tests, fresh ─────────────────────────────────────────────────────
where = 'self-tests (fresh)';
const tests = await runSelfTests(where);
console.log('self-tests found: ' + tests.join(', '));

// The DroneCAN self-test redraws its tab when the tab is on screen, and it pins the FC node to 1
// while it runs: with the tab up and a non-default FC node, the redraw must come from the
// RESTORED config, or the input keeps the test's 1 and the next edit saves it.
where = 'self-tests (DroneCAN tab on screen, FC node 5)';
await page.evaluate(() => {
  dcCfg.fcNode = 5;
  document.getElementById('dronecanWrap').style.display = 'flex';
  dronecanOnShow();
});
await runSelfTests(where);

// Exercise the monitor's real frame table before the next page load discards the mocks.
where = 'transport and core';
await load('index.html');
for (const issue of await page.evaluate(async () => {
  const issues = [];
  const errors = parseErrors, received = totalFrames;
  dispatchSerialText('t7FF2A');
  if (totalFrames !== received) issues.push('partial line counted');
  dispatchSerialText('ABB\rt8000\rrFFF1\rT200000000\rRFFFFFFFF8\rR1FFFFFFF8\r');
  if (parseErrors !== errors + 4 || totalFrames !== received + 2)
    issues.push(`out-of-range IDs: ${parseErrors - errors} errors, ${totalFrames - received} received (expected 4, 2)`);
  const std = frames.get('S:2047'), ext = frames.get('E:536870911');
  if (std?.dlc !== 2 || std.data.join() !== '170,187' || !ext?.isRtr || ext.dlc !== 8 || ext.data.length)
    issues.push('split data or extended remote frame decoded incorrectly');

  // A remote request carries a DLC but no payload, even in a padded USB transfer.
  for (const size of [20, 12]) {
    const packet = new DataView(new ArrayBuffer(size));
    packet.setUint32(0, 0xFFFFFFFF, true);
    packet.setUint32(4, CAN_RTR_FLAG | 0x123, true);
    packet.setUint8(8, 4);
    connMode = 'gsusb';
    usbSerDev = { async transferIn() { usbSerDev = null; return { status: 'ok', data: packet }; } };
    await gsUsbPump();
    const remote = frames.get('S:291');
    if (remote?.count !== (size === 20 ? 1 : 2) || !remote.isRtr || remote.dlc !== 4 || remote.data.length)
      issues.push(`USB remote frame (${size} bytes): DLC ${remote?.dlc}, data [${remote?.data}]`);
  }

  // A failed write must release its lock and leave the next queued command usable.
  connMode = 'serial';
  const writes = [];
  let locked = false;
  port = { writable: { getWriter() {
    if (locked) throw new Error('writer still locked');
    locked = true;
    return {
      async write(bytes) {
        writes.push(new TextDecoder().decode(bytes));
        if (writes.length === 1) throw new Error('mock failure');
      },
      releaseLock() { locked = false; },
    };
  } } };
  const [first, second] = await Promise.allSettled([sendCommand('t1230'), sendCommand('r1234')]);
  if (first.reason?.message !== 'mock failure' || second.status !== 'fulfilled' || locked ||
      writes.join('') !== 't1230\rr1234\r') issues.push('serial queue failed to recover');
  return issues;
})) fail(where, issue);

// Exercise the real shared write queue below both hosts' application queues.
// Disconnect while the baud command is in flight and a frame is queued.
for (const host of ['index.html', 'carlito-bridge.html']) {
  where = 'SLCAN reconnect ' + host;
  await load(host);
  for (const issue of await page.evaluate(async () => {
    const issues = [], sent = [];
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const mockPort = write => ({ writable: { getWriter: () => ({ write, releaseLock() {} }) } });
    const bridge = typeof bridgeBusOpen === 'function';
    let started = false;
    const holdWrite = () => { started = true; return held; };
    if (bridge) usbSerDev = { transferOut: holdWrite, close() {} };
    else port = mockPort(holdWrite);
    const opening = bridge ? bridgeBusOpen().catch(() => {}) : busOpen();
    const queued = sendCommand('t0010').then(() => 'sent', () => 'cancelled');
    await new Promise(resolve => setTimeout(resolve, 0));
    if (!started) issues.push('baud write never started');
    await disconnectSerial();
    port = mockPort(bytes => { sent.push(new TextDecoder().decode(bytes)); });
    const fresh = sendCommand('t0020');
    await new Promise(resolve => setTimeout(resolve, 0));
    if (!sent.length) issues.push('old write blocked new port');
    release();
    await Promise.all([opening, fresh]);
    if (await queued !== 'cancelled' || sent.join('') !== 't0020\r' || busIsOpen)
      issues.push('stale frame or open crossed reconnect: ' + JSON.stringify(sent));
    return issues;
  })) fail(where, issue);
}

// Module sends have their own lock above the transport, including for gs_usb.
where = 'module TX reconnect';
await load('index.html');
for (const issue of await page.evaluate(async () => {
  const issues = [], sent = [];
  let release;
  const held = new Promise(resolve => { release = resolve; });
  connMode = 'gsusb';
  busIsOpen = true;
  usbSerDev = { transferOut: () => held, controlTransferOut: async () => ({ status: 'ok' }), close() {} };
  const send = id => window.fuzzTxFrame(id, false, 1, [1]);
  const first = send(1), queued = send(2);
  await Promise.resolve();
  await disconnectSerial();
  connMode = 'gsusb';
  busIsOpen = true;
  usbSerDev = { transferOut(bytesOut, packet) { sent.push(new DataView(packet.buffer).getUint32(4, true)); } };
  const fresh = send(3);
  await new Promise(resolve => setTimeout(resolve, 0));
  if (sent.join() !== '3') issues.push('old module lock blocked fresh send');
  release({ status: 'ok' });
  const results = await Promise.all([first, queued, fresh]);
  if (results.join() !== 'false,false,true' || sent.join() !== '3' ||
      dumpLog.filter(f => f.isTx).map(f => f.id).join() !== '3')
    issues.push('module TX crossed reconnect: results ' + results + ', sent ' + sent);
  return issues;
})) fail(where, issue);

where = 'protocol reassembly';
await load('index.html');
for (const issue of await page.evaluate(() => {
  const issues = [];
  for (const mode of ['normal', 'extended']) {
    const decode = bytes => isotpDecodePci(mode === 'extended' ? [0x12, ...bytes] : bytes, mode);
    for (const bytes of [[3, 0x62], [0x10], [0x21]]) {
      if (decode(bytes)) issues.push(mode + ' ISO-TP accepted truncated data ' + bytes);
    }
    if (!decode([3, 0x7F, 0x22, 0x78, 0]).pending) issues.push(mode + ' lost ResponsePending');
    const state = { ...decode([0x10, 8, 1, 2, 3, 4, 5]), seqExpected: 1, cfRxCount: 0 };
    if (isotpAppendCf(state, decode([0x22, 6])) !== 'seqError' ||
        isotpAppendCf(state, decode([0x21, 6, 7, 8])) !== 'complete' || state.data.join('') !== '12345678')
      issues.push(mode + ' ISO-TP sequence handling');
  }

  // A bad start must discard the old transfer and cannot seed a new one.
  const rx = dcNewRxState();
  const parts = dcTransfer(DC_MSGS[1034], 14, Array(14).fill(1), 5);
  const feed = f => dcFeedFrame(rx, f.id, f.data);
  feed(parts[0]);
  const bad = parts[0].data.slice();
  bad[bad.length - 1] |= 0x20;
  dcFeedFrame(rx, parts[0].id, bad);
  const rest = parts.slice(1).map(feed);
  if (rx.asm.size || rx.err.toggle !== 1 || rest.some(Boolean))
    issues.push('DroneCAN accepted a start with toggle set');
  if (!parts.map(feed).at(-1)?.crcOk || rx.asm.size) issues.push('DroneCAN failed to restart');

  feed(parts[0]);
  for (let i = 0; i < Math.ceil(DC_MAX_XFER_BYTES / 7); i++)
    feed({ id: parts[0].id, data: [0, 0, 0, 0, 0, 0, 0, i % 2 ? 5 : 0x25] });
  if (rx.asm.size || rx.err.oversize !== 1) issues.push('DroneCAN transfer limit');

  // Capture completed PGNs on this disposable page before any decoding.
  const outputs = [];
  j1939DispatchPGN = (pgn, sa, da, bytes) => outputs.push(bytes.join(''));
  const addr = { sa: 1, da: 255 }, now = Date.now();
  for (const [name, cm, dt, header] of [
    ['TP', j1939TpIngestCM, j1939TpIngestDT, [0x20, 9, 0, 2, 255]],
    ['ETP', isoEtpIngestCM, isoEtpIngestDT, [0x14, 9, 0, 0, 0]],
  ]) {
    const start = () => cm(addr, [...header, 0, 0xF0, 0], now);
    const send = data => dt(addr, data, now);
    start();
    send([1, 1]); send([2, 8, 9]);
    if (outputs.length) issues.push(name + ' dispatched incomplete bytes: ' + outputs.pop());
    send([1, 1, 2, 3, 4, 5, 6, 7]);
    if (outputs.pop() !== '123456789') issues.push(name + ' failed retransmission');
    start();
    send([1, 1, 2, 3, 4, 5, 6, 7]);
    j1939Clear();
    send([2, 8, 9]);
    if (outputs.length) issues.push(name + ' survived clear: ' + outputs.pop());
  }
  isoEtpIngestCM(addr, [0x14, 1, 0, 4, 0, 0, 0xF0, 0], now); // 256 KiB + 1
  if (isoEtpSessions.size) issues.push('ETP transfer limit');
  const fast = data => n2kFastPacketIngest(129029, 1, 255, data, now);
  fast([0, 9, 1, 2, 3, 4, 5, 6]); fast([1, 7]);
  if (outputs.length) issues.push('Fast Packet dispatched incomplete bytes: ' + outputs.pop());
  fast([1, 7, 8, 9]);
  if (outputs.pop() !== '123456789') issues.push('Fast Packet failed retransmission');
  fast([0, 4, 1]);
  if (outputs.length) issues.push('Fast Packet accepted short start: ' + outputs.pop());
  fast([0, 9, 1, 2, 3, 4, 5, 6]); j1939Clear(); fast([1, 7, 8, 9]);
  if (outputs.length) issues.push('Fast Packet survived clear: ' + outputs.pop());
  return issues;
})) fail(where, issue);

// Same ID can change length without changing the set of IDs. Keep the user's
// selection across traffic and workspace restores, including literal labels.
where = 'monitor and controls';
await load('index.html');
for (const issue of await page.evaluate(async () => {
  const issues = [];
  const el = id => document.getElementById(id);
  const name = '<b>RPM</b> & "speed"';
  const settings = defaultWorkspaceData();
  settings.listenOnly = true;
  settings.filter.ids = '124-123';
  settings.filter.data = '41 42';
  settings.notes = [['S:291', name]];
  settings.graphSignals = [{ frameKey: 'S:291', byteIndex: 0, width: 2, endian: 'be', name }];
  applySettings(settings);
  startDemo();
  demoStopBaseTimers();
  clearFrames();
  const rx = (data, id = 291) => ingestFrame({ id, isExt: false, isRtr: false, dlc: data.length, data });
  rx([65, 66, 67, 68]);
  rx([65, 66], 290);
  if (dumpLog.filter(f => applyFilter(f, getFilter())).length !== 1) issues.push('restored range/data filter');
  switchViewTab('graph');
  const id = el('graphPickId'), byte = el('graphPickByte');
  id.value = 'S:291';
  id.dispatchEvent(new Event('change'));
  byte.value = '2';
  graphLegendHtml();
  if (graphSignals[0].curVal !== 0x4142 || el('graphLegend').querySelector('.graph-legend-name').textContent !== name
      || !el('graphPickNote').textContent.includes(name)) issues.push('graph signal or literal label');
  rx([1], 289);
  graphMaybeRefreshIdPicker();
  if (id.value !== 'S:291' || byte.value !== '2') issues.push('lost graph selection');
  rx([1]);
  graphMaybeRefreshIdPicker();
  if (byte.options.length !== 1 || byte.value !== '0') issues.push('stale graph bytes after shrink');
  rx([1,2,3]);
  graphMaybeRefreshIdPicker();
  if (byte.options.length !== 3) issues.push('stale graph bytes after growth');

  const msg = txMessages[0];
  await txSendOne(msg);
  txSetEnabled(msg.seq, true);
  if (msg.enabled || msg.timer) issues.push('armed periodic TX in listen-only');
  txSetEnabled(msg.seq, false);
  if (await window.fuzzTxFrame(288, false, 1, [1])) issues.push('accepted module TX in listen-only');
  el('isotpInput').value = '22 F1 90';
  await isotpSend();
  if (el('isotpInput').value !== '22 F1 90') issues.push('consumed listen-only diagnostic input');
  if (dumpLog.filter(f => f.isTx).length) issues.push('recorded TX in listen-only');
  applySettings(defaultWorkspaceData());
  if (window.txReady() || collectSettings().listenOnly) issues.push('lost session lock or changed saved preference');
  if (el('graphPickNote').textContent) issues.push('stale workspace note');
  await disconnectSerial(); // Demo only, no adapter
  if (el('listenOnly').checked || el('listenOnly').disabled) issues.push('workspace preference after disconnect');
  return issues;
})) fail(where, issue);

where = 'CANopen form validation';
await load('index.html');
for (const issue of await page.evaluate(() => {
  const issues = [], calls = [], el = id => document.getElementById(id);
  window.coNmt = (...args) => calls.push(['nmt', ...args]);
  window.coSdoRead = (...args) => calls.push(['read', ...args]);
  window.coSdoWrite = (...args) => calls.push(['write', ...args]);
  window.confirm = () => { calls.push(['confirm']); return true; };
  const start = 'canopenNmtBtn(0x01)', read = 'canopenSdoReadBtn()', write = 'canopenSdoWriteBtn()';
  function click(handler, ...expected) {
    calls.length = 0;
    el('co-readout').classList.remove('err');
    document.querySelector('[onclick="' + handler + '"]').click();
    if (JSON.stringify(calls) !== JSON.stringify(expected) ||
        (!expected.length && !el('co-readout').classList.contains('err')))
      issues.push(handler + ' expected ' + JSON.stringify(expected) + ' got ' + JSON.stringify(calls));
  }
  function set(id, value, valid = true) {
    el(id).value = value;
    el(id).dispatchEvent(new Event('input'));
    if (el(id).classList.contains('invalid') === valid) issues.push(id + ' feedback for ' + value);
  }
  set('coSdoValue', '1');
  for (const [id, bad, handlers] of [
    ['coNmtNode', ['0oops', 'all!', '128', 'FF'], [start]],
    ['coSdoNode', ['0', '127x', '128'], [read, write]],
    ['coSdoIndex', ['0x10001', '65536'], [read, write]],
    ['coSdoSub', ['256', '0x100'], [read, write]],
    ['coSdoValue', ['0x100000000'], [write]],
  ]) {
    const saved = el(id).value;
    for (const value of [...bad, '', '  ', '-1', '+1', '1.2', '0x', '0X1g', '4294967297']) {
      set(id, value, false);
      for (const handler of handlers) click(handler);
    }
    set(id, saved);
  }
  for (const [input, target] of [['0', 0], [' All ', 0], ['0X7f', 127], ['01', 1]]) {
    set('coNmtNode', input);
    click(start, ['nmt', 1, target]);
  }
  set('coSdoNode', '0x7F');
  set('coSdoIndex', 'FFFF');
  set('coSdoSub', '255');
  set('coSdoValue', '', false);
  click(read, ['read', 127, 65535, 255]);
  for (const [value, size] of [[0, 1], [256, 2], [65536, 3], [4294967295, 4]]) {
    set('coSdoValue', String(value));
    click(write, ['confirm'], ['write', 127, 65535, 255, value, size]);
  }
  set('coNode', '-1', false);
  canopenCfgChange();
  canopenOnShow();
  if (el('coNmtNode').value !== '1' || el('coNode').classList.contains('invalid'))
    issues.push('invalid default changed target or left stale feedback');
  return issues;
})) fail(where, issue);

where = 'CANopen configuration restore';
await load('index.html');
for (const issue of await page.evaluate(async () => {
  const issues = [], sent = [], el = id => document.getElementById(id);
  window.canopenScheduleSave = () => {};
  window.coReady = window.confirm = () => true;
  window.fuzzTxFrame = async id => { sent.push(id); return true; };
  function edit(id, text) {
    el(id).value = text;
    el(id).dispatchEvent(new Event('input'));
    el(id).dispatchEvent(new Event('change'));
  }
  for (const bad of [-1, 1.5, NaN, Infinity, '12', null]) {
    canopenApply({ node: bad, sdoTimeout: bad, sdoReqId: bad, sdoRspId: bad });
    const cfg = canopenCollect();
    if (cfg.node !== 1 || cfg.sdoTimeout !== 1000 || cfg.sdoReqId !== null || cfg.sdoRspId !== null ||
        el('coSdoReq').value || el('coSdoRsp').value) issues.push('invalid settings retained: ' + bad);
  }
  canopenApply({ node: 127, sdoTimeout: 2147483648, sdoReqId: 0x123, sdoRspId: 0x456 });
  if (canopenCollect().sdoTimeout !== 1000 || el('coSdoNode').value !== '127')
    issues.push('restored node or timeout boundary');
  edit('coSdoTimeout', '2147483647');
  if (canopenCollect().sdoTimeout !== 2147483647 || canopenCollect().sdoReqId !== 0x123 ||
      canopenCollect().sdoRspId !== 0x456) issues.push('timeout edit changed restored IDs');
  canopenApply({ node: 0, sdoTimeout: 250, sdoReqId: 0, sdoRspId: 0x800 });
  if (el('coSdoReq').value !== '000' || el('coSdoRsp').value !== '7FF' ||
      el('coNmtNode').value !== '0') issues.push('zero or clamped ID display');
  for (const text of ['12oops', '0', '1.5', '2147483648']) {
    edit('coSdoTimeout', text);
    if (!el('coSdoTimeout').classList.contains('invalid') || canopenCollect().sdoTimeout !== 250)
      issues.push('invalid timeout saved: ' + text);
  }
  canopenApply(canopenCollect());
  if (el('coSdoTimeout').classList.contains('invalid') || el('coSdoTimeout').value !== '250')
    issues.push('stale timeout feedback');
  edit('coSdoReq', '8FF');
  edit('coSdoRsp', '1g2');
  if (canopenCollect().sdoReqId !== 2047 || canopenCollect().sdoRspId !== 0x12)
    issues.push('manual COB-ID clamp');
  for (const [req, rsp, expectedReq, expectedRsp] of [
    [2048, 1.5, 2047, 0x581], [0, 2048, 0, 2047], [null, 0, 0x601, 0],
  ]) {
    canopenApply({ sdoReqId: req, sdoRspId: rsp });
    await coSdoRead(1, 0x1000, 0);
    if (sent.shift() !== expectedReq) issues.push('request ID for ' + req);
    canopenIngestFrame({ id: expectedRsp, data: [0x43, 0, 0x10, 0, 42, 0, 0, 0] });
    if (!el('co-readout').textContent.includes('42')) issues.push('response ID for ' + rsp);
    canopenClear();
  }
  return issues;
})) fail(where, issue);

// Real tab controls, Demo only. Hold sends across Clear and inject competing replies.
where = 'XCP and CANopen transactions';
await load('index.html');
for (const issue of await page.evaluate(async () => {
  const issues = [], el = id => document.getElementById(id);
  const click = id => el(id).click();
  const read = () => document.querySelector('[onclick="canopenSdoReadBtn()"]').click();
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const reply = data => ingestFrame({ id: 0x581, isExt: false, isRtr: false, dlc: data.length, data });
  startDemo();
  el('listenOnly').checked = false;
  let confirmations = 0;
  window.confirm = msg => { if (msg.startsWith('Active CANopen')) confirmations++; return true; };
  click('vtab-xcp');
  const tx = window.fuzzTxFrame;
  const sends = [];
  window.fuzzTxFrame = () => new Promise(resolve => sends.push(resolve));
  click('xcpConnectBtn');
  click('xcpConnectBtn');
  if (sends.length !== 1) issues.push('overlapping CONNECT sends');
  ingestFrame({ id: 0x553, isExt: false, isRtr: false, dlc: 8, data: [255, 21, 0, 8, 8, 0, 1, 1] });
  if (!el('xcpConnectBtn').disabled) issues.push('queued CONNECT consumed a premature reply');
  click('clearMainBtn');
  sends.forEach(done => done(true));
  await wait(180);
  if (el('xcp-log').textContent.includes('CONNECT') || el('xcpWrap').classList.contains('xcp-connected'))
    issues.push('CONNECT survived Clear');
  window.fuzzTxFrame = tx;
  click('xcpConnectBtn');
  await wait(0);
  ingestFrame({ id: 0x553, isExt: false, isRtr: false, dlc: 1, data: [255] });
  if (!el('xcpConnectBtn').disabled) issues.push('short CONNECT response accepted');
  await wait(100);
  document.querySelector('[onclick="xcpGetId()"]').click();
  await wait(300);
  if (!el('xcp-readout').textContent.includes('sloppyCAN XCP demo')) issues.push('Demo GET_ID chain');

  for (const pid of [1, 2, 2]) ingestFrame({ id: 0x553, isExt: false, isRtr: false, dlc: 2, data: [pid, 42] });
  await wait(180);
  const log = el('xcp-log').textContent;
  if (!log.includes('PID 0x01') || !log.includes('PID 0x02 ×2')) issues.push('DAQ rows merged across PIDs');

  click('vtab-canopen');
  window.canopenDemoActive = () => false;
  read();
  reply([0x43, 0, 0x10, 1, 1, 0, 0, 0]);
  reply([0x80, 1, 0x10, 0, 0, 0, 2, 6]);
  reply([0x01, 1, 2, 3, 4, 5, 6, 7]);
  reply([0x43, 0, 0x10, 0]);
  reply([0x43, 0, 0x10, 0, 42, 0, 0, 0]);
  if (!el('co-readout').textContent.includes('42')) issues.push('SDO consumed unrelated or short reply');
  read();
  reply([0x41, 0, 0x10, 0, 8, 0, 0, 0]);
  reply([0, 1, 2, 3, 4, 5, 6, 7]);
  reply([0x0d, 8, 0, 0, 0, 0, 0, 0]);
  if (!el('co-readout').classList.contains('err')) issues.push('SDO accepted repeated toggle');
  read();
  reply([0x41, 0, 0x10, 0, 2, 0, 0, 0]);
  reply([0x0d, 8, 0, 0, 0, 0, 0, 0]);
  if (!el('co-readout').classList.contains('err')) issues.push('SDO accepted incomplete payload');
  window.canopenDemoActive = () => true;
  read();
  await wait(0);
  click('clearMainBtn');
  await wait(180);
  if (el('co-log').textContent.includes('Read resp')) issues.push('late SDO after Clear');
  el('coSdoIndex').value = '0x1008';
  el('coSdoRsp').value = '321';
  el('coSdoRsp').dispatchEvent(new Event('change'));
  read();
  await wait(300);
  if (!el('co-readout').textContent.includes('sloppyCAN CANopen node') ||
      !el('co-log').textContent.includes('Upload segment')) issues.push('custom response ID segmented Demo read');
  await disconnectSerial();
  busIsOpen = true; // simulate reopening the Demo bus
  el('listenOnly').checked = false;
  read();
  if (confirmations !== 2) issues.push('CANopen confirmation carried over to new connection');
  return issues;
})) fail(where, issue);

// ── 3. Demo traffic, one base traffic per fresh page ─────────────────────────
const KINDS = ['ramn', 'j1939', 'iso11783', 'nmea2000', 'dronecan', 'canopen', 'chademo'];
for (const kind of KINDS) {
  where = `demo ${kind}`;
  await load('index.html');
  await page.evaluate((kind) => {
    window.__fwd = 0;
    const orig = window.canForward;
    window.canForward = function () { window.__fwd++; return orig.apply(this, arguments); };
    startDemo();
    demoSetBaseTraffic(kind);
    // startDemo() began on the default (RAMN) traffic; drop what it sent so the count below is
    // this kind's frames only.
    clearFrames();
  }, kind);
  await sleep(3000);
  const r = await page.evaluate(() => ({ frames: frames.size, fwd: window.__fwd, base: window.demoGetBaseTraffic() }));
  if (r.base !== kind) fail(where, `base traffic is ${r.base}, not ${kind}`);
  if (!(r.frames > 0)) fail(where, 'no frames reached the frame table');
  // Carlito is closed, so nothing may be forwarded - except under DroneCAN demo traffic, where
  // dronecan.js's answers to bus requests (allocator grants, service responses) ride the
  // gateway through dcEmit on purpose.
  if (kind !== 'dronecan' && r.fwd) fail(where, `${r.fwd} canForward call(s) with Carlito closed`);
  console.log(`demo ${kind}: ${r.frames} ids, ${r.fwd} forwarded`);
  await runSelfTests(`self-tests (after demo ${kind})`, null, false);
  await checkHandlers(`handlers (after demo ${kind})`);
}

// ── 4. The telemetry seam ────────────────────────────────────────────────────
// A truck payload carrying every 0x520-0x52C field but sail_angle, which is the boat's alone and would
// make the payload a boat's too (nmea2000.js would carry its share; altitude fills 0x52B). A truck
// is on a J1939 network, so that block is J1939 Proprietary B: PGN 0xFF20-0xFF2C from SA 0x25.
// Injected twice: the slow ids ride every other message, as they do from the game. The truck's
// own signals make the flavor packers run, and their groups are checked by PGN. What j1939-flavor.js
// carries instead (rpm, gear, kmh, yaw / accelerations, lat / lon, odo, fuel / coolant / battery)
// is absent from the block: 0xFF22 / 0xFF25 / 0xFF26 / 0xFF28 are not sent, and 0xFF21 reads n/a
// for rpm and gear.
where = 'telemetry seam';
await load('index.html');
const PACKED = { 61440: 'ERC1 (j1939-flavor.js)', 65198: 'AIR1 (j1939-flavor.js)', 61444: 'EEC1 (isobus.js)',
  61445: 'ETC2 (j1939-flavor.js)', 61449: 'VDC2 (j1939-flavor.js)', 65267: 'VP (j1939-flavor.js)', 65217: 'VDHR (j1939-flavor.js)' };
const CARRIED_ELSEWHERE = [0x522, 0x525, 0x526, 0x528];
const seen = await page.evaluate(async () => {
  const t = {
    speed: 12.5, kmh: 45, rpm: 1400, gear: 4, throttle: 30,
    yaw: 0.05, accLong: 0.4, accLat: -0.2,
    steer: -15, slip: [0.02, 0.03], ground: true,
    posX: 120, posZ: -340, heading: 270,
    lat: 48.8566, lon: 2.3522, odo: 1234.5,
    status: 1, impact: 0,
    fuel: 70, coolant: 88, battery: 24.4,
    pitch: 2, roll: -1, roll_rate: 0.01, pitch_rate: -0.02, acc_vert: 0.1,
    altitude: 120, vspeed: 0, brake_temp: 80,
    air_primary: 8, air_secondary: 7.8, retarder_state: 20, engine_load: 40, gear_ratio: 3.2,
  };
  if (typeof window.carlitoDebugInjectTelemetry !== 'function') return { missing: true };
  window.carlitoDebugInjectTelemetry(t);
  await new Promise(r => setTimeout(r, 60));
  window.carlitoDebugInjectTelemetry(t);
  await new Promise(r => setTimeout(r, 60));
  const ids = [], pgns = [], blockPgns = [], blockData = {};
  let ff21 = null;
  for (const f of frames.values()) {
    if (!f.isExt && f.id >= 0x520 && f.id <= 0x52C) ids.push(f.id);
    if (f.isExt) {
      const dp = (f.id >>> 24) & 1, pf = (f.id >>> 16) & 0xFF, ps = (f.id >>> 8) & 0xFF;
      const pgn = (dp << 16) | (pf << 8) | (pf >= 0xF0 ? ps : 0);
      pgns.push(pgn);
      if ((f.id & 0xFF) === 0x25 && pgn >= 0xFF20 && pgn <= 0xFF2C) blockPgns.push(pgn);
      if ((f.id & 0xFF) === 0x25 && pgn === 0xFF21) ff21 = Array.from(f.data);
      if ((f.id & 0xFF) === 0x25) blockData[pgn] = Array.from(f.data);
    }
  }
  // The J1939 tab's names for the block, generated from CAN_MAP (carlito.js), on the same frames.
  const decoded = {};
  for (const pgn of [0xFF20, 0xFF21, 0xFF23, 0xFF2C]) {
    const e = J1939_DB[pgn];
    decoded[pgn.toString(16).toUpperCase()] = e && e.decode && blockData[pgn]
      ? e.abbr + ': ' + e.decode(blockData[pgn]).map(r => r.name + '=' + r.display).join(', ') : 'none';
  }
  decoded.iso = typeof ISOBUS_DB !== 'undefined' && ISOBUS_DB[0xFF21] === J1939_DB[0xFF21];
  const live = !!window.carlitoTelemetry();
  window.carlitoDebugInjectTelemetry(null);   // end the link, as closing the window would
  return { ids, pgns, blockPgns, ff21, decoded, live, ended: window.carlitoTelemetry() === null };
});
if (seen.missing) fail(where, 'window.carlitoDebugInjectTelemetry is not defined');
else {
  for (let id = 0x520; id <= 0x52C; id++) {
    const pgn = 0xFF00 | (id & 0xFF), name = `PGN 0x${pgn.toString(16).toUpperCase()} (the truck's 0x${id.toString(16).toUpperCase()})`;
    if (CARRIED_ELSEWHERE.includes(id)) {
      if (seen.blockPgns.includes(pgn)) fail(where, `${name} was sent, though J1939 groups carry all its signals`);
    } else if (!seen.blockPgns.includes(pgn)) fail(where, `${name} from SA 0x25 never reached the frame table`);
  }
  // rpm FF FF, gear FD (both not available: EEC1 / ETC2 carry them), throttle 30 %, padding.
  const ff21 = (seen.ff21 || []).map(b => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
  if (ff21 !== 'FF FF FD 1E FF FF FF FF') fail(where, `the truck's PGN 0xFF21 is ${ff21 || 'missing'}, not FF FF FD 1E FF FF FF FF`);
  const DECODED = {
    FF20: '0x520: speed=12.50 m/s, kmh=N/A',
    FF21: '0x521: rpm=N/A, gear=N/A, throttle=30 %',
    FF23: '0x523: steer=-15 %, slip[0]=0.02, slip[1]=0.03, ground=1',
    FF2C: '0x52C: brake_temp=80.00 degC',
  };
  for (const [k, want] of Object.entries(DECODED))
    if (seen.decoded[k] !== want) fail(where, `the J1939 tab decodes PGN 0x${k} as "${seen.decoded[k]}", not "${want}"`);
  if (!seen.decoded.iso) fail(where, 'the ISO 11783 dictionary has no Carlito Proprietary B entries (the tractor\'s tab)');
  if (seen.ids.length) fail(where, `a truck sent 11-bit telemetry ids: ${seen.ids.map(i => '0x' + i.toString(16).toUpperCase()).join(' ')}`);
  for (const [pgn, name] of Object.entries(PACKED))
    if (!seen.pgns.includes(+pgn)) fail(where, `no ${name} frame (PGN ${pgn}) - did its packer stop?`);
  if (!seen.live) fail(where, 'carlitoTelemetry() is null straight after an injection');
  if (!seen.ended) fail(where, 'carlitoTelemetry() is still live after carlitoDebugInjectTelemetry(null)');
}

// ── 4b. Carlito traffic sync ─────────────────────────────────────────────────
// Demo traffic follows the vehicle; the game's groups get no synthetic twin (one producer per
// group); a vehicle sends no 0x52x frame with nothing in it; the J1939 groups carry the game's
// numbers. The payload is re-injected every 50 ms: carlitoTelemetry() goes stale after 600 ms.
where = 'carlito traffic sync';
await load('index.html');
// A car publishes only signals it shares with other vehicles, so it is detected as none of them.
const CAR = { ...COMMON, rpm: 1700, gear: 3, slip: [0.01, 0.01], ground: true, fuel: 60, coolant: 85,
  brake_temp: 50, speed_limit: 50, twd: 180, tws: 4, fuel_rate: 6 };
const sync = await page.evaluate(async (P) => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const out = { follow: {}, problems: [], rpm: null, ramnBack: false };
  // A frame reaching ingestFrame from inside canForward is the game's (the telemetry path); any
  // other is the demo's. canForward's own ingestFrame call resolves through the global, so this
  // one wrapper sees both.
  let inFwd = false, rec = null;
  const oF = window.canForward, oI = window.ingestFrame;
  window.canForward = function () { inFwd = true; try { return oF.apply(this, arguments); } finally { inFwd = false; } };
  window.ingestFrame = function (f) {
    if (rec && f) rec.push({ id: f.id >>> 0, isExt: !!f.isExt, game: inFwd, data: Array.from(f.data || []) });
    return oI.apply(this, arguments);
  };
  let cur = null;
  const pump = setInterval(() => { if (cur) window.carlitoDebugInjectTelemetry(cur); }, 50);
  const live = async (t, ms) => { cur = t; window.carlitoDebugInjectTelemetry(t); await sleep(ms); };
  const record = async (ms) => { rec = []; await sleep(ms); const r = rec; rec = null; return r; };
  const parse = (f) => J1939Pack.parseId(f.id);
  // Keyed by PGN: a second sender of a group is a second device. The address claim and 127245
  // (rudder ORDER from the steering head beside the rudder's POSITION) are per address.
  const oneProducer = (label, frames) => {
    const by = new Map();
    for (const f of frames) {
      if (!f.isExt) continue;
      const { pgn, sa } = parse(f);
      const key = (pgn === 0xEE00 || pgn === 127245) ? pgn + ' from 0x' + sa.toString(16) : String(pgn);
      if (!by.has(key)) by.set(key, new Set());
      by.get(key).add(f.game ? 'game' : 'demo');
    }
    for (const [k, s] of by) if (s.size > 1) out.problems.push(`${label}: PGN ${k} has a demo AND a game producer`);
  };
  const demoPgns = (frames) => frames.filter(f => f.isExt && !f.game).map(parse);
  const sent = (frames, id) => frames.some(f => !f.isExt && f.id === id);
  // The truck / tractor form of the same 0x52N block: J1939 Proprietary B, PGN 0xFF00 | N, from SA 0x25.
  const sentB = (frames, id) => frames.some(f => f.isExt && f.game && parse(f).sa === 0x25 && parse(f).pgn === (0xFF00 | (id & 0xFF)));
  try {
    startDemo();
    await live(P.truck, 300);
    out.follow.truck = demoGetBaseTraffic();
    let fr = await record(2200);
    oneProducer('truck / J1939', fr);
    for (const id of [0x529, 0x52A, 0x52B]) if (sentB(fr, id)) out.problems.push(`a truck sent PGN 0x${(0xFF00 | (id & 0xFF)).toString(16).toUpperCase()} (its 0x${id.toString(16).toUpperCase()})`);
    // The blocks it does have go out as 29-bit frames only: the 11-bit form is every other vehicle's.
    if (!sentB(fr, 0x521)) out.problems.push('a truck sent no PGN 0xFF21 (its 0x521)');
    // ...but not the ones its J1939 groups carry in full (fuel / coolant / battery, lat / lon, odo).
    for (const id of [0x525, 0x526, 0x528]) if (sentB(fr, id)) out.problems.push(`a truck sent PGN 0x${(0xFF00 | (id & 0xFF)).toString(16).toUpperCase()}, which its J1939 groups carry`);
    if (fr.some(f => !f.isExt && f.id >= 0x520 && f.id <= 0x52C)) out.problems.push('a truck sent an 11-bit 0x520-0x52C frame');
    const eec1 = fr.find(f => f.isExt && f.game && parse(f).pgn === 0xF004 && parse(f).sa === 0);
    if (eec1) out.rpm = j1939DecodeSPN(J1939_DB[0xF004].spns.find(s => s.spn === 190), eec1.data).display;
    if (eec1) out.load = j1939DecodeSPN(J1939_DB[0xF004].spns.find(s => s.spn === 513), eec1.data).display;
    if (fr.some(f => f.isExt && f.game && parse(f).pgn === 0xF003)) out.problems.push('the game sent EEC2 (engine_load is SPN 513 in EEC1)');

    demoSetBaseTraffic('iso11783');   // the shared groups (pto_state, engine_load) are the game's
    oneProducer('truck / ISO 11783', await record(2200));
    demoSetBaseTraffic('nmea2000');   // a deliberate choice: showing the J1939 tab must not undo it
    switchViewTab('j1939');
    out.follow.tabKeepsChoice = demoGetBaseTraffic();
    switchViewTab('ids');

    await live(P.tractor, 300);
    out.follow.tractor = demoGetBaseTraffic();
    fr = await record(3200);          // past one 3 s demo address-claim tick
    oneProducer('tractor / ISO 11783', fr);
    if (!sentB(fr, 0x521)) out.problems.push('a tractor sent no PGN 0xFF21 (its 0x521)');
    if (fr.some(f => !f.isExt && f.id >= 0x520 && f.id <= 0x52C)) out.problems.push('a tractor sent an 11-bit 0x520-0x52C frame');
    for (const p of demoPgns(fr)) {
      if (p.pgn === 0xFEE8) out.problems.push('a tractor on the link, and the demo still sends VDS');
      if (p.pgn === 0xEE00 && p.sa === 0x80) out.problems.push('the demo sprayer claimed 0x80 over the game\'s implement');
    }
    demoSetBaseTraffic('j1939');
    oneProducer('tractor / J1939', await record(2200));

    await live(P.boat, 300);
    out.follow.boat = demoGetBaseTraffic();
    fr = await record(2800);          // past one 2.5 s Fluid Level period
    oneProducer('boat / NMEA 2000', fr);
    for (const p of demoPgns(fr)) if ([127250, 129025].includes(p.pgn)) out.problems.push(`a boat on the link, and the demo still sends PGN ${p.pgn}`);
    // The boat's block is NMEA 2000 proprietary: PGN 0xFF2N from SA 0x25 under the header FF 9F
    // (manufacturer 2047, industry 4 Marine), never 11-bit...
    if (fr.some(f => !f.isExt && f.id >= 0x520 && f.id <= 0x52C)) out.problems.push('a boat sent an 11-bit 0x520-0x52C frame');
    for (const id of [0x520, 0x521, 0x522, 0x523, 0x524, 0x527, 0x52B]) if (!sentB(fr, id)) out.problems.push(`a boat sent no PGN 0x${(0xFF00 | (id & 0xFF)).toString(16).toUpperCase()} (its 0x${id.toString(16).toUpperCase()})`);
    // ...but not the ones its NMEA 2000 groups carry in full (lat / lon, odo, fuel / coolant / battery, pitch / roll).
    for (const id of [0x525, 0x526, 0x528, 0x529]) if (sentB(fr, id)) out.problems.push(`a boat sent PGN 0x${(0xFF00 | (id & 0xFF)).toString(16).toUpperCase()}, which its NMEA 2000 groups carry`);
    const blockB = fr.filter(f => f.isExt && f.game && parse(f).sa === 0x25 && parse(f).pgn >= 0xFF20 && parse(f).pgn <= 0xFF2C);
    if (blockB.some(f => f.data[0] !== 0xFF || f.data[1] !== 0x9F)) out.problems.push('a boat\'s 0xFF2x frame lacks the proprietary header FF 9F');
    // The NMEA 2000 tab's names for the block: what the boat's groups carry reads not available.
    out.boatDecoded = {};
    for (const pgn of [0xFF22, 0xFF24]) {
      const f = blockB.find(x => parse(x).pgn === pgn), e = NMEA2K_DB[pgn];
      out.boatDecoded[pgn.toString(16).toUpperCase()] = f && e && e.decode
        ? e.abbr + ': ' + e.decode(f.data).map(r => r.name + '=' + r.display).join(', ') : 'none';
    }
    const game = (pgn) => fr.filter(f => f.isExt && f.game && parse(f).pgn === pgn);
    for (const pgn of [127251, 127257, 127508, 128275]) if (!game(pgn).length) out.problems.push(`a boat sent no PGN ${pgn}`);
    if (!game(127505).some(f => (f.data[0] >> 4) === 0)) out.problems.push('a boat sent no 127505 of Type Fuel');

    await live(P.drone, 300);
    out.follow.drone = demoGetBaseTraffic();
    fr = await record(1500);
    if (fr.some(f => f.isExt && !f.game)) out.problems.push('the demo quad kept flying beside the game\'s drone');
    if (sent(fr, 0x52C)) out.problems.push('a drone sent 0x52C');
    // One carrier: ahrs.Solution / Fix2 / BatteryInfo carry the drone's attitude, rates, position,
    // altitude and battery, so those 0x52x frames go silent; the rest of its block stays 11-bit
    // (DroneCAN shares its bus with CAN 2.0A), with heading and altitude not available.
    for (const id of [0x522, 0x525, 0x528, 0x529, 0x52A]) if (sent(fr, id)) out.problems.push(`a drone sent 0x${id.toString(16).toUpperCase()}, which its DroneCAN messages carry`);
    for (const id of [0x520, 0x524, 0x527, 0x52B]) if (!sent(fr, id)) out.problems.push(`a drone sent no 11-bit 0x${id.toString(16).toUpperCase()}`);
    const last = (id) => { const f = fr.filter(x => !x.isExt && x.id === id).pop(); return f ? f.data : []; };
    if (last(0x524)[4] !== 0xFF || last(0x524)[5] !== 0xFF) out.problems.push('a drone\'s 0x524 heading is not "not available"');
    if (last(0x52B)[0] !== 0xFF || last(0x52B)[1] !== 0xFF) out.problems.push('a drone\'s 0x52B altitude is not "not available"');
    // ahrs.Solution goes out on every call, Fix2 on the slow tick: count transfers (start-of-transfer bit).
    const transfers = (dtid) => fr.filter(f => f.isExt && f.game && dcParseMsgId(f.id).dataTypeId === dtid && (f.data[f.data.length - 1] & 0x80)).length;
    if (!(transfers(1000) > transfers(1063) * 1.5)) out.problems.push(`a drone's ahrs.Solution is not at the fast rate (${transfers(1000)} transfers against Fix2's ${transfers(1063)})`);
    // Publish drone telemetry off: nothing carries them on DroneCAN, so the block takes them back.
    const txWas = dcCfg.txEnabled;
    dcCfg.txEnabled = false;
    try { fr = await record(500); } finally { dcCfg.txEnabled = txWas; }
    if (!sent(fr, 0x529)) out.problems.push('with DroneCAN publishing off, a drone sent no 0x529');

    await live(P.car, 300);
    out.follow.car = demoGetBaseTraffic();
    fr = await record(500);
    out.ramnBack = sent(fr, 0x024);
    if (!sent(fr, 0x520)) out.problems.push('a car sent no 11-bit 0x520');
    // A car has no J1939 network: the signals a truck sends in J1939 groups stay in its block.
    for (const id of [0x522, 0x525, 0x526, 0x528]) if (!sent(fr, id)) out.problems.push(`a car sent no 11-bit 0x${id.toString(16).toUpperCase()}`);
    const c521 = fr.find(f => !f.isExt && f.id === 0x521);
    if (c521 && ((c521.data[0] << 8) | c521.data[1]) !== 1700) out.problems.push(`a car's 0x521 carries rpm ${(c521.data[0] << 8) | c521.data[1]}, not 1700`);
    if (fr.some(f => f.isExt && f.game && parse(f).pgn >= 0xFF20 && parse(f).pgn <= 0xFF2C)) out.problems.push('a car sent a Proprietary B 0xFF2x frame');
  } finally {
    clearInterval(pump);
    window.carlitoDebugInjectTelemetry(null);
    window.canForward = oF; window.ingestFrame = oI;
  }
  return out;
}, { ...PAYLOADS, truck: { ...PAYLOADS.truck, rpm: 1500 }, car: CAR });
const WANT = { truck: 'j1939', tabKeepsChoice: 'nmea2000', tractor: 'iso11783', boat: 'nmea2000', drone: 'dronecan', car: 'ramn' };
for (const [k, v] of Object.entries(WANT))
  if (sync.follow[k] !== v) fail(where, `demo traffic with ${k}: ${sync.follow[k]}, not ${v}`);
for (const p of sync.problems) fail(where, p);
if (!sync.ramnBack) fail(where, 'no RAMN frames after the car took the traffic back to RAMN');
const BOAT_DECODED = {
  FF22: '0x522: yaw=N/A, accLong=0.40 m/s^2, accLat=-0.20 m/s^2',
  FF24: '0x524: posX=120 m, posZ=-340 m, heading=N/A',
};
for (const [k, want] of Object.entries(BOAT_DECODED))
  if (sync.boatDecoded[k] !== want) fail(where, `the NMEA 2000 tab decodes the boat's PGN 0x${k} as "${sync.boatDecoded[k]}", not "${want}"`);
if (parseFloat(sync.rpm) !== 1500) fail(where, `EEC1 reads ${sync.rpm}, not the truck's 1500 rpm`);
if (parseFloat(sync.load) !== 40) fail(where, `EEC1's SPN 513 reads ${sync.load}, not the truck's 40 % engine_load`);
console.log('carlito traffic sync: ' + JSON.stringify(sync.follow) + ', EEC1 ' + sync.rpm);

// Outside demo, the J1939 / NMEA 2000 / ISOBUS tabs pick their mode and mark their own tab -
// whatever machine is on the link - and a bare switchViewTab('j1939') keeps the mode it has.
where = 'J1939-family tabs select their mode (no demo)';
await load('index.html');
const tabMode = await page.evaluate((truck) => {
  window.carlitoDebugInjectTelemetry(truck);
  const out = {};
  for (const m of ['nmea2000', 'iso11783', 'j1939']) {
    switchViewTab('j1939', m);
    out[m] = [window.j1939GetProto(), document.querySelector('.view-tabs .view-tab.active')?.id];
  }
  switchViewTab('ids');
  switchViewTab('j1939');
  out.bare = window.j1939GetProto();
  switchViewTab('ids');
  window.carlitoDebugInjectTelemetry(null);
  return out;
}, PAYLOADS.truck);
for (const m of ['nmea2000', 'iso11783', 'j1939']) {
  const [mode, tab] = tabMode[m];
  if (mode !== m || tab !== 'vtab-' + m) fail(where, `${m} tab: mode ${mode}, active tab ${tab}`);
}
if (tabMode.bare !== 'j1939') fail(where, `a bare show changed the mode to ${tabMode.bare}`);

// ── 4c. Contract coverage ────────────────────────────────────────────────────
// One frame assertion per packer the 2026-10-31 audit's bundle 06 added (CleANopen TPDO1, ISO 11992
// EBS21 / EBS22, EBS11 since; the train's 0x52D / 0x52E, CANaerospace on 1500), the TC / ESC
// switches' sources, the implement's claim answered on request and re-sent when a bus opens, and decision 2's DroneCAN
// re-emit on link-up. Two injections cover one slow tick.
where = 'contract coverage';
await load('index.html');
const cov = await page.evaluate(async (P) => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const problems = [];
  const bad = (m) => problems.push(m);
  let rec = null;
  const oF = window.canForward;
  window.canForward = function (f) {
    if (rec && f) rec.push({ id: f.id >>> 0, isExt: !!f.isExt, data: Array.from(f.data || []) });
    return oF.apply(this, arguments);
  };
  const run = async (t, n = 2) => {
    rec = [];
    for (let i = 0; i < n; i++) { window.carlitoDebugInjectTelemetry(t); await sleep(20); }
    const r = rec; rec = null; return r;
  };
  const find = (fr, id, ext) => fr.filter(f => f.id === id && f.isExt === !!ext);
  const hex = (d) => d.map(b => b.toString(16).toUpperCase().padStart(2, '0')).join('');
  const expect = (label, fr, id, ext, want) => {
    const f = find(fr, id, ext);
    if (!f.length) bad(`${label}: no frame 0x${id.toString(16).toUpperCase()}`);
    else if (want && hex(f[0].data) !== want) bad(`${label}: ${hex(f[0].data)}, not ${want}`);
  };
  try {
    let fr = await run(P.truck);
    expect('CleANopen TPDO1', fr, 0x190, false, '02280023');
    expect('ISO 11992 EBS21 (VDC passive)', fr, 0x180320C8, true, 'FFFCFFFFFFFFFFFF');
    expect('ISO 11992 EBS22 (ABS passive)', fr, 0x18FEC4C8, true, 'FCFFFFFFFFFFFFFF');
    expect('ISO 11992 EBS11 (10 % demand)', fr, 0x0C02C820, true, 'FFFF000DFFFFFFFF');
    fr = await run({ ...P.truck, body_bus: false, trailer_connected: false });
    if (find(fr, 0x190).length) bad('a TPDO1 while body_bus is false');
    if (find(fr, 0x18FEC4C8, true).length) bad('an EBS22 while no trailer is connected');
    if (find(fr, 0x0C02C820, true).length) bad('an EBS11 while no trailer is connected');

    const train = { ...P.train }; delete train.grade;
    fr = await run(train);
    expect('train 0x52D', fr, 0x52D, false, '5EEC1905FEA0');
    expect('train 0x52E (grade absent -> 7F)', fr, 0x52E, false, '01E57F0100');

    fr = await run(P.plane);
    const f32 = (d) => new DataView(new Uint8Array(d.slice(4, 8)).buffer).getFloat32(0, false);
    const nod = find(fr, 0x5DC);
    if (!nod.length) bad('plane: no CANaerospace NOD on 1500');
    else {
      const d = nod[0].data;
      if (d[0] !== 14 || d[1] !== 2 || d[2] !== 0 || Math.abs(f32(d) - 0.4) > 1e-6) bad(`CANaerospace NOD ${hex(d)}, not node 14 / FLOAT / 0.4`);
    }
    // One carrier: canaerospace.js carries every plane signal, so its 0x52x block is empty (1312-1326
    // is CANaerospace's reserved NOD range), and a boat's pitch / roll stay off CANaerospace.
    for (let id = 0x520; id <= 0x52E; id++) if (find(fr, id).length) bad(`a plane sent 11-bit 0x${id.toString(16).toUpperCase()}, which its CANaerospace messages carry`);
    for (const id of [300, 305, 311, 320, 500, 1036, 1501, 1508]) if (!find(fr, id).length) bad(`a plane sent no CANaerospace NOD ${id}`);
    const hdg = find(fr, 321);
    if (!hdg.length || Math.abs(f32(hdg[0].data) + 90) > 1e-4) bad(`a plane's heading 270 is not -90 on CANaerospace 321 (${hdg.length ? hex(hdg[0].data) : 'none'})`);
    fr = await run(P.boat);
    if (find(fr, 311).length || find(fr, 0x5DC).length) bad('a boat sent CANaerospace messages');

    // The implement's claim: answered on request with one attached, silence without, and re-sent
    // when a bus opens.
    const req = () => ({ id: J1939Pack.buildId(0xEA00, 6, 0xF9, 0xFF), isExt: true, isRtr: false, dlc: 3, data: [0x00, 0xEE, 0x00] });
    const CLAIM = 0x18EEFF80;
    await run(P.tractor);
    rec = []; window.ingestFrame(req()); fr = rec; rec = null;
    if (!find(fr, CLAIM, true).length) bad('a 59904 request for 60928 went unanswered with an implement attached');
    fr = await run(P.tractor);
    if (find(fr, CLAIM, true).length) bad('the claim was re-sent with nothing changed');
    window.carlitoBusReady();
    fr = await run(P.tractor);
    if (!find(fr, CLAIM, true).length) bad('no claim after a bus opened');
    await run({ ...P.tractor, implement_connected: false });
    rec = []; window.ingestFrame(req()); fr = rec; rec = null;
    if (fr.some(f => f.isExt && (f.id & 0xFF) === 0x80)) bad('the detached implement answered (or NACKed) a request');

    // Address Claim (60928) once per J1939 source, before its first frame, and again when a bus opens.
    const claimsIn = (fr) => fr.filter(f => f.isExt && (f.id >>> 8) === 0x18EEFF).map(f => f.id & 0xFF);
    window.carlitoBusReady();
    fr = await run(P.truck);
    // Every J1939 source that sent in these two ticks (the 1 s groups may not have): 0x00 and 0x0B always do.
    const sent = [0x00, 0x03, 0x0B, 0x10, 0x17].filter(sa => fr.some(f => f.isExt && (f.id & 0xFF) === sa && (f.id >>> 8) !== 0x18EEFF));
    if (!sent.includes(0x00) || !sent.includes(0x0B)) bad('truck: no traffic from Engine #1 / the brakes controller');
    for (const sa of sent) {
      const n = claimsIn(fr).filter(s => s === sa).length;
      const at = fr.findIndex(f => f.isExt && (f.id & 0xFF) === sa);
      if (n !== 1) bad(`truck: SA 0x${sa.toString(16)} claimed ${n} times after a bus opened, not once`);
      else if (!(at >= 0 && (fr[at].id >>> 8) === 0x18EEFF)) bad(`truck: SA 0x${sa.toString(16)} sent before claiming`);
    }
    fr = await run(P.truck);
    if (claimsIn(fr).length) bad('truck: claims re-sent with nothing changed: ' + claimsIn(fr).join(','));
    // A global request for 60928 is answered by every source holding a claim, not by one server.
    rec = []; window.ingestFrame(req()); const back = claimsIn(rec); rec = null;
    for (const sa of sent) if (!back.includes(sa)) bad(`truck: SA 0x${sa.toString(16)} did not answer a global request for 60928`);
    // A vehicle switch on a live link re-claims: truck -> boat -> truck, and truck -> tractor as
    // agricultural (industry group 2, NAME byte 8 bits 5-7).
    await run(P.boat);
    fr = await run(P.truck);
    if (!claimsIn(fr).includes(0x00)) bad('truck after a boat: Engine #1 did not claim again');
    fr = await run(P.tractor);
    const eng = fr.find(f => f.isExt && f.id === 0x18EEFF00);
    if (!eng || ((eng.data[7] >> 4) & 7) !== 2) bad('tractor after a truck: Engine #1 not re-claimed as agricultural');

    // The request server answers only a vehicle with a J1939 network: nothing (no answer, no NACK)
    // for a car's CCSS or a boat's HOURS. A truck's CCSS is answered.
    const reqFor = (pgn) => ({ id: J1939Pack.buildId(0xEA00, 6, 0xF9, 0xFF), isExt: true, isRtr: false, dlc: 3,
                               data: [pgn & 0xFF, (pgn >> 8) & 0xFF, (pgn >> 16) & 0xFF] });
    const answered = async (t, pgn) => {
      await run(t);
      rec = []; window.ingestFrame(reqFor(pgn)); const r = rec; rec = null;
      return r.filter(f => f.isExt && (f.id & 0xFF) !== 0xF9);
    };
    if ((await answered(P.truck, 0xFEED)).every(f => ((f.id >>> 8) & 0xFFFF) !== 0xFEED)) bad('a truck\'s CCSS request went unanswered');
    let a = await answered({ speed: 12.5, kmh: 45, heading: 270, status: 1, speed_limit: 50 }, 0xFEED);   // a car
    if (a.length) bad('a car answered (or NACKed) a CCSS request: ' + a.map(f => f.id.toString(16)).join(','));
    a = await answered(P.boat, 0xFEE5);
    if (a.length) bad('a boat answered (or NACKed) an HOURS request on J1939: ' + a.map(f => f.id.toString(16)).join(','));

    // Decision 2: a drone after none sends each command once (the gimbal as 1040 + 1010).
    await run(P.truck);
    fr = await run(P.drone, 4);
    const fc = dcCfg.fcNode & 0x7F, n = {};
    for (const f of fr) {
      if (!f.isExt || !(f.data[f.data.length - 1] & 0x80)) continue;   // one per transfer
      const m = dcParseMsgId(f.id);
      if (m.srcNode === fc && [1081, 1080, 1070, 1040, 1010].includes(m.dataTypeId)) n[m.dataTypeId] = (n[m.dataTypeId] || 0) + 1;
    }
    for (const id of [1081, 1080, 1070, 1040, 1010]) if (n[id] !== 1) bad(`DroneCAN ${id} sent ${n[id] || 0} times on link-up, not once`);

    // TC / ESC off: no source without the panel, the toggle's value with it.
    const src = window.carlitoUplinkSources;
    if (src.tcs_off() !== undefined || src.esc_off() !== undefined) bad('tcs_off / esc_off sourced with no demo');
    startDemo();
    if (src.tcs_off() !== false || src.esc_off() !== false) bad('tcs_off / esc_off not false in demo');
    document.getElementById('ramnCtrlTcsOff').click();
    document.getElementById('ramnCtrlEscOff').click();
    if (src.tcs_off() !== true || src.esc_off() !== true) bad('tcs_off / esc_off not true after the toggles');
  } finally {
    window.canForward = oF;
    window.carlitoDebugInjectTelemetry(null);
  }
  return problems;
}, PAYLOADS);
for (const p of cov) fail(where, p);
console.log('contract coverage: ' + (cov.length ? cov.length + ' problem(s)' : 'ok'));

// ── 4d. Vehicle panels ───────────────────────────────────────────────────────
// Each panel answers its own family's payload: drone / truck / tractor / boat open their window
// (and render a reading off it, not the resting '–'); every machine with commands shows them as a
// section of the Control panel, titled after it. The link is ended between machines, as closing
// Carlito would.
where = 'vehicle panels';
await load('index.html');
const panels = await page.evaluate(async (P) => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const open = (id) => { const w = document.getElementById(id); return !!w && w.classList.contains('open'); };
  // The machine's commands are a shown section of the Control panel, which is named after it.
  const ctrlSec = (id, label) => {
    const c = document.querySelector('#ramnCtrlWindow #' + id);
    return !!c && !c.closest('.vp-hidden') &&
      document.querySelector('#ramnCtrlWindow .ramn-title').textContent === 'Control panel (' + label + ')';
  };
  // A machine's read-backs with no dashboard of their own are a shown section of the RAMN one.
  const dashSec = (id) => { const c = document.querySelector('#ramnWindow #' + id); return !!c && !c.closest('.vp-hidden'); };
  const CASES = [
    ['drone', () => open('droneWindow') && open('droneCtrlWindow')],
    ['truck', () => open('truckWindow') && document.getElementById('truckRpmV').textContent === '1400' && ctrlSec('truckCtlPto', 'Truck')],
    ['tractor', () => open('tractorWindow') && document.getElementById('tractorGroundV').textContent === '7.6 km/h' && ctrlSec('tractorCtlPto', 'Tractor')],
    ['boat', () => open('boatWindow') && document.getElementById('boatSog').textContent === '6.8' && ctrlSec('bapAuto', 'Boat')],
    ['train', () => ctrlSec('trnPanto', 'Train') && dashSec('trnPantoState')],
    ['plane', () => ctrlSec('plnElev', 'Plane') && dashSec('plnFlapsActual')],
  ];
  const problems = [];
  try {
    // The rudder overrides steering. Neither a direct vehicle swap nor a link
    // restart may carry the previous boat's still-fresh order into a new session.
    const boat = () => window.carlitoDebugInjectTelemetry(P.boat);
    const order = () => window.carlitoUplinkIngestFrame(window.nmea2000RudderOrderFrame(50));
    const rudder = window.carlitoUplinkSources.rudder;
    boat();
    order();
    if (Math.round(rudder()) !== 50) problems.push('boat did not take a fresh rudder order');
    window.carlitoDebugInjectTelemetry(P.truck);
    if (rudder() !== undefined) problems.push('truck inherited boat rudder');
    boat();
    if (rudder() !== undefined) problems.push('old rudder returned after vehicle swap');
    order();
    window.carlitoDebugInjectTelemetry(null);
    if (rudder() !== undefined) problems.push('rudder survived link end');
    boat();
    if (rudder() !== undefined) problems.push('rudder survived link restart');

    for (const [fam, ok] of CASES) {
      window.carlitoDebugInjectTelemetry(null);
      await sleep(50);
      for (let i = 0; i < 3; i++) { window.carlitoDebugInjectTelemetry(P[fam]); await sleep(50); }
      await new Promise(r => requestAnimationFrame(() => r()));
      if (!ok()) problems.push(`the ${fam} panel did not answer a ${fam} payload`);
    }
  } finally {
    window.carlitoDebugInjectTelemetry(null);
  }
  return problems;
}, PAYLOADS);
for (const p of panels) fail(where, p);
console.log('vehicle panels: ' + (panels.length ? panels.length + ' problem(s)' : 'ok'));

// ── 5. Golden frames ─────────────────────────────────────────────────────────
where = 'golden frames';
for (const f of await runGolden(browser, url('index.html'), { update: UPDATE_GOLDEN })) fail(where, f);
// The bridge page loads the packers without the app around them (dronecan-core.js, not dronecan.js),
// and no self-test covers DroneCAN there - so its packers are held to the same bytes.
where = 'golden frames (carlito-bridge.html)';
if (!UPDATE_GOLDEN) for (const f of await runGoldenPackers(browser, url('carlito-bridge.html'))) fail(where, f);

// Stacked log links must follow the captured frame, including the latest merged
// sample and the frame completing a transfer. Use only synthetic RX and mock USB.
where = 'stacked log capture links';
await load('index.html');
for (const issue of await page.evaluate(async () => {
  const issues = [], el = id => document.getElementById(id);
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const rx = (id, data, isExt = false) => {
    ingestFrame({ id, data, isExt, isRtr: false, dlc: data.length });
    return dumpLog.get(dumpLog.size - 1);
  };
  const check = (selector, entry, label) => {
    const a = document.querySelector(selector);
    if (!a) { issues.push('missing link: ' + label); return; }
    for (const tr of dumpRowEls.values()) tr.classList.remove('settings-flash');
    a.click();
    if (!dumpViewActive || !dumpRowEls.get(entry)?.classList.contains('settings-flash'))
      issues.push('wrong frame: ' + label);
  };
  applySettings(defaultWorkspaceData());
  clearFrames();
  switchViewTab('dronecan');
  const now = Date.now;
  const fixed = now();
  Date.now = () => fixed;
  const first = rx(0x101, [1]);
  const cm = rx(0x102, [2, 3, 4, 5, 6, 7, 8, 9]);
  rx(0x553, [1, 20]);
  const daq = rx(0x553, [1, 21]);
  rx(0x181, [1]);
  const pdo = rx(0x181, [2]);
  let end;
  for (const f of dcTransfer(DC_MSGS[1034], 14, Array(14).fill(0), 5)) end = rx(f.id, f.data, true);
  Date.now = now;
  await wait(150);
  check('#dc-log tbody tr:last-child a', end, 'DroneCAN final fragment');
  switchViewTab('chademo');
  await wait(150);
  check('#chademo-log tbody tr:first-child a', first, 'sequence zero');
  switchViewTab('chademo');
  check('#chademo-log tbody tr:last-child a', cm, 'CHAdeMO');
  switchViewTab('canopen');
  await wait(150);
  if (!el('co-log').textContent.includes('×2')) issues.push('PDO did not merge');
  check('#co-log tbody tr:last-child a', pdo, 'merged PDO');
  switchViewTab('xcp');
  await wait(150);
  if (!el('xcp-log').textContent.includes('×2')) issues.push('DAQ did not merge');
  check('#xcp-log tbody tr:last-child a', daq, 'merged DAQ');
  switchViewTab('xcp');
  Date.now = () => fixed - 60000;
  const earlier = rx(0x553, [1, 22]);
  await wait(150);
  Date.now = now;
  if (el('xcp-log').querySelectorAll('tbody tr').length !== 2)
    issues.push('clock rollback froze rendering or merged across the clock change');
  check('#xcp-log tbody tr:last-child a', earlier, 'clock rollback');

  clearFrames();
  switchViewTab('xcp');
  connMode = 'gsusb'; busIsOpen = true;
  usbSerDev = { transferOut: async () => ({ status: 'ok' }) };
  Date.now = () => fixed;
  rx(1, [1]);
  await xcpSend([255, 0], 'CONNECT');
  const command = dumpLog.get(1);
  Date.now = now;
  await wait(1150);
  const timeout = el('xcp-log').querySelector('tbody tr:last-child');
  if (!timeout?.textContent.includes('TIMEOUT') || timeout.querySelector('a')) issues.push('timeout links to traffic');
  check('#xcp-log tbody tr:first-child a', command, 'active XCP');
  switchViewTab('canopen');
  coSessionConfirmed = true;
  usbSerDev.transferOut = async () => ({ status: 'stall' });
  await coNmt(1, 7);
  await coSync();
  await wait(150);
  if (coNodes.has(7) || /SYNC sent/.test(el('co-readout').textContent) || /NMT|SYNC/.test(el('co-log').textContent))
    issues.push('failed NMT/SYNC reported as sent');
  usbSerDev.transferOut = async () => ({ status: 'ok' });
  Date.now = () => fixed;
  await coSync();
  Date.now = now;
  const sync = dumpLog.get(dumpLog.size - 1);
  await wait(150);
  check('#co-log tbody tr:last-child a', sync, 'active CANopen');
  usbSerDev = null; busIsOpen = false;
  return issues;
})) fail(where, issue);

// Exercise the rendered DTC links as well as the plain-text decode.
where = 'diagnostic trouble-code records';
await load('index.html');
for (const issue of await page.evaluate(() => {
  const issues = [];
  const decode = bytes => {
    const result = udsDecode(bytes);
    const wrap = document.createElement('div');
    wrap.innerHTML = udsSection(result, 'dtcTest');
    const links = [...wrap.querySelectorAll('a')].map(a => new URL(a.href).searchParams);
    return { ...result, links };
  };
  const malformed = (bytes, complete = 0) => {
    const d = decode(bytes);
    if (!d.summary.includes('malformed') || /no DTCs|· none/.test(d.summary) ||
        !d.rows.some(r => r.k === 'Raw' && r.v === udsBytesHex(bytes)) ||
        d.links.length !== complete || d.rows.some(r => r.k === 'DTCs' && r.v === 'none'))
      issues.push('incomplete record ' + udsBytesHex(bytes));
    return d;
  };
  const header = [0x59, 2, 0xFF], a = [1, 0x33, 4, 0x2F], b = [4, 0x20, 0, 8];
  const full = decode([...header, ...a, ...b]);
  if (full.links.length !== 2 || full.links[0].get('bytes') !== '01 33 04 2F' ||
      full.links[1].get('bytes') !== '04 20 00 08' || full.links.some(q => q.get('fmt') !== 'uds') ||
      !full.rows.some(r => r.k === 'DTCs' && r.v.includes('confirmedDTC')))
    issues.push('UDS status or link changed');
  if (!decode(header).summary.includes('no DTCs')) issues.push('valid empty UDS list');
  malformed(header.slice(0, 2));
  for (let n = 1; n < 4; n++) {
    malformed([...header, ...a.slice(0, n)]);
    const partial = malformed([...header, ...a, ...b.slice(0, n)], 1);
    if (partial.links[0]?.get('bytes') !== '01 33 04 2F') issues.push('lost complete prefix');
  }
  for (const bytes of [[0x59, 1, 0xFF, 1, 0], [0x59, 6, 1, 2, 3], [0x19, 6, 1, 2, 3], [0x19, 2]])
    malformed(bytes);
  if (!decode([0x59, 1, 0xFF, 1, 1, 2]).summary.includes('258 DTC(s)') ||
      decode([0x59, 6, ...a, 1, 7]).links[0]?.get('bytes') !== '01 33 04 2F')
    issues.push('UDS count or extended record');
  const severity = decode([0x19, 7, 0x80, 0x04]);
  if (!severity.rows.some(r => r.k === 'Severity mask' && r.v === '0x80') ||
      !severity.rows.some(r => r.k === 'Status mask' && r.v === '0x04'))
    issues.push('DTC severity and status masks mixed up');
  malformed([0x19, 8, 0x80]);
  malformed([0x59, 7, 0xFF, 1, 0]);
  for (const [mask, expected] of [[0,0], [1,1], [8,2], [255,2]]) {
    const count = decode(demoUdsResponse([0x19, 1, mask]));
    const list = decode(demoUdsResponse([0x19, 2, mask]));
    if (list.links.length !== expected || !count.rows.some(r => r.k === 'DTC count' && r.v === String(expected)))
      issues.push('Demo DTC count disagrees with list for mask ' + mask);
  }
  if (!decode(demoUdsResponse([0x19, 7, 0x20, 1])).summary.includes('1 DTC(s)') ||
      demoUdsResponse([0x19, 7, 0xFF])[0] !== 0x7F) issues.push('Demo severity count');
  for (const mode of [3, 7, 10]) {
    const sid = mode + 0x40;
    const one = decode([sid, 1, 3, 1]);
    if (one.links.length !== 1 || one.links[0].get('q') !== 'P0301' || one.links[0].get('fmt') !== 'obdcode')
      issues.push('OBD count shifted code ' + mode);
    if (!decode([sid, 0]).summary.includes('none')) issues.push('valid empty OBD list');
    malformed([sid]);
    malformed([sid, 1, 3]);
    malformed([sid, 1, 0, 0]);
    malformed([sid, 0, 3, 1]);
    malformed([sid, 2, 3, 1, 4]);
    if (decode(demoObdResponse([mode])).links.map(q => q.get('q')).join() !== 'P0133,P0420' ||
        decode(demoObdResponse2([mode])).links[0]?.get('q') !== 'P0700')
      issues.push('Demo DTCs changed ' + mode);
  }
  return issues;
})) fail(where, issue);

where = 'ReadDTCInformation palette';
for (const issue of await page.evaluate(() => {
  const issues = [], sent = [];
  const pal = document.getElementById('udsPalette');
  buildSvcPalette(pal.id, UDS_PALETTE.filter(p => p.sid === 0x19), bytes => sent.push(obdHex(bytes)));
  const [face, send] = pal.querySelectorAll('.obd-btn');
  const select = pal.querySelector('select');
  const [severity, status, dtc, record] = pal.querySelectorAll('input');
  const edit = (el, value) => {
    el.value = value;
    el.dispatchEvent(new Event(el === select ? 'change' : 'input'));
  };
  const blocked = () => {
    face.click(); send.click();
    if (!face.disabled || !send.disabled || sent.length || face.title.includes('NaN'))
      issues.push('invalid field allowed for ' + select.value);
  };
  if (face.title !== '19 02 FF') issues.push('default status mask');
  edit(select, 6);
  blocked();
  edit(record, '31');
  for (const value of ['01 33', '01 33 04 00', '01 XX 04']) { edit(dtc, value); blocked(); }
  edit(dtc, '01 33 04');
  edit(record, '01 02'); blocked();
  edit(record, '31');
  edit(select, 7);
  edit(severity, '80');
  edit(status, ''); blocked();
  edit(status, '04');
  const suffix = {1:'04', 2:'04', 4:'01 33 04 31', 5:'31', 6:'01 33 04 31',
    7:'80 04', 8:'80 04', 9:'01 33 04', 15:'04'};
  for (const option of select.options) {
    const sf = Number(option.value);
    edit(select, sf);
    const expected = obdHex([0x19, sf]) + (suffix[sf] ? ' ' + suffix[sf] : '');
    const visible = [...pal.querySelectorAll('input')].filter(el => el.parentElement.style.display !== 'none');
    if (visible.map(el => el.value).join(' ') !== (suffix[sf] || '')) issues.push('fields ' + expected);
    face.click(); send.click();
    if (face.title !== expected || sent.splice(0).join('/') !== expected + '/' + expected)
      issues.push('preview or send ' + expected);
    const bytes = svcParseHex(expected);
    if (udsDecode(bytes).summary.includes('malformed') ||
        !udsDecode([...bytes, 0]).summary.includes('malformed') ||
        !udsDecode(bytes.slice(0, -1)).summary.includes('malformed')) issues.push('length ' + expected);
    if (![1,2,7].includes(sf) && obdHex(demoUdsResponse(bytes)) !== '7F 19 12')
      issues.push('unsupported Demo reply ' + expected);
  }
  for (const bytes of [[0x19], [0x19,2,1,2], [0x19,7,1]])
    if (obdHex(demoUdsResponse(bytes)) !== '7F 19 13') issues.push('Demo length ' + bytes);
  return issues;
})) fail(where, issue);

where = 'J1939 request inputs';
for (const issue of await page.evaluate(() => {
  const issues = [], sent = [];
  const pgn = document.getElementById('j1939ReqPgn');
  const da = document.getElementById('j1939ReqDa');
  const status = document.getElementById('j1939ReqStatus');
  const button = document.querySelector('.j1939-req button');
  const original = j1939TxFrame;
  j1939TxFrame = (...args) => sent.push(args);
  try {
    const check = (group, dest, expected) => {
      pgn.value = group;
      da.value = dest;
      status.textContent = '';
      sent.length = 0;
      button.click();
      if (!expected) {
        if (sent.length || !/invalid destination address|not a PGN/.test(status.textContent))
          issues.push('accepted invalid request ' + JSON.stringify([group, dest]));
        return;
      }
      const [id, addr] = expected;
      const bytes = [id & 255, (id >> 8) & 255, (id >> 16) & 255];
      if (JSON.stringify(sent) !== JSON.stringify([[59904,249,addr,6,bytes]]) ||
          !status.textContent.includes('requested')) issues.push('wrong request ' + group + '/' + dest);
    };
    check('', '255', [65261,255]);
    check(' 0Xffed ', ' 0X20 ', [65517,32]);
    check('0', '0', [0,0]);
    check('0xffffff', '0xFF', [16777215,255]);
    for (const opt of pgn.list.options) check(opt.value, '0xF0', [Number(opt.value),240]);
    for (const word of ['global','EVERY','every ECU','every ECU (global / 0xFF)'])
      check('65253', word, [65253,255]);
    for (let n = 0; n <= 255; n++) {
      check('0xFECA', String(n), [65226,n]);
      check('65226', '0X' + n.toString(16), [65226,n]);
    }
    for (const bad of ['-1','+1','1.5','1e2','0x','0x12z','12oops','12 34','FF','4294967297',
                       '0x100000001','9'.repeat(400)]) {
      check('65226', bad);
      check(bad, '1');
    }
    for (const bad of ['', '  ', '256', '0x100', 'globalOops', 'everywhere', '255 extra']) check('65226', bad);
    for (const bad of ['16777216', '0x1000000']) check(bad, '1');
  } finally {
    j1939TxFrame = original;
    pgn.value = pgn.defaultValue;
    da.value = da.defaultValue;
    j1939Clear();
  }
  return issues;
})) fail(where, issue);

where = 'J1939 address reuse';
for (const issue of await page.evaluate(() => {
  const issues = [];
  const now = Date.now(), sa = 1, da = 255;
  const a = [1,0,0,0,0,1,0,0], b = [...a];
  b[4] = 8; // Only the function instance changes, invisible in the decoded columns.
  const claim = (data, src = sa, dest = da) => j1939IngestFrame({
    id:0x18EE0000 | (dest << 8) | src, isExt:true, dlc:data.length, data,
  });
  const report = (src, pgn) => j1939DispatchPGN(pgn, src, da, [0,255,1,2,3,4,255,255], now, false);
  const begin = src => {
    const addr = {sa:src, da};
    j1939TpIngestCM(addr, [0x20,10,0,2,255,0xCA,0xFE,0], now);
    j1939TpIngestDT(addr, [1,0,255,1,2,3,4,5], now);
    isoEtpIngestCM(addr, [0x14,9,0,0,0,0,0xF0,0], now);
    n2kFastPacketIngest(129029, src, da, [0,9,1,2,3,4,5,6], now);
  };
  j1939Clear();
  claim(a);
  report(sa, 0xFECA);
  report(sa, 0xFECB);
  report(2, 0xFECA);
  begin(sa); begin(2);
  const directed = {sa:3, da:sa};
  j1939TpIngestCM(directed, [0x10,10,0,2,2,0xCA,0xFE,0], now);
  isoEtpIngestCM(directed, [0x14,9,0,0,0,0,0xF0,0], now);
  j1939RenderDM();
  const faults = document.getElementById('j1939-dm');
  const original = j1939DmMap.get(sa);
  claim([...a]); claim(b.slice(0,7)); claim(b, sa, 3); claim(b, 254); claim(b, 255);
  j1939DispatchPGN(0xEE00, sa, da, b, now, true);
  j1939DispatchPGN(0xEE00, sa, da, [...b,0], now, true);
  if (j1939AddrMap.size !== 1 || j1939AddrMap.get(sa)?.data.join() !== a.join() || j1939DmMap.get(sa) !== original ||
      j1939TpSessions.size !== 3 || isoEtpSessions.size !== 3 || n2kFastPacket.size !== 2)
    issues.push('repeated or malformed claim disturbed identity');
  claim(b);
  const list = document.getElementById('j1939ReqDaList');
  if (!list.textContent.includes('Multiple NAMEs')) issues.push('stale destination option');
  j1939RenderAddr();
  if (!document.getElementById('j1939-addr').textContent.includes('latest claim shown'))
    issues.push('claim conflict hidden');
  j1939RenderDM();
  j1939RenderPGN();
  if (j1939DmMap.has(sa) || !j1939DmMap.has(2) || faults.querySelectorAll('a').length !== 1 ||
      [...j1939PgnMap.values()].some(e => e.sa === sa) || !j1939Log.some(e => e.sa === sa && e.pgn === 0xFECA))
    issues.push('stale live data or lost history after NAME change');
  j1939TpIngestDT({sa,da}, [2,6,7,8], now);
  if (j1939DmMap.has(sa) || j1939TpSessions.size !== 1 || isoEtpSessions.size !== 1 || n2kFastPacket.size !== 1)
    issues.push('mixed transport sessions across claim');
  j1939TpIngestDT({sa:2,da}, [2,6,7,8], now);
  if (j1939DmMap.get(2)?.dm1.dtcs.length !== 2) issues.push('unrelated transfer lost');
  report(sa, 0xFECA);
  claim([...b]);
  j1939RenderDM();
  if (!faults.firstChild.textContent.includes('Multiple NAMEs') || j1939DmMap.get(sa)?.dm2 ||
      j1939PgnMap.get('65226:1')?.count !== 1) issues.push('ambiguous owner or old report revived');
  j1939DispatchPGN(0xEE00, sa, da, a, now, false);
  if (j1939DmMap.has(sa)) issues.push('dispatch bypassed claim handling');
  claim(a, 0); claim(b, 0);
  if (!list.textContent.includes('0x00 Multiple NAMEs')) issues.push('static address masked conflict');
  j1939Clear();
  if (list.options.length !== 3 || list.textContent.includes('Multiple NAMEs')) issues.push('stale destinations after reset');
  claim(a);
  report(sa, 0xFECA);
  j1939RenderDM();
  if (faults.textContent.includes('Multiple NAMEs')) issues.push('conflict survived reset');
  j1939Clear();
  return issues;
})) fail(where, issue);

where = 'J1939 fault report validity';
for (const issue of await page.evaluate(() => {
  const issues = [];
  const first = [0x12,0x34,0xA5,0x83], second = [9,8,7,6], zero = [0,0,0,0];
  const good = [0,255,...first,255,255], empty = [0,255,...zero,255,255];
  const multi = [0,255,...first,...second];
  const area = document.getElementById('j1939-dm');
  const block = (type, i = 0) => area.children[i].querySelector('[data-dm="' + type + '"]');
  const show = (data, pgn = 0xFECA, sa = 1) => {
    j1939DispatchPGN(pgn, sa, 255, data, Date.now(), false);
    j1939RenderDM();
  };
  const bam = data => {
    const addr = {sa:1, da:255};
    j1939TpIngestCM(addr, [0x20,data.length,0,2,255,0xCA,0xFE,0], Date.now());
    j1939TpIngestDT(addr, [1,...data.slice(0,7)], Date.now());
    j1939TpIngestDT(addr, [2,...data.slice(7)], Date.now());
    j1939RenderDM();
  };
  j1939Clear();
  show([]);
  if (!block('dm1').textContent.includes('unknown') || /No active|0 faults/.test(block('dm1').textContent))
    issues.push('first empty packet looked clear');
  show(empty, 0xFECB);
  show(good, 0xFECA, 2);
  show(good);
  j1939IngestFrame({id:0x18FECA01, isExt:true, isRtr:true, dlc:8, data:[]});
  j1939RenderDM();
  if (area.textContent.includes('Malformed')) issues.push('RTR mistaken for a DM report');
  const ts = j1939DmMap.get(1).dm1.ts;
  for (const bad of [
    ...[0,1,2,3,4,5,7].map(n => good.slice(0,n)),
    [...good.slice(0,6),0,0], Array(8).fill(255), [0,255,...first,...zero],
    ...[1,2,3].map(n => [...multi,...second.slice(0,n)]),
  ]) {
    show(bad);
    const dm = block('dm1');
    const state = j1939DmMap.get(1).dm1;
    if (!dm.textContent.includes('Malformed') || !dm.textContent.includes('Last complete') ||
        dm.querySelectorAll('a').length !== 1 || state.ts !== ts || state.data.join() !== good.join() ||
        j1939Log.at(-1).data.join() !== bad.join() || j1939PgnMap.get('65226:1').data.join() !== bad.join())
      issues.push('failed to retain complete report or log bad packet ' + bad);
  }
  if (!block('dm2').textContent.includes('No previously active faults') ||
      block('dm1',1).textContent.includes('Malformed')) issues.push('DM type or source contamination');
  bam(multi);
  if (block('dm1').querySelectorAll('a').length !== 2 || area.textContent.includes('Malformed'))
    issues.push('complete BAM did not recover');
  bam(multi.slice(0,9));
  if (block('dm1').querySelectorAll('a').length !== 2 || !block('dm1').textContent.includes('Malformed'))
    issues.push('truncated BAM replaced fault list');
  show(empty);
  if (!block('dm1').textContent.includes('No active faults') || block('dm1').querySelector('a') ||
      area.textContent.includes('Malformed')) issues.push('explicit clear did not recover');
  show([0,255], 0xFECB);
  if (!block('dm2').textContent.includes('unknown') || block('dm2').textContent.includes('No previously'))
    issues.push('stale DM2 clearance');
  show([0,255,0x12,0x34,0xA5,0x7F], 0xFECB);
  if (!block('dm2').textContent.includes('Unavailable') || !block('dm2').textContent.includes('341010'))
    issues.push('DM count or current SPN');
  show(good.slice(0,6), 0xFECB);
  if (!block('dm2').textContent.includes('Legacy SPN') || block('dm2').textContent.includes('341010'))
    issues.push('legacy SPN shown as version 4');
  if (!block('dm2').querySelector('a') || area.textContent.includes('Malformed')) issues.push('six-byte report rejected');
  j1939Clear();
  j1939RenderDM();
  if (!area.textContent.includes('No current DM1/DM2 reports')) issues.push('stale DM state after clear');
  return issues;
})) fail(where, issue);

where = 'J1939 fault links';
const dmLinks = await page.evaluate(() => {
  for (const [pgn, last] of [[0xFECA,0x83], [0xFECB,0x03]])
    j1939DispatchPGN(pgn, 1, 255, [0,0,0x12,0x34,0xA5,last,255,255], 1, false);
  j1939RenderDM();
  return [...document.querySelectorAll('#j1939-dm a')].map(a => new URL(a.href).search);
});
if (dmLinks.length !== 2) fail(where, 'expected DM1 and DM2 links');
for (const [i, query] of dmLinks.entries()) {
  await page.goto(url('explainers/dtc.html') + query);
  const result = await page.$eval('#results', el => el.textContent);
  if (!result.includes(i ? 'SPN 341010' : 'Legacy SPN')) fail(where, 'conversion method ' + query);
  if (!result.includes(i ? '12 34 A5 03' : '12 34 A5 83')) fail(where, 'record changed ' + query);
}

where = 'standalone DTC decoder';
await load('explainers/dtc.html');
for (const issue of await page.evaluate(() => {
  const issues = [];
  const card = (value, format) => {
    document.getElementById('fmtSel').value = format;
    document.getElementById('dtcInput').value = value;
    decode();
    return document.getElementById('results').textContent;
  };
  if (!card('P0301', 'obdcode').includes('P0301') ||
      !card('01 33 04', 'uds').includes('P013304') ||
      !card('01 33 04 2F', 'uds').includes('confirmedDTC')) issues.push('valid DTC details');
  for (const value of ['01 33', '01 33 04 2F 04', '01 33 04 2F 04 20 00 08']) {
    if (card(value, 'uds').includes('P013304') || !decodeToken(value, 'uds')[0].error)
      issues.push('accepted ambiguous UDS length ' + value);
  }
  if (!card('12 34 A5 7F', 'j1939').includes('Unavailable')) issues.push('unavailable occurrence count');
  const two = card('01 33 04 2F,04 20 00 08', 'uds');
  if (!two.includes('P013304') || !two.includes('P042000')) issues.push('lost separate DTCs');
  return issues;
})) fail(where, issue);

// Truncated UDS requests and replies must remain visible in the conversation.
where = 'UDS truncated records';
await load('index.html');
for (const issue of await page.evaluate(async () => {
  const issues = [];
  isotpSetProtoMode('uds');
  for (let sid = 0; sid < 256; sid++) udsDecode([sid]);
  for (const sid of [0x10,0x11,0x19,0x27,0x28,0x2A,0x2C,0x3E,0x85,0x87,0x50,0x51,0x59,0x67,0x68,0x6C,0xC5,0xC7]) {
    const result = udsDecode([sid]);
    if (!result.summary.includes('truncated') || !result.rows.some(r => r.k === 'Raw' && r.v === udsH(sid)))
      issues.push('missing malformed diagnostic for ' + udsH(sid));
  }
  if (!udsDecode([0x11, 1]).rows.some(r => r.k === 'Reset type') ||
      udsDecode([0x51, 1]).type !== 'positive' || udsDecode([0x54]).summary.includes('truncated'))
    issues.push('valid UDS payload changed');
  // Every proper prefix lacks a required field or declared write data.
  for (const record of [
    [0x23,0x24,0xFF,0xFF,0xFF,0xFF,0,16], [0x3D,0x11,0,2,1,2],
    [0x34,0,0x11,1,2], [0x35,0,0x11,1,2], [0x74,0x20,4,0], [0x75,0x40,255,255,255,255],
  ]) {
    for (let n = 1; n < record.length; n++) {
      const prefix = record.slice(0,n), decoded = udsDecode(prefix);
      if (!decoded.summary.includes('truncated') ||
          !decoded.rows.some(r => r.k === 'Raw' && r.v === udsBytesHex(prefix)) ||
          decoded.rows.some(r => ['Address','Size','Max block length'].includes(r.k)))
        issues.push('misleading short record ' + udsBytesHex(prefix));
    }
    if (udsDecode(record).summary.includes('malformed')) issues.push('rejected ' + udsBytesHex(record));
  }
  if (!udsDecode([0x23,0x14,255,255,255,255,16]).summary.includes('0xFFFFFFFF') ||
      !udsDecode([0x75,0x40,255,255,255,255]).summary.includes('4294967295 B') ||
      !udsDecode([0x74,0x80,255,255,255,255,255,255,255,255]).summary.includes('18446744073709551615 B'))
    issues.push('unsigned memory or block field wrapped');
  for (const bad of [[0x23,0x10,1],[0x34,0,1,1],[0x74,0]])
    if (!udsDecode(bad).summary.includes('invalid')) issues.push('accepted zero width');
  window.fuzzBusReady = () => true;
  isotpTxCan = async () => 0;
  document.getElementById('isotpInput').value = '11';
  await isotpSend();
  const row = isotpPendingEl;
  isotpIngestFrame({ id:isotpCfg().rxId, isExt:false, data:[1, 0x51] });
  if (isotpPendingEl || isotpTimer || (row.textContent.match(/truncated/g) || []).length !== 2)
    issues.push('truncated UDS conversation did not finish');
  return issues;
})) fail(where, issue);

// Exercise one ISO-TP transaction across held writes and separation delays.
where = 'ISO-TP flow control';
await load('index.html');
for (const issue of await page.evaluate(async () => {
  const issues = [], sent = [];
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  window.fuzzBusReady = () => true;
  isotpSetProtoMode('uds');
  const rx = (data, id = isotpCfg().rxId) => isotpIngestFrame({ id, isExt:false, data });
  const start = async (bytes = 21) => {
    clearIsotpLog();
    document.getElementById('isotpInput').value = '11 '.repeat(bytes).trim();
    await isotpSend();
    sent.length = 0;
  };
  let hold, failId;
  isotpTxCan = async (data, cfg, override) => {
    sent.push(data[0]);
    if (hold) { const block = hold; hold = null; await block; }
    if (data[0] === 0x30 && (override ?? cfg.txId) === failId) throw new Error('mock FC failure');
  };
  const cts = [0x30, 0, 0];
  let release;
  await start();
  hold = new Promise(resolve => { release = resolve; });
  rx(cts); rx(cts);
  if (sent.length !== 1) issues.push('parallel flush during held CF');
  rx([0x31, 0, 0]);
  release();
  await wait(0);
  if (sent.length !== 1 || !isotpTimer) issues.push('WAIT failed to pause held flush');
  rx([0x30, 1, 0]);
  await wait(0);
  if (sent.length !== 2 || isotpTxQueue.length !== 1) issues.push('resumed block size');
  rx(cts);
  await wait(0);
  if (sent.join() !== '33,34,35' || !isotpTimer) issues.push('CF sequence or response timer');

  await start();
  rx([0x30, 0, 50]);
  await wait(0);
  rx(cts);
  if (sent.length !== 1) issues.push('duplicate CTS bypassed separation');
  rx([0x31, 0, 0]); rx(cts);
  if (sent.length !== 1) issues.push('resume bypassed separation');
  await wait(75);
  if (sent.join() !== '33,34,35') issues.push('lost resume during separation');

  await start();
  rx([0x30, 0, 50]);
  await wait(0);
  rx([0x32, 0, 0]);
  await wait(75);
  if (sent.length !== 1 || isotpPendingEl || isotpTimer || isotpTxQueue.length) issues.push('overflow left work');

  const ff = [0x10, 9, 0x62, 1, 2, 3, 4, 5];
  await start(2);
  failId = isotpCfg().txId;
  rx(ff);
  await wait(0);
  if (isotpRxState || isotpPendingEl || isotpTimer ||
      !document.getElementById('isotpLog').textContent.includes('mock FC failure'))
    issues.push('physical FC failure left receiver waiting');

  await start(2);
  hold = new Promise(resolve => { release = resolve; });
  rx(ff);
  await start(2);
  const replacement = isotpPendingEl;
  release();
  await wait(0);
  if (isotpPendingEl !== replacement || !isotpTimer) issues.push('late FC failure cancelled replacement');

  isotpSetProtoMode('obd');
  await start(2);
  failId = 0x7E0;
  rx(ff, 0x7E8); rx(ff, 0x7E9);
  await wait(0);
  if (isotpRxMap.has(0x7E8) || !isotpRxMap.has(0x7E9) ||
      !isotpPendingEl?.textContent.includes('mock FC failure')) issues.push('functional FC failure isolation');
  rx([0x21, 6, 7, 8], 0x7E9);
  if (isotpFuncCount !== 1) issues.push('lost healthy responder');
  clearIsotpLog();
  return issues;
})) fail(where, issue);

// Hold synthetic writes across timer deadlines and UI changes. Only explicit
// releases can finish a write. No adapter, tunnel or live traffic is involved.
where = 'periodic TX lifecycle';
await load('index.html');
for (const issue of await page.evaluate(async () => {
  const issues = [], held = [];
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  window.fuzzBusReady = () => true;
  const originalWrite = txTransmitRaw;
  txTransmitRaw = frame => new Promise((resolve, reject) => held.push({frame, resolve, reject}));
  const drain = async () => {
    held.splice(0).forEach(w => w.resolve());
    await wait(0);
  };
  const row = () => {
    addTxMessage();
    const m = txMessages.at(-1);
    txSetPeriod(m.seq, 20);
    txSetEnabled(m.seq, true);
    return m;
  };
  for (const action of ['enable', 'restart', 'resume', 'edit']) {
    const m = row();
    if (held.length !== 1) issues.push(action + ' missing immediate send');
    if (action === 'restart') {
      txSetEnabled(m.seq, false);
      txSetEnabled(m.seq, true);
    } else if (action === 'resume') {
      toggleTxSuspend();
      toggleTxSuspend();
    } else if (action === 'edit') {
      txSetPeriod(m.seq, 40);
      if (m.enabled) issues.push('period edit left row armed');
      txSetEnabled(m.seq, true);
    }
    await wait(70);
    if (held.length !== 1 || m.timer) issues.push(action + ' overlapped held write');
    await drain();
    if (action === 'restart' || action === 'edit') {
      if (held.length !== 1) issues.push(action + ' lost deferred first send');
      await drain();
    }
    if (!m.timer || held.length) issues.push(action + ' did not arm after completion');
    await wait(70);
    if (held.length !== 1) issues.push(action + ' expected one periodic write');
    txSetEnabled(m.seq, false);
    held.splice(0).forEach(w => w.reject(new Error('mock stall')));
    await wait(0);
    if (m.timer || document.getElementById('txstat-' + m.seq).textContent.trim() !== 'OFF')
      issues.push(action + ' stale failure changed disabled row');
    removeTxMessage(m.seq);
  }

  const a = row(), b = row();
  if (held.length !== 2) issues.push('different rows blocked each other');
  txSetEnabled(a.seq, false);
  txSetEnabled(a.seq, true);
  removeTxMessage(a.seq);
  applySettings(defaultWorkspaceData());
  await drain();
  await wait(50);
  if (held.length || a.timer || b.timer) issues.push('removed or replaced rows restarted');

  const invalid = row();
  txSetPeriod(invalid.seq, 2147483648);
  const enable = document.querySelector('.tx-row[data-seq="' + invalid.seq + '"] input[title]');
  if (!enable.disabled) issues.push('overflowing timer period allowed');
  txSetEnabled(invalid.seq, true);
  if (invalid.enabled) issues.push('armed overflowing timer period');
  txSetEnabled(invalid.seq, false);
  await drain();

  // A stopped producer must not send after a shared queue becomes free.
  const mockWrite = txTransmitRaw;
  txTransmitRaw = originalWrite;
  connMode = 'serial';
  let writes = 0, unlock;
  usbSerDev = { transferOut: async () => { writes++; } };
  serialWriteChain = new Promise(resolve => { unlock = resolve; });
  const queued = row();
  txSetEnabled(queued.seq, false);
  unlock();
  await serialWriteChain;
  if (writes) issues.push('disabled row wrote from serial queue');
  isotpSetProtoMode('obd');
  serialWriteChain = new Promise(resolve => { unlock = resolve; });
  obdProbeStart(); obdPump(); clearIsotpLog();
  obdProbeStart(); obdPump(); isotpSetProtoMode('uds');
  isotpSetProtoMode('obd');
  obdWatchToggle(12, true); obdWatchStart(); obdPump(); obdWatchStop();
  unlock();
  await serialWriteChain;
  if (writes) issues.push('cancelled OBD poll wrote from serial queue');
  await txSendOne(queued);
  if (writes !== 1) issues.push('serial queue blocked after cancellation');
  // Manual ISO-TP sends share the serial queue. A cancelled flush must
  // recheck ownership after STmin, before shifting the next request's CF.
  isotpSetProtoMode('uds');
  const send = bytes => {
    document.getElementById('isotpInput').value = bytes;
    return isotpSend();
  };
  serialWriteChain = new Promise(resolve => { unlock = resolve; });
  const manual = send('22 F1 90');
  clearIsotpLog();
  unlock();
  await manual;
  if (writes !== 1) issues.push('cleared manual request escaped serial queue');
  await send('01 02 03 04 05 06 07 08 09 0A 0B 0C 0D 0E');
  isotpIngestFrame({ id:isotpCfg().rxId, isExt:false, data:[0x30, 0, 75] });
  await wait(0);
  if (writes !== 3 || isotpTxQueue.length !== 1) issues.push('first flow control did not start flush');
  await send('11 12 13 14 15 16 17 18 19');
  await wait(110);
  if (writes !== 4 || isotpTxQueue.length !== 1) issues.push('old flush consumed replacement queue');
  isotpIngestFrame({ id:isotpCfg().rxId, isExt:false, data:[0x30, 0, 0] });
  await wait(0);
  if (writes !== 5 || isotpTxQueue.length) issues.push('replacement flow control did not finish flush');
  clearIsotpLog();
  txTransmitRaw = mockWrite;
  usbSerDev = null;

  window.confirm = () => true;
  fuzzCfg.gap = 60000;
  const lock = window.withTxLock(() => new Promise(resolve => { unlock = resolve; }));
  await wait(0);
  fuzzToggleRun();
  const queuedBurst = fuzzTick();
  fuzzStop();
  unlock();
  await lock;
  await wait(0);
  if (held.length) issues.push('stopped burst wrote from shared queue');
  await drain();
  await queuedBurst;

  // Stop and restart while the old burst still owns its first write.
  fuzzCfg.burst = 2;
  let release, calls = 0;
  window.fuzzTxFrame = async () => ++calls === 1 ? new Promise(resolve => { release = resolve; }) : true;
  fuzzToggleRun();
  const old = fuzzTick();
  fuzzStop();
  fuzzToggleRun();
  release(true);
  await old;
  if (calls !== 1 || fuzzCount) issues.push('old burst continued in replacement run');
  await fuzzTick();
  if (calls !== 3 || fuzzCount !== 2) issues.push('replacement burst count');
  fuzzStop();

  const lost = row();
  window.fuzzBusReady = () => false;
  await drain();
  await wait(50);
  if (lost.enabled || lost.timer) issues.push('row stayed armed on readiness loss');
  txSetEnabled(lost.seq, false);
  txSetEnabled(lost.seq, true);
  window.fuzzBusReady = () => true;
  await wait(50);
  if (lost.enabled || held.length) issues.push('offline enable sent after readiness returned');
  txSetEnabled(lost.seq, false);
  await drain();

  const last = row();
  let close;
  connMode = 'gsusb';
  usbSerDev = { close: async () => {} };
  gsSetMode = () => new Promise(resolve => { close = resolve; });
  const closing = disconnectSerial();
  await drain();
  await wait(50);
  if (held.length || last.enabled || last.timer) issues.push('scheduler active during disconnect');
  close();
  await closing;
  await drain();
  return issues;
})) fail(where, issue);

// Drive the real poller synchronously with synthetic replies and no transport.
where = 'OBD poll lifecycle';
await load('index.html');
for (const issue of await page.evaluate(async () => {
  const issues = [], sent = [], el = id => document.getElementById(id);
  window.fuzzBusReady = () => true;
  isotpTxCan = async data => { sent.push(data[2]); };
  const workspace = defaultWorkspaceData();
  Object.assign(workspace.isotp, { proto:'obd', obdWatch:[12, 13], txId:'7E1', rxId:'7E9' });
  const reply = (pid, ...bytes) => isotpIngestFrame({
    id:0x7E9, isExt:false, data:[2 + bytes.length, 0x41, pid, ...bytes],
  });
  const idle = label => {
    const n = sent.length;
    obdPump();
    if (sent.length !== n || obdPumpTimer || obdProbeQueue.length || obdWatchOn ||
        isotpPendingEl || isotpTimer || obdCapture || el('obdWatchBtn').textContent !== 'Start')
      issues.push(label + ' retained work');
  };
  for (const [label, stop] of [
    ['disconnect', () => disconnectSerial()],
    ['protocol', () => isotpSetProtoMode('uds')],
    ['workspace', () => applySettings(workspace)],
    ['Clear', () => clearIsotpLog()],
    ['listen-only', () => {
      el('listenOnly').checked = true;
      obdUpdateAvailability();
      el('listenOnly').checked = false;
    }],
  ]) {
    applySettings(workspace);
    obdWatchStart(); obdProbeStart(); obdPump();
    if (sent.at(-1) !== 0 || !isotpPendingEl) issues.push(label + ' did not start probe');
    await stop();
    idle(label);
    reply(0, 128, 0, 0, 0);
    if (obdSupported?.has(1)) issues.push(label + ' accepted delayed probe');
  }

  applySettings(workspace);
  obdWatchStart(); obdPump();
  window.obdStop();
  reply(12, 16, 0);
  if (obdWatchVals.has(12)) issues.push('updated stopped watch');
  obdWatchStart(); obdPump();
  obdWatchToggle(12, false);
  if (el('obdWatchActiveCount').textContent !== '1') issues.push('stale badge count');
  obdPump();
  reply(12, 16, 0);
  if (obdWatchVals.has(12) || !isotpPendingEl) issues.push('late reply consumed next poll');
  reply(13, 42);
  if (!obdWatchVals.get(13)?.includes('42')) issues.push('lost matching reply');
  obdWatchToggle(13, false);
  idle('last PID removed');

  applySettings(workspace);
  obdWatchStart(); obdProbeStart(); obdPump();
  window.obdStop();
  for (const block of [0, 32, 64, 96]) {
    obdPump();
    if (sent.at(-1) !== block) issues.push('probe lost block ' + block);
    reply(block, 128, 0, 0, 0);
  }
  idle('completed probe');
  if (obdSupported?.size !== 4) issues.push('lost probe results');
  obdProbeStart(); obdPump();
  const probe = isotpPendingEl;
  el('isotpInput').value = '01 0D';
  await isotpSend();
  reply(13, 50);
  idle('manual preemption');
  if (probe?.textContent.includes('waiting')) issues.push('preempted probe still waiting');
  applySettings(workspace);
  if (obdSupported || obdWatchVals.size || document.querySelector('.obd-unsup'))
    issues.push('workspace inherited measurements');

  obdProbeStart();
  el('isotpTxId').value = '';
  obdPump();
  el('isotpTxId').value = '7E1';
  idle('invalid ID');

  // A cancelled Demo response can even have the same PID as a new poll.
  obdWatchStart(); obdPump();
  demoInjectIsoTp([0x41, 12, 16, 0], 0x7E9, isotpCfg());
  obdWatchStop(); obdWatchStart(); obdPump();
  await new Promise(resolve => setTimeout(resolve, 150));
  if (!isotpPendingEl || obdWatchVals.has(12)) issues.push('cancelled Demo reply reached new watch');
  reply(12, 32, 0);
  if (!obdWatchVals.has(12)) issues.push('restarted watch missed reply');
  el('isotpInput').value = '01 0D';
  await isotpSend();
  const manual = isotpPendingEl;
  obdPump();
  obdWatchStop();
  if (!manual || isotpPendingEl !== manual) issues.push('watch displaced manual request');
  reply(13, 50);
  idle('manual completion');
  return issues;
})) fail(where, issue);

// Click the real ISO-TP link with a held write and unrelated traffic in the same millisecond.
where = 'See CAN Traffic';
await load('index.html');
for (const issue of await page.evaluate(async () => {
  const issues = [], el = id => document.getElementById(id);
  applySettings(defaultWorkspaceData());
  clearFrames();
  setBufferSize(400);
  switchViewTab('isotp');
  connMode = 'gsusb'; busIsOpen = true;
  let release;
  usbSerDev = { transferOut: () => new Promise(resolve => { release = resolve; }) };
  const push = (id, ts) => dumpLog.push({ id, ts, dlc: 1, data: [1] });
  const button = () => el('isotpLog').querySelector('[data-entry-id]:last-child button[data-seecan]');
  const wrap = el('dumpWrap');
  const check = (entry, label) => {
    const row = dumpRowEls.get(entry);
    const top = row?.getBoundingClientRect().top - wrap.getBoundingClientRect().top;
    if (!dumpViewActive || !dumpScrollLocked || !row?.classList.contains('settings-flash') || top < 0 || top + DUMP_ROW_H > wrap.clientHeight)
      issues.push(label + ' missed target');
  };
  for (let i = 0; i < 300; i++) push(1, 100 + i);
  const now = Date.now;
  Date.now = () => 500;
  el('isotpInput').value = '22 F1 90';
  const sending = isotpSend();
  const link = button();
  if (!link.disabled) issues.push('pending write has an active jump');
  for (let i = 0; i < 90; i++) push(2, 500);
  release({ status: 'ok' });
  await sending;
  Date.now = now;
  isotpCancelAll(); isotpPendingEl = null;
  const tx = dumpLog.get(dumpLog.size - 1);
  for (let i = 0; i < 150; i++) push(3, 501 + i);
  link.click();
  check(tx, 'same timestamp after wrap');
  switchViewTab('isotp');
  setBufferSize(260);
  setBufferSize(500);
  el('filterIds').value = '7E1,3';
  onFilterChange();
  link.click();
  check(tx, 'filtered after shrink/grow');
  if (el('filterIds').value !== '7E1,3') issues.push('jump changed filters');
  switchViewTab('isotp');
  el('filterOnlyRx').checked = true;
  onFilterChange();
  link.click();
  if (dumpViewActive || !/filter/i.test(el('toastHost').lastElementChild?.textContent))
    issues.push('hidden TX jumped to unrelated RX');
  switchViewTab('isotp');
  el('filterOnlyRx').checked = false;
  el('filterIds').value = '';
  onFilterChange();
  setBufferSize(100);
  link.click();
  if (dumpViewActive || !/no longer/i.test(el('toastHost').lastElementChild?.textContent))
    issues.push('evicted TX jumped to unrelated frame');
  switchViewTab('isotp');
  clearFrames();
  push(1, 500);
  link.click();
  if (dumpViewActive) issues.push('old link reused a timestamp after Clear');
  switchViewTab('isotp');
  usbSerDev.transferOut = async () => ({ status: 'stall' });
  el('isotpInput').value = '10 01';
  await isotpSend();
  if (!button().disabled) issues.push('failed TX has an active jump');
  usbSerDev.transferOut = async () => ({ status: 'ok' });
  if (!obdRequest([1, 0], { log: true })) issues.push('probe request rejected');
  await new Promise(resolve => setTimeout(resolve, 0));
  const probe = dumpLog.get(dumpLog.size - 1);
  button().click();
  check(probe, 'logged OBD probe');
  clearIsotpLog();
  switchViewTab('xcp');
  clearFrames();
  for (let i = 0; i < 50; i++) push(1, 100 + i);
  ingestFrame({ id: 0x553, isExt: false, isRtr: false, dlc: 2, data: [1, 42] });
  for (let i = 0; i < 49; i++) push(2, Date.now());
  el('filterIds').value = '553,2';
  onFilterChange();
  await new Promise(resolve => setTimeout(resolve, 150));
  const stacked = el('xcp-log').querySelector('tbody a');
  stacked.click();
  check(dumpLog.get(50), 'stacked log under filter');
  switchViewTab('xcp');
  setBufferSize(49);
  stacked.click();
  if (dumpViewActive) issues.push('expired stacked log jumped to first retained row');
  usbSerDev = null; busIsOpen = false;
  return issues;
})) fail(where, issue);

// Capture the actual download Blob. A tiny ring makes whole laps between paints deterministic.
where = 'Traffic Dump and CSV';
await load('index.html');
for (const issue of await page.evaluate(async () => {
  const issues = [];
  const el = id => document.getElementById(id);
  const csv = async all => {
    let blob;
    const create = URL.createObjectURL, click = HTMLAnchorElement.prototype.click;
    try {
      URL.createObjectURL = b => { blob = b; return create(b); };
      HTMLAnchorElement.prototype.click = () => {};
      exportDumpCSV(all);
    } finally {
      URL.createObjectURL = create;
      HTMLAnchorElement.prototype.click = click;
    }
    return (await blob.text()).split('\n').slice(1);
  };
  applySettings(defaultWorkspaceData());
  switchViewTab('dump');
  setBufferSize(3);
  const push = (ts, id, flags = {}) => dumpLog.push({ ts, id, dlc: 1, data: [0xAB], ...flags });
  el('filterOnlyRx').checked = true;
  push(100, 1); push(110, 2, { isTx: true }); push(120, 3);
  onFilterChange();
  push(150, 4, { isTx: true }); push(160, 5); push(180, 6, { isFwd: true });
  renderDump();
  const visible = () => [...el('dumpBody').rows].sort((a,b) => a._i - b._i)
    .map(tr => tr.cells[0].textContent + ' ' + tr.cells[1].textContent).join(',');
  if (visible() !== '0.010s 0x005,0.030s 0x006') issues.push('full lap retained stale rows: ' + visible());
  const rx = '005,STD,RX,1,AB,,,,,,,', fw = '006,STD,FW,1,AB,,,,,,,';
  if ((await csv(false)).join('|') !== '10,' + rx + '|30,' + fw) issues.push('filtered wrap');
  setBufferSize(2);
  setBufferSize(4);
  push(200, 7, { isTx: true });
  if ((await csv(true)).join('|') !== '0,' + rx + '|20,' + fw + '|40,007,STD,TX,1,AB,,,,,,,')
    issues.push('all after shrink/grow');
  if ((await csv(false)).join('|') !== '0,' + rx + '|20,' + fw) issues.push('filtered resize');
  // A wall-clock correction can move the oldest retained timestamp backwards.
  push(80, 8); push(90, 9); push(100, 10); push(110, 11);
  renderDump();
  if (!visible().startsWith('0.000s 0x008') || !(await csv(true))[0].startsWith('0,008,'))
    issues.push('time origin after clock correction');

  clearFrames();
  el('filterOnlyRx').checked = false;
  connMode = 'gsusb'; busIsOpen = true;
  let finish;
  usbSerDev = { transferOut: () => new Promise(resolve => { finish = resolve; }) };
  const msg = txMessages[0];
  Object.assign(msg, { id: '123', dlc: 2, data: 'AA BB' });
  const pending = txSendOne(msg);
  txSetExt(msg.seq, true);
  txSetDlc(msg.seq, 4);
  txSyncField(msg.seq, 'rtr', true);
  finish({ status: 'ok' });
  await pending;
  usbSerDev.transferOut = async () => ({ status: 'ok' });
  await txSendOne(msg);
  txSetExt(msg.seq, false);
  await txSendOne(msg);
  const rows = (await csv(true)).map(line => line.slice(line.indexOf(',') + 1));
  if (rows[0] !== '123,STD,TX,2,AA,BB,,,,,,') issues.push('scheduler edits changed recorded TX');
  if (rows[1] !== '0x00000123,RTR,TX,4,,,,,,,,' || rows[2] !== '123,RTR,TX,4,,,,,,,,')
    issues.push('RTR exported hidden payload');
  el('filterData').value = 'AA';
  if ((await csv(false)).length !== 1) issues.push('hidden bytes matched payload filter');

  clearFrames();
  usbSerDev.transferOut = async () => ({ status: 'stall' });
  await txSendOne(msg);
  if (await window.fuzzTxFrame(1, false, 1, [1])) issues.push('module reported stalled send as successful');
  try { await isotpTxCan([1], { txId: 2, isExt: false }); issues.push('ISO-TP accepted stalled send'); }
  catch (e) { if (!e.message.includes('stall')) throw e; }
  if (dumpLog.size || frames.size) issues.push('stalled transfers recorded as TX');
  usbSerDev.transferOut = () => new Promise(resolve => { finish = resolve; });
  const late = txSendOne(msg);
  resetTxQueues();
  finish({ status: 'ok' });
  await late;
  if (dumpLog.size || frames.size) issues.push('late TX reached replacement capture');
  usbSerDev = null; busIsOpen = false;
  return issues;
})) fail(where, issue);

// Exercise the real asynchronous file read and leave before autosave fires.
where = 'workspace persistence';
await load('index.html');
for (const issue of await page.evaluate(async () => {
  const issues = [];
  const original = activeWsId;
  const ids = document.getElementById('filterIds');
  const read = obj => new Promise(resolve => {
    const Reader = window.FileReader;
    window.FileReader = class extends Reader {
      constructor() {
        super();
        this.addEventListener('loadend', resolve);
      }
    };
    try { importWorkspace(new File([JSON.stringify(obj)], 'profile.json')); }
    finally { window.FileReader = Reader; }
  });
  ids.value = '456';
  ids.dispatchEvent(new Event('input', { bubbles: true }));
  await read({ name: 'Second', data: { filter: { ids: '123' }, tx: [{ enabled: true, id: '123' }] } });
  if (activeWsId === original || ids.value !== '123' || txMessages[0]?.enabled !== false)
    issues.push('import did not activate the profile with TX disabled');
  switchWorkspace(original);
  if (ids.value !== '456') issues.push('import lost pending edits to previous workspace');
  const count = workspaces.length;
  for (const obj of [{ list: [] }, { data: [] }]) {
    await read(obj);
    if (activeWsId !== original || workspaces.length !== count) issues.push('accepted ' + JSON.stringify(obj));
  }
  ids.value = '789';
  ids.dispatchEvent(new Event('input', { bubbles: true }));
  return issues;
})) fail(where, issue);
await page.reload({ waitUntil: 'load' });
if (await page.$eval('#filterIds', el => el.value !== '789')) fail(where, 'reload lost pending edits');

where = 'Demo and TX keyboard navigation';
await page.focus('.welcome-demo');
await page.keyboard.press('Enter');
if (!await page.$('.view-tab.active:focus')) fail(where, 'Demo lost focus');
for (const label of ['ID format', 'DLC']) {
  const selector = '.tx-row select[aria-label="' + label + '"]';
  await page.focus(selector);
  const before = await page.$eval(selector, el => el.selectedIndex);
  await page.keyboard.press(before ? 'ArrowUp' : 'ArrowDown');
  if (!await page.$(selector + ':focus') || await page.$eval(selector, el => el.selectedIndex) === before)
    fail(where, label + ' did not change with focus intact');
}

await browser.close();

// ── 6. Exit status ───────────────────────────────────────────────────────────
if (failures.length) {
  console.error(`\nSMOKE TEST FAILED - ${failures.length} problem(s):`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log('\nsmoke test passed');
