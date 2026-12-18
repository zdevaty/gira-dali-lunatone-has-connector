'use strict';

// Every URL here is relative WITHOUT a leading slash. Under ingress this page is
// served from /api/hassio_ingress/<token>/, so "api/health" resolves inside that
// prefix and "/api/health" would escape it and 404.

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
};
const clock = (iso) => (iso ? new Date(iso).toTimeString().slice(0, 8) : '--:--:--');
const ago = (s) =>
  s == null ? 'never' : s < 2 ? 'just now' : s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;

// ── Tabs ────────────────────────────────────────────────────────────────────
for (const tab of document.querySelectorAll('.tab')) {
  tab.addEventListener('click', () => {
    for (const t of document.querySelectorAll('.tab')) t.classList.toggle('is-on', t === tab);
    for (const p of document.querySelectorAll('.panel')) {
      p.classList.toggle('is-on', p.id === `panel-${tab.dataset.panel}`);
    }
    if (tab.dataset.panel === 'commission') loadDevices();
    if (tab.dataset.panel === 'gateway') loadGateway();
    if (tab.dataset.panel === 'hub') loadHub();
    if (tab.dataset.panel === 'tuning') openTuning(); else closeTuning();
  });
}

// ── One readable line per event ─────────────────────────────────────────────
function describe(e) {
  switch (e.kind) {
    case 'level': return `level ${e.level}`;
    case 'colour': return `${e.kelvin} K (${e.mired} mired)`;
    case 'inputEvent': return `${e.instanceType} ${e.event ?? e.value ?? ''}`.trim();
    case 'control': {
      if (e.action === 'brightness_step') return `→ ${e.entity} step ${e.step > 0 ? '+' : ''}${e.step}`;
      if (e.action === 'brightness') return `→ ${e.entity} brightness ${e.brightness}${e.floored ? ' (floor)' : e.ceiling ? ' (ceiling)' : ''}`;
      if (e.action === 'color_temp_kelvin') return `→ ${e.entity} ${e.kelvin} K`;
      if (e.action === 'brightness_suppressed' || e.action === 'colour_suppressed') return `→ ${e.entity} no change — ${e.reason}`;
      return `→ ${e.entity} ${e.action}`;
    }
    case 'alert': return `${e.alert}${e.entity ? ` ${e.entity}` : ''}${fields(e)}${e.note ? ` — ${e.note}` : ''}`;
    case 'connection': return `connection ${e.status}`;
    case 'gateway': return `${e.name} ${e.version}`;
    case 'startup': return `started v${e.version} on ${e.host}`;
    case 'command':
      if (e.scope === 'special') return `special ${e.command}`;
      if (e.scope === 'gear') return e.command.replace(/_/g, ' ');
      return `cmd inst=${e.instance} op=${e.opcode}`;
    case 'response': {
      const who = e.to?.target ? `${e.to.target.replace('short', 'A')} ` : '';
      if (e.status) {
        const set = Object.entries(e.status).filter(([, on]) => on).map(([n]) => n.replace(/_/g, ' '));
        return `reply ${who}status: ${set.length ? set.join(', ') : 'ok, lamp off'}`;
      }
      if (e.to?.query === 'query_actual_level') return `reply ${who}level ${e.level ?? 'unknown (MASK)'}`;
      return `reply ${e.value}`;
    }
    case 'raw': return `raw ${e.bytes}`;
    case 'unknown': return `unknown ${e.bits}b ${e.bytes}`;
    case 'ui': return `web ui ${e.status} on :${e.port}`;
    case 'devices': return `device map ${e.action} (${e.devices} devices)`;
    case 'log': return `capture ${e.action} ${e.file ?? ''}`;
    // Settings changes put nothing on the bus; the reads query it but change nothing.
    case 'gateway_write': {
      const what = e.effect === 'config' ? 'gateway setting'
        : /_read$/.test(e.action ?? '') ? 'bus read' : 'bus write';
      return `${what}: ${e.action}${fields({ ...e, action: undefined, effect: undefined })}`;
    }
    case 'ha_reload': return `HA ${e.domain} reload ${e.ok ? 'ok' : 'FAILED'}${e.method ? ` (${e.method})` : ''}`;
    case 'tuning': return e.changed
      ? `tuning ${e.action}: ${Object.entries(e.changed).map(([k, v]) => `${k} ${JSON.stringify(v.from)} → ${JSON.stringify(v.to)}`).join(', ')}`
      : `tuning ${e.action}`;
    case 'gateway_snapshot': return `gateway setup copy (${e.reason}): ${e.changed ? `${e.changes ?? 'first copy'}${e.changes ? ' change(s)' : ''}` : 'no changes'}${e.first?.length ? ` — ${e.first.join('; ')}` : ''}`;
    case 'gateway_automation': return `gateway ${e.automation} “${e.name}” due — ${e.summary ?? ''}${e.targets?.length ? ` → ${e.targets.join(', ')}` : ''} (not sent by this app)`;
    default: return e.kind;
  }
}

// An alert's whole value is usually the numbers it carries: divergence without
// ha_brightness and bus_level is eleven identical lines that say nothing.
const SKIP_FIELDS = new Set(['kind', 'ts', 'seq', 'bits', 'bytes', 'alert', 'target', 'note', 'entity']);
function fields(e) {
  const parts = [];
  for (const [k, v] of Object.entries(e)) {
    if (SKIP_FIELDS.has(k) || v === null || v === undefined || v === '') continue;
    parts.push(`${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`);
  }
  return parts.length ? ` ${parts.join(' ')}` : '';
}

const label = (e) => {
  if (!e.target) return '';
  if (e.target === 'broadcast') return 'bcast';
  const m = /^short(\d+)$/.exec(e.target);
  return m ? `A${m[1]}` : e.target;
};

// ── Live stream ─────────────────────────────────────────────────────────────
const stream = $('#stream');
const MAX_ROWS = 400;
let paused = false;
let filterKinds = '';
let cursor = 0;
let sse = null;
let pollTimer = null;
let sawStreamData = false;

function addRow(e) {
  if (paused) return;
  const row = el('div', `row k-${e.kind}`);
  row.append(el('span', 't', clock(e.ts)), el('span', 'w', label(e)), el('span', 'd', describe(e)));
  const atBottom = stream.scrollTop + stream.clientHeight >= stream.scrollHeight - 40;
  stream.append(row);
  while (stream.childElementCount > MAX_ROWS) stream.firstElementChild.remove();
  if (atBottom) stream.scrollTop = stream.scrollHeight;
  $('#stream-hint').textContent = '';
}

function noteGap(dropped) {
  if (!dropped) return;
  stream.append(el('div', 'row gap', `… ${dropped} events not shown`));
}

function handleEvent(e) {
  cursor = Math.max(cursor, e.seq ?? 0);
  addRow(e);
  if (e.kind === 'inputEvent') markLive(e);
}

// SSE is the good path. If the stream never delivers -- a proxy that buffers, an
// ingress without ingress_stream -- fall back to polling the same ring rather
// than showing a dead page.
function connectStream() {
  if (sse) sse.close();
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  sawStreamData = false;

  const qs = new URLSearchParams({ since: String(cursor) });
  if (filterKinds) qs.set('kinds', filterKinds);
  sse = new EventSource(`api/events?${qs}`);

  sse.addEventListener('backlog', (msg) => {
    sawStreamData = true;
    const data = JSON.parse(msg.data);
    noteGap(data.dropped);
    for (const e of data.events) handleEvent(e);
  });
  sse.onmessage = (msg) => { sawStreamData = true; handleEvent(JSON.parse(msg.data)); };
  sse.onerror = () => { if (!sawStreamData) startPolling(); };

  setTimeout(() => { if (!sawStreamData) startPolling(); }, 5000);
}

function startPolling() {
  if (pollTimer) return;
  if (sse) { sse.close(); sse = null; }
  $('#stream-hint').textContent = 'Live stream unavailable — polling instead.';
  const tick = async () => {
    const qs = new URLSearchParams({ since: String(cursor) });
    if (filterKinds) qs.set('kinds', filterKinds);
    try {
      const data = await (await fetch(`api/recent?${qs}`)).json();
      noteGap(data.dropped);
      for (const e of data.events) handleEvent(e);
    } catch { /* next tick */ }
  };
  pollTimer = setInterval(tick, 1000);
  tick();
}

for (const chip of document.querySelectorAll('#filters .chip')) {
  chip.addEventListener('click', () => {
    for (const c of document.querySelectorAll('#filters .chip')) c.classList.toggle('is-on', c === chip);
    filterKinds = chip.dataset.kinds;
    stream.replaceChildren();
    cursor = 0;
    connectStream();
  });
}

$('#pause').addEventListener('click', () => {
  paused = !paused;
  $('#pause').textContent = paused ? 'Resume' : 'Pause';
  $('#pause').classList.toggle('btn-primary', paused);
});

// ── Status strip and health ─────────────────────────────────────────────────
function setPill(id, state, detail) {
  const pill = $(id);
  pill.classList.remove('ok', 'bad', 'warn');
  if (state) pill.classList.add(state);
  pill.lastElementChild.textContent = detail;
}

const uptime = (s) =>
  s == null ? '—' : s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : `${Math.floor(s / 86400)}d`;

async function loadHealth() {
  let h;
  try {
    h = await (await fetch('api/health')).json();
  } catch {
    setPill('#pill-bridge', 'bad', 'unreachable');
    return;
  }

  const gw = h.gateway ?? {};
  const connected = gw.connected === true;
  setPill('#pill-bus', connected ? (gw.reachable === false ? 'warn' : 'ok') : 'bad',
    connected ? (h.bus.last_frame_age_s == null ? 'quiet' : ago(h.bus.last_frame_age_s)) : 'down');
  setPill('#pill-ha', h.home_assistant == null ? '' : h.home_assistant.reachable ? 'ok' : 'bad',
    h.home_assistant == null ? 'not used' : h.home_assistant.reachable ? 'ok' : 'unreachable');
  setPill('#pill-bridge', h.control_enabled ? 'ok' : 'warn',
    h.control_enabled ? `${h.counts.haCalls} calls` : 'watching only');

  $('#version').textContent = `v${h.version}`;
  $('#uptime').textContent = uptime(h.uptime_s);

  const lag = h.process.loop_lag_ms ?? {};
  const cards = [
    ['Uptime', uptime(h.uptime_s)],
    ['Frames/min', h.bus.frames_per_minute],
    ['Frames total', h.bus.frames.toLocaleString()],
    ['Last frame', ago(h.bus.last_frame_age_s)],
    ['Gestures', h.counts.gestures],
    ['HA calls', h.counts.haCalls],
    ['Reconnects', h.counts.disconnects, h.counts.disconnects > 5 ? 'bad' : ''],
    ['Alerts', h.counts.alerts, h.counts.alerts ? 'bad' : 'ok'],
    ['Memory', h.process.rss_mb == null ? '—' : `${h.process.rss_mb} MB`],
    ['Loop lag p99', lag.p99 == null ? '—' : `${lag.p99} ms`, lag.p99 > 100 ? 'bad' : 'ok'],
    ['Captures', h.logs?.bytes == null ? '—' : `${(h.logs.bytes / 1048576).toFixed(1)} MB`],
    ['Capture files', h.logs?.files ?? '—'],
    ['Gateway', gw.version ?? '—'],
    ['Timezone', h.tz ?? '—'],
  ];
  const grid = $('#health-cards');
  grid.replaceChildren();
  for (const [l, v, cls] of cards) {
    const card = el('div', `card ${cls ?? ''}`.trim());
    card.append(el('div', 'v', String(v)), el('div', 'l', l));
    grid.append(card);
  }
  $('#health-raw').textContent = JSON.stringify(h, null, 2);
}

// ── Commissioning ───────────────────────────────────────────────────────────
let lights = [];
let saved = {};      // the map as the server has it
let draft = {};      // what the person has typed
let seen = { devices: [], gear: [] };
const rows = new Map();
let sortPending = null;

const dirtyKeys = () =>
  [...new Set([...Object.keys(draft), ...Object.keys(saved)])].filter(
    (k) => JSON.stringify(draft[k] ?? null) !== JSON.stringify(saved[k] ?? null),
  );

function refreshDirty() {
  const n = dirtyKeys().length;
  $('#savebar').hidden = n === 0;
  $('#dirty-count').textContent = n === 1 ? '1 unsaved change' : `${n} unsaved changes`;
}

function entityOptions(selected) {
  const sel = el('select');
  sel.append(new Option('— choose a light —', ''));
  const known = new Set();
  for (const l of lights) {
    known.add(l.entity_id);
    sel.append(new Option(`${l.name}${l.supports_color_temp ? '' : '  (no colour temp)'}`, l.entity_id));
  }
  // A map written by hand may name something Home Assistant does not have, or
  // HA may simply be unreachable. Either way, never silently drop the value.
  if (selected && !known.has(selected)) sel.append(new Option(`${selected} (not in Home Assistant)`, selected));
  sel.value = selected ?? '';
  return sel;
}

function gearOptions(selected) {
  const sel = el('select');
  sel.append(new Option('— learn it automatically —', ''));
  const known = new Set();
  for (const g of seen.gear.filter((g) => g.addressable)) {
    known.add(g.target);
    sel.append(new Option(`${g.target.replace('short', 'A')} — last level ${g.last_level ?? '?'}`, g.target));
  }
  if (selected && !known.has(selected)) sel.append(new Option(selected.replace('short', 'A'), selected));
  sel.value = selected ?? '';
  return sel;
}

function deviceCard(dev) {
  const key = String(dev.address);
  const entry = draft[key] ?? {};
  const card = el('div', 'dev');
  card.dataset.address = key;
  if (entry.entity) card.classList.add('mapped');

  const head = el('div', 'dev-head');
  head.append(el('span', 'addr', `A${dev.address}`), el('span', 'said', dev.last_event ?? ''), el('span', 'ago', ago(dev.last_seen_age_s)));
  card.append(head);

  const lightField = el('div', 'field');
  const lightSel = entityOptions(entry.entity);
  lightSel.addEventListener('change', () => {
    if (lightSel.value) {
      draft[key] = { ...(draft[key] ?? {}), entity: lightSel.value };
    } else {
      delete draft[key];
    }
    card.classList.toggle('mapped', Boolean(lightSel.value));
    refreshDirty();
  });
  lightField.append(el('label', null, 'Light'), lightSel);
  card.append(lightField);

  const gearField = el('div', 'field');
  const gearSel = gearOptions(entry.gear);
  gearSel.addEventListener('change', () => {
    if (!draft[key]) return;
    if (gearSel.value) draft[key].gear = gearSel.value;
    else delete draft[key].gear;
    refreshDirty();
  });
  gearField.append(el('label', null, 'Driver'), gearSel);
  card.append(gearField);

  return card;
}

function renderDevices() {
  const host = $('#devices');
  host.replaceChildren();
  rows.clear();
  $('#commission-empty').hidden = seen.devices.length > 0;

  for (const dev of [...seen.devices].sort((a, b) => a.last_seen_age_s - b.last_seen_age_s)) {
    const card = deviceCard(dev);
    rows.set(String(dev.address), card);
    host.append(card);
  }

  const gearHost = $('#gear-list');
  gearHost.replaceChildren();
  $('#gear-count').textContent = seen.gear.length ? `(${seen.gear.length})` : '';
  for (const g of seen.gear) {
    const row = el('div', 'gear');
    row.append(
      el('b', null, g.target.replace('short', 'A')),
      el('span', null, g.last_level != null ? `level ${g.last_level}` : ''),
      el('span', 'muted', g.addressable ? `${g.frames} frames · ${ago(g.last_seen_age_s)}` : 'names a group, not one driver'),
    );
    gearHost.append(row);
  }
  refreshDirty();
}

// The point of the page: the controller you just turned announces itself.
function markLive(e) {
  if (typeof e.address !== 'number') return;
  const key = String(e.address);
  const card = rows.get(key);
  if (!card) { loadDevices(); return; } // an address we had not seen before

  card.classList.add('live');
  const said = card.querySelector('.said');
  if (said) said.textContent = describe(e).replace(/^\w+ /, '');
  const agoEl = card.querySelector('.ago');
  if (agoEl) agoEl.textContent = 'just now';
  clearTimeout(card._live);
  card._live = setTimeout(() => card.classList.remove('live'), 1200);

  // Float it to the top, throttled so a fast gesture does not thrash the list.
  if (!sortPending) {
    sortPending = setTimeout(() => {
      sortPending = null;
      const host = $('#devices');
      if (host.firstElementChild !== card) host.prepend(card);
    }, 400);
  }
}

async function loadDevices() {
  try {
    const [dev, ents] = await Promise.all([
      fetch('api/devices').then((r) => r.json()),
      fetch('api/entities').then((r) => r.json()).catch(() => ({ lights: [] })),
    ]);
    seen = dev.seen ?? { devices: [], gear: [] };
    saved = dev.map ?? {};
    // Keep whatever the person has typed but not yet saved.
    draft = { ...JSON.parse(JSON.stringify(saved)), ...draft };
    lights = ents.lights ?? [];
    $('#devices-file').textContent = dev.file ? `Saved to ${dev.file}` : '';

    const host = $('#panel-commission');
    host.querySelector('.banner')?.remove();
    if (ents.reachable === false) {
      host.querySelector('.lede').after(
        Object.assign(el('div', 'banner bad'), { textContent: 'Home Assistant is unreachable, so the light list is empty. Anything already mapped is still shown.' }),
      );
    }
    if (dev.problems?.length) {
      host.querySelector('.lede').after(
        Object.assign(el('div', 'banner bad'), { textContent: dev.problems.join(' · ') }),
      );
    }
    renderDevices();
  } catch {
    $('#commission-empty').textContent = 'Could not load the device map.';
  }
}

$('#save').addEventListener('click', async () => {
  const btn = $('#save');
  btn.disabled = true;
  try {
    const res = await fetch('api/devices', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-dali-ui': '1' },
      body: JSON.stringify(draft),
    });
    const body = await res.json();
    const host = $('#panel-commission');
    host.querySelector('.banner')?.remove();
    const banner = el('div', `banner ${res.ok ? 'ok' : 'bad'}`);
    banner.textContent = res.ok
      ? `Saved${body.problems?.length ? ` — ${body.problems.join(' · ')}` : '. The bridge picked it up without a restart.'}`
      : `Not saved: ${body.problems?.join(' · ') ?? body.error}`;
    host.querySelector('.lede').after(banner);
    if (res.ok) { saved = body.map ?? draft; draft = JSON.parse(JSON.stringify(saved)); refreshDirty(); }
  } finally {
    btn.disabled = false;
  }
});

$('#revert').addEventListener('click', () => {
  draft = JSON.parse(JSON.stringify(saved));
  renderDevices();
});

// ── Devices: the gateway's list, scans, names and groups ────────────────────
// Every write here goes through the bridge to the gateway, which puts frames on
// the bus. Nothing happens without a button press, and group changes -- which
// are stored in the device itself -- ask once more.
let gwWrites = false;
let scanPoll = null;
let pendingScan = null;

const send = (method, url, body) => fetch(url, {
  method,
  headers: { 'content-type': 'application/json', 'x-dali-ui': '1' },
  body: JSON.stringify(body ?? {}),
});

function gwBanner(text, cls = 'bad', extra = null) {
  const b = el('div', `banner ${cls}`, text);
  if (extra) b.append(' ', extra);
  $('#gw-banners').append(b);
  return b;
}

function statusBadges(dev) {
  const wrap = el('span', 'badges');
  const st = dev.status ?? {};
  if (dev.available === false) wrap.append(el('span', 'badge bad', 'not responding'));
  if (st.controlGearFailure) wrap.append(el('span', 'badge bad', 'driver failure'));
  if (st.lampFailure) wrap.append(el('span', 'badge bad', 'lamp failure'));
  if (st.isUnaddressed) wrap.append(el('span', 'badge bad', 'unaddressed'));
  if (st.lampOn === true) wrap.append(el('span', 'badge ok', 'on'));
  const reading = gwReadings.get(dev.id);
  if (reading?.summary?.failures?.length) wrap.append(el('span', 'badge bad', 'driver reports a problem'));
  return wrap;
}

// Which saved knob entries name this device as their write target or bus
// cross-check. Computed by the server from the current map, never guessed here.
function drivenBy(dev) {
  return (dev.mappings ?? []).map((m) => `A${m.knob} → ${m.entity}`);
}

function gatewayCard(dev) {
  const card = el('div', 'dev gwdev');
  const head = el('div', 'dev-head');
  head.append(
    el('span', 'addr', dev.address == null ? '—' : `A${dev.address}`),
    el('span', 'type', [dev.type, dev.line != null ? `line ${dev.line}` : null, dev.daliTypes?.length ? `DT${dev.daliTypes.join('/')}` : null].filter(Boolean).join(' · ')),
    statusBadges(dev),
  );
  card.append(head);

  const nameField = el('div', 'field');
  const name = Object.assign(el('input'), { value: dev.name ?? '', maxLength: 64, disabled: !gwWrites });
  nameField.append(el('label', null, 'Name'), name);
  card.append(nameField);

  const groupField = el('div', 'field');
  const groups = el('div', 'groups');
  const chosen = new Set(dev.groups ?? []);
  for (let g = 0; g < 16; g++) {
    const chip = el('button', `chip${chosen.has(g) ? ' is-on' : ''}`, String(g));
    chip.type = 'button';
    chip.disabled = !gwWrites;
    chip.addEventListener('click', () => {
      if (chosen.has(g)) chosen.delete(g); else chosen.add(g);
      chip.classList.toggle('is-on', chosen.has(g));
      refresh();
    });
    groups.append(chip);
  }
  groupField.append(el('label', null, 'Groups'), groups);
  card.append(groupField);

  const knobs = drivenBy(dev);
  if (knobs.length) card.append(el('div', 'driven', `Driven by knob ${knobs.join(', ')}`));
  card.append(deviceExtras(dev));

  const actions = el('div', 'dev-actions');
  const note = el('p', 'hint', '');
  const save = el('button', 'btn btn-primary', 'Save');
  const undo = el('button', 'btn', 'Discard');
  actions.append(note, save, undo);
  actions.hidden = true;
  card.append(actions);

  let confirming = false;
  const original = { name: dev.name ?? '', groups: [...(dev.groups ?? [])].sort((a, b) => a - b).join(',') };
  const changes = () => {
    const out = {};
    if (name.value.trim() !== original.name) out.name = name.value.trim();
    const now = [...chosen].sort((a, b) => a - b);
    if (now.join(',') !== original.groups) out.groups = now;
    return out;
  };
  function refresh() {
    const c = changes();
    actions.hidden = Object.keys(c).length === 0;
    confirming = false;
    save.textContent = 'Save';
    note.textContent = c.groups ? 'Group membership is written to the device on the bus.' : 'The name is stored on the gateway.';
  }
  name.addEventListener('input', refresh);
  undo.addEventListener('click', () => { loadGateway(); });
  save.addEventListener('click', async () => {
    const c = changes();
    if (c.groups && !confirming) {
      confirming = true;
      save.textContent = 'Write groups to the device';
      note.textContent = 'Sure? Lights answer group commands by these. Press again to write.';
      return;
    }
    save.disabled = true;
    try {
      const res = await send('PUT', `api/gateway/device/${dev.id}`, c);
      const body = await res.json().catch(() => ({}));
      if (res.ok) {
        loadGateway({ message: `Saved ${c.name ? `“${c.name}”` : `A${dev.address}`}.${c.name ? ' Reload the Lunatone integration to see the new name in Home Assistant.' : ''}` });
      } else {
        note.textContent = `Not saved: ${(body.problems ?? [body.error]).join(' · ')}`;
      }
    } finally {
      save.disabled = false;
    }
  });

  // Removing a record is deliberately separate from Save/Discard and asks for
  // a second press. It never edits devices.json or the driver's configuration.
  const removal = el('div', 'remove-record');
  const remove = el('button', 'btn btn-danger', 'Remove record…');
  remove.type = 'button';
  remove.disabled = !gwWrites;
  const confirm = el('div', 'confirm danger-zone');
  confirm.hidden = true;
  const displayedName = dev.name || `device ${dev.id}`;
  const where = dev.address == null ? `device ${dev.id}` : `${displayedName} (A${dev.address})`;
  confirm.append(el('p', null, `Remove ${where} from the gateway's list?`));
  const warnings = el('ul', 'hint');
  for (const text of [
    'Only the stored record is removed. The driver keeps its DALI address and configuration.',
    'If the driver is still addressed, a later bus re-read can discover it again.',
    'Home Assistant is asked to reload the Lunatone integration. devices.json is not changed.',
  ]) warnings.append(el('li', null, text));
  confirm.append(warnings);
  if (dev.mappings?.length) {
    confirm.append(el('div', 'banner bad',
      `Saved knob map references: ${dev.mappings.map((m) => `A${m.knob} → ${m.entity}`).join(', ')}. Review them on Commission after removal.`));
  }
  const removeNote = el('p', 'hint', '');
  const removeYes = el('button', 'btn btn-danger', 'Yes, remove this record');
  const removeNo = el('button', 'btn', 'Cancel');
  removeYes.type = 'button';
  removeNo.type = 'button';
  const removeActions = el('div', 'dev-actions');
  removeActions.append(removeYes, removeNo, removeNote);
  confirm.append(removeActions);
  removal.append(remove, confirm);
  card.append(removal);

  remove.addEventListener('click', () => {
    confirm.hidden = false;
    remove.disabled = true;
    removeYes.disabled = false;
    removeNo.disabled = false;
    removeNote.textContent = '';
  });
  removeNo.addEventListener('click', () => {
    confirm.hidden = true;
    remove.disabled = !gwWrites;
  });
  removeYes.addEventListener('click', async () => {
    removeYes.disabled = true;
    removeNo.disabled = true;
    removeNote.textContent = 'Removing the record and reloading Home Assistant…';
    try {
      const res = await send('DELETE', `api/gateway/device/${dev.id}`, { address: dev.address ?? null, name: dev.name ?? '' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        removeNote.textContent = `Not removed: ${(body.problems ?? [body.error ?? `HTTP ${res.status}`]).join(' · ')}`;
        removeYes.disabled = false;
        removeNo.disabled = false;
        return;
      }
      const after = body.after ?? {};
      const reload = after.ha_reload;
      let message = `Removed “${displayedName}” from the gateway's list. The driver configuration was not changed.`;
      let tone = 'ok';
      if (reload?.ok) message += ' Home Assistant reloaded the Lunatone integration.';
      else {
        message += ' Home Assistant could not be reloaded — do it by hand: Settings › Devices & services › Lunatone › Reload.';
        tone = 'bad';
      }
      if (after.missing_entities?.length) {
        message += ` Saved map entries now missing in Home Assistant: ${after.missing_entities.join(', ')}. Open Commission to repair them.`;
        tone = 'bad';
      }
      if (after.error) { message += ` After-reload check failed: ${after.error}`; tone = 'bad'; }
      message += ' If the driver is still addressed, it can reappear after a bus re-read.';
      await loadGateway({ message, tone });
    } finally {
      removeYes.disabled = false;
      removeNo.disabled = false;
    }
  });

  return card;
}

async function loadGateway({ message = null, tone = 'ok' } = {}) {
  $('#gw-banners').replaceChildren();
  let data;
  try {
    const res = await fetch('api/gateway/devices');
    data = await res.json();
    if (!res.ok) throw new Error(data.error);
  } catch (err) {
    $('#gw-list-status').textContent = 'Could not read the list.';
    gwBanner(`Could not load the gateway's devices: ${err.message ?? err}`);
    return;
  }
  gwWrites = data.writes_enabled === true;
  if (message) gwBanner(message, tone);
  if (!gwWrites) gwBanner('Device management is switched off in the app configuration, so this page is read-only.', 'bad');
  if (data.error) gwBanner(data.error);

  for (const b of document.querySelectorAll('#scan-actions button')) b.disabled = !gwWrites;

  const host = $('#gw-devices');
  host.replaceChildren();
  const devices = [...(data.devices ?? [])].sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || (a.address ?? 99) - (b.address ?? 99));
  $('#gw-list-status').textContent = `${devices.length} device${devices.length === 1 ? '' : 's'} · stored list read at ${clock(new Date().toISOString())} · no bus traffic`;
  $('#gw-empty').hidden = devices.length > 0;
  $('#gw-empty').textContent = data.reachable === false ? 'The gateway is not answering.' : 'The gateway knows no devices yet. Run a scan.';
  await loadReadings();
  for (const dev of devices) host.append(gatewayCard(dev));
  loadSensors();

  pollScan();
}

$('#gw-reload').addEventListener('click', async () => {
  const btn = $('#gw-reload');
  btn.disabled = true;
  try {
    await loadGateway({ message: 'List reloaded from the gateway. No DALI traffic was sent.' });
  } finally {
    btn.disabled = false;
  }
});

function showScan(st) {
  const running = st.active === true || st.finishing === true;
  $('#scan-actions').hidden = running || pendingScan !== null;
  $('#scan-confirm').hidden = pendingScan === null || running;
  $('#scan-progress').hidden = !running;
  if (running) {
    const gw = st.gateway ?? {};
    const pct = typeof gw.progress === 'number' ? Math.max(0, Math.min(100, gw.progress)) : 0;
    $('#scan-meter').style.width = `${pct}%`;
    $('#scan-label').textContent = st.finishing
      ? 'Scan finished — reloading Home Assistant and checking the mapped lights…'
      : `${st.mode === 'extend' ? 'Adding new devices' : 'Refreshing the device list'} — ${gw.status ?? 'starting'}`;
    $('#scan-cancel').hidden = st.finishing === true;
    if (st.finishing) $('#scan-meter').style.width = '100%';
    $('#scan-detail').textContent = `${gw.found ?? 0} found${gw.foundSensors ? `, ${gw.foundSensors} sensors` : ''}. Knobs may not respond until this finishes.`;
  }
}

const SCAN_FIELD_TEXT = {
  name: 'Name', line: 'Line', address: 'DALI address', type: 'Type', available: 'Responding',
  groups: 'Groups', daliTypes: 'DALI types',
  'status.controlGearFailure': 'Driver failure', 'status.lampFailure': 'Lamp failure',
  'status.isUnaddressed': 'Unaddressed', 'status.powerCycleSeen': 'Power cycle seen',
};

function scanValue(value) {
  if (value === null || value === undefined || value === '') return '—';
  if (Array.isArray(value)) return value.length ? value.join(', ') : 'none';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  return String(value);
}

function scanDeviceLabel(d) {
  return `${d.name || `device ${d.id}`} · id ${d.id}${d.address == null ? '' : ` · A${d.address}`}${d.line ? ` · line ${d.line}` : ''}`;
}

function renderScanReport(changes) {
  const host = $('#gw-scan-report');
  host.replaceChildren();
  if (!changes) return;
  if (!changes.complete) {
    host.append(el('div', 'banner bad', `The scan finished, but its device-list comparison is unknown: ${changes.error}. This does not mean “no changes”.`));
    return;
  }

  const box = el('section', 'section scan-report');
  const head = el('div', 'section-head');
  head.append(el('h2', null, 'What this scan changed'), el('span', 'hint',
    `${changes.added.length} added · ${changes.removed.length} removed · ${changes.changed.length} changed · ${changes.unchanged} unchanged`));
  box.append(head);
  if (!changes.added.length && !changes.removed.length && !changes.changed.length) {
    box.append(el('p', 'hint', 'No commissioning fields changed. Light levels, lamp on/off and time signatures are intentionally ignored.'));
  }

  const group = (title, devices, cls, detail) => {
    if (!devices.length) return;
    box.append(el('h3', cls, `${title} (${devices.length})`));
    for (const d of devices) {
      const row = el('div', 'dev scan-change');
      row.append(el('b', cls, scanDeviceLabel(d)));
      const text = detail(d);
      if (text) row.append(el('div', 'said', text));
      if (d.mappings?.length) {
        row.append(el('div', 'driven bad-text',
          `Saved knob map: ${d.mappings.map((m) => `A${m.knob} → ${m.entity}`).join(', ')} — review it on Commission.`));
      }
      box.append(row);
    }
  };
  group('Added', changes.added, 'ok-text', (d) => [d.type, d.groups?.length ? `groups ${d.groups.join(', ')}` : null, d.available === false ? 'not responding' : null].filter(Boolean).join(' · '));
  group('Removed', changes.removed, 'bad-text', (d) => [d.type, d.groups?.length ? `groups ${d.groups.join(', ')}` : null].filter(Boolean).join(' · '));
  group('Changed', changes.changed, '', (d) => d.changes.map((c) => `${SCAN_FIELD_TEXT[c.field] ?? c.field}: ${scanValue(c.before)} → ${scanValue(c.after)}`).join(' · '));
  host.append(box);
}

function describeScanResult(last) {
  const parts = [`Scan ${last.outcome === 'done' ? 'finished' : last.outcome}`];
  if (last.found != null) parts.push(`${last.found} devices found`);
  if (last.addressed) parts.push(`${last.addressed} newly addressed`);
  if (last.changes?.complete) {
    const c = last.changes;
    if (c.added.length || c.removed.length || c.changed.length) {
      parts.push(`device list: ${c.added.length} added, ${c.removed.length} removed, ${c.changed.length} changed`);
    }
  }
  const reload = last.after?.ha_reload;
  if (reload) parts.push(reload.ok ? 'Home Assistant reloaded the Lunatone integration' : 'Home Assistant could NOT be reloaded — do it by hand: Settings › Devices & services › Lunatone › Reload');
  const missing = last.after?.missing_entities;
  if (missing?.length) parts.push(`mapped lights now missing: ${missing.join(', ')}`);
  return parts.join('. ') + '.';
}

// undefined until the first status arrives: a result that was already there
// when the page opened is history, not news.
let lastSeenResult;
async function pollScan() {
  clearTimeout(scanPoll);
  scanPoll = null;
  let st;
  try {
    st = await (await fetch('api/gateway/scan')).json();
  } catch {
    return;
  }
  showScan(st);
  const finishedAt = st.last?.finished_at ?? '';
  if (lastSeenResult === undefined) {
    lastSeenResult = finishedAt;
    renderScanReport(st.last?.changes);
  } else if (finishedAt !== lastSeenResult) {
    lastSeenResult = finishedAt;
    const ok = st.last.outcome === 'done' && st.last.after?.ha_reload?.ok !== false && !st.last.after?.missing_entities?.length;
    const go = el('button', 'btn', 'Map a knob');
    go.addEventListener('click', () => document.querySelector('.tab[data-panel="commission"]').click());
    await loadGateway();
    renderScanReport(st.last.changes);
    gwBanner(describeScanResult(st.last), ok ? 'ok' : 'bad', go);
    return;
  }
  // Keep watching while a scan runs, and through the HA reload after it.
  if (st.active || st.finishing || st.settling) scanPoll = setTimeout(pollScan, 1500);
}

function askScan(mode) {
  pendingScan = mode;
  const extend = mode === 'extend';
  $('#scan-confirm-title').textContent = extend ? 'Scan the bus and address new devices?' : 'Re-read every addressed device from the bus?';
  const points = $('#scan-confirm-points');
  points.replaceChildren();
  for (const text of [
    'This puts a lot of traffic on the DALI bus. Knobs may not respond until it finishes, typically a minute or two.',
    extend ? 'New, unaddressed devices receive addresses. Devices that already have an address keep it.'
      : 'Only devices that already have addresses are queried. No new devices are addressed.',
    'Home Assistant\'s Lunatone integration is reloaded afterwards.',
  ]) points.append(el('li', null, text));
  $('#scan-go').textContent = extend ? 'Yes, address new devices' : 'Yes, re-read now';
  showScan({ active: false });
}

for (const btn of document.querySelectorAll('#scan-actions button')) {
  btn.addEventListener('click', () => askScan(btn.dataset.scan));
}
$('#scan-no').addEventListener('click', () => { pendingScan = null; showScan({ active: false }); });
$('#scan-go').addEventListener('click', () => startScan(pendingScan));

async function startScan(mode) {
  pendingScan = null;
  $('#gw-banners').replaceChildren();
  $('#gw-scan-report').replaceChildren();
  const res = await send('POST', 'api/gateway/scan', { mode });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    showScan({ active: false });
    gwBanner(`Scan not started: ${body.error ?? res.status}`);
    return;
  }
  pollScan();
}

$('#scan-cancel').addEventListener('click', async () => {
  const res = await send('POST', 'api/gateway/scan/cancel');
  if (!res.ok) gwBanner(`Could not stop the scan: ${(await res.json().catch(() => ({}))).error ?? res.status}`);
  pollScan();
});

// ── Go ──────────────────────────────────────────────────────────────────────
connectStream();
loadHealth();
loadDevices();
setInterval(loadHealth, 5000);
