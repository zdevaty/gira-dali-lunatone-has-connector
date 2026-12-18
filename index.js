import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createDecoder } from './lib/decoder.js';
import { createAnomalyDetector } from './lib/anomaly.js';
import { createHaClient } from './lib/ha-client.js';
import { createHaSensors } from './lib/ha-sensors.js';
import { createGatewayAdmin } from './lib/gateway-admin.js';
import { createGatewayHttp } from './lib/gateway-http.js';
import { createGatewayControl, preflightGateway } from './lib/gateway-control.js';
import { createGatewayReader } from './lib/gateway-read.js';
import { createGatewayConfig } from './lib/gateway-config.js';
import { createGatewaySnapshots } from './lib/gateway-snapshot.js';
import { createGatewayWatch } from './lib/gateway-watch.js';
import { createGatewayTelemetry } from './lib/gateway-telemetry.js';
import { createTuningStore } from './lib/tuning.js';
import { createController } from './lib/control.js';
import { createGearDiscovery } from './lib/discover.js';
import { monotonicNow, createClockWatch } from './lib/clock.js';
import { createLogStore } from './lib/logstore.js';
import { startWatchdog } from './lib/watchdog.js';
import { acquireLock } from './lib/lock.js';
import { applyAddonOptions, applySupervisorEnvironment } from './lib/options.js';
import { createGatewayLiveness } from './lib/liveness.js';
import { createDeviceStore } from './lib/devices.js';
import { createRing } from './lib/ring.js';
import { createHealth } from './lib/health.js';
import { createCensus } from './lib/census.js';
import { createUiServer } from './lib/ui/server.js';

// Short on purpose: the gateway is on the LAN, a failed attempt costs nothing,
// and every second of backoff after it comes back is a second of dead knobs.
const MAX_BACKOFF_MS = 10_000;
// How long a link must hold before its backoff is forgiven. A gateway that
// accepts a connection and immediately drops it would otherwise reset the
// backoff on every attempt and be retried once a second, forever.
const STABLE_MS = 30_000;
const SHUTDOWN_BUDGET_MS = 3000;
// How long to wait for a close handshake before giving up on it. Closing a
// WebSocket politely asks the peer to close back -- and the socket we are trying
// to kill is one that has stopped answering, so it never will.
const CLOSE_GRACE_MS = 2000;
const { version: VERSION } = createRequire(import.meta.url)('./package.json');

function fatal(...lines) {
  for (const line of lines) console.error(line);
  process.exit(1);
}

// The speed curve is four numbers because the encoder resolves exactly four speeds.
// Validated strictly: a typo here would silently change how every knob in the building
// behaves, and a NaN would send `brightness_step: null` to Home Assistant.
function loadSpeedCurve(raw) {
  if (!raw) return [2, 25, 55, 80];
  const parts = String(raw).split(',').map((p) => Number(p.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n <= 0)) {
    fatal(
      `dali-logger: SPEED_CURVE must be four positive numbers, slowest first — got "${raw}".`,
      'It maps the encoder\'s four rotation speeds onto step sizes, e.g. SPEED_CURVE=2,25,55,80',
    );
  }
  return parts;
}

function loadConfig() {
  const gatewayIp = process.env.GATEWAY_IP;
  const logDir = process.env.LOG_DIR;
  if (!gatewayIp || !logDir) {
    fatal(
      'dali-logger: GATEWAY_IP and LOG_DIR environment variables are required.',
      'Example: GATEWAY_IP=10.0.0.230 LOG_DIR=./logs node index.js',
    );
  }

  const controlEnabled = !['false', '0', 'no'].includes(String(process.env.CONTROL_ENABLED ?? 'true').toLowerCase());
  // Loaded whether or not control is enabled: building the map is exactly what
  // you do while control is OFF, so tying the two together would mean the
  // commissioning page had nothing to show and nowhere to save.
  const deviceMapPath = process.env.DEVICE_MAP || null;
  const haSensorsWanted = ['true', '1', 'yes'].includes(String(process.env.HA_SENSORS ?? '').toLowerCase());
  if (controlEnabled && !process.env.DEVICE_MAP) {
    fatal(
      'dali-logger: DEVICE_MAP is required when CONTROL_ENABLED is true.',
      'Point it at a JSON file mapping control-device short addresses to lights.',
    );
  }
  // Control writes go straight to the gateway now, so HA_TOKEN is only needed
  // for what still talks to HA: the status sensors, the integration reload after
  // a scan, and the panel's light picker. (Under the app, the Supervisor
  // injects the token before this runs.)
  if (haSensorsWanted && !process.env.HA_TOKEN) {
    fatal(
      'dali-logger: HA_TOKEN is required when HA_SENSORS is true.',
      'Create a long-lived access token in Home Assistant, or set HA_SENSORS=false.',
    );
  }

  return {
    gatewayIp,
    logDir,
    cctBurstMinSamples: Number(process.env.CCT_BURST_MIN_SAMPLES) || 8,
    cctSpanThreshold: Number(process.env.CCT_SPAN_THRESHOLD) || 40,
    controlEnabled,
    deviceMapPath,
    haUrl: process.env.HA_URL || 'http://localhost:8123',
    haToken: process.env.HA_TOKEN,
    // Fatal here, before anything starts: a mistyped curve in the environment
    // is a configuration error. The value itself is read by lib/tuning.js.
    speedCurve: loadSpeedCurve(process.env.SPEED_CURVE),
    // Opt-in: it creates entities in someone's Home Assistant.
    haSensors: haSensorsWanted,
    haSensorsMs: Number(process.env.HA_SENSORS_MS ?? 60_000),
    // Scans and device names/groups from the panel. On by default since the
    // exception was agreed; off makes the gateway page read-only.
    deviceManagement: !['false', '0', 'no'].includes(String(process.env.DEVICE_MANAGEMENT ?? 'true').toLowerCase()),
    lunatoneDomain: process.env.LUNATONE_DOMAIN || 'lunatone',
    // How long a reloaded integration gets before the mapped lights are checked.
    scanReloadSettleMs: Number(process.env.SCAN_RELOAD_SETTLE_MS ?? 8000),
    // Off unless set: a scheduled read queries every driver over the bus, and
    // that is the one thing the bridge does on the bus without a button.
    diagnosticsIntervalHours: Math.max(0, Number(process.env.DIAGNOSTICS_INTERVAL_HOURS ?? 0) || 0),
    gatewaySnapshots: !['false', '0', 'no'].includes(String(process.env.GATEWAY_SNAPSHOTS ?? 'true').toLowerCase()),
    snapshotDir: process.env.SNAPSHOT_DIR || null,
    tuningFile: process.env.TUNING_FILE || null,
    snapshotStartMs: Number(process.env.SNAPSHOT_START_MS ?? 120_000),
    gatewayWatch: !['false', '0', 'no'].includes(String(process.env.GATEWAY_WATCH ?? 'true').toLowerCase()),
    gatewayWatchStartMs: Number(process.env.GATEWAY_WATCH_START_MS ?? 20_000),
    discoverGear: ['true', '1', 'yes'].includes(String(process.env.DISCOVER_GEAR ?? '').toLowerCase()),
    logFrames: loadChoice('LOG_FRAMES', ['all', 'decoded', 'events', 'alerts'], 'all'),
    consoleLevel: loadChoice('CONSOLE', ['pretty', 'quiet', 'off'], 'pretty'),
    logRetentionDays: Number(process.env.LOG_RETENTION_DAYS ?? 30),
    logMaxMb: Number(process.env.LOG_MAX_MB ?? 512),
    logMinFreeMb: Number(process.env.LOG_MIN_FREE_MB ?? 256),
    gatewayProbePath: process.env.GATEWAY_PROBE_PATH || '/info',
    gatewayProbeMs: Number(process.env.GATEWAY_PROBE_MS ?? 30_000),
    // The gateway polls its drivers, so a live bus is rarely silent for long; a
    // genuinely quiet one still doubles this, up to an hour (lib/liveness.js).
    gatewayIdleMs: Number(process.env.GATEWAY_IDLE_MS ?? 30_000),
    uiEnabled: !['false', '0', 'no'].includes(String(process.env.UI ?? 'true').toLowerCase()),
    uiPort: Number(process.env.UI_PORT ?? 8099),
    uiBind: process.env.UI_BIND || null,
  };
}

// Outside Home Assistant nothing authenticates the web UI, and it can scan the
// bus, blink lights and change the gateway. So it listens on loopback only;
// reach it through an SSH tunnel rather than a LAN address.
function checkUiBind(config, supervised) {
  if (supervised || !config.uiEnabled || !config.uiBind) return;
  if (['127.0.0.1', '::1', 'localhost'].includes(config.uiBind)) return;
  fatal(
    `dali-logger: UI_BIND=${config.uiBind} would expose the web UI, which has no login, to the network.`,
    'Outside Home Assistant it only binds to loopback. Use an SSH tunnel: ssh -L 8099:127.0.0.1:8099 <host>',
  );
}

function loadChoice(name, allowed, fallback) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const value = String(raw).toLowerCase();
  if (!allowed.includes(value)) {
    fatal(`dali-logger: ${name} must be one of ${allowed.join(', ')} -- got "${raw}".`);
  }
  return value;
}

// How much of the bus reaches the capture file. `all` while debugging; the
// lower settings exist because this now runs on the SD card Home Assistant
// boots from, and `raw` alone is a third of every capture so far.
const FRAME_KINDS = new Set([
  'level', 'colour', 'raw', 'command', 'response', 'orphan_response', 'unknown', 'inputEvent',
]);

function wantLogged(level, kind) {
  switch (level) {
    // A write to the bus is always worth the line, whatever else is dropped.
    case 'alerts': return kind === 'alert' || kind === 'connection' || kind === 'gateway_write';
    case 'events': return !FRAME_KINDS.has(kind) || kind === 'inputEvent';
    case 'decoded': return kind !== 'raw';
    default: return true;
  }
}

// stdout goes to the app log, which is on the same card. `quiet` mirrors
// LOG_FRAMES=events: everything the bridge did or noticed, including someone
// turning a knob, but not the per-frame bus traffic underneath it.
//
// It used to be a hand-written allow-list that omitted `startup`, `gateway` and
// `inputEvent`, so an observe-only run with control disabled printed one
// connection line and then nothing at all -- which looks exactly like a broken
// install, and was reported as one.
function wantPrinted(level, kind) {
  if (level === 'off') return false;
  if (level === 'quiet') return !FRAME_KINDS.has(kind) || kind === 'inputEvent';
  return true;
}

function targetAbbrev(target) {
  if (!target) return '';
  if (target === 'broadcast') return 'bcast';
  const group = target.match(/^group(\d+)$/);
  if (group) return `G${group[1]}`;
  const short = target.match(/^short(\d+)$/);
  if (short) return `A${short[1]}`;
  return target;
}

// Only what is set, so "ok" is short and a failure stands out.
function describeStatus(status) {
  const set = Object.entries(status).filter(([, on]) => on).map(([name]) => name);
  return set.length ? set.join(', ') : 'ok, lamp off';
}

function formatConsoleLine(event) {
  const time = new Date(event.ts).toTimeString().slice(0, 8);
  const label = targetAbbrev(event.target);

  if (event.kind === 'alert') {
    // Preflight failures carry prose meant to be read, not key=value noise.
    if (event.alert === 'ha_preflight_failed') {
      const hint = event.hint ? `\n          hint: ${event.hint}` : '';
      return `${time}  ALERT  HA preflight [${event.step}]: ${event.reason}${hint}`;
    }
    const extra = Object.entries(event)
      .filter(([k]) => !['kind', 'ts', 'bits', 'bytes', 'alert', 'target'].includes(k))
      .map(([k, v]) => `${k}=${v}`)
      .join(' ');
    return `${time}  ALERT  ${[event.alert, label, extra].filter(Boolean).join(' ')}`;
  }

  switch (event.kind) {
    case 'level':
      return `${time}  ${label.padEnd(6)} level ${event.level}`;
    case 'colour':
      return `${time}  ${label.padEnd(6)} colour ${event.mired} mired (${event.kelvin} K)`;
    case 'inputEvent': {
      // A non-default event scheme has no address, so show the scheme instead of an
      // empty label rather than letting it look like a nameless device.
      const who = event.scheme === 'device_instance' ? label : `[${event.scheme}]`;
      return `${time}  ${who.padEnd(6)} ${event.instanceType} ${event.event ?? event.value}`;
    }
    case 'control': {
      const what =
        event.action === 'brightness_step'
          ? `brightness_step ${event.step > 0 ? '+' : ''}${event.step}`
          : event.action === 'color_temp_kelvin'
            ? `${event.kelvin} K`
            : event.action === 'brightness'
              ? `brightness ${event.brightness}${event.floored ? ' (FLOORED)' : event.ceiling ? ' (CEILING)' : ''}`
              : event.action === 'brightness_suppressed' || event.action === 'colour_suppressed'
                ? `no change — ${event.reason}`
                : event.action;
      return `${time}  ${label.padEnd(6)} → ${event.entity} ${what}`;
    }
    case 'raw':
      return `${time}  ${label.padEnd(6)} raw ${event.bytes}`;
    case 'command': {
      if (event.scope === 'special') {
        const operands = event.values
          ? Object.entries(event.values).map(([k, v]) => `${k}=${v}`).join(' ')
          : event.value != null ? `${event.value}` : '';
        return `${time}  ${''.padEnd(6)} special ${event.command}${operands ? ` ${operands}` : ''}`;
      }
      if (event.scope === 'gear') return `${time}  ${label.padEnd(6)} ${event.command}`;
      return `${time}  ${label.padEnd(6)} cmd inst=${event.instance} op=${event.opcode} (${event.category})`;
    }
    case 'response': {
      if (event.to.query) {
        const who = targetAbbrev(event.to.target);
        if (event.status) return `${time}  reply  ${who} status ${describeStatus(event.status)}`;
        if (event.to.query === 'query_actual_level') return `${time}  reply  ${who} level ${event.level ?? 'unknown (MASK)'}`;
      }
      const what = event.to.special ? event.to.special : `inst=${event.to.instance} op=${event.to.opcode}`;
      return `${time}  reply  ${event.value} → ${what}`;
    }
    case 'orphan_response':
      return `${time}  reply  ${event.value} (orphan)`;
    case 'unknown':
      return `${time}  unknown ${event.bits}b ${event.bytes}`;
    case 'connection':
      return `${time}  connection ${event.status}`;
    case 'startup':
      return `${time}  start  v${event.version} on ${event.host} (node ${event.node}, ${event.tz}) gateway=${event.gateway} control=${event.control} logs=${event.log_dir} [${event.log_frames}]`;
    case 'log':
      return `${time}  logs   ${event.action} ${event.file}${event.reason ? ` (${event.reason})` : ''}`;
    case 'ui':
      return `${time}  web    ${event.status} on ${event.bind}:${event.port} (${event.restricted_to})`;
    case 'devices':
      return `${time}  map    ${event.action}: ${event.devices} device${event.devices === 1 ? '' : 's'}${event.problems ? `, ${event.problems} problem(s)` : ''}`;
    case 'gateway_write': {
      const detail = Object.entries(event)
        .filter(([k]) => !['kind', 'ts', 'action'].includes(k))
        .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
        .join(' ');
      return `${time}  WRITE  ${event.action} ${detail}`;
    }
    case 'gateway':
      return `${time}  gw     ${event.name} ${event.version} (${event.lines} line${event.lines === 1 ? '' : 's'}, tier ${event.tier})`;
    case 'tuning': {
      const detail = event.changed
        ? Object.entries(event.changed).map(([k, v]) => `${k} ${JSON.stringify(v.from)} → ${JSON.stringify(v.to)}`).join(', ')
        : `${Object.keys(event.settings ?? {}).length} setting(s) from ${event.file}`;
      return `${time}  tune   ${event.action}: ${detail}`;
    }
    case 'gateway_snapshot':
      return `${time}  gw     snapshot (${event.reason}): ${event.changed ? `${event.changes ?? 'first'} change(s), ${event.file}` : 'no changes'}${event.first?.length ? `\n          ${event.first.join('\n          ')}` : ''}`;
    case 'gateway_automation':
      return `${time}  gw     ${event.automation} “${event.name}” due: ${event.summary ?? ''}${event.targets?.length ? ` → ${event.targets.join(', ')}` : ''}`;
    case 'discover': {
      if (event.step === 'device') {
        const detail =
          event.result === 'ok' ? `= ${event.gear}`
            : event.result === 'ambiguous' ? `AMBIGUOUS: ${event.candidates.join(', ')}`
              : event.result === 'no_response' ? `no gear responded (saw: ${event.saw.join(', ') || 'nothing'})`
                : event.result;
        return `${time}  gear   A${event.address} ${event.entity} ${detail}`;
      }
      if (event.step === 'devices_json') {
        return `${time}  gear   paste into devices.json:\n${JSON.stringify(event.mapping, null, 2)}`;
      }
      return `${time}  gear   ${event.step} ${Object.entries(event).filter(([k]) => !['kind', 'ts', 'step'].includes(k)).map(([k, v]) => `${k}=${v}`).join(' ')}`;
    }
    case 'preflight': {
      const detail = Object.entries(event)
        .filter(([k]) => !['kind', 'ts', 'step'].includes(k))
        .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join('..') : v}`)
        .join(' ');
      return `${time}  HA     ${event.step.padEnd(8)} ${detail}`;
    }
    default:
      return `${time}  ${JSON.stringify(event)}`;
  }
}

function main() {
  // Where am I? Both are no-ops anywhere but inside a Home Assistant add-on.
  const addonOptions = applyAddonOptions();
  const supervised = applySupervisorEnvironment();

  const config = loadConfig();
  checkUiBind(config, supervised);

  fs.mkdirSync(config.logDir, { recursive: true });
  const lock = acquireLock(config.logDir);
  if (!lock.ok) {
    fatal(
      `dali-logger: another instance is already running here (pid ${lock.holder?.pid}, started ${lock.holder?.started}).`,
      'Two bridges on one bus send every gesture to Home Assistant twice, which looks like a tuning fault and is not one.',
      `If you are sure it is gone, remove ${config.logDir}/.dali-bridge.lock`,
    );
  }

  const store = createLogStore({
    dir: config.logDir,
    retentionDays: config.logRetentionDays,
    maxBytes: config.logMaxMb * 1024 * 1024,
    minFreeBytes: config.logMinFreeMb * 1024 * 1024,
    log: (event) => emit(event),
  });

  // Declared before emit(), which broadcasts to them as events happen.
  let ui = null;
  let sensors = null;
  let gatewayAdmin = null;
  let snapshots = null;
  let gatewayWatch = null;
  let telemetry = null;
  // For the scheduled diagnostics read, which waits for a quiet bus, and the
  // snapshot, which says whether a change came from this app.
  let lastGestureAt = null;
  let lastOwnGatewayWriteAt = null;
  // A gateway_write after which the gateway's setup may differ.
  const CHANGES_SETUP = new Set(['scan_finished', 'device_update', 'device_delete', 'status_polling', 'clock', 'location', 'zone_create', 'zone_update', 'scenes_read']);

  // Observability. All bounded, all read-only from the UI's point of view.
  const ring = createRing(Number(process.env.UI_RING ?? 2000));
  const census = createCensus();
  const health = createHealth({
    version: VERSION,
    runtime: supervised ? 'ha-app' : 'standalone',
    controlEnabled: config.controlEnabled,
  });
  health.start();

  // The map lives in a file a person edits, by hand or through the UI, so it is
  // loaded here rather than parsed once during config validation.
  const deviceStore = config.deviceMapPath
    ? createDeviceStore({
        file: config.deviceMapPath,
        log: (event) => emit(event),
        onChange: (map) => controller?.setDeviceMap(map),
      })
    : null;
  const loadedDevices = deviceStore ? deviceStore.load() : { map: {}, problems: [] };

  // How the knobs feel: defaults, then the environment, then what the Tuning
  // page saved. Applied to the controller live on every save.
  const tuningStore = createTuningStore({
    file: config.tuningFile
      ?? (config.deviceMapPath ? path.join(path.dirname(config.deviceMapPath), 'tuning.json') : path.join(config.logDir, 'tuning.json')),
    log: (event) => emit(event),
    onChange: (values) => controller?.setTuning(values),
  });

  const decoder = createDecoder();
  const anomaly = createAnomalyDetector({
    burstMinSamples: config.cctBurstMinSamples,
    spanThreshold: config.cctSpanThreshold,
  });

  function emit(partialEvent, tsMs = Date.now()) {
    const event = { ts: new Date(tsMs).toISOString(), ...partialEvent };
    if (wantPrinted(config.consoleLevel, event.kind)) console.log(formatConsoleLine(event));
    if (wantLogged(config.logFrames, event.kind)) store.write(event, tsMs);

    // Everything below is best-effort observability. None of it may throw into
    // the frame path, which is also the wall-switch path.
    try {
      health.noteEvent(event);
      census.note(event);
      const seq = ring.push(event);
      ui?.broadcast(seq, event);
      sensors?.noteEvent(event);
      if (event.kind === 'inputEvent') lastGestureAt = monotonicNow();
      if (event.kind === 'gateway_write') {
        lastOwnGatewayWriteAt = Date.now();
        if (CHANGES_SETUP.has(event.action)) snapshots?.soon('after a change from this app');
      }
    } catch {
      // A viewer or a counter is never worth a dropped gesture.
    }
    return event;
  }

  // The first line of every capture says what wrote it, so a file found weeks
  // later can be attributed to a build and a machine. Never the token, only that
  // one is present -- same rule as the preflight.
  emit({
    kind: 'startup',
    version: VERSION,
    node: process.version,
    host: os.hostname(),
    pid: process.pid,
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    gateway: config.gatewayIp,
    control: config.controlEnabled,
    runtime: supervised ? 'ha-addon' : 'standalone',
    addon_options: addonOptions ? Object.keys(addonOptions) : null,
    ha_url: config.controlEnabled || config.haSensors ? config.haUrl : null,
    ha_sensors: config.haSensors,
    diagnostics_interval_hours: config.diagnosticsIntervalHours,
    ha_token: config.haToken ? `present (${String(config.haToken).length} chars)` : null,
    log_dir: config.logDir,
    log_frames: config.logFrames,
    retention_days: config.logRetentionDays,
    max_mb: config.logMaxMb,
  });

  // Loud, but not fatal. See loadDeviceMap.
  for (const problem of loadedDevices.problems) {
    emit({
      kind: 'alert', alert: 'device_map_problem', problem,
      note: 'the bridge is running; the affected knobs will report unmapped_device when someone turns them',
    });
  }

  // Housekeeping at startup as well as at midnight: the daemon may have been
  // down across a rollover, and an oversized capture directory is exactly what
  // you inherit after a crash loop.
  store.sweep().catch(() => {});

  const watchdog = startWatchdog({
    timeoutMs: Number(process.env.WATCHDOG_TIMEOUT_MS ?? 15_000),
    enabled: !['false', '0', 'no'].includes(String(process.env.WATCHDOG ?? 'true').toLowerCase()),
    currentFile: () => store.currentFile(),
  });

  // Crash-only. An unhandled error means the process is in a state nobody
  // reasoned about, and the supervisor restarts us in about two seconds -- far
  // less than the time it takes anyone to notice a daemon that is running but
  // subtly wrong. Write down why first: stdout is block-buffered when it is a
  // pipe (which it is under both Docker and systemd), so the last console lines
  // before an exit are routinely lost. The capture file is not.
  let dying = false;
  function die(alert, err) {
    if (dying) process.exit(1);
    dying = true;
    try {
      emit({ kind: 'alert', alert, error: String(err?.stack ?? err?.message ?? err) });
      store.drainSync();
      lock.release();
    } catch {
      // Nothing useful left to do.
    }
    process.exit(1);
  }
  process.on('uncaughtException', (err) => die('uncaught_exception', err));
  process.on('unhandledRejection', (err) => die('unhandled_rejection', err));

  let leaving = false;
  async function shutdown(signal) {
    if (leaving) return;
    leaving = true;
    emit({ kind: 'connection', status: 'shutdown', signal });
    watchdog.stop();
    liveness.stop();
    snapshots?.stop();
    gatewayWatch?.stop();
    telemetry?.stop();
    health.stop();
    await ui?.stop().catch(() => {});
    // Its own 1.5 s bound, so "stopped" reaches HA on a deliberate restart
    // without eating the budget below.
    await sensors?.stop().catch(() => {});
    // Bounded: the Supervisor sends SIGKILL ten seconds after SIGTERM, and a
    // hung Home Assistant call must not spend that budget.
    await Promise.race([
      // A blink in progress is cut short and its light put back first.
      Promise.all([controller ? controller.settled() : null, gatewayAdmin?.stop(), store.close()]),
      new Promise((resolve) => setTimeout(resolve, SHUTDOWN_BUDGET_MS)),
    ]).catch(() => {});
    store.drainSync();
    lock.release();
    process.exit(0);
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // The sensors need a token and nothing else. Without one the sensors are
  // skipped and said to be, never fatal: they are a view of the bridge, not
  // part of it. HA is also used for the integration reload after a scan and the
  // panel's light picker, so it is created whenever a token exists at all --
  // which under the Supervisor is always. The knob path itself does NOT need
  // HA: control writes go straight to the gateway (lib/gateway-control.js).
  const sensorsWanted = config.haSensors && Boolean(config.haToken);
  if (config.haSensors && !config.haToken) {
    emit({ kind: 'alert', alert: 'ha_sensors_disabled', reason: 'no Home Assistant token',
      note: 'set HA_TOKEN, or run as the Home Assistant app, which provides one' });
  }
  const ha = sensorsWanted || config.haToken
    ? createHaClient({ url: config.haUrl, token: config.haToken, log: emit })
    : null;

  // The one HTTP client every gateway request goes through, and the knob path's
  // actuator on top of it. Created before the controller, which needs it.
  const gatewayHttp = createGatewayHttp({ host: config.gatewayIp });
  const gatewayControl = createGatewayControl({ http: gatewayHttp, log: emit });

  const tuning = tuningStore.load();
  const controller = config.controlEnabled
    ? createController({
        deviceMap: { ...loadedDevices.map },
        control: gatewayControl,
        log: emit,
        ...tuning,
        // Every window and throttle in the gesture machine is measured against
        // this. It must not be the wall clock: this daemon is meant to run on a
        // Raspberry Pi, which has no RTC and gets its clock stepped by NTP a few
        // seconds after boot. See lib/clock.js.
        now: monotonicNow,
      })
    : null;

  const schemesSeen = new Set();

  // Says so in the log when the system clock jumps, so that timestamps either
  // side of the step are not silently compared.
  const clockWatch = createClockWatch({ log: emit });
  setInterval(() => clockWatch.check(), 1000).unref();

  // Opt-in, because it visibly changes every mapped light for a second or two. Each
  // probe is a gateway control write; the daemon itself sends no raw frames.
  const discovery =
    config.controlEnabled && config.discoverGear
      ? createGearDiscovery({ control: gatewayControl, deviceMap: deviceStore ? deviceStore.get() : {}, log: emit })
      : null;

  // One frame must never be able to take the bridge down. It has happened once
  // already: a gateway message with `data` as a string threw out of the message
  // handler and ended the process.
  let frameErrors = 0;
  function handleFrame(bits, bytes) {
    try {
      decodeAndDispatch(bits, bytes);
    } catch (err) {
      frameErrors += 1;
      // Once, then every hundredth: a systematically malformed stream would
      // otherwise fill the capture with the same stack trace.
      if (frameErrors === 1 || frameErrors % 100 === 0) {
        emit({
          kind: 'alert', alert: 'frame_handler_failed', count: frameErrors,
          bits, bytes: Array.isArray(bytes) ? bytes.join(' ') : String(bytes),
          error: String(err?.message ?? err),
        });
      }
    }
  }

  function decodeAndDispatch(bits, bytes) {
    // One timestamp for both decoding (query/response pairing) and the log line,
    // so the pairing window is measured against what the log actually shows.
    const tsMs = Date.now();
    const decoded = decoder.decodeFrame(bits, bytes, tsMs);
    // A scan is thousands of queries and addressing commands, and the gear
    // blinks and changes level while it runs. Anything alarming that comes of
    // it is still logged, but marked -- before it is emitted, or the capture
    // never sees the mark -- so neither a person nor an automation mistakes our
    // own scan for a fault.
    const ours = gatewayAdmin?.busy() ?? null;
    const scanning = ours === 'scan';
    // A scan and an identify both change levels; the other reads only query.
    const levelsAreOurs = ours === 'scan' || ours === 'identify';
    if (ours && decoded.kind === 'alert') {
      decoded.during = ours;
      if (scanning) decoded.during_scan = true;
    }
    const event = emit(decoded, tsMs);

    // The event scheme is part of the controller's configuration. If someone flips it
    // in DALI Cockpit the frame layout changes underneath us, so say so loudly once
    // rather than quietly decoding the new shape with the old rules.
    if (event.kind === 'inputEvent' && event.scheme !== 'device_instance' && !schemesSeen.has(event.scheme)) {
      schemesSeen.add(event.scheme);
      emit({ kind: 'alert', alert: 'unexpected_event_scheme', scheme: event.scheme,
        note: 'controller is not using device/instance addressing; these events carry no device address and will not control lights' }, tsMs);
    }

    let alert = null;
    if (event.kind === 'colour') {
      alert = anomaly.onColour(event.target, event.mired, tsMs);
    } else if (event.kind === 'level') {
      alert = anomaly.onLevel(event.target, event.level, tsMs);
    }
    if (alert) emit(ours ? { ...alert, during: ours, ...(scanning ? { during_scan: true } : {}) } : alert);

    // Only 24-bit input events drive lights; 16-bit frames (the emergency
    // broadcast controller) are logged above and deliberately not mapped.
    // Arc levels are the only direct evidence of what a light is actually doing, so
    // feed them to the controller as a check on what Home Assistant reports.
    // Not during a scan: what the gear does then is the scan's doing, and
    // learning a mapping from it would be learning noise.
    if (!levelsAreOurs && controller && event.kind === 'level') controller.observeLevel(event.target, event.level);
    if (!levelsAreOurs && controller && event.kind === 'colour') controller.observeColour(event.target, event.kelvin);
    if (!levelsAreOurs && discovery && event.kind === 'level') discovery.observeLevel(event.target, event.level);
    // A knob being turned mid-probe injects levels of its own and would corrupt the
    // mapping, so hand the bus back to the person using it.
    if (discovery && event.kind === 'inputEvent') discovery.abort('a controller was used during discovery');
    if (controller) controller.handleEvent(event);
  }

  let backoffMs = 1000;
  let discoveryStarted = false;
  // Reassigned by each connect(); calling it abandons the current socket.
  let dropCurrent = () => {};

  // A half-open socket is the worst failure here: the process is healthy, the
  // socket is open, frames have simply stopped, and every knob in the building
  // is dead with nothing in the log. Silence alone cannot be the trigger -- a bus
  // with nobody home is legitimately silent for hours -- so this asks the gateway
  // over plain HTTP for a second opinion. GET only; it cannot reach the bus.
  const liveness = createGatewayLiveness({
    host: config.gatewayIp,
    probePath: config.gatewayProbePath,
    probeEveryMs: config.gatewayProbeMs,
    idleMs: config.gatewayIdleMs,
    log: emit,
    onStall: () => dropCurrent(),
  });

  function connect() {
    if (leaving) return;
    const ws = new WebSocket(`ws://${config.gatewayIp}`);
    let stableTimer = null;
    // Node's WebSocket fires only 'error' (no 'close') when the initial handshake
    // fails, but only 'close' (no 'error') when an established connection drops —
    // so both need to trigger reconnect, guarded to fire once per attempt.
    let down = false;

    function handleDown() {
      if (down) return;
      down = true;
      liveness.noteDisconnected();
      if (stableTimer) clearTimeout(stableTimer);
      if (leaving) return;
      emit({ kind: 'connection', status: 'disconnected' });
      // Deliberately NOT unref'd. This is the only thing keeping the process
      // alive while the gateway is unreachable, and a bridge that quietly exits
      // because the network was not up yet at boot is the worst of both worlds:
      // no lights, no logs, and a supervisor restarting it into the same race.
      setTimeout(connect, backoffMs);
      backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
    }

    // Abandon this socket. `close()` alone is not enough: it opens a closing
    // handshake and waits for the peer to close back, and the socket worth
    // killing is precisely the one that has stopped answering -- so the 'close'
    // event may never arrive. Ask politely, then stop waiting.
    //
    // The old socket keeps its listeners, but handleDown is guarded, so a late
    // close from it cannot cause a second reconnect.
    dropCurrent = () => {
      try {
        ws.close();
      } catch {
        // Already gone.
      }
      setTimeout(handleDown, CLOSE_GRACE_MS).unref?.();
    };

    ws.addEventListener('open', () => {
      liveness.noteConnected();
      emit({ kind: 'connection', status: 'connected' });
      // Forgiven only once the link has proven it can hold. Resetting on `open`
      // alone turns a flapping gateway into a once-a-second retry loop.
      stableTimer = setTimeout(() => {
        backoffMs = 1000;
      }, STABLE_MS);
      stableTimer.unref?.();
      // Discovery needs the bus in view to see which gear answers, so it can only start
      // once the gateway is actually connected. Once per run, not on every reconnect.
      if (discovery && !discoveryStarted) {
        discoveryStarted = true;
        discovery.run().catch((err) =>
          emit({ kind: 'alert', alert: 'gear_discovery_failed', reason: String(err?.message ?? err) }),
        );
      }
    });

    ws.addEventListener('message', (ev) => {
      // Every message counts, not just decoded bus frames. The gateway greets a
      // new connection with an `info` message and may send other traffic; any of
      // it proves the socket is carrying data, which is the only question the
      // stall detector asks.
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        liveness.noteMessage(false);
        return;
      }
      const frame = msg && msg.type === 'daliMonitor' ? msg.data : null;
      // Any message proves the socket carries data; only a bus frame proves the
      // BUS is active. The gateway greets every reconnect with `info`, so
      // treating that as bus traffic would defeat the idle back-off.
      liveness.noteMessage(Boolean(frame));
      if (!frame) return;
      handleFrame(frame.bits, frame.data);
    });

    ws.addEventListener('close', handleDown);
    ws.addEventListener('error', handleDown);
  }

  // Start the liveness probe. The preflights below run before the first connect;
  // a failure is reported in full detail but is never fatal: logging the bus is
  // useful on its own, and the gateway may come back later.
  liveness.start();

  // The gateway's own device list, scans, and device names and groups -- the
  // one place the bridge asks for anything to reach the bus. See
  // lib/gateway-admin.js for exactly how little that is.
  const gatewayReader = createGatewayReader({ http: gatewayHttp });

  // Scans and single-record deletions both change what the Lunatone
  // integration should expose. Reload it, then prove the saved knob map still
  // points at lights that exist; never edit that map behind the user's back.
  async function reloadHaAfterDeviceListChange(change) {
    if (!ha) return { ha_reload: { ok: false, reason: 'Home Assistant is not configured' } };
    const mapped = Object.values(deviceStore ? deviceStore.get() : {}).map((m) => m.entity);
    const reload = await ha.reloadIntegration(config.lunatoneDomain, { viaEntities: mapped });
    emit({ kind: 'ha_reload', domain: config.lunatoneDomain, ...reload, ...change });
    if (!reload.ok) {
      emit({ kind: 'alert', alert: 'ha_integration_reload_failed', domain: config.lunatoneDomain,
        note: 'reload the Lunatone integration by hand: Settings > Devices & services > Lunatone > Reload' });
      return { ha_reload: reload, missing_entities: null };
    }
    // A reload takes a moment. Then prove the knobs still point at lights
    // that exist: a device-list change must never quietly leave a mapping dangling.
    await new Promise((resolve) => setTimeout(resolve, config.scanReloadSettleMs));
    const lights = await ha.listLights();
    // Zero lights can be the real result after removing the last one. Only
    // treat it as unknown when HA cannot answer a second, independent read.
    if (ha.isDown() || (lights.length === 0 && !(await ha.getConfig()))) {
      return { ha_reload: reload, missing_entities: null, lights: null };
    }
    const known = new Set(lights.map((l) => l.entity_id));
    const missing = [...new Set(mapped)].filter((e) => !known.has(e));
    for (const entity of missing) {
      emit({ kind: 'alert', alert: 'device_map_problem', entity,
        problem: `mapped light "${entity}" is not in Home Assistant after the gateway device list changed` });
    }
    return { ha_reload: reload, missing_entities: missing, lights: lights.length };
  }

  gatewayAdmin = createGatewayAdmin({
    http: gatewayHttp,
    log: emit,
    onScanFinished: (summary) => {
      gatewayReader.forget();
      return reloadHaAfterDeviceListChange({ scan: summary.mode });
    },
    onDeviceDeleted: (device) => {
      gatewayReader.forget();
      return reloadHaAfterDeviceListChange({ device_delete: device.id });
    },
  });

  // What the gateway stores and does by itself, watched with GETs; its
  // settings, changed from the panel; its drivers' diagnostics and sensors.
  const gatewayConfig = createGatewayConfig({
    http: gatewayHttp,
    reader: gatewayReader,
    ha,
    domain: config.lunatoneDomain,
    deviceMap: () => (deviceStore ? deviceStore.get() : {}),
    log: emit,
  });
  const snapshotDir = config.snapshotDir
    ?? (config.deviceMapPath ? path.join(path.dirname(config.deviceMapPath), 'gateway-snapshots') : path.join(config.logDir, 'gateway-snapshots'));
  snapshots = config.gatewaySnapshots
    ? createGatewaySnapshots({
        reader: gatewayReader,
        dir: snapshotDir,
        log: emit,
        lastOwnWriteAt: () => lastOwnGatewayWriteAt,
        startDelayMs: config.snapshotStartMs,
      })
    : null;
  snapshots?.start();
  gatewayWatch = config.gatewayWatch
    ? createGatewayWatch({
        reader: gatewayReader,
        ha,
        deviceMap: () => (deviceStore ? deviceStore.get() : {}),
        log: emit,
        startDelayMs: config.gatewayWatchStartMs,
      })
    : null;
  gatewayWatch?.start();
  telemetry = createGatewayTelemetry({
    admin: gatewayAdmin,
    reader: gatewayReader,
    log: emit,
    intervalHours: config.diagnosticsIntervalHours,
    pollSensors: sensorsWanted,
    lastGestureAt: () => lastGestureAt,
    onChange: () => sensors?.touch(),
  });
  telemetry.start();

  // The web UI. Under the Supervisor it listens on the app network and accepts
  // ONLY the ingress proxy: Home Assistant has already authenticated whoever
  // reaches it, and no browser can reach the port directly. Standalone it binds
  // loopback, because there is no such gate.
  if (config.uiEnabled) {
    ui = createUiServer({
      port: config.uiPort,
      bind: config.uiBind ?? (supervised ? '0.0.0.0' : '127.0.0.1'),
      allowFrom: supervised ? '172.30.32.2' : null,
      ring,
      health,
      census,
      liveness,
      store,
      ha,
      devices: deviceStore,
      tuning: tuningStore,
      tuningApplied: Boolean(controller),
      gateway: gatewayAdmin,
      gatewayWrites: config.deviceManagement,
      gatewayServices: {
        reader: gatewayReader,
        config: gatewayConfig,
        snapshots,
        watch: gatewayWatch,
        telemetry,
      },
      log: emit,
    });
    ui.start().catch((err) =>
      emit({ kind: 'alert', alert: 'ui_server_failed', error: String(err?.message ?? err),
        note: 'the web UI is unavailable; the bridge itself is unaffected' }),
    );
  }

  if (sensorsWanted) {
    sensors = createHaSensors({
      ha,
      health,
      liveness,
      version: VERSION,
      controlEnabled: config.controlEnabled,
      gatewayHost: config.gatewayIp,
      entityFor: (address) => deviceStore?.get()?.[String(address)]?.entity ?? null,
      extras: [() => telemetry.haStates()],
      heartbeatMs: config.haSensorsMs,
    });
    sensors.start();
  }

  if (controller) {
    // Check the gateway before touching the bus: the knob path needs it, and
    // every mapped knob must resolve to a target that exists. HA is checked too
    // when configured (sensors, reload, picker) but is no longer required for
    // control. Neither failure is fatal: logging the bus is useful on its own.
    const checks = [
      preflightGateway({ http: gatewayHttp, control: gatewayControl, deviceMap: deviceStore ? deviceStore.get() : {}, log: emit })
        .catch((err) => {
          emit({ kind: 'alert', alert: 'gateway_preflight_failed', step: 'internal', reason: String(err?.message ?? err) });
          return false;
        }),
    ];
    if (ha) {
      checks.push(
        ha.preflight(deviceStore ? deviceStore.get() : {})
          .then((ok) => {
            if (!ok) {
              console.error('dali-logger: Home Assistant preflight FAILED — see the alerts above.');
              console.error('             Bus logging and knob control (direct to the gateway) continue; sensors and the HA reload will not work until this is fixed.');
            }
            return ok;
          })
          .catch((err) => {
            emit({ kind: 'alert', alert: 'ha_preflight_failed', step: 'internal', reason: String(err?.message ?? err) });
            return false;
          }),
      );
    }
    Promise.all(checks).finally(connect);
  } else {
    connect();
  }
}

main();
