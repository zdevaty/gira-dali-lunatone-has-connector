// The knob path's actuator: the bridge writes light levels to the gateway
// directly, over the same validated REST table as everything else (see
// lib/gateway-http.js). It never sends raw DALI frames -- a knob press asks the
// gateway for a ControlData write, exactly as the panel's identify does, and
// the gateway puts the frames on the bus.
//
// This is what makes the wall switches independent of Home Assistant: a knob
// gesture goes bridge -> gateway -> bus, with no HA call in between. HA (via
// the official Lunatone integration) still mirrors the lights as entities, so
// Adaptive Lighting and automations keep working unchanged.

import { readLightState } from './gateway-admin.js';

// Where a mapping's gestures go on the bus. An explicit `target` in devices.json
// wins; otherwise the Lunatone integration's entity name carries the DALI short
// address (light.line_0_dali_07 -> address 7). The gateway's device id is the
// address + 1 -- GET /device/0 is a 404, address 0 is device 1 -- so the entity
// name maps to device id NN+1. Broadcast is deliberately not resolvable: a knob
// must never address the whole bus.
export function resolveTarget(mapping) {
  const t = mapping?.target;
  if (t != null) {
    if (t.type === 'device' && Number.isInteger(t.id) && t.id >= 1 && t.id <= 64) return { type: 'device', id: t.id };
    if (t.type === 'group' && Number.isInteger(t.id) && t.id >= 0 && t.id <= 15) return { type: 'group', id: t.id };
    return null;
  }
  const m = /dali_(\d+)$/.exec(String(mapping?.entity ?? ''));
  if (m) {
    const address = Number(m[1]);
    if (address <= 63) return { type: 'device', id: address + 1 };
  }
  return null;
}

// The bridge works in HA's 0-255 brightness space internally (the bus reports
// arc levels 0-254, which the existing divergence logic already compares
// against); the gateway's ControlData wants percent.
const pct = (level255) => Math.max(0, Math.min(100, Math.round((level255 / 255) * 100)));

export function createGatewayControl({ http, log = () => {} } = {}) {
  if (!http) throw new Error('createGatewayControl requires an http client');

  const pathFor = (t) => (t.type === 'group' ? `/group/${t.id}/control` : `/device/${t.id}/control`);
  const label = (t) => `${t.type === 'group' ? 'group' : 'device'}${t.id}`;

  async function send(target, body, action) {
    log({ kind: 'gateway_write', action, target: label(target), body });
    const r = await http.request('POST', pathFor(target), body);
    if (!r.ok) {
      log({ kind: 'alert', alert: 'gateway_control_failed', target: label(target), action, error: r.error });
    }
    return r.ok;
  }

  // Current state from the gateway's own store (GET /device/{id}). Groups have
  // no single state, so they report null and callers fall back to the bus.
  async function getState(target) {
    if (target.type !== 'device') return null;
    const r = await http.get(`/device/${target.id}`);
    if (!r.ok) return null;
    const st = readLightState(r.data?.features);
    if (!st) return null;
    const k = r.data?.features?.dimmableKelvin?.status;
    const kelvin = typeof k === 'number' ? k : (k && typeof k === 'object' && typeof k.kelvin === 'number' ? k.kelvin : null);
    return { on: st.on, level: st.level == null ? null : Math.round((st.level / 100) * 255), kelvin };
  }

  return {
    resolveTarget,
    getState,
    setLevel: (target, level255) => send(target, { dimmable: pct(level255) }, 'light_level'),
    switchOff: (target) => send(target, { switchable: false }, 'light_off'),
    // Recall the last active level rather than slamming to full: that is what
    // a wall switch's "on" means.
    switchOn: (target) => send(target, { gotoLastActive: true }, 'light_on'),
    setKelvin: (target, kelvin, level255) =>
      send(target, { dimmableKelvin: { kelvin: Math.round(kelvin), dimmable: pct(level255) } }, 'light_kelvin'),
  };
}

// Startup check for the knob path: the gateway answers, and every mapped knob
// resolves to a target that exists. Never fatal -- logging the bus is useful
// on its own -- but loud, for the same reason the HA preflight is.
export async function preflightGateway({ http, control, deviceMap = {}, log = () => {} }) {
  let ok = true;
  const fail = (step, reason, hint) => {
    ok = false;
    log({ kind: 'alert', alert: 'gateway_preflight_failed', step, reason, ...(hint ? { hint } : {}) });
  };

  const r = await http.get('/info');
  if (!r.ok) {
    fail('gateway', r.error, 'Check GATEWAY_IP / gateway_host -- the knobs cannot work without the gateway');
    return false;
  }
  log({ kind: 'preflight', step: 'gateway', status: 'ok', name: r.data?.name, version: r.data?.version });

  for (const [address, mapping] of Object.entries(deviceMap)) {
    const target = control.resolveTarget(mapping);
    if (!target) {
      fail('target', `device map address ${address} -> "${mapping.entity}" names no gateway device or group`,
        'Add "target": {"type": "device", "id": N} (the gateway\'s own id from GET /devices) to the entry, or use the Lunatone integration\'s entity name (light.line_0_dali_NN = address NN = device id NN+1)');
      continue;
    }
    if (target.type === 'device') {
      const d = await http.get(`/device/${target.id}`);
      if (!d.ok) {
        fail('target', `address ${address}: the gateway has no device ${target.id} (${d.error})`,
          'Run a scan from the Gateway page, then check the entity/target in devices.json');
        continue;
      }
    }
    log({ kind: 'preflight', step: 'target', status: 'ok', address, target: `${target.type}${target.id}`, entity: mapping.entity });
  }

  log({ kind: 'preflight', step: 'result', status: ok ? 'ok' : 'failed' });
  return ok;
}
